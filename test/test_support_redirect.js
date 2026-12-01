/**
 * Test: WhatsApp is no longer a support channel.
 *
 * Every inbound that is NOT a reply on the order-confirmation template must
 *   - create / append NO support ticket,
 *   - run NO AI suggestion,
 *   - store NO attachment,
 *   - get the "log in and raise a ticket" redirect, at most once per 24h.
 *
 * The template flow stays: Confirm / Cancel / Edit clicks and the Edit-details
 * free-text follow-up are still handled on WhatsApp.
 *
 * Fully isolated: DB adapter, WhatsApp service and media service are stubbed.
 * No real DB connection, no real WhatsApp calls.
 *
 * Run: node test/test_support_redirect.js
 */
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..');
const PHONE = '919999999999';
const ORDER = '42001';

const SENTINEL = '🎧 *OFFCOMFRT — Support has moved*';

// ── In-memory state ────────────────────────────────────────────────────────
let convState = null;          // conversations.state for this phone
let alreadyRedirected = false; // a redirect already went out inside the window
let shopperMessage = '';       // store_shoppers.customer_message
let rows;                      // every dbAdapter.insert / update we care about
let ticketSql;                 // any SQL that touches support_tickets
let convCleared;               // legacy conversation-state clears
let sent;                      // WhatsApp sends: { to, text, logType }
let mediaSaves;                // mediaService.saveAttachment calls

function reset(opts = {}) {
    convState = opts.convState || null;
    alreadyRedirected = !!opts.alreadyRedirected;
    shopperMessage = '';
    rows = [];
    ticketSql = [];
    convCleared = [];
    sent = [];
    mediaSaves = [];
}

// ── Stub dbAdapter ─────────────────────────────────────────────────────────
const dbAdapter = {
    async query(sql, params = []) {
        if (sql.includes('support_tickets')) { ticketSql.push(sql); return []; }

        if (sql.startsWith('SELECT state FROM conversations')) {
            return convState ? [{ state: convState }] : [];
        }
        if (sql.startsWith('SELECT context FROM conversations')) {
            return [{ context: JSON.stringify({ order_id: ORDER }) }];
        }
        if (sql.includes('UPDATE conversations SET state = NULL')) {
            convCleared.push(sql);
            convState = null;
            return [];
        }
        if (sql.includes('INSERT INTO conversations')) {
            rows.push({ table: 'conversations', kind: 'insert', sql, params });
            return [];
        }
        // Cooldown probe over the messages table
        if (sql.includes('FROM messages') && sql.includes('LIKE')) {
            return alreadyRedirected ? [{ id: 7 }] : [];
        }
        // Edit-details capture: read the shopper row, then write it back
        if (sql.includes('SELECT response_count, customer_message, phone FROM store_shoppers')) {
            return [{ response_count: 0, customer_message: shopperMessage, phone: PHONE }];
        }
        if (sql.includes('UPDATE store_shoppers')) {
            const [updatedMessage, , , , targetOrder] = params;
            rows.push({ table: 'store_shoppers', kind: 'update', customer_message: updatedMessage, order_id: targetOrder });
            shopperMessage = updatedMessage;
            return [];
        }
        // Order-template button resolution
        if (sql.includes('LEFT JOIN shopper_confirmations')) {
            return [{ id: 'shop_1', order_id: ORDER, order_placed_at: new Date().toISOString(), confirmation_sent_at: new Date().toISOString() }];
        }
        if (sql.includes('FROM orders WHERE order_id = ? AND (awb')) return [];
        if (sql.includes('follow_up_recipients') || sql.includes('follow_up_campaigns')) return [];
        return [];
    },
    async insert(table, row) {
        rows.push({ table, kind: 'insert', row });
        return { id: 1 };
    },
    async update(table, data, where) {
        rows.push({ table, kind: 'update', data, where });
        return { changes: 1 };
    },
    async select() { return []; }
};

// ── Stub messageHandler's dependencies ────────────────────────────────────
function stub(rel, exportsObj) {
    const abs = path.resolve(root, rel);
    const m = new Module(abs);
    m.filename = abs;
    m.loaded = true;
    m.exports = exportsObj;
    require.cache[abs] = m;
}

stub('src/services/whatsappService.js', {
    sendMessage: async (to, text, logType = 'outgoing') => { sent.push({ to, text, logType }); return { ok: true }; },
    sendTemplate: async () => ({ ok: true }),
    sendImage: async () => ({ ok: true }),
    sendButtonMessage: async () => ({ ok: true }),
    sendListMessage: async () => ({ ok: true }),
    sendCtaUrlMessage: async () => ({ ok: true })
});
stub('src/services/mediaService.js', {
    saveAttachment: async (payload) => { mediaSaves.push(payload); return { id: 1 }; }
});
stub('src/services/followUpService.js', {});
stub('src/services/languageService.js', { translate: (key) => key });
stub('src/services/supportMediaService.js', { registerIncoming: async () => ({ ok: true }) });
stub('src/models/Customer.js', {
    getOrCreate: async () => ({ phone: PHONE, name: 'Tester', preferred_language: 'en' }),
    findByPhone: async () => ({ phone: PHONE })
});
stub('src/database/db.js', { dbAdapter });
stub('src/utils/cache.js', { invalidateCache: () => {}, invalidateCachePrefix: () => {} });

const messageHandler = require('../src/handlers/messageHandler');

// ── Test helpers ───────────────────────────────────────────────────────────
let passed = 0, failed = 0;
function assert(cond, label) {
    if (cond) { console.log(`   ✅ ${label}`); passed++; }
    else { console.log(`   ❌ ${label}`); failed++; }
}
const redirectSends = () => sent.filter(s => s.text && s.text.startsWith(SENTINEL));
const incomingLogs = () => rows.filter(r => r.table === 'messages' && r.row && r.row.message_type === 'incoming');

(async () => {
    console.log('\n━━━ Test 1: a support question raises no ticket, gets the redirect ━━━');
    reset();
    await messageHandler.processMessage(PHONE, 'My order arrived damaged, what do I do?');
    assert(redirectSends().length === 1, `exactly one redirect sent (got ${redirectSends().length})`);
    assert(redirectSends()[0].text.includes('https://offcomfrt.in/account/login'), 'redirect links to the account login page');
    assert(redirectSends()[0].text.includes('buttons on your order message'), 'redirect keeps the template buttons alive');
    assert(ticketSql.length === 0, 'no SQL touched support_tickets');
    assert(incomingLogs().length === 1, 'the inbound message is still logged on the thread');
    assert(rows.every(r => !(r.table === 'messages' && r.row && r.row.message_type === 'manual_reply')), 'no phantom agent reply stored');

    console.log('\n━━━ Test 2: the redirect is capped at one per window ━━━');
    reset({ alreadyRedirected: true });
    await messageHandler.processMessage(PHONE, 'hello?? are you there');
    assert(redirectSends().length === 0, 'second question in the window sends nothing');
    assert(incomingLogs().length === 1, 'but the message is still logged');
    assert(ticketSql.length === 0, 'and still no ticket');

    console.log('\n━━━ Test 3: an order-template button click is NOT deflected ━━━');
    reset();
    await messageHandler.processMessage(PHONE, 'shop_confirm');
    assert(redirectSends().length === 0, 'no redirect for a template reply');
    assert(sent.some(s => /Order Confirmed|No Pending Orders/.test(s.text || '')), 'confirm click reached its own handler');
    assert(rows.some(r => r.table === 'store_shoppers'), 'the shopper row was written');

    console.log('\n━━━ Test 4: the Edit-details follow-up is still captured on WhatsApp ━━━');
    reset({ convState: 'awaiting_edit_details' });
    await messageHandler.processMessage(PHONE, 'change size to L and address is now 5 MG Road');
    assert(redirectSends().length === 0, 'no redirect while the edit capture is open');
    assert(sent.some(s => (s.text || '').includes('Edit Request Received')), 'edit ack sent as before');
    assert(rows.some(r => r.table === 'store_shoppers' && /5 MG Road/.test(r.customer_message || '')), 'edit text stored on the shopper row');

    console.log('\n━━━ Test 5: media with no caption is not stored, only deflected ━━━');
    reset();
    await messageHandler.processMessage(PHONE, '', 'Tester', {
        fileUrl: 'https://cdn.example/damage.jpg', fileType: 'image', fileName: 'damage.jpg',
        fileSize: 1234, mimeType: 'image/jpeg', cloudinaryPublicId: 'abc123'
    });
    assert(redirectSends().length === 1, 'photo-only message gets the redirect');
    assert(mediaSaves.length === 0, 'the attachment is not saved to a ticket');
    assert(ticketSql.length === 0, 'no ticket lookup or insert for media');

    console.log('\n━━━ Test 6: a photo sent as the edit request keeps its link ━━━');
    reset({ convState: 'awaiting_edit_details' });
    await messageHandler.processMessage(PHONE, '', 'Tester', {
        fileUrl: 'https://cdn.example/address.jpg', fileType: 'image'
    });
    assert(redirectSends().length === 0, 'edit capture still owns the message');
    assert(rows.some(r => r.table === 'store_shoppers' && /https:\/\/cdn\.example\/address\.jpg/.test(r.customer_message || '')), 'photo link recorded for the team');

    console.log('\n━━━ Test 7: a stale support-capture state is cleared, not honoured ━━━');
    reset({ convState: 'awaiting_support_query' });
    await messageHandler.processMessage(PHONE, 'I want to return my shoes');
    assert(convCleared.some(s => s.includes("'awaiting_support_query'")), 'legacy state cleared');
    assert(redirectSends().length === 1, 'and the customer is redirected');
    assert(ticketSql.length === 0, 'no ticket from the retired flow');

    console.log('\n━━━ Test 8: a menu-button label creates no junk ticket ━━━');
    reset();
    await messageHandler.processMessage(PHONE, 'menu_contact_support');
    assert(ticketSql.length === 0, 'menu reply no longer lands in support_tickets');
    assert(redirectSends().length === 1, 'it gets the redirect instead');

    console.log(`\n━━━ RESULT: ${passed} passed, ${failed} failed ━━━`);
    process.exit(failed ? 1 : 0);
})().catch(err => {
    console.error('Test crashed:', err);
    process.exit(1);
});
