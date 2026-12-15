// Mashawerr API Server Entrypoint - Password Reset & Email Verification Flow v2.0
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const os = require('os');
const https = require('https');
const http = require('http');
const path = require('path');
const { Server: SocketIOServer } = require('socket.io');
const { connectToDB, isDbReady } = require('./config/db');
const { notFound, errorHandler } = require('./middlewares/errors');
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./config/swagger');
const { getRedisClient } = require('./config/redis');
const { registerRideSocket } = require('./sockets/rideSocket');
const { registerTrackingSocket } = require('./sockets/trackingSocket');
const { registerChatSocket } = require('./sockets/chatSocket');
const { registerHrSocket } = require('./sockets/hrSocket');
const { socketAuthMiddleware } = require('./middlewares/socketAuth');
const logger = require('./utils/logger');
const requestId = require('./middlewares/requestId');

// ── Global Process Error Handlers ──────────────────────────────────────────
process.on('uncaughtException', (err) => {
    logger.error(`[UNCAUGHT_EXCEPTION] ${err.message}`, { stack: err.stack });
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error(`[UNHANDLED_REJECTION] ${reason?.message || reason}`, {
        stack: reason?.stack || 'No stack trace available',
    });
});

const app = express();
const isDev = process.env.NODE_ENV !== 'production';

// ── Behind Render / load balancer: trust the first proxy so req.ip is the real
//    client IP (required for correct per-IP rate limiting).
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);

// ── Attach Request Correlation ID ───────────────────────────────────────────
app.use(requestId);

// ── Initialise Redis (non-blocking — logs error if unavailable) ──────────────
getRedisClient();

// Root + lightweight health for Render (must answer in < ~5s; no DB wait)
app.get('/', (req, res) => {
    res.status(200).json({ ok: true, service: 'mashawerr-api' });
});

// ── Security: Helmet (sets safe HTTP headers) ───────────────────────────────
app.use(helmet({
    // Allow images from any origin (needed for map tiles, Cloudinary, etc.)
    crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// ── Gzip responses (large JSON lists) — skipped gracefully if not installed ──
try {
    app.use(require('compression')());
} catch (_) {
    logger.warn('[app] compression not installed – responses will not be gzipped');
}

// ── HTTP request logging (Morgan → Winston) ──────────────────────────────────
app.use(morgan(isDev ? 'dev' : 'combined', {
    stream: { write: (msg) => logger.http(msg.trim()) },
}));

// CORS: allow any origin in development (for Flutter/mobile on same network)
app.use(cors({
    origin: isDev ? true : process.env.ALLOWED_ORIGIN || true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'token', 'x-api-key', 'x-admin-key', 'x-device-id', 'fcm-token', 'x-fcm-token', 'Accept', 'Origin'],
}));
// Body size caps (was 50mb on every route → trivial memory-exhaustion DoS).
// Binary uploads go through multer with its own limits. Override via env if needed.
const BODY_LIMIT = process.env.BODY_LIMIT || '10mb';
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ limit: BODY_LIMIT, extended: true }));


// Static files: profile images at /uploads/...
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Swagger API docs (OpenAPI 3.0) – /api-docs
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    explorer: true,
    customCss: '.swagger-ui .topbar { display: none }',
}));

// Health check – no DB required, used by keep-alive ping
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', db: isDbReady() ? 'connected' : 'connecting' });
});

// Diagnostic endpoint to test live email sending configuration (Protected — Admin only)
const { verifyTokenAndAdmin } = require('./middlewares/verifytoken');
app.all('/api/test-email', verifyTokenAndAdmin, async (req, res) => {
    // Only allow dispatching diagnostic emails to system administrator email
    const to = process.env.USER_EMAIL || 'amirrashraff1@gmail.com';
    const { sendEmail } = require('./services/emailService');
    try {
        await sendEmail({
            to,
            subject: 'Mashawerr API Live Email Diagnostic Test',
            html: `<div style="font-family: sans-serif; padding: 20px;"><h2>Mashawerr Email Test</h2><p>If you see this, email sending on your live server is 100% operational!</p></div>`,
        });
        res.json({
            success: true,
            message: 'Email diagnostic dispatched successfully',
        });
    } catch (err) {
        res.status(500).json({
            success: false,
            message: 'Email diagnostic dispatch failed',
        });
    }
});



// DB readiness – wait before /api/* (not / or /api/health). Keep under ~25s so clients get JSON 503 before some proxies return 502.
app.use('/api', async (req, res, next) => {
    if (isDbReady()) return next();

    const MAX_WAIT_MS = Number(process.env.DB_WARMUP_MAX_WAIT_MS) || 10000;
    const POLL_MS = 500;
    let waited = 0;

    while (waited < MAX_WAIT_MS) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        waited += POLL_MS;
        if (isDbReady()) return next();
    }

    return res.status(503).json({
        message: 'Server is warming up, please try again in a few seconds.',
    });
});

// ── Maintenance route: clean googleId null & ensure sparse index ────────────
app.get('/api/maintenance/fix-google-index', verifyTokenAndAdmin, async (req, res) => {
    try {
        const { fixGoogleIdIndex } = require('./middlewares/User');
        await fixGoogleIdIndex();
        const mongoose = require('mongoose');
        const usersCol = mongoose.connection.collection('users');
        return res.json({
            ok: true,
            message: 'googleId null cleaned and sparse index verified in Mashawerr DB.',
            indexes: await usersCol.indexes(),
        });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
});

// Register routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/pricing', require('./routes/pricing'));
app.use('/api/vehicle-types', require('./routes/vehicleTypes'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/v2/orders', require('./routes/orders'));
app.use('/api/orders/:orderId/tasks', require('./routes/tasks'));   // task pickup/deliver/photos
app.use('/api/ratings', require('./routes/ratings'));               // user ratings (client ↔ representative)
app.use('/api/rating', require('./routes/ratings'));                // legacy / singular alias
app.use('/api/discounts', require('./routes/discounts'));
app.use('/api/rep-commission', require('./routes/repCommission'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/feedback', require('./routes/feedback'));


// ─── Wallet & Target System ───────────────────────────────────────────────────
app.use('/api/wallet', require('./routes/wallet'));

// ─── Payment Module (Paymob) ─────────────────────────────────────────────────
// POST /api/orders/:orderId/payment          → create payment intention
// GET  /api/orders/:orderId/payment/status   → get payment status
// POST /api/payments/paymob/webhook          → Paymob HMAC-verified callback
// GET  /api/payments/paymob/redirect         → post-checkout redirect page
// POST /api/payments/:paymentId/refund       → admin refund
const { orderPaymentRouter, paymentsRouter } = require('./routes/payments');
app.use('/api/orders/:orderId/payment', orderPaymentRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/checkout', require('./routes/checkout'));
app.use('/api/rep-targets', require('./routes/repTargets'));

// ─── HR & Live Representative Tracking System ─────────────────────────────────
app.use('/api/hr', require('./routes/hr'));

// ─── Ride Tracking Module ─────────────────────────────────────────────────────
// POST /api/trip/start   → start trip & get initial route
// POST /api/trip/end     → end trip & emit tripCompleted
// GET  /api/trip/:tripId → get trip state
app.use('/api/trip', require('./routes/trip'));

// POST /api/driver/location          → receive live GPS (every 5-10s)
// GET  /api/driver/:driverId/location → last known position
app.use('/api/driver', require('./routes/driver'));

// Dummy endpoint for backward compatibility with old Flutter app code
app.post('/api/representative/location', (req, res) => {
    res.status(200).json({ success: true, message: 'Legacy endpoint ok. Please migrate to /api/trip/driver/location' });
});

// ─── Live Tracking Module (Socket.IO /tracking namespace) ────────────────────
// Status/admin REST queries only — live events are WebSocket-only
// GET /api/tracking/driver/:id/location → last known GPS
// GET /api/tracking/driver/:id/status   → online/offline
// GET /api/tracking/stats               → active driver count
app.use('/api/tracking', require('./routes/tracking'));

// ─── Real-time Chat Module ──────────────────────────────────────────────────
app.use('/api/chat', require('./routes/chat'));

// ─── Client Dynamic Configuration Module ───────────────────────────────────
app.use('/api/config', require('./routes/config'));

// ─── Secure Maps Proxy Module (Places, Geocode, Roads) ──────────────────────
app.use('/api/maps', require('./routes/maps'));

// ─── Static: uploaded order photos ──────────────────────────────────────────
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.get('/admin/route-metrics', verifyTokenAndAdmin, require('./Controllers/tripController').getRouteMetricsHandler);

// Static paths are already handled above by /uploads

// Error handling (must be after routes)
app.use(notFound);
app.use(errorHandler);

// ─── Create HTTP server + attach Socket.IO ───────────────────────────────────
const PORT = process.env.PORT || 3000;
const httpServer = http.createServer(app);

const io = new SocketIOServer(httpServer, {
    cors: {
        origin: process.env.ALLOWED_SOCKET_ORIGINS
            ? process.env.ALLOWED_SOCKET_ORIGINS.split(',')
            : '*',
        methods: ['GET', 'POST'],
    },
    // WebSocket ONLY — eliminates HTTP long-polling which creates
    // 60+ requests/min per client under load. Flutter clients
    // now send JWT in the handshake so upgrading is safe.
    transports: ['websocket'],
    // Tuned for mobile clients (aggressive keep-alive)
    pingInterval: 25000,
    pingTimeout: 20000,
});

// ─── Socket.IO Redis adapter (horizontal scaling) ────────────────────────────
// Lets rooms / io.to(room).emit() work across several API instances.
// (websocket-only transport, so no sticky sessions are required.)
if (process.env.REDIS_URL) {
    try {
        const { createAdapter } = require('@socket.io/redis-adapter');
        const IORedis = require('ioredis');
        const pubClient = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
        const subClient = pubClient.duplicate();
        pubClient.on('error', (e) => logger.warn(`[Socket.IO adapter] pub error: ${e.message}`));
        subClient.on('error', (e) => logger.warn(`[Socket.IO adapter] sub error: ${e.message}`));
        io.adapter(createAdapter(pubClient, subClient));
        logger.info('[Socket.IO] Redis adapter enabled');
    } catch (e) {
        logger.warn(`[Socket.IO] Redis adapter unavailable (${e.message}) – single-instance mode`);
    }
}

// ─── Socket.IO: Default namespace (order events) ─────────────────────────────
// Flutter client connects, then emits:
//   socket.emit('join_order', { orderId: '42' })
io.use(socketAuthMiddleware);

io.on('connection', (socket) => {
    logger.debug(`[Socket.IO] Client connected: ${socket.id} → user ${socket.user?.id}`);

    // ⚡ Every authenticated socket is ALWAYS in its own user room (zero DB cost).
    // Critical order events (order:accepted …) are also emitted to `user:<clientId>`,
    // so the client receives them even if its `join_order` has not completed yet
    // (cold start, reconnect, slow DB). Previously this depended on the client
    // emitting `join_user`, which only happened when a cached user id existed.
    if (socket.user?.id) {
        socket.join(`user:${socket.user.id}`);
    }
    // Representatives get waiting-order broadcasts (new / re-opened / taken).
    const _ut = String(socket.user?.userType || '').toLowerCase().trim();
    if (['representative', 'agent', 'driver', 'rep', 'captain', 'delegate'].includes(_ut)) {
        socket.join('role:representative');
    }

    // Join a room for a specific order
    socket.on('join_order', async ({ orderId } = {}) => {
        if (!orderId) return;
        orderId = String(orderId).trim();
        const requestedRoom = `order:${orderId}`;

        // ♻️ Idempotent join: the Flutter client may send join_order several times on the
        // same socket (onConnect + onReconnect, two services, page re-init). Each join used
        // to cost up to 3 order lookups + track + session queries. Dedupe per socket.
        if (socket.rooms.has(requestedRoom)) {
            socket.emit('joined_order', { orderId, room: requestedRoom, alreadyJoined: true });
            return;
        }
        socket.data.pendingJoins = socket.data.pendingJoins || new Set();
        if (socket.data.pendingJoins.has(orderId)) return;
        socket.data.pendingJoins.add(orderId);
        try {

            // ─── Resilient Order Lookup (supports numeric orderId AND ObjectId) ─────
            // parseInt fails silently for ObjectId strings → use dual-lookup strategy
            const mongoose = require('mongoose');
            // Only the fields needed for auth + state sync (avoids loading full order docs
            // with tasks/photos on every join — this handler runs on every (re)connect).
            const JOIN_PROJECTION = '_id orderId clientId userId representativeId status';
            async function _findOrder(id) {
                const { Order } = require('./middlewares/Order');
                const strId = String(id).trim();
                const numId = Number(strId);
                if (!isNaN(numId) && numId > 0) {
                    const o = await Order.findOne({ orderId: numId }).select(JOIN_PROJECTION).lean();
                    if (o) return o;
                }
                if (mongoose.isValidObjectId(strId)) {
                    const o = await Order.findOne({ _id: strId }).select(JOIN_PROJECTION).lean();
                    if (o) return o;
                }
                // Fallback: try string orderId field (for store/business orders)
                return await Order.findOne({ orderId: strId }).select(JOIN_PROJECTION).lean();
            }

            // سكيورتي: تحقق إن المستخدم صاحب الطلب أو ممثل تسليم قبل إضافته للـ room
            let order = null;
            try {
                order = await _findOrder(orderId);

                if (!order) {
                    logger.warn(`[Socket.IO] join_order rejected: order ${orderId} not found (socket: ${socket.id})`);
                    return;
                }

                const userId = socket.user?.id;
                const userType = socket.user?.userType?.toLowerCase();
                const isAdmin = socket.user?.isAdmin;

                // المسموح لهم بالانضمام للـ room:
                // • العميل صاحب الطلب (clientId أو userId)
                // • المندوب المعين للطلب
                // • الأدمين والإدارة
                const isOrderOwner  = (order.clientId?.toString() === userId) || (order.userId?.toString() === userId);
                const isAssignedRep = order.representativeId?.toString() === userId;
                const isStaff       = isAdmin || ['admin', 'administration'].includes(userType);

                if (!isOrderOwner && !isAssignedRep && !isStaff) {
                    logger.warn(`[Socket.IO] join_order DENIED: user ${userId} (${userType}) tried to join order ${orderId}`);
                    socket.emit('error', { message: 'Access denied to this order room' });
                    return;
                }
            } catch (err) {
                // SECURITY: fail CLOSED. Previously an auth-check error let the join proceed.
                logger.error(`[Socket.IO] join_order auth check failed: ${err.message}`);
                socket.emit('error', { message: 'Unable to verify order access, please retry' });
                return;
            }

            const room = requestedRoom;
            const joinedRooms = [room];
            if (order._id) {
                joinedRooms.push(`order:${order._id.toString()}`, `trip:${order._id.toString()}`);
            }
            if (order.orderId != null) {
                joinedRooms.push(`order:${order.orderId.toString()}`, `trip:${order.orderId.toString()}`);
            }
            socket.join(joinedRooms);
            // Remember aliases so leave_order can leave all of them.
            socket.data.orderRooms = socket.data.orderRooms || {};
            socket.data.orderRooms[orderId] = joinedRooms;
            logger.debug(`[Socket.IO] ${socket.id} (user:${socket.user?.id}) joined room ${room}`);
            socket.emit('joined_order', { orderId, room });

            // 🔄 State Sync: If the client missed an event while disconnected/backgrounded,
            // send them the current status immediately upon joining.
            try {
                // ⚠️ RACE FIX: `order` was read BEFORE socket.join(). If the representative
                // accepted in between, the accept event went to a room this socket was not in
                // yet, and the sync below used to replay the STALE 'waiting' status → the
                // client never learned about the acceptance. Re-read the status now that the
                // socket is in the room: any change after this point is delivered live, any
                // change before it is caught here. One indexed _id lookup, 2 fields.
                const { Order } = require('./middlewares/Order');
                const fresh = await Order.findById(order._id).select('status representativeId').lean();
                if (fresh) {
                    order = { ...order, status: fresh.status, representativeId: fresh.representativeId };
                }
                const isCompletedOrder = order && ['delivered', 'completed', 'returned', 'finished'].includes(order.status?.toLowerCase());
                const isDelivery = order && (order.status === 'delivering' || order.status === 'picked_up' || order.status === 'on_way_to_delivery');

                if (order && order.status) {
                    // Emit only to this specific socket, not the whole room
                    socket.emit('order:status_changed', {
                        orderId: order.orderId ?? orderId,
                        _id: order._id ? String(order._id) : undefined,
                        status: order.status,
                        representativeId: order.representativeId ? String(order.representativeId) : undefined,
                        isStateSync: true,
                        phase: isDelivery ? 'DELIVERY' : (order.status === 'accepted' ? 'PICKUP' : undefined),
                        message: 'State sync on connect'
                    });
                    logger.debug(`[Socket.IO] Synced state '${order.status}' for order ${orderId} to socket ${socket.id}`);

                    if (isCompletedOrder) {
                        socket.emit('order:completed', {
                            orderId: order.orderId ?? orderId,
                            status: order.status,
                            isCompleted: true,
                            allTasksCompleted: true,
                            message: 'State sync on connect (completed)'
                        });
                        logger.debug(`[Socket.IO] Synced order:completed for order ${orderId} to socket ${socket.id}`);
                    }
                }

                // 🔄 Sync PoD Track Data on reconnect — so driver recovers after backgrounding
                try {
                    const { DeliveryOrderTracker } = require('./services/DeliveryOrderTracker');
                    const trackData = order ? await DeliveryOrderTracker.getOrderTrack(order.orderId || orderId) : null;
                    if (trackData && !trackData.isAllCompleted) {
                        socket.emit('order:track_updated', {
                            orderId: order?.orderId || orderId,
                            ...trackData,
                            message: 'State sync on connect'
                        });
                        logger.debug(`[Socket.IO] Synced track data for order ${orderId} stop=${trackData.currentStopIndex} phase=${trackData.phase}`);
                    }
                } catch (_) { }

                // Sync PoD Session state
                const { DeliverySession } = require('./models/DeliverySession');
                const strOrderId = String(orderId);
                const session = await DeliverySession.findOne({
                    $or: [
                        { orderId: strOrderId },
                        { orderId: isNaN(Number(strOrderId)) ? strOrderId : Number(strOrderId) }
                    ]
                }).sort({ createdAt: -1 }).lean();
                if (isCompletedOrder || (session && (session.subState === 'WAITING_OTP' || session.state === 'COMPLETED'))) {
                    socket.emit('delivery_session:approved', {
                        orderId,
                        sessionId: session?.sessionId || 'completed',
                        isApproved: true,
                        allTasksCompleted: isCompletedOrder || session?.state === 'COMPLETED',
                        subState: session?.subState || 'NONE',
                        otpVersion: session?.otpVersion,
                        message: 'PoD State sync on connect'
                    });
                    socket.emit('order:pod_approved', {
                        orderId,
                        sessionId: session?.sessionId || 'completed',
                        isApproved: true,
                        allTasksCompleted: isCompletedOrder || session?.state === 'COMPLETED',
                    });
                    logger.debug(`[Socket.IO] Synced PoD approved state for order ${orderId} to socket ${socket.id}`);
                }
            } catch (err) {
                logger.error(`[Socket.IO] Error syncing state for order ${orderId}: ${err.message}`);
            }
        } finally {
            socket.data.pendingJoins?.delete(orderId);
        }
    });

    // Leave a room (cleanup)
    socket.on('leave_order', ({ orderId } = {}) => {
        if (!orderId) return;
        orderId = String(orderId).trim();
        const room = `order:${orderId}`;
        const rooms = socket.data.orderRooms?.[orderId] || [room];
        rooms.forEach((r) => socket.leave(r));
        if (socket.data.orderRooms) delete socket.data.orderRooms[orderId];
        logger.debug(`[Socket.IO] ${socket.id} left room ${room}`);
    });

    // Join a user room (for global user events like PoD attempt_created)
    // SECURITY: كل يوزر يقدر يانضم لـ room بتاعته بس، مش بتاعة حد تاني
    socket.on('join_user', ({ userId }) => {
        if (!userId) return;

        // تحقق إن الـ userId المطلوب هو نفس المستخدم المتصل، إلا لو أدمين
        if (socket.user?.id !== userId && !socket.user?.isAdmin) {
            logger.warn(`[Socket.IO] join_user DENIED: user ${socket.user?.id} tried to join room of user ${userId}`);
            socket.emit('error', { message: 'Access denied to this user room' });
            return;
        }

        const room = `user:${userId}`;
        socket.join(room);
        logger.debug(`[Socket.IO] ${socket.id} joined room ${room}`);
    });

    // Leave a user room
    socket.on('leave_user', ({ userId }) => {
        if (!userId) return;
        const room = `user:${userId}`;
        socket.leave(room);
        logger.debug(`[Socket.IO] ${socket.id} left room ${room}`);
    });

    // Live driver GPS update fallback on root socket
    socket.on('driver:location:update', async (payload) => {
        if (!payload) return;
        try {
            const { processLocationUpdate } = require('./services/trackingService');
            const nsp = io.of('/tracking');
            const normalizedPayload = {
                tripId: payload.tripId || payload.orderId,
                lat: payload.lat != null ? payload.lat : (payload.location?.latitude ?? payload.location?.lat),
                lng: payload.lng != null ? payload.lng : (payload.location?.longitude ?? payload.location?.lng),
                heading: payload.heading != null ? payload.heading : (payload.location?.heading ?? 0),
                speed: payload.speed != null ? payload.speed : (payload.location?.speed ?? 0),
            };
            if (normalizedPayload.tripId && normalizedPayload.lat != null && normalizedPayload.lng != null) {
                await processLocationUpdate(socket, nsp, normalizedPayload);
            }
        } catch (e) {
            logger.error(`[RootSocket] Error processing driver:location:update: ${e.message}`);
        }
    });

    socket.on('disconnect', (reason) => {
        logger.debug(`[Socket.IO] Client disconnected: ${socket.id} — ${reason}`);
    });
});

// ─── Socket.IO: /ride namespace (route rerouting events) ───────────────────────
// Flutter connects to: ws://<host>/ride
registerRideSocket(io);

// ─── Socket.IO: /tracking namespace (live driver GPS tracking) ───────────────
// Zero Google API calls — pure coordinate relay at max 1 broadcast / 2s per driver
// Flutter driver app: ws://<host>/tracking  (emit: updateDriverLocation, joinTrip)
// Flutter customer app: ws://<host>/tracking (emit: subscribeToTrip)
registerTrackingSocket(io);

// ─── Socket.IO: /chat namespace (real-time messaging) ────────────────────────
// Flutter connects to: ws://<host>/chat
registerChatSocket(io);

// ─── Socket.IO: /hr namespace (real-time HR & tracking dashboard) ────────────
registerHrSocket(io);

// ─── Export io so controllers can emit events ────────────────────────────────
app.set('io', io);
global.__io = io;

// Start server
httpServer.listen(PORT, '0.0.0.0', () => {
    const localIP = getLocalIP();
    console.log(`Server running on port ${PORT}`);
    console.log(`  Local:   http://localhost:${PORT}`);
    if (localIP) console.log(`  Network: http://${localIP}:${PORT} (use this from your phone)`);
    console.log(`  Docs:    http://localhost:${PORT}/api-docs`);
    console.log(`  WS:      ws://${localIP || 'localhost'}:${PORT} (Socket.IO)`);
});

// Connect to DB after server is already listening
connectToDB().catch((err) => {
    console.error('DB connection failed:', err.message);
    process.exit(1);
});

// ─── Graceful shutdown (rolling deploys / autoscaling) ───────────────────────
let shuttingDown = false;
async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.warn(`[Shutdown] ${signal} received – draining connections...`);
    const force = setTimeout(() => process.exit(1), 15000);
    if (force.unref) force.unref();
    try {
        io.close();
        httpServer.close(async () => {
            try { await require('mongoose').connection.close(false); } catch (_) {}
            process.exit(0);
        });
    } catch (_) {
        process.exit(1);
    }
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Keep-alive: ping the server every 8 minutes so Render never spins it down
const renderUrl = process.env.RENDER_EXTERNAL_URL || process.env.HOST || (process.env.NODE_ENV === 'production' ? 'https://mashawerr.onrender.com' : null);
if (renderUrl) {
    const PING_INTERVAL_MS = 8 * 60 * 1000;
    const pingUrl = `${renderUrl.replace(/\/$/, '')}/api/health`;

    setInterval(() => {
        const client = pingUrl.startsWith('https') ? https : http;
        client.get(pingUrl, (res) => {
            console.log(`Keep-alive ping → ${res.statusCode}`);
        }).on('error', (err) => {
            console.warn('Keep-alive ping failed:', err.message);
        });
    }, PING_INTERVAL_MS);

    console.log(`Keep-alive ping scheduled every 8 min → ${pingUrl}`);
}

/** Get first non-internal IPv4 address for console hint */
function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if ((iface.family === 'IPv4' || iface.family === 4) && !iface.internal) return iface.address;
        }
    }
    return null;
}
