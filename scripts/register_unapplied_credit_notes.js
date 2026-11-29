/**
 * Register of credit notes this system raised that never settled.
 * ------------------------------------------------------------------
 * Read-only. Nothing here writes to Books or to the database.
 *
 * Why it exists: a portal return on a PAID order produces a correct credit
 * note, and Books then refuses to apply it — the invoice has no outstanding
 * balance to apply it against. The note sits `open` forever, `credits_applied`
 * stays ₹0, and to anyone reading the invoice it looks like the return was
 * never booked at all. The returns ledger makes it worse by recording `synced`
 * without ever reading creditNoteApplied, so nothing flags it.
 *
 * This script answers: how many customers are in that state, and how much.
 *
 * Cost: two paged LIST scans (no per-record detail reads). The credit-note list
 * carries `applied_invoices` (the invoice NUMBER, populated even while open)
 * and the invoice list carries `balance` — but NOT `credits_applied`, which
 * only exists on the detail endpoint, so classification deliberately avoids it.
 *
 * Usage:
 *   node scripts/register_unapplied_credit_notes.js
 *   node scripts/register_unapplied_credit_notes.js --since=2026-11-01 --max=200
 */
require('dotenv').config();

const zohoService = require('../src/services/zohoService');
const { dbAdapter } = require('../src/database/db');

const args = process.argv.slice(2);
const SINCE = (args.find(a => a.startsWith('--since=')) || '').split('=')[1] || '2026-10-01';
const MAX_NOTE_PAGES = parseInt((args.find(a => a.startsWith('--pages=')) || '').split('=')[1] || '60', 10);
const PACE_MS = parseInt((args.find(a => a.startsWith('--pace=')) || '').split('=')[1] || '250', 10);
// A "zero balance" invoice is ambiguous: the money may have been collected, or
// earlier notes may already have covered it. The two need opposite actions —
// refund versus delete — so the register also probes Books directly for the
// rows its own paged scan could not reach (older invoices sit past the page
// cap). Bounded, and 0 disables it.
const PROBE = parseInt((args.find(a => a.startsWith('--probe=')) || '').split('=')[1] || '60', 10);
const OUT_CSV = 'tmp/unapplied_credit_notes_register.csv';

const money = n => (parseFloat(n) || 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Everything this system names for a return/RTO/exchange, plus the empty
// reference finance uses — an unbounded prefix check is what let earlier
// audits miss notes entirely.
const OUR_REF = /^(RETP|RET|RTO-MISC|RTO-ROUND|RTO|EXCH)-(\d+)/i;

async function pagedList(path, key) {
    const base = `${zohoService.BOOKS_BASE()}/${path}`;
    const out = [];
    for (let page = 1; page <= MAX_NOTE_PAGES; page++) {
        let batch = [];
        // Transient DNS/timeouts were observed against accounts.zoho.in during
        // earlier bulk scans; retry before giving up on a page, or the scan
        // silently reports a smaller population than exists.
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const res = await zohoService.zohoRequest('get', base, null, { page, per_page: 200 });
                batch = res[key] || [];
                break;
            } catch (e) {
                if (attempt === 2) throw e;
                console.warn(`   page ${page} failed (${e.message.slice(0, 50)}) — retrying`);
                await sleep(5000);
            }
        }
        out.push(...batch);
        process.stdout.write(`\r  ${path}: ${out.length} scanned`);
        if (batch.length < 200) break;
        await sleep(PACE_MS);
    }
    console.log('');
    return out;
}

(async () => {
    console.log('════════════════════════════════════════════════════════════');
    console.log(`  Unapplied credit-note register  (read-only, notes since ${SINCE})`);
    console.log('════════════════════════════════════════════════════════════\n');

    console.log('1. credit notes…');
    const notes = await pagedList('creditnotes', 'creditnotes');
    const ours = notes.filter(cn => {
        const ref = String(cn.reference_number || '');
        const created = String(cn.created_time || '').slice(0, 10);
        if (created && created < SINCE) return false;
        return OUR_REF.test(ref) || ref.trim() === '';
    });
    const open = ours.filter(cn => String(cn.status) !== 'closed' && money(cn.balance_amount ?? cn.balance) > 0.01);
    console.log(`   ${notes.length} notes total, ${ours.length} under our references (or empty), ${open.length} open with balance\n`);

    // What our own notes have already taken off each invoice, from the LIST rows
    // (total - balance is the applied part; a closed note counted its whole
    // amount). This is what separates "the customer paid us" from "the invoice
    // is already fully reversed" — both end at a zero balance.
    const creditedOn = new Map();
    for (const cn of ours) {
        const applied = Math.max(0, money(cn.total) - money(cn.balance_amount ?? cn.balance));
        if (applied <= 0.01) continue;
        for (const n of (String(cn.applied_invoices || '').match(/OFF\/[\w-]+\/\d+/g) || [])) {
            creditedOn.set(n, (creditedOn.get(n) || 0) + applied);
        }
    }

    // Link note → invoice by the number carried on the LIST row; fall back to
    // the order number inside the reference for rows where the link is blank.
    const wanted = new Set();
    for (const cn of open) {
        const link = String(cn.applied_invoices || '');
        (link.match(/OFF\/[\w-]+\/\d+/g) || []).forEach(n => wanted.add(n));
    }
    console.log(`2. invoices — need ${wanted.size} linked documents…`);
    const invoices = await pagedList('invoices', 'invoices');
    const byNumber = new Map();
    for (const inv of invoices) {
        byNumber.set(inv.invoice_number, inv);
        // index by order number too: some references carry "#45272"
        const ref = String(inv.reference_number || '').replace(/^#/, '');
        if (ref) byNumber.set('#' + ref, inv);
    }
    console.log(`   ${invoices.length} invoices scanned, ${byNumber.size} keys indexed\n`);

    // Ledger view: what does our own bookkeeping claim about these orders?
    const ledger = new Map();
    try {
        const rows = await dbAdapter.query(
            `SELECT shopify_order_id, return_type, status, zoho_credit_note_id, updated_at
             FROM zoho_returns WHERE created_at >= $1::date`, [SINCE]);
        for (const r of rows) {
            const k = String(r.shopify_order_id).replace(/^#/, '');
            if (!ledger.has(k)) ledger.set(k, []);
            ledger.get(k).push(r);
        }
        console.log(`3. ledger: ${rows.length} zoho_returns rows since ${SINCE}\n`);
    } catch (e) {
        console.warn(`3. ledger read failed: ${e.message}\n`);
    }

    const buckets = {};
    const csv = ['order,creditnote,reference,note_status,note_total,unapplied,invoice,invoice_status,invoice_balance,credited_on_invoice,collected,ledger_claim,bucket'];
    const bump = (b, n, row) => {
        buckets[b] = buckets[b] || { count: 0, amount: 0, rows: [] };
        buckets[b].count++;
        buckets[b].amount += n;
        buckets[b].rows.push(row);
    };

    // Rows the paged invoice scan could not reach get one targeted lookup each,
    // bounded by PROBE. Without this, "not found" silently means "I stopped
    // paging", which is how an earlier audit misread its own page cap.
    const probed = new Map();
    const missingLinks = open.filter(cn => {
        const numbers = String(cn.applied_invoices || '').match(/OFF\/[\w-]+\/\d+/g) || [];
        return !numbers.some(n => byNumber.get(n));
    }).slice(0, PROBE);
    if (missingLinks.length) {
        console.log(`4. probing ${missingLinks.length} unlinked notes by order reference…`);
        for (const cn of missingLinks) {
            const m = String(cn.reference_number || '').match(/(\d{4,6})/);
            if (!m) continue;
            try {
                const found = await zohoService.searchInvoice({ reference_number: m[1] });
                const live = (found || []).filter(i => money(i.balance) > 0.01)[0] || (found || [])[0];
                if (live) probed.set(cn.creditnote_id, live);
            } catch (e) { /* leave unprobed — it stays in the honest bucket */ }
            await sleep(PACE_MS);
        }
        console.log(`   ${probed.size} of ${missingLinks.length} resolved\n`);
    }

    for (const cn of open) {
        const ref = String(cn.reference_number || '').trim();
        const order = ref.replace(/^#/, '').match(/(\d+)/);
        const orderId = order ? order[1] : '';
        const link = String(cn.applied_invoices || '');
        const numbers = link.match(/OFF\/[\w-]+\/\d+/g) || [];

        const bal = money(cn.balance_amount ?? cn.balance);
        const ledgerRows = ledger.get(orderId) || [];
        // The blind spot this whole audit exists to expose: the row says synced
        // because the handler never reads creditNoteApplied.
        const claim = ledgerRows.length
            ? [...new Set(ledgerRows.map(r => r.status))].join('|')
            : 'NO LEDGER ROW';

        const inv = numbers.map(n => byNumber.get(n)).find(Boolean)
            || byNumber.get('#' + orderId) || probed.get(cn.creditnote_id) || null;

        const invTotal = money(inv && inv.total);
        const alreadyCredited = inv ? (creditedOn.get(inv.invoice_number) || 0) : 0;
        // Money that arrived from the customer rather than from a credit note.
        const collected = Math.max(0, invTotal - money(inv && inv.balance) - alreadyCredited);

        let bucket;
        if (!inv) bucket = 'invoice_beyond_scan_window';
        else if (['void', 'deleted'].includes(String(inv.status))) bucket = 'invoice_void';
        else if (money(inv.balance) > 0.01) {
            // Real receivable still open → the credit SHOULD have been applied.
            bucket = 'apply_failed_invoice_still_due';
        } else if (invTotal > 0 && alreadyCredited >= invTotal - 1) {
            // The invoice is at zero BECAUSE of credits — this note is a second
            // reversal of money already given back. Not refund-owed; surplus.
            bucket = 'fully_credited_note_is_surplus';
        } else {
            // Nothing left to apply against and credit did not put it there:
            // the cash was collected, so only a refund settles this note.
            bucket = 'settled_invoice_refund_owed';
        }
        bump(bucket, bal, { cn, orderId, inv, claim, bal, collected });
        csv.push([orderId, cn.creditnote_number, ref || '(EMPTY)', cn.status, money(cn.total).toFixed(2),
            bal.toFixed(2), inv ? inv.invoice_number : '', inv ? inv.status : '',
            inv ? money(inv.balance).toFixed(2) : '', alreadyCredited.toFixed(2), collected.toFixed(2),
            claim, bucket].join(','));
    }

    const orderOf = ['settled_invoice_refund_owed', 'apply_failed_invoice_still_due', 'fully_credited_note_is_surplus', 'invoice_void', 'invoice_beyond_scan_window'];
    console.log('════════════════ REGISTER ════════════════');
    let grand = 0, grandCount = 0;
    for (const b of [...orderOf, ...Object.keys(buckets).filter(k => !orderOf.includes(k))]) {
        const v = buckets[b];
        if (!v) continue;
        grand += v.amount; grandCount += v.count;
        console.log(`\n${b}  —  ${v.count} notes, ₹${v.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`);
        const byPrefix = {};
        for (const r of v.rows) {
            const p = (String(r.cn.reference_number || '(EMPTY)').match(/^[A-Z-]+/) || ['?'])[0];
            byPrefix[p] = byPrefix[p] || { n: 0, amt: 0 };
            byPrefix[p].n++; byPrefix[p].amt += r.bal;
        }
        Object.entries(byPrefix).sort((a, b2) => b2[1].amt - a[1].amt)
            .forEach(([p, s]) => console.log(`     ${p.padEnd(11)} ${String(s.n).padStart(4)} notes  ₹${s.amt.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`));
        // what the ledger believes about the biggest ones
        const lies = v.rows.filter(r => r.claim === 'synced').length;
        if (lies) console.log(`     ↳ ledger records "synced" for ${lies} of these — nothing was ever flagged`);
        const collected = v.rows.reduce((s, r) => s + (r.collected || 0), 0);
        if (collected > 0.5) console.log(`     ↳ ₹${collected.toLocaleString('en-IN', { minimumFractionDigits: 2 })} of those invoices was paid in cash, not covered by credit`);
        v.rows.sort((a, b2) => b2.bal - a.bal).slice(0, 8).forEach(r =>
            console.log(`       #${r.orderId.padEnd(7)} ${r.cn.creditnote_number} ref=${r.cn.reference_number || '(EMPTY)'} ₹${r.bal.toFixed(2)} ${r.inv ? r.inv.invoice_number + ' ' + r.inv.status + ' (credited ₹' + (creditedOn.get(r.inv.invoice_number) || 0).toFixed(0) + ')' : 'no invoice'}`));
    }
    console.log(`\n────────────────────────────────────────────`);
    console.log(`TOTAL: ${grandCount} open notes under our references, ₹${grand.toLocaleString('en-IN', { minimumFractionDigits: 2 })} unapplied`);
    console.log(`        (of ${ours.length} raised since ${SINCE})`);

    require('fs').writeFileSync(OUT_CSV, csv.join('\n') + '\n');
    console.log(`\nCSV written: ${OUT_CSV}`);
    process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
