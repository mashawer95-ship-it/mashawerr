/**
 * payments/services/paymentService.js
 * Core payment domain service — provider-agnostic business logic.
 *
 * This service owns:
 *  - Payment creation (idempotency, duplicate prevention)
 *  - State transitions (enforcing the state machine)
 *  - Webhook processing (atomically with DB transactions)
 *  - Refund management
 *  - Audit event recording
 *
 * It delegates all Paymob-specific concerns to paymob.service.js.
 * A future provider (Stripe, Fawry, etc.) would add a new provider service
 * without changing this file.
 */

'use strict';

const mongoose = require('mongoose');
const { Payment, PaymentEvent, isLegalTransition } = require('../../middlewares/Payment');
const { Order } = require('../../middlewares/Order');
const { User }  = require('../../middlewares/User');
const paymobService = require('../providers/paymob/paymob.service');
const paymobMapper  = require('../providers/paymob/paymob.mapper');
const paymobConfig  = require('../config/paymobConfig');
const { filsToEgpPiastres, piastresToEgp, isValidPiastres } = require('../utils/money');
const {
    PAYMENT_ERROR_CODES,
    PAYMENT_EXPIRY_MINUTES,
    PAYMENT_PROVIDERS,
    CURRENCY,
} = require('../constants/paymentConstants');
const logger   = require('../../utils/logger');
const ApiError = require('../../utils/ApiError');

// ─── Payable order statuses ───────────────────────────────────────────────────
// An order must be in one of these statuses to accept a payment.
const PAYABLE_ORDER_STATUSES = Object.freeze([
    'waiting',
    'pending',
    'accepted',
]);

// ─── Public Service Methods ───────────────────────────────────────────────────

/**
 * Create a new payment intent for an order.
 *
 * Idempotency rules:
 *  - If a valid non-expired PENDING payment already exists → return it (mobile retry safe).
 *  - If the order is already PAID → throw ORDER_ALREADY_PAID.
 *  - Otherwise → create a new payment record and a Paymob intention.
 *
 * Amount security:
 *  - The authoritative amount is ALWAYS loaded from the Order document.
 *  - The client CANNOT pass an amount — we ignore any client-supplied amount.
 *
 * @param {object} params
 * @param {string} params.orderId   - MongoDB _id of the order (from route param)
 * @param {string} params.userId    - Authenticated user's ID (from JWT — never from body)
 * @param {string} params.requestId - Correlation ID
 * @returns {Promise<{ paymentId, status, clientSecret, expiresAt }>}
 */
async function createPayment({ orderId, userId, requestId }) {
    // 1. Load Order — authoritative source of amount and ownership
    const order = await Order.findById(orderId).lean();
    if (!order) {
        throw new ApiError(404, 'الطلب غير موجود', PAYMENT_ERROR_CODES.ORDER_NOT_FOUND);
    }

    // 2. Authorization — user must own this order
    const orderOwner = (order.clientId || order.userId || '').toString();
    if (orderOwner !== userId.toString()) {
        logger.warn('[PaymentService] Unauthorized payment attempt', {
            requestId,
            orderId,
            userId,
            orderOwner,
        });
        throw new ApiError(403, 'غير مسموح لك بالدفع لهذا الطلب', PAYMENT_ERROR_CODES.PAYMENT_UNAUTHORIZED);
    }

    // 3. Order must be in a payable state
    if (!PAYABLE_ORDER_STATUSES.includes(order.status)) {
        throw new ApiError(
            422,
            `لا يمكن الدفع لطلب بحالة "${order.status}"`,
            PAYMENT_ERROR_CODES.ORDER_NOT_PAYABLE
        );
    }

    // 4. Check if order already has a successful payment
    const paidPayment = await Payment.findOne({
        orderId: order._id,
        status: 'PAID',
    }).lean();
    if (paidPayment) {
        throw new ApiError(409, 'هذا الطلب مدفوع بالفعل', PAYMENT_ERROR_CODES.ORDER_ALREADY_PAID);
    }

    // 5. Idempotency — return existing valid pending payment if present
    const existingPending = await Payment.findOne({
        orderId: order._id,
        status:  'PENDING',
        expiresAt: { $gt: new Date() },
    }).lean();

    if (existingPending) {
        logger.info('[PaymentService] Returning existing pending payment', {
            requestId,
            paymentId:  existingPending._id,
            orderId,
        });
        // Re-create a fresh Paymob intention since the client_secret is not stored (for security)
        // We create a new intention but reuse the same payment record's specialReference
        return _refreshPendingIntention(existingPending, order, userId, requestId);
    }

    // 6. Authoritative amount — from the Order, NEVER from the client
    const amountPiastres = _calculateOrderAmountPiastres(order, requestId);

    // 7. Load user for billing data
    const user = await User.findById(userId).lean();
    if (!user) {
        throw new ApiError(404, 'المستخدم غير موجود', PAYMENT_ERROR_CODES.PAYMENT_UNAUTHORIZED);
    }

    // 8. Create the Payment record first (PENDING), then call Paymob
    //    If Paymob fails, we have a PENDING payment we can retry.
    const payment = new Payment({
        orderId:         order._id,
        orderNumericId:  order.orderId,
        userId:          userId.toString(),
        provider:        PAYMENT_PROVIDERS.PAYMOB,
        amountPiastres,
        currency:        CURRENCY.EGP,
        integrationId:   paymobConfig.integrationId,
        status:          'PENDING',
    });

    // Special reference links our Payment → Paymob intention
    payment.specialReference = `pay_${payment._id}`;
    await payment.save();

    logger.info('[PaymentService] Payment record created', {
        requestId,
        paymentId:   payment._id,
        orderId,
        amountPiastres,
    });

    // 9. Record PAYMENT_CREATED audit event
    await _recordEvent({
        paymentId:  payment._id,
        orderId:    order._id,
        eventType:  'PAYMENT_CREATED',
        provider:   'system',
        requestId,
        message:    `Payment record created for order ${order.orderId}`,
        payloadSummary: { amountPiastres, currency: CURRENCY.EGP },
    });

    // 10. Create Paymob intention
    let intention;
    try {
        intention = await paymobService.createPaymobIntention({
            amountPiastres,
            specialReference: payment.specialReference,
            user,
            requestId,
        });
    } catch (err) {
        // Mark payment as FAILED if Paymob is unavailable
        await Payment.findByIdAndUpdate(payment._id, {
            status:    'FAILED',
            failedAt:  new Date(),
            failureReason: 'Paymob intention creation failed',
        });
        await _recordEvent({
            paymentId: payment._id,
            orderId:   order._id,
            eventType: 'PAYMENT_FAILED',
            provider:  'paymob',
            requestId,
            message:   'Paymob intention creation failed',
        });
        throw err;
    }

    // 11. Update payment with Paymob intention details
    await Payment.findByIdAndUpdate(payment._id, {
        providerIntentionId: intention.providerIntentionId,
        providerOrderId:     intention.providerOrderId,
        expiresAt:           intention.expiresAt,
    });

    await _recordEvent({
        paymentId:  payment._id,
        orderId:    order._id,
        eventType:  'PAYMENT_INTENTION_CREATED',
        provider:   'paymob',
        requestId,
        message:    `Paymob intention created`,
        payloadSummary: {
            providerIntentionId: intention.providerIntentionId,
            providerOrderId:     intention.providerOrderId,
        },
    });

    logger.info('[PaymentService] PAYMENT_INTENTION_CREATED', {
        requestId,
        paymentId: payment._id,
        intentionId: intention.providerIntentionId,
    });

    return {
        paymentId:    payment._id,
        status:       'PENDING',
        clientSecret: intention.clientSecret,
        checkoutUrl:  intention.checkoutUrl,
        publicKey:    intention.publicKey || paymobConfig.publicKey,
        expiresAt:    intention.expiresAt,
    };
}

/**
 * Process a verified Paymob transaction webhook atomically.
 *
 * This is the authoritative payment confirmation path.
 * Called ONLY after HMAC verification has passed.
 *
 * Idempotency:
 *  - Uses a unique index on (provider, providerTransactionId).
 *  - If the transaction was already processed, returns safely without duplicating.
 *  - Uses findOneAndUpdate with status condition to prevent race conditions.
 *
 * @param {object} params
 * @param {object} params.transaction - Validated Paymob transaction from webhook
 * @param {string} params.requestId
 * @returns {Promise<void>}
 */
async function processWebhookTransaction({ transaction, requestId }) {
    const transactionId = String(transaction.id);
    const specialRef    = transaction.special_reference
                       || transaction.order?.merchant_order_id
                       || transaction.merchant_order_id
                       || transaction.extras?.payment_reference
                       || transaction.extras?.merchant_order_id
                       || null;

    // 1. Find our Payment by special_reference OR providerTransactionId OR clean ID
    let payment = null;

    if (specialRef) {
        payment = await Payment.findOne({ specialReference: specialRef }).lean();
        if (!payment && typeof specialRef === 'string' && specialRef.startsWith('topup_')) {
            const cleanId = specialRef.replace(/^topup_/, '');
            if (mongoose.Types.ObjectId.isValid(cleanId)) {
                payment = await Payment.findById(cleanId).lean();
            }
        }
        if (!payment && typeof specialRef === 'string' && specialRef.startsWith('pay_')) {
            const cleanSessionId = specialRef.replace(/^pay_/, '');
            payment = await Payment.findOne({ checkoutSessionId: cleanSessionId }).sort({ createdAt: -1 }).lean();
        }
    }

    if (!payment && transaction.order?.id) {
        payment = await Payment.findOne({ providerOrderId: String(transaction.order.id) }).lean();
    }

    if (!payment) {
        logger.warn('[PaymentService] No matching payment found for webhook', {
            requestId,
            transactionId,
            specialRef,
            paymobOrderId: transaction.order?.id,
        });
        // Return without error — Paymob may send callbacks for test/other orders.
        return;
    }

    // 2. Validate callback fields (amount, currency, integrationId)
    // This throws ApiError for mismatches — the webhook handler will log and return 400.
    const { isSuccess, isFailed, isVoided, isPending } = paymobService.validateTransactionCallback({
        transaction,
        storedPayment: payment,
        requestId,
    });

    const safePayload = paymobMapper.buildSafeCallbackSummary(transaction);

    // 3. Idempotency — detect if this exact transaction was already processed
    const alreadyProcessed = await Payment.findOne({
        provider:              PAYMENT_PROVIDERS.PAYMOB,
        providerTransactionId: transactionId,
    }).lean();

    if (alreadyProcessed) {
        logger.info('[PaymentService] Duplicate webhook received — already processed', {
            requestId,
            transactionId,
            paymentId: alreadyProcessed._id,
            currentStatus: alreadyProcessed.status,
        });
        await _recordEvent({
            paymentId:  alreadyProcessed._id,
            orderId:    alreadyProcessed.orderId,
            eventType:  'PAYMENT_DUPLICATE_CALLBACK',
            provider:   'paymob',
            providerEventId: transactionId,
            requestId,
            payloadSummary: safePayload,
            message:    'Duplicate webhook — already processed',
        });
        return; // Safe no-op
    }

    // 4. Log receipt
    await _recordEvent({
        paymentId:  payment._id,
        orderId:    payment.orderId,
        eventType:  'PAYMENT_WEBHOOK_RECEIVED',
        provider:   'paymob',
        providerEventId: transactionId,
        requestId,
        payloadSummary: safePayload,
    });

    // 5. Atomic state transition using findOneAndUpdate with status precondition.
    //    This prevents two concurrent webhooks from both transitioning PENDING → PAID.
    if (isSuccess) {
        await _processSuccessfulTransaction({ payment, transaction, transactionId, safePayload, requestId });
    } else if (isPending) {
        // Still pending — no state change needed, just log
        logger.info('[PaymentService] Transaction still pending', { requestId, transactionId });
    } else {
        await _processFailedTransaction({ payment, transaction, transactionId, safePayload, isVoided, requestId });
    }
}

/**
 * Initiate a refund for a paid payment.
 *
 * @param {object} params
 * @param {string} params.paymentId    - MongoDB _id of Payment
 * @param {number} params.amountPiastres - Amount to refund in piastres (null = full refund)
 * @param {string} params.requestedBy  - Admin user ID
 * @param {string} params.requestId
 * @returns {Promise<object>} Updated payment document
 */
async function refundPayment({ paymentId, amountPiastres, requestedBy, requestId, refundPreference }) {
    const payment = await Payment.findById(paymentId).lean();
    if (!payment) {
        throw new ApiError(404, 'سجل الدفع غير موجود', PAYMENT_ERROR_CODES.PAYMENT_NOT_FOUND);
    }

    if (payment.status !== 'PAID' && payment.status !== 'PARTIALLY_REFUNDED') {
        throw new ApiError(
            422,
            'لا يمكن استرداد دفعة غير مكتملة',
            PAYMENT_ERROR_CODES.ORDER_NOT_PAYABLE
        );
    }

    const remainingRefundable = payment.amountPiastres - (payment.refundedAmountPiastres || 0);

    // Default to full refund of remaining amount
    const refundAmount = amountPiastres ?? remainingRefundable;

    if (!isValidPiastres(refundAmount)) {
        throw new ApiError(400, 'مبلغ الاسترداد غير صالح', PAYMENT_ERROR_CODES.REFUND_AMOUNT_INVALID);
    }
    if (refundAmount > remainingRefundable) {
        throw new ApiError(422, 'مبلغ الاسترداد يتجاوز المبلغ المدفوع', PAYMENT_ERROR_CODES.REFUND_EXCEEDS_PAID);
    }

    const rawPref = String(refundPreference || '').trim().toUpperCase();
    const isExplicitOriginal = rawPref === 'ORIGINAL_PAYMENT' || rawPref === 'CARD';
    const isExplicitWallet = rawPref === 'APP_WALLET' || rawPref === 'WALLET';

    const isAppWallet = payment.provider === 'app_wallet' || payment.paymentMethod === 'APP_WALLET' || isExplicitWallet;
    let actualRefundMethod = isAppWallet ? 'APP_WALLET' : 'ORIGINAL_PAYMENT';

    await _recordEvent({
        paymentId:         payment._id,
        orderId:           payment.orderId || null,
        checkoutSessionId: payment.checkoutSessionId || null,
        eventType:         'PAYMENT_REFUND_REQUESTED',
        provider:          payment.provider || 'system',
        requestId,
        message:           `Refund of ${refundAmount} piastres requested by ${requestedBy}`,
        payloadSummary:    { refundAmount, requestedBy, isAppWallet, refundPreference },
    });

    // Atomically reserve the refund amount on the Payment document
    // Ensures that concurrent refund requests cannot exceed the original payment amount
    const reservedPayment = await Payment.findOneAndUpdate(
        {
            _id: payment._id,
            status: { $in: ['PAID', 'PARTIALLY_REFUNDED'] },
            $expr: {
                $lte: [
                    { $add: [{ $ifNull: ['$refundedAmountPiastres', 0] }, refundAmount] },
                    '$amountPiastres',
                ],
            },
        },
        {
            $inc: { refundedAmountPiastres: refundAmount },
        },
        { new: true }
    );

    if (!reservedPayment) {
        throw new ApiError(
            422,
            'مبلغ الاسترداد يتجاوز المبلغ المتبقي القابل للاسترداد، أو أن الدفعة غير مؤهلة',
            PAYMENT_ERROR_CODES.REFUND_EXCEEDS_PAID
        );
    }

    try {
        if (isAppWallet) {
            // Internal wallet refund
            const { piastresToFils } = require('../utils/money');
            const { refundToWallet } = require('./walletPaymentService');
            const amountFils = piastresToFils(refundAmount);

            await refundToWallet({
                orderId:    payment.orderId,
                amountFils,
                userId:     payment.userId,
                paymentId:  payment._id,
                requestId,
            });
            actualRefundMethod = 'APP_WALLET';
        } else {
            // Paymob refund to original payment method
            let gatewayRefundSucceeded = false;

            if (payment.providerTransactionId) {
                try {
                    await paymobService.requestRefund({
                        providerTransactionId: payment.providerTransactionId,
                        amountPiastres:        refundAmount,
                        requestId,
                    });
                    gatewayRefundSucceeded = true;
                    actualRefundMethod = 'CARD_GATEWAY';
                } catch (gatewayErr) {
                    if (isDefinitiveRefundRejection(gatewayErr)) {
                        if (isExplicitOriginal) {
                            // User explicitly requested ORIGINAL_PAYMENT -> rule: "لا تحول المبلغ إلى App Wallet في هذا المسار"
                            logger.warn(`[refundPayment] Paymob gateway definitively rejected refund (${gatewayErr.message}). Wallet fallback blocked by user preference.`);
                            throw gatewayErr;
                        } else {
                            logger.warn(`[refundPayment] Paymob gateway definitively rejected refund (${gatewayErr.message}). Safe fallback to instant in-app wallet refund.`, {
                                paymentId: payment._id,
                                orderId:   payment.orderId,
                                err:       gatewayErr.message,
                            });
                        }
                    } else {
                        // Gateway outcome is indeterminate (timeout, network error, 5xx, or already refunded).
                        // Invariant: MUST NOT execute wallet fallback on indeterminate gateway status to prevent double payout!
                        logger.error(`[refundPayment] Paymob gateway refund outcome indeterminate (${gatewayErr.message}). Blocking wallet fallback to prevent double payout.`, {
                            paymentId: payment._id,
                            orderId:   payment.orderId,
                            err:       gatewayErr.message,
                        });
                        const currentMeta = (payment.metadata && typeof payment.metadata === 'object') ? payment.metadata : {};
                        await Payment.findByIdAndUpdate(payment._id, {
                            $set: {
                                metadata: {
                                    ...currentMeta,
                                    refundStatus: 'UNCERTAIN',
                                    refundError: gatewayErr.message,
                                    refundPreference,
                                },
                            },
                        }).catch(() => {});
                        throw new ApiError(
                            504,
                            'حالة استرداد المبلغ عبر البطاقة البنكية قيد المراجعة مع البنك، يرجى الانتظار لتجنب تكرار الاسترداد',
                            'REFUND_STATUS_UNCERTAIN'
                        );
                    }
                }
            }

            if (!gatewayRefundSucceeded) {
                if (isExplicitOriginal) {
                    throw new ApiError(400, 'تعذر استرداد المبلغ إلى وسيلة الدفع الأصلية', PAYMENT_ERROR_CODES.PAYMENT_PROVIDER_ERROR);
                }
                // Fall back safely to in-app wallet refund only if not strictly ORIGINAL_PAYMENT
                const { piastresToFils } = require('../utils/money');
                const { refundToWallet } = require('./walletPaymentService');
                const amountFils = piastresToFils(refundAmount);

                await refundToWallet({
                    orderId:    payment.orderId,
                    amountFils,
                    userId:     payment.userId,
                    paymentId:  payment._id,
                    requestId,
                });

                actualRefundMethod = 'WALLET_FALLBACK';
            }
        }
    } catch (refundErr) {
        // Rollback the reserved refund amount on failure (except for indeterminate timeout 504)
        if (refundErr.statusCode !== 504 && refundErr.errorCode !== 'REFUND_STATUS_UNCERTAIN') {
            await Payment.findByIdAndUpdate(payment._id, {
                $inc: { refundedAmountPiastres: -refundAmount },
            }).catch(() => {});
        }
        throw refundErr;
    }

    const newRefundedTotal = reservedPayment.refundedAmountPiastres;
    const isFullRefund     = newRefundedTotal >= reservedPayment.amountPiastres;
    const newStatus        = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

    const currentMeta = (payment.metadata && typeof payment.metadata === 'object') ? payment.metadata : {};
    const updatedPayment = await Payment.findByIdAndUpdate(
        payment._id,
        {
            $set:  {
                status:      newStatus,
                refundedAt:  isFullRefund ? new Date() : undefined,
                metadata: {
                    ...currentMeta,
                    refundMethod: actualRefundMethod,
                    refundPreference: refundPreference || (isAppWallet ? 'APP_WALLET' : 'ORIGINAL_PAYMENT'),
                    refundNotified: actualRefundMethod === 'CARD_GATEWAY' ? true : currentMeta.refundNotified,
                },
            },
        },
        { new: true }
    ).lean();

    if (payment.orderId) {
        await Order.findByIdAndUpdate(payment.orderId, {
            $set: { paymentStatus: isFullRefund ? 'refunded' : 'paid' },
        }).catch(() => {});
    }

    await _recordEvent({
        paymentId:         payment._id,
        orderId:           payment.orderId || null,
        checkoutSessionId: payment.checkoutSessionId || null,
        eventType:         'PAYMENT_REFUND_SUCCEEDED',
        provider:          payment.provider || 'system',
        requestId,
        message:           `Refund of ${refundAmount} piastres succeeded. New status: ${newStatus}`,
        payloadSummary:    { refundAmount, newStatus, isAppWallet },
    });

    logger.info('[PaymentService] PAYMENT_REFUND_SUCCEEDED', {
        requestId,
        paymentId: payment._id,
        refundAmount,
        newStatus,
        isAppWallet,
    });

    // Notify customer when Visa / Card refund succeeds
    if (actualRefundMethod === 'CARD_GATEWAY') {
        _notifyCustomerCardRefund({ payment, refundAmountPiastres: refundAmount }).catch(() => {});
    }

    return updatedPayment;
}

// ─── Private Helpers ──────────────────────────────────────────────────────────

/**
 * Refresh a Paymob intention for an existing pending payment.
 * Used when the mobile retries createPayment with a still-valid pending payment.
 * We do NOT create a new Payment record — just a new Paymob intention.
 */
async function _refreshPendingIntention(existingPayment, order, userId, requestId) {
    const user = await User.findById(userId).lean();

    const intention = await paymobService.createPaymobIntention({
        amountPiastres:   existingPayment.amountPiastres,
        specialReference: existingPayment.specialReference,
        user,
        requestId,
    });

    // Update the intention details on the existing payment
    await Payment.findByIdAndUpdate(existingPayment._id, {
        providerIntentionId: intention.providerIntentionId,
        providerOrderId:     intention.providerOrderId,
        expiresAt:           intention.expiresAt,
    });

    logger.info('[PaymentService] PAYMENT_CHECKOUT_STARTED (retry)', {
        requestId,
        paymentId: existingPayment._id,
        intentionId: intention.providerIntentionId,
    });

    return {
        paymentId:    existingPayment._id,
        status:       'PENDING',
        clientSecret: intention.clientSecret,
        checkoutUrl:  intention.checkoutUrl,
        publicKey:    intention.publicKey || paymobConfig.publicKey,
        expiresAt:    intention.expiresAt,
    };
}

/**
 * Calculate the authoritative payment amount in piastres from the Order.
 * Uses totalDeliveryPrice (in fils from the DB).
 *
 * The project stores amounts in "fils" (milli-EGP: 1000 fils = 1 EGP).
 * Paymob expects integer piastres (1 EGP = 100 piastres).
 */
function _calculateOrderAmountPiastres(order, requestId) {
    const rawAmount = order.totalDeliveryPrice || order.totalPrice || 0;

    if (rawAmount <= 0) {
        logger.warn('[PaymentService] Order has zero or negative amount', {
            requestId,
            orderId: order._id,
            totalDeliveryPrice: order.totalDeliveryPrice,
        });
        throw new ApiError(422, 'مبلغ الطلب غير صالح للدفع', PAYMENT_ERROR_CODES.ORDER_NOT_PAYABLE);
    }

    const piastres = filsToEgpPiastres(rawAmount);
    if (!isValidPiastres(piastres)) {
        throw new ApiError(422, 'تعذر تحويل مبلغ الطلب للدفع', PAYMENT_ERROR_CODES.ORDER_NOT_PAYABLE);
    }

    return piastres;
}

/**
 * Atomically process a successful transaction webhook.
 * Dispatches by payment.purpose:
 *  1. WALLET_TOPUP: credits customer wallet via WalletPaymentService, never touches Order.
 *  2. ORDER_PAYMENT with checkoutSessionId: creates final Order from CheckoutSession snapshot.
 *  3. Legacy ORDER_PAYMENT with orderId: updates existing Order status.
 */
async function _processSuccessfulTransaction({ payment, transaction, transactionId, safePayload, requestId }) {
    if (payment.purpose === 'WALLET_TOPUP') {
        const { processWalletTopup } = require('./walletPaymentService');
        await processWalletTopup({
            payment,
            transaction,
            providerTransactionId: transactionId,
            requestId,
        });
        return;
    }

    if (payment.checkoutSessionId) {
        await _processCheckoutSessionPayment({
            payment,
            transaction,
            transactionId,
            safePayload,
            requestId,
        });
        return;
    }

    // Legacy fallback: existing orderId
    await _processLegacyOrderPayment({
        payment,
        transaction,
        transactionId,
        safePayload,
        requestId,
    });
}

/**
 * Finalize Order from CheckoutSession upon verified successful payment.
 */
async function _processCheckoutSessionPayment({ payment, transaction, transactionId, safePayload, requestId }) {
    const { CheckoutSession } = require('../../middlewares/CheckoutSession');
    const { _createOrderFromSnapshot } = require('./walletPaymentService');
    const { consumeDiscountAfterSuccessfulOrder } = require('../../middlewares/Discount');

    // NOTE: We intentionally do NOT attempt mongoose.startSession() here.
    // Atlas M0 (free tier) does not support multi-document transactions and
    // startSession() adds latency before failing. Atomicity is guaranteed by:
    //  a) findOneAndUpdate with status:'PENDING' precondition (only one webhook wins)
    //  b) CheckoutSession.status field acts as a distributed lock

    let updatedPayment = null;
    try {
        updatedPayment = await Payment.findOneAndUpdate(
            { _id: payment._id, status: 'PENDING' },
            {
                $set: {
                    status:                'PAID',
                    providerTransactionId: transactionId,
                    paidAt:                new Date(),
                    metadata: {
                        sourceType:    transaction.source_data?.type,
                        sourceSubType: transaction.source_data?.sub_type,
                    },
                },
            },
            { new: true }
        );
    } catch (lockErr) {
        logger.info('[PaymentService] Concurrent webhook lock contested — returning safely', {
            requestId, paymentId: payment._id, err: lockErr.message,
        });
        return;
    }

    if (!updatedPayment) {
        // Check if payment was marked PAID in a previous attempt but final order was not completed (crash recovery)
        const existingPaidPayment = await Payment.findOne({ _id: payment._id, status: 'PAID' });
        if (existingPaidPayment && !existingPaidPayment.orderId && existingPaidPayment.checkoutSessionId) {
            logger.warn('[PaymentService] Recovery: Payment is PAID but missing orderId. Attempting recovery...', {
                requestId, paymentId: existingPaidPayment._id
            });
            updatedPayment = existingPaidPayment;
        } else {
            logger.info('[PaymentService] Checkout payment already transitioned (concurrent webhook)', {
                requestId, paymentId: payment._id, transactionId,
            });
            return;
        }
    }

    try {
        // ── Atomic finalize lock ─────────────────────────────────────────────
        // Losers of the PENDING→PAID lock see "PAID without orderId" while the
        // winner is still creating the Order and used to treat that as crash
        // recovery → every concurrent webhook/redirect created its own Order
        // (10 concurrent webhooks → 10 orders for one payment). Exactly one
        // worker may finalize; the lock goes stale after 2 min so a crashed
        // worker can still be recovered by a later retry.
        const staleBefore = new Date(Date.now() - 2 * 60 * 1000);
        const session = await CheckoutSession.findOneAndUpdate(
            {
                _id: payment.checkoutSessionId,
                finalOrderId: null,
                status: { $ne: 'COMPLETED' },
                $or: [
                    { finalizeLockAt: null },
                    { finalizeLockAt: { $exists: false } },
                    { finalizeLockAt: { $lt: staleBefore } },
                ],
            },
            { $set: { finalizeLockAt: new Date() } },
            { new: true }
        );
        if (!session) {
            const existing = await CheckoutSession.findById(payment.checkoutSessionId)
                .select('status finalOrderId finalizeLockAt').lean();
            if (!existing) {
                logger.error('[PaymentService] CheckoutSession not found during webhook completion', {
                    requestId, checkoutSessionId: payment.checkoutSessionId,
                });
            } else {
                logger.info('[PaymentService] CheckoutSession already completed or being finalized by another worker (idempotent)', {
                    requestId, checkoutSessionId: payment.checkoutSessionId,
                    status: existing.status, finalOrderId: existing.finalOrderId,
                });
            }
            return;
        }

        if (session.status === 'COMPLETED' || session.finalOrderId) {
            logger.info('[PaymentService] CheckoutSession already completed (idempotent)', {
                requestId, checkoutSessionId: session._id, finalOrderId: session.finalOrderId,
            });
            return;
        }

        // Create final Order from snapshot
        const finalOrder = await _createOrderFromSnapshot({
            session,
            paymentId:     updatedPayment._id,
            paymentMethod: payment.paymentMethod === 'MOBILE_WALLET' ? 'mobile_wallet' : 'online',
            requestId,
        });

        // Update CheckoutSession to COMPLETED and link Payment — run concurrently
        await Promise.all([
            CheckoutSession.findByIdAndUpdate(session._id, {
                status:              'COMPLETED',
                finalOrderId:        finalOrder._id,
                finalOrderNumericId: finalOrder.orderId,
                paymentId:           updatedPayment._id,
                paidAt:              new Date(),
                completedAt:         new Date(),
            }),
            Payment.findByIdAndUpdate(updatedPayment._id, {
                orderId:        finalOrder._id,
                orderNumericId: finalOrder.orderId,
            }),
        ]);

        // Consume discount if applicable (non-blocking)
        if (session.discountCode || (session.discountAmountFils && session.discountAmountFils > 0)) {
            consumeDiscountAfterSuccessfulOrder({
                clientId:       session.userId,
                discountCode:   session.discountCode,
                discountType:   session.discountType,
                discountAmount: session.discountAmountFils,
            }).catch((err) => {
                logger.warn('[PaymentService] Could not consume discount after order creation', {
                    requestId, err: err.message,
                });
            });
        }

        _recordEvent({
            paymentId:         updatedPayment._id,
            orderId:           finalOrder._id,
            checkoutSessionId: session._id,
            eventType:         'ORDER_CREATED_AFTER_PAYMENT',
            requestId,
            message:           `Order #${finalOrder.orderId} finalized from checkout session snapshot`,
            payloadSummary:    { orderNumericId: finalOrder.orderId, transactionId },
        }).catch(() => {});

        logger.info('[PaymentService] Checkout payment and order creation finalized', {
            requestId,
            paymentId:      updatedPayment._id,
            orderId:        finalOrder._id,
            orderNumericId: finalOrder.orderId,
            sessionId:      session._id,
        });
    } catch (orderErr) {
        logger.error('[PaymentService] Failed to create Order from snapshot after payment', {
            requestId, checkoutSessionId: payment.checkoutSessionId, err: orderErr.message,
        });
        await _recordEvent({
            paymentId:         payment._id,
            checkoutSessionId: payment.checkoutSessionId,
            eventType:         'PAYMENT_FAILED',
            requestId,
            message:           `Order creation failed post-payment: ${orderErr.message}`,
        });

        // RECOVERY: The customer was charged by Paymob, but Order creation failed.
        // First check if another concurrent webhook already succeeded in creating the Order or completing the session
        try {
            const refreshedPayment = await Payment.findById(payment._id);
            const refreshedSession = payment.checkoutSessionId ? await CheckoutSession.findById(payment.checkoutSessionId) : null;
            if (refreshedPayment?.orderId || refreshedSession?.status === 'COMPLETED' || refreshedSession?.finalOrderId) {
                logger.info('[PaymentService] Order was created by a concurrent webhook worker — skipping compensating refund', {
                    requestId, paymentId: payment._id, orderId: refreshedPayment?.orderId || refreshedSession?.finalOrderId,
                });
                return;
            }

            const { piastresToFils } = require('../utils/money');
            const { refundToWallet } = require('./walletPaymentService');
            const refundAmountFils = piastresToFils(payment.amountPiastres);
            const recoveryRef = `ORDER_RECOVERY_REFUND_${payment._id}`;

            await refundToWallet({
                orderId: null,
                amountFils: refundAmountFils,
                userId: payment.userId,
                paymentId: payment._id,
                requestId,
                reference: recoveryRef,
            });

            const currentMeta = (payment.metadata && typeof payment.metadata === 'object') ? payment.metadata : {};
            await Payment.findByIdAndUpdate(payment._id, {
                $set: {
                    status: 'REFUNDED',
                    providerTransactionId: transactionId,
                    paidAt: new Date(),
                    refundedAmountPiastres: payment.amountPiastres,
                    refundedAt: new Date(),
                    failureReason: `Order creation failed post-payment: ${orderErr.message}. Automatically compensated via wallet refund.`,
                    metadata: {
                        ...currentMeta,
                        recoveryRefundReference: recoveryRef,
                    },
                }
            });

            if (payment.checkoutSessionId) {
                await CheckoutSession.findByIdAndUpdate(payment.checkoutSessionId, {
                    $set: {
                        status: 'FAILED',
                        cancellationReason: `Order creation failed post-payment: ${orderErr.message}. Automatically compensated via wallet refund.`,
                    }
                });
            }

            logger.info('[PaymentService] Compensating wallet refund completed successfully after order creation failure', {
                requestId, paymentId: payment._id, recoveryRef,
            });
        } catch (recoveryErr) {
            logger.error('[PaymentService] CRITICAL: Failed to issue compensating refund after order creation failure', {
                requestId, paymentId: payment._id, err: recoveryErr.message,
            });
        }
    }
}

/**
 * Legacy flow: update existing Order payment status.
 */
async function _processLegacyOrderPayment({ payment, transaction, transactionId, safePayload, requestId }) {
    const updated = await Payment.findOneAndUpdate(
        { _id: payment._id, status: 'PENDING' },
        {
            $set: {
                status:                'PAID',
                providerTransactionId: transactionId,
                paidAt:                new Date(),
                metadata: {
                    sourceType:    transaction.source_data?.type,
                    sourceSubType: transaction.source_data?.sub_type,
                },
            },
        },
        { new: true }
    );

    if (!updated) {
        logger.info('[PaymentService] Payment already processed (concurrent webhook)', {
            requestId,
            paymentId: payment._id,
            transactionId,
        });
        return;
    }

    await _recordEvent({
        paymentId:       payment._id,
        orderId:         payment.orderId,
        eventType:       'PAYMENT_SUCCESS',
        provider:        'paymob',
        providerEventId: transactionId,
        requestId,
        payloadSummary:  safePayload,
        message:         'Payment confirmed via webhook',
    });

    logger.info('[PaymentService] PAYMENT_SUCCESS', {
        requestId,
        paymentId:   payment._id,
        orderId:     payment.orderId,
        transactionId,
        amountPiastres: payment.amountPiastres,
    });

    if (payment.orderId) {
        // Query order to check its current status
        const order = await Order.findById(payment.orderId);
        const orderStatus = order ? (order.status || '').toLowerCase() : null;

        // If order was cancelled or deleted before this payment arrived, immediately trigger compensating refund!
        if (!order || orderStatus === 'cancelled' || orderStatus === 'deleted') {
            logger.warn('[PaymentService] Legacy payment succeeded for cancelled/deleted order — triggering automatic compensation refund', {
                requestId, orderId: payment.orderId, paymentId: payment._id, orderStatus,
            });

            const { piastresToFils } = require('../utils/money');
            const { refundToWallet } = require('./walletPaymentService');
            const amountFils = piastresToFils(payment.amountPiastres);
            const refundRef = `ORDER_REFUND_${payment.orderId}_${payment._id}`;

            try {
                await refundToWallet({
                    orderId: payment.orderId,
                    amountFils,
                    userId: payment.userId,
                    paymentId: payment._id,
                    requestId,
                    reference: refundRef,
                });

                await Payment.findByIdAndUpdate(payment._id, {
                    $set: {
                        status: 'REFUNDED',
                        refundedAmountPiastres: payment.amountPiastres,
                        refundedAt: new Date(),
                        'metadata.refundReason': 'ORDER_ALREADY_CANCELLED_COMPENSATION',
                        'metadata.refundReference': refundRef,
                    }
                });

                if (order) {
                    await Order.findByIdAndUpdate(order._id, {
                        $set: { paymentStatus: 'refunded' }
                    });
                }

                await _recordEvent({
                    paymentId: payment._id,
                    orderId: payment.orderId,
                    eventType: 'PAYMENT_REFUND_SUCCEEDED',
                    provider: 'paymob',
                    providerEventId: transactionId,
                    requestId,
                    payloadSummary: safePayload,
                    message: 'Automatic wallet compensation refund for cancelled order payment',
                });
            } catch (refundErr) {
                logger.error('[PaymentService] Failed to compensate cancelled order payment', {
                    requestId, orderId: payment.orderId, paymentId: payment._id, error: refundErr.message,
                });
            }
            return;
        }

        // Validate payment ownership
        if (order.clientId && String(order.clientId) !== String(payment.userId)) {
            logger.error('[PaymentService] Payment user does not match order client', {
                requestId, orderClientId: order.clientId, paymentUserId: payment.userId
            });
            return;
        }

        // Atomically update order only if not cancelled/deleted concurrently
        const updatedOrder = await Order.findOneAndUpdate(
            { _id: order._id, status: { $nin: ['cancelled', 'deleted'] } },
            { $set: { paymentMethod: 'online', paymentStatus: 'paid' } },
            { new: true }
        );

        if (!updatedOrder) {
            // Cancel race: order was cancelled concurrently between read and update! Trigger compensation refund!
            logger.warn('[PaymentService] Order cancelled during payment confirmation race — compensating with refund', {
                requestId, orderId: payment.orderId, paymentId: payment._id
            });
            const { piastresToFils } = require('../utils/money');
            const { refundToWallet } = require('./walletPaymentService');
            const amountFils = piastresToFils(payment.amountPiastres);
            const refundRef = `ORDER_REFUND_${payment.orderId}_${payment._id}`;

            try {
                await refundToWallet({
                    orderId: payment.orderId,
                    amountFils,
                    userId: payment.userId,
                    paymentId: payment._id,
                    requestId,
                    reference: refundRef,
                });
                await Payment.findByIdAndUpdate(payment._id, {
                    $set: {
                        status: 'REFUNDED',
                        refundedAmountPiastres: payment.amountPiastres,
                        refundedAt: new Date(),
                        'metadata.refundReason': 'ORDER_CONCURRENT_CANCEL_COMPENSATION',
                        'metadata.refundReference': refundRef,
                    }
                });
                await Order.findByIdAndUpdate(order._id, {
                    $set: { paymentStatus: 'refunded' }
                });
            } catch (refundErr) {
                logger.error('[PaymentService] Failed to compensate cancelled order during race', {
                    requestId, orderId: payment.orderId, error: refundErr.message
                });
            }
        }
    }
}

/**
 * Atomically process a failed/voided transaction webhook.
 */
async function _processFailedTransaction({ payment, transaction, transactionId, safePayload, isVoided, requestId }) {
    const failureReason = transaction.data?.message
        || (isVoided ? 'Transaction voided' : 'Transaction failed');

    const updated = await Payment.findOneAndUpdate(
        { _id: payment._id, status: 'PENDING' },
        {
            $set: {
                status:                'FAILED',
                providerTransactionId: transactionId,
                failedAt:              new Date(),
                failureReason:         failureReason.substring(0, 500), // trim for safety
            },
        },
        { new: true }
    );

    if (!updated) {
        logger.info('[PaymentService] Failed transaction — payment not in PENDING state (skipped)', {
            requestId, paymentId: payment._id, transactionId,
        });
        return;
    }

    const eventType = payment.purpose === 'WALLET_TOPUP' ? 'WALLET_TOPUP_FAILED' : 'PAYMENT_FAILED';

    await _recordEvent({
        paymentId:         payment._id,
        orderId:           payment.orderId || null,
        checkoutSessionId: payment.checkoutSessionId || null,
        eventType,
        provider:          'paymob',
        providerEventId:   transactionId,
        requestId,
        payloadSummary:    safePayload,
        message:           failureReason,
    });

    if (payment.checkoutSessionId) {
        const { CheckoutSession } = require('../../middlewares/CheckoutSession');
        await CheckoutSession.findOneAndUpdate(
            { _id: payment.checkoutSessionId, status: { $in: ['PENDING', 'PAYMENT_PENDING'] } },
            {
                $set: {
                    status:             'FAILED',
                    cancellationReason: failureReason,
                }
            }
        ).catch(() => {});
    } else if (payment.orderId) {
        await Order.findByIdAndUpdate(payment.orderId, {
            $set: { paymentStatus: 'failed' },
        }).catch(() => {});
    }

    logger.info(`[PaymentService] ${eventType}`, {
        requestId,
        paymentId: payment._id,
        transactionId,
        reason: failureReason,
    });
}

/**
 * Create an immutable PaymentEvent audit record.
 */
async function _recordEvent({ paymentId, orderId, eventType, provider, providerEventId, requestId, payloadSummary, message }) {
    try {
        await PaymentEvent.create({
            paymentId,
            orderId,
            eventType,
            provider:       provider || 'system',
            providerEventId: providerEventId || null,
            requestId:      requestId || null,
            payloadSummary: payloadSummary || null,
            message:        message || null,
        });
    } catch (err) {
        // Audit logging must never crash the main flow
        logger.error('[PaymentService] Failed to create PaymentEvent', {
            eventType, paymentId, message: err.message,
        });
    }
}

/**
 * Determine whether a Paymob refund error is a definitive rejection where
 * we are 100% CERTAIN that NO money was refunded to the card.
 *
 * ONLY on definitive rejection can we safely fall back to wallet credit.
 * On timeouts (ECONNABORTED, ETIMEDOUT), network errors, 5xx server errors,
 * or "already refunded" errors, the state is uncertain and wallet fallback
 * MUST NOT be executed (to prevent double compensation).
 */
function isDefinitiveRefundRejection(err) {
    if (!err) return false;
    const msg = (err.message || '').toLowerCase();
    const code = err.code;
    const status = err.statusCode || err.status || err.response?.status;

    // Timeouts and network disconnects are INDETERMINATE — MUST NOT fall back to wallet
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND' || code === 'ECONNRESET') {
        return false;
    }
    // If no HTTP response from provider, status is indeterminate
    if (!status) return false;
    // Server errors (5xx) from gateway are indeterminate
    if (status >= 500) return false;

    // "Already refunded" means funds already returned to card — MUST NOT refund to wallet
    if (msg.includes('already refunded') || msg.includes('exceeds')) {
        return false;
    }

    // HTTP 400 / 422 with definitive gateway rejection confirms no card refund took place
    if (status === 400 || status === 422) {
        return true;
    }

    return false;
}

/**
 * Authoritatively reconcile an uncertain refund via Paymob transaction status inquiry.
 * Safe for background jobs, admin dashboard, or customer retry.
 *
 * @param {object} params
 * @param {string} params.paymentId
 * @param {string} params.requestId
 * @returns {Promise<object>} Final reconciliation result
 */
async function reconcileUncertainRefund({ paymentId, requestId }) {
    const payment = await Payment.findById(paymentId);
    if (!payment) {
        throw new ApiError(404, 'Payment document not found', 'PAYMENT_NOT_FOUND');
    }
    if (!payment.providerTransactionId) {
        throw new ApiError(400, 'Payment has no providerTransactionId for inquiry', 'PAYMENT_PROVIDER_ERROR');
    }

    const paymobTx = await paymobService.getTransaction({
        transactionId: payment.providerTransactionId,
        requestId,
    });

    // Check authoritative boolean fields directly from provider data
    const isRefundedOnCard = Boolean(paymobTx.is_refunded || (Number(paymobTx.refunded_amount_cents) > 0));

    if (isRefundedOnCard) {
        // Confirmed: Card refund actually succeeded at the bank
        const refundedPiastres = Number(paymobTx.refunded_amount_cents) || payment.amountPiastres;
        const isFull = refundedPiastres >= payment.amountPiastres;

        await Payment.findByIdAndUpdate(payment._id, {
            status: isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
            refundedAmountPiastres: refundedPiastres,
            refundedAt: new Date(),
            'metadata.refundStatus': 'CONFIRMED',
            'metadata.refundMethod': 'CARD_GATEWAY',
            'metadata.refundNotified': true,
        });

        if (payment.orderId) {
            await Order.findByIdAndUpdate(payment.orderId, {
                $set: { paymentStatus: isFull ? 'refunded' : 'paid' },
            }).catch(() => {});
        }

        logger.info('[PaymentService] Uncertain refund reconciled: CARD_GATEWAY CONFIRMED', {
            paymentId: payment._id,
            refundedPiastres,
        });

        if (!payment.metadata?.refundNotified) {
            _notifyCustomerCardRefund({ payment, refundAmountPiastres: refundedPiastres }).catch(() => {});
        }

        return {
            status: isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
            refundMethod: 'CARD_GATEWAY',
            amountPiastres: refundedPiastres,
        };
    } else {
        // Confirmed: No card refund happened at the bank.
        const pref = String(payment.metadata?.refundPreference || '').trim().toUpperCase();
        if (pref === 'ORIGINAL_PAYMENT' || pref === 'CARD') {
            // Customer explicitly chose ORIGINAL_PAYMENT -> rule: do NOT convert to App Wallet!
            // Roll back the reservation so it can be retried or handled without double payout
            await Payment.findByIdAndUpdate(payment._id, {
                $inc: { refundedAmountPiastres: -payment.amountPiastres },
                $set: {
                    'metadata.refundStatus': 'FAILED',
                    'metadata.refundFailureReason': 'Card gateway confirmed transaction was not refunded at bank',
                },
            });
            logger.info('[PaymentService] Uncertain refund reconciled: Card refund confirmed NOT executed at bank. Wallet fallback skipped per ORIGINAL_PAYMENT preference.', {
                paymentId: payment._id,
            });
            return {
                status: 'FAILED',
                refundMethod: 'ORIGINAL_PAYMENT',
                amountPiastres: 0,
            };
        }

        // Safe to execute wallet fallback if not strictly ORIGINAL_PAYMENT
        const { piastresToFils } = require('../utils/money');
        const { refundToWallet } = require('./walletPaymentService');
        const amountFils = piastresToFils(payment.amountPiastres);

        await refundToWallet({
            orderId: payment.orderId,
            amountFils,
            userId: payment.userId,
            paymentId: payment._id,
            requestId,
        });

        await Payment.findByIdAndUpdate(payment._id, {
            status: 'REFUNDED',
            refundedAmountPiastres: payment.amountPiastres,
            refundedAt: new Date(),
            'metadata.refundStatus': 'CONFIRMED',
            'metadata.refundMethod': 'WALLET_FALLBACK',
        });

        if (payment.orderId) {
            await Order.findByIdAndUpdate(payment.orderId, {
                $set: { paymentStatus: 'refunded' },
            }).catch(() => {});
        }

        logger.info('[PaymentService] Uncertain refund reconciled: WALLET_FALLBACK CONFIRMED', {
            paymentId: payment._id,
            amountFils,
        });

        return {
            status: 'REFUNDED',
            refundMethod: 'WALLET_FALLBACK',
            amountFils,
        };
    }
}

/**
 * Dispatch FCM push & in-app notification when a card refund succeeds.
 * Non-blocking, fails gracefully, never throws.
 *
 * @param {object} params
 * @param {object} params.payment - The Payment document/object
 * @param {number} params.refundAmountPiastres - Refunded amount in integer piastres
 */
async function _notifyCustomerCardRefund({ payment, refundAmountPiastres }) {
    if (!payment?.userId) return;

    try {
        const { notifyClient } = require('../../services/notifyClient');
        const amountEgp = piastresToEgp(refundAmountPiastres);

        let orderNum = payment.orderNumericId;
        if (!orderNum && payment.orderId) {
            try {
                const ord = await Order.findById(payment.orderId).select('orderId').lean();
                if (ord?.orderId) orderNum = ord.orderId;
            } catch (_) {}
        }
        const orderRefStr = orderNum ? ` للطلب #${orderNum}` : '';

        const title = '💳 تم استرجاع المبلغ إلى بطاقتك البنكية';
        const body = `تمت معالجة استرجاع مبلغ ${amountEgp} ج.م إلى بطاقتك البنكية بنجاح${orderRefStr}. قد يستغرق ظهور المبلغ في كشف حسابك البنكي من 3 إلى 14 يوم عمل حسب البنك المُصدِر لبطاقتك.`;

        await notifyClient(
            payment.userId,
            title,
            body,
            {
                type: 'payment_refund_card',
                paymentId: String(payment._id || ''),
                orderId: String(payment.orderId || ''),
                orderNumericId: String(orderNum || ''),
                amount: String(amountEgp),
                currency: 'EGP',
                refundMethod: 'CARD_GATEWAY',
            }
        );

        logger.info('[PaymentService] Card refund notification sent to customer', {
            userId: payment.userId,
            paymentId: payment._id,
            amountEgp,
            orderNum,
        });
    } catch (notifErr) {
        logger.warn('[PaymentService] Failed to notify client of card refund', {
            paymentId: payment?._id,
            userId: payment?.userId,
            err: notifErr.message,
        });
    }
}

module.exports = {
    createPayment,
    processWebhookTransaction,
    refundPayment,
    isDefinitiveRefundRejection,
    reconcileUncertainRefund,
};
