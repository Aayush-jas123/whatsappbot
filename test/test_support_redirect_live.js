/**
 * LIVE end-to-end test for the WhatsApp support redirect.
 * Run: node test/test_support_redirect_live.js
 *
 * Unlike test_support_redirect.js (which stubs messageHandler's own imports),
 * this boots the REAL server.js: real Express route, real Meta webhook payload
 * parsing, real in-memory task queue, real messageHandler, real whatsappService
 * building the Graph API request. Only the two process boundaries are fake:
 *
 *   pg      → an in-memory table store that answers the real SQL text and
 *             records every statement, so "no ticket was created" is proven
 *             against the queries the code actually issued.
 *   axios   → a local WhatsApp Cloud API simulator that captures the outbound
 *             payload, plus a hard assert that no AI host is ever called.
 *   media   → mediaService is stubbed so an inbound photo behaves like a
 *             downloaded one without touching Cloudinary/Supabase storage.
 *
 * Nothing reaches the network: dns.lookup is pinned to loopback and fetch is
 * replaced. Run it with `node test/test_support_redirect_live.js`.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const http = require('http');
const dns = require('dns');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const PORT = 3977;
const BASE = `http://127.0.0.1:${PORT}`;

process.env.PORT = String(PORT);
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const SENTINEL = '🎧 *OFFCOMFRT — Support has moved*';
const LOGIN_URL = 'https://offcomfrt.in/account/login';

// ── In-memory Postgres ─────────────────────────────────────────────────────
const tables = {
    customers: [],
    messages: [],
    conversations: [],
    store_shoppers: [],
    shopper_confirmations: [],
    support_tickets: [],
    orders: [],
    automation_config: []
};
const sqlLog = [];
let nextId = 1000;
let failConversationsRead = false;   // used to force an error mid-handler

const isWrite = (s) => /^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)/i.test(s);
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

/** Parse `INSERT INTO t (a, b) VALUES ($1, $2)` back into a row. */
function applyInsert(sql, params) {
    const m = norm(sql).match(/^INSERT INTO (\w+)\s*\(([^)]*)\)\s*VALUES/i);
    if (!m) return null;
    const table = m[1];
    if (!tables[table]) return null;
    const cols = m[2].split(',').map(c => c.trim());
    const row = { id: nextId++ };
    cols.forEach((c, i) => { row[c] = params[i] !== undefined ? params[i] : null; });
    // ON CONFLICT DO UPDATE ... SET x = EXCLUDED.x — approximate by replacing
    const existing = tables[table].find(r =>
        table === 'conversations' && r.customer_phone === row.customer_phone);
    if (existing) Object.assign(existing, row, { id: existing.id });
    else tables[table].push(row);
    return row;
}

/**
 * Evaluates a WHERE clause (AND-joined) against a row: `= $n`, `= ANY($n)`,
 * `= 'literal'`, `IN (...)`, `LIKE $n` and `>= $n`. Unknown predicates pass
 * through rather than silently filtering everything out.
 */
function evalWhere(whereSql, params) {
    const pieces = String(whereSql).split(/\s+AND\s+/i);
    return (row) => pieces.every(raw => {
        const pc = raw.trim().replace(/\)$/, m => m);   // trailing paren from LIMIT splits
        let m = pc.match(/^(\w+)\s*=\s*ANY\(\s*\$(\d+)\s*\)/i);
        if (m) {
            const arr = params[Number(m[2]) - 1];
            const list = Array.isArray(arr) ? arr : [arr];
            return list.some(v => String(v) === String(row[m[1]]));
        }
        m = pc.match(/^(\w+)\s+LIKE\s+\$(\d+)/i);
        if (m) return String(row[m[1]] || '').startsWith(String(params[Number(m[2]) - 1]).replace(/%$/, ''));
        m = pc.match(/^(\w+)\s+IN\s*\(([^)]*)\)/i);
        if (m) {
            const vals = m[2].split(',').map(v => v.trim()).map(v => /^\$\d+$/.test(v) ? params[Number(v.slice(1)) - 1] : v.replace(/^'|'$/g, ''));
            return vals.some(v => String(v) === String(row[m[1]]));
        }
        m = pc.match(/^(\w+)\s*(>=|<=|>|<)\s*\$(\d+)$/i);
        if (m) {
            const a = String(row[m[1]]), b = String(params[Number(m[3]) - 1]);
            return m[2] === '>=' ? a >= b : m[2] === '<=' ? a <= b : m[2] === '>' ? a > b : a < b;
        }
        m = pc.match(/^(\w+)\s*=\s*\$(\d+)$/i);
        if (m) return String(row[m[1]]) === String(params[Number(m[2]) - 1]);
        m = pc.match(/^(\w+)\s*=\s*'([^']*)'$/i);
        if (m) return String(row[m[1]]) === m[2];
        return true;
    });
}

/** Applies `UPDATE t SET a = $1, b = 'x' WHERE c = $2` against the table store. */
function applyUpdate(sql, params) {
    const m = norm(sql).match(/^UPDATE (\w+)\s+SET ([\s\S]*?)\s+WHERE ([\s\S]*)$/i);
    if (!m) return 0;
    const rows = tables[m[1]];
    if (!rows) return 0;
    const assigns = [...m[2].matchAll(/(\w+)\s*=\s*(\$\d+|'[^']*'|NULL)/gi)];
    const conds = [...m[3].matchAll(/(\w+)\s*=\s*(\$\d+|'[^']*')/gi)];
    const value = (token) => /^\$\d+$/.test(token) ? params[Number(token.slice(1)) - 1] : token.replace(/^'|'$/g, '');
    let n = 0;
    for (const row of rows) {
        const ok = conds.length === 0 || conds.every(c => String(row[c[1]]) === String(value(c[2])));
        if (!ok) continue;
        assigns.forEach(a => { row[a[1]] = value(a[2]); });
        n++;
    }
    return n;
}

function runSql(sql, params = []) {
    const s = norm(sql);
    sqlLog.push({ sql: s, params, write: isWrite(s) });

    if (/^INSERT/i.test(s)) { applyInsert(s, params); return []; }

    // --- the redirect cooldown probe (the query this feature depends on) ---
    if (/SELECT id FROM messages/.test(s) && /LIKE/.test(s)) {
        const [variations, like, since] = params;
        const prefix = String(like).replace(/%$/, '');
        return tables.messages.filter(m =>
            variations.includes(m.customer_phone)
            && m.message_type === 'outgoing'
            && String(m.message_content || '').startsWith(prefix)
            && new Date(m.created_at) >= new Date(since)
        ).slice(0, 1).map(m => ({ id: m.id }));
    }

    if (/COUNT\(\*\).*FROM messages/.test(s)) {
        return [{ count: String(tables.messages.length) }];
    }

    // Any other aggregate the app asks the pool about (broadcast queue init,
    // dashboard counts) - a real Postgres always answers these with one row.
    if (/SELECT COUNT\(/i.test(s)) return [{ count: '0' }];

    if (/FROM messages/.test(s)) {
        return tables.messages.filter(m => params.some(p => p === m.customer_phone)).slice(0, 20);
    }

    if (/FROM conversations/.test(s) && /SELECT state/.test(s)) {
        if (failConversationsRead) throw new Error('simulated pooler dropout');
        const rows = tables.conversations.filter(c => c.customer_phone === params[0]);
        return rows.slice(-1).map(c => ({ state: c.state }));
    }
    if (/FROM conversations/.test(s) && /SELECT context/.test(s)) {
        const rows = tables.conversations.filter(c => c.customer_phone === params[0]);
        return rows.slice(-1).map(c => ({ context: c.context }));
    }
    if (/UPDATE conversations SET state = NULL/.test(s)) {
        const legacy = ["'awaiting_customer_question'", "'awaiting_support_query'"];
        tables.conversations.forEach(c => {
            if (c.customer_phone === params[0] && legacy.some(l => s.includes(l))) c.state = null;
        });
        return [];
    }

    if (/FROM customers/.test(s)) {
        return tables.customers.filter(c => params.some(p => String(c.phone) === String(p)));
    }

    if (/LEFT JOIN shopper_confirmations/.test(s)) {
        const [variations, status] = params;
        return tables.store_shoppers
            .filter(r => variations.includes(r.phone) && (!status || r.status === status))
            .sort((a, b) => String(b.confirmation_sent_at || b.created_at).localeCompare(String(a.confirmation_sent_at || a.created_at)))
            .slice(0, 1)
            .map(r => ({ id: r.id, order_id: r.order_id, order_placed_at: r.created_at, confirmation_sent_at: r.confirmation_sent_at }));
    }

    if (/FROM store_shoppers/.test(s)) {
        const w = s.match(/WHERE ([\s\S]*?)(?: ORDER BY | LIMIT |$)/i);
        let rows = tables.store_shoppers.filter(w ? evalWhere(w[1], params) : () => true);
        const lim = s.match(/LIMIT (\d+)/i);
        if (lim) rows = rows.slice(0, Number(lim[1]));
        return rows;
    }

    if (/^UPDATE /i.test(s)) {
        applyUpdate(s, params);
        return [];
    }

    if (/FROM orders/.test(s)) return [];
    if (/FROM automation_config/.test(s)) return [];
    if (/follow_up/.test(s)) return [];

    return [];
}

class FakeClient {
    async query(sql, params) { return { rows: runSql(sql, params), rowCount: 1 }; }
    release() {}
    on() { return this; }
}

class FakePool extends require('events').EventEmitter {
    constructor(options = {}) {
        super();
        this.options = { max: 10, ...(options || {}) };
        this.totalCount = 0;
        this.idleCount = 0;
        this.waitingCount = 0;
        this._idle = [];
        this._clients = [];
    }
    async connect() { return new FakeClient(); }
    async query(sql, params) { return { rows: runSql(sql, params), rowCount: 1 }; }
    async end() {}
}

// ── Local WhatsApp Cloud API simulator ────────────────────────────────────
const graphPosts = [];      // every POST to the Graph /messages endpoint
const externalCalls = [];   // everything else that tried to leave the process

function request(url, cfg = {}) {
    const method = String(cfg.method || (cfg.data ? 'post' : 'get')).toLowerCase();
    const target = String(url || '');
    const body = cfg.data ? (typeof cfg.data === 'string' ? safeJson(cfg.data) : cfg.data) : null;

    if (/graph\.facebook\.com/.test(target) && /\/messages$/.test(target) && method === 'post') {
        graphPosts.push({ url: target, body });
        const kind = body && body.type;
        return Promise.resolve({
            data: { messages: [{ id: `wamid.E2E_${kind}_${graphPosts.length}` }] },
            status: 200
        });
    }

    externalCalls.push({ url: target, method });
    return Promise.resolve({ data: {}, status: 200 });
}

function safeJson(s) { try { return JSON.parse(s); } catch (e) { return s; } }

function makeAxish(baseURL) {
    const resolve = (u) => /^https?:\/\//i.test(String(u || '')) ? String(u || '') : `${baseURL || ''}${u || ''}`;
    const fn = Object.assign((configOrUrl, maybeConfig) => {
        if (typeof configOrUrl === 'string') return request(resolve(configOrUrl), maybeConfig || {});
        const cfg = configOrUrl || {};
        return request(resolve(cfg.url), cfg);
    }, {
        get: async (url, cfg) => request(resolve(url), { ...(cfg || {}), method: 'get' }),
        post: async (url, data, cfg) => request(resolve(url), { ...(cfg || {}), method: 'post', data }),
        put: async (url, data, cfg) => request(resolve(url), { ...(cfg || {}), method: 'put', data }),
        patch: async (url, data, cfg) => request(resolve(url), { ...(cfg || {}), method: 'patch', data }),
        delete: async (url, cfg) => request(resolve(url), { ...(cfg || {}), method: 'delete' }),
        head: async (url, cfg) => request(resolve(url), { ...(cfg || {}), method: 'head' }),
        request: async (cfg) => { const c = cfg || {}; return request(resolve(c.url), c); },
        create: (cfg) => makeAxish((cfg || {}).baseURL),
        interceptors: { request: { use: () => {} }, response: { use: () => {} } },
        isCancel: () => false,
        isAxiosError: (e) => !!(e && e.isAxiosError),
        defaults: { headers: { common: {} } }
    });
    return fn;
}

// ── Module boundary overrides (must be installed before server.js loads) ──
function stubModule(rel, exportsObj) {
    const abs = require.resolve(path.join(ROOT, rel));
    const m = new Module(abs);
    m.filename = abs;
    m.loaded = true;
    m.exports = exportsObj;
    require.cache[abs] = m;
}

require.cache[require.resolve('pg')] = (() => {
    const m = new Module(require.resolve('pg'));
    m.loaded = true;
    m.exports = { Pool: FakePool, Client: FakeClient, types: { setTypeParser: () => {}, builtins: {} } };
    return m;
})();

// The axios module itself must be replaced, not just the dns layer: service
// modules build their Graph/AI clients with axios.create({ baseURL }).
const axish = makeAxish();
axish.default = axish;
class FakeAxiosError extends Error { constructor(msg) { super(msg); this.isAxiosError = true; } }
axish.AxiosError = FakeAxiosError;
require.cache[require.resolve('axios')] = (() => {
    const m = new Module(require.resolve('axios'));
    m.loaded = true;
    m.exports = axish;
    return m;
})();

const mediaSaves = [];
stubModule('src/services/mediaService.js', {
    processIncomingMedia: async (mediaObj, type) => ({
        fileUrl: `https://cdn.test/${type}/${mediaObj.id}.jpg`,
        fileType: type,
        fileName: `${mediaObj.id}.jpg`,
        fileSize: 20480,
        mimeType: 'image/jpeg',
        cloudinaryPublicId: `e2e_${mediaObj.id}`
    }),
    saveAttachment: async (payload) => { mediaSaves.push(payload); return { id: nextId++ }; }
});

// Belt and braces: nothing may reach the internet from this process.
dns.lookup = (hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    callback(null, '127.0.0.1', 4);
};
global.fetch = async (url, init) => {
    externalCalls.push({ url: String(url), method: (init && init.method) || 'get', via: 'fetch' });
    return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
};

// ── HTTP helpers ──────────────────────────────────────────────────────────
// agent:false - a reused keep-alive socket against a busy event loop occasionally
// resets on loopback, which is not something the feature under test can cause.
function rawRequest(opts, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ ...opts, agent: false }, (res) => {
            let out = '';
            res.on('data', d => out += d);
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function withRetry(fn, tries = 3) {
    for (let i = 1; ; i++) {
        try { return await fn(); }
        catch (err) {
            if (i >= tries || !/ECONNRESET|ECONNREFUSED|EPIPE/.test(err.code || err.message)) throw err;
            await sleep(200 * i);
        }
    }
}

function postJson(pathname, payload) {
    const body = JSON.stringify(payload);
    return withRetry(() => rawRequest({
        host: '127.0.0.1', port: PORT, path: pathname, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, body));
}

function get(pathname) {
    return withRetry(() => rawRequest({ host: '127.0.0.1', port: PORT, path: pathname, method: 'GET' }));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Build a Meta webhook notification for one inbound message. */
function inbound(message) {
    return {
        object: 'whatsapp_business_account',
        entry: [{
            id: '111',
            changes: [{
                field: 'messages',
                value: {
                    messaging_product: 'whatsapp',
                    metadata: { display_phone_number: '911111111111', phone_number_id: '222' },
                    contacts: [{ profile: { name: 'E2E Tester' }, wa_id: message.__from }],
                    messages: [{
                        from: message.__from,
                        id: `wamid.IN_${Math.floor(Math.random() * 1e9)}`,
                        timestamp: '1764576000',
                        ...(({ __from, ...rest }) => rest)(message)
                    }]
                }
            }]
        }]
    };
}

// ── Assertions ────────────────────────────────────────────────────────────
// server.js installs a console shim keyed on LOG_LEVEL, so the report writes to
// stdout directly (same convention as testHealth.js) and cannot be redacted.
let passed = 0, failed = 0;
const say = (line) => process.stdout.write(line + '\n');
function check(cond, label) {
    if (cond) { say(`   \u2705 ${label}`); passed++; }
    else { say(`   \u274c ${label}`); failed++; }
}
const sendsTo = (phone) => graphPosts.filter(p => p.body && String(p.body.to).endsWith(phone.slice(-10)));
const redirectsTo = (phone) => sendsTo(phone).filter(p => p.body.type === 'text' && String(p.body.text.body).startsWith(SENTINEL));
// Boot runs initializeDatabase(), which is full of CREATE INDEX / ALTER TABLE on
// support_tickets. Only statements issued after the webhooks start can be
// attributed to the inbound flow, and only DML counts as touching the table.
let bootMark = 0;
const isDML = (q) => /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)/i.test(q.sql);
const ticketQueries = () => sqlLog.slice(bootMark).filter(q => isDML(q) && /support_tickets/.test(q.sql));
const writesAfterBoot = () => {
    const by = {};
    sqlLog.slice(bootMark).filter(q => q.write).forEach(q => {
        const t = (q.sql.match(/(?:INTO|UPDATE|DELETE FROM)\s+(\w+)/i) || [])[1] || 'other';
        by[t] = (by[t] || 0) + 1;
    });
    return Object.entries(by).map(([k, v]) => `${k}(${v})`).join(', ') || 'none';
};
const knownWriteTargets = () => {
    const other = sqlLog.slice(bootMark).filter(q => q.write && !/(customers|messages|conversations|store_shoppers)/.test(q.sql));
    [...new Set(other.map(q => q.sql.slice(0, 90)))].forEach(sql => say(`      other write: ${sql}`));
};

(async () => {
    // Boot the real app.
    require(path.join(ROOT, 'server.js'));

    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
        await sleep(250);
        try { up = (await get('/health')).status === 200; } catch (e) { up = false; }
    }
    assert.ok(up, 'server did not come up');
    bootMark = sqlLog.length;   // everything before this is initializeDatabase()
    say(`\n━━━ Live server up on ${PORT} (pg + axios simulated; ${bootMark} boot statements ignored) ━━━`);

    // Seed one pending order for the button-click phone.
    tables.store_shoppers.push({
        id: 'shop_e2e_1', phone: '+919999990002', order_id: '42001', status: 'pending',
        created_at: new Date().toISOString(), confirmation_sent_at: new Date().toISOString(),
        customer_message: '', payment_method: 'COD'
    });
    // Seed an open edit capture for the edit-follow-up phone.
    tables.conversations.push(
        { id: nextId++, customer_phone: '+919999990005', state: 'awaiting_edit_details', context: JSON.stringify({ order_id: '42001' }) },
        { id: nextId++, customer_phone: '+919999990006', state: 'awaiting_support_query', context: '{}' }
    );
    tables.store_shoppers.push({
        id: 'shop_e2e_2', phone: '+919999990005', order_id: '42001', status: 'edit_details',
        created_at: new Date().toISOString(), confirmation_sent_at: new Date().toISOString(),
        customer_message: '', response_count: 0
    });

    // ── 1. A support question through the real webhook ────────────────────
    say('\n━━━ 1: support question arrives at POST /webhook ━━━');
    const A = '919999990001';
    const beforeQ = sqlLog.length;
    const res1 = await postJson('/webhook', inbound({ __from: A, type: 'text', text: { body: 'My order arrived damaged, what do I do?' } }));
    await sleep(600);
    check(res1.status === 200, `webhook accepted the message (${res1.status})`);
    check(redirectsTo(A).length === 1, `exactly one redirect sent (got ${redirectsTo(A).length})`);
    const aText = (redirectsTo(A)[0] || {}).body?.text?.body || '';
    check(aText.includes(LOGIN_URL), 'the real Graph payload carries the login URL');
    check(sendsTo(A).every(p => p.body.type === 'text'), 'only a text message went out (no ticket, no AI reply)');
    check(tables.messages.some(m => m.customer_phone === `+${A}` && m.message_type === 'incoming'), 'inbound stored on the thread');
    check(!sqlLog.slice(beforeQ).some(q => /support_tickets/.test(q.sql)), 'no ticket SQL for a question');
    check(!sqlLog.slice(beforeQ).some(q => /ai_usage_log|ai_store|embeddings/.test(q.sql)), 'no AI bookkeeping for a question');

    // ── 2. Cooldown against the stored row (real query, real table) ───────
    say('\n━━━ 2: same customer keeps messaging ━━━');
    await postJson('/webhook', inbound({ __from: A, type: 'text', text: { body: 'hello?? are you there' } }));
    await sleep(600);
    check(redirectsTo(A).length === 1, 'still only one redirect in the window (cooldown read the messages table)');
    check(tables.messages.filter(m => m.customer_phone === `+${A}` && m.message_type === 'incoming').length === 2, 'both messages still logged');
    check(ticketQueries().length === 0, 'still no ticket SQL anywhere');

    // ── 3. Order-template button click is NOT deflected ───────────────────
    say('\n━━━ 3: quick-reply button "Confirm Order" ━━━');
    const B = '919999990002';
    const beforeB = graphPosts.length;
    await postJson('/webhook', inbound({ __from: B, type: 'button', button: { payload: 'Confirm Order', text: 'Confirm Order' } }));
    await sleep(700);
    const bSends = graphPosts.slice(beforeB);
    check(redirectsTo(B).length === 0, 'no redirect for a template reply');
    check(bSends.some(p => /Order Confirmed/.test(String(p.body?.text?.body || ''))), 'confirm ack went out');
    const shopper = tables.store_shoppers.find(r => r.id === 'shop_e2e_1');
    check(shopper && shopper.status === 'confirmed', `store_shoppers row became confirmed (is ${shopper && shopper.status})`);

    // ── 4. A menu tap no longer files a junk ticket ───────────────────────
    say('\n━━━ 4: list-menu tap on "Contact Support" ━━━');
    const C = '919999990003';
    await postJson('/webhook', inbound({
        __from: C, type: 'interactive',
        interactive: { type: 'list_reply', list_reply: { id: 'menu_contact_support', title: 'Contact Support' } }
    }));
    await sleep(600);
    check(redirectsTo(C).length === 1, 'menu tap gets the redirect');
    check(tables.support_tickets.length === 0, 'no ticket row created (this used to file the literal button id)');

    // ── 5. Inbound photo ──────────────────────────────────────────────────
    say('\n━━━ 5: photo with no caption ━━━');
    const D = '919999990004';
    await postJson('/webhook', inbound({ __from: D, type: 'image', image: { id: 'MEDIA_E2E_1', caption: '' } }));
    await sleep(800);
    check(redirectsTo(D).length === 1, 'photo-only message gets the redirect');
    check(mediaSaves.length === 0, 'the attachment was not saved to any ticket');
    check(tables.support_tickets.length === 0, 'still no ticket row');

    // ── 6. Edit-details follow-up still captured ──────────────────────────
    say('\n━━━ 6: "Edit Details" then a typed change ━━━');
    const E = '919999990005';
    const beforeE = graphPosts.length;
    await postJson('/webhook', inbound({ __from: E, type: 'text', text: { body: 'change size to L and address is now 5 MG Road' } }));
    await sleep(600);
    check(graphPosts.slice(beforeE).some(p => /Edit Request Received/.test(String(p.body?.text?.body || ''))), 'edit ack went out');
    check(redirectsTo(E).length === 0, 'no redirect while the edit capture is open');
    const shop2 = tables.store_shoppers.find(r => r.id === 'shop_e2e_2');
    check(shop2 && /5 MG Road/.test(String(shop2.customer_message || '')), 'edit text written to the shopper row');
    const shop1 = tables.store_shoppers.find(r => r.id === 'shop_e2e_1');
    check(shop1 && !shop1.customer_message, `the UPDATE targeted only that number's row (other order message: ${JSON.stringify(shop1 && shop1.customer_message)})`);

    // ── 7. Stale support state cleared, not honoured ──────────────────────
    say('\n━━━ 7: number stuck in the retired ticket flow ━━━');
    const F = '919999990006';
    await postJson('/webhook', inbound({ __from: F, type: 'text', text: { body: 'I want to return my shoes' } }));
    await sleep(600);
    const convF = tables.conversations.find(c => c.customer_phone === `+${F}`);
    check(convF && convF.state === null, 'legacy awaiting_support_query state was cleared');
    check(redirectsTo(F).length === 1, 'and the customer was redirected');

    // ── 8. A failure mid-handler still reaches the customer ───────────────
    say('\n━━━ 8: the database throws while the message is being routed ━━━');
    const G = '919999990007';
    const beforeG = graphPosts.length;
    failConversationsRead = true;
    await postJson('/webhook', inbound({ __from: G, type: 'text', text: { body: 'are you there??' } }));
    await sleep(600);
    failConversationsRead = false;
    const gSends = graphPosts.slice(beforeG);
    check(gSends.some(p => /encountered an issue/i.test(String(p.body?.text?.body || ''))),
        'the fallback apology actually went out (before the scope fix the catch threw ReferenceError and sent nothing)');
    check(gSends.every(p => p.body.type === 'text'), 'only text was sent on the failure path');
    check(ticketQueries().length === 0, 'a failure still does not create a ticket');

    // ── 9. Channel-wide guarantees ────────────────────────────────────────
    say('\n━━━ 9: across every scenario ━━━');
    say(`   ℹ️  writes issued by the inbound flow: ${writesAfterBoot()}`);
    if (process.env.E2E_DEBUG) {
        knownWriteTargets();
        say('   ℹ️  exact Graph text payload sent:\n' + String((redirectsTo(A)[0] || {}).body?.text?.body).replace(/^/gm, '      | '));
    }
    check(tables.support_tickets.length === 0, `zero rows in support_tickets (got ${tables.support_tickets.length})`);
    check(ticketQueries().length === 0, `zero live queries touched support_tickets (got ${ticketQueries().length}: ${ticketQueries().slice(0, 2).map(q => q.sql.slice(0, 60)).join(' | ')})`);
    const aiCall = externalCalls.filter(c => /generativelanguage|gemini|groq|openai|anthropic|ollama|deepinfra|huggingface/i.test(String(c.url)));
    check(aiCall.length === 0, `no AI host was ever called (got ${aiCall.length}: ${aiCall.map(c => c.url).join(', ')})`);
    say(`   ℹ️  non-Graph egress during boot/run: ${externalCalls.length ? [...new Set(externalCalls.map(c => String(c.url).replace(/https?:\/\/([^/]+).*/, '$1')))].join(', ') : 'none'}`);
    check(graphPosts.length > 0 && graphPosts.every(p => p.body.messaging_product === 'whatsapp'), 'every outbound was a WhatsApp message');

    say(`\n━━━ RESULT: ${passed} passed, ${failed} failed ━━━`);
    process.exit(failed ? 1 : 0);
})().catch(err => {
    console.error('\nE2E crashed:', err);
    console.error('   last SQL:', sqlLog[sqlLog.length - 1]);
    process.exit(1);
});
