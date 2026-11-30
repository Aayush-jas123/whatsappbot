// Read-only: turn the register's `settled_invoice_refund_owed` bucket into a
// worklist that says, per note, WHAT actually has to happen — because three
// different things currently share one bucket and they need opposite actions.
//
//   * a Shopify refund already moved the cash out  → Books is missing the
//     outflow entry; nobody is owed anything again.
//   * the customer holds a store-credit code       → the open note is CORRECT.
//     Refunding it would pay the same return twice.
//   * no money ever left (RTO on a COD order whose invoice reads paid because
//     the native integration recorded a receipt that never happened) → the
//     receipt is the bug, not the balance.
//
// Inputs are the two offline exports; no Zoho calls at all:
//   node scripts/plan_credit_note_liabilities.js <registerCsv> <portalResolutionsCsv>
const fs = require('fs');
const path = require('path');

const REGISTER = process.argv[2] || path.join(__dirname, '..', 'tmp', 'unapplied_credit_notes_register.csv');
const PORTAL = process.argv[3] || path.join(__dirname, '..', 'tmp', 'portal_resolutions.csv');
const OUT = path.join(__dirname, '..', 'tmp', 'credit_note_liability_worklist.csv');
const money = n => Math.round((parseFloat(n) || 0) * 100) / 100;

function readCsv(file) {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const hdr = lines[0].split(',');
    return lines.slice(1).map(l => {
        const c = l.split(',');
        return hdr.reduce((acc, h, i) => Object.assign(acc, { [h]: c[i] }), {});
    });
}

(async () => {
    const register = readCsv(REGISTER).filter(r => r.bucket === 'settled_invoice_refund_owed');
    const portalRows = readCsv(PORTAL);
    const portal = new Map();
    // One order can carry several requests; the refund evidence of any of them
    // counts, otherwise the row that happens to sort last decides the money.
    portalRows.forEach(r => {
        if (!r.order_number) return;
        const prev = portal.get(r.order_number);
        if (!prev || (r.refund_evidence === 'yes' && prev.refund_evidence !== 'yes')) portal.set(r.order_number, r);
    });

    // The ledger tells us which rail created the note; the portal tells us how
    // the request was finally resolved.
    let ledger = [];
    try {
        const { dbAdapter } = require('../src/database/db');
        const orders = [...new Set(register.map(r => String(r.order).replace(/^#/, '')))].filter(Boolean);
        for (let i = 0; i < orders.length; i += 400) {
            const chunk = orders.slice(i, i + 400).map(o => `'${o}'`).join(',');
            ledger = ledger.concat(await dbAdapter.query(
                `SELECT shopify_order_id, return_type, status, shopify_return_id, zoho_credit_note_id, to_char(created_at,'YYYY-MM-DD') d
                 FROM zoho_returns WHERE shopify_order_id IN (${chunk})`, []));
        }
    } catch (e) {
        console.warn(`ledger unavailable (${e.message.slice(0, 60)}) — classifying from references alone`);
    }
    const byOrder = new Map();
    ledger.forEach(r => {
        const k = String(r.shopify_order_id).replace(/^#/, '');
        if (!byOrder.has(k)) byOrder.set(k, []);
        byOrder.get(k).push(r);
    });

    function classify(row) {
        const order = String(row.order).replace(/^#/, '');
        const ref = row.reference || '';
        const collected = money(row.collected);
        const p = portal.get(order);
        const led = (byOrder.get(order) || [])[0];

        if (ref.startsWith('RET-')) {
            // the reference itself is RET-<order>-<shopifyRefundId>: the refund
            // already happened in Shopify, which is what triggered this note.
            return { action: 'record_outflow_in_books', who: 'finance', why: 'Shopify refund ' + ref.split('-')[2] + ' already paid the customer' };
        }
        if (ref.startsWith('RTO-')) {
            if (collected > 0.01) {
                return { action: 'review_receipt', who: 'finance', why: `RTO but invoice shows ₹${collected.toFixed(2)} collected — a receipt that should not exist for an undelivered parcel` };
            }
            return { action: 'void_or_never_billed', who: 'finance', why: 'RTO with no cash collected; the receivable itself is wrong' };
        }
        if (ref.startsWith('RETP-') || ref.startsWith('EXCH-')) {
            // Refund evidence outranks everything else: the portal writes the
            // Shopify refund into its history, and a discount code on the row is
            // NOT proof of how the return was settled — the approve-with-discount
            // route hands out a code on top of a cash refund all the time.
            if (p && p.refund_evidence === 'yes') {
                return { action: 'record_outflow_in_books', who: 'finance', why: `portal record shows a refund: ${(p.refund_snippet || '').slice(0, 70)}` };
            }
            if (p && p.resolution === 'store_credit') {
                return { action: 'leave_open_apply_on_next_order', who: 'portal', why: `customer holds code ${p.discount_code || '(set)'}` };
            }
            if (p && p.resolution === 'exchange') {
                return { action: 'check_replacement_invoice', who: 'ops', why: 'exchange — the credit belongs against the replacement invoice' };
            }
            if (led && led.return_type === 'exchange') {
                return { action: 'check_replacement_invoice', who: 'ops', why: 'ledger row is an exchange' };
            }
            return { action: 'refund_owed_unverified', who: 'finance', why: 'approved return with no refund recorded anywhere — needs a payment decision' };
        }
        if (!ref) {
            return { action: 'human_entry_review', who: 'finance', why: 'no reference — raised by hand in the Books UI' };
        }
        return { action: 'unknown', who: 'ops', why: 'unrecognised reference shape' };
    }

    const out = register.map(row => {
        const c = classify(row);
        return {
            order: row.order, creditnote: row.creditnote, reference: row.reference,
            unapplied: money(row.unapplied), collected_on_invoice: money(row.collected),
            invoice: row.invoice, invoice_status: row.invoice_status,
            action: c.action, owner: c.who, why: c.why,
        };
    });

    const hdr = ['order', 'creditnote', 'reference', 'unapplied', 'collected_on_invoice', 'invoice', 'invoice_status', 'action', 'owner', 'why'];
    const csv = [hdr.join(',')];
    out.forEach(r => csv.push(hdr.map(h => String(r[h] == null ? '' : r[h]).replace(/,/g, ';')).join(',')));
    fs.writeFileSync(OUT, csv.join('\n') + '\n');

    const groups = {};
    out.forEach(r => { groups[r.action] = groups[r.action] || { n: 0, amt: 0, owned: 0 }; groups[r.action].n++; groups[r.action].amt += r.unapplied; groups[r.action].owned += r.collected_on_invoice; });
    console.log(`\n${out.length} notes on settled invoices, ₹${money(out.reduce((s, r) => s + r.unapplied, 0)).toLocaleString('en-IN', { minimumFractionDigits: 2 })} of open credit\n`);
    console.log('action                            notes        credit    cash actually in');
    Object.entries(groups).sort((a, b) => b[1].amt - a[1].amt).forEach(([k, v]) =>
        console.log(`${k.padEnd(33)} ${String(v.n).padStart(4)}  ₹${v.amt.toLocaleString('en-IN', { minimumFractionDigits: 2 }).padStart(13)}  ₹${v.owned.toLocaleString('en-IN', { minimumFractionDigits: 2 }).padStart(13)}`));
    console.log(`\nCSV written: ${OUT}`);
    process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
