const whatsappService = require('../services/whatsappService');
const followUpService = require('../services/followUpService');
const LanguageService = require('../services/languageService');
const Customer = require('../models/Customer');
const { dbAdapter } = require('../database/db');
const { sanitizeInput, normalizePhone, getPhoneVariations } = require('../utils/validators');
const { invalidateCache, invalidateCachePrefix } = require('../utils/cache');

// How long after an order is placed the Confirm/Cancel/Edit buttons stay usable.
const CONFIRMATION_WINDOW_HOURS = 24;

// ── WhatsApp is no longer a support channel ────────────────────────────────
// Anything inbound that is not a reply on the order-confirmation template is
// pointed at the customer's website account, where the ticket has to be raised
// so it lands on a portal thread instead of the WhatsApp inbox.
const SUPPORT_LOGIN_URL = 'https://offcomfrt.in/account/login';

// First line of the redirect, and the marker the cooldown lookup matches on —
// the send is logged as a plain 'outgoing' row whose content starts here.
const SUPPORT_REDIRECT_SENTINEL = '🎧 *OFFCOMFRT — Support has moved*';

// One redirect per number per window; anything later is logged only.
const SUPPORT_REDIRECT_HOURS = 24;

function supportRedirectMessage() {
    return [
        SUPPORT_REDIRECT_SENTINEL,
        '',
        '▫️ We no longer handle support requests on WhatsApp.',
        '▫️ Please log in to your account on our website and raise a ticket there — that is where our team replies, within *24 hours*:',
        SUPPORT_LOGIN_URL,
        '',
        '▫️ Ticket open already? Please reply on that thread instead of here.',
        '▫️ Confirming, cancelling or editing an order? The buttons on your order message still work in this chat.'
    ].join('\n');
}

// Wording used when a button click arrives after the window has closed.
function confirmationWindowExpiredMsg(orderId) {
    return `⏳ *This Order Is Past Our ${CONFIRMATION_WINDOW_HOURS}-Hour Window*

▫️ ${orderId ? `*Order ID:* ${orderId}\n` : ''}▫️ Confirm, cancel and edit requests are only automated within *${CONFIRMATION_WINDOW_HOURS} hours* of placing an order.
▫️ For any change now, please raise a ticket from your account:
${SUPPORT_LOGIN_URL}`;
}

class MessageHandler {
    // Main message processing entry point
    // Behavior: every inbound text creates (or appends to) a support ticket.
    // Exceptions: order-template button clicks (shop_confirm/cancel/edit) keep
    // their original automation, and the 48h conversation lock is still honored.
    async processMessage(phone, message, senderName = null, attachment = null) {
        try {
            // CRITICAL: Normalize phone to consistent format (+91XXXXXXXXXX)
            // This ensures all DB lookups and inserts match correctly
            const normalizedPhone = normalizePhone(phone) || phone;
            
            // Sanitize input
            const cleanMessage = sanitizeInput(message);

            // Allow empty messages through when there's a media attachment
            // (prevents storing "[image]" text while still saving the attachment)
            if (!cleanMessage && !attachment) return;

            // Ensure customer exists in database (use normalized phone)
            const customer = await Customer.getOrCreate(normalizedPhone, senderName);

            // Log incoming message for analytics/support (skip for media-only with no caption)
            if (cleanMessage) {
                console.log(`📥 [${normalizedPhone}] ${senderName || 'User'}: "${cleanMessage}"`);
                await this.logMessage(normalizedPhone, cleanMessage, 'incoming');
            } else if (attachment) {
                console.log(`📎 [${normalizedPhone}] ${senderName || 'User'}: media attachment (${attachment.fileType})`);
            }

            // Identify shopper template-button clicks (these keep their existing flow)
            const buttonCommandMap = {
                'shop_confirm': 'shop_confirm',
                'confirm order': 'shop_confirm',
                'shop_cancel': 'shop_cancel',
                'cancel order': 'shop_cancel',
                'shop_edit': 'shop_edit',
                'edit details': 'shop_edit',
                'edit details(size, add.)': 'shop_edit',

            };
            const buttonCommand = buttonCommandMap[cleanMessage.toLowerCase()] || null;

            // Phone variations because store_shoppers may hold a different format.
            const phoneVariations = getPhoneVariations(normalizedPhone);

            // The 48-hour conversation lock used to return here for any free-text
            // message — which also swallowed the Edit-details follow-up below, since
            // the lock is set when the confirmation goes out. It is retired: text
            // that is not a button click now reaches the support redirect, which
            // rate-limits itself instead of going silent.

            // Get conversation state — still needed so the edit-details capture
            // (set by the shop_edit case) can collect the customer's free-text edit.
            const convRows = await dbAdapter.query(
                'SELECT state FROM conversations WHERE customer_phone = ? ORDER BY updated_at DESC LIMIT 1',
                [normalizedPhone]
            );
            const convState = convRows?.[0]?.state || null;

            // A caption-less photo sent as the edit request is still the customer's
            // evidence, so it is captured as a link the team can open.
            const editText = cleanMessage || (attachment
                ? `[${attachment.fileType}]${attachment.fileUrl ? ' ' + attachment.fileUrl : ''}`
                : '');

            // Capture edit-details follow-up text after the customer pressed Edit Details
            if (convState === 'awaiting_edit_details' && !buttonCommand && editText) {
                const now = new Date().toISOString();
                try {
                    const convContextRows = await dbAdapter.query(
                        'SELECT context FROM conversations WHERE customer_phone = ? ORDER BY updated_at DESC LIMIT 1',
                        [normalizedPhone]
                    );
                    let targetOrderId = null;
                    try {
                        const context = JSON.parse(convContextRows?.[0]?.context || '{}');
                        targetOrderId = context.order_id;
                    } catch (e) {}

                    // Use phone variations for store_shoppers lookup
                    const shopperRows = await dbAdapter.query(
                        'SELECT response_count, customer_message, phone FROM store_shoppers WHERE phone = ANY(?) AND order_id = ?',
                        [phoneVariations, targetOrderId]
                    );
                    const currentCount = shopperRows?.[0]?.response_count || 0;
                    const existingMessage = shopperRows?.[0]?.customer_message || '';
                    const actualPhone = shopperRows?.[0]?.phone || normalizedPhone;
                    const updatedMessage = existingMessage
                        ? `${existingMessage}\n---\n${editText}`
                        : editText;

                    await dbAdapter.query(
                        `UPDATE store_shoppers 
                         SET customer_message = ?, 
                             last_response_at = ?,
                             response_count = ?
                         WHERE phone = ? AND order_id = ?`,
                        [updatedMessage, now, currentCount + 1, actualPhone, targetOrderId]
                    );
                    console.log(`[EDIT] Captured edit request from ${normalizedPhone} for order ${targetOrderId}: ${editText.substring(0, 50)}...`);
                } catch (dbErr) {
                    console.error('[EDIT] Failed to save edit request:', dbErr.message);
                }

                await dbAdapter.query(
                    'UPDATE conversations SET state = NULL WHERE customer_phone = ?',
                    [normalizedPhone]
                );

                await whatsappService.sendMessage(
                    normalizedPhone,
                    `📝 *Edit Request Received*\n\n▫️ *Thank you!*\n▫️ Your request has been saved:\n"${editText.substring(0, 100)}${editText.length > 100 ? '...' : ''}"\n\n▫️ Our team will review and update your order.`
                );
                return;
            }

            // Route the shopper button clicks to their existing handlers
            if (buttonCommand) {
                const lang = customer.preferred_language || 'en';
                await this.handleCommand(normalizedPhone, buttonCommand, senderName, lang);
                return;
            }

            // ── Everything else: WhatsApp is not a support channel ──────────
            // The inbound text is already logged above, so the thread keeps its
            // history. No ticket is created or appended to and no AI suggestion is
            // generated: the request has to be raised from the customer's website
            // account so it lands on a portal thread. Incoming media is left
            // unstored too — the customer is asked to attach it to the ticket.
            await this.redirectToWebsiteSupport(normalizedPhone, {
                hadAttachment: !!(attachment && attachment.fileUrl)
            });

        } catch (error) {
            // `normalizedPhone` is scoped to the try block, so the handler used to
            // throw a ReferenceError here instead of logging and falling back.
            console.error(`❌ [${phone}] Error processing message:`, error.message);
            if (error.response?.data) console.error('Meta API Error Details:', JSON.stringify(error.response.data, null, 2));

            // Best-effort fallback notification
            try {
                await whatsappService.sendMessage(
                    phone,
                    '📱 *OffComfrt*\n\n▫️ We encountered an issue processing your request.\n▫️ Please try again, or raise it from your account: https://offcomfrt.in/account/login'
                );
            } catch (sentErr) {
                console.error(`❌ [${phone}] Even fallback message failed:`, sentErr.message);
            }
        }
    }

    /**
     * Tell a WhatsApp sender to raise the request from their website account
     * instead of opening a support ticket here. Called for every inbound that is
     * not an order-template reply; the message itself is logged by
     * processMessage, so the thread still shows what was asked.
     *
     * Rate-limited to one redirect per SUPPORT_REDIRECT_HOURS per number. The
     * lookup reads the messages table for our own outgoing redirect (sent via
     * whatsappService, which logs it as message_type 'outgoing' starting with
     * SUPPORT_REDIRECT_SENTINEL), so the window survives a process restart and
     * needs no new column. Rendering-wise the row behaves like any other agent
     * message in both the admin and portal chat views.
     *
     * @returns {Promise<boolean>} true when the redirect was actually sent
     */
    async redirectToWebsiteSupport(normalizedPhone, options = {}) {
        // A number left in the retired in-WhatsApp ticket flow must not stay
        // pinned to it, or a stale state would keep short-circuiting this path.
        try {
            await dbAdapter.query(
                "UPDATE conversations SET state = NULL WHERE customer_phone = ? AND state IN ('awaiting_customer_question', 'awaiting_support_query')",
                [normalizedPhone]
            );
        } catch (err) {
            console.error('[SUPPORT REDIRECT] Failed to clear legacy conversation state:', err.message);
        }

        const since = new Date(Date.now() - SUPPORT_REDIRECT_HOURS * 60 * 60 * 1000).toISOString();
        try {
            const already = await dbAdapter.query(
                `SELECT id FROM messages
                 WHERE customer_phone = ANY(?) AND message_type = 'outgoing'
                   AND message_content LIKE ? AND created_at >= ?
                 LIMIT 1`,
                [getPhoneVariations(normalizedPhone), `${SUPPORT_REDIRECT_SENTINEL}%`, since]
            );
            if (already && already.length > 0) {
                console.log(`[SUPPORT REDIRECT] ${normalizedPhone} already redirected within ${SUPPORT_REDIRECT_HOURS}h — logged only${options.hadAttachment ? ' (media not stored)' : ''}`);
                return false;
            }
        } catch (err) {
            // Send anyway: repeating one redirect beats leaving them with nothing.
            console.error('[SUPPORT REDIRECT] Cooldown check failed:', err.message);
        }

        try {
            await whatsappService.sendMessage(normalizedPhone, supportRedirectMessage());
            console.log(`[SUPPORT REDIRECT] ${normalizedPhone} pointed at ${SUPPORT_LOGIN_URL}`);
            return true;
        } catch (err) {
            console.error(`[SUPPORT REDIRECT] Failed to send redirect to ${normalizedPhone}:`, err.message);
            return false;
        }
    }

    // Handle specific commands
    async handleCommand(phone, command, senderName, lang = 'en') {
        const { dbAdapter } = require('../database/db');
        const getDynamicTemplate = async (key, defaultFunc) => {
            try {
                const config = await dbAdapter.query('SELECT * FROM automation_config WHERE key = ?', [key]);
                if (config && config.length > 0) return JSON.parse(config[0].content);
            } catch (err) {}
            return { answer: defaultFunc(senderName) };
        };

        switch (command) {
            case 'welcome': {
                await this.sendMainMenu(phone, senderName, lang);
                break;
            }

            case 'menu': {
                await this.sendMainMenu(phone, senderName, lang);
                break;
            }

            case 'help': {
                // If user is non-English, use the translation. Otherwise, allow DB override for English.
                let helpMessageText;
                if (lang === 'en') {
                    const templateData = await getDynamicTemplate('help_message', helpMessage);
                    helpMessageText = templateData.answer || templateData.content;
                } else {
                    helpMessageText = LanguageService.translate('help', lang);
                }
                
                await this.sendRichResponse(phone, { answer: helpMessageText }, senderName);
                break;
            }

            case 'support': {
                // Retired as a ticket entry point — WhatsApp no longer collects
                // support queries. Kept so an old keyword or button pointing here
                // still sends the customer to their account.
                await whatsappService.sendMessage(phone, supportRedirectMessage());
                break;
            }

            case 'history':
                await orderHistoryHandler.handle(phone, null, lang);
                break;

            case 'status': {
                const statusPrompt = lang === 'en'
                    ? '📱 *OffComfrt*\n\n▫️ Please send your *Order ID* (e.g. 42000) to check status.\n\n▫️ Or select an option below.'
                    : '📱 *OffComfrt*\n\n' + LanguageService.translate('orderStatus', lang) + '\n\n▫️ Please send your Order ID.';
                await whatsappService.sendListMessage(
                    phone,
                    statusPrompt,
                    'Menu',
                    [{
                        title: 'Orders',
                        rows: [
                            { id: 'track_order', title: 'Track Order', description: 'Track your current order' },
                            { id: 'order_history', title: 'My Orders', description: 'View all your orders' }
                        ]
                    }],
                    null,
                    null
                );
                break;
            }

            case 'unsubscribe':
                await this.handleUnsubscribe(phone);
                break;

            case 'menu_language':
                await this.handleLanguageSelection(phone, null, null);
                break;

            case 'menu_contact_support': {
                // Same as 'support': the menu row now only points at the website.
                await whatsappService.sendMessage(phone, supportRedirectMessage());
                break;
            }

            case 'shop_confirm': {
                const confirmMsg = "Customer confirmed order via WhatsApp";
                const now = new Date().toISOString();
                
                // Resolve the ONE order this click belongs to — the order whose
                // confirmation message was most recently sent to this phone.
                // Never blanket-confirm by phone: customers with multiple orders
                // must confirm each order from its own message.
                const target = await this.resolveShopperForButtonClick(phone, 'pending');
                
                if (!target) {
                    console.log(`[WARN] No pending order found for ${phone} to confirm`);
                    await whatsappService.sendMessage(phone, "⚠️ *No Pending Orders*\n\n▫️ You don't have any pending orders to confirm.\n▫️ If you have multiple orders, please confirm each one separately.");
                    break;
                }

                // Only actionable within 24h of the order being placed
                if (!this.isWithinConfirmationWindow(target.order_placed_at)) {
                    console.log(`[CONFIRM] Blocked — order ${target.order_id} is older than ${CONFIRMATION_WINDOW_HOURS}h for ${phone}`);
                    await whatsappService.sendMessage(phone, confirmationWindowExpiredMsg(target.order_id));
                    break;
                }
                
                const targetOrderId = target.id;
                console.log(`[CONFIRM] Confirming order ${target.order_id} (row ${targetOrderId}) for ${phone}`);
                
                // Update only that specific order
                await dbAdapter.query(
                    `UPDATE store_shoppers 
                     SET status = 'confirmed', 
                         updated_at = ?,
                         confirmed_by = 'whatsapp',
                         customer_message = COALESCE(customer_message || '\n---\n', '') || ?,
                         response_count = COALESCE(response_count, 0) + 1,
                         last_response_at = ?
                     WHERE id = ?`,
                    [now, confirmMsg, now, targetOrderId]
                );
                
                // Clear shoppers cache so the confirmed status shows immediately in the hub
                invalidateCache('shoppers');
                
                // Update follow-up recipients if this was from a follow-up campaign
                await this.updateFollowUpResponse(phone, 'confirmed');
                
                // Echo the order ID so the customer knows exactly which order was confirmed
                const confirmedLabel = target.order_id ? `*Order ID:* ${target.order_id}\n` : '';
                await whatsappService.sendMessage(phone, `✅ *Order Confirmed*\n\n▫️ ${confirmedLabel}*Thank you for confirming your order.*\n▫️ We are processing it and will notify you once it has been shipped.`);
                break;
            }

            case 'shop_cancel': {
                const cancelMsg = "Customer requested cancellation via WhatsApp";
                const now = new Date().toISOString();
                
                // Resolve the ONE order this click belongs to — same rule as confirm:
                // match the order whose confirmation message was most recently sent.
                const target = await this.resolveShopperForButtonClick(phone, 'pending');
                
                if (!target) {
                    console.log(`[WARN] No pending order found for ${phone} to cancel`);
                    await whatsappService.sendMessage(phone, "⚠️ *No Pending Orders*\n\n▫️ You don't have any pending orders to cancel.\n▫️ If you need help with an existing order, please contact support.");
                    break;
                }

                // Only actionable within 24h of the order being placed
                if (!this.isWithinConfirmationWindow(target.order_placed_at)) {
                    console.log(`[CANCEL] Blocked — order ${target.order_id} is older than ${CONFIRMATION_WINDOW_HOURS}h for ${phone}`);
                    await whatsappService.sendMessage(phone, confirmationWindowExpiredMsg(target.order_id));
                    break;
                }
                
                const targetOrderId = target.id;
                console.log(`[CANCEL] Cancelling order ${target.order_id} (row ${targetOrderId}) for ${phone}`);
                
                // Update only that specific order.
                // Customer-initiated cancellations are stamped 'AUTO' so the hub
                // can tell them apart from manual (reason-entered) cancellations.
                await dbAdapter.query(
                    `UPDATE store_shoppers 
                     SET status = 'cancelled', 
                         updated_at = ?,
                         confirmed_by = 'whatsapp',
                         cancel_reason = 'AUTO',
                         customer_message = COALESCE(customer_message || '\n---\n', '') || ?,
                         response_count = COALESCE(response_count, 0) + 1,
                         last_response_at = ?
                     WHERE id = ?`,
                    [now, cancelMsg, now, targetOrderId]
                );
                
                // Clear shoppers cache so the cancelled status shows immediately in the hub
                invalidateCache('shoppers');
                
                // Update follow-up recipients if this was from a follow-up campaign
                await this.updateFollowUpResponse(phone, 'cancelled');

                // ── AUTO-REFUND for prepaid unshipped orders ──
                // If the customer cancelled before the order shipped and payment
                // was already captured, refund them immediately in Shopify.
                let autoRefunded = false;
                let autoRefundAmount = 0;
                try {
                    const shopperRows = await dbAdapter.select('store_shoppers', { id: targetOrderId }, { limit: 1 });
                    const shopper = shopperRows?.[0];
                    if (shopper && shopper.order_id) {
                        const pm = String(shopper.payment_method || '').trim().toLowerCase();
                        const isPrepaid = pm && !/cod|cash on delivery/.test(pm);
                        const shipped = await this.isOrderShipped(shopper.order_id);

                        if (isPrepaid && !shipped) {
                            console.log(`💰 [AUTO-REFUND] Order ${shopper.order_id} is prepaid + unshipped — initiating Shopify refund`);
                            const shopifyService = require('../services/shopifyService');
                            const result = await shopifyService.cancelAndRefundOrder(shopper.order_id, { refundPrepaid: true });

                            if (result.cancelled || result.alreadyCancelled) {
                                // Persist sync state so the hub shows the "Synced" badge
                                await dbAdapter.update('store_shoppers', {
                                    shopify_cancelled_at: new Date().toISOString(),
                                    shopify_refund_amount: result.refunded ? (result.refundAmount || null) : null,
                                    updated_at: new Date().toISOString()
                                }, { id: targetOrderId });
                                invalidateCache('shoppers');
                            }

                            if (result.refunded) {
                                autoRefunded = true;
                                autoRefundAmount = result.refundAmount || 0;
                                console.log(`💰 [AUTO-REFUND] ✅ Refunded ₹${autoRefundAmount} for order ${shopper.order_id}`);
                            } else if (result.refundSkipped) {
                                console.log(`💰 [AUTO-REFUND] Refund skipped for ${shopper.order_id}: ${result.refundSkipped}`);
                            } else if (result.error) {
                                console.error(`💰 [AUTO-REFUND] ❌ Failed for ${shopper.order_id}: ${result.error}`);
                            }
                        }
                    }
                } catch (refundErr) {
                    // Never block the cancel flow on a refund failure — log and continue
                    console.error(`💰 [AUTO-REFUND] Error for order ${target.order_id}:`, refundErr.message);
                }

                // Send acknowledgment — mention refund if one was issued
                let cancelReply = `❌ *Order Cancellation*\n\n${target.order_id ? `▫️ *Order ID:* ${target.order_id}\n` : ''}▫️ *Order Cancellation Request Received.*\n`;
                if (autoRefunded) {
                    cancelReply += `▫️ *Refund of ₹${Number(autoRefundAmount).toLocaleString('en-IN')} has been initiated* to your original payment method.\n`;
                    cancelReply += `▫️ Please allow 5-7 business days for the refund to reflect.\n`;
                } else {
                    cancelReply += `▫️ Our team will process the cancellation.\n▫️ If the order has not been shipped yet, it will be cancelled shortly.\n`;
                }
                await whatsappService.sendMessage(phone, cancelReply);
                break;
            }

            case 'shop_edit': {
                // Resolve the order this click belongs to (any status for edits)
                const recentShopper = await this.resolveShopperForButtonClick(phone, null);
                const targetOrderId = recentShopper?.order_id || null;
                const targetShopperId = recentShopper?.id || null;

                // Only actionable within 24h of the order being placed
                if (recentShopper && !this.isWithinConfirmationWindow(recentShopper.order_placed_at)) {
                    console.log(`[EDIT] Blocked — order ${targetOrderId} is older than ${CONFIRMATION_WINDOW_HOURS}h for ${phone}`);
                    await whatsappService.sendMessage(phone, confirmationWindowExpiredMsg(targetOrderId));
                    break;
                }

                // Block edits on orders that are already shipped — a late "Edit Details"
                // click must never flip a shipped order back out of the shipped bucket.
                if (targetOrderId && await this.isOrderShipped(targetOrderId)) {
                    console.log(`[EDIT] Blocked edit on shipped order ${targetOrderId} for ${phone}`);
                    await whatsappService.sendMessage(phone, `📦 *Order Already Shipped*\n\n▫️ *Order ID:* ${targetOrderId}\n▫️ Your order has already been shipped, so it can no longer be edited.`);
                    break;
                }

                if (targetShopperId) {
                    await dbAdapter.update('store_shoppers', { status: 'edit_details', updated_at: new Date().toISOString(), confirmed_by: 'whatsapp' }, { id: targetShopperId });
                    // Clear shoppers cache so the edit status shows immediately in the hub
                    invalidateCache('shoppers');
                }
                
                // Update follow-up recipients if this was from a follow-up campaign
                await this.updateFollowUpResponse(phone, 'edit_details');
                
                // Set conversation state to capture the edit request message
                try {
                    await dbAdapter.query(
                        'INSERT INTO conversations (customer_phone, state, context, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(customer_phone) DO UPDATE SET state = EXCLUDED.state, context = EXCLUDED.context, updated_at = CURRENT_TIMESTAMP',
                        [phone, 'awaiting_edit_details', JSON.stringify({ order_id: targetOrderId })]
                    );
                    console.log(`[EDIT] State set for ${phone}: awaiting_edit_details (order: ${targetOrderId})`);
                } catch (dbErr) {
                    console.error('[EDIT] Failed to set conversation state:', dbErr.message);
                }
                await whatsappService.sendMessage(phone, "📝 *Edit Order Details*\n\n▫️ *Edit Details Requested.*\n▫️ Please type the changes you would like to make (address, size, etc.)\n▫️ Our support team will update it for you.");
                break;
            }

            default:
                // Don't automatically send menu for unknown commands
                await whatsappService.sendMessage(
                    phone,
                    `📱 *OffComfrt*\n\n▫️ I didn't understand that command.\n▫️ Type *help* or *menu* to see available options.`,
                );
        }
    }

    // Handle size chart / measurement queries — redirect to support
    async handleSizeQuery(phone, message, lang = 'en') {
        const lowerMessage = message.toLowerCase();

        // Keywords that indicate the user is asking about sizing / measurements
        // 'size' alone is included so simple "Size" messages get redirected before
        // the FAQ handler returns the full size guide from the database
        const sizeKeywords = [
            'size', 'size chart', 'size guide', 'sizing chart', 'sizing guide',
            'fit guide', 'fit chart', 'measurements', 'measurement',
            'chest', 'waist', 'shoulder', 'sleeve',
            'dimensions', 'dimension', 'what size', 'which size',
            'fits me', 'will it fit', 'fitting', 'body size',
            'how to measure'
        ];

        const isSizeQuery = sizeKeywords.some(kw => lowerMessage.includes(kw));
        if (!isSizeQuery) return false;

        const sizeRedirectMsg = lang !== 'en'
            ? `📱 *OffComfrt*\n\n▫️ For sizing questions, please contact our support team.\n\n▫️ Type "support" to reach out.\n▫️ Our team will respond within *24 hours*.`
            : `📏 *Size Help*\n\n▫️ For sizing and measurement questions, please contact our support team.\n\n▫️ Type "support" to reach out.\n▫️ Our team will respond within *24 hours*.`;

        await whatsappService.sendMessage(phone, sizeRedirectMsg);
        return true;
    }

    // Handle request ID tracking (REQ-XXXX to REQ-XXXXXX)
    async handleRequestId(phone, message, lang = 'en') {
        // Match REQ- followed by 4-6 digits
        const requestIdPattern = /REQ-(\d{4,6})/i;
        const match = message.match(requestIdPattern);

        if (!match) return false;

        const requestId = match[0].toUpperCase(); // Full match: REQ-XXXX

        // Live status from the returns system (Supabase returns/exchanges tables)
        let statusLines = null;
        try {
            const returnRows = await dbAdapter.query(
                `SELECT order_id, status, pickup_scheduled_date, refund_amount, refund_status
                 FROM returns WHERE return_id = ? ORDER BY created_at DESC LIMIT 1`,
                [requestId]
            );
            const exchangeRows = await dbAdapter.query(
                `SELECT order_id, status, price_difference, payment_status, pickup_scheduled_date
                 FROM exchanges WHERE exchange_id = ? ORDER BY created_at DESC LIMIT 1`,
                [requestId]
            );

            const humanStatus = (s) => ({
                'pending_approval': 'Under Review',
                'approved': 'Approved',
                'pickup_scheduled': 'Pickup Scheduled',
                'rejected': 'Rejected',
                'completed': 'Completed',
                'initiated': 'Initiated'
            }[String(s).toLowerCase()] || String(s || 'Pending'));

            if (returnRows && returnRows.length > 0) {
                const r = returnRows[0];
                statusLines = [
                    `▫️ *Type:* Return`,
                    `▫️ *Order:* ${r.order_id || '—'}`,
                    `▫️ *Status:* ${humanStatus(r.status)}`,
                    r.pickup_scheduled_date ? `▫️ *Pickup:* ${String(r.pickup_scheduled_date).slice(0, 10)}` : null,
                    r.refund_amount != null ? `▫️ *Refund:* ₹${Number(r.refund_amount).toLocaleString('en-IN')} (${r.refund_status || 'pending'})` : null
                ].filter(Boolean);
            } else if (exchangeRows && exchangeRows.length > 0) {
                const e = exchangeRows[0];
                statusLines = [
                    `▫️ *Type:* Exchange`,
                    `▫️ *Order:* ${e.order_id || '—'}`,
                    `▫️ *Status:* ${humanStatus(e.status)}`,
                    e.pickup_scheduled_date ? `▫️ *Pickup:* ${String(e.pickup_scheduled_date).slice(0, 10)}` : null,
                    e.price_difference > 0 ? `▫️ *Extra Payment:* ₹${Number(e.price_difference).toLocaleString('en-IN')} (${e.payment_status || 'pending'})` : null,
                    e.price_difference < 0 ? `▫️ *Refund Due:* ₹${Math.abs(Number(e.price_difference)).toLocaleString('en-IN')}` : null
                ].filter(Boolean);
            }
        } catch (dbErr) {
            console.error(`[REQ TRACK] DB lookup failed for ${requestId}:`, dbErr.message);
        }

        if (statusLines) {
            const statusMsg = [
                `📦 *OFFCOMFRT — REQUEST STATUS*`,
                ``,
                `▫️ *Request ID:* ${requestId}`,
                ``,
                ...statusLines,
                ``,
                `▫️ Our team processes all requests within *24-48 hours*.`
            ].join('\n');
            await whatsappService.sendMessage(phone, statusMsg);
            console.log(`[REQ TRACK] Sent live status for ${requestId} to ${phone}`);
            return true;
        }

        // Not found in our records — send the self-serve tracking link
        const trackingMsg = [
            `📦 *OFFCOMFRT — TRACK YOUR REQUEST*`,
            ``,
            ``,
            `▫️ *Request ID:* ${requestId}`,
            ``,
            `▫️ Track the status of your return/exchange request using the button below.`,
            ``,
            `▫️ Our team processes all requests within *24-48 hours*.`,
            ``,
            ``
        ].join('\n');

        try {
            await whatsappService.sendCtaUrlMessage(
                phone,
                trackingMsg,
                'Track Request',
                'https://offcomfrt.in/pages/track-request',
                null,
                null
            );
            console.log(`[REQ TRACK] Sent tracking message for ${requestId} to ${phone}`);
        } catch (err) {
            console.error(`[REQ TRACK] Failed to send tracking message:`, err.message);
            await whatsappService.sendMessage(
                phone,
                `📦 *Request Tracking*\n\n▫️ *Request ID:* ${requestId}\n\n▫️ Track your request at:\nhttps://offcomfrt.in/pages/track-request`
            );
        }

        return true;
    }

    // Handle unsubscribe request
    async handleUnsubscribe(phone) {
        try {
            await whatsappService.sendMessage(
                phone,
                '📱 *OffComfrt*\n\n▫️ You have been unsubscribed from promotional messages.\n\n▫️ You will continue to receive order updates.\n▫️ To resubscribe, type *START*.'
            );
        } catch (error) {
            console.error('Error handling unsubscribe:', error);
        }
    }

    // Handle language selection
    async handleLanguageSelection(phone, message, currentLang) {
        try {
            const selectedLang = LanguageService.parseLanguageSelection(message);

            if (selectedLang) {
                await LanguageService.setCustomerLanguage(phone, selectedLang);
                const langName = LanguageService.getLanguageName(selectedLang);
                const confirmMsg = LanguageService.translate('languageSet', selectedLang, langName);
                await whatsappService.sendMessage(phone, confirmMsg);
            } else {
                // Show language menu as a WhatsApp list
                await whatsappService.sendListMessage(
                    phone,
                    '⚫ OFFCOMFRT\n\n▫️ Please choose your preferred language:\n\n▫️ Select from the list below.',
                    'Select Language',
                    [{
                        title: 'Languages',
                        rows: [
                            { id: 'lang_1', title: 'English', description: 'Continue in English' },
                            { id: 'lang_2', title: 'Hindi', description: 'Hindi mein jaari rakhein' },
                            { id: 'lang_3', title: 'Tamil', description: 'Tamil' },
                            { id: 'lang_4', title: 'Telugu', description: 'Telugu' },
                            { id: 'lang_5', title: 'Kannada', description: 'Kannada' },
                            { id: 'lang_6', title: 'Malayalam', description: 'Malayalam' }
                        ]
                    }],
                    null,
                    null
                );
            }
        } catch (error) {
            console.error('Error handling language selection:', error);
        }
    }

    // Log message to database
    async logMessage(phone, message, type) {
        try {
            // Ensure customer exists before logging message (FK constraint)
            await Customer.getOrCreate(phone, 'Customer');

            await dbAdapter.insert('messages', {
                customer_phone: phone,
                message_type: type,
                message_content: message,
                status: 'received',
                created_at: new Date().toISOString()
            });

            // A new inbound message changes the inbox badge. Only the cheap badge
            // counters are expired — clearing the whole 'unread' namespace would
            // re-run the expensive conversation-list scan on every message.
            if (type === 'incoming') invalidateCachePrefix('unread', 'chat_unread_count:');

            // Cleanup: Keep only last 200 messages per customer
            await this.cleanupOldMessages(phone);
        } catch (error) {
            console.error('Error logging message:', error);
        }
    }

    // Cleanup old messages to keep only last 200 per customer (optimized)
    async cleanupOldMessages(phone) {
        try {
            // Normalize phone to match DB storage format (with + prefix)
            const cleanPhone = phone.replace(/\D/g, '');
            const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
            
            // OPTIMIZED: Only run cleanup if customer has more than 250 messages
            // This avoids expensive DELETE queries on every message
            const countResult = await dbAdapter.query(
                'SELECT COUNT(*) as count FROM messages WHERE customer_phone = ?',
                [formattedPhone]
            );
            const messageCount = countResult[0]?.count || 0;
            
            // Only cleanup if significantly over the 200 limit
            if (messageCount <= 250) {
                return; // Skip cleanup - still within acceptable range
            }
            
            // Use a more efficient approach: delete messages older than the 200th most recent
            await dbAdapter.query(
                `DELETE FROM messages 
                 WHERE customer_phone = ? 
                 AND created_at < (
                     SELECT created_at FROM messages 
                     WHERE customer_phone = ? 
                     ORDER BY created_at DESC 
                     LIMIT 1 OFFSET 200
                 )`,
                [formattedPhone, formattedPhone]
            );
        } catch (error) {
            // Silent fail - cleanup is best effort
        }
    }

    // Check whether an order is already shipped (has an AWB or shipped status).
    // Same derived-shipped semantics as the admin dashboard's shippedExpr.
    async isOrderShipped(orderId) {
        try {
            const rows = await dbAdapter.query(
                `SELECT 1 FROM orders WHERE order_id = ? AND (awb IS NOT NULL OR status = 'shipped') LIMIT 1`,
                [orderId]
            );
            return !!(rows && rows.length > 0);
        } catch (err) {
            console.error('[EDIT] Failed to check shipped status:', err.message);
            // Fail closed: treat as shipped so a DB hiccup never flips a shipped order
            return true;
        }
    }

    /**
     * Resolve which order a shopper template-button click belongs to.
     *
     * Quick-reply buttons ("Confirm Order" / "Cancel Order" / "Edit Details")
     * carry no order payload — the webhook only receives the button text.
     * So we match the click to the order whose confirmation message was most
     * recently SENT to this phone (shopper_confirmations.sent_at). That is the
     * message the customer is looking at and replying to, which guarantees a
     * click only ever acts on ONE order, never on the customer's other orders.
     *
     * Falls back to the most recent matching order when no confirmation is
     * tracked (e.g. legacy rows created before shopper_confirmations existed).
     *
     * @param {string} phone  - Customer phone
     * @param {string|null} status - Optional status filter ('pending' etc.)
     * @returns {Promise<{id: string, order_id: string}|null>}
     */
    async resolveShopperForButtonClick(phone, status = null) {
        // Use phone variations to match any format in store_shoppers
        const phoneVariations = getPhoneVariations(phone);
        const statusClause = status ? 'AND s.status = ?' : '';
        const params = status ? [phoneVariations, status] : [phoneVariations];
        try {
            const rows = await dbAdapter.query(
                `SELECT s.id, s.order_id, s.created_at AS order_placed_at, c.sent_at AS confirmation_sent_at
                 FROM store_shoppers s
                 LEFT JOIN shopper_confirmations c
                        ON c.phone = s.phone AND c.order_id = s.order_id
                 WHERE s.phone = ANY(?) ${statusClause}
                 ORDER BY c.sent_at DESC NULLS LAST, s.created_at DESC
                 LIMIT 1`,
                params
            );
            if (rows && rows.length > 0) return rows[0];
            return null;
        } catch (err) {
            // shopper_confirmations may be missing — fall back to legacy lookup
            console.warn('[BUTTON] Confirmation-aware lookup failed, falling back:', err.message);
            const fallbackRows = await dbAdapter.query(
                `SELECT id, order_id, created_at AS order_placed_at FROM store_shoppers WHERE phone = ANY(?) ${status ? "AND status = ?" : ''} ORDER BY created_at DESC LIMIT 1`,
                params
            );
            return fallbackRows?.[0] || null;
        }
    }

    // Order-template buttons (Confirm / Cancel / Edit) are only actionable within
    // CONFIRMATION_WINDOW_HOURS of the order being placed (store_shoppers.created_at).
    // Returns true when the click is still inside the window. If the placement time
    // is missing/unparseable we fail open so legacy rows keep working.
    isWithinConfirmationWindow(orderPlacedAt) {
        if (!orderPlacedAt) return true;
        const placed = new Date(orderPlacedAt).getTime();
        if (Number.isNaN(placed)) return true;
        return (Date.now() - placed) <= CONFIRMATION_WINDOW_HOURS * 60 * 60 * 1000;
    }

    // Update follow-up recipient response
    async updateFollowUpResponse(phone, responseType) {
        try {
            // Find the most recent follow-up recipient for this phone that hasn't responded yet
            const recipients = await dbAdapter.query(
                `SELECT r.* FROM follow_up_recipients r
                 JOIN follow_up_campaigns c ON r.campaign_id = c.id
                 WHERE r.phone = ? 
                 AND r.status IN ('sent', 'delivered', 'read')
                 AND r.response_type IS NULL
                 AND c.status IN ('running', 'completed')
                 ORDER BY r.sent_at DESC
                 LIMIT 1`,
                [phone]
            );
            
            if (recipients && recipients.length > 0) {
                const recipient = recipients[0];
                const now = new Date().toISOString();
                
                // Update recipient
                await dbAdapter.query(
                    `UPDATE follow_up_recipients 
                     SET status = ?, response_type = ?, responded_at = ?
                     WHERE id = ?`,
                    ['responded', responseType, now, recipient.id]
                );
                
                // Update campaign stats
                const statField = responseType === 'confirmed' ? 'confirmed_count' : 
                                  responseType === 'cancelled' ? 'cancelled_count' : 'edit_requested_count';
                
                await dbAdapter.query(
                    `UPDATE follow_up_campaigns 
                     SET ${statField} = ${statField} + 1, 
                         responded_count = responded_count + 1,
                         updated_at = ?
                     WHERE id = ?`,
                    [now, recipient.campaign_id]
                );
                
                console.log(`[FOLLOW-UP] Updated recipient ${phone} with response: ${responseType}`);
            }
        } catch (error) {
            console.error('[FOLLOW-UP] Error updating follow-up response:', error);
            // Silent fail - don't block the main flow
        }
    }

    // Send rich response with image and buttons
    async sendRichResponse(phone, config, nameFallback = 'Customer') {
        let text = config.answer || config.content || '';
        const branding = require('../config/branding');
        const footer = branding.footer || '';
        
        // Variable replacement
        try {
            const { dbAdapter } = require('../database/db');
            const customer = await dbAdapter.query('SELECT name FROM customers WHERE phone LIKE ?', [`%${phone.slice(-10)}`]);
            const name = (customer?.[0]?.name) || nameFallback;
            text = text.replace(/{{name}}/g, name).replace(/{{phone}}/g, phone);
        } catch (err) {}

        const header = config.image_url || config.imageUrl || null;
        const buttons = config.buttons || [];
        const ctaText = config.cta_text || config.ctaText;
        const ctaUrl = config.cta_url || config.ctaUrl;

        if (ctaUrl) {
            // Priority: CTA URL button from direct fields
            await whatsappService.sendCtaUrlMessage(phone, text, ctaText || 'Visit', ctaUrl, header, footer);
        } else if (buttons.length > 0) {
            // Secondary: Standard buttons or legacy URL buttons in array
            const urlBtn = buttons.find(b => b.url || (typeof b.id === 'string' && b.id.startsWith('http')));
            
            if (urlBtn) {
                const btnLabel = urlBtn.text || urlBtn.title || 'Visit';
                const btnUrl = urlBtn.url || urlBtn.id;
                await whatsappService.sendCtaUrlMessage(phone, text, btnLabel, btnUrl, header, footer);
            } else {
                await whatsappService.sendButtonMessage(phone, text, buttons, header, footer);
            }
        } else if (header) {
            await whatsappService.sendImage(phone, header, text + footer);
        } else {
            await whatsappService.sendMessage(phone, text + footer);
        }
    }

    // Send the rich main menu list (optionally with a personalized greeting)
    async sendMainMenu(phone, name = null, lang = 'en') {
        const { translate } = require('../utils/translations');
        const welcomeText = LanguageService.translate('welcome', lang, name || 'Customer');

        // Menu labels — translated where available, English fallback
        const menuLabels = {
            en: { track: 'Track Order', orders: 'My Orders', ret: 'Return', exc: 'Exchange', support: 'Contact Support', language: 'Language' },
            hi: { track: 'Order Track', orders: 'Mere Orders', ret: 'Return', exc: 'Exchange', support: 'Support', language: 'Bhasha' },
            ta: { track: 'Order Track', orders: 'En Orders', ret: 'Return', exc: 'Exchange', support: 'Uthavi', language: 'Mozhi' },
            te: { track: 'Order Track', orders: 'Na Orders', ret: 'Return', exc: 'Exchange', support: 'Sahayam', language: 'Bhasha' },
            kn: { track: 'Order Track', orders: 'Nanna Orders', ret: 'Return', exc: 'Exchange', support: 'Sahaya', language: 'Bhashe' },
            ml: { track: 'Order Track', orders: 'Ente Orders', ret: 'Return', exc: 'Exchange', support: 'Sahayam', language: 'Bhasha' }
        };
        const l = menuLabels[lang] || menuLabels.en;

        const bodyText = `👋 Hi ${name || 'Customer'}! Welcome to OffComfrt!\n\nI can help you with:\n📦 Track orders\n🔄 Returns & Exchanges\n❓ FAQs\n\nSelect option from the menu below`;

        await whatsappService.sendListMessage(
            phone,
            bodyText,
            'Menu',
            [{
                title: 'How can we help?',
                rows: [
                    { id: 'track_order',          title: l.track,   description: '📦 Track your current order' },
                    { id: 'order_history',         title: l.orders,  description: '🧾 View all your orders' },
                    { id: 'menu_return',           title: l.ret,     description: '🔄 Initiate a return request' },
                    { id: 'menu_exchange',         title: l.exc,     description: '🔁 Swap to a different size' },

                    { id: 'menu_contact_support',  title: l.support, description: '🎧 Raise it from your account' },
                    { id: 'menu_language',         title: l.language,description: '🌐 Change language preference' }
                ]
            }],
                    null,
                    null
        );
    }
}

module.exports = new MessageHandler();
