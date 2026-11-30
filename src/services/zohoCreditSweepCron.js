const cron = require('node-cron');
const zohoReturnService = require('./zohoReturnService');

/**
 * Hourly safety net for credit notes the invoice refused.
 *
 * Exists because the application is attempted exactly ONCE, inline, seconds
 * after the note is created. On a paid order there is no balance to apply it
 * against, Books rejects it, and nothing ever looked again — the note sits
 * `open` as unused customer credit while the invoice still reads as if the
 * return never happened. That is what customers and staff report as "returns
 * aren't registering in Zoho".
 *
 * The live path can also lose the attempt to a rate limit, an invoice that had
 * not finished syncing, or a restart between the two calls. The sweep walks the
 * oldest flagged return first, re-reads the LIVE invoice (a reversed payment or
 * a chargeback days later is what makes an old note applicable), and stops when
 * the daily Zoho budget is spent.
 *
 * It never refunds and never voids — those move real money and stay a human
 * decision. Anything it cannot apply goes out as `refundOwed` in the log, which
 * is a label for credit already settled by coupon, not a payout task.
 *
 * Runs at :40 — the cancel sweep takes :00, the shipment cron :00/:30 and the
 * COD sweep :20, so no two Zoho-writing sweeps queue at the same moment.
 */
class ZohoCreditSweepCron {
    init() {
        console.log('🧾 Initializing Zoho Credit-Note Sweep Cron...');

        cron.schedule('40 * * * *', async () => {
            console.log('🧾 Running Zoho credit-note sweep (unapplied credit notes → invoice)...');
            try {
                // dryRun false on the tick: a note→invoice application is the
                // write the live path already intended, not a new decision.
                const result = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false });
                if (result.skipped) {
                    console.log(`⏭️  Zoho credit-note sweep skipped: ${result.skipped}`);
                    return;
                }
                const used = process.memoryUsage();
                console.log(`[MEMORY] After Zoho credit-note sweep - RSS: ${Math.round(used.rss / 1024 / 1024)}MB, Heap Used: ${Math.round(used.heapUsed / 1024 / 1024)}MB`);
            } catch (error) {
                console.error('❌ Error in Zoho credit-note sweep cron:', error.message);
            }
        });

        console.log('✅ Zoho Credit-Note Sweep Cron Scheduled (Every hour at :40)');
    }
}

module.exports = new ZohoCreditSweepCron();
