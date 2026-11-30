// Offline logic test for zohoCancelService's invoice-void rule.
// Stubs every Zoho + DB call — no network, no live accounting.
// Run: node test/testZohoCancelInvoiceVoid.js

const zoho = require('../src/services/zohoService');
const axios = require('axios');
const { dbAdapter } = require('../src/database/db');

// Discovery bails out without store credentials; nothing here hits the network
// because axios is stubbed per case.
process.env.SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL || 'https://stub.myshopify.com';
process.env.SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN || 'stub-token';

let calls = [];
let comments = [];
let syncMarks = [];

function stubZoho({
    list = [], detail = {}, payments = {},
    searchErr = null, getErr = null, paymentsErr = null,
    deleteErr = null, voidErr = null
} = {}) {
    zoho.searchInvoice = async () => {
        calls.push('search');
        if (searchErr) throw searchErr;
        return list;
    };
    zoho.getInvoice = async (id) => {
        calls.push(`get:${id}`);
        if (getErr) throw getErr;
        return detail[id] || { invoice_id: id, status: 'sent', credits_applied: 0 };
    };
    zoho.getPayments = async (id) => {
        calls.push(`payments:${id}`);
        if (paymentsErr) throw paymentsErr;
        return payments[id] || [];
    };
    zoho.deletePayment = async (paymentId) => {
        calls.push(`deletePayment:${paymentId}`);
        if (deleteErr) throw deleteErr;
        return { status: 'deleted' };
    };
    zoho.voidInvoice = async (id) => {
        calls.push(`void:${id}`);
        if (voidErr) throw voidErr;
        return { status: 'void' };
    };
    zoho.addInvoiceComment = async (id, text) => {
        calls.push(`comment:${id}`);
        comments.push({ id, text });
        return {};
    };
}

// markSyncLogCancelled: UPDATE reports one row touched so no guard INSERT runs
dbAdapter.run = async (sql, params) => {
    if (/UPDATE zoho_sync_log/.test(sql)) syncMarks.push(params[1]);
    return { changes: 1 };
};
dbAdapter.query = async () => [];

function reset() {
    calls = [];
    comments = [];
    syncMarks = [];
}

let failures = 0;
function check(name, cond) {
    console.log(`${cond ? '✅' : '❌'} ${name}`);
    if (!cond) failures++;
}

function before(a, b) {
    const ia = calls.indexOf(a), ib = calls.indexOf(b);
    return ia !== -1 && ib !== -1 && ia < ib;
}

const inv = (id, ref, status = 'overdue') => ({
    invoice_id: id, invoice_number: `OFF/${id}`, reference_number: ref, status, total: '1499.00'
});

// Discovery builds cursor URLs off this base, so the stub can recognise them.
const base = 'https://stub.myshopify.com/admin/api/2024-01/';

(async () => {
    const svc = require('../src/services/zohoCancelService');

    // 1. Plain unpaid invoice → voided, and no money touched
    reset();
    stubZoho({ list: [inv('INV1', '42999')], detail: { INV1: { invoice_id: 'INV1', status: 'overdue', credits_applied: 0 } } });
    let r = await svc.voidInvoiceForCancelledOrder('42999', { reason: 'test' });
    check('unpaid: voided once', r.voided === 1 && calls.includes('void:INV1'));
    check('unpaid: no payment deleted', !calls.some(c => c.startsWith('deletePayment')));

    // 2. Every decision comes from the detail read, not the list row:
    //    list says overdue, the document is actually paid.
    reset();
    stubZoho({
        list: [inv('INV2', '43000', 'overdue')],
        detail: { INV2: { invoice_id: 'INV2', status: 'paid', credits_applied: 0 } },
        payments: { INV2: [{ payment_id: 'P2', number: 'PAY-2', amount: '1499.00', date: '2026-11-01' }] }
    });
    r = await svc.voidInvoiceForCancelledOrder('43000', { reason: 'test' });
    check('paid: read detail before deciding', calls.includes('get:INV2') && calls.includes('payments:INV2'));
    check('paid: receipt removed then voided', r.voided === 1 && r.paymentsRemoved === 1
        && before('deletePayment:P2', 'void:INV2'));
    check('paid: audit comment written before the void',
        comments.length === 1 && before('comment:INV2', 'void:INV2')
        && /PAY-2/.test(comments[0].text) && /1499\.00/.test(comments[0].text));

    // 3. Search is a loose filter — a neighbour whose reference only CONTAINS
    //    the number must never be voided (voiding is irreversible).
    reset();
    stubZoho({ list: [inv('INV3', '143001'), inv('INV3b', '43001-extra')] });
    r = await svc.voidInvoiceForCancelledOrder('43001', { reason: 'test' });
    check('loose match: nothing voided', r.voided === 0 && !calls.some(c => c.startsWith('void:')));
    check('loose match: reported as no invoice', r.noInvoice === true);

    // 4. Paid with no readable receipt → refuse to void; money is not guessed at
    reset();
    stubZoho({
        list: [inv('INV4', '43002')],
        detail: { INV4: { invoice_id: 'INV4', status: 'paid', credits_applied: 0 } },
        payments: { INV4: [] }
    });
    r = await svc.voidInvoiceForCancelledOrder('43002', { reason: 'test' });
    check('paid without receipt: skipped, not voided', r.skippedPaid === 1 && r.voided === 0);

    // 5. Payment removal fails → the invoice stays live (no half-done ledger),
    //    and only a verdict from Zoho retires the order from the queue.
    reset();
    stubZoho({
        list: [inv('INV5', '43003')],
        detail: { INV5: { invoice_id: 'INV5', status: 'paid', credits_applied: 0 } },
        payments: { INV5: [{ payment_id: 'P5', amount: '1499.00' }] },
        deleteErr: new Error('Zoho API error (400): Cannot delete payment')
    });
    r = await svc.voidInvoiceForCancelledOrder('43003', { reason: 'test' });
    check('payment rejected by Zoho: not voided', r.voided === 0 && !calls.includes('void:INV5'));
    check('payment rejected by Zoho: error surfaced', /Cannot delete payment/.test(r.error || ''));
    check('payment rejected by Zoho: terminal, leaves the queue', r.skippedPaid === 1);

    reset();
    stubZoho({
        list: [inv('INV5b', '43019')],
        detail: { INV5b: { invoice_id: 'INV5b', status: 'paid', credits_applied: 0 } },
        payments: { INV5b: [{ payment_id: 'P5b', amount: '1499.00' }] },
        deleteErr: new Error('Zoho API error (network): getaddrinfo ENOTFOUND accounts.zoho.in')
    });
    r = await svc.voidInvoiceForCancelledOrder('43019', { reason: 'test' });
    check('infra failure: not voided and stays queued for a retry',
        r.voided === 0 && r.skippedPaid === 0 && r.error !== null);
    check('infra failure classified correctly',
        svc.isTransientFailure(new Error('Zoho API error (network): ENOTFOUND')) === true
        && svc.isTransientFailure(new Error('Zoho API error (400): nope')) === false);

    // 6. Credit already applied (the RTO path) → never void on top of it
    reset();
    stubZoho({
        list: [inv('INV6', '43004')],
        detail: { INV6: { invoice_id: 'INV6', status: 'open', credits_applied: '1499.00' } }
    });
    r = await svc.voidInvoiceForCancelledOrder('43004', { reason: 'test' });
    check('already credited: left alone for review', r.skippedCredited === 1 && r.voided === 0);

    // 6b. credits_applied stays zero while a linked note is still open, but
    //     Books refuses the void anyway. That rejection is terminal review,
    //     not a transient error that should keep the cancellation queued.
    reset();
    stubZoho({
        list: [inv('INV6b', '43035')],
        detail: { INV6b: { invoice_id: 'INV6b', status: 'open', credits_applied: 0 } },
        voidErr: new Error('Zoho API error (400): Cannot void as one or more credit notes are created from this invoice. Credit Notes - [CN/26-27/00001]')
    });
    r = await svc.voidInvoiceForCancelledOrder('43035', { reason: 'test' });
    check('linked open credit note: not voided', calls.includes('void:INV6b') && r.voided === 0);
    check('linked open credit note: retired for manual review, not retried as an error',
        r.skippedCredited === 1 && r.error === null);

    // 7. Rate limit stops the walk without swallowing the order
    reset();
    stubZoho({ searchErr: new Error('Zoho API 429: maximum call rate limit reached') });
    r = await svc.voidInvoiceForCancelledOrder('43005', { reason: 'test' });
    check('rate limited: flagged, nothing voided', r.rateLimited === true && r.voided === 0);

    // 8. Dry run writes nothing at all, including payment removals
    reset();
    stubZoho({
        list: [inv('INV8', '43006')],
        detail: { INV8: { invoice_id: 'INV8', status: 'paid', credits_applied: 0 } },
        payments: { INV8: [{ payment_id: 'P8', amount: '900.00' }] }
    });
    r = await svc.voidInvoiceForCancelledOrder('43006', { dryRun: true, reason: 'test' });
    check('dry run: no void, no delete, no comment',
        !calls.includes('void:INV8') && !calls.includes('deletePayment:P8') && comments.length === 0);
    check('dry run: counted as would-void', r.voided === 1 && r.paymentsRemoved === 1);

    // 9. A dispatched (shipped) order is voided too — Shopify cancelled is the
    //    authority, which is the whole point of the rule change.
    reset();
    stubZoho({ list: [inv('INV9', '43007')], detail: { INV9: { invoice_id: 'INV9', status: 'overdue', credits_applied: 0 } } });
    const shippedOrder = {
        order_number: 43007, cancelled_at: '2026-11-20T00:00:00Z',
        fulfillments: [{ id: 1, status: 'fulfilled' }]
    };
    r = await svc.processCancellation(shippedOrder);
    check('shipped + cancelled: invoice voided anyway', r.voided === 1);
    check('shipped + cancelled: sync log marked', syncMarks.length === 1 && /cancelled in Shopify/.test(syncMarks[0]));

    // 10. No invoice yet (cancel arrived before create) → still get the guard row
    reset();
    stubZoho({ list: [] });
    r = await svc.processCancellation({ order_number: 43008, cancelled_at: '2026-11-20T00:00:00Z' });
    check('no invoice yet: guard row written', r.noInvoice === true && syncMarks.length === 1);

    // 11. Kill switch: paid invoices go back to manual review when told to
    reset();
    delete require.cache[require.resolve('../src/services/zohoCancelService')];
    process.env.ZOHO_CANCEL_VOID_PAID = 'false';
    const svcPaidOff = require('../src/services/zohoCancelService');
    stubZoho({
        list: [inv('INV11', '43009')],
        detail: { INV11: { invoice_id: 'INV11', status: 'paid', credits_applied: 0 } },
        payments: { INV11: [{ payment_id: 'P11', amount: '1499.00' }] }
    });
    r = await svcPaidOff.voidInvoiceForCancelledOrder('43009', { reason: 'test' });
    check('VOID_PAID=false: paid invoice skipped', r.skippedPaid === 1 && r.voided === 0 && svcPaidOff.VOID_PAID === false);
    delete process.env.ZOHO_CANCEL_VOID_PAID;

    // 12. Kill switch: dispatched orders keep their invoice (old behaviour)
    reset();
    delete require.cache[require.resolve('../src/services/zohoCancelService')];
    process.env.ZOHO_CANCEL_VOID_DISPATCHED = 'false';
    const svcDispOff = require('../src/services/zohoCancelService');
    stubZoho({ list: [inv('INV12', '43010')] });
    r = await svcDispOff.processCancellation({
        order_number: 43010, cancelled_at: '2026-11-20T00:00:00Z',
        fulfillments: [{ id: 1, status: 'fulfilled' }]
    });
    check('VOID_DISPATCHED=false: shipped order kept', r.kept === 'dispatched' && r.voided === 0);
    check('VOID_DISPATCHED=false: sync log not flipped', syncMarks.length === 0);
    delete process.env.ZOHO_CANCEL_VOID_DISPATCHED;

    // 13. Sweep: a Shopify-cancelled order with NO hub row must still be voided
    //     (that class was invisible to the store_shoppers join before).
    const registry = {
        '43011': [inv('INV13', '43011')],   // cancelled, no hub row
        '43012': [inv('INV14', '43012')],   // cancelled, already handled
        '43013': [inv('INV15', '43013')]    // hub-flagged but Shopify says live
    };
    reset();
    stubZoho({ detail: {
        INV13: { invoice_id: 'INV13', status: 'overdue', credits_applied: 0 },
        INV14: { invoice_id: 'INV14', status: 'void', credits_applied: 0 },
        INV15: { invoice_id: 'INV15', status: 'overdue', credits_applied: 0 },
        INV16: { invoice_id: 'INV16', status: 'overdue', credits_applied: 0 }
    } });

    let clearedFlags = [];
    let reconcileFlags = [];
    // Stubs the whole outside world the sweep touches: hub rows, the Shopify
    // cancelled-order poll, the per-order verification read, and Zoho.
    //
    // The hub stub honours the ORDER BY direction and LIMIT because the sweep
    // now picks candidates from both ends of the queue; a stub that answered the
    // same rows either way would let a broken tier pass unnoticed.
    function stubSweep({ hub = [], hubAll = null, discovered = [], cancelledAll = null, marked = [], shopify = () => null }) {
        // Hub rows that exist but are not flagged yet — what reconciliation may
        // legitimately turn on. Everything in `hub` is already flagged.
        const unflagged = (hubAll || hub).filter(o => !hub.includes(o));
        zoho.searchInvoice = async (filters = {}) => {
            calls.push(`search:${filters.reference_number}`);
            return registry[String(filters.reference_number)] || [];
        };
        dbAdapter.run = async (sql, params) => {
            if (/UPDATE zoho_sync_log/.test(sql)) syncMarks.push(params[1]);
            if (/SET shopify_cancelled_at = NULL/.test(sql)) clearedFlags.push(params[0]);
            if (/SET shopify_cancelled_at = NOW\(\)/.test(sql)) {
                const hit = (params || []).map(String)
                    .filter(p => !p.startsWith('#'))
                    .filter(p => unflagged.includes(p));
                hit.forEach(p => { unflagged.splice(unflagged.indexOf(p), 1); hub.push(p); });
                reconcileFlags.push(...hit);
                return { changes: hit.length };
            }
            return { changes: 1 };
        };
        dbAdapter.query = async (sql, params = []) => {
            if (/COUNT\(\*\)::int AS n FROM zoho_sync_log/.test(sql)) return [{ n: 0 }];
            // queue depth: the flagged hub rows, as a single count
            if (/COUNT\(DISTINCT REGEXP_REPLACE/.test(sql)) return [{ n: hub.length }];
            // reconcile's "cancelled but nothing was flagged for it" read. Must be
            // matched before the hub branch: this SQL names store_shoppers too.
            if (/NOT EXISTS/.test(sql)) {
                const bare = (params || []).map(String).filter(p => !p.startsWith('#'))
                    .filter(p => /^[0-9]+$/.test(p));
                return [...new Set(bare)]
                    .filter(o => !hub.includes(o) && !marked.includes(o))
                    .map(order_id => ({ order_id }));
            }
            if (/FROM store_shoppers s/.test(sql)) {
                const desc = /ORDER BY order_id DESC/.test(sql);
                const want = Number(params[params.length - 1]);
                const limit = Number.isFinite(want) ? want : hub.length;
                return [...hub]
                    .sort((a, b) => desc ? Number(b) - Number(a) : Number(a) - Number(b))
                    .slice(0, limit)
                    .map(order_id => ({ order_id }));
            }
            if (/make_interval/.test(sql)) return marked.map(shopify_order_id => ({ shopify_order_id }));
            return [];
        };
        axios.get = async (url, cfg = {}) => {
            // The verification read passes its filters in axios `params`; the
            // discovery pass builds a query string. Route on that first, or the
            // discovery stub swallows every per-order lookup.
            if (cfg.params && cfg.params.name) {
                const wanted = String(cfg.params.name).replace(/^#/, '');
                const order = shopify(wanted);
                return { data: { orders: order ? [order] : [] } };
            }
            // Models the real REST contract: the two-"l" filter returns cancelled
            // orders (each with cancelled_at); anything else behaves like
            // status=any and returns live orders, which is exactly the trap the
            // discovery pass must survive. The reconciliation scan is the one
            // that passes created_at_min rather than updated_at_min.
            if (/status=cancelled/.test(url)) {
                const list = /created_at_min/.test(url) ? (cancelledAll || discovered) : discovered;
                if (/created_at_min/.test(url)) calls.push('scan:cancelled-set');
                return { headers: {}, data: { orders: list.map(n => ({
                    order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z'
                })) } };
            }
            return { headers: {}, data: { orders: discovered.map(n => ({ order_number: Number(n) })) } };
        };
    }

    // Hub flags 43013 as cancelled while Shopify says it is live; Shopify itself
    // reports 43011 (never seen by the hub) and 43012 (already reversed).
    stubSweep({
        hub: ['43013'],
        discovered: ['43011', '43012'],
        marked: ['43012'],
        shopify: n => n === '43013' ? null : ({
            order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z',
            fulfillments: []                       // never shipped: REST returns an empty array
        })
    });

    const sweep = await svc.sweepCancelledInvoices({ limit: 10 });
    check('sweep: no-hub-row cancellation voided', calls.includes('void:INV13') && sweep.voided === 1);
    check('sweep: counted as discovered directly', sweep.fromShopify === 1 && sweep.fromHub === 1);
    check('sweep: already-handled order not re-run', !calls.some(c => c === 'search:43012'));
    check('sweep: wrong hub flag cleared, invoice untouched',
        clearedFlags.includes('43013') && !calls.includes('void:INV15') && sweep.notCancelledInShopify === 1);
    check('sweep: reversed order marked in sync log', syncMarks.length === 1 && /invoice voided/.test(syncMarks[0]));

    // 14. Sweep: a shipped order cancelled in Shopify is voided, not kept
    reset();
    registry['43020'] = [inv('INV16', '43020')];
    stubSweep({
        hub: ['43020'],          // the hub knows it is cancelled
        discovered: [],          // nothing new from the Shopify poll this tick
        marked: [],
        shopify: n => ({ order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z',
            fulfillments: [{ id: 9, status: 'fulfilled' }] })   // it shipped
    });
    const sweep2 = await svc.sweepCancelledInvoices({ limit: 10 });
    check('sweep: dispatched order voided too', calls.includes('void:INV16') && sweep2.voided === 1 && sweep2.kept === 0);

    // 15. A receipt that also settles other invoices is never removed — that
    //     would erase money belonging to orders nobody cancelled.
    reset();
    stubZoho({
        list: [inv('INV17', '43021')],
        detail: { INV17: { invoice_id: 'INV17', status: 'paid', credits_applied: 0 } },
        payments: { INV17: [{ payment_id: 'P17', amount: '3000.00', invoice_numbers: ['OFF/INV17', 'OFF/OTHER'] }] }
    });
    r = await svc.voidInvoiceForCancelledOrder('43021', { reason: 'test' });
    check('shared receipt: not deleted, invoice kept live',
        !calls.includes('deletePayment:P17') && r.voided === 0 && r.paymentsRemoved === 0);
    check('shared receipt: paid skip, so it is not retried forever', r.skippedPaid === 1);
    check('shared receipt: helper sees the linkage', svc.isSharedPayment({ invoices: [{}, {}] }) === true
        && svc.isSharedPayment({ invoices: [{}] }) === false
        && svc.isSharedPayment({ invoice_numbers: 'OFF/1' }) === false);

    // 16. Discovery pagination. Shopify's page_info cursor already carries the
    //     whole query string, so it must be requested verbatim — re-appending
    //     the parameters gets a 400, and a 400 used to throw the entire pass
    //    (including the page that had succeeded) away, which silently killed
    //     the only feed that sees cancellations with no hub row.
    reset();
    const urls = [];
    const cursor = 'https://stub.myshopify.com/admin/api/2024-01/orders.json?status=cancelled&page_info=abc123';
    const pages = [
        { headers: { link: `<${cursor}>; rel="next"` }, data: { orders: [{ order_number: 43030, cancelled_at: '2026-11-20T00:00:00Z' }] } },
        { headers: {}, data: { orders: [
            { order_number: 43031, cancelled_at: '2026-11-20T00:00:00Z' },
            { order_number: 43030, cancelled_at: '2026-11-20T00:00:00Z' }
        ] } },
    ];
    axios.get = async url => {
        urls.push(url);
        return pages[urls.length - 1];
    };
    let d = await svc.discoverShopifyCancellations({ hours: 26 });
    check('discovery: first page built from the query', /status=cancelled/.test(urls[0]) && /updated_at_min=/.test(urls[0]));
    check('discovery: cursor page requested verbatim, query not re-appended',
        urls[1] === cursor && !/updated_at_min/.test(urls[1]));
    check('discovery: pages deduped and reported', d.names.join() === '43030,43031' && d.seen === 2);

    // 16b. THE SPELLING TRAP. Shopify's REST orders index accepts 'canceled'
    //      (the GraphQL spelling) with a 200 and filters nothing — it answers
    //      like status=any, i.e. every recently updated order of the shop. This
    //      is exactly what silently flagged thousands of LIVE orders as cancelled
    //      and starved the real ones. Discovery must reject any row that does
    //      not carry cancelled_at, however it was queried.
    reset();
    let flaggedAnywhere = false;
    axios.get = async () => ({ headers: {}, data: { orders: [
        { order_number: 43040 }, { order_number: 43041 }, { order_number: 43042 }
    ] } });
    dbAdapter.run = async (sql) => {
        if (/SET shopify_cancelled_at = NOW/.test(sql)) flaggedAnywhere = true;
        return { changes: 0 };
    };
    d = await svc.discoverShopifyCancellations({ hours: 26 });
    check('discovery: unfiltered rows are never flagged as cancellations',
        !flaggedAnywhere && d.names.length === 0 && d.dropped === 3);

    // 16c. ...and the code must still ask with the two-"l" REST value
    reset();
    urls.length = 0;
    axios.get = async url => { urls.push(url); return { headers: {}, data: { orders: [] } }; };
    await svc.discoverShopifyCancellations({ hours: 26 });
    check('discovery: queries the REST status value, not the GraphQL one',
        /status=cancelled(&|$)/.test(urls[0]) && !/status=canceled&/.test(urls[0]));

    reset();
    urls.length = 0;
    dbAdapter.run = async () => ({ changes: 1 });
    axios.get = async url => {
        urls.push(url);
        if (urls.length === 1) return { headers: { link: `<${cursor}>; rel="next"` }, data: { orders: [{ order_number: 43032, cancelled_at: '2026-11-20T00:00:00Z' }] } };
        throw new Error('Shopify API error (400): page_info cannot be used with other parameters');
    };
    d = await svc.discoverShopifyCancellations({ hours: 26 });
    check('discovery: a later-page failure keeps the orders already found',
        !!d.error && d.names.join() === '43032' && d.seen === 1);

    // ...and the sweep must still be able to use that partial list
    reset();
    registry['43033'] = [inv('INV18', '43033')];
    stubZoho({ detail: { INV18: { invoice_id: 'INV18', status: 'overdue', credits_applied: 0 } } });
    stubSweep({ hub: [], marked: [] });
    axios.get = async url => {
        if (/page_info=broken/.test(url)) throw new Error('Shopify API error (400): bad cursor');
        if (/status=cancelled/.test(url)) return { headers: { link: `<${base}orders.json?page_info=broken>; rel="next"` }, data: { orders: [{ order_number: 43033, cancelled_at: '2026-11-20T00:00:00Z' }] } };
        return { data: { orders: [{ order_number: 43033, cancelled_at: '2026-11-20T00:00:00Z', fulfillments: [] }] } };
    };
    const sweep3 = await svc.sweepCancelledInvoices({ limit: 10 });
    check('sweep: partial discovery still reverses the order it found',
        calls.includes('void:INV18') && sweep3.voided === 1 && sweep3.fromShopify === 1);

    // 18. Queue fairness: order numbers are monotonic, so an oldest-first tick
    //     makes a cancellation from five minutes ago wait behind the whole
    //     backlog. Each tick must take a fresh tier as well as backlog.
    reset();
    const many = Array.from({ length: 100 }, (_, i) => String(43100 + i));
    stubSweep({ hub: many, marked: [] });
    const picked = await svc.findCancelCandidates(10);
    const ids = picked.map(c => c.order_id);
    check('candidates: no duplicates across the two ends', new Set(ids).size === ids.length);
    check('candidates: takes the newest cancellations', ids.includes('43199') && ids.includes('43198'));
    check('candidates: still drains the oldest backlog', ids.includes('43100') && ids.includes('43101'));
    check('candidates: honours the tick limit', ids.length === 10);
    const allFresh = await svc.findCancelCandidates(10, { freshShare: 1 });
    check('candidates: fresh share is a knob, not a constant',
        allFresh.length === 10 && allFresh.every(c => Number(c.order_id) >= 43190));
    const backlogOnly = await svc.findCancelCandidates(10, { freshShare: 0 });
    check('candidates: share 0 restores oldest-first only',
        backlogOnly.length === 10 && backlogOnly.every(c => Number(c.order_id) <= 43109));

    // 19. Reconciliation: a cancellation older than the discovery window must
    //     still reach the queue. The window is keyed on updated_at, and a
    //     cancellation is normally the last update an order ever gets, so
    //     without this pass an order missed on the day is invisible forever.
    reset();
    reconcileFlags = [];
    registry['43050'] = [inv('INV19', '43050')];
    stubSweep({
        hub: [], hubAll: [], discovered: [], cancelledAll: ['43050'], marked: [],
        shopify: n => ({ order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z', fulfillments: [] })
    });
    const sweepR = await svc.sweepCancelledInvoices({ limit: 10 });
    check('reconcile: out-of-window cancellation still reversed',
        calls.includes('void:INV19') && sweepR.voided === 1 && sweepR.fromShopify === 1);
    check('reconcile: counted as an order with no hub row', sweepR.reconciledOrphans === 1);

    // 20. Reconciliation writes the hub flag when there IS a hub row, so the
    //     order drains through the normal (verified, tiered) queue.
    reset();
    reconcileFlags = [];
    registry['43051'] = [inv('INV20', '43051')];
    stubSweep({
        hub: [], hubAll: ['43051'], discovered: [], cancelledAll: ['43051'], marked: [],
        shopify: n => ({ order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z', fulfillments: [] })
    });
    const sweepR2 = await svc.sweepCancelledInvoices({ limit: 10 });
    check('reconcile: unflagged hub row gets flagged', reconcileFlags.includes('43051') && sweepR2.reconciled === 1);
    check('reconcile: flagged row drains via the hub feed',
        calls.includes('void:INV20') && sweepR2.fromHub === 1 && sweepR2.fromShopify === 0);

    // 21. Cost gate: the full cancelled-set scan is a few dozen Shopify calls,
    //     so a tick that already has work must not pay for it.
    reset();
    stubSweep({
        hub: Array.from({ length: 45 }, (_, i) => String(43200 + i)),
        hubAll: Array.from({ length: 45 }, (_, i) => String(43200 + i)),
        discovered: [], cancelledAll: ['43060'], marked: [],
        shopify: n => ({ order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z', fulfillments: [] })
    });
    const sweepBusy = await svc.sweepCancelledInvoices({ limit: 10 });
    check('reconcile: skipped while the queue is full',
        !calls.includes('scan:cancelled-set') && sweepBusy.reconciled === 0);

    // 22. An order already handed to a human stays handed. Reconciliation reads
    //     Shopify's cancelled set, which never shrinks, so the sync-row status
    //     is the only thing keeping finished orders out of the queue.
    reset();
    registry['43052'] = [inv('INV21', '43052')];
    stubSweep({
        hub: [], hubAll: [], discovered: [], cancelledAll: ['43052'], marked: ['43052'],
        shopify: n => ({ order_number: Number(n), cancelled_at: '2026-11-20T00:00:00Z', fulfillments: [] })
    });
    const sweepDone = await svc.sweepCancelledInvoices({ limit: 10 });
    check('reconcile: already-reversed order not re-queued',
        !calls.includes('void:INV21') && sweepDone.checked === 0);

    console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n🎉 all checks passed');
    process.exit(failures ? 1 : 0);
})();
