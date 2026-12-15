/**
 * orderPickupCoords.js
 * Shared, dependency-free helpers to resolve an order's pickup coordinates and
 * the GeoJSON point used by the 2dsphere index (Order.pickupGeo).
 * Used by the Order model (pre-validate hook) and orderController.
 */

function extractTaskPickupCoords(task) {
    if (!task) return null;
    let lat = task.fromLatitude ?? task.pickupLocation?.lat ?? task.pickupLocation?.latitude ?? task.pickupLatitude ?? task.pickupLat ?? task.latitude ?? task.lat;
    let lng = task.fromLongitude ?? task.pickupLocation?.lng ?? task.pickupLocation?.longitude ?? task.pickupLongitude ?? task.pickupLng ?? task.longitude ?? task.lng;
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

/**
 * Resilient pickup-coords extractor for an entire Order document.
 * Tries: tasks[0] → allLocationsInOrder (first PICKUP stop) → root order fields.
 * This ensures multi-destination orders (which may lack tasks lat/lng) still
 * appear in the representative's dashboard radius filter.
 */
function extractOrderPickupCoords(order) {
    if (!order) return null;
    // 1. Try task-based coords
    const firstTask = order.tasks && order.tasks[0];
    const fromTask = extractTaskPickupCoords(firstTask);
    if (fromTask) return fromTask;

    // 2. Try allLocationsInOrder — first stop with isFrom === true
    if (Array.isArray(order.allLocationsInOrder)) {
        const pickupLoc = order.allLocationsInOrder.find(l => l && l.isFrom === true);
        if (pickupLoc) {
            let lat = pickupLoc.lat ?? pickupLoc.latitude ?? pickupLoc.fromLatitude;
            let lng = pickupLoc.lng ?? pickupLoc.longitude ?? pickupLoc.fromLongitude;
            if (lat == null && pickupLoc.latLng) {
                lat = pickupLoc.latLng.lat ?? pickupLoc.latLng.latitude;
                lng = pickupLoc.latLng.lng ?? pickupLoc.latLng.longitude;
            }
            if (lat == null && pickupLoc.location) {
                lat = pickupLoc.location.lat ?? pickupLoc.location.latitude;
                lng = pickupLoc.location.lng ?? pickupLoc.location.longitude;
                if (Array.isArray(pickupLoc.location.coordinates) && pickupLoc.location.coordinates.length >= 2) {
                    lng = pickupLoc.location.coordinates[0];
                    lat = pickupLoc.location.coordinates[1];
                }
            }
            if (lat != null && lng != null) {
                const pLat = parseFloat(lat);
                const pLng = parseFloat(lng);
                if (!isNaN(pLat) && !isNaN(pLng) && Math.abs(pLat) > 1.0 && Math.abs(pLng) > 1.0) {
                    return { lat: pLat, lng: pLng };
                }
            }
        }
    }

    // 3. Root-level order fields (single-stop fallback)
    const rootLat = order.fromLatitude ?? order.pickupLocation?.lat ?? order.pickupLocation?.latitude ?? order.latitude;
    const rootLng = order.fromLongitude ?? order.pickupLocation?.lng ?? order.pickupLocation?.longitude ?? order.longitude;
    if (rootLat != null && rootLng != null) {
        const pLat = parseFloat(rootLat);
        const pLng = parseFloat(rootLng);
        if (!isNaN(pLat) && !isNaN(pLng) && Math.abs(pLat) > 1.0 && Math.abs(pLng) > 1.0) {
            return { lat: pLat, lng: pLng };
        }
    }
    return null;
}

/**
 * GeoJSON Point for the 2dsphere index, or null when coords are missing/invalid.
 * Strict range check: an out-of-range point would make MongoDB reject the whole
 * write ("Can't extract geo keys"), so invalid coords are simply not indexed.
 */
function buildPickupGeo(order) {
    const c = extractOrderPickupCoords(order);
    if (!c) return null;
    const { lat, lng } = c;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { type: 'Point', coordinates: [lng, lat] };
}

module.exports = { extractTaskPickupCoords, extractOrderPickupCoords, buildPickupGeo };
