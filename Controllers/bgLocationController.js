/**
 * bgLocationController.js — location sharing while the rep's app is CLOSED /
 * in background (Android foreground service).
 *
 * Contract (cost & safety):
 *  • Location only — this path NEVER calls Google Routes (no reroute). Routes
 *    are recalculated once, by the foreground app, when the rep opens it again.
 *  • Authenticated with a scoped token (utils/locationToken) bound to one
 *    order + one rep; the order id comes from the TOKEN, never from the body,
 *    so a client cannot push locations into someone else's order.
 *  • When the order is no longer active/assigned → 410 { stop: true } and the
 *    device stops its service by itself.
 */

const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const { Order } = require('../middlewares/Order');
const { REP_ACTIVE_ORDER_STATUSES } = require('../constants/orderTypes');
const { issueLocationToken, verifyLocationToken } = require('../utils/locationToken');
const { processLocationUpdate } = require('../services/trackingService');
const logger = require('../utils/logger');

const ACTIVE_SET = new Set(REP_ACTIVE_ORDER_STATUSES);

// ── Short per-instance cache of "is this order still the rep's active order" ──
// A background device posts every ~10s; without this every post is a Mongo read.
const ORDER_CHECK_TTL_MS = 30 * 1000;
const ORDER_CHECK_MAX = 20000;
const _orderCheckCache = new Map(); // oid -> { ok, repId, numericId, ts }

async function _checkOrder(orderMongoId, repId) {
    const now = Date.now();
    const hit = _orderCheckCache.get(orderMongoId);
    if (hit && now - hit.ts < ORDER_CHECK_TTL_MS) {
        return hit.ok && hit.repId === repId ? hit : null;
    }
    if (!mongoose.isValidObjectId(orderMongoId)) return null;
    const o = await Order.findById(orderMongoId).select('status representativeId orderId').lean();
    const entry = {
        ok: !!o && ACTIVE_SET.has(String(o.status)),
        repId: o ? String(o.representativeId || '') : '',
        numericId: o?.orderId != null ? String(o.orderId) : null,
        ts: now,
    };
    if (_orderCheckCache.size >= ORDER_CHECK_MAX) {
        // drop the oldest entry (Map keeps insertion order)
        _orderCheckCache.delete(_orderCheckCache.keys().next().value);
    }
    _orderCheckCache.set(orderMongoId, entry);
    return entry.ok && entry.repId === repId ? entry : null;
}

function _extractBearer(req) {
    const h = req.headers.authorization || req.headers.Authorization || '';
    const raw = String(h).trim();
    return raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : raw;
}

/**
 * Middleware: authenticate the scoped location token and expose req.user
 * (so the per-driver rate limiter keys on the rep id, not the IP).
 */
function requireLocationToken(req, res, next) {
    const claims = verifyLocationToken(_extractBearer(req));
    if (!claims) {
        return res.status(401).json({ success: false, stop: true, message: 'Invalid location token' });
    }
    req.user = { id: claims.repId, scope: 'bg_location' };
    req.locationClaims = claims;
    return next();
}

/**
 * POST /api/driver/location/bg-token   (normal access token)
 * Body: { orderId }  (numeric or Mongo id)
 */
const issueBgLocationToken = asyncHandler(async (req, res) => {
    const repId = req.user?.id?.toString();
    const rawId = String(req.body?.orderId ?? '').trim();
    if (!repId || !rawId) {
        return res.status(400).json({ success: false, message: 'orderId is required' });
    }

    const or = [];
    if (mongoose.isValidObjectId(rawId)) or.push({ _id: rawId });
    if (/^\d+$/.test(rawId)) or.push({ orderId: Number(rawId) });
    if (or.length === 0) {
        return res.status(400).json({ success: false, message: 'Invalid orderId' });
    }

    const order = await Order.findOne({ $or: or }).select('_id orderId status representativeId').lean();
    if (!order || String(order.representativeId || '') !== repId || !ACTIVE_SET.has(String(order.status))) {
        // Same answer for "not found" and "not yours" (no enumeration).
        return res.status(404).json({ success: false, message: 'Active order not found' });
    }

    const { token, expiresAt } = issueLocationToken({ repId, orderMongoId: String(order._id) });
    return res.status(200).json({
        success: true,
        token,
        expiresAt,
        orderMongoId: String(order._id),
        orderNumericId: order.orderId ?? null,
    });
});

/**
 * POST /api/driver/location/bg   (scoped location token)
 * Body: { lat, lng, heading?, speed? }
 */
const postBgLocation = asyncHandler(async (req, res) => {
    const { repId, orderMongoId } = req.locationClaims;

    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return res.status(400).json({ success: false, message: 'Invalid coordinates' });
    }
    const heading = Number.isFinite(Number(req.body?.heading)) ? Number(req.body.heading) : null;
    const speed = Number.isFinite(Number(req.body?.speed)) ? Math.max(0, Number(req.body.speed)) : null;

    const check = await _checkOrder(orderMongoId, repId);
    if (!check) {
        // Order finished / cancelled / released / reassigned → device stops its service.
        return res.status(410).json({ success: false, stop: true, message: 'Order is no longer active' });
    }

    const io = req.app.get('io');
    if (!io) return res.status(200).json({ success: true, broadcasted: false });

    // Reuse the socket hot path (Redis last-location + throttled broadcast to the
    // customer rooms) with a minimal socket-like shim. No reroute happens here.
    const shim = {
        user: { id: repId },
        emit: () => {},
        leave: () => {},
        server: io,
    };
    let result = { broadcasted: false };
    try {
        result = await processLocationUpdate(shim, io.of('/tracking'), {
            tripId: check.numericId || orderMongoId,
            lat,
            lng,
            heading: heading != null && heading >= 0 && heading <= 360 ? heading : null,
            speed,
        });
    } catch (err) {
        logger.warn(`[BgLocation] broadcast failed for rep ${repId}: ${err.message}`);
    }

    return res.status(200).json({ success: true, broadcasted: !!result?.broadcasted });
});

module.exports = { requireLocationToken, issueBgLocationToken, postBgLocation };
