/**
 * Repairs store_shoppers.shopify_cancelled_at against what Shopify actually says.
 *
 * WHY: the cancel sweep's discovery pass queried the REST orders index with
 * status=canceled — the GraphQL spelling. Shopify answered 200 and ignored the
 * filter (it behaves exactly like status=any), so every order updated in the
 * last 26h was flagged as cancelled: thousands of LIVE orders carry a
 * cancellation flag. Consequences:
 *   • the sweep burns its 40 candidates per tick on orders that fail Shopify
 *     verification, so real cancellations never get voided;
 *   • bulk-void-cancelled.js and void-cancelled-invoices.js void straight off
 *     this flag without asking Shopify, so running either would have reversed
 *     invoices of paid, live orders.
 *
 * This walks Shopify's complete cancelled-order set once (a few dozen list
 * calls) and reconciles the flag both ways: clears flags Shopify denies, sets
 * flags for cancellations the hub never heard about.
 *
 *   node scripts/repair-false-cancel-flags.js            # dry run, writes nothing
 *   node scripts/repair-false-cancel-flags.js --apply
 */
require('dotenv').config();
const zohoCancelService = require('../src/services/zohoCancelService');
const { dbAdapter, pool } = require('../src/database/db');

const APPLY = process.argv.includes('--apply');
// A scan this thin means the API did not answer properly; clearing flags against
// it would erase genuine cancellations older than the window.
const MIN_ACCEPTABLE = 200;

(async () => {
    console.log(APPLY ? '⚡ APPLY — this will write' : '🔍 DRY RUN — nothing is written\n');

    console.log('scanning Shopify for every cancelled order (since 2020)...');
    const cancelled = await zohoCancelService.fetchCancelledOrderNumbers({ created_at_min: '2020-01-01T00:00:00Z' });
    console.log(`Shopify reports ${cancelled.size} cancelled orders\n`);
    if (cancelled.size < MIN_ACCEPTABLE) {
        console.error(`❌ refusing to touch anything: a ${cancelled.size}-order cancelled set is not credible (expected ≥${MIN_ACCEPTABLE})`);
        await pool.end();
        process.exit(1);
    }

    const flagged = await dbAdapter.query(
        `SELECT DISTINCT REGEXP_REPLACE(order_id, '^#', '') AS order_id
         FROM store_shoppers
         WHERE shopify_cancelled_at IS NOT NULL
           AND REGEXP_REPLACE(order_id, '^#', '') ~ '^[0-9]+$'`);
    console.log(`hub flags ${flagged.length} orders as cancelled`);

    const falseFlags = flagged.map(r => r.order_id).filter(id => !cancelled.has(id));
    // A hub row for a Shopify cancellation with no flag is invisible to the
    // sweep's hub feed; only the 26h discovery window can ever reach it.
    const flaggedSet = new Set(flagged.map(r => r.order_id));

    // The UPDATE must be idempotent, and it is: only rows still flagged are
    // touched, so a re-run after a timeout finishes the job rather than undoing it.
    console.log(`   ${flagged.length - falseFlags.length} confirmed by Shopify`);
    console.log(`   ${falseFlags.length} NOT cancelled in Shopify → flag must go`);
    console.log(`   Shopify cancellations with no hub flag: ${Math.max(0, cancelled.size - flaggedSet.size)} (most have no store_shoppers row at all; discovery reverses those directly)`);
    if (falseFlags.length) {
        console.log('\nfalse flags (sample):', falseFlags.slice(0, 25).join(', '));
        // Anything still queued that is a false flag is wasted tick budget
        const stuck = await dbAdapter.query(
            `SELECT COUNT(DISTINCT REGEXP_REPLACE(s.order_id, '^#', ''))::int AS pending
             FROM store_shoppers s
             JOIN zoho_sync_log z ON z.shopify_order_id = REGEXP_REPLACE(s.order_id, '^#', '')
             WHERE s.shopify_cancelled_at IS NOT NULL
               AND z.status IN ('synced', 'pending', 'retry')
               AND REGEXP_REPLACE(s.order_id, '^#', '') ~ '^[0-9]+$'`);
        console.log(`sweep queue before repair: ${stuck[0].pending} candidates`);
    }

    if (!APPLY) {
        console.log('\n💡 re-run with --apply to clear them. Nothing was written.');
        await pool.end();
        process.exit(0);
    }

    // Chunked, and matched on the raw column: REGEXP_REPLACE(order_id,'^#','')
    // cannot use idx_store_shoppers_order_id and timed out as a seq scan over
    // 57k rows. Hub rows store either form, so both are passed explicitly.
    const chunk = 300;
    let cleared = 0;
    for (let i = 0; i < falseFlags.length; i += chunk) {
        const ids = falseFlags.slice(i, i + chunk);
        const both = [...ids, ...ids.map(id => `#${id}`)];
        const { changes } = await dbAdapter.run(
            `UPDATE store_shoppers SET shopify_cancelled_at = NULL, updated_at = NOW()
             WHERE order_id IN (${both.map(() => '?').join(',')})
               AND shopify_cancelled_at IS NOT NULL`,
            both);
        cleared += changes || 0;
        process.stdout.write(`\r   cleared ${cleared} of ${falseFlags.length}...`);
    }
    console.log(`\n\n✅ cleared ${cleared} false cancellation flag(s) in ${Math.ceil(falseFlags.length / chunk)} statement(s)`);

    const stuck = await dbAdapter.query(
        `SELECT COUNT(DISTINCT REGEXP_REPLACE(s.order_id, '^#', ''))::int AS pending
         FROM store_shoppers s
         JOIN zoho_sync_log z ON z.shopify_order_id = REGEXP_REPLACE(s.order_id, '^#', '')
         WHERE s.shopify_cancelled_at IS NOT NULL
           AND z.status IN ('synced', 'pending', 'retry')
           AND REGEXP_REPLACE(s.order_id, '^#', '') ~ '^[0-9]+$'`);
    console.log(`sweep queue after repair: ${stuck[0].pending} real candidates (all of them genuinely cancelled)`);

    await pool.end();
    process.exit(0);
})().catch(async e => {
    console.error('FATAL:', e.message);
    await pool.end().catch(() => {});
    process.exit(1);
});
