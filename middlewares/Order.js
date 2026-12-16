const mongoose = require('mongoose');
const joi = require('joi');
const { ORDER_STATUSES, TASK_TYPES, TASK_STATUSES } = require('../constants/orderTypes');

/** Auto-increment counter for global_order_id */
const CounterSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
});
const Counter = mongoose.models.Counter || mongoose.model('Counter', CounterSchema);

let orderIdCounterSynced = false;

async function ensureOrderIdCounterSynced() {
    if (orderIdCounterSynced) return;
    try {
        const existing = await Counter.findById('global_order_id').lean();
        const ordersCol = mongoose.connection.collection('orders');
        const maxDocs = await ordersCol
            .find({ orderId: { $type: 'number' } })
            .sort({ orderId: -1 })
            .limit(1)
            .toArray();
        const maxExisting = maxDocs[0]?.orderId ?? 0;

        const currentSeq = existing?.seq ?? 0;
        if (maxExisting > currentSeq || !existing) {
            await Counter.findByIdAndUpdate(
                'global_order_id',
                { $set: { seq: Math.max(maxExisting, currentSeq) } },
                { upsert: true }
            );
        }
        orderIdCounterSynced = true;
    } catch (err) {
        // Fallback: don't crash if DB connection is still initializing
    }
}

async function getNextGlobalOrderId() {
    await ensureOrderIdCounterSynced();
    const counter = await Counter.findByIdAndUpdate(
        'global_order_id',
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
    );
    return counter.seq;
}

let taskIdCounterSynced = false;

/** Sync taskId counter once with max existing taskId in DB so new IDs continue after legacy data. */
async function ensureTaskIdCounterSynced() {
    if (taskIdCounterSynced) return;
    const existing = await Counter.findById('taskId').lean();
    if (existing && existing.seq > 0) {
        taskIdCounterSynced = true;
        return;
    }
    const agg = await Order.aggregate([
        { $unwind: { path: '$tasks', preserveNullAndEmptyArrays: false } },
        { $group: { _id: null, maxId: { $max: '$tasks.taskId' } } },
    ]);
    const maxExisting = agg[0]?.maxId ?? 0;
    await Counter.findByIdAndUpdate(
        'taskId',
        { $set: { seq: maxExisting } },
        { upsert: true }
    );
    taskIdCounterSynced = true;
}

/** Global auto-increment for taskId (continues across all orders, not per-order). */
async function getNextTaskId() {
    await ensureTaskIdCounterSynced();
    const counter = await Counter.findByIdAndUpdate(
        'taskId',
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
    );
    return counter.seq;
}


/** Order status & task types: see `constants/orderTypes.js` */

const PurchaseItemSchema = new mongoose.Schema(
    {
        name: { type: String, trim: true, default: '' },
        quantity: { type: Number, default: 0 },
        price: { type: Number, default: 0 },
    },
    { _id: false }
);

const LocationSchema = new mongoose.Schema(
    {
        streetName: { type: String, trim: true, default: '' },
        entranceNumber: { type: String, trim: true, default: '' },
        phoneNumber: { type: String, trim: true, default: '' },
    },
    { _id: false }
);

const TaskSchema = new mongoose.Schema(
    {
        taskId: { type: Number, required: true },
        type: { type: String, enum: [...TASK_TYPES], required: true },
        // حالة التاسك — pending | picked_up | completed
        taskStatus: { type: String, default: 'pending' },
        status: { type: String, default: 'pending' },
        isPickedUp: { type: Boolean, default: false },
        isDelivered: { type: Boolean, default: false },
        arrivedAt: { type: Date, default: null },    // وقت وصول المندوب لنقطة الاستلام
        pickedUpAt: { type: Date, default: null },   // وقت تأكيد الاستلام
        delayedAt: { type: Date, default: null },    // وقت تسجيل تأخير العميل
        deliveredAt: { type: Date, default: null },  // وقت اكتمال التسليم
        completedAt: { type: Date, default: null },  // وقت إنهاء المهمة
        fromLatitude: { type: Number, default: 0 },
        fromLongitude: { type: Number, default: 0 },
        toLatitude: { type: Number, default: 0 },
        toLongitude: { type: Number, default: 0 },
        googleMapAddressFrom: { type: String, trim: true, default: '' },
        googleMapAddressTo: { type: String, trim: true, default: '' },
        pickupLocation: { type: LocationSchema, default: () => ({}) },
        deliveryLocation: { type: LocationSchema, default: () => ({}) },
        paymentLocation: { type: String, trim: true, default: '' },
        isClientPaidForItems: { type: Boolean, default: false },
        isDriverReimbursed: { type: Boolean, default: false },
        deliveryDescription: { type: String, trim: true, default: '' },
        itemPhotoBefore: { type: String, trim: true, default: '' },
        itemPhotoAfter: { type: String, trim: true, default: '' },
        purchaseItems: { type: [PurchaseItemSchema], default: [] },
        representativeWillPay: { type: Boolean, default: false },
        representativePaymentAmount: { type: Number, default: 0 },
        purchaseDetails: { type: String, trim: true, default: '' },
        paymentMethod: { type: String, trim: true, default: 'cash' },
    },
    { _id: false }
);

const OrderSchema = new mongoose.Schema(
    {
        orderId: { type: Number, unique: true },
        clientId: {
            type: String,
            required: true,
            trim: true,
        },
        representativeId: { type: String, trim: true, default: null },

        // سعر التوصيل الأصلي قبل الخصم (بالفلس)
        originalDeliveryPrice: { type: Number, default: null },
        // سعر التوصيل بعد الخصم (بالفلس) — هو نفس القيمة المستخدمة في الدفع
        totalDeliveryPrice: { type: Number, default: 0 },
        // مقدار الخصم الذي خُصم (بالفلس) — 0 إذا لم يُستخدم خصم
        discountAmount: { type: Number, default: 0 },
        // نسبة الخصم 0-100 (إذا كان النوع percentage) — null إذا لم يُستخدم
        discountPercentage: { type: Number, default: null },
        // كود الخصم المستخدم — null إذا لم يُستخدم كود
        discountCode: { type: String, trim: true, default: null },
        // نوع الخصم: 'percentage' | 'fixed' | 'user_discount' — null إذا لم يُستخدم
        discountType: { type: String, trim: true, default: null },

        totalPrice: { type: Number, default: 0 },
        totalDistanceKm: { type: Number, default: 0 },
        vehicleTypeId: { type: String, trim: true, default: null },
        vehicleName: { type: String, trim: true, default: null },
        vehicleTypeName: { type: String, trim: true, default: null },
        is_ladies_only: { type: Boolean, default: false },
        orderType: { type: String, trim: true, default: null },
        orderCategory: {
            type: String,
            enum: ['delivery', 'purchase', 'passenger'],
            default: 'delivery',
            trim: true,
        },
        governorate: { type: String, trim: true, default: null, index: true },
        paymentMethod: { type: String, trim: true, default: 'cash' },
        // ─── Online Payment Status (Paymob integration) ───────────────────────
        // Separate from order fulfillment status — updated ONLY by verified webhook
        paymentStatus: {
            type: String,
            enum: ['unpaid', 'pending', 'paid', 'failed', 'refunded'],
            default: 'unpaid',
        },
        representativeWillPay: { type: Boolean, default: false },
        representativePaymentAmount: { type: Number, default: 0 },
        purchaseDetails: { type: String, trim: true, default: '' },
        isBusinessOrder: { type: Boolean, default: false },
        storeOrderId: { type: Number, default: null, index: true },
        parentGroupId: { type: String, default: null, index: true },
        items: { type: [mongoose.Schema.Types.Mixed], default: [] },
        status: {
            type: String,
            enum: ORDER_STATUSES,
            default: 'waiting',
        },
        cancellationReason: { type: String, trim: true, default: null },
        reviewReason: { type: String, trim: true, default: null },
        tasks: { type: [TaskSchema], default: [] },

        // ─── حقول التايمر ومواعيد الاستلام والتسليم ──────────────────────────────
        // وقت قبول المندوب للأوردر — يُستخدم لحساب رسوم الإلغاء
        acceptedAt: { type: Date, default: null },
        // وقت ضغط المندوب على "تأكيد الوصول" لنقطة الاستلام
        arrivalConfirmedAt: { type: Date, default: null },
        // وقت وصول المندوب لنقطة الاستلام
        arrivedAt: { type: Date, default: null },
        // وقت انتهاء التايمر = arrivalConfirmedAt + arrivalTimerMinutes
        arrivalTimerExpiredAt: { type: Date, default: null },
        // هل ضغط المندوب على "العميل تأخر"؟
        isClientDelayed: { type: Boolean, default: false },
        // وقت تسجيل التأخير
        delayedAt: { type: Date, default: null },
        // وقت تسليم المندوب للأوردر وإنهائه
        deliveredAt: { type: Date, default: null },
        completedAt: { type: Date, default: null },
        
        allLocationsInOrder: { type: [mongoose.Schema.Types.Mixed], default: [] },
        
        // ─── Email Completion Safeguards ─────────────────────────────────────────
        completionEmailSent: { type: Boolean, default: false },
        completionEmailSentAt: { type: Date, default: null },
        
        // ─── PoD V2 ─────────────────────────────────────────────────────────────
        activeDeliverySessionId: { type: String, default: null },
        isWalletProcessed: { type: Boolean, default: false },
        companyCommissionFils: { type: Number, default: 0 },
        companyCommissionDeducted: { type: Boolean, default: false },
        repEarningsFils: { type: Number, default: 0 },
        
        // ─── Route Single Source of Truth ─────────────────────────────────────────
        pricingVersion: { type: Number, default: 1 },
        routeStatus: { type: String, enum: ['READY', 'FAILED', 'PROCESSING'], default: 'PROCESSING' },
        routeSource: { type: String, enum: ['GOOGLE', 'CACHE', 'REROUTE'], default: 'GOOGLE' },
        routeSnapshot: {
            schemaVersion: { type: Number, default: 1 },
            encodedPolyline: { type: String, default: null },
            legPolylines: { type: [String], default: [] },
            compression: { type: String, enum: ['none', 'gzip', 'brotli'], default: 'none' },
            routeChecksum: { type: String, default: null },
            distanceMeters: { type: Number, default: 0 },
            durationSeconds: { type: Number, default: 0 },
            routeCreatedAt: { type: Date, default: null },
            travelMode: { type: String, default: 'DRIVE' },
            routingPreference: { type: String, default: 'TRAFFIC_AWARE' },
            polylineQuality: { type: String, default: 'HIGH_QUALITY' },
            polylineEncoding: { type: String, default: 'ENCODED_POLYLINE' },
            provider: { type: String, default: 'google' },
            providerVersion: { type: String, default: 'v2' }
        },

        // ─── Idempotency Fields (Durable Ground Truth) ───────────────────────────
        idempotencyKey: { type: String, trim: true, default: null },
        idempotencyPayloadHash: { type: String, trim: true, default: null },

        // GeoJSON pickup point (derived from tasks / allLocationsInOrder on save).
        // Backs the 2dsphere index used by GET /orders/waiting so a representative's
        // "orders within 15 km" is an indexed query instead of scanning a capped,
        // nationwide list in JS. Absent when the order has no valid pickup coords.
        pickupGeo: {
            type: new mongoose.Schema(
                {
                    type: { type: String, enum: ['Point'], required: true },
                    coordinates: { type: [Number], required: true },
                },
                { _id: false }
            ),
            default: undefined,
        },
    },
    { timestamps: true }
);

OrderSchema.index({ status: 1, isBusinessOrder: 1, createdAt: -1 });
OrderSchema.index({ status: 1, orderCategory: 1, createdAt: -1 });
OrderSchema.index({ status: 1, governorate: 1, createdAt: -1 });
OrderSchema.index({ createdAt: -1 });
OrderSchema.index({ clientId: 1, createdAt: -1, _id: -1 });
OrderSchema.index({ userId: 1, createdAt: -1, _id: -1 });
OrderSchema.index({ clientId: 1, status: 1, createdAt: -1, _id: -1 });
OrderSchema.index({ representativeId: 1, createdAt: -1, _id: -1 });
OrderSchema.index({ representativeId: 1, orderId: -1, _id: -1 });
// Rep's current active order (app-open restoration / background-location checks)
OrderSchema.index({ representativeId: 1, status: 1, acceptedAt: -1 });
OrderSchema.index({ orderId: -1, _id: -1 });
// Waiting-orders radius lookup for representatives (status equality + $geoWithin).
// 2dsphere indexes skip documents without pickupGeo, so legacy orders are unaffected.
OrderSchema.index({ status: 1, pickupGeo: '2dsphere' }, { name: 'status_pickupGeo_2dsphere' });

// ─── Durable Idempotency Compound Index (User-Scoped) ─────────────────────────
// Partial index ignores null/missing/empty idempotencyKey to allow non-idempotent
// orders without index bloat, while strictly enforcing exactly-once per client.
OrderSchema.index(
    { clientId: 1, idempotencyKey: 1 },
    {
        unique: true,
        partialFilterExpression: {
            idempotencyKey: { $type: 'string', $gt: '' },
        },
        name: 'uniq_order_client_idempotency_v1',
    }
);

OrderSchema.pre('validate', function () {
    if (!this.clientId && (this.userId || this._doc?.userId)) {
        this.clientId = String(this.userId || this._doc?.userId);
    }
    // Keep the geo pickup point in sync with the pickup coordinates.
    if (this.isNew || !this.pickupGeo || this.isModified('tasks') || this.isModified('allLocationsInOrder')) {
        try {
            const { buildPickupGeo } = require('../utils/orderPickupCoords');
            const geo = buildPickupGeo(this);
            if (geo) this.pickupGeo = geo;
        } catch (_) { /* never block an order write on geo derivation */ }
    }
});

/** Assign auto-increment orderId before saving */
OrderSchema.pre('save', async function () {
    if (this.isNew && !this.orderId) {
        this.orderId = await getNextGlobalOrderId();
    }
    if (!this.clientId && (this.userId || this._doc?.userId)) {
        this.clientId = String(this.userId || this._doc?.userId);
    }
});

// ─── Rating recovery cache invalidation ──────────────────────────────────────
// GET /ratings/pending caches "nothing pending" per user for a few minutes.
// When an order reaches a completed status (from ANY code path: tasks, PoD,
// event bus, termination…), drop that cache for its participants so the rating
// prompt can be recovered immediately on another device. Fire-and-forget.
const _RATING_COMPLETED_STATUSES = new Set(['completed', 'delivered', 'تم التسليم', 'مكتمل', '3', 'ended', 'done']);
function _invalidateRatingPendingCache(doc, status) {
    try {
        if (!doc || !_RATING_COMPLETED_STATUSES.has(String(status || '').toLowerCase())) return;
        const { redisDel } = require('../config/redis');
        [doc.clientId, doc.userId, doc.representativeId]
            .filter(Boolean)
            .forEach((id) => redisDel(`rating_pending_none:${id}`).catch(() => {}));
    } catch (_) { /* never break a write because of cache hygiene */ }
}
OrderSchema.post('save', function (doc) {
    _invalidateRatingPendingCache(doc, doc?.status);
});
OrderSchema.post('findOneAndUpdate', function (doc) {
    const upd = this.getUpdate() || {};
    const newStatus = upd.$set?.status ?? upd.status ?? doc?.status;
    _invalidateRatingPendingCache(doc, newStatus);
});

const Order = mongoose.model('Order', OrderSchema, 'orders');

/** One-time migration: assign unified global orderId (1, 2, 3...) to all existing Order documents in 'orders' */
async function migrateUnifiedOrderIds() {
    try {
        const existingCounter = await Counter.findById('global_order_id');
        if (existingCounter && existingCounter.seq > 0) {
            return; // Migration already completed, skip scanning database on boot
        }
        
        console.log('🔄 [Migration] Starting unified global order ID assignment...');
        
        const ordersCol = mongoose.connection.collection('orders');
        const allDocs = await ordersCol.find({}).sort({ createdAt: 1 }).toArray();

        if (allDocs.length === 0) {
            return;
        }

        let currentSeq = 0;
        for (const doc of allDocs) {
            currentSeq++;
            const updateFields = { orderId: currentSeq, orderCategory: 'delivery', isBusinessOrder: false };
            await ordersCol.updateOne({ _id: doc._id }, { $set: updateFields });
        }

        await Counter.findByIdAndUpdate(
            'global_order_id',
            { $set: { seq: currentSeq } },
            { upsert: true }
        );

        console.log(`✅ [Migration] Successfully assigned unified global order IDs 1 to ${currentSeq} across all orders in 'orders' collection.`);
    } catch (e) {
        console.error('❌ [Migration] Unified Order ID migration error:', e.message);
    }
}

/** One-time migration: legacy numeric status → string (run after DB connect). */
async function migrateOrderStatusFromNumbersToStrings() {
    const map = [
        [0, 'waiting'],
        [1, 'accepted'],
        [2, 'completed'],
        [3, 'cancelled'],
    ];
    for (const [num, str] of map) {
        const res = await Order.updateMany({ status: num }, { $set: { status: str } });
        if (res.modifiedCount > 0) {
            console.log(`✅ Migrated ${res.modifiedCount} orders: status ${num} → "${str}"`);
        }
    }
}


// ─── Joi validation ──────────────────────────────────────────────────────────

const locationSchema = joi.object({
    streetName: joi.string().trim().allow('', null).default(''),
    entranceNumber: joi.string().trim().allow('', null).default(''),
    phoneNumber: joi.string().trim().allow('', null).default(''),
});

const purchaseItemSchema = joi.object({
    name: joi.string().trim().allow('', null).default(''),
    quantity: joi.number().allow(null).min(0).default(0),
    price: joi.number().allow(null).min(0).default(0),
});

const taskSchema = joi.object({
    taskId: joi.any().forbidden().messages({
        'any.unknown': 'taskId is generated automatically',
    }),
    type: joi
        .string()
        .valid(...TASK_TYPES)
        .required()
        .messages({
            'any.required': 'task type is required (purchase or delivery)',
            'any.only': `task type must be one of: ${TASK_TYPES.join(', ')}`,
        }),
    fromLatitude: joi.number().allow(null).default(0),
    fromLongitude: joi.number().allow(null).default(0),
    toLatitude: joi.number().allow(null).default(0),
    toLongitude: joi.number().allow(null).default(0),
    googleMapAddressFrom: joi.string().trim().allow('', null).default(''),
    googleMapAddressTo: joi.string().trim().allow('', null).default(''),
    pickupLocation: locationSchema.allow(null).default({}),
    deliveryLocation: locationSchema.allow(null).default({}),
    paymentLocation: joi.string().trim().allow('', null).default(''),
    isClientPaidForItems: joi.boolean().allow(null).default(false),
    isDriverReimbursed: joi.boolean().allow(null).default(false),
    deliveryDescription: joi.string().trim().allow('', null).default(''),
    itemPhotoBefore: joi.string().trim().allow('', null).default(''),
    itemPhotoAfter: joi.string().trim().allow('', null).default(''),
    purchaseItems: joi.array().items(purchaseItemSchema).allow(null).default([]),
    representativeWillPay: joi.boolean().allow(null).default(false),
    representativePaymentAmount: joi.number().min(0).allow(null).default(0),
    purchaseDetails: joi.string().trim().allow('', null).default(''),
    paymentMethod: joi.string().trim().allow('', null).default('cash'),
});

function validateCreateOrder(object) {
    const schema = joi.object({
        clientId: joi.string().trim().optional().allow('', null),
        // السعر الأصلي — اختياري، يُرسَل فقط لو استُخدم خصم
        originalDeliveryPrice: joi.number().min(0).allow(null).default(null),
        // السعر بعد الخصم (أو السعر العادي لو مفيش خصم)
        totalDeliveryPrice: joi.number().min(0).default(0),
        // حقول الخصم — كلها اختيارية
        discountAmount: joi.number().min(0).default(0),
        discountPercentage: joi.number().min(0).max(100).allow(null).default(null),
        discountCode: joi.string().trim().allow(null, '').default(null),
        discountType: joi
            .string()
            .trim()
            .allow(null, '')
            .default(null),

        totalPrice: joi.number().min(0).default(0),
        totalDistanceKm: joi.number().min(0).default(0),
        vehicleTypeId: joi.string().trim().allow(null, '').default(null),
        vehicleName: joi.string().trim().allow(null, '').default(null),
        vehicleTypeName: joi.string().trim().allow(null, '').default(null),
        is_ladies_only: joi.boolean().allow(null).default(false),
        orderType: joi.string().trim().allow(null, '').default(null),
        orderCategory: joi.string().trim().valid('delivery', 'purchase', 'passenger').default('delivery'),
        paymentMethod: joi.string().trim().allow(null, '').default('cash'),
        representativeWillPay: joi.boolean().allow(null).default(false),
        representativePaymentAmount: joi.number().min(0).allow(null).default(0),
        purchaseDetails: joi.string().trim().allow(null, '').default(''),
        clientFcmToken: joi.string().trim().allow(null, '').optional(),
        tasks: joi.array().items(taskSchema).min(1).required().messages({
            'any.required': 'tasks array is required',
            'array.min': 'At least one task is required',
        }),
    });
    const result = schema.validate(object, { abortEarly: false, allowUnknown: true });
    if (!result.error && result.value) normalizePurchaseTotals(result.value);
    return result;
}

/**
 * طلبات الشراء المتعددة: كل مهمة ليها مبلغ منتجات خاص بيها. مصدر الحقيقة الوحيد
 * لمبلغ الشراء على مستوى الطلب = مجموع المهام (مش أول مهمة بس) — عشان الإجمالي
 * اللي بيدفعه العميل وبيحصّله المندوب يبقى صح. لو مفيش مبالغ على المهام نسيب
 * قيمة الطلب زي ما هي (طلب قديم / مهمة واحدة).
 */
function normalizePurchaseTotals(value) {
    const tasks = Array.isArray(value.tasks) ? value.tasks : [];
    let sum = 0;
    let anyTaskWillPay = false;
    const details = [];
    for (const t of tasks) {
        if (!t || typeof t !== 'object') continue;
        const amt = Number(t.representativePaymentAmount);
        if (Number.isFinite(amt) && amt > 0) sum += amt;
        if (t.representativeWillPay === true) anyTaskWillPay = true;
        const d = typeof t.purchaseDetails === 'string' ? t.purchaseDetails.trim() : '';
        if (d && !details.includes(d)) details.push(d);
    }
    if (sum > 0) {
        value.representativePaymentAmount = Math.round(sum * 100) / 100;
        if (anyTaskWillPay) value.representativeWillPay = true;
    }
    if (details.length > 1) {
        value.purchaseDetails = details.join('\n');
    } else if (details.length === 1 && !(value.purchaseDetails || '').trim()) {
        value.purchaseDetails = details[0];
    }
    return value;
}

function validateCancelOrder(object) {
    const schema = joi.object({
        reason: joi.string().trim().min(1).max(2000).required().messages({
            'any.required': 'reason is required (cancellation reason)',
            'string.min': 'reason cannot be empty',
            'string.max': 'reason is too long (max 2000 characters)',
        }),
        refundPreference: joi.string().valid('wallet', 'card', 'APP_WALLET', 'ORIGINAL_PAYMENT', 'app_wallet', 'original_payment').optional().allow(null, ''),
    });
    return schema.validate(object, { abortEarly: false, allowUnknown: true });
}

/** Safe one-time index migration: ensure partial unique compound index for order idempotency */
async function fixOrderIdempotencyIndexes() {
    if (mongoose.connection.readyState !== 1) return;
    try {
        const ordersCol = mongoose.connection.collection('orders');
        if (ordersCol) {
            const indexes = await ordersCol.indexes();
            for (const idx of indexes) {
                const isBadIdx =
                    (idx.name === 'idempotencyKey_1' || idx.name === 'clientId_1_idempotencyKey_1') &&
                    !idx.partialFilterExpression;
                if (isBadIdx) {
                    try {
                        await ordersCol.dropIndex(idx.name);
                        console.log(`[OrderIndexFix] Dropped outdated index on orders: ${idx.name}`);
                    } catch (e) {
                        console.warn(`[OrderIndexFix] Could not drop index ${idx.name} on orders:`, e.message);
                    }
                }
            }
            await ordersCol.createIndex(
                { clientId: 1, idempotencyKey: 1 },
                {
                    unique: true,
                    partialFilterExpression: {
                        idempotencyKey: { $type: 'string', $gt: '' },
                    },
                    name: 'uniq_order_client_idempotency_v1',
                    background: true,
                }
            );
        }
    } catch (err) {
        console.warn('[OrderIndexFix] Error inspecting/creating orders idempotency indexes:', err.message);
    }
}

module.exports = {
    Order,
    ORDER_STATUSES,
    TASK_STATUSES,
    TASK_TYPES,
    getNextTaskId,
    getNextGlobalOrderId,
    validateCreateOrder,
    validateCancelOrder,
    migrateOrderStatusFromNumbersToStrings,
    migrateUnifiedOrderIds,
    fixOrderIdempotencyIndexes,
};

