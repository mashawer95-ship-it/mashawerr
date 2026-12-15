/**
 * tripAssignmentGuard.js — "is this user the rep currently assigned to this
 * order/trip?" with a short in-process cache.
 *
 * Before: any authenticated socket could emit updateDriverLocation / endTrip /
 * requestReroute with ANY tripId → fake rep positions on a customer's map,
 * killing another order's live tracking, or burning Google Routes quota.
 *
 * Rule:
 *  • tripId resolves to an Order → only its current representativeId passes.
 *  • tripId is not an order (standalone Trip) → allowed (legacy behaviour).
 *
 * Cost: positive results cached 30s, negative 5s (a fresh accept is never
 * blocked for long); bounded map size.
 */

const mongoose = require('mongoose');
const { resolveOrderIds } = require('./orderIdResolver');

const POS_TTL_MS = 30 * 1000;
const NEG_TTL_MS = 5 * 1000;
const MAX_ENTRIES = 50000;
const _cache = new Map(); // `${userId}|${tripKey}` -> { ok, ts }

function _getOrderModel() {
    return mongoose.models.Order || require('../middlewares/Order').Order;
}

/**
 * @param {string} userId
 * @param {string} tripId
 * @param {{ mongoId?: string|null }} [idInfo] optional pre-resolved ids
 * @returns {Promise<boolean>}
 */
async function isCallerAssignedToTrip(userId, tripId, idInfo = null) {
    if (!userId || tripId == null) return false;
    const uid = String(userId);
    const info = idInfo || (await resolveOrderIds(tripId));
    const mongoId = info?.mongoId ? String(info.mongoId) : null;
    const key = `${uid}|${mongoId || String(tripId)}`;

    const now = Date.now();
    const hit = _cache.get(key);
    if (hit && now - hit.ts < (hit.ok ? POS_TTL_MS : NEG_TTL_MS)) return hit.ok;

    let ok = true; // not an order → legacy behaviour
    if (mongoId && mongoose.isValidObjectId(mongoId)) {
        try {
            const order = await _getOrderModel().findById(mongoId).select('representativeId').lean();
            if (order) ok = String(order.representativeId || '') === uid;
        } catch (_) {
            ok = true; // DB hiccup must not freeze live tracking; not cached long
            return ok;
        }
    }

    if (_cache.size >= MAX_ENTRIES) _cache.delete(_cache.keys().next().value);
    _cache.set(key, { ok, ts: now });
    return ok;
}

module.exports = { isCallerAssignedToTrip };
