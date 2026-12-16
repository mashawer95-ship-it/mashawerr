const mongoose = require('mongoose');
const asyncHandler = require('express-async-handler');
const joi = require('joi');
const { ORDER_STATUSES } = require('../constants/orderTypes');
const {
    Order,
    getNextTaskId,
    validateCreateOrder,
    validateCancelOrder,
} = require('../middlewares/Order');
const { buildGovernorateConditions } = require('../utils/governorateFilter');
const { escapeRegex } = require('../utils/escapeRegex');
const { User } = require('../middlewares/User');
// StoreOrder removed – delivery-only
const { RepTargetAchievement } = require('../middlewares/RepTarget');
const {
    assertUserCanUseDiscountCode,
    assertUserCanUseGlobalDiscount,
    consumeDiscountAfterSuccessfulOrder,
    resolveAuthoritativeDiscount,
} = require('../middlewares/Discount');

const { buildUrl } = require('../config/urlBuilder');
const { notifyClient } = require('../services/notifyClient');
const { calculateRoute, calculateRouteCached } = require('../services/googleRoutesService');
const { getOrCreatePricing, kdToFils } = require('../middlewares/Pricing');
const { redisGet, redisSet, redisDel } = require('../config/redis');
const {
    getCompletedIdempotency,
    acquireInFlightLock,
    recordIdempotencySuccess,
    releaseIdempotencyLock,
} = require('../utils/orderIdempotencyHelper');
const logger = require('../utils/logger');
const metrics = require('../utils/metrics');
const { resolveOrderIds } = require('../utils/orderIdResolver');
const crypto = require('crypto');
const Redis = require('ioredis');
const zlib = require('zlib');
const util = require('util');
const gzipAsync = util.promisify(zlib.gzip);
const gunzipAsync = util.promisify(zlib.gunzip);
const { getCachedRepCommission, calcRepEarnings, resolveOrderRepCommissionPctSync } = require('../middlewares/RepCommission');
const { checkAndRewardTarget } = require('../utils/targetRewardHelper');
const { sanitizeErrorResponse, isOwnerOrAuthorized } = require('../middlewares/objectAuthorization');
const { normalizeGovernorate, detectGovernorateFromText, EGYPT_GOVERNORATES } = require('../utils/governorateHelper');
const {
    normalizePagination,
    buildPaginationMetadata,
    setPaginationHeaders,
    formatPaginatedResponse,
} = require('../utils/pagination');

/** Returns null for stale Render-local image URLs that no longer exist. */
function sanitizeImageUrl(url) {
    if (!url) return null;
    if (url.includes('onrender.com/uploads/')) return null;
    return url;
}

/**
 * Batch-fetch all unique representatives referenced by the orders list
 * and merge their profile data into each formatted order.
 * Uses a single DB query regardless of how many orders are returned.
 */
async function enrichOrdersWithRepData(req, formattedOrders) {
    const repIds = [...new Set(
        formattedOrders
            .map((o) => o.representativeId)
            .filter(Boolean)
    )];
    if (repIds.length === 0) return formattedOrders;

    try {
        const mongoose = require('mongoose');
        const objectIds = repIds
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        const reps = await User.find({ _id: { $in: objectIds } })
            .select('firstName lastName phone profileImage vehicleNumber vehicleColor vehicleModel vehicleImage email userType isAvailable createdAt lastLocation')
            .lean();

        // ─── Calculate Completed Orders & Ratings for each Rep ───
        const { UserRating } = require('../middlewares/UserRating');
        const { getDriverLocation } = require('../redis/trackingRedis');

        // Batch count completed orders for these representatives (trips)
        const completedCounts = await Order.aggregate([
            {
                $match: {
                    representativeId: { $in: repIds },
                    status: { $in: ['completed', 'delivered'] }
                }
            },
            {
                $group: {
                    _id: '$representativeId',
                    count: { $sum: 1 }
                }
            }
        ]);
        const tripsMap = {};
        completedCounts.forEach((c) => {
            if (c._id) tripsMap[c._id.toString()] = c.count;
        });

        // Batch calculate rating average & count for these representatives
        const ratingAggs = await UserRating.aggregate([
            {
                $match: {
                    rateeId: { $in: repIds },
                    rateeType: 'representative'
                }
            },
            {
                $group: {
                    _id: '$rateeId',
                    avgRating: { $avg: '$rating' },
                    ratingCount: { $sum: 1 }
                }
            }
        ]);
        const ratingMap = {};
        ratingAggs.forEach((r) => {
            if (r._id) {
                ratingMap[r._id.toString()] = {
                    avgRating: Math.round(r.avgRating * 10) / 10,
                    ratingCount: r.ratingCount
                };
            }
        });

        // Map repId -> repData
        const repMap = {};
        for (const rep of reps) {
            const repIdStr = rep._id.toString();
            const rInfo = ratingMap[repIdStr] || { avgRating: 4.9, ratingCount: 0 };
            const tripsCount = tripsMap[repIdStr] || 0;

            let liveLat = null;
            let liveLng = null;
            try {
                const redisLoc = await getDriverLocation(repIdStr);
                if (redisLoc && redisLoc.lat != null && redisLoc.lng != null) {
                    liveLat = redisLoc.lat;
                    liveLng = redisLoc.lng;
                }
            } catch (_) { }

            if (liveLat == null && rep.lastLocation && rep.lastLocation.lat != null && rep.lastLocation.lng != null) {
                liveLat = rep.lastLocation.lat;
                liveLng = rep.lastLocation.lng;
            }

            repMap[repIdStr] = {
                representativeId: repIdStr,
                driverId: repIdStr,
                representativeLatitude: liveLat,
                representativeLongitude: liveLng,
                driverLatitude: liveLat,
                driverLongitude: liveLng,
                representativeName: `${rep.firstName || ''} ${rep.lastName || ''}`.trim() || null,
                representativePhone: rep.phone || null,
                representativeEmail: rep.email || null,
                representativeProfileImage: sanitizeImageUrl(buildUrl(req, rep.profileImage)),
                representativeUserType: rep.userType || null,
                representativeIsAvailable: rep.isAvailable ?? null,
                representativeJoinedAt: rep.createdAt || null,
                vehicleNumber: rep.vehicleNumber || null,
                vehicleColor: rep.vehicleColor || null,
                vehicleModel: rep.vehicleModel || null,
                vehicleImage: sanitizeImageUrl(buildUrl(req, rep.vehicleImage)),

                // 🌟 Return trips count & rating for customer view
                driverRating: rInfo.avgRating,
                driverRatingCount: tripsCount > 0 ? tripsCount : rInfo.ratingCount,
                representativeRating: rInfo.avgRating,
                representativeTripsCount: tripsCount,
            };
        }

        return formattedOrders.map((o) => ({
            ...o,
            ...(o.representativeId ? (repMap[o.representativeId] || {}) : {}),
        }));
    } catch (err) {
        console.error('[enrichOrdersWithRepData] Failed:', err.message);
        return formattedOrders; // fallback: ارجع الأوردرات بدون بيانات المندوب
    }
}

/**
 * Batch-fetch client profile data and merge into each formatted order.
 */
async function enrichOrdersWithClientData(req, formattedOrders) {
    const clientIds = [...new Set(
        formattedOrders
            .map((o) => o.clientId)
            .filter(Boolean)
    )];

    try {
        const clientMap = {};
        if (clientIds.length > 0) {
            const mongoose = require('mongoose');
            const objectIds = clientIds
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id));

            if (objectIds.length > 0) {
                const clients = await User.find({ _id: { $in: objectIds } })
                    .select('firstName lastName phone profileImage governorate gender')
                    .lean();

                for (const c of clients) {
                    clientMap[c._id.toString()] = {
                        clientName: `${c.firstName || ''} ${c.lastName || ''}`.trim() || null,
                        clientPhoneNumber: c.phone || null,
                        clientPhotoUrl: sanitizeImageUrl(buildUrl(req, c.profileImage)),
                        governorate: c.governorate || null,
                        clientGovernorate: c.governorate || null,
                        clientGender: c.gender || null,
                    };
                }
            }
        }

        return formattedOrders.map((o) => {
            const cData = o.clientId ? (clientMap[o.clientId.toString()] || {}) : {};

            const rawName = cData.clientName || o.clientName || (o.userInfo ? `${o.userInfo.firstName || ''} ${o.userInfo.lastName || ''}`.trim() : null);
            const clientName = (rawName && rawName !== 'عميل محذوف' && String(rawName).trim().length > 0) ? String(rawName).trim() : (o.clientName && o.clientName !== 'عميل محذوف' ? o.clientName : 'عميل');

            const clientPhoneNumber = cData.clientPhoneNumber || o.clientPhoneNumber || o.userInfo?.phone || o.customerPhone || null;
            const clientPhotoUrl = cData.clientPhotoUrl || o.clientPhotoUrl || (o.userInfo?.profileImage ? sanitizeImageUrl(buildUrl(req, o.userInfo.profileImage)) : null) || null;
            const clientGov = cData.clientGovernorate || o.userInfo?.governorate || o.governorate || null;
            const clientGender = cData.clientGender || o.clientGender || o.userInfo?.gender || null;

            return {
                ...o,
                clientName,
                clientPhoneNumber,
                clientPhotoUrl,
                clientGovernorate: o.governorate || clientGov || null,
                governorate: o.governorate || clientGov || null,
                clientGender,
            };
        });
    } catch (err) {
        console.error('[enrichOrdersWithClientData] Failed:', err.message);
        return formattedOrders;
    }
}

/**
 * Batch-fetch vehicle type names for orders with vehicleTypeId but missing vehicleName.
 */
async function enrichOrdersWithVehicleData(req, formattedOrders) {
    const vehicleTypeIds = [...new Set(
        formattedOrders
            .filter((o) => o.vehicleTypeId && (!o.vehicleName || !o.vehicleTypeName))
            .map((o) => o.vehicleTypeId)
    )];
    if (vehicleTypeIds.length === 0) return formattedOrders;

    try {
        const { VehicleType } = require('../middlewares/VehicleType');
        const mongoose = require('mongoose');
        const validObjectIds = vehicleTypeIds
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        const vehicleTypes = await VehicleType.find({ _id: { $in: validObjectIds } }).lean();
        const vMap = {};
        for (const vt of vehicleTypes) {
            vMap[vt._id.toString()] = {
                name: vt.name_ar || vt.name_en || null,
                is_ladies_only: Boolean(vt.is_ladies_only),
            };
        }

        return formattedOrders.map((o) => {
            const vtInfo = o.vehicleTypeId ? vMap[o.vehicleTypeId] : null;
            if (vtInfo) {
                return {
                    ...o,
                    vehicleName: o.vehicleName || vtInfo.name,
                    vehicleTypeName: o.vehicleTypeName || vtInfo.name,
                    is_ladies_only: o.is_ladies_only !== undefined ? o.is_ladies_only : vtInfo.is_ladies_only,
                    isLadiesOnly: o.isLadiesOnly !== undefined ? o.isLadiesOnly : vtInfo.is_ladies_only,
                };
            }
            return o;
        });
    } catch (err) {
        console.error('[enrichOrdersWithVehicleData] Failed:', err.message);
        return formattedOrders;
    }
}

/** Legacy DB had numeric status; normalize for responses. */
const LEGACY_STATUS_MAP = { 0: 'waiting', 1: 'accepted', 2: 'completed', 3: 'cancelled' };

function normalizeOrderStatus(raw) {
    if (raw == null || raw === '') return 'waiting';
    if (typeof raw === 'number') return LEGACY_STATUS_MAP[raw] ?? 'waiting';
    if (ORDER_STATUSES.includes(raw)) return raw;
    return 'waiting';
}

/** Returns sanitized image URL, returning null only for empty or invalid values. */
function sanitizeImageUrl(url) {
    if (!url) return null;
    const str = String(url).trim();
    if (!str || str === 'null' || str === 'undefined') return null;
    return str;
}

function formatOrder(req, order, commissionCfg, repUser = null) {
    const status = normalizeOrderStatus(order.status);
    const tasksWithIds = (order.tasks || []).map((task) => {
        const t = typeof task.toObject === 'function' ? task.toObject() : { ...task };
        const rawBefore = t.itemPhotoBefore || t.ItemPhotoBefore || t.pickupPhoto || t.pickupPhotoUrl || t.photoBefore || null;
        const rawAfter = t.itemPhotoAfter || t.ItemPhotoAfter || t.deliveryPhoto || t.deliveryPhotoUrl || t.podPhoto || t.proofPhoto || t.photoAfter || null;

        const beforeUrl = rawBefore ? sanitizeImageUrl(buildUrl(req, rawBefore)) : null;
        const afterUrl = rawAfter ? sanitizeImageUrl(buildUrl(req, rawAfter)) : null;

        const taskArrived = t.arrivedAt || t.pickedUpAt || (order.arrivedAt || order.arrivalConfirmedAt || null);
        const taskDelivered = t.deliveredAt || t.completedAt || (t.taskStatus === 'completed' || status === 'completed' || status === 'delivered' ? (order.deliveredAt || order.completedAt || null) : null);
        const isTaskDelivered = Boolean(t.isDelivered || t.isDelevered || t.deliveredAt || t.completedAt || taskDelivered || status === 'completed' || status === 'delivered');
        const isTaskPickedUp = Boolean(t.isPickedUp || t.pickedUp || t.pickedUpAt || isTaskDelivered || status === 'delivering');
        const derivedTaskStatus = isTaskDelivered ? 'completed' : (isTaskPickedUp ? 'picked_up' : (taskArrived ? 'arrived' : (t.taskStatus || t.status || 'pending')));

        return {
            ...t,
            taskId: t.taskId,
            taskStatus: derivedTaskStatus,
            status: derivedTaskStatus,
            isPickedUp: isTaskPickedUp,
            pickedUp: isTaskPickedUp,
            isDelivered: isTaskDelivered,
            isDelevered: isTaskDelivered,
            itemPhotoBefore: beforeUrl,
            itemPhotoAfter: afterUrl,
            pickupPhoto: beforeUrl,
            deliveryPhoto: afterUrl,
            pickupPhotoUrl: beforeUrl,
            deliveryPhotoUrl: afterUrl,
            arrivedAt: t.arrivedAt ? (t.arrivedAt instanceof Date ? t.arrivedAt.toISOString() : String(t.arrivedAt)) : (taskArrived ? (taskArrived instanceof Date ? taskArrived.toISOString() : String(taskArrived)) : null),
            pickedUpAt: t.pickedUpAt ? (t.pickedUpAt instanceof Date ? t.pickedUpAt.toISOString() : String(t.pickedUpAt)) : null,
            deliveredAt: t.deliveredAt ? (t.deliveredAt instanceof Date ? t.deliveredAt.toISOString() : String(t.deliveredAt)) : (taskDelivered ? (taskDelivered instanceof Date ? taskDelivered.toISOString() : String(taskDelivered)) : null),
            completedAt: t.completedAt ? (t.completedAt instanceof Date ? t.completedAt.toISOString() : String(t.completedAt)) : null,
            delayedAt: t.delayedAt ? (t.delayedAt instanceof Date ? t.delayedAt.toISOString() : String(t.delayedAt)) : (order.delayedAt ? (order.delayedAt instanceof Date ? order.delayedAt.toISOString() : String(order.delayedAt)) : null),
        };
    });

    // مبلغ المنتجات = مجموع المهام (طلبات الشراء المتعددة اتخزنت قبل كده بمبلغ أول مهمة بس)
    const tasksPurchaseSum = tasksWithIds.reduce((acc, t) => {
        const v = Number(t && t.representativePaymentAmount);
        return acc + (Number.isFinite(v) && v > 0 ? v : 0);
    }, 0);
    const effectivePurchaseAmount = tasksPurchaseSum > 0
        ? Math.round(tasksPurchaseSum * 100) / 100
        : (order.representativePaymentAmount || 0);
    const anyOrAllTasksPickedUp = tasksWithIds.length > 0 && tasksWithIds.every(t => t.isPickedUp);
    const orderIsPickedUp = Boolean(order.isPickedUp || anyOrAllTasksPickedUp || order.pickedUpAt || status === 'delivering' || status === 'delivered' || status === 'completed');
    const orderIsDelivered = Boolean(order.isDelivered || (tasksWithIds.length > 0 && tasksWithIds.every(t => t.isDelivered)) || order.deliveredAt || status === 'delivered' || status === 'completed');
    const orderPhase = orderIsDelivered ? 'COMPLETED' : (orderIsPickedUp ? 'DELIVERY' : (order.representativeId ? 'PICKUP' : 'WAITING'));

    const hasDiscount = order.discountAmount > 0;
    const vName = order.vehicleName || order.vehicleTypeName || null;

    const deliveryPriceKD = order.totalDeliveryPrice ? Number((order.totalDeliveryPrice / 1000).toFixed(3)) : 0;
    const isPassengerOrder = (order.orderCategory || '').toLowerCase().trim() === 'passenger';
    const deliveryPct = commissionCfg?.deliveryRepCommissionPct ?? 100;
    const passengerPct = commissionCfg?.passengerRepCommissionPct ?? 100;
    const activePct = resolveOrderRepCommissionPctSync({ order, repUser, commissionCfg });
    const repEarnings = calcRepEarnings(deliveryPriceKD, activePct);

    const rootPickupRaw = order.pickupPhoto || order.pickupPhotoUrl || order.itemPhotoBefore || (tasksWithIds[0] ? (tasksWithIds[0].itemPhotoBefore || tasksWithIds[0].pickupPhoto) : null);
    const rootDeliveryRaw = order.deliveryPhoto || order.deliveryPhotoUrl || order.itemPhotoAfter || order.podPhoto || order.proofPhoto || (tasksWithIds[0] ? (tasksWithIds[0].itemPhotoAfter || tasksWithIds[0].deliveryPhoto) : null);

    const pickupPhotoUrl = rootPickupRaw ? sanitizeImageUrl(buildUrl(req, rootPickupRaw)) : null;
    const deliveryPhotoUrl = rootDeliveryRaw ? sanitizeImageUrl(buildUrl(req, rootDeliveryRaw)) : null;

    return {
        id: order._id ? order._id.toString() : (order.orderId ? String(order.orderId) : undefined),
        _id: order._id || undefined,
        orderId: order.orderId,
        clientId: order.clientId,
        representativeId: order.representativeId || null,
        vehicleTypeId: order.vehicleTypeId || null,
        vehicleName: vName,
        vehicleTypeName: vName,
        is_ladies_only: Boolean(order.is_ladies_only),
        isLadiesOnly: Boolean(order.is_ladies_only),
        // ─── بيانات السعر والخصم ──────────────────────
        originalDeliveryPrice: hasDiscount && (order.originalDeliveryPrice ?? order.totalDeliveryPrice)
            ? Number(((order.originalDeliveryPrice ?? order.totalDeliveryPrice) / 1000).toFixed(3))
            : null,
        totalDeliveryPrice: deliveryPriceKD,
        discountAmount: order.discountAmount ? Number((order.discountAmount / 1000).toFixed(3)) : 0,
        discountPercentage: order.discountPercentage ?? null,
        discountCode: order.discountCode || null,
        discountType: order.discountType || null,
        // ─── أرباح المندوب (نسبة من سعر التوصيل) ──────
        repEarnings,
        repCommissionPct: activePct,
        deliveryRepCommissionPct: deliveryPct,
        passengerRepCommissionPct: passengerPct,
        // ──────────────────────────────────────────────────────────────────────────────────
        totalPrice: order.totalPrice != null
            ? Number((order.totalPrice >= 5000 ? order.totalPrice / 1000 : order.totalPrice).toFixed(3))
            : 0,
        totalDistanceKm: calculateOrderTripDistance(order),
        distanceKm: calculateOrderTripDistance(order),
        status,
        orderType: order.orderType || null,
        orderCategory: order.orderCategory || 'delivery',
        governorate: order.governorate || null,
        clientGovernorate: order.governorate || null,
        paymentMethod: order.paymentMethod || (tasksWithIds[0] ? tasksWithIds[0].paymentMethod : null) || 'cash',
        paymentStatus: order.paymentStatus || 'unpaid',
        representativeWillPay: Boolean(order.representativeWillPay),
        representativePaymentAmount: effectivePurchaseAmount,
        purchaseDetails: order.purchaseDetails || null,
        isBusinessOrder: false,
        isStoreOrder: false,
        cancellationReason: order.cancellationReason || null,
        reviewReason: order.reviewReason || null,
        returnReason: order.returnReason || order.returnDetails?.reason || null,
        returnDetails: order.returnDetails || null,
        isReturnOrder: Boolean(order.isReturnOrder || order.status === 'returned' || (typeof order.status === 'string' && order.status.startsWith('return_'))),
        pickupPhoto: pickupPhotoUrl,
        deliveryPhoto: deliveryPhotoUrl,
        pickupPhotoUrl,
        deliveryPhotoUrl,
        itemPhotoBefore: pickupPhotoUrl,
        itemPhotoAfter: deliveryPhotoUrl,
        phase: orderPhase,
        isPickedUp: orderIsPickedUp,
        isDelivered: orderIsDelivered,
        allPickupsDone: orderIsPickedUp,
        tasks: tasksWithIds,
        allLocationsInOrder: order.allLocationsInOrder || [],
        acceptedAt: order.acceptedAt ? (order.acceptedAt instanceof Date ? order.acceptedAt.toISOString() : String(order.acceptedAt)) : null,
        arrivalConfirmedAt: order.arrivalConfirmedAt ? (order.arrivalConfirmedAt instanceof Date ? order.arrivalConfirmedAt.toISOString() : String(order.arrivalConfirmedAt)) : null,
        arrivedAt: (order.arrivedAt || order.arrivalConfirmedAt) ? ((order.arrivedAt || order.arrivalConfirmedAt) instanceof Date ? (order.arrivedAt || order.arrivalConfirmedAt).toISOString() : String(order.arrivedAt || order.arrivalConfirmedAt)) : null,
        arrivalTimerExpiredAt: order.arrivalTimerExpiredAt ? (order.arrivalTimerExpiredAt instanceof Date ? order.arrivalTimerExpiredAt.toISOString() : String(order.arrivalTimerExpiredAt)) : null,
        isClientDelayed: order.isClientDelayed || false,
        delayedAt: order.delayedAt ? (order.delayedAt instanceof Date ? order.delayedAt.toISOString() : String(order.delayedAt)) : null,
        deliveredAt: (order.deliveredAt || order.completedAt) ? ((order.deliveredAt || order.completedAt) instanceof Date ? (order.deliveredAt || order.completedAt).toISOString() : String(order.deliveredAt || order.completedAt)) : null,
        completedAt: order.completedAt ? (order.completedAt instanceof Date ? order.completedAt.toISOString() : String(order.completedAt)) : null,
        cancellationFeeApplied: Boolean(order.cancellationFeeApplied),
        cancellationFeeFils: order.cancellationFeeFils || 0,
        cancellationRewardFils: order.cancellationRewardFils || 0,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
    };
}


/**
 * @description List orders (optional filter by status and/or clientId)
 * @route GET /api/orders?status=waiting|accepted|completed|cancelled|deleted&clientId=
 * @access Public
 */
const listOrders = asyncHandler(async (req, res) => {
    const { error, value } = joi
        .object({
            status: joi.string().trim().optional().allow(''),
            clientId: joi.string().trim().optional().allow(''),
            date: joi.string().trim().optional().allow(''),
            dateTime: joi.string().trim().optional().allow(''),
            address: joi.string().trim().optional().allow(''),
            orderStatus: joi.number().optional().allow(null), // 0=pending/waiting, 1=accepted/review, 2=cancelled, 3=completed
            orderType: joi.string().trim().optional().allow(''), // فلتر نوع الأوردر (delivery, store, etc.)
            orderCategory: joi.string().trim().optional().allow(''), // فلتر فئة الطلب (delivery | passenger | all)
            governorate: joi.string().trim().optional().allow(''), // فلتر المحافظة
            page: joi.number().integer().min(1).default(1),
            limit: joi.number().integer().min(1).max(100).default(20),
        })
        .validate(req.query, { abortEarly: false, stripUnknown: true });

    if (error) {
        return res.status(400).json({
            message: error.details.map((d) => d.message).join('; '),
        });
    }

    const filter = {};

    // ── Status filtering ──
    if (value.orderStatus !== undefined && value.orderStatus !== null) {
        const statusMap = {
            0: 'waiting',
            1: { $in: ['accepted', 'delivering', 'confirmed', 'processing'] },
            2: { $in: ['cancelled', 'return_cancelled'] },
            3: { $in: ['completed', 'delivered'] },
            4: 'review',
            5: 'delayed',
            6: { $in: ['return_pending', 'return_accepted', 'return_delivering'] },
            7: 'returned',
        };
        if (statusMap[value.orderStatus] !== undefined) {
            filter.status = statusMap[value.orderStatus];
        }
    } else if (value.status && value.status.toLowerCase() !== 'all') {
        const s = value.status.toLowerCase();
        if (s === 'pending' || s === 'waiting') {
            filter.status = 'waiting';
        } else if (s === 'review') {
            filter.status = 'review';
        } else if (s === 'delayed') {
            filter.status = 'delayed';
        } else if (s === 'accepted' || s === 'inprogress') {
            filter.status = { $in: ['accepted', 'delivering', 'confirmed', 'processing'] };
        } else if (s === 'completed' || s === 'delivered') {
            filter.status = { $in: ['completed', 'delivered'] };
        } else if (s === 'cancelled') {
            filter.status = { $in: ['cancelled', 'return_cancelled'] };
        } else if (s === 'return_pending' || s === 'returning' || s === 'returns') {
            filter.status = { $in: ['return_pending', 'return_accepted', 'return_delivering'] };
        } else if (s === 'returned') {
            filter.status = 'returned';
        } else {
            filter.status = value.status;
        }
    }

    // ── Delivery orders ONLY (exclude business/store orders) ──
    filter.isBusinessOrder = { $ne: true };

    // ── Category filtering (delivery vs passenger) ──
    if (value.orderCategory && value.orderCategory.trim() && value.orderCategory.toLowerCase() !== 'all') {
        const cat = value.orderCategory.trim().toLowerCase();
        if (cat === 'passenger') {
            filter.orderCategory = 'passenger';
        } else if (cat === 'delivery') {
            filter.orderCategory = { $ne: 'passenger' };
        }
    }

    if (value.clientId) filter.clientId = value.clientId;
    if (value.orderType) filter.orderType = value.orderType;

    // ── Date filtering ──
    const dateParam = value.dateTime || value.date;
    if (dateParam) {
        const startDate = new Date(dateParam);
        if (!isNaN(startDate.getTime())) {
            startDate.setHours(0, 0, 0, 0);
            const endDate = new Date(startDate);
            endDate.setDate(endDate.getDate() + 1);
            filter.createdAt = { $gte: startDate, $lt: endDate };
        }
    }

    if (value.address) {
        // Search in pickup or delivery location
        filter.$or = [
            { 'tasks.pickupLocation.streetName': { $regex: escapeRegex(value.address), $options: 'i' } },
            { 'tasks.deliveryLocation.streetName': { $regex: escapeRegex(value.address), $options: 'i' } }
        ];
    }

    // ── Security & Governorate isolation for Agent (الوكيل) ──
    const isAgentUser = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
    const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim();

    if (isAgentUser) {
        if (!agentGov) {
            return res.status(200).json({
                orders: [],
                total: 0,
                page: 1,
                limit: Math.min(100, Math.max(1, parseInt(value.limit || 20))),
                totalPages: 0,
            });
        }
        value.governorate = agentGov; // Strictly lock to the Agent's governorate
    }

    if (value.governorate && value.governorate.trim()) {
        const govTerm = value.governorate.trim();
        if (govTerm !== 'الكل' && govTerm !== 'كل المحافظات' && govTerm !== 'جميع المحافظات') {
            const govConditions = await buildGovernorateConditions(govTerm);
            if (filter.$or) {
                filter.$and = [
                    { $or: filter.$or },
                    { $or: govConditions }
                ];
                delete filter.$or;
            } else {
                filter.$or = govConditions;
            }
        }
    }

    const { page, limit, skip } = normalizePagination(value, { defaultLimit: 20, maxLimit: 100 });

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    const [orders, total] = await Promise.all([
        Order.find(filter).sort({ orderId: -1, _id: -1 }).skip(skip).limit(limit).lean(),
        Order.countDocuments(filter)
    ]);

    let formatted = await enrichOrdersWithRepData(req, orders.map((o) => formatOrder(req, o, commissionCfg)));
    formatted = await enrichOrdersWithClientData(req, formatted);
    formatted = await enrichOrdersWithVehicleData(req, formatted);
    formatted = await enrichOrdersWithDeliveryPhotos(req, formatted);

    return res.status(200).json(
        formatPaginatedResponse({
            res,
            data: formatted,
            total,
            page,
            limit,
            entityKey: 'orders',
        })
    );
});

/**
 * @description All orders for a user (by MongoDB user id = clientId), every status
 * @route GET /api/orders/user/:userId
 * @access Public
 */
const listOrdersByUserId = asyncHandler(async (req, res) => {
    const userId = (req.params.userId || '').trim();
    const { error } = joi
        .string()
        .trim()
        .min(1)
        .max(64)
        .required()
        .messages({ 'string.empty': 'userId is required' })
        .validate(userId);

    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    if (req.user?.id?.toString() !== userId && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 50 });

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    const mongoose = require('mongoose');
    const userObjId = mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : null;

    const deliveryFilter = {
        $or: [
            { clientId: String(userId) },
            ...(userObjId ? [{ clientId: userObjId }] : []),
            { userId: String(userId) },
            ...(userObjId ? [{ userId: userObjId }] : []),
        ],
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    };

    const [orders, total] = await Promise.all([
        Order.find(deliveryFilter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        Order.countDocuments(deliveryFilter),
    ]);

    const formattedList = orders
        .map((doc) => formatOrder(req, doc, commissionCfg))
        .filter(Boolean);

    let enriched = await enrichOrdersWithRepData(req, formattedList);
    enriched = await enrichOrdersWithClientData(req, enriched);
    enriched = await enrichOrdersWithVehicleData(req, enriched);
    enriched = await enrichOrdersWithDeliveryPhotos(req, enriched);
    enriched.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    return res.status(200).json(
        formatPaginatedResponse({
            res,
            data: enriched,
            total,
            page,
            limit,
            entityKey: 'orders',
        })
    );
});


async function enrichOrdersWithDeliveryPhotos(req, formattedOrders) {
    if (!Array.isArray(formattedOrders) || formattedOrders.length === 0) {
        return formattedOrders;
    }

    try {
        const { DeliveryAttempt } = require('../models/DeliveryAttempt');
        const { DeliverySession } = require('../models/DeliverySession');

        const rawOrderIds = formattedOrders.map((o) => o.id || o.orderId || o._id).filter(Boolean);
        if (rawOrderIds.length === 0) return formattedOrders;

        const orderIdsToQuery = [];
        rawOrderIds.forEach((id) => {
            orderIdsToQuery.push(id);
            const strId = String(id);
            if (!orderIdsToQuery.includes(strId)) orderIdsToQuery.push(strId);
            const numId = Number(id);
            if (!isNaN(numId) && !orderIdsToQuery.includes(numId)) orderIdsToQuery.push(numId);
        });

        const sessions = await DeliverySession.find({ orderId: { $in: orderIdsToQuery } }).lean();

        if (sessions.length > 0) {
            const sessionIds = sessions.map((s) => s.sessionId);
            const attempts = await DeliveryAttempt.find({ sessionId: { $in: sessionIds } })
                .sort({ attemptNumber: 1 })
                .lean();

            const sessionToPickupPhotosMap = {};
            const sessionToDeliveryPhotosMap = {};

            attempts.forEach((a) => {
                let photoUrl = null;
                if (a.photo?.cdnUrl) {
                    photoUrl = a.photo.cdnUrl;
                } else if (a.photo?.objectKey) {
                    photoUrl = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME || 'dvhjawii0'}/image/upload/${a.photo.objectKey}`;
                } else if (a.photoUrl) {
                    photoUrl = buildUrl(req, a.photoUrl);
                } else if (a.photo && typeof a.photo === 'string') {
                    photoUrl = buildUrl(req, a.photo);
                } else if (a.image && typeof a.image === 'string') {
                    photoUrl = buildUrl(req, a.image);
                }

                if (photoUrl) {
                    photoUrl = sanitizeImageUrl(photoUrl);
                    if (photoUrl) {
                        const isPickup = (a.phase === 'PICKUP');
                        if (isPickup) {
                            if (!sessionToPickupPhotosMap[a.sessionId]) {
                                sessionToPickupPhotosMap[a.sessionId] = [];
                            }
                            if (!sessionToPickupPhotosMap[a.sessionId].includes(photoUrl)) {
                                sessionToPickupPhotosMap[a.sessionId].push(photoUrl);
                            }
                        } else {
                            if (!sessionToDeliveryPhotosMap[a.sessionId]) {
                                sessionToDeliveryPhotosMap[a.sessionId] = [];
                            }
                            if (!sessionToDeliveryPhotosMap[a.sessionId].includes(photoUrl)) {
                                sessionToDeliveryPhotosMap[a.sessionId].push(photoUrl);
                            }
                        }
                    }
                }
            });

            const orderToPickupPhotosMap = {};
            const orderToDeliveryPhotosMap = {};

            sessions.forEach((s) => {
                if (s.orderId) {
                    const key = s.orderId.toString();
                    if (sessionToPickupPhotosMap[s.sessionId]) {
                        orderToPickupPhotosMap[key] = (orderToPickupPhotosMap[key] || []).concat(sessionToPickupPhotosMap[s.sessionId]);
                    }
                    if (sessionToDeliveryPhotosMap[s.sessionId]) {
                        orderToDeliveryPhotosMap[key] = (orderToDeliveryPhotosMap[key] || []).concat(sessionToDeliveryPhotosMap[s.sessionId]);
                    }
                }
            });

            return formattedOrders.map((o) => {
                const oid = (o.id || o.orderId || o._id || '').toString();
                const sessionPickupList = orderToPickupPhotosMap[oid] || [];
                const sessionDeliveryList = orderToDeliveryPhotosMap[oid] || [];

                const sessionPickupPhoto = sessionPickupList[0] || null;
                const sessionDeliveryPhoto = sessionDeliveryList[0] || null;

                const pPhoto = o.pickupPhoto || o.pickupPhotoUrl || o.itemPhotoBefore || sessionPickupPhoto || null;
                const dPhoto = o.deliveryPhoto || o.deliveryPhotoUrl || o.itemPhotoAfter || sessionDeliveryPhoto || null;

                const isSingleTask = (o.tasks || []).length <= 1;

                const tasks = (o.tasks || []).map((t, idx) => {
                    const podP = sessionPickupList[idx] || null;
                    const podD = sessionDeliveryList[idx] || null;

                    const taskPickup = t.itemPhotoBefore || t.pickupPhoto || t.pickupPhotoUrl || podP || (isSingleTask ? pPhoto : null);
                    const taskDelivery = t.itemPhotoAfter || t.deliveryPhoto || t.deliveryPhotoUrl || t.podPhoto || t.proofPhoto || podD || (isSingleTask ? dPhoto : null);

                    return {
                        ...t,
                        itemPhotoBefore: taskPickup,
                        itemPhotoAfter: taskDelivery,
                        pickupPhoto: taskPickup,
                        deliveryPhoto: taskDelivery,
                        pickupPhotoUrl: taskPickup,
                        deliveryPhotoUrl: taskDelivery,
                    };
                });

                const isSingleItem = (o.items || []).length <= 1;

                const items = (o.items || []).map((item, idx) => {
                    const podP = sessionPickupList[idx] || null;
                    const podD = sessionDeliveryList[idx] || null;

                    const itemPickup = item.pickupPhoto || item.pickupPhotoUrl || item.itemPhotoBefore || podP || (isSingleItem ? pPhoto : null);
                    const itemDelivery = item.deliveryPhoto || item.deliveryPhotoUrl || item.itemPhotoAfter || podD || (isSingleItem ? dPhoto : null);

                    return {
                        ...item,
                        itemPhotoBefore: itemPickup,
                        itemPhotoAfter: itemDelivery,
                        pickupPhoto: itemPickup,
                        deliveryPhoto: itemDelivery,
                        pickupPhotoUrl: itemPickup,
                        deliveryPhotoUrl: itemDelivery,
                    };
                });

                const pickupPhotos = Array.from(new Set([
                    ...(o.pickupPhotos || []),
                    ...sessionPickupList,
                    pPhoto,
                    ...tasks.map(t => t.pickupPhoto),
                    ...items.map(i => i.pickupPhoto),
                ].filter(Boolean)));

                const deliveryPhotos = Array.from(new Set([
                    ...(o.deliveryPhotos || []),
                    ...sessionDeliveryList,
                    dPhoto,
                    ...tasks.map(t => t.deliveryPhoto),
                    ...items.map(i => i.deliveryPhoto),
                ].filter(Boolean)));

                return {
                    ...o,
                    pickupPhoto: pPhoto,
                    deliveryPhoto: dPhoto,
                    pickupPhotoUrl: pPhoto,
                    deliveryPhotoUrl: dPhoto,
                    itemPhotoBefore: pPhoto,
                    itemPhotoAfter: dPhoto,
                    pickupPhotos,
                    deliveryPhotos,
                    tasks,
                    items,
                };
            });
        }
    } catch (err) {
        console.error('[enrichOrdersWithDeliveryPhotos] Failed:', err.message);
    }
    return formattedOrders;
}

/**
 * @description All orders handled by a representative (by MongoDB user id = representativeId), every status
 * @route GET /api/orders/representative/:repId
 * @access Public (representative)
 */
/**
 * GET /api/orders/rep/active — the rep's CURRENT active order (or null).
 *
 * Used on every app open for direct restoration to the order map. Replaces
 * fetching a whole page of the rep's history (+ countDocuments + profile join)
 * just to find one active order: here it is a single indexed findOne
 * ({ representativeId, status }) and the rep id comes from the token only.
 */
const getRepActiveOrder = asyncHandler(async (req, res) => {
    const repId = req.user?.id?.toString();
    if (!repId) return res.status(401).json({ message: 'Unauthorized' });

    const { REP_ACTIVE_ORDER_STATUSES } = require('../constants/orderTypes');
    const order = await Order.findOne({
        representativeId: repId,
        status: { $in: REP_ACTIVE_ORDER_STATUSES },
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    })
        .sort({ acceptedAt: -1, _id: -1 })
        .lean();

    res.set('Cache-Control', 'no-store');
    if (!order) return res.status(200).json({ success: true, order: null });

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    let [formatted] = await enrichOrdersWithClientData(req, [formatOrder(req, order, commissionCfg)]);
    [formatted] = await enrichOrdersWithVehicleData(req, [formatted]);
    return res.status(200).json({ success: true, order: formatted });
});

const listOrdersByRepresentativeId = asyncHandler(async (req, res) => {
    const repId = (req.params.repId || '').trim();
    const { error } = joi
        .string()
        .trim()
        .min(1)
        .max(64)
        .required()
        .messages({ 'string.empty': 'repId is required' })
        .validate(repId);

    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    if (req.user?.id?.toString() !== repId && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 50 });

    const repFilter = {
        representativeId: repId,
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    };

    const [orders, total] = await Promise.all([
        Order.find(repFilter)
            .sort({ orderId: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        Order.countDocuments(repFilter),
    ]);

    // ─── جلب بيانات المندوب مرة واحدة وإدراجها في كل الأوردرات ──────────────
    let repData = null;
    try {
        const mongoose = require('mongoose');
        const objectId = new mongoose.Types.ObjectId(repId);
        const rep = await User.findOne({ _id: objectId })
            .select('firstName lastName phone profileImage vehicleNumber vehicleColor vehicleModel vehicleImage email userType isAvailable createdAt')
            .lean();

        if (rep) {
            repData = {
                representativeName: `${rep.firstName || ''} ${rep.lastName || ''}`.trim() || null,
                representativePhone: rep.phone || null,
                representativeEmail: rep.email || null,
                representativeProfileImage: sanitizeImageUrl(buildUrl(req, rep.profileImage)),
                representativeUserType: rep.userType || null,
                representativeIsAvailable: rep.isAvailable ?? null,
                representativeJoinedAt: rep.createdAt || null,
                vehicleNumber: rep.vehicleNumber || null,
                vehicleColor: rep.vehicleColor || null,
                vehicleModel: rep.vehicleModel || null,
                vehicleImage: sanitizeImageUrl(buildUrl(req, rep.vehicleImage)),
            };
        } else {
            console.warn(`[listOrdersByRepresentativeId] No user found for repId=${repId}`);
        }
    } catch (lookupErr) {
        console.error(`[listOrdersByRepresentativeId] Failed to fetch rep profile for ${repId}:`, lookupErr.message);
    }

    const commissionCfg = await getCachedRepCommission().catch(() => null);

    const formattedOrders = orders.map((o) => ({
        ...formatOrder(req, o, commissionCfg),
        ...(repData || {}),
    }));

    formattedOrders.sort((a, b) => {
        const dateA = new Date(a.createdAt || 0);
        const dateB = new Date(b.createdAt || 0);
        return dateB - dateA;
    });

    let finalFormatted = await enrichOrdersWithClientData(req, formattedOrders);
    finalFormatted = await enrichOrdersWithVehicleData(req, finalFormatted);
    finalFormatted = await enrichOrdersWithDeliveryPhotos(req, finalFormatted);

    return res.status(200).json(
        formatPaginatedResponse({
            res,
            data: finalFormatted,
            total,
            page,
            limit,
            entityKey: 'orders',
        })
    );
});






/**
 * @description Create a new order
 * @route POST /api/orders
 * @access Public
 */
const createOrder = asyncHandler(async (req, res) => {
    // ─── 1. Idempotency Pre-Check (Redis Cache & MongoDB Ground Truth) ───────
    const rawIdempotencyKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
    const authUserId = req.user?.id?.toString() || req.user?._id?.toString() || req.body?.clientId?.toString() || 'anonymous';

    if (rawIdempotencyKey) {
        const completedCheck = await getCompletedIdempotency({
            req,
            userId: authUserId,
            idempotencyKey: rawIdempotencyKey,
            payload: req.body,
        });

        if (completedCheck) {
            if (completedCheck.state === 'COMPLETED') {
                return res.status(201).json(completedCheck.response);
            }
            if (completedCheck.state === 'MISMATCH') {
                return res.status(completedCheck.error.status).json(completedCheck.error);
            }
        }
    }

    // Automatically assign clientId from authenticated user if not provided in request body
    if (!req.body.clientId && req.user?.id) {
        req.body.clientId = req.user.id.toString();
    }

    const { error, value } = validateCreateOrder(req.body);
    if (error) {
        return res.status(400).json({
            message: error.details.map((d) => d.message).join('; '),
        });
    }

    // Force identity to req.user.id to prevent IDOR / spoofed client creation
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    if (!isAdmin || !value.clientId) {
        value.clientId = req.user?.id?.toString() || value.clientId;
    }

    if (!value.clientId) {
        return res.status(400).json({ message: 'clientId is required' });
    }

    const effectiveUserId = value.clientId;

    // ─── 2. Atomic In-Flight Lock Claim (SET NX + Poll Contention) ───────────
    let idempotencyContext = null;
    if (rawIdempotencyKey) {
        idempotencyContext = await acquireInFlightLock({
            req,
            userId: effectiveUserId,
            idempotencyKey: rawIdempotencyKey,
            payload: req.body,
        });

        if (idempotencyContext.state === 'COMPLETED') {
            return res.status(201).json(idempotencyContext.response);
        }
        if (idempotencyContext.state === 'MISMATCH' || idempotencyContext.state === 'INVALID_KEY') {
            return res.status(idempotencyContext.error.status).json(idempotencyContext.error);
        }
        if (idempotencyContext.state === 'IN_PROGRESS') {
            res.setHeader('Retry-After', '2');
            return res.status(idempotencyContext.error.status).json(idempotencyContext.error);
        }
    }

    // Helper to release in-flight lock on failure before order is saved
    const releaseLockOnFailure = async () => {
        if (idempotencyContext?.idempotencyKey) {
            await releaseIdempotencyLock({
                userId: effectiveUserId,
                idempotencyKey: idempotencyContext.idempotencyKey,
            });
        }
    };

    // ─── منع إنشاء طلبات إلكترونية غير مدفوعة عبر POST /api/orders ──────────
    // الدفع الإلكتروني أو عبر المحفظة يجب أن يمر عبر جلسة الدفع /api/checkout/session لضمان الدفع المسبق
    const ONLINE_PAYMENT_METHODS = ['online', 'card', 'wallet', 'app_wallet', 'paymob', 'mobile_wallet'];
    if (!isAdmin && value.paymentMethod && ONLINE_PAYMENT_METHODS.includes(value.paymentMethod.toLowerCase())) {
        await releaseLockOnFailure();
        return res.status(400).json({
            code: 'CHECKOUT_SESSION_REQUIRED',
            message: 'يتطلب الدفع الإلكتروني أو عبر المحفظة إنشاء جلسة دفع أولاً عبر /api/checkout/session',
            hint: 'Online and wallet payments must be initiated via POST /api/checkout/session before order creation.',
        });
    }

    // ─── التحقق من صحة مبلغ الشراء لطلبات الشراء النقدية ───────────────────
    const isPurchaseOrder = value.orderCategory === 'purchase' || value.orderType === 'purchase';
    if (isPurchaseOrder) {
        const repAmountVal = Number(value.representativePaymentAmount) || 0;
        if (repAmountVal <= 0 || repAmountVal > 50000) {
            await releaseLockOnFailure();
            return res.status(400).json({
                code: 'INVALID_PURCHASE_AMOUNT',
                message: 'مبلغ الشراء يجب أن يكون أكبر من 0 وأقل من 50,000 ج.م'
            });
        }
    }

    // ─── فحص محفظة العميل: يمنع الإنشاء إذا كان الرصيد أقل من الحد الأدنى المسموح به ───────────
    try {
        const { checkWalletCanOrder } = require('../middlewares/Wallet');
        const checkUserId = value.clientId || req.user?.id || req.user?._id;
        const walletCheck = await checkWalletCanOrder(checkUserId);
        if (!walletCheck.canOrder) {
            await releaseLockOnFailure();
            return res.status(402).json({
                code: 'WALLET_NEGATIVE_BALANCE',
                message: walletCheck.message,
                balanceFils: walletCheck.balanceFils,
                balanceKWD: walletCheck.balanceKWD,
                minBalanceFils: walletCheck.minBalanceFils,
                minBalanceKWD: walletCheck.minBalanceKWD,
            });
        }
    } catch (walletCheckErr) {
        logger.error(`[createOrder] Wallet check error: ${walletCheckErr.message}`);
    }

    // ─── فحص الحد الأقصى للطلبات النشطة (طلبين كحد أقصى للعميل) ───────────
    if (!isAdmin) {
        const activeStatuses = [
            'waiting',
            'accepted',
            'delivering',
            'confirmed',
            'processing',
            'shipped',
            'pending',
        ];
        const activeCount = await Order.countDocuments({
            $or: [{ clientId: value.clientId }, { userId: value.clientId }],
            status: { $in: activeStatuses },
        });

        if (activeCount >= 2) {
            await releaseLockOnFailure();
            return res.status(400).json({
                code: 'MAX_ACTIVE_ORDERS_REACHED',
                message: 'لقد وصلت إلى الحد الأقصى للطلبات النشطة (طلبين كحد أقصى)',
                activeCount,
                maxAllowed: 2,
            });
        }
    }

    // ─── فحص مركبة السيدات فقط (Ladies Only Vehicle Guard) ───────────
    let targetVehicleTypeDoc = null;
    const { VehicleType } = require('../middlewares/VehicleType');
    const mongoose = require('mongoose');

    if (value.vehicleTypeId && mongoose.Types.ObjectId.isValid(value.vehicleTypeId)) {
        targetVehicleTypeDoc = await VehicleType.findById(value.vehicleTypeId);
    } else if (value.vehicleName || value.vehicleTypeName) {
        const vName = (value.vehicleName || value.vehicleTypeName).trim();
        targetVehicleTypeDoc = await VehicleType.findOne({
            $or: [{ name_ar: vName }, { name_en: vName }],
        });
    }

    if (targetVehicleTypeDoc && targetVehicleTypeDoc.is_ladies_only) {
        let clientGender = req.fullUser?.gender;
        if (!clientGender && value.clientId) {
            const clientDoc = await User.findById(value.clientId).select('gender').lean();
            clientGender = clientDoc?.gender;
        }
        const normalizedGender = String(clientGender || '').trim().toLowerCase();
        const isFemale = ['female', 'أنثى', 'انثى'].includes(normalizedGender);

        if (!isFemale) {
            await releaseLockOnFailure();
            return res.status(403).json({
                code: 'LADIES_ONLY_VEHICLE',
                message: 'عذراً، هذه المركبة مخصصة حصرياً لرحلات السيدات لتوفير أقصى درجات الخصوصية والأمان. حسابك مسجل كـ (ذكر)، يرجى اختيار إحدى المركبات الأخرى المتاحة لخدمتكم بكل سرور.',
                selectedVehicle: targetVehicleTypeDoc.name_ar,
            });
        }
    }

    if (value.discountCode) {
        const check = await assertUserCanUseDiscountCode(value.clientId, value.discountCode);
        if (!check.ok) {
            await releaseLockOnFailure();
            return res.status(check.status).json({ message: check.message });
        }
    }

    const tasks = [];
    for (const task of value.tasks) {
        tasks.push({
            ...task,
            taskId: await getNextTaskId(),
        });
    }

    // â”€â”€â”€ Single Source of Truth: Google Routes â”€â”€â”€
    let routeStatus = 'FAILED';
    let routeSnapshot = {
        schemaVersion: 1,
        encodedPolyline: null,
        compression: 'none',
        routeChecksum: null,
        distanceMeters: 0,
        durationSeconds: 0,
        routeCreatedAt: new Date(),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        polylineQuality: 'HIGH_QUALITY',
        polylineEncoding: 'ENCODED_POLYLINE',
        provider: 'google',
        providerVersion: 'v2'
    };

    let backendDeliveryPriceFils = 0;
    let originalFils = 0;
    let discountRes = {
        applied: false,
        discountType: null,
        discountCode: null,
        discountPercentage: null,
        discountAmountFils: 0,
        finalDeliveryPriceFils: 0,
    };
    let pricingVersion = 1;
    let distanceMeters = 0; // Total distance for pricing (sum of individual tasks)
    let fullRouteDistanceMeters = 0; // Distance of the continuous route for the driver

    // 1. Generate full continuous route for the driver's map
    const waypoints = [];
    const rawAllLocs = req.body.allLocationsInOrder || value.allLocationsInOrder;
    if (Array.isArray(rawAllLocs) && rawAllLocs.length >= 2) {
        rawAllLocs.forEach((loc) => {
            const lat = Number(loc.lat ?? loc.latitude ?? (loc.latLng && (loc.latLng.lat ?? loc.latLng.latitude)));
            const lng = Number(loc.lng ?? loc.longitude ?? (loc.latLng && (loc.latLng.lng ?? loc.latLng.longitude)));
            if (lat && lng && !(lat === 0 && lng === 0)) {
                const lastWp = waypoints[waypoints.length - 1];
                if (!lastWp || lastWp.lat !== lat || lastWp.lng !== lng) {
                    waypoints.push({ lat, lng });
                }
            }
        });
    }

    if (waypoints.length < 2) {
        const pickupWps = [];
        const dropoffWps = [];
        tasks.forEach((task) => {
            if (task.fromLatitude && task.fromLongitude) {
                const lastWp = pickupWps[pickupWps.length - 1];
                if (!lastWp || lastWp.lat !== task.fromLatitude || lastWp.lng !== task.fromLongitude) {
                    pickupWps.push({ lat: task.fromLatitude, lng: task.fromLongitude });
                }
            }
            if (task.toLatitude && task.toLongitude) {
                const lastWp = dropoffWps[dropoffWps.length - 1];
                if (!lastWp || lastWp.lat !== task.toLatitude || lastWp.lng !== task.toLongitude) {
                    dropoffWps.push({ lat: task.toLatitude, lng: task.toLongitude });
                }
            }
        });
        waypoints.push(...pickupWps, ...dropoffWps);
    }

    if (waypoints.length >= 2) {
        const origin = waypoints[0];
        const destination = waypoints[waypoints.length - 1];
        const intermediates = waypoints.slice(1, -1);
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), 8000); // 8s timeout

        const startTime = Date.now();
        try {
            // Pricing distances use the SAME cached per-task routes as the price card
            // (/vehicle-types/calculate-price), so the charged price matches what the
            // customer just saw; the map route and the task legs run in parallel.
            const taskPromises = tasks.map(async (task) => {
                if (task.fromLatitude && task.fromLongitude && task.toLatitude && task.toLongitude) {
                    const tOrigin = { lat: task.fromLatitude, lng: task.fromLongitude };
                    const tDest = { lat: task.toLatitude, lng: task.toLongitude };
                    try {
                        const tRoute = await calculateRouteCached(tOrigin, tDest, {});
                        if (tRoute && tRoute.distanceMeters) {
                            return tRoute.distanceMeters;
                        }
                    } catch (e) {
                        logger.error(`[OrderController] Individual task route failed: ${e.message}`);
                    }
                    return null; // failed leg — never priced as 0
                }
                return 0;
            });

            const [routeData, taskDistances] = await Promise.all([
                calculateRoute(origin, destination, {
                    forceRefresh: true,
                    signal: abortController.signal,
                    intermediates
                }).catch((e) => {
                    logger.error(`[OrderController] Full route failed: ${e.message}`);
                    return null;
                }),
                Promise.all(taskPromises),
            ]);
            const anyTaskLegFailed = taskDistances.some((d) => d === null);
            const totalTasksDistance = anyTaskLegFailed
                ? 0
                : taskDistances.reduce((a, b) => a + (b || 0), 0);
            // Authoritative server distance even if the display route failed —
            // previously that case fell back to the CLIENT-supplied distance.
            if (totalTasksDistance > 0) distanceMeters = totalTasksDistance;

            clearTimeout(timeoutId);
            const googleTime = Date.now() - startTime;
            metrics.timing('routeProviderResponseTime', googleTime);

            if (routeData && routeData.encodedPolyline) {
                fullRouteDistanceMeters = routeData.distanceMeters || 0;
                // Use the sum of individual task distances for pricing if available
                distanceMeters = totalTasksDistance > 0 ? totalTasksDistance : fullRouteDistanceMeters;

                routeSnapshot.distanceMeters = fullRouteDistanceMeters; // Driver sees full distance
                routeSnapshot.durationSeconds = routeData.durationSeconds || 0;

                if (routeData.legPolylines && routeData.legPolylines.length > 0) {
                    routeSnapshot.legPolylines = routeData.legPolylines;
                }

                // MD5 Checksum
                routeSnapshot.routeChecksum = crypto.createHash('md5').update(routeData.encodedPolyline).digest('hex');

                // Async Gzip Compression if > 8KB
                const polySize = Buffer.byteLength(routeData.encodedPolyline, 'utf8');
                if (polySize > 8192) {
                    const zipped = await gzipAsync(routeData.encodedPolyline);
                    routeSnapshot.encodedPolyline = zipped.toString('base64');
                    routeSnapshot.compression = 'gzip';
                } else {
                    routeSnapshot.encodedPolyline = routeData.encodedPolyline;
                    routeSnapshot.compression = 'none';
                }

                routeStatus = 'READY';
                logger.info('ORDER_ROUTE_CREATED', { orderClientId: value.clientId, distanceMeters, fullRouteDistanceMeters, googleTime });
            }
        } catch (err) {
            clearTimeout(timeoutId);
            logger.error(`[OrderController] Route generation failed for client ${value.clientId}: ${err.message}`);
        }
    }

    // ─── Secure Pricing Calculation ───
    let pricing = null;
    try {
        if (value.vehicleTypeId) {
            const { VehicleType } = require('../middlewares/VehicleType');
            const mongoose = require('mongoose');
            if (mongoose.Types.ObjectId.isValid(value.vehicleTypeId)) {
                pricing = await VehicleType.findById(value.vehicleTypeId);
            }
        }

        if (!pricing) {
            const { getOrCreatePricing } = require('../middlewares/Pricing');
            pricing = await getOrCreatePricing();
        }

        pricingVersion = (pricing.$__ && pricing.$__.version) !== undefined ? pricing.$__.version : 1;

        // Security: Authoritative distance from server route calculation takes precedence over client input
        const pricingDistanceMeters = distanceMeters > 0
            ? distanceMeters
            : (value.totalDistanceKm ? Math.round(Number(value.totalDistanceKm) * 1000) : 0);

        const numTasks = Math.max(1, tasks.length);
        let calculatedKd = (pricing.baseFare * numTasks) + (pricingDistanceMeters * pricing.pricePerMeter);
        calculatedKd = calculatedKd * pricing.surgeMultiplier;

        const effectiveMinFare = Math.max(5, pricing.minFare || 0);
        if (calculatedKd < effectiveMinFare) {
            calculatedKd = effectiveMinFare;
        }

        originalFils = kdToFils(calculatedKd);
        discountRes = await resolveAuthoritativeDiscount({
            userId: value.clientId,
            discountCode: value.discountCode,
            discountType: value.discountType,
            originalPriceFils: originalFils,
        });

        if (value.discountCode && !discountRes.applied && discountRes.error) {
            await releaseLockOnFailure();
            return res.status(discountRes.status || 400).json({ message: discountRes.error });
        }

        backendDeliveryPriceFils = discountRes.finalDeliveryPriceFils;
        if (backendDeliveryPriceFils < 1000) {
            backendDeliveryPriceFils = 1000;
        }

    } catch (pricingErr) {
        logger.error(`[OrderController] Pricing calculation failed: ${pricingErr.message}`);
        return res.status(422).json({
            message: 'تعذر احتساب سعر التوصيل بشكل صحيح، يرجى المحاولة مرة أخرى لاحقاً',
            code: 'PRICING_CALCULATION_FAILED'
        });
    }

    if (!backendDeliveryPriceFils || backendDeliveryPriceFils <= 0) {
        await releaseLockOnFailure();
        return res.status(422).json({
            message: 'سعر التوصيل غير صالح',
            code: 'INVALID_DELIVERY_PRICE'
        });
    }

    const clientDeliveryPriceFils = (value.totalDeliveryPrice || 0) >= 5000
        ? Math.round(value.totalDeliveryPrice)
        : Math.round((value.totalDeliveryPrice || 0) * 1000);
    const deliveryDiffFils = backendDeliveryPriceFils - clientDeliveryPriceFils;
    const repAmount = Number(value.representativePaymentAmount) || 0;
    const clientTotalPriceKd = (value.totalPrice || 0) >= 5000
        ? (value.totalPrice || 0) / 1000
        : (value.totalPrice || 0);
    const adjustedTotalPriceKd = repAmount > 0
        ? Number(((backendDeliveryPriceFils / 1000) + repAmount).toFixed(3))
        : Math.max(0, clientTotalPriceKd + (deliveryDiffFils / 1000));
    const finalTotalPriceKd = Number(adjustedTotalPriceKd.toFixed(3));

    let resolvedVehicleName = value.vehicleName || value.vehicleTypeName || null;
    if (!resolvedVehicleName && pricing && pricing.name_ar) {
        resolvedVehicleName = pricing.name_ar || pricing.name_en || null;
    }

    let orderGov = value.governorate || req.body.governorate || null;
    if (!orderGov && value.clientId && mongoose.isValidObjectId(value.clientId)) {
        try {
            const cDoc = await User.findById(value.clientId).select('governorate').lean();
            orderGov = cDoc?.governorate || null;
        } catch (_) {}
    }
    if (!orderGov && tasks[0]?.googleMapAddressFrom) {
        orderGov = detectGovernorateFromText(tasks[0].googleMapAddressFrom) || null;
    }

    const order = new Order({
        clientId: value.clientId,
        originalDeliveryPrice: discountRes.applied ? originalFils : (value.originalDeliveryPrice || null),
        totalDeliveryPrice: backendDeliveryPriceFils,
        discountAmount: discountRes.discountAmountFils || 0,
        discountPercentage: discountRes.discountPercentage ?? null,
        discountCode: discountRes.discountCode || null,
        discountType: discountRes.discountType || null,
        totalPrice: finalTotalPriceKd,
        totalDistanceKm: distanceMeters / 1000,
        vehicleTypeId: value.vehicleTypeId,
        vehicleName: resolvedVehicleName,
        vehicleTypeName: resolvedVehicleName,
        is_ladies_only: Boolean(targetVehicleTypeDoc?.is_ladies_only),
        orderType: value.orderType || value.orderCategory || null,
        orderCategory: value.orderCategory || (value.orderType === 'passenger' ? 'passenger' : (value.orderType === 'purchase' ? 'purchase' : 'delivery')),
        governorate: orderGov,
        paymentMethod: value.paymentMethod || 'cash',
        representativeWillPay: Boolean(value.representativeWillPay),
        representativePaymentAmount: Number(value.representativePaymentAmount) || 0,
        purchaseDetails: value.purchaseDetails || '',
        tasks,
        allLocationsInOrder: req.body.allLocationsInOrder || value.allLocationsInOrder || [],

        pricingVersion,
        routeStatus,
        routeSource: 'GOOGLE',
        routeSnapshot,

        // ─── Durable Idempotency Fields ───────────────────────────────────────
        idempotencyKey: idempotencyContext?.idempotencyKey || null,
        idempotencyPayloadHash: idempotencyContext?.payloadHash || null,
    });

    if (routeStatus === 'READY' && !routeSnapshot.encodedPolyline) {
        order.routeStatus = 'FAILED';
    }

    try {
        await order.save();
    } catch (saveErr) {
        // Detect MongoDB E11000 duplicate key error on (clientId, idempotencyKey)
        const isIdempotencyDup = saveErr.code === 11000 && (
            saveErr.keyPattern?.idempotencyKey ||
            String(saveErr.message).includes('idempotencyKey') ||
            String(saveErr.message).includes('uniq_order_client_idempotency')
        );

        if (isIdempotencyDup && idempotencyContext?.idempotencyKey) {
            logger.warn('[createOrder] Concurrent save race caught by MongoDB unique index constraint', {
                clientId: effectiveUserId,
                idempotencyKey: idempotencyContext.idempotencyKey,
            });

            // Concurrently saved by another request! Load the saved order and return it
            const existingOrder = await Order.findOne({
                clientId: effectiveUserId,
                idempotencyKey: idempotencyContext.idempotencyKey,
            });

            if (existingOrder) {
                const commissionCfg = await getCachedRepCommission().catch(() => null);
                let [formatted] = await enrichOrdersWithVehicleData(req, [formatOrder(req, existingOrder, commissionCfg)]);

                await recordIdempotencySuccess({
                    userId: effectiveUserId,
                    idempotencyKey: idempotencyContext.idempotencyKey,
                    payloadHash: idempotencyContext.payloadHash,
                    response: formatted,
                    orderId: existingOrder.orderId,
                    orderMongoId: String(existingOrder._id),
                });

                return res.status(201).json(formatted);
            }
        }

        await releaseLockOnFailure();
        throw saveErr;
    }

    await consumeDiscountAfterSuccessfulOrder({
        clientId: order.clientId,
        discountCode: order.discountCode,
        discountType: order.discountType,
        discountAmount: order.discountAmount,
    });

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    let [formatted] = await enrichOrdersWithVehicleData(req, [formatOrder(req, order, commissionCfg)]);

    if (idempotencyContext?.idempotencyKey) {
        await recordIdempotencySuccess({
            userId: effectiveUserId,
            idempotencyKey: idempotencyContext.idempotencyKey,
            payloadHash: idempotencyContext.payloadHash,
            response: formatted,
            orderId: order.orderId,
            orderMongoId: String(order._id),
            ttlSeconds: 86400,
        });
    }

    // ── Broadcast new waiting order to active representatives ──
    try {
        const io = req.app?.get('io') || global.__io;
        if (io && order.status === 'waiting') {
            broadcastWaitingOrder(io, order);
            logger.info(`[createOrder] Broadcasted new_waiting_order for #${order.orderId}`);
        }
    } catch (broadcastErr) {
        logger.error(`[createOrder] Broadcast error: ${broadcastErr.message}`);
    }

    return res.status(201).json(formatted);
});

/**
 * @description Get order route geometry
 * @route GET /api/orders/:id/route
 * @access Private (Client, Representative, or Admin)
 */
// ── Route-to-completed-stop guard ───────────────────────────────────────────
// A live route is only valid while its destination is a stop that is still
// ahead. After pickup the old "to pickup" leg can survive in some cache layer
// for a moment (or be re-broadcast) — serving it makes the customer's map stick
// on the pickup route. Pure CPU on already-loaded fields: no extra DB/Google call.
const _STOP_MATCH_M = 60;
function _stopCoords(o, prefix) {
    if (!o) return null;
    const arr = Array.isArray(o.latLng) ? o.latLng : null; // Flutter LatLng.toJson() → [lat, lng]
    const lat = o[`${prefix}Latitude`] ?? o.lat ?? o.latitude ?? (arr ? arr[0] : (o.latLng?.lat ?? o.latLng?.latitude));
    const lng = o[`${prefix}Longitude`] ?? o.lng ?? o.longitude ?? (arr ? arr[1] : (o.latLng?.lng ?? o.latLng?.longitude));
    const pLat = parseFloat(lat);
    const pLng = parseFloat(lng);
    if (isNaN(pLat) || isNaN(pLng) || Math.abs(pLat) < 1 || Math.abs(pLng) < 1) return null;
    return { lat: pLat, lng: pLng };
}
function _distM(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}
function isRouteToCompletedStop(order, destination) {
    const dest = destination && _stopCoords(destination, 'x');
    if (!order || !dest) return false;
    const done = [];
    const ahead = [];
    for (const t of (Array.isArray(order.tasks) ? order.tasks : [])) {
        const pickedUp = t.isPickedUp === true || ['picked_up', 'completed', 'delivered'].includes(String(t.taskStatus || t.status || ''));
        const delivered = ['completed', 'delivered'].includes(String(t.taskStatus || t.status || '')) || t.isDelivered === true;
        const from = _stopCoords(t, 'from') || _stopCoords(t.pickupLocation, 'x');
        const to = _stopCoords(t, 'to') || _stopCoords(t.deliveryLocation, 'x');
        if (from) (pickedUp ? done : ahead).push(from);
        if (to) (delivered ? done : ahead).push(to);
    }
    for (const l of (Array.isArray(order.allLocationsInOrder) ? order.allLocationsInOrder : [])) {
        const c = _stopCoords(l, 'x');
        if (c) ((l.isCompleted === true || l.completed === true) ? done : ahead).push(c);
    }
    if (done.length === 0) return false;
    const near = (pts) => pts.some((p) => _distM(p, dest) <= _STOP_MATCH_M);
    return near(done) && !near(ahead);
}

const getOrderRoute = asyncHandler(async (req, res) => {
    const rawInput = req.params.id;
    const idInfo = await resolveOrderIds(rawInput);
    const allIds = idInfo.allIds;

    if (!allIds || allIds.length === 0) {
        return res.status(400).json({ message: 'orderId must be a positive integer or valid ObjectId' });
    }

    // 1. Fetch Order document first for status, ownership, and clean route determination
    let order = null;
    if (idInfo.numericId) {
        order = await Order.findOne({ orderId: Number(idInfo.numericId) })
            .select('clientId representativeId routeSnapshot routeStatus status tasks allLocationsInOrder')
            .lean();
    }
    if (!order && idInfo.mongoId) {
        order = await Order.findById(idInfo.mongoId)
            .select('clientId representativeId routeSnapshot routeStatus status tasks allLocationsInOrder')
            .lean();
    }
    if (!order) {
        return res.status(404).json({ message: 'Order not found' });
    }

    // Security Check
    const userId = req.user.id;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const isClient = order.clientId && order.clientId.toString() === userId;
    const isRep = order.representativeId && order.representativeId.toString() === userId;

    if (!isAdmin && !isClient && !isRep) {
        return res.status(403).json({ message: 'Forbidden: You do not have access to this route' });
    }

    const isWaitingOrUnassigned = !order.representativeId ||
        ['waiting', 'pending', 'return_pending', 'cancelled', 'deleted'].includes(order.status);

    // 🛑 If order is in waiting/pending state (no representative assigned), purge any stale driver trip keys and return static order route!
    if (isWaitingOrUnassigned) {
        for (const tid of allIds) {
            // NOTE: do NOT delete `order_route:*` here — it is the static-route cache read just below.
            redisDel(`active_route:${tid}`, `trip:${tid}:snapshot`, `trip:${tid}:pose`).catch(() => {});
        }

        const effectiveOrderId = idInfo.numericId || idInfo.mongoId || idInfo.rawId;
        const cacheKey = `order_route:${effectiveOrderId}`;
        let cachedRoute = null;
        try {
            cachedRoute = await redisGet(cacheKey);
        } catch (_) { }

        if (cachedRoute) {
            return res.status(200).json(cachedRoute);
        }

        if (order.routeSnapshot && order.routeSnapshot.encodedPolyline && order.routeStatus !== 'FAILED') {
            let snap = order.routeSnapshot;
            if (snap.compression === 'gzip' && snap.encodedPolyline) {
                const buffer = Buffer.from(snap.encodedPolyline, 'base64');
                const unzipped = await gunzipAsync(buffer);
                snap.encodedPolyline = unzipped.toString('utf8');
                snap.compression = 'none';
            }
            await redisSet(cacheKey, snap, 300).catch(() => {});
            return res.status(200).json(snap);
        }

        return res.status(404).json({ message: 'No route available for this order' });
    }

    // 🚀 2. Active accepted order: check live driver route from Redis or active Mongo Trip
    try {
        for (const tid of allIds) {
            let activeRouteRaw = await redisGet(`active_route:${tid}`);
            if (!activeRouteRaw) {
                activeRouteRaw = await redisGet(`trip:${tid}:snapshot`);
            }
            if (activeRouteRaw) {
                const active = typeof activeRouteRaw === 'string' ? JSON.parse(activeRouteRaw) : activeRouteRaw;
                const poly = active?.encodedPolyline || active?.polyline;
                if (active && poly && isRouteToCompletedStop(order, active.destination)) {
                    // Stale leg to a stop that is already done — drop it so nobody gets it again.
                    redisDel(`active_route:${tid}`, `trip:${tid}:snapshot`).catch(() => {});
                    continue;
                }
                if (active && poly) {
                    return res.status(200).json({
                        schemaVersion: 1,
                        encodedPolyline: poly,
                        distanceMeters: active.distanceMeters || 0,
                        durationSeconds: active.durationSeconds || active.etaSeconds || 0,
                        routeVersion: active.routeVersion || active.version || 1,
                        compression: 'none',
                        isLiveDriverRoute: true,
                        destination: active.destination || null,
                    });
                }
            }
        }

        const { Trip } = require('../models/Trip');
        for (const tid of allIds) {
            const activeTrip = await Trip.findOne({
                $or: [{ _id: tid }, { orderId: tid }],
                status: { $nin: ['released', 'cancelled', 'ended', 'completed'] }
            }).lean();
            if (activeTrip && activeTrip.encodedPolyline &&
                !isRouteToCompletedStop(order, activeTrip.destination)) {
                return res.status(200).json({
                    schemaVersion: 1,
                    encodedPolyline: activeTrip.encodedPolyline,
                    distanceMeters: activeTrip.distanceMeters || 0,
                    durationSeconds: activeTrip.durationSeconds || 0,
                    routeVersion: activeTrip.routeVersion || 1,
                    compression: 'none',
                    isLiveDriverRoute: true,
                    destination: activeTrip.destination || null,
                });
            }
        }
    } catch (activeErr) {
        logger.error(`[OrderController] Active route lookup error: ${activeErr.message}`);
    }

    // If driver is assigned to the order but route is still being calculated by driver app
    return res.status(200).json({
        schemaVersion: 1,
        encodedPolyline: '',
        distanceMeters: 0,
        durationSeconds: 0,
        routeVersion: 1,
        compression: 'none',
        isLiveDriverRoute: false,
        pendingDriverRoute: true,
        message: 'Driver route is being established'
    });
});

/**
 * @description Get order by numeric orderId — includes representative profile data
 * @route GET /api/orders/:id
 * @access Public
 */
// ── Short-lived per-user response cache for GET /orders/:id ────────────────────────────────
// Clients poll this endpoint from several places at once; a ~1s window collapses
// those bursts into a single DB-heavy computation. Authorization is still
// evaluated per user because the cache key includes the user id.
const ORDER_RESPONSE_TTL_MS = 1000;
const ORDER_RESPONSE_MAX_ENTRIES = 5000;
const orderResponseCache = new Map();

const getCachedOrderResponse = (key) => {
    const hit = orderResponseCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > ORDER_RESPONSE_TTL_MS) {
        orderResponseCache.delete(key);
        return null;
    }
    return hit.body;
};

const setCachedOrderResponse = (key, body) => {
    if (orderResponseCache.size >= ORDER_RESPONSE_MAX_ENTRIES) {
        // Drop the oldest entry (Map preserves insertion order).
        orderResponseCache.delete(orderResponseCache.keys().next().value);
    }
    orderResponseCache.set(key, { at: Date.now(), body });
};

const getOrderById = asyncHandler(async (req, res) => {
    const wantsFresh = /no-cache/i.test(String(req.headers['cache-control'] || ''));
    const orderCacheKey = `${req.user?.id}:${String(req.params.id || '').trim()}`;
    if (!wantsFresh && req.user?.id) {
        const cachedBody = getCachedOrderResponse(orderCacheKey);
        if (cachedBody) return res.status(200).json(cachedBody);
    }

    const rawId = String(req.params.id || '').trim();
    const numId = !isNaN(Number(rawId)) ? Number(rawId) : -1;
    const isValidObjId = mongoose.isValidObjectId(rawId);

    if (numId <= 0 && !isValidObjId) {
        return res.status(400).json({ message: 'orderId must be a positive integer or valid ObjectId' });
    }

    const baseFilter = {
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    };

    let order = null;
    if (numId > 0) {
        order = await Order.findOne({ orderId: numId, ...baseFilter });
    }
    if (!order && isValidObjId) {
        order = await Order.findOne({ _id: rawId, ...baseFilter });
    }

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    if (!order) {
        return sanitizeErrorResponse(res, false, true);
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isClientOwner = order.clientId && order.clientId.toString() === req.user?.id?.toString();
    const isRepOwner = order.representativeId && order.representativeId.toString() === req.user?.id?.toString();
    const isWaiting = normalizeOrderStatus(order.status) === 'waiting';

    // Verify authenticated user role safely to prevent normal clients from accessing waiting orders
    const rawUserRole = (req.user?.userType || req.fullUser?.userType || req.user?.role || req.fullUser?.role || '').toString().trim().toLowerCase();
    const isRepOrDriver = ['representative', 'driver', 'delegate'].includes(rawUserRole);
    const isWaitingRep = isWaiting && isRepOrDriver;

    const isAgent = rawUserRole === 'agent';
    let isAgentAuthorized = false;

    if (isAgent) {
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim().toLowerCase();
        if (agentGov) {
            const orderGov = (order.governorate || '').toString().trim().toLowerCase();
            const clientUser = order.clientId ? await User.findById(order.clientId).select('governorate').lean().catch(() => null) : null;
            const clientGov = (clientUser?.governorate || '').toString().trim().toLowerCase();
            const taskGovMatch = Array.isArray(order.tasks) && order.tasks.some(t => 
                (t.pickupLocation?.governorate || '').toLowerCase().includes(agentGov) ||
                (t.deliveryLocation?.governorate || '').toLowerCase().includes(agentGov)
            );
            if (orderGov.includes(agentGov) || clientGov.includes(agentGov) || taskGovMatch) {
                isAgentAuthorized = true;
            }
        }
    }

    if (!isClientOwner && !isRepOwner && !isWaitingRep && !isAdmin && !isAgentAuthorized) {
        return sanitizeErrorResponse(res, true, true);
    }

    let [enriched] = await enrichOrdersWithRepData(req, [formatOrder(req, order, commissionCfg)]);
    [enriched] = await enrichOrdersWithClientData(req, [enriched]);
    [enriched] = await enrichOrdersWithVehicleData(req, [enriched]);

    // 🚀 Attach active DeliverySession and active OTP code for customer & driver sync
    try {
        const { DeliverySession } = require('../models/DeliverySession');
        const sessionFilter = [];
        if (order.orderId) sessionFilter.push({ orderId: order.orderId }, { orderId: String(order.orderId) });
        if (order._id) sessionFilter.push({ orderId: String(order._id) });
        if (rawId) sessionFilter.push({ orderId: rawId });

        let session = await DeliverySession.findOne(sessionFilter.length > 0 ? { $or: sessionFilter } : { orderId: order.orderId }).sort({ createdAt: -1 }).lean();
        if (session) {
            let otpCode = session.activeOtpCode;
            if (!otpCode && session.otpVersion > 0) {
                const { getPlainOTP } = require('../config/redis');
                otpCode = await getPlainOTP(session.sessionId, session.otpVersion);
            }
            enriched.deliverySession = session;
            enriched.otp = {
                code: otpCode,
                version: session.otpVersion,
                isAvailable: !!otpCode,
            };
            enriched.otpCode = otpCode;
        }
    } catch (sessionErr) {
        logger.error(`[OrderController] Error attaching delivery session: ${sessionErr.message}`);
    }

    try {
        const { DeliveryOrderTracker } = require('../services/DeliveryOrderTracker');
        const trackData = await DeliveryOrderTracker.getOrderTrack(order.orderId);
        if (trackData) {
            enriched.track = trackData;
            enriched.currentStopIndex = trackData.currentStopIndex;
            enriched.currentStop = trackData.currentStop;
            enriched.stops = trackData.stops;
            enriched.phase = trackData.phase;
            enriched.allPickupsDone = trackData.allPickupsDone;
            enriched.isAllCompleted = trackData.isAllCompleted;
        }
    } catch (_) { }

    if (req.user?.id) setCachedOrderResponse(orderCacheKey, enriched);
    return res.status(200).json(enriched);
});


/**
 * @description Update order status (string)
 * @route PATCH /api/orders/:id/status
 * @access Public
 */
const updateOrderStatus = asyncHandler(async (req, res) => {
    const rawId = req.params.id;
    let order = null;
    if (mongoose.Types.ObjectId.isValid(rawId)) {
        order = await Order.findById(rawId);
    }
    if (!order && !isNaN(Number(rawId))) {
        order = await Order.findOne({
            $or: [
                { orderId: Number(rawId) },
                { storeOrderId: Number(rawId) },
            ],
        });
    }
    if (!order) {
        order = await Order.findOne({
            $or: [
                { orderId: rawId },
                { _id: rawId },
            ],
        });
    }
    if (!order) {
        return sanitizeErrorResponse(res, false, true);
    }

    const { error, value } = joi
        .object({
            status: joi
                .string()
                .valid(...ORDER_STATUSES)
                .required()
                .messages({
                    'any.required': 'status is required',
                    'any.only': `status must be one of: ${ORDER_STATUSES.join(', ')}`,
                }),
            cancellationReason: joi.string().allow('', null).optional(),
            reason: joi.string().allow('', null).optional(),
        })
        .validate(req.body);

    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const userRole = (req.fullUser?.userType || req.user?.userType || '').toString().trim().toLowerCase();
    const isAuthorized = req.user?.isAdmin === true ||
                         req.fullUser?.isAdmin === true ||
                         ['admin', 'administration', 'agent'].includes(userRole);
    if (!isAuthorized) {
        return sanitizeErrorResponse(res, true, true);
    }

    const id = order.orderId || (isNaN(Number(rawId)) ? rawId : Number(rawId));
    const previousStatus = normalizeOrderStatus(order.status);
    order.status = value.status;
    if (value.cancellationReason || value.reason) {
        order.cancellationReason = value.cancellationReason || value.reason;
    }

    const st = normalizeOrderStatus(order.status);

    // ─── Sync internal task statuses when general order status completes or resets ───
    if (st === 'completed' || st === 'delivered') {
        const now = new Date();
        order.deliveredAt = order.deliveredAt || now;
        order.completedAt = order.completedAt || now;
        if (Array.isArray(order.tasks) && order.tasks.length > 0) {
            order.tasks.forEach((t) => {
                t.taskStatus = 'completed';
                t.deliveredAt = t.deliveredAt || now;
                t.completedAt = t.completedAt || now;
            });
        }
    } else if (st === 'delayed') {
        const now = new Date();
        order.isClientDelayed = true;
        order.delayedAt = order.delayedAt || now;
        if (Array.isArray(order.tasks) && order.tasks.length > 0) {
            order.tasks.forEach((t) => {
                t.delayedAt = t.delayedAt || now;
            });
        }
    } else if (st === 'waiting' || st === 'pending') {
        order.representativeId = null;
        order.acceptedAt = null;
        order.cancellationFeeApplied = false;
        order.cancellationFeeFils = 0;
        order.cancellationRewardFils = 0;
        if (Array.isArray(order.tasks) && order.tasks.length > 0) {
            order.tasks.forEach((t) => {
                t.taskStatus = 'pending';
            });
        }
    }

    // ─── Refund company commission to representative when order moves to 'review' or 'delayed' ─────
    if (['review', 'delayed'].includes(st) && order.representativeId) {
        if (order.companyCommissionDeducted && order.companyCommissionFils > 0) {
            try {
                const { refundCompanyCommissionOnCancelOrRelease } = require('../middlewares/Wallet');
                const reasonLabel = st === 'review' ? 'تحويل الطلب للمراجعة' : 'تسجيل تأخير الطلب';
                await refundCompanyCommissionOnCancelOrRelease({
                    order,
                    repId: order.representativeId,
                    reason: `استرجاع عمولة الشركة بعد ${reasonLabel} #${order.orderId || order._id}`,
                });
                order.companyCommissionDeducted = false;
            } catch (commErr) {
                console.error(`[updateOrderStatus] Failed to refund commission: ${commErr.message}`);
            }
        }
        try {
            const { clearRepCurrentOrder, invalidateLiveDashboard } = require('../redis/hrRedis');
            await clearRepCurrentOrder(order.representativeId);
            await invalidateLiveDashboard();
        } catch (_) {}
    }

    await order.save();

    // ─── Fire-and-forget: check target reward & send email when order completes ────────────
    if ((st === 'completed' || st === 'delivered') && order.representativeId) {
        try {
            const { processOrderCompletionWallet } = require('../middlewares/Wallet');
            processOrderCompletionWallet(order).catch((e) => console.error('[updateOrderStatus] Wallet error:', e.message));
        } catch (_) {}

        checkAndRewardTarget(order.representativeId).catch(() => { });

        const { sendDeliveryOrderCompletionEmail, dispatchBackgroundEmail } = require('../services/emailService');
        dispatchBackgroundEmail(async () => {
            await sendDeliveryOrderCompletionEmail(order);
        });

        // HR tracking update for delivered orders
        (async () => {
            try {
                const { clearRepCurrentOrder } = require('../redis/hrRedis');
                const AttendanceRecord = require('../models/AttendanceRecord');
                const RepActivityLog = require('../models/RepActivityLog');
                const { detectCurrentShift } = require('../utils/shiftDetector');

                const repId = order.representativeId;
                const { meta, shift } = await detectCurrentShift(repId);

                await clearRepCurrentOrder(repId);
                await AttendanceRecord.updateOne(
                    { representativeId: repId, dateStr: meta.dateStr },
                    { $inc: { ordersDelivered: 1 } }
                );
                await RepActivityLog.create({
                    representativeId: repId,
                    shiftId: shift ? shift._id : null,
                    dateStr: meta.dateStr,
                    week: meta.week,
                    month: meta.month,
                    year: meta.year,
                    eventType: 'order_delivered',
                    orderId: order.orderId,
                    orderStatus: st,
                    timestamp: new Date(),
                });
            } catch (hrErr) {
                console.error('[updateOrderStatus] HR tracking error:', hrErr.message);
            }
        })();
    }

    // ─── Emit real-time status change via Socket.IO ───────────────────────────
    try {
        const io = req.app.get('io');
        if (io) {
            const room = `order:${id}`;
            const { ORDER_STATUS_LABELS_AR } = require('../constants/orderTypes');
            const payload = {
                orderId: id,
                status: st,
                previousStatus,
                statusLabel: ORDER_STATUS_LABELS_AR[st] || st,
                message: `Order status changed to ${st}`,
            };
            io.to(room).emit('order:status_changed', payload);
            if (order._id && String(order._id) !== String(id)) {
                io.to(`order:${order._id}`).emit('order:status_changed', payload);
            }
            if (order.clientId) {
                io.to(`user:${order.clientId}`).emit('order:status_changed', payload);
            }
            if (order.representativeId) {
                io.to(`user:${order.representativeId}`).emit('order:status_changed', payload);
            }
            io.to('admin:orders').emit('order:status_changed', payload);
            console.log(`[Socket.IO] Emitted order:status_changed (${st}) to room ${room}, user:${order.clientId}, user:${order.representativeId}, and admin:orders`);
        }
    } catch (socketErr) {
        console.error('[Socket.IO] Failed to emit order:status_changed:', socketErr.message);
    }

    const { ORDER_STATUS_LABELS_AR } = require('../constants/orderTypes');
    return res.status(200).json({
        success: true,
        orderId: order.orderId,
        status: st,
        statusLabel: ORDER_STATUS_LABELS_AR[st] || st,
        orderType: order.orderType || null,
        updatedAt: order.updatedAt,
    });
});

/**
 * @description Get current status of an order
 * @route GET /api/orders/:id/status
 * @access Public
 */
const getOrderStatus = asyncHandler(async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    const numId = !isNaN(Number(rawId)) ? Number(rawId) : -1;
    const isValidObjId = mongoose.isValidObjectId(rawId);

    if (numId <= 0 && !isValidObjId) {
        return res.status(400).json({ message: 'orderId must be a positive integer or valid ObjectId' });
    }

    const selectFields = 'orderId clientId representativeId status updatedAt cancellationReason reviewReason orderType';
    let order = null;
    if (numId > 0) {
        order = await Order.findOne({ orderId: numId }).select(selectFields);
    }
    if (!order && isValidObjId) {
        order = await Order.findById(rawId).select(selectFields);
    }

    if (!order) {
        return sanitizeErrorResponse(res, false, true);
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isClientOwner = order.clientId && order.clientId.toString() === req.user?.id?.toString();
    const isRepOwner = order.representativeId && order.representativeId.toString() === req.user?.id?.toString();

    if (!isClientOwner && !isRepOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const st = normalizeOrderStatus(order.status);
    let trackData = null;
    try {
        const { DeliveryOrderTracker } = require('../services/DeliveryOrderTracker');
        trackData = await DeliveryOrderTracker.getOrderTrack(id);
    } catch (_) { }

    return res.status(200).json({
        orderId: order.orderId,
        status: st,
        statusLabel: st,
        orderType: order.orderType || null,
        cancellationReason: order.cancellationReason || null,
        reviewReason: order.reviewReason || null,
        updatedAt: order.updatedAt,
        track: trackData,
        currentStopIndex: trackData?.currentStopIndex ?? null,
        stops: trackData?.stops ?? [],
        phase: trackData?.phase ?? null,
        isAllCompleted: trackData?.isAllCompleted ?? (st === 'completed' || st === 'delivered'),
    });
});

/**
 * @description Cancel order (status → cancelled) with reason
 * @route POST /api/orders/:id/cancel
 * @access Public
 */
const cancelOrder = asyncHandler(async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    const numId = !isNaN(Number(rawId)) ? Number(rawId) : -1;
    const isValidObjId = mongoose.isValidObjectId(rawId);

    if (numId <= 0 && !isValidObjId) {
        return res.status(400).json({ message: 'orderId must be a positive integer or valid ObjectId' });
    }

    const { error, value } = validateCancelOrder(req.body);
    if (error) {
        return res.status(400).json({
            message: error.details.map((d) => d.message).join('; '),
        });
    }

    let order = null;
    if (numId > 0) {
        order = await Order.findOne({ orderId: numId });
    }
    if (!order && isValidObjId) {
        order = await Order.findById(rawId);
    }

    if (!order) {
        return sanitizeErrorResponse(res, false, true);
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isClientOwner = order.clientId && order.clientId.toString() === req.user?.id?.toString();
    const isRepOwner = order.representativeId && order.representativeId.toString() === req.user?.id?.toString();

    if (!isClientOwner && !isRepOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const st = normalizeOrderStatus(order.status);
    if (st === 'cancelled' || st === 'deleted') {
        return res.status(400).json({ message: 'Order is already cancelled or deleted' });
    }

    // ─── SECURITY: Prevent cancellation of delivered or completed orders ──────
    // Post-delivery disputes and administrative reversals must go through a
    // separate authorized admin workflow — ordinary cancel cannot undo completed deliveries.
    const terminalStatuses = ['delivered', 'completed', 'returned'];
    if (terminalStatuses.includes(st) && !isAdmin) {
        return res.status(409).json({
            message: 'لا يمكن إلغاء طلب تم تسليمه أو اكتماله. يرجى التواصل مع الدعم للمنازعات.',
            code: 'ORDER_ALREADY_COMPLETED',
        });
    }
    // Admin can force-cancel a completed order only with explicit reason
    if (terminalStatuses.includes(st) && isAdmin) {
        if (!value.reason || String(value.reason).trim().length < 5) {
            return res.status(400).json({
                message: 'يجب تقديم سبب واضح لإلغاء الطلب المكتمل (الأدمن فقط).',
                code: 'CANCEL_REASON_REQUIRED',
            });
        }
    }

    const oldRepId = order.representativeId;

    const setPayload = {
        status: 'cancelled',
        cancellationReason: value.reason,
    };
    if (Array.isArray(order.tasks) && order.tasks.length > 0) {
        setPayload['tasks.$[].taskStatus'] = 'cancelled';
        setPayload['tasks.$[].status'] = 'cancelled';
    }

    // Atomically transition status from non-cancelled to cancelled first (lock claim)
    // Only the single winning request is permitted to perform financial mutations (cancellation fees, driver rewards, refunds)
    const atomicCancelledOrder = await Order.findOneAndUpdate(
        {
            _id: order._id,
            status: { $nin: ['cancelled', 'deleted'] },
        },
        {
            $set: setPayload,
        },
        { new: true }
    );

    if (!atomicCancelledOrder) {
        return res.status(400).json({ message: 'Order is already cancelled or deleted' });
    }

    order.status = 'cancelled';
    order.cancellationReason = value.reason;
    if (Array.isArray(order.tasks)) {
        order.tasks.forEach(t => {
            t.taskStatus = 'cancelled';
            t.status = 'cancelled';
        });
    }

    // ─── خصم رسوم الإلغاء إذا مضى وقت أكثر من التايمر على قبول المندوب (فقط للطلب الفائز بالـ atomic lock) ───
    // تأكيد قطعي: لا يتم تطبيق أي رسوم إلغاء على العميل إطلاقاً إذا كان الطلب في حالة انتظار (waiting / pending)
    // أو لم يتم قبوله بعد من مندوب (المهلة والرسوم تبدأ حصراً من لحظة قبول المندوب للطلب)
    let cancellationFeeApplied = false;
    let cancellationFeeFils = 0;
    let cancellationRewardFils = 0;

    const isWaitingStatus = ['waiting', 'pending', 'return_pending'].includes(st);
    const hasRepresentative = Boolean(
        order.representativeId &&
        String(order.representativeId).trim() !== '' &&
        String(order.representativeId).trim() !== 'null'
    );
    const hasAcceptedAt = Boolean(order.acceptedAt && !isNaN(new Date(order.acceptedAt).getTime()));
    const isPostAcceptanceStatus = ['accepted', 'delivering', 'confirmed', 'processing', 'in_progress', 'on_way'].includes(st);

    if (
        !isWaitingStatus &&
        isPostAcceptanceStatus &&
        hasRepresentative &&
        hasAcceptedAt
    ) {
        try {
            const pricing = await getOrCreatePricing();
            const cancelMinutes = pricing.clientCancellationTimerMinutes ?? pricing.arrivalTimerMinutes ?? 10;
            const timerMs = cancelMinutes * 60 * 1000;
            const elapsedMs = Date.now() - new Date(order.acceptedAt).getTime();

            // تصحيح وتوحيد المبالغ تلقائياً منعاً لخصم 0.01 ج.م
            let clientFeeFils = Math.abs(Number(pricing.cancellationFeeForClient || 0));
            if (clientFeeFils > 0 && clientFeeFils < 500) clientFeeFils = Math.round(clientFeeFils * 1000);

            let driverRewardFils = Math.abs(Number(pricing.cancellationRewardForDriver || 0));
            if (driverRewardFils > 0 && driverRewardFils < 500) driverRewardFils = Math.round(driverRewardFils * 1000);

            if (elapsedMs >= timerMs && clientFeeFils > 0) {
                const { debitWalletAllowNegative, creditWallet } = require('../middlewares/Wallet');
                const feeRefId = `ORDER_CANCEL_FEE_${order.orderId}`;
                const rewardRefId = `ORDER_CANCEL_REWARD_${order.orderId}`;

                // خصم من محفظة العميل
                try {
                    await debitWalletAllowNegative({
                        userId: order.clientId,
                        amountFils: clientFeeFils,
                        type: 'cancellation_fee',
                        description: `رسوم إلغاء الأوردر #${order.orderId} بعد تجاوز مهلة ${cancelMinutes} دقيقة`,
                        refId: feeRefId,
                        performedBy: 'system',
                    });
                    cancellationFeeApplied = true;
                    cancellationFeeFils = clientFeeFils;
                    logger.info(`[cancelOrder] تم خصم رسوم إلغاء (${clientFeeFils} فلس = ${(clientFeeFils / 1000).toFixed(2)} ج.م) من العميل ${order.clientId} للأوردر #${order.orderId}`);
                } catch (walletErr) {
                    logger.error(`[cancelOrder] فشل خصم رسوم الإلغاء من العميل: ${walletErr.message}`);
                }

                // إضافة مكافأة تعويض للمندوب
                if (driverRewardFils > 0) {
                    try {
                        await creditWallet({
                            userId: order.representativeId,
                            amountFils: driverRewardFils,
                            type: 'cancellation_reward',
                            description: `مكافأة تعويض إلغاء العميل — أوردر #${order.orderId}`,
                            refId: rewardRefId,
                            performedBy: 'system',
                        });
                        cancellationRewardFils = driverRewardFils;
                        logger.info(`[cancelOrder] تم إيداع مكافأة إلغاء (${driverRewardFils} فلس = ${(driverRewardFils / 1000).toFixed(2)} ج.م) للمندوب ${order.representativeId} للأوردر #${order.orderId}`);
                    } catch (driverWalletErr) {
                        logger.error(`[cancelOrder] فشل إضافة مكافأة المندوب: ${driverWalletErr.message}`);
                    }
                }
            }
        } catch (pricingErr) {
            logger.error(`[cancelOrder] خطأ في جلب إعدادات التسعير: ${pricingErr.message}`);
        }
    } else {
        // حماية قطعية: في الانتظار رسوم الإلغاء 0 تماماً
        cancellationFeeApplied = false;
        cancellationFeeFils = 0;
        cancellationRewardFils = 0;
    }

    order.cancellationFeeApplied = cancellationFeeApplied;
    order.cancellationFeeFils = cancellationFeeFils;
    order.cancellationRewardFils = cancellationRewardFils;
    await Order.findByIdAndUpdate(order._id, {
        cancellationFeeApplied,
        cancellationFeeFils,
        cancellationRewardFils,
    }).catch(() => {});

    // ─── Payment-Aware Refund Handling (Phase 5) ───────────────────────────
    const rawPref = String(value.refundPreference || 'APP_WALLET').trim().toUpperCase();
    const isOriginalPayment = rawPref === 'ORIGINAL_PAYMENT' || rawPref === 'CARD';
    const refundPref = isOriginalPayment ? 'ORIGINAL_PAYMENT' : 'APP_WALLET';
    let refundDestination = null;
    let refundMessage = null;

    if (order.paymentStatus === 'paid') {
        try {
            const { Payment } = require('../middlewares/Payment');
            const payment = await Payment.findOne({
                $or: [
                    { orderId: order._id },
                    { orderNumericId: order.orderId },
                    { orderId: String(order._id) },
                ],
                status:  { $in: ['PAID', 'PARTIALLY_REFUNDED'] },
            });

            if (payment) {
                const remainingPiastres = payment.amountPiastres - (payment.refundedAmountPiastres || 0);
                if (remainingPiastres > 0) {
                    const paymentService = require('../payments/services/paymentService');
                    try {
                        const refundResult = await paymentService.refundPayment({
                            paymentId:        payment._id,
                            amountPiastres:   remainingPiastres,
                            requestedBy:      order.clientId,
                            requestId:        req.id,
                            refundPreference: refundPref,
                        });

                        refundDestination = refundResult.metadata?.refundMethod || refundPref;
                        refundMessage = (refundDestination === 'ORIGINAL_PAYMENT' || refundDestination === 'CARD_GATEWAY')
                            ? 'تم إلغاء العملية بنجاح وفك حجز المبلغ على بطاقتك البنكية في وقتها.'
                            : 'تم استرداد كامل المبلغ إلى محفظتك بالتطبيق فوراً.';
                        order.paymentStatus = 'refunded';
                        await Order.findByIdAndUpdate(order._id, { paymentStatus: 'refunded' }).catch(() => {});
                    } catch (refundOpErr) {
                        if (refundOpErr.statusCode === 504 || refundOpErr.errorCode === 'REFUND_STATUS_UNCERTAIN') {
                            return res.status(504).json({
                                message: 'حالة استرداد المبلغ عبر وسيلة الدفع الأصلية قيد المراجعة مع البنك، يرجى الانتظار لتجنب تكرار الاسترداد',
                                code: 'REFUND_STATUS_UNCERTAIN',
                            });
                        }

                        const errMsg = String(refundOpErr.message || '').toLowerCase();
                        const isPendingSettlement = errMsg.includes('balance') ||
                                                     errMsg.includes('settled') ||
                                                     errMsg.includes('void') ||
                                                     errMsg.includes('455');

                        if (isOriginalPayment && isPendingSettlement) {
                            // Paymob requires settled merchant balance for card refund.
                            // The transaction is still pending settlement (T+1 / T+2).
                            // Record refund as pending settlement, order as refund_pending, and reassure the customer.
                            logger.info(`[cancelOrder] Card refund pending settlement for order ${order.orderId}: ${refundOpErr.message}`);
                            await Payment.findByIdAndUpdate(payment._id, {
                                $set: {
                                    'metadata.refundPendingSettlement': true,
                                    'metadata.refundPendingAmountPiastres': remainingPiastres,
                                    'metadata.refundRequestedAt': new Date(),
                                    'metadata.refundDestination': 'ORIGINAL_PAYMENT',
                                },
                            }).catch(() => {});
                            order.paymentStatus = 'refund_pending';
                            await Order.findByIdAndUpdate(order._id, { paymentStatus: 'refund_pending' }).catch(() => {});
                            refundDestination = 'ORIGINAL_PAYMENT';
                            refundMessage = 'تم تسجيل طلب استرداد المبلغ إلى بطاقتك البنكية بنجاح، وسيتم إيداع المبلغ في كشف حساب بطاقتك خلال 24–72 ساعة عمل.';
                        } else {
                            logger.error(`[cancelOrder] Card refund execution error: ${refundOpErr.message}. Attempting safe fallback to App Wallet...`);
                            try {
                                const fallbackResult = await paymentService.refundPayment({
                                    paymentId:        payment._id,
                                    amountPiastres:   remainingPiastres,
                                    requestedBy:      order.clientId,
                                    requestId:        req.id,
                                    refundPreference: 'APP_WALLET',
                                });
                                refundDestination = 'APP_WALLET';
                                refundMessage = 'تعذر إلغاء العملية مباشرة من البنك، وتم إيداع كامل المبلغ في محفظتك بالتطبيق فوراً.';
                                order.paymentStatus = 'refunded';
                                await Order.findByIdAndUpdate(order._id, { paymentStatus: 'refunded' }).catch(() => {});
                            } catch (walletFallbackErr) {
                                logger.error(`[cancelOrder] Wallet fallback also failed: ${walletFallbackErr.message}`);
                                refundDestination = 'FAILED';
                                refundMessage = 'تعذر استرداد المبلغ تلقائياً، يرجى التواصل مع الدعم الفني.';
                            }
                        }
                    }
                }
            }
        } catch (refundErr) {
            logger.error(`[cancelOrder] Refund failed for order ${order.orderId}: ${refundErr.message}`, {
                orderId: order.orderId,
                err:     refundErr.message,
            });
        }
    }

    if (oldRepId) {
        try {
            const { clearRepCurrentOrder, invalidateLiveDashboard } = require('../redis/hrRedis');
            await clearRepCurrentOrder(oldRepId);
            await invalidateLiveDashboard();
        } catch (_) { }
    }

    // ─── Realtime teardown: tell client + rep + tracking namespace, kill trip ───
    // Awaited only for the cheap tombstone; the rest is isolated by try/catch inside.
    try {
        const { terminateOrderTracking } = require('../utils/orderTermination');
        await terminateOrderTracking({
            io: req.app.get('io'),
            order,
            status: 'cancelled',
            previousStatus: st,
            cancelledBy: isAdmin ? 'admin' : (isRepOwner ? 'representative' : 'client'),
            reason: value.reason,
            representativeId: oldRepId,
        });
    } catch (termErr) {
        logger.error(`[cancelOrder] terminateOrderTracking failed: ${termErr.message}`);
    }

    // ─── Refund company commission on cancellation ─────────────────────────────
    // If the captain had already accepted and the commission was deducted from their
    // wallet, refund it back now that the order is being cancelled/released.
    if (order.companyCommissionDeducted && order.companyCommissionFils > 0) {
        try {
            const { refundCompanyCommissionOnCancelOrRelease } = require('../middlewares/Wallet');
            // refund claims the flag atomically (and reverts it on failure) — no extra write here.
            await refundCompanyCommissionOnCancelOrRelease({ order });
        } catch (commErr) {
            logger.error(`[cancelOrder] Failed to refund company commission: ${commErr.message}`);
        }
    }

    // ─── إشعار العميل بالإلغاء ──────────────────────────────────────────────
    let refundNote = '';
    if (order.paymentStatus === 'refunded' || order.paymentStatus === 'refund_pending' || refundDestination) {
        if (refundDestination === 'ORIGINAL_PAYMENT' || refundDestination === 'CARD_GATEWAY' || refundDestination === 'card') {
            refundNote = ' وسيتم إرجاع المبلغ لبطاقتك البنكية خلال 24–72 ساعة عمل.';
        } else if (refundDestination === 'APP_WALLET') {
            refundNote = ' وتم استرداد المبلغ بالكامل إلى محفظتك بالتطبيق فوراً.';
        }
    }

    const cancelFeeNotice = (cancellationFeeApplied && cancellationFeeFils > 0)
        ? ` (تم خصم ${(cancellationFeeFils / 1000).toFixed(2)} ج.م رسوم إلغاء لتجاوز المهلة)`
        : '';

    notifyClient(
        order.clientId,
        '❌ تم إلغاء الطلب',
        `طلبك تم إلغاؤه.${cancelFeeNotice}${refundNote} السبب: ${value.reason || 'غير محدد'}`,
        {
            type: 'order_cancelled',
            orderId: String(order.orderId),
            cancellationFeeApplied: String(cancellationFeeApplied),
            cancellationFeeFils: String(cancellationFeeFils),
        },
    ).catch(() => { });

    if (order.representativeId && cancellationRewardFils > 0) {
        notifyClient(
            order.representativeId,
            '🎁 تعويض إلغاء الطلب',
            `قام العميل بإلغاء الطلب #${order.orderId}. تم إيداع ${(cancellationRewardFils / 1000).toFixed(2)} ج.م في محفظتك كتعويض.`,
            {
                type: 'cancellation_reward',
                orderId: String(order.orderId),
                rewardFils: String(cancellationRewardFils),
            },
        ).catch(() => { });
    }

    return res.status(200).json({
        message: 'Order cancelled successfully',
        cancellationFeeApplied,
        cancellationFeeFils,
        cancellationFeeAmountFils: cancellationFeeFils,
        cancellationFeeKD: cancellationFeeFils / 1000,
        cancellationRewardFils,
        cancellationRewardKD: cancellationRewardFils / 1000,
        refundDestination,
        refundMessage,
        ...formatOrder(req, order),
    });
});

// --- Haversine Formula for distance calculation (with 1.30x urban road factor & swap protection) ---
function deg2rad(deg) {
    return deg * (Math.PI / 180);
}

function getDistanceFromLatLonInKm(lat1, lon1, lat2, lon2) {
    if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
    let p1Lat = parseFloat(lat1);
    let p1Lng = parseFloat(lon1);
    let p2Lat = parseFloat(lat2);
    let p2Lng = parseFloat(lon2);
    if (isNaN(p1Lat) || isNaN(p1Lng) || isNaN(p2Lat) || isNaN(p2Lng)) return null;

    // Swap protection for Middle East / Kuwait (Lat ~20-35, Lng ~40-55)
    if (p1Lat > 40 && p1Lng < 35) { const t = p1Lat; p1Lat = p1Lng; p1Lng = t; }
    if (p2Lat > 40 && p2Lng < 35) { const t = p2Lat; p2Lat = p2Lng; p2Lng = t; }

    const R = 6371; // Radius of the earth in km
    const dLat = deg2rad(p2Lat - p1Lat);
    const dLon = deg2rad(p2Lng - p1Lng);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(p1Lat)) * Math.cos(deg2rad(p2Lat)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const straightKm = R * c; // Distance in km
    // Multiply by 1.30 urban road routing factor to accurately estimate actual driving road distance
    return Number((straightKm * 1.30).toFixed(2));
}

// extractTaskPickupCoords / extractOrderPickupCoords → utils/orderPickupCoords.js
const { extractTaskPickupCoords, extractOrderPickupCoords } = require('../utils/orderPickupCoords');

function extractTaskDeliveryCoords(task) {
    if (!task) return null;
    let lat = task.toLatitude ?? task.deliveryLocation?.lat ?? task.deliveryLocation?.latitude;
    let lng = task.toLongitude ?? task.deliveryLocation?.lng ?? task.deliveryLocation?.longitude;
    if (lat != null && lng != null) {
        let pLat = parseFloat(lat);
        let pLng = parseFloat(lng);
        if (!isNaN(pLat) && !isNaN(pLng)) {
            if (pLat > 40 && pLng < 35) { const t = pLat; pLat = pLng; pLng = t; }
            if (Math.abs(pLat) > 1.0 && Math.abs(pLng) > 1.0) {
                return { lat: pLat, lng: pLng };
            }
        }
    }
    return null;
}

function calculateOrderTripDistance(order) {
    if (!order) return 0;
    if (order.routeSnapshot && order.routeSnapshot.distanceMeters > 0) {
        return Number((order.routeSnapshot.distanceMeters / 1000).toFixed(2));
    }
    if (order.totalDistanceKm && order.totalDistanceKm > 0) {
        return Number(order.totalDistanceKm.toFixed(2));
    }
    const tasks = order.tasks || [];
    let sumKm = 0;
    for (const t of tasks) {
        if (t.distanceKm && parseFloat(t.distanceKm) > 0) {
            sumKm += parseFloat(t.distanceKm);
        } else {
            const pickup = extractTaskPickupCoords(t);
            const delivery = extractTaskDeliveryCoords(t);
            if (pickup && delivery) {
                const dist = getDistanceFromLatLonInKm(pickup.lat, pickup.lng, delivery.lat, delivery.lng);
                if (dist != null) sumKm += dist;
            }
        }
    }
    return Number(sumKm.toFixed(2));
}

const jwt = require('jsonwebtoken');

// normalizeGovernorate is imported from utils/governorateHelper

function isFemaleGender(g) {
    if (!g) return false;
    const norm = String(g).toLowerCase().trim();
    return norm === 'female' || norm === 'أنثى' || norm === 'انثى' || norm === 'woman';
}

// ── Waiting-orders base query: short in-process cache + hard cap ─────────────────
// Thousands of representatives poll /orders/waiting; they all need the same base
// result set, so share it (and share the in-flight query) instead of hitting MongoDB per request.
const WAITING_BASE_TTL_MS = Number(process.env.WAITING_ORDERS_CACHE_MS) || 2000;
const WAITING_BASE_CAP = Number(process.env.WAITING_ORDERS_CAP) || 2000;
const _waitingBaseCache = new Map(); // key -> { at, orders, pending }

async function _getWaitingOrdersBase(orderCategoryFilter) {
    const key = JSON.stringify(orderCategoryFilter);
    const now = Date.now();
    const entry = _waitingBaseCache.get(key);
    if (entry && entry.orders && now - entry.at < WAITING_BASE_TTL_MS) return entry.orders;
    if (entry && entry.pending) return entry.pending;

    const pending = Order.find({ status: 'waiting', orderCategory: orderCategoryFilter })
        .sort({ orderId: -1 })
        .limit(WAITING_BASE_CAP)
        .lean()
        .then((orders) => {
            _waitingBaseCache.set(key, { at: Date.now(), orders, pending: null });
            return orders;
        })
        .catch((err) => {
            _waitingBaseCache.delete(key);
            throw err;
        });
    _waitingBaseCache.set(key, { at: entry?.at || 0, orders: entry?.orders || null, pending });
    return pending;
}

// ── Representative broadcast for new / re-opened waiting orders ─────────────
// Sent ONLY to the representatives room (was io.emit → every connected socket,
// customers included). The payload carries the pickup point so each rep app can
// ignore orders far away instead of every rep re-fetching /orders/waiting at the
// same instant for every new order nationwide (thundering herd).
function broadcastWaitingOrder(io, order, refId) {
    if (!io || !order) return;
    const pickup = extractOrderPickupCoords(order);
    io.to('role:representative').emit('new_waiting_order', {
        orderId: refId ?? order.orderId,
        id: String(order._id),
        status: 'waiting',
        governorate: order.governorate,
        orderCategory: order.orderCategory || 'delivery',
        totalPrice: order.totalPrice,
        pickupLat: pickup?.lat,
        pickupLng: pickup?.lng,
        createdAt: order.createdAt || new Date(),
    });
}

// ── Geo path (preferred) ──────────────────────────────────────────────────────
// With the representative's coordinates we ask MongoDB directly for waiting
// orders whose pickup is within WAITING_RADIUS_KM (2dsphere index on
// {status, pickupGeo}). This scales with "orders near me", not with the number of
// waiting orders nationwide, and removes the global cap that silently dropped the
// oldest waiting orders once more than WAITING_BASE_CAP were open.
const WAITING_RADIUS_KM = 15;
const WAITING_GEO_LIMIT = 500;
const EARTH_RADIUS_KM = 6378.1;

function _parseRepCoords(lat, lng) {
    const la = parseFloat(lat);
    const ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
    if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
    if (Math.abs(la) <= 1 && Math.abs(ln) <= 1) return null; // (0,0)-ish = no fix
    return { lat: la, lng: ln };
}

// Waiting orders that predate pickupGeo (or have no parseable coords). Shared,
// short-lived cache: after the one-time backfill this set is ~empty.
const _legacyWaitingCache = new Map(); // key -> { at, orders, pending }
async function _getLegacyWaitingOrders(orderCategoryFilter) {
    const key = JSON.stringify(orderCategoryFilter);
    const now = Date.now();
    const entry = _legacyWaitingCache.get(key);
    if (entry && entry.orders && now - entry.at < WAITING_BASE_TTL_MS) return entry.orders;
    if (entry && entry.pending) return entry.pending;
    const pending = Order.find({
        status: 'waiting',
        orderCategory: orderCategoryFilter,
        pickupGeo: { $exists: false },
    })
        .sort({ orderId: -1 })
        .limit(WAITING_BASE_CAP)
        .lean()
        .then((orders) => {
            _legacyWaitingCache.set(key, { at: Date.now(), orders, pending: null });
            return orders;
        })
        .catch((err) => {
            _legacyWaitingCache.delete(key);
            throw err;
        });
    _legacyWaitingCache.set(key, { at: entry?.at || 0, orders: entry?.orders || null, pending });
    return pending;
}

// One-time (per process) backfill of pickupGeo for orders that are waiting right
// now — covers orders created before this field existed. Bounded & idempotent.
let _pickupGeoBackfillStarted = false;
function _backfillWaitingPickupGeoOnce() {
    if (_pickupGeoBackfillStarted) return;
    _pickupGeoBackfillStarted = true;
    (async () => {
        try {
            const { buildPickupGeo } = require('../utils/orderPickupCoords');
            const cursor = Order.find({ status: 'waiting', pickupGeo: { $exists: false } })
                .select('tasks allLocationsInOrder fromLatitude fromLongitude pickupLocation latitude longitude')
                .limit(20000)
                .lean()
                .cursor();
            let ops = [];
            let updated = 0;
            for await (const o of cursor) {
                const geo = buildPickupGeo(o);
                if (!geo) continue;
                ops.push({ updateOne: { filter: { _id: o._id, pickupGeo: { $exists: false } }, update: { $set: { pickupGeo: geo } } } });
                if (ops.length >= 500) { await Order.bulkWrite(ops, { ordered: false }); updated += ops.length; ops = []; }
            }
            if (ops.length) { await Order.bulkWrite(ops, { ordered: false }); updated += ops.length; }
            if (updated) logger.info(`[listWaitingOrders] Backfilled pickupGeo for ${updated} waiting order(s)`);
        } catch (e) {
            logger.warn(`[listWaitingOrders] pickupGeo backfill failed: ${e.message}`);
            _pickupGeoBackfillStarted = false; // retry on a later request
        }
    })();
}

async function _getNearbyWaitingOrders(orderCategoryFilter, coords) {
    _backfillWaitingPickupGeoOnce();
    const [nearby, legacy] = await Promise.all([
        Order.find({
            status: 'waiting',
            orderCategory: orderCategoryFilter,
            pickupGeo: {
                $geoWithin: {
                    $centerSphere: [[coords.lng, coords.lat], WAITING_RADIUS_KM / EARTH_RADIUS_KM],
                },
            },
        })
            .limit(WAITING_GEO_LIMIT)
            .lean(),
        _getLegacyWaitingOrders(orderCategoryFilter),
    ]);
    if (!legacy.length) return nearby;
    const seen = new Set(nearby.map((o) => String(o._id)));
    return nearby.concat(legacy.filter((o) => !seen.has(String(o._id))));
}

/**
 * @description List all waiting orders (for representative dashboard)
 * @route GET /api/orders/waiting
 * @access Public (representative)
 */
const listWaitingOrders = asyncHandler(async (req, res) => {
    const { lat, lng } = req.query;

    // Check representative preferences if user token is provided
    let repUser = null;
    try {
        const token = req.user?.id ? null : (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.substring(7) : req.headers.token);
        const userId = req.user?.id || (token ? jwt.verify(token, process.env.JWT_SECRET)?.id : null);
        if (userId) {
            repUser = await User.findById(userId).select('vehicleTypeId vehicleTypeName preferredOrderTypes governorate gender').lean();
        }
    } catch (_) { }

    if (!repUser && req.fullUser) {
        repUser = req.fullUser;
    }

    // 1. Filter orders strictly based on representative role/specialization:
    // - Passenger delegate (مندوب توصيل أفراد): sees ONLY passenger orders
    // - Delivery delegate (مندوب توصيل وشراء طلبات): sees ONLY delivery & purchase orders
    let orderCategoryFilter = { $in: ['delivery', 'purchase', null] };
    if (repUser && Array.isArray(repUser.preferredOrderTypes) && repUser.preferredOrderTypes.length > 0) {
        const isPassenger = repUser.preferredOrderTypes.some(t => t && t.toString().toLowerCase().trim() === 'passenger');
        if (isPassenger) {
            orderCategoryFilter = 'passenger';
        } else {
            orderCategoryFilter = { $in: ['delivery', 'purchase', null] };
        }
    }

    // Shared base query: cached briefly + capped (see _getWaitingOrdersBase). Copy objects because
    // the filters below mutate order fields (e.g. o.governorate) and must not leak between reps.
    const repCoords = _parseRepCoords(lat, lng);
    let orders = repCoords
        ? (await _getNearbyWaitingOrders(orderCategoryFilter, repCoords)).map((o) => ({ ...o }))
        : (await _getWaitingOrdersBase(orderCategoryFilter)).map((o) => ({ ...o }));

    // 2. Filter orders strictly based on gender for passenger trips:
    // - Female representative: sees ONLY passenger orders belonging to females (is_ladies_only OR female client)
    // - Male representative: ladies-only passenger orders are strictly hidden
    const repGender = repUser?.gender || req.user?.gender || req.fullUser?.gender;
    const isRepFemale = isFemaleGender(repGender);

    const passengerClientIds = [...new Set(
        orders
            .filter(o => (o.orderCategory === 'passenger' || o.orderType === 'passenger') && o.clientId)
            .map(o => o.clientId)
    )].filter(id => mongoose.isValidObjectId(id));

    const passengerClients = passengerClientIds.length > 0
        ? await User.find({ _id: { $in: passengerClientIds } }).select('_id gender').lean()
        : [];
    const passengerClientGenderMap = {};
    for (const pc of passengerClients) {
        if (pc && pc._id) {
            passengerClientGenderMap[pc._id.toString()] = pc.gender || '';
        }
    }

    orders = orders.filter(o => {
        const isPassenger = (o.orderCategory === 'passenger' || o.orderType === 'passenger');
        // Non-passenger orders (delivery / purchase) are not restricted by gender
        if (!isPassenger) return true;

        const orderIsLadiesOnly = Boolean(o.is_ladies_only);
        const cGender = passengerClientGenderMap[o.clientId?.toString()] || '';
        const clientIsFemale = isFemaleGender(cGender);
        const isLadiesTrip = orderIsLadiesOnly || clientIsFemale;

        if (isRepFemale) {
            // المندوبة يظهر لها فقط أوردرات توصيل الأفراد الخاصة بالإناث
            return isLadiesTrip;
        } else {
            // المندوب الذكر تُحجب عنه رحلات السيدات
            return !orderIsLadiesOnly;
        }
    });

    // 3. Filter orders strictly by representative governorate (المحافظة):
    // إذا كان المندوب محدد له محافظة، تظهر له فقط طلبات محافظته
    const queryGov = req.query.governorate ? String(req.query.governorate).trim() : null;
    const repGov = queryGov || repUser?.governorate || null;

    if (repGov && repGov.trim()) {
        const normRepGov = normalizeGovernorate(repGov);

        // جلب محافظات العملاء لأصحاب الطلبات المعلقة لمقارنتها بدقة (مع فلترة الـ ObjectIds الصالحة لمنع خطأ BSONError)
        const clientIds = [...new Set(orders.map(o => o.clientId).filter(Boolean))].filter(id => mongoose.isValidObjectId(id));
        const clients = clientIds.length > 0
            ? await User.find({ _id: { $in: clientIds } }).select('_id governorate').lean()
            : [];
        const clientGovMap = {};
        for (const c of clients) {
            if (c && c._id) clientGovMap[c._id.toString()] = c.governorate || '';
        }

        const userLat = lat ? parseFloat(lat) : null;
        const userLng = lng ? parseFloat(lng) : null;
        const hasDriverCoords = userLat != null && userLng != null && !isNaN(userLat) && !isNaN(userLng);

        orders = orders.filter(o => {
            const rawAddresses = (o.tasks || []).map(t => `${t.googleMapAddressFrom || ''} ${t.googleMapAddressTo || ''}`).join(' ');
            const detectedGov = !o.governorate ? detectGovernorateFromText(rawAddresses) : null;
            const orderGov = o.governorate || detectedGov || '';
            const clientGov = clientGovMap[o.clientId?.toString()] || '';

            const normOrderGov = normalizeGovernorate(orderGov);
            const normClientGov = normalizeGovernorate(clientGov);
            const normAddresses = normalizeGovernorate(rawAddresses);

            const matchesOrderGov = normOrderGov && (normOrderGov.includes(normRepGov) || normRepGov.includes(normOrderGov));
            const matchesClientGov = normClientGov && (normClientGov.includes(normRepGov) || normRepGov.includes(normClientGov));
            const matchesAddress = normAddresses && normAddresses.includes(normRepGov);

            // Proximity check: إذا كان المندوب جمب مكان استلام الطلب (أقل من أو يساوي 15 كم)، فهو مؤهل جغرافياً
            let isNearby = false;
            if (hasDriverCoords) {
                const pickup = extractOrderPickupCoords(o);
                if (pickup) {
                    const dist = getDistanceFromLatLonInKm(userLat, userLng, pickup.lat, pickup.lng);
                    if (dist != null && dist <= 15) {
                        isNearby = true;
                    }
                }
            }

            const isMatch = matchesOrderGov || matchesClientGov || matchesAddress || isNearby;

            // إذا تطابق الطلب ولم تكن المحافظة مسجلة به، نملأها بمحافظة المندوب حتى لا يُحجب في واجهات العرض
            if (isMatch && !o.governorate && repGov) {
                o.governorate = repGov;
            }

            return isMatch;
        });
    }

    // 3. Filter orders by representative vehicle type if set
    if (repUser && (repUser.vehicleTypeId || repUser.vehicleTypeName)) {
        const driverVtIdStr = repUser.vehicleTypeId ? repUser.vehicleTypeId.toString() : null;
        const driverVtName = (repUser.vehicleTypeName || '').toLowerCase().trim();

        orders = orders.filter(o => {
            const orderVtIdStr = o.vehicleTypeId ? o.vehicleTypeId.toString() : null;
            const orderVtName = (o.vehicleTypeName || o.vehicleName || '').toLowerCase().trim();

            // If order has no vehicle type requirements, allow it for all
            if (!orderVtIdStr && !orderVtName) return true;

            // Match by ObjectId
            if (driverVtIdStr && orderVtIdStr && driverVtIdStr === orderVtIdStr) return true;

            // Match by Name
            if (driverVtName && orderVtName && (orderVtName.includes(driverVtName) || driverVtName.includes(orderVtName))) return true;

            return false;
        });
    }

    // 4. distanceToPickup + 15 km radius when the representative's location is provided
    // الفلو: كل الطلبات في نطاق 15 كم مرتبة من الأقرب (بدون اختفاء طلبات أبعد لما يظهر طلب أقرب)
    if (lat && lng) {
        const userLat = parseFloat(lat);
        const userLng = parseFloat(lng);

        // Calculate distance for each order based on first pickup location (tasks → allLocationsInOrder → root)
        const ordersWithDistance = orders.map(order => {
            const pickup = extractOrderPickupCoords(order);
            let distanceToPickup = null;
            if (pickup && !isNaN(userLat) && !isNaN(userLng)) {
                distanceToPickup = getDistanceFromLatLonInKm(userLat, userLng, pickup.lat, pickup.lng);
            }
            return { ...order, distanceToPickup };
        });

        // Every order within 15 km, nearest first. The previous "progressive radius"
        // (5 → 10 → 15 km, stop at the first non-empty ring) made the list unstable:
        // an order 7 km away vanished as soon as any order appeared within 5 km, and
        // came back later — representatives saw orders disappear and reappear.
        // Orders with no parseable pickup coords are kept (they already passed the
        // governorate/vehicle/gender filters) instead of flickering in and out.
        const inRange = ordersWithDistance.filter(
            (o) => o.distanceToPickup === null || o.distanceToPickup <= WAITING_RADIUS_KM
        );
        inRange.sort((a, b) => (a.distanceToPickup ?? 9999) - (b.distanceToPickup ?? 9999));
        orders = inRange;
    }

    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
    const total = orders.length;
    const pagedOrders = orders.slice(skip, skip + limit);

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    const formatted = pagedOrders.map((o) => {
        const item = formatOrder(req, o, commissionCfg, repUser);
        if (o.distanceToPickup != null) {
            item.distanceToPickup = Number(o.distanceToPickup.toFixed(2));
            item.distanceFromRepKm = Number(o.distanceToPickup.toFixed(2));
        }
        return item;
    });
    const finalFormatted = await enrichOrdersWithClientData(req, formatted);

    const meta = buildPaginationMetadata({ total, page, limit });
    setPaginationHeaders(res, meta);

    return res.status(200).json({
        succeeded: true,
        success: true,
        data: finalFormatted,
        orders: finalFormatted,
        count: finalFormatted.length,
        total,
        page,
        limit,
        totalPages: meta.totalPages,
        pagination: meta,
    });
});

/**
 * @description Accept a waiting order — sets status to 'accepted' and records the representativeId
 * @route PATCH /api/orders/:id/accept
 * @access Public (representative)
 */
const acceptOrder = asyncHandler(async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    const numId = !isNaN(Number(rawId)) ? Number(rawId) : -1;
    const isValidObjId = mongoose.isValidObjectId(rawId);

    if (numId <= 0 && !isValidObjId) {
        return res.status(400).json({ message: 'orderId must be a positive integer or valid ObjectId' });
    }

    const { error, value } = joi
        .object({
            representativeId: joi.string().trim().allow('').optional().default(''),
        })
        .validate(req.body, { allowUnknown: false });

    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    let order = null;
    if (numId > 0) {
        order = await Order.findOne({ orderId: numId });
    }
    if (!order && isValidObjId) {
        order = await Order.findById(rawId);
    }
    if (!order) {
        return res.status(404).json({ message: 'Order not found' });
    }

    const currentStatus = normalizeOrderStatus(order.status);
    if (currentStatus !== 'waiting') {
        return res.status(409).json({
            message: 'Order is already accepted or no longer available',
            status: currentStatus,
        });
    }

    // ─── التحقق الشامل من الأهلية والشيفت والحضور والانصراف قبل قبول الطلب ─────
    const repId = value.representativeId || req.user?.id;
    if (repId) {
        const { checkRepCanAcceptOrder } = require('../utils/orderAcceptanceGuard');
        const guardResult = await checkRepCanAcceptOrder(repId, order);
        if (!guardResult.canAccept) {
            return res.status(guardResult.statusCode || 403).json({
                message: guardResult.message,
                code: guardResult.code,
            });
        }
    }

    // ─── Company commission pre-flight check (NON-MUTATING) ────────────────────
    // Verifies wallet balance is sufficient for company commission without debiting.
    // The actual deduction happens strictly AFTER atomic acceptance to prevent
    // commission theft from losing captains in a race condition.
    if (repId) {
        try {
            const { checkCompanyCommissionSufficient } = require('../middlewares/Wallet');
            const commissionCheck = await checkCompanyCommissionSufficient({ order, repId });
            if (!commissionCheck.allowed) {
                return res.status(402).json({
                    message: commissionCheck.message || 'رصيد المحفظة غير كافٍ لقبول الطلب',
                    code: commissionCheck.code || 'INSUFFICIENT_WALLET_BALANCE',
                });
            }
        } catch (commErr) {
            logger.error('[acceptOrder] Commission pre-check failed:', commErr.message);
        }
    }

    // ─── ATOMIC acceptance: only succeeds if order is still 'waiting' ─────────
    // This prevents a race condition where two captains both read status='waiting'
    // and both save successfully — the findOneAndUpdate with status condition
    // ensures only ONE captain can win the atomic transition.
    const repIdToAssign = value.representativeId || req.user?.id;

    // استخراج بيانات مركبة المندوب لربطها بالطلب إذا لم تكن محددة مسبقاً
    let assignedVehicleTypeId = order.vehicleTypeId || null;
    let assignedVehicleTypeName = order.vehicleTypeName || order.vehicleName || null;
    if (!assignedVehicleTypeId && repIdToAssign) {
        try {
            const repDoc = await User.findById(repIdToAssign).select('vehicleTypeId vehicleTypeName').lean();
            if (repDoc?.vehicleTypeId) {
                assignedVehicleTypeId = repDoc.vehicleTypeId.toString();
                assignedVehicleTypeName = repDoc.vehicleTypeName || '';
            }
        } catch (_) {}
    }

    const atomicUpdatePayload = {
        status:             'accepted',
        representativeId:   repIdToAssign,
        acceptedAt:         new Date(),
    };
    if (!order.vehicleTypeId && assignedVehicleTypeId) {
        atomicUpdatePayload.vehicleTypeId = assignedVehicleTypeId;
        atomicUpdatePayload.vehicleTypeName = assignedVehicleTypeName;
        atomicUpdatePayload.vehicleName = assignedVehicleTypeName;
    }

    const acceptedOrder = await Order.findOneAndUpdate(
        {
            _id: order._id,
            status: 'waiting',   // Only accept if STILL waiting (atomic guard)
        },
        {
            $set: atomicUpdatePayload,
        },
        { new: true }
    );

    if (!acceptedOrder) {
        // Either already accepted by another captain, or status changed concurrently.
        // NOTE: No commission was deducted from this losing captain because deduction is deferred!
        const current = await Order.findById(order._id).select('status representativeId').lean();
        return res.status(409).json({
            message: 'Order is already accepted or no longer available',
            status: current?.status || 'unknown',
        });
    }

    // ─── Deduct company commission from winning captain (strictly after winning atomic lock) ─
    if (repIdToAssign) {
        let deductionSuccessful = false;
        try {
            const { deductCompanyCommissionOnAccept } = require('../middlewares/Wallet');
            const deductResult = await deductCompanyCommissionOnAccept({ order: acceptedOrder, repId: repIdToAssign });
            if (deductResult && deductResult.allowed) {
                deductionSuccessful = true;
                if (deductResult.companyFeeFils > 0) {
                    acceptedOrder.companyCommissionDeducted = true;
                    acceptedOrder.companyCommissionFils = deductResult.companyFeeFils;
                    await Order.findByIdAndUpdate(acceptedOrder._id, {
                        companyCommissionDeducted: true,
                        companyCommissionFils: deductResult.companyFeeFils,
                    }).catch(() => {});
                }
            } else {
                logger.warn('[acceptOrder] Commission deduction rejected — insufficient balance', {
                    orderId: acceptedOrder._id,
                    repId: repIdToAssign,
                    reason: deductResult?.message,
                });
            }
        } catch (deductErr) {
            logger.error('[acceptOrder] Commission deduction after accept failed:', deductErr.message);
        }

        if (!deductionSuccessful) {
            // Roll back order status so no captain holds an order without commission deducted
            await Order.findByIdAndUpdate(acceptedOrder._id, {
                $set: {
                    status: 'waiting',
                    representativeId: null,
                },
                $unset: {
                    acceptedAt: 1,
                    companyCommissionDeducted: 1,
                    companyCommissionFils: 1,
                },
            }).catch(() => {});

            return res.status(402).json({
                message: 'تعذر خصم عمولة الشركة لقبول الطلب، رصيد المحفظة غير كافٍ',
                code: 'INSUFFICIENT_WALLET_BALANCE',
            });
        }
    }

    // Use the atomically updated order document for all downstream operations
    // (acceptedOrder is guaranteed to be the winning document)

    // HR tracking — fire-and-forget (non-blocking)
    (async () => {
        try {
            const acceptedRepId = acceptedOrder.representativeId;
            if (acceptedRepId) {
                const { setRepCurrentOrder } = require('../redis/hrRedis');
                const RepActivityLog = require('../models/RepActivityLog');
                const { detectCurrentShift } = require('../utils/shiftDetector');
                const { meta, shift } = await detectCurrentShift(acceptedRepId);

                await setRepCurrentOrder(acceptedRepId, {
                    orderId: String(acceptedOrder.orderId || acceptedOrder._id),
                    status: 'accepted',
                    orderStatus: 'accepted',
                    acceptedAt: new Date().toISOString(),
                });

                await RepActivityLog.create({
                    representativeId: acceptedRepId,
                    shiftId: shift ? shift._id : null,
                    dateStr: meta.dateStr,
                    week: meta.week,
                    month: meta.month,
                    year: meta.year,
                    eventType: 'order_accepted',
                    orderId: acceptedOrder.orderId,
                    orderStatus: 'accepted',
                    timestamp: new Date(),
                });
            }
        } catch (hrErr) {
            console.error('[acceptOrder] HR tracking error:', hrErr.message);
        }
    })();

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    let [formatted] = await enrichOrdersWithRepData(req, [formatOrder(req, acceptedOrder, commissionCfg)]);
    [formatted] = await enrichOrdersWithClientData(req, [formatted]);

    const resolvedNumericId = acceptedOrder.orderId ? String(acceptedOrder.orderId) : null;
    const resolvedMongoId = acceptedOrder._id ? String(acceptedOrder._id) : null;
    const orderIdStr = resolvedNumericId || resolvedMongoId || String(rawId);

    // ─── ⚡ Emit order:accepted via Socket.IO — FIRST, before any other I/O ──
    // Previously this ran AFTER the Redis publish block (which awaits an extra
    // User.findById + a Redis round-trip), adding latency to the one event the
    // customer is staring at. The tracking-service publish is not needed for the
    // customer card, so it now runs after this emit.
    //
    // io.to([...rooms]) sends each event ONCE per socket even if the socket is in
    // several of the rooms (order:<mongoId>, order:<numericId>, user:<clientId>).
    // Before, a client in all 3 rooms received 3× order:accepted + 3× status_changed
    // (6 callbacks → 6 card rebuilds + duplicate HTTP calls on the device, and 8
    // separate Redis-adapter publishes per acceptance on the server).
    try {
        const io = req.app.get('io');
        if (io) {
            const payload = {
                orderId: acceptedOrder.orderId || orderIdStr,
                _id: resolvedMongoId,
                status: 'accepted',
                representativeId: acceptedOrder.representativeId ? String(acceptedOrder.representativeId) : undefined,
                order: formatted,
                message: 'تم قبول طلبك من قِبَل المندوب',
            };

            const rooms = new Set();
            if (resolvedMongoId) rooms.add(`order:${resolvedMongoId}`);
            if (resolvedNumericId) rooms.add(`order:${resolvedNumericId}`);
            if (acceptedOrder.clientId) rooms.add(`user:${acceptedOrder.clientId}`);
            if (acceptedOrder.userId) rooms.add(`user:${acceptedOrder.userId}`);
            rooms.add('admin:orders');

            const target = io.to([...rooms]);
            target.emit('order:accepted', payload);
            target.emit('order:status_changed', payload);
            // Tiny payload so other representatives drop it from their list instantly
            // (no re-fetch needed).
            io.to('role:representative').emit('waiting_order_removed', {
                orderId: acceptedOrder.orderId || orderIdStr,
                id: resolvedMongoId,
            });
            logger.info(`[Socket.IO] Emitted order:accepted for ${orderIdStr} to ${[...rooms].join(', ')}`);
        } else {
            logger.warn('[acceptOrder] Socket.IO instance not found on app');
        }
    } catch (socketErr) {
        logger.error('[acceptOrder] Failed to emit order:accepted:', socketErr.message);
    }

    // ─── Publish to Redis → tracking-service ─────────────────────────────────
    try {
        const { getRedisClient } = require('../config/redis');
        const redisPub = getRedisClient();
        if (redisPub) {
            const tasks = acceptedOrder.tasks || [];
            const firstTask = tasks[0] || {};
            const lastTask = tasks[tasks.length - 1] || {};

            let driverLat = undefined;
            let driverLng = undefined;
            const repId = acceptedOrder.representativeId || req.user?.id || '';
            if (repId) {
                const driver = await User.findById(repId).select('lastLocation').lean();
                if (driver && driver.lastLocation && driver.lastLocation.lat && driver.lastLocation.lng) {
                    driverLat = driver.lastLocation.lat;
                    driverLng = driver.lastLocation.lng;
                }
            }

            await redisPub.publish('trip:events', JSON.stringify({
                event: 'order_accepted',
                orderId: orderIdStr,
                representativeId: repId,
                driverLat,
                driverLng,
                originLat: firstTask.fromLatitude || 0,
                originLng: firstTask.fromLongitude || 0,
                destinationLat: lastTask.toLatitude || 0,
                destinationLng: lastTask.toLongitude || 0,
                destinationId: 'order_' + orderIdStr,
                destinationType: 'delivery',
            }));
        }
    } catch (redisErr) {
        console.error('[acceptOrder] Redis publish error:', redisErr.message);
    }

    // ─── إشعار FCM للعميل ────────────────────────────────────────────────
    const repName = formatted.representativeName || 'المندوب';
    notifyClient(
        acceptedOrder.clientId,
        '✅ تم قبول طلبك',
        `${repName} في الطريق إليك`,
        { type: 'order_accepted', orderId: String(acceptedOrder.orderId) },
    ).catch(() => { });

    return res.status(200).json({
        succeeded: true,
        message: 'Order accepted successfully',

        ...formatted,
    });
});

/**
 * Helper to find a delivery Order document by numeric ID or MongoDB ObjectId.
 * Store/business orders are intentionally excluded.
 */
async function findOrderFlexible(rawId) {
    if (!rawId) return { order: null, storeOrders: [] };
    const mongoose = require('mongoose');

    const strId = String(rawId).trim();
    const numId = !isNaN(Number(strId)) ? Number(strId) : -1;
    const isValidObjId = mongoose.isValidObjectId(strId);

    const deliveryFilter = {
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    };

    // 1. Numeric ID
    if (numId > 0) {
        const o = await Order.findOne({ orderId: numId, ...deliveryFilter });
        if (o) return { order: o, storeOrders: [] };
    }

    // 2. ObjectId
    if (isValidObjId) {
        const o = await Order.findOne({ _id: strId, ...deliveryFilter });
        if (o) return { order: o, storeOrders: [] };
    }

    // 3. Fallback
    const fallback = await Order.findOne({
        $and: [
            deliveryFilter,
            { $or: [...(numId > 0 ? [{ orderId: numId }] : []), ...(isValidObjId ? [{ _id: strId }] : [])] }
        ]
    });
    if (fallback) return { order: fallback, storeOrders: [] };

    return { order: null, storeOrders: [] };
}

/**
 * @description تأكيد وصول المندوب لنقطة الاستلام — يبدأ التايمر (يدعم جميع أنواع الأوردرات)
 * @route PATCH /api/orders/:id/confirm-arrival
 * @access Private (Representative)
 */
const confirmArrival = asyncHandler(async (req, res) => {
    const { order, storeOrders } = await findOrderFlexible(req.params.id);
    if (!order) return sanitizeErrorResponse(res, false, true);

    const repId = req.user?.id?.toString();
    const isRep = (order.representativeId && order.representativeId.toString() === repId);
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    if (!isRep && !isAdmin) return sanitizeErrorResponse(res, true, true);

    const allowedStatuses = ['accepted', 'delivering', 'confirmed', 'processing', 'pending', 'waiting', 'inprogress', 'shipped', 'ready', 'return_accepted', 'return_delivering'];
    const st = normalizeOrderStatus(order.status);
    if (!allowedStatuses.includes(st)) {
        return res.status(400).json({ message: `لا يمكن تأكيد الوصول لأوردر بحالة ${st}` });
    }

    const pricing = await getOrCreatePricing();
    const timerMinutes = pricing.arrivalTimerMinutes || 10;
    const now = new Date();
    const expiredAt = new Date(now.getTime() + timerMinutes * 60 * 1000);

    order.arrivalConfirmedAt = now;
    order.arrivedAt = now;
    order.arrivalTimerExpiredAt = expiredAt;
    if (Array.isArray(order.tasks) && order.tasks.length > 0) {
        const targetTask = order.tasks.find(t => !t.arrivedAt && t.taskStatus !== 'completed') || order.tasks[0];
        if (targetTask && !targetTask.arrivedAt) {
            targetTask.arrivedAt = now;
        }
    }
    if (!order.clientId && (order.userId || order._doc?.userId)) {
        order.clientId = String(order.userId || order._doc?.userId);
    }
    await order.save();

    const isPassenger = (order.orderCategory || order.orderType || '').toLowerCase().trim() === 'passenger' || order.is_ladies_only === true;
    const isReturn = order.isReturnOrder || (typeof order.status === 'string' && order.status.startsWith('return_'));
    const clientId = order.clientId || order.userId;
    if (clientId) {
        const title = isPassenger ? '🚗 كابتن مشاوير وصل!' : (isReturn ? '🚶 مندوب الاسترجاع وصل!' : '🚶 المندوب وصل!');
        const body = isPassenger
            ? `الكابتن في انتظارك عند نقطة الانطلاق. لديك ${timerMinutes} دقائق للركوب.`
            : (isReturn
                ? `المندوب في نقطة الاستلام لاستلام المنتجات المرتجعة. لديك ${timerMinutes} دقيقة للنزول.`
                : `المندوب في نقطة الاستلام. لديك ${timerMinutes} دقيقة للنزول.`);

        notifyClient(
            clientId,
            title,
            body,
            { type: 'driver_arrived', orderId: String(order.orderId || req.params.id), isPassenger: String(isPassenger) },
        ).catch(() => { });
    }

    try {
        const io = req.app.get('io');
        if (io) {
            const refId = String(order.orderId || req.params.id);
            const payload = {
                orderId: refId,
                arrivalConfirmedAt: now,
                arrivalTimerExpiredAt: expiredAt,
                timerMinutes,
                isReturn,
            };
            io.to(`order:${refId}`).emit('driver:arrived', payload);
            if (clientId) {
                io.to(`user:${clientId}`).emit('driver:arrived', payload);
            }
        }
    } catch (_) { }

    return res.status(200).json({
        succeeded: true,
        message: 'تم تأكيد الوصول — التايمر بدأ',
        orderId: order.orderId || order.storeOrderId || req.params.id,
        arrivalConfirmedAt: now,
        arrivalTimerExpiredAt: expiredAt,
        timerMinutes,
    });
});

/**
 * @description المندوب يختار أن العميل تأخر — تغيير الحالة + خصم العميل + مكافأة المندوب
 * @route PATCH /api/orders/:id/mark-delayed
 * @access Private (Representative)
 */
const markClientDelayed = asyncHandler(async (req, res) => {
    const { order, storeOrders } = await findOrderFlexible(req.params.id);
    if (!order) return sanitizeErrorResponse(res, false, true);

    const repId = req.user?.id?.toString();
    const isRep = (order.representativeId && order.representativeId.toString() === repId);
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    if (!isRep && !isAdmin) return sanitizeErrorResponse(res, true, true);

    if (order.isClientDelayed) {
        return res.status(400).json({ message: 'تم تسجيل تأخير العميل مسبقاً لهذا الأوردر' });
    }

    if (!order.arrivalTimerExpiredAt) {
        return res.status(400).json({ message: 'لم يتم تأكيد الوصول بعد — اضغط على تأكيد الوصول أولاً' });
    }

    const now = new Date();
    if (now < new Date(order.arrivalTimerExpiredAt)) {
        const remainingMs = new Date(order.arrivalTimerExpiredAt).getTime() - now.getTime();
        const remainingSec = Math.ceil(remainingMs / 1000);
        return res.status(400).json({
            message: `التايمر لم ينتهِ بعد. تبقى ${remainingSec} ثانية`,
            remainingSeconds: remainingSec,
            arrivalTimerExpiredAt: order.arrivalTimerExpiredAt,
        });
    }

    const pricing = await getOrCreatePricing();
    const { debitWalletAllowNegative, creditWallet } = require('../middlewares/Wallet');
    const refId = String(order.orderId || req.params.id);
    const clientId = order.clientId || order.userId;
    let clientFeeApplied = false;
    let driverRewardApplied = false;

    let clientFeeFils = Math.abs(Number(pricing.delayFeeForClient || 0));
    if (clientFeeFils > 0 && clientFeeFils < 500) clientFeeFils = Math.round(clientFeeFils * 1000);

    let driverRewardFils = Math.abs(Number(pricing.delayRewardForDriver || 0));
    if (driverRewardFils > 0 && driverRewardFils < 500) driverRewardFils = Math.round(driverRewardFils * 1000);

    if (clientFeeFils > 0 && clientId) {
        try {
            await debitWalletAllowNegative({
                userId: clientId,
                amountFils: clientFeeFils,
                type: 'delay_fee',
                description: `رسوم تأخير الاستلام — أوردر #${refId}`,
                refId,
                performedBy: 'system',
            });
            clientFeeApplied = true;
            logger.info(`[markClientDelayed] تم خصم رسوم تأخير (${clientFeeFils} فلس = ${(clientFeeFils / 1000).toFixed(2)} ج.م) من العميل ${clientId} للأوردر #${refId}`);
        } catch (err) {
            logger.error(`[markClientDelayed] فشل خصم رسوم التأخير من العميل: ${err.message}`);
        }
    }

    const repUser = order.representativeId || req.user?.id;
    if (driverRewardFils > 0 && repUser) {
        try {
            await creditWallet({
                userId: repUser,
                amountFils: driverRewardFils,
                type: 'delay_reward',
                description: `مكافأة انتظار تأخر العميل — أوردر #${refId}`,
                refId,
                performedBy: 'system',
            });
            driverRewardApplied = true;
            logger.info(`[markClientDelayed] تم إيداع مكافأة انتظار (${driverRewardFils} فلس = ${(driverRewardFils / 1000).toFixed(2)} ج.م) للمندوب ${repUser} للأوردر #${refId}`);
        } catch (err) {
            logger.error(`[markClientDelayed] فشل إضافة مكافأة المندوب: ${err.message}`);
        }
    }

    const oldRepId = order.representativeId;

    order.status = 'delayed';
    order.isClientDelayed = true;
    order.delayedAt = now;
    if (Array.isArray(order.tasks) && order.tasks.length > 0) {
        order.tasks.forEach((t) => {
            if (!t.delayedAt) t.delayedAt = now;
        });
    }
    if (!order.clientId && (order.userId || order._doc?.userId)) {
        order.clientId = String(order.userId || order._doc?.userId);
    }
    if (!order.representativeId && oldRepId) order.representativeId = oldRepId;
    await order.save();

    if (oldRepId) {
        try {
            const { refundCompanyCommissionOnCancelOrRelease } = require('../middlewares/Wallet');
            await refundCompanyCommissionOnCancelOrRelease({
                order,
                repId: oldRepId,
                reason: `استرجاع عمولة الشركة بعد تسجيل تأخير الطلب #${refId}`,
            });
            await Order.findByIdAndUpdate(order._id, { companyCommissionDeducted: false }).catch(() => {});
        } catch (commErr) {
            logger.error(`[markClientDelayed] Failed to refund company commission: ${commErr.message}`);
        }
        try {
            const { clearRepCurrentOrder, invalidateLiveDashboard } = require('../redis/hrRedis');
            await clearRepCurrentOrder(oldRepId);
            await invalidateLiveDashboard();
        } catch (_) { }
    }

    try {
        const io = req.app.get('io');
        if (io) {
            const room = `order:${refId}`;
            io.to(room).emit('order:delayed', {
                orderId: refId,
                status: 'delayed',
                message: 'تم تسجيل تأخير العميل وإغلاق الطلب',
            });
            if (oldRepId) {
                io.to(`driver:${oldRepId}`).emit('order:delayed', {
                    orderId: refId,
                    status: 'delayed',
                });
            }
        }
    } catch (socketErr) {
        console.error('[markClientDelayed] Failed to emit order:delayed:', socketErr.message);
    }

    if (clientId) {
        notifyClient(
            clientId,
            '⏰ انتهت مدة انتظار المندوب',
            'تم تسجيل تأخير على طلبك. قد تم خصم رسوم التأخير من محفظتك.',
            { type: 'order_delayed', orderId: refId },
        ).catch(() => { });
    }

    return res.status(200).json({
        succeeded: true,
        message: 'تم تسجيل التأخير بنجاح',
        orderId: order.orderId,
        status: 'delayed',
        delayedAt: now,
        clientFeeApplied,
        clientFeeAmountFils: clientFeeApplied ? pricing.delayFeeForClient : 0,
        driverRewardApplied,
        driverRewardAmountFils: driverRewardApplied ? pricing.delayRewardForDriver : 0,
    });
});

/**
 * @description Representative releases (un-accepts) an order → status back to 'waiting'
 * @route PATCH /api/orders/:id/release
 * @access Representative
 */
const releaseOrder = asyncHandler(async (req, res) => {
    let { order } = await findOrderFlexible(req.params.id);
    if (!order) {
        return res.status(404).json({ message: 'Order not found' });
    }

    const currentStatus = normalizeOrderStatus(order.status);
    const allowedReleaseStatuses = ['accepted', 'confirmed', 'processing', 'delivering', 'return_accepted', 'return_delivering'];
    if (!allowedReleaseStatuses.includes(currentStatus)) {
        return res.status(409).json({
            message: `Cannot release order with status '${currentStatus}'. Only accepted/active orders can be released.`,
            currentStatus,
        });
    }

    const repId = req.user?.id?.toString();
    const oldRepId = order.representativeId?.toString() || repId;
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;

    if (!isAdmin && repId && oldRepId && repId !== oldRepId) {
        return res.status(403).json({ message: 'Access denied. You are not assigned to this order.' });
    }

    // ─── ATOMIC RELEASE (first, before any money moves) ───────────────────────
    // Previously: read order → debit rep fee / credit client reward → order.save().
    // Two concurrent release calls (double tap, client retry) both passed the
    // status check → fee debited twice + reward credited twice, and the stale
    // save() could overwrite a concurrent change (client cancel, completion).
    // Now only the request that actually flips the order wins; the loser gets 409.
    const acceptedAtTime = order.acceptedAt;
    const cancelReason = req.body?.reason || 'المندوب اعتذر عن الطلب';
    const isReturnRelease = order.isReturnOrder || (typeof order.status === 'string' && order.status.startsWith('return_'));
    const releaseSet = {
        status: isReturnRelease ? 'return_pending' : 'waiting',
        representativeId: null,
        acceptedAt: null,
        cancellationReason: cancelReason,
        // تنظيف رسوم إلغاء العميل عند عودة الطلب للانتظار (رسوم اعتذار المندوب تُخصم من محفظته ولا علاقة للعميل بها)
        cancellationFeeApplied: false,
        cancellationFeeFils: 0,
        cancellationRewardFils: 0,
    };
    if (!order.clientId && (order.userId || order._doc?.userId)) {
        releaseSet.clientId = String(order.userId || order._doc?.userId);
    }
    const releasedOrder = await Order.findOneAndUpdate(
        { _id: order._id, status: order.status, representativeId: order.representativeId ?? null },
        { $set: releaseSet },
        { new: true }
    );
    if (!releasedOrder) {
        return res.status(409).json({
            message: 'Order state changed concurrently — it may already be released, cancelled or completed.',
        });
    }
    order = releasedOrder;

    // ─── فحص مهلة الإلغاء وخصم الرسوم من محفظة المندوب إذا ألغى بعد انقضاء المهلة ───
    let cancellationFeeApplied = false;
    let cancellationFeeFils = 0;
    let cancellationRewardFils = 0;
    // Per-acceptance idempotency key: the same order can be accepted/released by
    // several reps over its life; each acceptance gets at most one fee/reward.
    const acceptanceKey = acceptedAtTime ? new Date(acceptedAtTime).getTime() : 'na';

    if (acceptedAtTime && oldRepId) {
        try {
            const pricing = await getOrCreatePricing();
            const cancelMinutes = pricing.clientCancellationTimerMinutes ?? pricing.arrivalTimerMinutes ?? 10;
            const timerMs = cancelMinutes * 60 * 1000;
            const elapsedMs = Date.now() - new Date(acceptedAtTime).getTime();

            // رسوم إلغاء المندوب (إذا كانت محددة، وإلا ترجع لرسوم الإلغاء العامة)
            let repCancelFeeFils = Math.abs(Number((pricing.cancellationFeeForDriver > 0 ? pricing.cancellationFeeForDriver : pricing.cancellationFeeForClient) || 0));
            if (repCancelFeeFils > 0 && repCancelFeeFils < 500) repCancelFeeFils = Math.round(repCancelFeeFils * 1000);

            // مكافأة تعويض العميل عند اعتذار المندوب بعد المهلة
            let clientRewardFils = Math.abs(Number(pricing.cancellationRewardForClient || 0));
            if (clientRewardFils > 0 && clientRewardFils < 500) clientRewardFils = Math.round(clientRewardFils * 1000);

            if (elapsedMs >= timerMs && repCancelFeeFils > 0) {
                const { debitWalletAllowNegative, creditWallet } = require('../middlewares/Wallet');
                const refId = String(order.orderId || req.params.id);
                try {
                    await debitWalletAllowNegative({
                        userId: oldRepId,
                        amountFils: repCancelFeeFils,
                        type: 'cancellation_fee',
                        description: `رسوم إلغاء قبول الأوردر #${refId} بعد تجاوز مهلة ${cancelMinutes} دقيقة`,
                        refId: `ORDER_REP_CANCEL_FEE_${refId}_${acceptanceKey}`,
                        performedBy: 'system',
                    });
                    cancellationFeeApplied = true;
                    cancellationFeeFils = repCancelFeeFils;
                    logger.info(`[releaseOrder] تم خصم رسوم إلغاء (${cancellationFeeFils} فلس = ${(cancellationFeeFils / 1000).toFixed(2)} ج.م) من المندوب ${oldRepId} لتجاوز المهلة للأوردر #${refId}`);
                } catch (walletErr) {
                    logger.error(`[releaseOrder] فشل خصم رسوم الإلغاء من محفظة المندوب: ${walletErr.message}`);
                }

                // تعويض العميل إذا تم تحديده
                const clientId = order.clientId || order.userId;
                if (clientRewardFils > 0 && clientId) {
                    try {
                        await creditWallet({
                            userId: clientId,
                            amountFils: clientRewardFils,
                            type: 'cancellation_reward',
                            description: `تعويض اعتذار المندوب عن الطلب #${refId}`,
                            refId: `ORDER_REP_CANCEL_REWARD_${refId}_${acceptanceKey}`,
                            performedBy: 'system',
                        });
                        cancellationRewardFils = clientRewardFils;
                        logger.info(`[releaseOrder] تم إيداع تعويض (${clientRewardFils} فلس = ${(clientRewardFils / 1000).toFixed(2)} ج.م) للعميل ${clientId} للأوردر #${refId}`);
                    } catch (clientRewardErr) {
                        logger.error(`[releaseOrder] فشل إضافة تعويض العميل: ${clientRewardErr.message}`);
                    }
                }
            }
        } catch (pricingErr) {
            logger.error(`[releaseOrder] خطأ في جلب إعدادات التسعير: ${pricingErr.message}`);
        }
    }

    // (status / representativeId already released atomically above)

    if (oldRepId) {
        try {
            const { clearRepCurrentOrder, invalidateLiveDashboard } = require('../redis/hrRedis');
            await clearRepCurrentOrder(oldRepId);
            await invalidateLiveDashboard();
        } catch (_) { }
    }

    // ─── Refund company commission on release ──────────────────────────────────
    if (order.companyCommissionDeducted && order.companyCommissionFils > 0) {
        try {
            const { refundCompanyCommissionOnCancelOrRelease } = require('../middlewares/Wallet');
            // refund claims the flag atomically (and reverts it on failure) — no extra write here.
            await refundCompanyCommissionOnCancelOrRelease({ order });
        } catch (commErr) {
            logger.error(`[releaseOrder] Failed to refund company commission: ${commErr.message}`);
        }
    }

    const refId = String(order.orderId || req.params.id);

    // ─── Socket.IO Realtime update ──────────────────────────────────────────
    try {
        const io = req.app.get('io');
        if (io) {
            const isReturn = order.isReturnOrder || (typeof order.status === 'string' && order.status.startsWith('return_'));
            const resetStatus = isReturn ? 'return_pending' : 'waiting';
            const mongoId = String(order._id);
            const targetRooms = new Set([
                `order:${refId}`,
                `order:${mongoId}`,
                `trip:${refId}`,
                `trip:${mongoId}`,
                ...(order.clientId ? [`user:${order.clientId}`] : []),
            ]);
            const payload = {
                orderId: refId,
                _id: mongoId,
                id: mongoId,
                status: resetStatus,
                previousStatus: currentStatus,
                message: 'عادت حالة الطلب للانتظار للبحث عن مندوب جديد',
            };

            // One emit per event to the union of rooms (each socket gets it once).
            const roomList = [...targetRooms];
            const root = io.to(roomList);
            root.emit('order:status_changed', payload);
            root.emit('order:back_to_waiting', payload);
            root.emit('order:released', {
                orderId: refId,
                _id: mongoId,
                id: mongoId,
                status: resetStatus,
                cancellationFeeApplied,
                cancellationFeeFils,
            });
            try {
                const trk = io.of('/tracking').to(roomList);
                trk.emit('order:status_changed', payload);
                trk.emit('order:back_to_waiting', payload);
                trk.emit('order:released', payload);
            } catch (_) {}

            if (resetStatus === 'waiting') {
                broadcastWaitingOrder(io, order, refId);
                logger.info(`[releaseOrder] Broadcasted new_waiting_order for #${refId}`);
            }

            if (order.clientId) {
                notifyClient(
                    order.clientId,
                    '⏳ جاري البحث عن مندوب جديد',
                    'اعتذر المندوب عن الطلب، ويجري الآن البحث عن مندوب آخر لخدمتك بأسرع وقت.',
                    {
                        type: 'order_released',
                        orderId: String(refId),
                        _id: mongoId,
                        status: resetStatus,
                    }
                ).catch(() => {});
            }
        }

        // End live tracking for everyone
        try {
            const { terminateOrderTracking } = require('../utils/orderTermination');
            await terminateOrderTracking({
                io: req.app.get('io'),
                order,
                status: order.status,
                previousStatus: currentStatus,
                cancelledBy: 'representative',
                reason: cancelReason,
                representativeId: oldRepId,
                isRelease: true,
                emitStatusEvents: true,
                extraId: refId,
            });
        } catch (_) {}

        // Cleanup Redis route and trip keys for released order
        try {
            const keysToDelete = [
                `active_route:${refId}`,
                `trip:${refId}:snapshot`,
                `trip:${refId}:pose`,
                `trip:${refId}:eta`,
                `order_route:${refId}`,
            ];
            if (order._id) {
                const mId = String(order._id);
                keysToDelete.push(
                    `active_route:${mId}`,
                    `trip:${mId}:snapshot`,
                    `trip:${mId}:pose`,
                    `trip:${mId}:eta`,
                    `order_route:${mId}`,
                );
            }
            await redisDel(...keysToDelete);

            const { Trip } = require('../models/Trip');
            await Trip.updateMany(
                { $or: [{ orderId: refId }, { _id: order._id }] },
                { $set: { status: 'released', endedAt: new Date() } }
            ).catch(() => {});
        } catch (cleanupErr) {
            logger.warn(`[releaseOrder] Trip/Redis cleanup error: ${cleanupErr.message}`);
        }
    } catch (socketErr) {
        logger.error(`[releaseOrder] Socket error: ${socketErr.message}`);
    }

    const clientId = order.clientId || order.userId;
    if (clientId) {
        const rewardNotice = cancellationRewardFils > 0
            ? ` وتم إيداع ${(cancellationRewardFils / 1000).toFixed(2)} ج.م في محفظتك كتعويض.`
            : '';
        notifyClient(
            clientId,
            '⏳ طلبك يبحث عن مندوب جديد',
            `المندوب اعتذر عن الطلب — جاري البحث عن مندوب آخر لك فوراً.${rewardNotice}`,
            { type: 'order_released', orderId: refId },
        ).catch(() => { });
    }

    if (cancellationFeeApplied && oldRepId) {
        const feeKd = (cancellationFeeFils / 1000).toFixed(2);
        notifyClient(
            oldRepId,
            '⚠️ خصم رسوم إلغاء الطلب',
            `تم خصم ${feeKd} ج.م من محفظتك كرسوم لإلغاء الطلب بعد انقضاء مهلة الإلغاء المحددة.`,
            { type: 'wallet_debit', orderId: refId, feeFils: String(cancellationFeeFils) },
        ).catch(() => { });
    }

    const formatted = formatOrder(req, order);

    return res.status(200).json({
        succeeded: true,
        message: cancellationFeeApplied
            ? `تم إلغاء قبول الطلب وعاد للانتظار، وتم خصم ${(cancellationFeeFils / 1000).toFixed(2)} ج.م كرسوم إلغاء لتجاوز المهلة.`
            : 'Order released back to waiting successfully',
        cancellationFeeApplied,
        cancellationFeeFils,
        cancellationFeeKD: cancellationFeeFils / 1000,
        cancellationRewardFils,
        cancellationRewardKD: cancellationRewardFils / 1000,
        ...formatted,
    });
});

/**
 * @description Search order by number
 * @route GET /api/orders/search-by-number
 * @access Private (Admin)
 */
const searchOrderByNumber = asyncHandler(async (req, res) => {
    const { orderId } = req.query;
    if (!orderId) {
        return res.status(400).json({ message: 'رقم الأوردر مطلوب للبحث' });
    }

    const numericId = parseInt(orderId.toString().trim());
    if (isNaN(numericId)) {
        return res.status(400).json({ message: 'رقم الأوردر يجب أن يكون رقماً صحيحاً' });
    }

    const mongoose = require('mongoose');

    // Helper: Safely fetch client by ID or Phone
    async function getClientObject(clientId, userInfoFallback) {
        let userDoc = null;
        if (clientId) {
            if (mongoose.Types.ObjectId.isValid(clientId)) {
                userDoc = await User.findById(clientId).lean();
            }
            if (!userDoc) {
                userDoc = await User.findOne({ phone: clientId }).lean();
            }
        }
        if (userDoc) {
            const name = `${userDoc.firstName || ''} ${userDoc.lastName || ''}`.trim() || userDoc.fullName || 'عميل';
            return {
                id: String(userDoc._id),
                fullName: name,
                phoneNumber: userDoc.phone || userDoc.phoneNumber || userInfoFallback?.phone || '',
                email: userDoc.email || '',
                governorate: userDoc.governorate || userInfoFallback?.governorate || '',
                avatar: sanitizeImageUrl(buildUrl(req, userDoc.profileImage || userDoc.avatar)),
            };
        }
        if (userInfoFallback) {
            const fallbackName = `${userInfoFallback.firstName || ''} ${userInfoFallback.lastName || ''}`.trim() || 'عميل المتجر';
            return {
                fullName: fallbackName,
                phoneNumber: userInfoFallback.phone || userInfoFallback.phoneNumber || '',
                governorate: userInfoFallback.governorate || '',
            };
        }
        return null;
    }

    // Helper: Safely fetch representative by ID
    async function getRepObject(repId) {
        if (!repId) return null;
        let repDoc = null;
        if (mongoose.Types.ObjectId.isValid(repId)) {
            repDoc = await User.findById(repId).lean();
        }
        if (!repDoc) {
            repDoc = await User.findOne({ phone: repId }).lean();
        }
        if (repDoc) {
            const name = `${repDoc.firstName || ''} ${repDoc.lastName || ''}`.trim() || repDoc.fullName || 'مندوب';
            return {
                id: String(repDoc._id),
                fullName: name,
                phoneNumber: repDoc.phone || repDoc.phoneNumber || '',
                vehicleNumber: repDoc.vehicleNumber || '',
                vehicleModel: repDoc.vehicleModel || '',
                vehicleColor: repDoc.vehicleColor || '',
                vehicleTypeName: repDoc.vehicleTypeName || repDoc.vehicleType || '',
                vehicleImage: sanitizeImageUrl(buildUrl(req, repDoc.vehicleImage)),
                avatar: sanitizeImageUrl(buildUrl(req, repDoc.profileImage || repDoc.avatar)),
            };
        }
        return null;
    }

    // 1. Try finding in Order (Delivery)
    let deliveryOrder = await Order.findOne({
        orderId: numericId,
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
    }).lean();
    if (deliveryOrder) {
        const isAgent = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim().toLowerCase();

        const clientObj = await getClientObject(deliveryOrder.clientId, null);
        const repObj = await getRepObject(deliveryOrder.representativeId);

        // Security check: If requester is an Agent, ensure order belongs to Agent's governorate
        if (isAgent) {
            if (!agentGov) {
                return sanitizeErrorResponse(res, false, true);
            }
            const orderGov = (deliveryOrder.governorate || '').toString().trim().toLowerCase();
            const clientGov = (clientObj?.governorate || '').toString().trim().toLowerCase();
            const repGov = (repObj?.governorate || '').toString().trim().toLowerCase();
            const taskGovMatch = Array.isArray(deliveryOrder.tasks) && deliveryOrder.tasks.some(t => 
                (t.pickupLocation?.governorate || '').toLowerCase().includes(agentGov) ||
                (t.deliveryLocation?.governorate || '').toLowerCase().includes(agentGov)
            );

            const isGovMatch = orderGov.includes(agentGov) || clientGov.includes(agentGov) || repGov.includes(agentGov) || taskGovMatch;
            if (!isGovMatch) {
                return sanitizeErrorResponse(res, false, true);
            }
        }

        const formatted = formatOrder(req, deliveryOrder);

        return res.json({
            succeeded: true,
            orderTypeCategory: 'delivery',
            categoryLabel: 'مشاوير وتوصيل',
            orderId: deliveryOrder.orderId,
            mongoId: String(deliveryOrder._id),
            status: deliveryOrder.status,
            createdAt: deliveryOrder.createdAt,
            updatedAt: deliveryOrder.updatedAt,
            client: clientObj,
            representative: repObj,
            agent: null,
            vehicleRequired: deliveryOrder.vehicleTypeName || deliveryOrder.vehicleName || 'عام',
            pricing: {
                totalDeliveryPrice: (deliveryOrder.totalDeliveryPrice || 0) / 1000.0,
                originalDeliveryPrice: deliveryOrder.originalDeliveryPrice ? deliveryOrder.originalDeliveryPrice / 1000.0 : null,
                discountAmount: (deliveryOrder.discountAmount || 0) / 1000.0,
                totalPrice: (() => {
                    const raw = deliveryOrder.totalPrice != null ? deliveryOrder.totalPrice : (deliveryOrder.totalDeliveryPrice ? deliveryOrder.totalDeliveryPrice / 1000.0 : 0);
                    return raw >= 5000 ? Number((raw / 1000.0).toFixed(3)) : Number(Number(raw).toFixed(3));
                })(),
            },
            tasks: formatted.tasks || [],
            details: formatted,
        });
    }

    return sanitizeErrorResponse(res, false, true);
});

/**
 * @desc   Get comprehensive financial analytics and stats for completed orders (Admin)
 *         Filters delivery orders vs business orders by date range.
 *         Calculates:
 *           - Total completed orders count
 *           - Total completed orders revenue / price (المبالغ الداخلة للشركة)
 *           - Total delivery fees (توتال أسعار التوصيل)
 *           - Drivers' / Representatives' share (إجمالي مستحقات المناديب)
 *           - Company net profit from delivery & overall (صافي ربح الشركة)
 * @route  GET /api/orders/admin/financial-stats
 * @route  GET /api/store/orders/admin/financial-stats
 * @query  startDate, endDate, date, month, year, orderCategory
 * @access Admin
 */
const getAdminOrderFinancialStats = asyncHandler(async (req, res) => {
    const { Tafgeet } = require('tafgeet-arabic');

    function getFilsAsText(fils) {
        if (!fils || fils <= 0) return 'صفر جنيه';
        const amountInKD = fils / 1000;
        try {
            return new Tafgeet(amountInKD, 'EGP').parse();
        } catch (e) {
            return `${amountInKD} جنيه`;
        }
    }

    function formatFinancialAmount(filsAmount) {
        const fils = Math.max(0, Math.round(filsAmount || 0));
        const kd = Number((fils / 1000).toFixed(3));
        return {
            kd: kd,
            fils: fils,
            text: getFilsAsText(fils),
        };
    }

    // Build date filter
    const dateFilter = {};
    const date = req.query.date ? String(req.query.date).trim() : null;
    const startDate = req.query.startDate ? String(req.query.startDate).trim() : null;
    const endDate = req.query.endDate ? String(req.query.endDate).trim() : null;
    const month = parseInt(req.query.month, 10);
    const year = parseInt(req.query.year, 10);
    const category = req.query.orderCategory ? String(req.query.orderCategory).trim().toLowerCase() : 'all';

    if (date) {
        const from = new Date(date);
        from.setHours(0, 0, 0, 0);
        const to = new Date(from);
        to.setDate(to.getDate() + 1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    } else if (startDate && endDate) {
        const from = new Date(startDate);
        from.setHours(0, 0, 0, 0);
        const to = new Date(endDate);
        to.setHours(23, 59, 59, 999);
        dateFilter.createdAt = { $gte: from, $lte: to };
    } else if (!isNaN(year) && !isNaN(month) && month >= 1 && month <= 12) {
        const from = new Date(year, month - 1, 1);
        const to = new Date(year, month, 1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    } else if (!isNaN(year)) {
        const from = new Date(year, 0, 1);
        const to = new Date(year + 1, 0, 1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    }

    const completedStatuses = ['completed', 'delivered', 'Completed', 'Delivered'];
    const matchStage = {
        status: { $in: completedStatuses },
        isBusinessOrder: { $ne: true },
        ...dateFilter,
    };

    const isAgent = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
    const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim();

    let governorate = req.query.governorate ? String(req.query.governorate).trim() : null;
    if (isAgent) {
        if (!agentGov) {
            matchStage._id = null; // Agent with no governorate gets empty stats
            governorate = null;
        } else {
            governorate = agentGov;
        }
    }

    if (governorate && governorate !== 'الكل' && governorate !== 'كل المحافظات' && governorate !== 'جميع المحافظات') {
        matchStage.$or = await buildGovernorateConditions(governorate);
    }

    const commissionCfg = await getCachedRepCommission().catch(() => ({
        deliveryRepCommissionPct: 100,
        passengerRepCommissionPct: 100,
        businessRepCommissionPct: 100,
    }));

    const deliveryRepCommissionPct = commissionCfg?.deliveryRepCommissionPct ?? 100;
    const passengerRepCommissionPct = commissionCfg?.passengerRepCommissionPct ?? 100;
    const businessRepCommissionPct = commissionCfg?.businessRepCommissionPct ?? 100;

    // Single-pass high performance MongoDB Aggregation Facet pipeline
    const aggResult = await Order.aggregate([
        { $match: matchStage },
        {
            $project: {
                isBusinessOrder: 1,
                orderCategory: 1,
                deliveryPriceFils: {
                    $let: {
                        vars: {
                            dp: { $ifNull: ['$totalDeliveryPrice', { $ifNull: ['$deliveryPrice', 0] }] }
                        },
                        in: {
                            $cond: [
                                { $gt: ['$$dp', 0] },
                                {
                                    $cond: [
                                        { $lt: ['$$dp', 5000] },
                                        { $round: [{ $multiply: ['$$dp', 1000] }] },
                                        { $round: ['$$dp'] }
                                    ]
                                },
                                0
                            ]
                        }
                    }
                },
                totalPriceFilsRaw: {
                    $cond: [
                        { $gt: ['$totalPrice', 0] },
                        {
                            $cond: [
                                { $lt: ['$totalPrice', 5000] },
                                { $round: [{ $multiply: ['$totalPrice', 1000] }] },
                                { $round: ['$totalPrice'] }
                            ]
                        },
                        0
                    ]
                }
            }
        },
        {
            $project: {
                isBusinessOrder: 1,
                orderCategory: 1,
                deliveryPriceFils: 1,
                totalPriceFils: {
                    $cond: [
                        { $gt: ['$totalPriceFilsRaw', 0] },
                        '$totalPriceFilsRaw',
                        '$deliveryPriceFils'
                    ]
                }
            }
        },
        {
            $facet: {
                delivery: [
                    { $match: { orderCategory: { $ne: 'passenger' } } },
                    {
                        $group: {
                            _id: null,
                            completedOrdersCount: { $sum: 1 },
                            totalOrdersAmountFils: { $sum: '$totalPriceFils' },
                            totalDeliveryFeesFils: { $sum: '$deliveryPriceFils' }
                        }
                    }
                ],
                passenger: [
                    { $match: { orderCategory: 'passenger' } },
                    {
                        $group: {
                            _id: null,
                            completedOrdersCount: { $sum: 1 },
                            totalOrdersAmountFils: { $sum: '$totalPriceFils' },
                            totalDeliveryFeesFils: { $sum: '$deliveryPriceFils' }
                        }
                    }
                ]
            }
        }
    ]);

    const facetData = aggResult[0] || {};
    const deliveryRaw = (facetData.delivery && facetData.delivery[0]) || { completedOrdersCount: 0, totalOrdersAmountFils: 0, totalDeliveryFeesFils: 0 };
    const passengerRaw = (facetData.passenger && facetData.passenger[0]) || { completedOrdersCount: 0, totalOrdersAmountFils: 0, totalDeliveryFeesFils: 0 };

    // ── Delivery Breakdown ──
    const delCount = deliveryRaw.completedOrdersCount || 0;
    const delOrdersAmountFils = deliveryRaw.totalOrdersAmountFils || 0;
    const delDeliveryFeesFils = deliveryRaw.totalDeliveryFeesFils || 0;
    const delDriversShareFils = Math.round((delDeliveryFeesFils * deliveryRepCommissionPct) / 100);
    const delCompanyNetProfitFils = delDeliveryFeesFils - delDriversShareFils;

    const deliveryFormatted = {
        completedOrdersCount: delCount,
        commissionPct: deliveryRepCommissionPct,
        totalOrdersAmount: formatFinancialAmount(delOrdersAmountFils),
        totalDeliveryFees: formatFinancialAmount(delDeliveryFeesFils),
        driversShare: formatFinancialAmount(delDriversShareFils),
        companyNetProfit: formatFinancialAmount(delCompanyNetProfitFils),
    };

    // ── Passenger Breakdown ──
    const passCount = passengerRaw.completedOrdersCount || 0;
    const passOrdersAmountFils = passengerRaw.totalOrdersAmountFils || 0;
    const passDeliveryFeesFils = passengerRaw.totalDeliveryFeesFils || 0;
    const passDriversShareFils = Math.round((passDeliveryFeesFils * passengerRepCommissionPct) / 100);
    const passCompanyNetProfitFils = passDeliveryFeesFils - passDriversShareFils;

    const passengerFormatted = {
        completedOrdersCount: passCount,
        commissionPct: passengerRepCommissionPct,
        totalOrdersAmount: formatFinancialAmount(passOrdersAmountFils),
        totalDeliveryFees: formatFinancialAmount(passDeliveryFeesFils),
        driversShare: formatFinancialAmount(passDriversShareFils),
        companyNetProfit: formatFinancialAmount(passCompanyNetProfitFils),
    };

    const businessFormatted = {
        completedOrdersCount: 0,
        commissionPct: deliveryRepCommissionPct,
        totalOrdersAmount: formatFinancialAmount(0),
        totalDeliveryFees: formatFinancialAmount(0),
        driversShare: formatFinancialAmount(0),
        companyNetProfit: formatFinancialAmount(0),
    };

    const totalOrdersCount = delCount + passCount;
    const totalOrdersAmountFils = delOrdersAmountFils + passOrdersAmountFils;
    const totalDeliveryFeesFils = delDeliveryFeesFils + passDeliveryFeesFils;
    const totalDriversShareFils = delDriversShareFils + passDriversShareFils;
    const totalCompanyNetProfitFils = delCompanyNetProfitFils + passCompanyNetProfitFils;

    const totalFormatted = {
        completedOrdersCount: totalOrdersCount,
        totalCompletedOrdersCount: totalOrdersCount,
        totalOrdersAmount: formatFinancialAmount(totalOrdersAmountFils),
        totalDeliveryFees: formatFinancialAmount(totalDeliveryFeesFils),
        driversShare: formatFinancialAmount(totalDriversShareFils),
        totalDriversShare: formatFinancialAmount(totalDriversShareFils),
        companyNetProfit: formatFinancialAmount(totalCompanyNetProfitFils),
        totalCompanyNetProfit: formatFinancialAmount(totalCompanyNetProfitFils),
    };

    return res.status(200).json({
        success: true,
        filter: {
            date: date || null,
            startDate: startDate || null,
            endDate: endDate || null,
            month: isNaN(month) ? null : month,
            year: isNaN(year) ? null : year,
            governorate: (governorate && governorate !== 'الكل' && governorate !== 'كل المحافظات' && governorate !== 'جميع المحافظات') ? governorate : null,
            deliveryRepCommissionPct,
            passengerRepCommissionPct,
        },
        delivery: deliveryFormatted,
        passenger: passengerFormatted,
        business: businessFormatted,
        total: totalFormatted,
    });
});

/**
 * GET /api/orders/active
 * جلب الطلبات النشطة للعميل الحالي (waiting / accepted / delivering / ...)
 * وفحص إمكانية إنشاء طلب جديد (الحد الأقصى 2)
 */
const getActiveOrders = asyncHandler(async (req, res) => {
    const userId = (req.user?.id || req.user?._id || '').toString().trim();
    if (!userId) {
        return res.status(401).json({ message: 'User not authenticated' });
    }

    const MAX_ALLOWED = 2;
    const activeStatuses = [
        'waiting',
        'accepted',
        'delivering',
        'confirmed',
        'processing',
        'shipped',
        'pending',
    ];

    const commissionCfg = await getCachedRepCommission().catch(() => null);
    const mongoose = require('mongoose');
    const userObjId = mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : null;

    const orders = await Order.collection.find({
        $or: [
            { clientId: String(userId) },
            ...(userObjId ? [{ clientId: userObjId }] : []),
            { userId: String(userId) },
            ...(userObjId ? [{ userId: userObjId }] : []),
        ],
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' },
        status: { $in: activeStatuses },
    })
        .sort({ createdAt: -1, orderId: -1 })
        .toArray();

    const allFormatted = [];
    const seenKeys = new Set();

    for (const doc of orders) {
        const mongoId = doc._id ? doc._id.toString() : '';
        const ordId = doc.orderId != null ? String(doc.orderId) : '';

        if (
            (mongoId && seenKeys.has(`mongo_${mongoId}`)) ||
            (ordId && seenKeys.has(`ord_${ordId}`))
        ) {
            continue;
        }

        if (mongoId) seenKeys.add(`mongo_${mongoId}`);
        if (ordId) seenKeys.add(`ord_${ordId}`);

        const formatted = formatOrder(req, doc, commissionCfg);
        if (formatted) {
            formatted.isBusinessOrder = false;
            formatted.orderCategory = doc.orderCategory || formatted.orderCategory || 'delivery';
            allFormatted.push(formatted);
        }
    }

    let enrichedOrders = await enrichOrdersWithRepData(req, allFormatted);
    enrichedOrders = await enrichOrdersWithClientData(req, enrichedOrders);
    enrichedOrders = await enrichOrdersWithVehicleData(req, enrichedOrders);
    enrichedOrders = await enrichOrdersWithDeliveryPhotos(req, enrichedOrders);

    enrichedOrders.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    const activeOrders = enrichedOrders.map((order) => {
        let fromLatitude = 0;
        let fromLongitude = 0;
        let toLatitude = 0;
        let toLongitude = 0;

        if (Array.isArray(order.tasks) && order.tasks.length > 0) {
            const firstTask = order.tasks[0];
            fromLatitude = Number(firstTask.fromLatitude) || 0;
            fromLongitude = Number(firstTask.fromLongitude) || 0;
            toLatitude = Number(firstTask.toLatitude) || 0;
            toLongitude = Number(firstTask.toLongitude) || 0;
        }

        return {
            ...order,
            id: (order.orderId || order._id || '').toString(),
            _id: (order._id || order.orderId || '').toString(),
            orderId: (order.orderId || order._id || '').toString(),
            isBusinessOrder: false,
            orderCategory: order.orderCategory || 'delivery',
            fromLatitude,
            fromLongitude,
            toLatitude,
            toLongitude,
            destinationsData: order.destinationsData || (order.tasks && order.tasks[0] ? order.tasks[0].destinationsData : null),
            allLocationsInOrder: order.allLocationsInOrder || (order.tasks && order.tasks[0] ? order.tasks[0].allLocationsInOrder : null),
        };
    });

    const activeCount = activeOrders.length;
    const canCreateNew = activeCount < MAX_ALLOWED;

    return res.status(200).json({
        activeOrders: activeOrders.slice(0, MAX_ALLOWED),
        canCreateNew,
        maxAllowed: MAX_ALLOWED,
        activeCount,
    });
});

module.exports = {
    listOrders,
    listOrdersByUserId,
    listOrdersByRepresentativeId,
    getRepActiveOrder,
    listWaitingOrders,
    createOrder,
    getOrderById,
    updateOrderStatus,
    getOrderStatus,
    cancelOrder,
    getOrderRoute,
    acceptOrder,
    releaseOrder,
    confirmArrival,
    markClientDelayed,
    searchOrderByNumber,
    getAdminOrderFinancialStats,
    enrichOrdersWithDeliveryPhotos,
    enrichOrdersWithVehicleData,
    formatOrder,
    getActiveOrders,
};



