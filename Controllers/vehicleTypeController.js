const asyncHandler = require('express-async-handler');
const {
    VehicleType,
    validateCreateVehicleType,
    validateUpdateVehicleType,
    validateCalculatePrice,
} = require('../middlewares/VehicleType');
const { kdToFils, filsToKd, filsToArabicName } = require('../middlewares/Pricing');
const { calculateRouteCached } = require('../services/googleRoutesService');

function normalizeEgpInput(value, defaultValue = 0) {
    if (value === undefined || value === null || value === '') return defaultValue;
    const n = Number(value);
    if (isNaN(n) || n < 0) return defaultValue;
    // إذا أرسل المستخدم قيمة قديمة بالفلس (أكبر من أو تساوي 500)، يتم تحويلها تلقائياً إلى جنيه
    if (n >= 500) {
        return Number((n / 1000).toFixed(4));
    }
    return Number(n.toFixed(4));
}

function normalizeMeterPrice(value, defaultValue = 0) {
    if (value === undefined || value === null || value === '') return defaultValue;
    const n = Number(value);
    if (isNaN(n) || n < 0) return defaultValue;
    // إذا أدخل المستخدم سعر الكيلومتر (مثلاً 5 أو 7 أو 10 ج.م للكيلو) وهو >= 1، يتم تحويله لسعر المتر (قسمة على 1000)
    if (n >= 1) {
        return Number((n / 1000).toFixed(6));
    }
    return Number(n.toFixed(6));
}

function parseBoolean(val, defaultVal = false) {
    if (val === undefined || val === null || val === '') return defaultVal;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') return val.toLowerCase() === 'true' || val === '1';
    return Boolean(val);
}

function vehicleTypeToResponse(vt) {
    const baseFare = Number((vt.baseFare || 0).toFixed(2));
    const pricePerMeter = Number((vt.pricePerMeter || 0).toFixed(6));
    const pricePerKm = Number((pricePerMeter * 1000).toFixed(2));
    const minFare = Number((vt.minFare || 0).toFixed(2));
    const iconKey = vt.icon_key || vt.iconKey || 'sedan';
    const isLadiesOnly = Boolean(vt.is_ladies_only);
    
    return {
        _id: vt._id,
        name_ar: vt.name_ar,
        name_en: vt.name_en,
        image: vt.image,
        icon_key: iconKey,
        iconKey: iconKey,
        category: vt.category || 'both',
        isActive: vt.isActive,
        is_ladies_only: isLadiesOnly,
        isLadiesOnly: isLadiesOnly,
        baseFare,
        baseFare_name_ar: `${baseFare} ج.م`,
        pricePerMeter,
        pricePerKm,
        pricePerMeter_name_ar: `سعر الكيلو: ${pricePerKm} ج.م (سعر المتر: ${pricePerMeter} ج.م)`,
        minFare,
        minFare_name_ar: `${minFare} ج.م`,
        surgeMultiplier: vt.surgeMultiplier || 1,
        createdAt: vt.createdAt,
        updatedAt: vt.updatedAt,
    };
}

/**
 * @description Create a new vehicle type
 * @route POST /api/vehicle-types
 * @access Private (Admin)
 */
const createVehicleType = asyncHandler(async (req, res) => {
    if (req.file) {
        req.body.image = req.file.path;
    }

    const { error, value } = validateCreateVehicleType(req.body);
    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const {
        name_ar,
        name_en,
        icon_key,
        iconKey,
        baseFare = 0,
        pricePerMeter = 0,
        minFare = 0,
        surgeMultiplier = 1,
        category = 'both',
        isActive = true,
        is_ladies_only,
        isLadiesOnly,
    } = value;

    const ladiesOnlyVal = is_ladies_only !== undefined ? is_ladies_only : isLadiesOnly;

    const vehicleType = await VehicleType.create({
        name_ar,
        name_en: name_en || undefined,
        image: (value.image && value.image.trim()) ? value.image.trim() : ((req.body.image && req.body.image.trim()) ? req.body.image.trim() : undefined),
        icon_key: icon_key || iconKey || 'sedan',
        baseFare: normalizeEgpInput(baseFare, 0),
        pricePerMeter: normalizeMeterPrice(pricePerMeter, 0),
        minFare: normalizeEgpInput(minFare, 0),
        surgeMultiplier: surgeMultiplier !== undefined ? Number(surgeMultiplier) : 1,
        category: category || 'both',
        isActive: isActive !== undefined ? Boolean(isActive) : true,
        is_ladies_only: parseBoolean(ladiesOnlyVal, false),
    });

    return res.status(201).json({
        message: 'Vehicle type created successfully',
        vehicleType: vehicleTypeToResponse(vehicleType),
    });
});

/**
 * @description Update a vehicle type
 * @route PUT /api/vehicle-types/:id
 * @access Private (Admin)
 */
const updateVehicleType = asyncHandler(async (req, res) => {
    if (req.file) {
        req.body.image = req.file.path;
    }

    const { error, value } = validateUpdateVehicleType(req.body);
    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const vehicleType = await VehicleType.findById(req.params.id);
    if (!vehicleType) {
        return res.status(404).json({ message: 'Vehicle type not found' });
    }

    const {
        name_ar,
        name_en,
        icon_key,
        iconKey,
        baseFare,
        pricePerMeter,
        minFare,
        surgeMultiplier,
        category,
        isActive,
        is_ladies_only,
        isLadiesOnly,
    } = value;

    if (name_ar !== undefined) vehicleType.name_ar = name_ar;
    if (name_en !== undefined) vehicleType.name_en = name_en;
    if (icon_key !== undefined || iconKey !== undefined) vehicleType.icon_key = icon_key || iconKey;
    if (value.image !== undefined) vehicleType.image = (value.image && value.image.trim()) ? value.image.trim() : null;
    if (baseFare !== undefined) vehicleType.baseFare = normalizeEgpInput(baseFare, vehicleType.baseFare);
    if (pricePerMeter !== undefined) vehicleType.pricePerMeter = normalizeMeterPrice(pricePerMeter, vehicleType.pricePerMeter);
    if (minFare !== undefined) vehicleType.minFare = normalizeEgpInput(minFare, vehicleType.minFare);
    if (surgeMultiplier !== undefined) vehicleType.surgeMultiplier = Number(surgeMultiplier);
    if (category !== undefined) vehicleType.category = category;
    if (isActive !== undefined) vehicleType.isActive = Boolean(isActive);
    
    const ladiesOnlyVal = is_ladies_only !== undefined ? is_ladies_only : isLadiesOnly;
    if (ladiesOnlyVal !== undefined) {
        vehicleType.is_ladies_only = parseBoolean(ladiesOnlyVal, vehicleType.is_ladies_only);
    }

    await vehicleType.save();

    return res.status(200).json({
        message: 'Vehicle type updated successfully',
        vehicleType: vehicleTypeToResponse(vehicleType),
    });
});

/** Default Delivery Vehicle Types seed list */
const DEFAULT_DELIVERY_TYPES = [
    { name_ar: 'ملاكي', category: 'delivery', icon_key: 'sedan' },
    { name_ar: 'موتوسيكل', category: 'delivery', icon_key: 'motorcycle' },
    { name_ar: 'هاف لوري صغير', category: 'delivery', icon_key: 'pickup' },
    { name_ar: 'هاف لوري كبير', category: 'delivery', icon_key: 'truck' },
    { name_ar: 'فان بضائع', category: 'delivery', icon_key: 'van' },
];

/**
 * @description Get all vehicle types (filtered by active status)
 * @route GET /api/vehicle-types
 * @access Public / Private (JWT)
 */
const getVehicleTypes = asyncHandler(async (req, res) => {
    // Optionally filter by isActive if requested, else return all
    const filter = {};
    if (req.query.active === 'true') filter.isActive = true;
    if (req.query.category) {
        const cat = String(req.query.category).toLowerCase().trim();
        if (cat === 'delivery' || cat === 'purchase') {
            filter.$and = [
                {
                    $or: [
                        { category: { $in: ['delivery', 'both'] } },
                        { category: { $exists: false } },
                        { category: null },
                    ],
                },
                { category: { $ne: 'passenger' } },
            ];
        } else if (cat === 'passenger') {
            filter.category = { $in: ['passenger', 'both'] };
        } else if (cat !== 'all') {
            filter.category = cat;
        }
    }

    const rawDbList = await VehicleType.find(filter).sort({ createdAt: -1 });
    const vehicleTypesList = rawDbList.map(vehicleTypeToResponse);

    return res.status(200).json(vehicleTypesList);
});



/**
 * @description Delete a vehicle type
 * @route DELETE /api/vehicle-types/:id
 * @access Private (Admin)
 */
const deleteVehicleType = asyncHandler(async (req, res) => {
    const vehicleType = await VehicleType.findById(req.params.id);
    if (!vehicleType) {
        return res.status(404).json({ message: 'Vehicle type not found' });
    }

    await vehicleType.deleteOne();

    return res.status(200).json({ message: 'Vehicle type deleted successfully' });
});

/**
 * @description Calculate ride prices based on distance for all active vehicle types
 * @route POST /api/vehicle-types/calculate-price
 * @access Public / Private (JWT)
 */
const calculateVehiclePrices = asyncHandler(async (req, res) => {
    const { error } = validateCalculatePrice(req.body);
    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    const { locations, tasks } = req.body;
    
    // 1. Calculate Route from Google Routes API
    let distance_meters = 0;
    let durationSeconds = 0;
    let encodedPolyline = null;
    let legPolylines = [];
    let numberOfTasks = 1;

    // Why this shape (was: sequential calls, a failed task leg silently priced as 0 m,
    // any Google hiccup → 400 → the client's price card showed an error and needed
    // a manual retry):
    //  • per-task distances and the display polyline run in PARALLEL;
    //  • routes come from calculateRouteCached (Redis + in-flight coalescing + one
    //    transient retry + hard timeout);
    //  • a failed task leg is NEVER priced as 0 — we answer 503 (retryable) instead
    //    of under-pricing;
    //  • the polyline is display-only when tasks give the distance: its failure no
    //    longer fails pricing.
    const routeFailed = (err) => {
        console.error('Error calculating route in calculateVehiclePrices:', err?.message || err);
        if (/No route returned|Google Routes API 400/.test(String(err?.message || ''))) {
            // Not transient: the points themselves can't be routed — retrying won't help.
            return res.status(422).json({ message: 'تعذر حساب مسار بين هذه النقاط، يرجى تعديل المواقع', retryable: false });
        }
        res.set('Retry-After', '1');
        return res.status(503).json({ message: 'Route service temporarily unavailable, please retry', retryable: true });
    };

    const buildWaypointsFromTasks = () => {
        const waypoints = [];
        tasks.forEach((task) => {
            if (task.fromLatitude && task.fromLongitude) {
                const lastWp = waypoints[waypoints.length - 1];
                if (!lastWp || lastWp.lat !== task.fromLatitude || lastWp.lng !== task.fromLongitude) {
                    waypoints.push({ lat: task.fromLatitude, lng: task.fromLongitude });
                }
            }
            if (task.toLatitude && task.toLongitude) {
                const lastWp = waypoints[waypoints.length - 1];
                if (!lastWp || lastWp.lat !== task.toLatitude || lastWp.lng !== task.toLongitude) {
                    waypoints.push({ lat: task.toLatitude, lng: task.toLongitude });
                }
            }
        });
        return waypoints;
    };

    if (tasks && tasks.length > 0) {
        numberOfTasks = tasks.length;

        const taskPromise = Promise.all(tasks.map(async (task) => {
            if (task.fromLatitude && task.fromLongitude && task.toLatitude && task.toLongitude) {
                const tRoute = await calculateRouteCached(
                    { lat: task.fromLatitude, lng: task.fromLongitude },
                    { lat: task.toLatitude, lng: task.toLongitude },
                    {}
                );
                return tRoute?.distanceMeters || 0;
            }
            return 0;
        }));

        // Use 'locations' for the visual route polyline if provided, to avoid zigzag routes
        const pts = (locations && locations.length >= 2) ? locations : buildWaypointsFromTasks();
        const polyPromise = pts.length >= 2
            ? calculateRouteCached(pts[0], pts[pts.length - 1], { intermediates: pts.slice(1, -1) })
                .catch((e) => {
                    console.error('Display polyline failed in calculateVehiclePrices (pricing continues):', e.message);
                    return null;
                })
            : Promise.resolve(null);

        let taskDistances;
        try {
            [taskDistances] = await Promise.all([taskPromise, polyPromise]);
        } catch (err) {
            return routeFailed(err);
        }
        distance_meters = taskDistances.reduce((a, b) => a + b, 0);

        const routeData = await polyPromise;
        if (routeData) {
            durationSeconds = routeData.durationSeconds || 0;
            encodedPolyline = routeData.encodedPolyline || null;
            legPolylines = routeData.legPolylines || [];
        }
    } else if (locations && locations.length >= 2) {
        try {
            const routeData = await calculateRouteCached(
                locations[0], locations[locations.length - 1], { intermediates: locations.slice(1, -1) }
            );
            if (routeData) {
                distance_meters = routeData.distanceMeters || 0;
                durationSeconds = routeData.durationSeconds || 0;
                encodedPolyline = routeData.encodedPolyline || null;
                legPolylines = routeData.legPolylines || [];
            }
        } catch (err) {
            return routeFailed(err);
        }
    } else {
        return res.status(400).json({ message: 'At least two locations or one task are required' });
    }

    // 2. Only calculate for active vehicle types (filtered by category if provided)
    const filter = { isActive: true };
    const rawCat = req.body.category || req.query.category || req.body.orderCategory;
    if (rawCat) {
        const cat = String(rawCat).toLowerCase().trim();
        if (cat === 'delivery' || cat === 'purchase') {
            filter.$and = [
                {
                    $or: [
                        { category: { $in: ['delivery', 'both'] } },
                        { category: { $exists: false } },
                        { category: null },
                    ],
                },
                { category: { $ne: 'passenger' } },
            ];
        } else if (cat === 'passenger') {
            filter.category = { $in: ['passenger', 'both'] };
        } else if (cat !== 'all') {
            filter.category = cat;
        }
    }

    let vehicleTypes = await VehicleType.find(filter).sort({ createdAt: -1 });

    // Fallback safety: If passenger category was requested but no vehicle matched,
    // fallback to any active vehicle configured for passenger or both
    if (rawCat && String(rawCat).toLowerCase().trim() === 'passenger' && vehicleTypes.length === 0) {
        vehicleTypes = await VehicleType.find({
            isActive: true,
            category: { $in: ['passenger', 'both'] },
        }).sort({ createdAt: -1 });
        if (vehicleTypes.length === 0) {
            vehicleTypes = await VehicleType.find({ isActive: true }).sort({ createdAt: -1 });
        }
    }

    const results = vehicleTypes.map((vt) => {
        // Base fare + distance * price per meter (in Egyptian Pounds)
        let totalPriceEGP = (vt.baseFare * numberOfTasks) + (distance_meters * vt.pricePerMeter);
        
        // Ensure minimum fare (at least 5 EGP)
        const minFareFloor = Math.max(5, vt.minFare || 0);
        if (totalPriceEGP < minFareFloor) {
            totalPriceEGP = minFareFloor;
        }

        // Apply surge multiplier
        totalPriceEGP = totalPriceEGP * vt.surgeMultiplier;

        const priceFils = kdToFils(totalPriceEGP);

        return {
            vehicleType: vehicleTypeToResponse(vt),
            price: priceFils,
            price_egp: Number(totalPriceEGP.toFixed(2)),
            name_ar: `${Number(totalPriceEGP.toFixed(2))} ج.م`,
        };
    });

    return res.status(200).json({
        distanceMeters: distance_meters,
        durationSeconds,
        encodedPolyline,
        legPolylines,
        results,
    });
});

module.exports = {
    createVehicleType,
    updateVehicleType,
    getVehicleTypes,
    deleteVehicleType,
    calculateVehiclePrices,
};
