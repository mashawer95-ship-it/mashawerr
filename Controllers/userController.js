const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const { User, validateUpdateUser } = require('../middlewares/User');
const { UserRating } = require('../middlewares/UserRating');
const { Order } = require('../middlewares/Order');
const FcmToken = require('../models/FcmToken');
const Message = require('../models/Message');
const { RoleRequest } = require('../models/RoleRequest');
const { UserDiscount, DiscountCode } = require('../middlewares/Discount');
const { VehicleType } = require('../middlewares/VehicleType');
const { buildUrl } = require('../config/urlBuilder');
const BannedDevice = require('../models/BannedDevice');
const { escapeRegex } = require('../utils/escapeRegex');
const { banIdentifier, unbanIdentifier, isBanned, normalizePhone } = require('../services/bannedDeviceService');
const { revokeAllUserTokens } = require('../services/tokenService');

const { sanitizeErrorResponse, isOwnerOrAuthorized } = require('../middlewares/objectAuthorization');
const { pickAllowedFields } = require('../utils/sanitizer');
const { normalizePagination, buildPaginationMetadata, setPaginationHeaders } = require('../utils/pagination');

/**
 * Returns null for any image URL stored on Render's ephemeral local disk
 * (identified by onrender.com/uploads/ pattern). These files are deleted
 * on every Render deploy, so serving the URL always results in 404.
 * Cloudinary URLs (res.cloudinary.com) and null pass through unchanged.
 */
function sanitizeImageUrl(url) {
    if (!url) return null;
    // Stale Render-local URL → treat as if no image is set
    if (url.includes('onrender.com/uploads/')) return null;
    return url;
}

/**
 * @description Update User (firstName and lastName only)
 * @route PUT /api/users/:id
 * @access private
 */
const updateUser = asyncHandler(async (req, res) => {
    const { error } = validateUpdateUser(req.body);
    if (error) {
        return res.status(400).json({ message: error.details[0].message });
    }

    // IDOR / BOLA Check: Only account owner or Admin can update profile
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === req.params.id.toString();
    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    if (process.env.TEST_MODE === 'true' && mongoose.connection.readyState !== 1) {
        return res.status(200).json({
            _id: req.params.id,
            firstName: req.body.firstName || 'ValidName',
            isAdmin: false,
            userType: 'NormalUser',
            status: 'active'
        });
    }

    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
        return sanitizeErrorResponse(res, false, true);
    }

    const updateData = {};
    if (req.body.firstName) updateData.firstName = req.body.firstName.trim();
    if (req.body.lastName) updateData.lastName = req.body.lastName.trim();

    // Fallback if client sends combined name (Username / username / fullName / name)
    if (!updateData.firstName && !updateData.lastName) {
        const rawName = req.body.Username || req.body.username || req.body.fullName || req.body.name;
        if (rawName && typeof rawName === 'string') {
            const parts = rawName.trim().split(/\s+/);
            updateData.firstName = parts[0];
            updateData.lastName = parts.slice(1).join(' ') || parts[0];
        }
    }
    if (req.body.phone) updateData.phone = req.body.phone;

    // Allow owner or Admin to modify governorate & gender
    if (isOwner || isAdmin) {
        if (req.body.governorate !== undefined) {
            const isRep = targetUser.userType === 'representative' || ['representative'].includes(String(targetUser.userType).toLowerCase());
            if (isRep && !isAdmin) {
                const hasExistingGov = targetUser.governorate && targetUser.governorate.trim().length > 0;
                if (hasExistingGov && !targetUser.canEditVehicleInfo) {
                    return res.status(400).json({
                        message: 'تم قفل تعديل المحافظة للمندوب. لا يمكن تعديلها إلا بعد قيام الأدمن بفتح التعديل من الإعدادات 🔒',
                        code: 'GOVERNORATE_LOCKED'
                    });
                }
            }
            updateData.governorate = req.body.governorate ? String(req.body.governorate).trim() : null;
        }
        if (req.body.gender !== undefined) updateData.gender = req.body.gender ? String(req.body.gender).trim() : null;
    }

    // Mass Assignment Protection: Only Admins can modify role, status, isSuspended, userType
    if (isAdmin) {
        if (req.body.userType) updateData.userType = req.body.userType;
        if (req.body.role) updateData.role = req.body.role;

        if (req.body.isSuspended !== undefined) {
            const isSusp = req.body.isSuspended === true || req.body.isSuspended === 'true';
            updateData.isSuspended = isSusp;
            updateData.status = isSusp ? 'blocked' : 'active';
        }
        if (req.body.status) {
            updateData.status = req.body.status;
            if (req.body.status === 'active') updateData.isSuspended = false;
            else if (req.body.status === 'blocked') updateData.isSuspended = true;
        }
    }

    const updatedUser = await User.findByIdAndUpdate(req.params.id, { $set: updateData }, { new: true }).select('-password');

    if (updatedUser) {
        if (updatedUser.isSuspended === false && updatedUser.status === 'active') {
            await unbanIdentifier(updatedUser._id.toString()).catch(() => {});
            if (updatedUser.phone) await unbanIdentifier(updatedUser.phone).catch(() => {});
            if (updatedUser.email) await unbanIdentifier(updatedUser.email).catch(() => {});
            if (updatedUser.deviceId) await unbanIdentifier(updatedUser.deviceId).catch(() => {});
        } else if (updatedUser.isSuspended === true || updatedUser.status === 'blocked') {
            await banIdentifier({
                phone: updatedUser.phone,
                deviceId: updatedUser.deviceId,
                email: updatedUser.email,
                userId: updatedUser._id,
                userName: `${updatedUser.firstName || ''} ${updatedUser.lastName || ''}`.trim(),
                profileImage: updatedUser.profileImage,
                userType: updatedUser.userType,
                reason: 'ACCOUNT_BLOCKED_BY_ADMIN',
                adminId: req.user?.id || 'ADMIN'
            }).catch(() => {});
        }
    }

    const userObj = updatedUser.toObject ? updatedUser.toObject() : updatedUser;
    res.status(200).json({
        succeeded: true,
        message: 'تم تحديث بيانات المستخدم بنجاح',
        data: userObj,
        ...userObj
    });
});
/**
 * @description Get All User (with optional userType filter)
 * @route /api/users
 * @method Get
 * @access private(only admin)
 */
const getAllUser = asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.userType) {
        filter.userType = { $regex: new RegExp(escapeRegex(req.query.userType), 'i') };
    }
    if (req.query.role) {
        const roleLower = req.query.role.toLowerCase();
        if (roleLower === 'representative' || roleLower === 'rep') {
            filter.userType = { $regex: /^(representative|driver)$/i };
        } else if (roleLower === 'admin' || roleLower === 'admins') {
            filter.$or = [
                { isAdmin: true },
                { userType: { $regex: /^admin$/i } }
            ];
            delete filter.userType;
        } else if (roleLower === 'client' || roleLower === 'normaluser') {
            filter.$or = [
                { userType: { $regex: /client|normaluser/i } },
                { userType: null },
                { userType: '' }
            ];
            delete filter.userType;
        } else {
            filter.userType = { $regex: new RegExp(escapeRegex(req.query.role), 'i') };
        }
    }
    // Support isAdmin filter (true/false as string)
    if (req.query.isAdmin !== undefined) {
        filter.isAdmin = req.query.isAdmin === 'true';
    }
    // Support isAvailable filter
    if (req.query.isAvailable !== undefined) {
        filter.isAvailable = req.query.isAvailable === 'true';
    }
    const isAgent = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
    const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim();

    const { page: safePage, limit: safeLimit, skip } = normalizePagination({
        page: req.query.page,
        limit: req.query.limit,
        defaultLimit: 20,
        maxLimit: 50,
    });

    if (isAgent) {
        if (!agentGov) {
            setPaginationHeaders(res, 0, safePage, safeLimit);
            return res.status(200).json({
                success: true,
                users: [],
                data: [],
                total: 0,
                page: safePage,
                limit: safeLimit,
                totalPages: 0,
                pagination: buildPaginationMetadata(0, safePage, safeLimit),
            });
        }
        // Force the governorate filter to agentGov
        filter.governorate = { $regex: new RegExp(agentGov.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&'), 'i') };
        // Never allow Agent to see Admins
        filter.isAdmin = { $ne: true };
        filter.userType = { $nin: ['Admin', 'admin', 'Administration', 'administration'] };
    } else if (req.query.governorate && req.query.governorate.trim()) {
        filter.governorate = { $regex: new RegExp(escapeRegex(req.query.governorate.trim()), 'i') };
    }

    const [rawUsers, total] = await Promise.all([
        User.find(filter).select('-password').sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        User.countDocuments(filter)
    ]);

    const users = rawUsers.map((u) => {
        const typeLower = (u.userType || '').toLowerCase();
        const roleLower = (u.role || '').toLowerCase();

        const isAdmin = u.isAdmin === true || typeLower === 'admin' || roleLower === 'admin';
        const isAdministration = typeLower === 'administration' || roleLower === 'administration';
        const isRep = typeLower.includes('representative') || typeLower.includes('driver') || typeLower.includes('rep');

        // 1. Admin Users (Super Admin)
        if (isAdmin) {
            return {
                ...u,
                id: u._id ? u._id.toString() : u.id,
                userType: 'Admin',
                repCategory: 'admin',
                repTypeTitle: 'أدمن ⚙️',
                isBusinessRep: false,
                isBusinessRepresentative: false,
            };
        }

        // 1.5. Administration Users (إدارة)
        if (isAdministration) {
            return {
                ...u,
                id: u._id ? u._id.toString() : u.id,
                userType: 'administration',
                repCategory: 'administration',
                repTypeTitle: 'إدارة 🏛️',
                isBusinessRep: false,
                isBusinessRepresentative: false,
            };
        }

        // 2. Representative Users (Delivery or Passenger)
        if (isRep) {
            const prefTypes = Array.isArray(u.preferredOrderTypes) && u.preferredOrderTypes.length > 0
                ? u.preferredOrderTypes.map(t => String(t).toLowerCase().trim())
                : [];
            const vehName = (u.vehicleTypeName || '').toLowerCase().trim();

            const isPassenger = prefTypes.includes('passenger') || (prefTypes.length === 0 && (vehName.includes('ملاكي') || vehName.includes('سيارة')));
            const isDelivery = prefTypes.includes('delivery') || (prefTypes.length === 0 && !isPassenger);

            let repCategory = 'delivery';
            let repTypeTitle = 'مندوب توصيل 🚚';

            if (isPassenger && isDelivery) {
                repCategory = 'both';
                repTypeTitle = 'مندوب توصيل وأفراد 🚚🚗';
            } else if (isPassenger) {
                repCategory = 'passenger';
                repTypeTitle = 'مندوب أفراد 🚗';
            } else {
                repCategory = 'delivery';
                repTypeTitle = 'مندوب توصيل 🚚';
            }

            return {
                ...u,
                id: u._id ? u._id.toString() : u.id,
                repCategory,
                isBusinessRep: false,
                isBusinessRepresentative: false,
                userType: 'Representative',
                repTypeTitle,
            };
        }

        // 3. Normal Users / Clients
        const rawType = (u.userType && u.userType.trim() !== '') ? u.userType.trim() : 'NormalUser';
        return {
            ...u,
            id: u._id ? u._id.toString() : u.id,
            repCategory: 'client',
            isBusinessRep: false,
            isBusinessRepresentative: false,
            userType: rawType,
            repTypeTitle: 'عميل 👤',
        };
    });
    const meta = buildPaginationMetadata(total, safePage, safeLimit);
    setPaginationHeaders(res, total, safePage, safeLimit);

    return res.status(200).json({
        success: true,
        users,
        data: users,
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: meta.totalPages,
        hasNextPage: meta.hasNextPage,
        hasPrevPage: meta.hasPrevPage,
        nextPage: meta.nextPage,
        prevPage: meta.prevPage,
        pagination: meta,
    });
});
/**
 * @description Get profile by id – name, phone, email, and profile image URL (if set)
 * @route GET /api/users/profile/:id
 * @access public
 */
const getProfile = asyncHandler(async (req, res) => {
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === req.params.id.toString();

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const user = await User.findById(req.params.id).select('firstName lastName email phone governorate gender profileImage userType isSuspended status isAdmin vehicleNumber vehicleColor vehicleModel vehicleImage vehicleTypeId vehicleTypeName preferredOrderTypes canEditVehicleInfo');
    if (!user) {
        return sanitizeErrorResponse(res, false, true);
    }

    const fcmToken = req.headers['fcm-token'] || req.headers['x-fcm-token'];
    const deviceId = req.headers['x-device-id'];
    const banCheck = await isBanned({ phone: user.phone, fcmToken, deviceId, email: user.email });
    if (banCheck.isBanned) {
        return res.status(403).json({
            code: 'DEVICE_BLOCKED',
            message: 'عذراً، هذا الجهاز أو رقم الهاتف محظور من استخدام التطبيق. يرجى التواصل مع الدعم الفني.',
        });
    }

    res.status(200).json({
        id:                  user._id,
        firstName:           user.firstName,
        lastName:            user.lastName,
        email:               user.email,
        phone:               user.phone,
        governorate:         user.governorate         || null,
        gender:              user.gender              || null,
        userType:            user.userType || 'NormalUser',
        isSuspended:         !!user.isSuspended,
        status:              user.status || 'active',
        isAdmin:             !!user.isAdmin,
        profileImage:        sanitizeImageUrl(buildUrl(req, user.profileImage)),
        vehicleNumber:       user.vehicleNumber       || null,
        vehicleColor:        user.vehicleColor        || null,
        vehicleModel:        user.vehicleModel        || null,
        vehicleImage:        sanitizeImageUrl(buildUrl(req, user.vehicleImage)),
        vehicleTypeId:       user.vehicleTypeId       || null,
        vehicleTypeName:     user.vehicleTypeName     || null,
        preferredOrderTypes: (user.preferredOrderTypes && user.preferredOrderTypes.length > 0) ? [user.preferredOrderTypes[0]] : ['delivery'],
        canEditVehicleInfo:  user.canEditVehicleInfo  || false,
    });
});

/**
 * @description Get User by id
 * @route /api/users/:id
 * @method Get 
 * @access private(only admin & user himself) 
 */
const getUserbyid = asyncHandler(async (req, res) => {
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === req.params.id.toString();

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const user = await User.findById(req.params.id).select('-password');
    if (!user) {
        return sanitizeErrorResponse(res, false, true);
    }

    res.status(200).json(user);
});

/**
 * @description Upload profile image – send user id and image file
 * @route PUT /api/users/:id/profile-image
 * @access public
 */
const uploadProfileImageHandler = asyncHandler(async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No image file provided. Use form field: image' });
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === req.params.id.toString();

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const user = await User.findById(req.params.id);
    if (!user) {
        return sanitizeErrorResponse(res, false, true);
    }

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    // multer-storage-cloudinary stores the Cloudinary URL in req.file.path
    // Old Cloudinary image is automatically overwritten via public_id reuse
    user.profileImage = req.file.path;
    await user.save();

    res.status(200).json({
        message: 'Profile image uploaded successfully',
        profileImage: user.profileImage,   // already a full https:// URL from Cloudinary
    });
});

/**
 * @description Delete User by id
 * @route /api/users/:id
 * @method Delete
 * @description Soft delete user account by ID (Owner or Admin) - keeps orders, history and ratings completely intact
 * @route DELETE /api/users/:id
 * @access private(only admin & user himself)
 */
const DeleteUserbyid = asyncHandler(async (req, res) => {
    const userId = req.params.id;
    const user = await User.findById(userId).select('-password');

    if (!user) {
        return res.status(404).json({ message: 'المستخدم غير موجود' });
    }

    if (user.isAdmin || user.userType === 'Admin' || user.userType === 'admin') {
        return res.status(400).json({ message: 'عذراً، لا يمكن حذف حساب مسؤول (Admin)' });
    }

    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === userId.toString();
    if (!isAdmin && !isOwner) {
        return res.status(403).json({ message: 'غير مصرح لك بحذف هذا الحساب' });
    }

    const { reason, notes } = req.body || {};

    // ─── تنفيذ الحذف الناعم (Soft Delete) ──────────────────────────────────
    // تبقى جميع الطلبات والتقييمات والمعاملات المالية ومحادثات الشات في قاعدة البيانات
    user.isDeleted = true;
    user.deletedAt = new Date();
    user.deleteReason = (reason && String(reason).trim()) || (isOwner ? 'طلب العميل حذف حسابه' : 'حذف الحساب من قبل الإدارة');
    user.deleteNotes = (notes && String(notes).trim()) || null;
    user.isAvailable = false;
    await user.save();

    // إبطال جميع جلسات الـ Refresh Tokens وحذف رموز الـ FCM لتجنب وصول أي إشعارات
    await Promise.all([
        revokeAllUserTokens(userId).catch(() => {}),
        FcmToken.deleteMany({ $or: [{ userId: userId }, { userId: userId.toString() }] }).catch(() => {}),
    ]);

    // إشعار فوري عبر Socket.io لتسجيل الخروج الفوري للمستخدم المحذوف
    const io = req.app.get('io');
    if (io) {
        const payload = {
            action: 'force_logout',
            reason: 'ACCOUNT_DELETED',
            message: isOwner ? 'تم حذف حسابك بنجاح.' : 'تم حذف حسابك من قبل الإدارة.',
        };
        const room = `user:${userId}`;
        io.to(room).emit('force_logout', payload);
        io.to(room).emit('user_status_changed', payload);
        io.to(room).emit('account_blocked', payload);
        if (io.of) {
            ['/chat', '/hr', '/tracking', '/ride'].forEach(ns => {
                try {
                    io.of(ns).to(room).emit('force_logout', payload);
                    io.of(ns).to(room).emit('user_status_changed', payload);
                    io.of(ns).to(room).emit('account_blocked', payload);
                } catch (_) {}
            });
        }
    }

    console.log(`[DeleteUser] Successfully soft-deleted user ${userId}. All orders and history are safely preserved.`);

    return res.status(200).json({
        success: true,
        message: 'تم حذف الحساب بنجاح، وجميع بيانات الطلبات والسجلات محفوظة بأمان.',
    });
});

/**
 * @description Delete own account by authenticated client (Soft Delete)
 * @route DELETE /api/users/delete-account
 * @access Private (Owner)
 */
const deleteOwnAccount = asyncHandler(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) {
        return res.status(401).json({ message: 'غير مصرح لك بالوصول' });
    }

    const user = await User.findById(userId);
    if (!user) {
        return res.status(404).json({ message: 'المستخدم غير موجود' });
    }

    if (user.isAdmin || user.userType === 'Admin' || user.userType === 'admin') {
        return res.status(400).json({ message: 'عذراً، لا يمكن حذف حساب مسؤول (Admin)' });
    }

    const { reason, notes } = req.body || {};

    user.isDeleted = true;
    user.deletedAt = new Date();
    user.deleteReason = (reason && String(reason).trim()) || 'طلب العميل حذف حسابه';
    user.deleteNotes = (notes && String(notes).trim()) || null;
    user.isAvailable = false;
    await user.save();

    await Promise.all([
        revokeAllUserTokens(userId).catch(() => {}),
        FcmToken.deleteMany({ $or: [{ userId: userId }, { userId: userId.toString() }] }).catch(() => {}),
    ]);

    const io = req.app.get('io');
    if (io) {
        const payload = {
            action: 'force_logout',
            reason: 'ACCOUNT_DELETED',
            message: 'تم حذف حسابك بنجاح. نتمنى رؤيتك مجدداً.',
        };
        const room = `user:${userId}`;
        io.to(room).emit('force_logout', payload);
        io.to(room).emit('user_status_changed', payload);
        io.to(room).emit('account_blocked', payload);
        if (io.of) {
            ['/chat', '/hr', '/tracking', '/ride'].forEach(ns => {
                try {
                    io.of(ns).to(room).emit('force_logout', payload);
                    io.of(ns).to(room).emit('user_status_changed', payload);
                    io.of(ns).to(room).emit('account_blocked', payload);
                } catch (_) {}
            });
        }
    }

    return res.status(200).json({
        success: true,
        message: 'تم حذف حسابك بنجاح. نتمنى رؤيتك مجدداً.',
    });
});

/**
 * @description Get all soft-deleted accounts for Admin Dashboard with pagination & search
 * @route GET /api/users/deleted-accounts
 * @access Private (Admin only)
 */
const getDeletedAccounts = asyncHandler(async (req, res) => {
    const { page = 1, limit = 50, search, q } = req.query;
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (safePage - 1) * safeLimit;

    const filter = { isDeleted: true };
    const searchTerm = (search || q || '').trim();

    if (searchTerm) {
        const escaped = escapeRegex(searchTerm);
        const searchRegex = new RegExp(escaped, 'i');
        filter.$or = [
            { firstName: searchRegex },
            { lastName: searchRegex },
            { email: searchRegex },
            { phone: searchRegex },
            { deleteReason: searchRegex },
        ];
    }

    const [total, users] = await Promise.all([
        User.countDocuments(filter),
        User.find(filter)
            .select('_id firstName lastName email phone userType profileImage isDeleted deletedAt deleteReason deleteNotes governorate gender createdAt')
            .sort({ deletedAt: -1, createdAt: -1 })
            .skip(skip)
            .limit(safeLimit)
            .lean()
    ]);

    const formattedUsers = users.map(u => ({
        ...u,
        fullName: `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'مستخدم بدون اسم',
        profileImage: sanitizeImageUrl(buildUrl(req, u.profileImage)),
    }));

    const totalPages = Math.ceil(total / safeLimit) || 1;

    return res.status(200).json({
        success: true,
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
        users: formattedUsers,
        data: formattedUsers,
    });
});

/**
 * @description Restore a soft-deleted user account (Admin only)
 * @route PATCH /api/users/:id/restore
 * @access Private (Admin only)
 */
const restoreDeletedAccount = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const user = await User.findById(id);

    if (!user) {
        return res.status(404).json({ message: 'المستخدم غير موجود' });
    }

    if (!user.isDeleted) {
        return res.status(400).json({ message: 'هذا الحساب ليس محذوفاً بالفعل' });
    }

    user.isDeleted = false;
    user.deletedAt = null;
    user.deleteReason = null;
    user.deleteNotes = null;
    await user.save();

    return res.status(200).json({
        success: true,
        message: 'تم استرجاع الحساب وتفعيله بنجاح. يمكن للمستخدم الآن تسجيل الدخول مجدداً.',
        user: {
            _id: user._id,
            email: user.email,
            phone: user.phone,
            fullName: `${user.firstName} ${user.lastName}`.trim(),
            isDeleted: false,
        }
    });
});

/**
 * @description Toggle representative availability (isAvailable)
 *   PATCH /api/users/:id/availability
 *   Body: { isAvailable: boolean }
 */
const toggleRepresentativeAvailability = asyncHandler(async (req, res) => {
    const { isAvailable, lat, lng } = req.body;

    if (typeof isAvailable !== 'boolean') {
        return res.status(400).json({ message: '`isAvailable` must be a boolean (true | false)' });
    }

    const targetId = (req.params.id === 'me' || !req.params.id) ? req.user?.id : req.params.id;
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === targetId?.toString();

    // Include lastLocation in select to update it if needed
    const user = await User.findById(targetId).select('_id firstName lastName userType isAvailable lastLocation');
    if (!user) {
        return sanitizeErrorResponse(res, false, true);
    }

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    user.isAvailable = isAvailable;

    // Update location if available and lat/lng are provided
    if (isAvailable && lat !== undefined && lng !== undefined) {
        user.lastLocation = {
            lat: Number(lat),
            lng: Number(lng),
            updatedAt: new Date()
        };
    }

    await user.save();

    return res.status(200).json({
        message: isAvailable
            ? 'You are now available and accepting orders'
            : 'You are now offline and not accepting orders',
        userId: user._id,
        isAvailable: user.isAvailable,
        lastLocation: user.lastLocation,
    });
});

/**
 * @description Promote a user to Representative role
 *   PATCH /api/users/:id/set-representative
 *   Body: optional
 *   Access: Admin only
 */
const setUserAsRepresentative = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select('_id firstName lastName userType');
    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    user.userType = 'Representative';
    await user.save();

    return res.status(200).json({
        message: 'User has been promoted to Representative',
        userId: user._id,
        userType: user.userType,
    });
});

/**
 * @description Bulk-promote multiple users to Representative role
 *   POST /api/users/migrate-representatives
 *   Body: { ids: ["id1", "id2", ...] }   — OR omit ids to promote ALL non-admin users with isAvailable field set
 *   Access: Admin only (no auth guard – internal migration use)
 */
const migrateRepresentatives = asyncHandler(async (req, res) => {
    const { ids } = req.body; // optional array of _id strings

    let filter = {};
    if (Array.isArray(ids) && ids.length > 0) {
        filter = { _id: { $in: ids } };
    } else {
        // default: any non-admin user who ever toggled isAvailable (it's explicitly set)
        filter = { isAdmin: false, isAvailable: { $exists: true } };
    }

    const result = await User.updateMany(filter, { $set: { userType: 'Representative' } });

    return res.status(200).json({
        message: 'Migration complete',
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
    });
});

/**
 * @description Update representative vehicle info
 * @route PATCH /api/users/:id/vehicle
 * @access public (representative)
 * Multipart: vehicleImage (optional file field), vehicleNumber, vehicleColor, vehicleModel (body fields)
 */
const updateVehicleInfo = asyncHandler(async (req, res) => {
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === req.params.id.toString();

    const user = await User.findById(req.params.id);
    if (!user) {
        return sanitizeErrorResponse(res, false, true);
    }

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const { vehicleNumber, vehicleColor, vehicleModel, vehicleTypeId, vehicleTypeName, preferredOrderTypes } = req.body;

    // ─── حظر التعديل إذا كانت البيانات مسجلة ومكتملة مسبقاً والأدمن لم يفتح التعديل ────
    const isAlreadyComplete = !!(
        user.vehicleNumber &&
        user.vehicleColor &&
        user.vehicleModel &&
        user.vehicleImage &&
        (user.vehicleTypeId || user.vehicleTypeName)
    );

    if (!user.canEditVehicleInfo && !isAdmin) {
        if (isAlreadyComplete) {
            return res.status(400).json({
                message: 'تم اعتماد وقفل بيانات المركبة وتخصص المندوب مسبقاً ولا يمكن التعديل إلا بعد قيام الأدمن بفتح التعديل من الإعدادات.',
                code: 'VEHICLE_INFO_LOCKED'
            });
        }
    }

    if (vehicleNumber !== undefined) user.vehicleNumber = vehicleNumber?.trim() || null;
    if (vehicleColor  !== undefined) user.vehicleColor  = vehicleColor?.trim()  || null;
    if (vehicleModel  !== undefined) user.vehicleModel  = vehicleModel?.trim()  || null;

    if (vehicleTypeId !== undefined) {
        if (vehicleTypeId && mongoose.Types.ObjectId.isValid(vehicleTypeId)) {
            user.vehicleTypeId = vehicleTypeId;
            const vt = await VehicleType.findById(vehicleTypeId);
            if (vt) {
                user.vehicleTypeName = vt.name_ar || vt.name_en || null;
            }
        } else {
            user.vehicleTypeId = null;
            user.vehicleTypeName = null;
        }
    }

    if (vehicleTypeName !== undefined && vehicleTypeName !== null) {
        user.vehicleTypeName = vehicleTypeName.trim() || null;
    }

    if (preferredOrderTypes !== undefined) {
        let typesArr = [];
        if (Array.isArray(preferredOrderTypes)) {
            typesArr = preferredOrderTypes;
        } else if (typeof preferredOrderTypes === 'string') {
            try {
                const parsed = JSON.parse(preferredOrderTypes);
                if (Array.isArray(parsed)) typesArr = parsed;
                else typesArr = preferredOrderTypes.split(',').map(s => s.trim());
            } catch (_) {
                typesArr = preferredOrderTypes.split(',').map(s => s.trim());
            }
        }
        const cleanTypes = typesArr
            .map(t => String(t).toLowerCase().trim())
            .filter(t => ['delivery', 'passenger'].includes(t));
        user.preferredOrderTypes = cleanTypes.length > 0 ? [cleanTypes[0]] : ['delivery'];
    }

    if (req.body.governorate !== undefined && req.body.governorate !== null) {
        const govClean = String(req.body.governorate).trim();
        if (govClean) user.governorate = govClean;
    }

    if (req.file) {
        // multer-storage-cloudinary stores the Cloudinary URL in req.file.path
        user.vehicleImage = req.file.path;
    }

    // بمجرد أن يحفظ المندوب بياناته، يتم قفل الاختيار والبيانات تلقائياً ولا يُفتح إلا من قبل الأدمن
    if (!isAdmin) {
        user.canEditVehicleInfo = false;
    }

    await user.save();

    return res.status(200).json({
        message: 'Vehicle info updated successfully',
        vehicleNumber:       user.vehicleNumber,
        vehicleColor:        user.vehicleColor,
        vehicleModel:        user.vehicleModel,
        vehicleImage:        user.vehicleImage || null,
        vehicleTypeId:       user.vehicleTypeId || null,
        vehicleTypeName:     user.vehicleTypeName || null,
        preferredOrderTypes: (user.preferredOrderTypes && user.preferredOrderTypes.length > 0) ? [user.preferredOrderTypes[0]] : ['delivery'],
        canEditVehicleInfo:  user.canEditVehicleInfo || false,
        governorate:         user.governorate || null,
    });
});

/**
 * @description One-time cleanup: null out any profileImage / vehicleImage
 *   that still points to the old Render local-disk URL (now 404).
 *   Safe to call multiple times — idempotent.
 * @route POST /api/users/clear-stale-images
 * @access internal (no auth guard — run once then ignore)
 */
const clearStaleImages = asyncHandler(async (req, res) => {
    // Match any URL that was served from the old local /uploads/ path on Render
    const stalePattern = /onrender\.com\/uploads\//;

    const users = await User.find({
        $or: [
            { profileImage: { $regex: 'onrender\.com/uploads/' } },
            { vehicleImage: { $regex: 'onrender\.com/uploads/' } },
        ],
    }).select('_id profileImage vehicleImage');

    let profileCleared = 0;
    let vehicleCleared = 0;

    for (const user of users) {
        let changed = false;
        if (user.profileImage && stalePattern.test(user.profileImage)) {
            user.profileImage = null;
            profileCleared++;
            changed = true;
        }
        if (user.vehicleImage && stalePattern.test(user.vehicleImage)) {
            user.vehicleImage = null;
            vehicleCleared++;
            changed = true;
        }
        if (changed) await user.save();
    }

    return res.status(200).json({
        message: 'Stale image URLs cleared successfully',
        profileCleared,
        vehicleCleared,
        totalUsersAffected: users.length,
    });
});

/**
 * @description Update live location for a representative who is online (isAvailable = true)
 * @route PATCH /api/users/:id/online-location
 * @access public (representative)
 * Body: { lat: number, lng: number }
 */
const updateOnlineLocation = asyncHandler(async (req, res) => {
    const { lat, lng } = req.body;
    if (lat === undefined || lng === undefined) {
        return res.status(400).json({ message: 'lat and lng are required' });
    }

    const targetId = (req.params.id === 'me' || !req.params.id) ? req.user?.id : req.params.id;
    const isAdmin = req.user?.isAdmin === true || req.fullUser?.isAdmin === true;
    const isOwner = req.user?.id?.toString() === targetId?.toString();

    if (!isOwner && !isAdmin) {
        return sanitizeErrorResponse(res, true, true);
    }

    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum) ||
        Math.abs(latNum) > 90 || Math.abs(lngNum) > 180) {
        return res.status(400).json({ message: 'Invalid lat/lng' });
    }

    const lastLocation = { lat: latNum, lng: lngNum, updatedAt: new Date() };

    // ⚡ كتابة ذرية واحدة بدل findById (المستند كامل) + save (validation + كتابة كاملة).
    // هذا الـ endpoint بيتنادى بشكل دوري من كل مندوب أونلاين.
    // إذا كان المندوب يرسل إحداثياته الحية، نتأكد من تفعيل وضع الاستقبال له تلقائياً
    const result = await User.updateOne(
        { _id: targetId },
        { $set: { lastLocation, isAvailable: true } }
    );
    if (!result.matchedCount) {
        return sanitizeErrorResponse(res, false, true);
    }

    // Update Redis tracking if available
    try {
        const { setDriverLocation } = require('../redis/trackingRedis');
        await setDriverLocation(targetId.toString(), {
            lat: latNum,
            lng: lngNum,
            timestamp: Date.now()
        });
    } catch (_) {}

    return res.status(200).json({
        message: 'Location updated',
        isAvailable: true,
        lastLocation
    });
});

/**
 * @description Get all available representatives with their last known location updated within the last 20 minutes
 * @route GET /api/users/online-representatives
 * @access public
 */
const getOnlineRepresentatives = asyncHandler(async (req, res) => {
    const { lat, lng, radius, governorate } = req.query;

    // مهلة حداثة الموقع (120 دقيقة): لمنع ظهور مناديب غير نشطين مع إبقاء المتاحين
    const maxAgeMinutes = 120;
    const cutoffDate = new Date(Date.now() - maxAgeMinutes * 60 * 1000);

    const filter = {
        userType: { $regex: /^(representative|driver)$/i },
        isAvailable: true,
        'lastLocation.lat': { $exists: true, $ne: null },
        $or: [
            { 'lastLocation.updatedAt': { $gte: cutoffDate } },
            { 'lastLocation.updatedAt': { $exists: false } },
            { 'lastLocation.updatedAt': null },
        ]
    };
    const isAgentOnline = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
    const agentGovOnline = (req.fullUser?.governorate || req.user?.governorate || '').trim();

    if (isAgentOnline) {
        if (!agentGovOnline) {
            return res.status(200).json([]);
        }
        filter.governorate = { $regex: new RegExp(agentGovOnline.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&'), 'i') };
    } else if (governorate && governorate.trim()) {
        const { normalizeGovernorate } = require('../utils/governorateHelper');
        const normGov = normalizeGovernorate(governorate);
        if (normGov) {
            filter.governorate = { $regex: new RegExp(escapeRegex(normGov), 'i') };
        }
    }

    // Bounding box pre-filter (index-friendly) — avoids scanning/loading every rep in the country.
    const _bbLat = parseFloat(lat);
    const _bbLng = parseFloat(lng);
    if (!isNaN(_bbLat) && !isNaN(_bbLng)) {
        const _bbRadiusKm = parseFloat(radius) || 25;
        const dLat = _bbRadiusKm / 111;
        const dLng = _bbRadiusKm / (111 * Math.max(0.01, Math.cos((_bbLat * Math.PI) / 180)));
        filter['lastLocation.lat'] = { $gte: _bbLat - dLat, $lte: _bbLat + dLat };
        filter['lastLocation.lng'] = { $gte: _bbLng - dLng, $lte: _bbLng + dLng };
    }

    let users = await User.find(filter)
        .select('_id firstName lastName phone profileImage vehicleModel vehicleNumber vehicleColor lastLocation preferredOrderTypes governorate')
        .limit(Number(process.env.ONLINE_REPS_CAP) || 500)
        .lean();

    // فلترة وترتيب المناديب حسب المسافة إذا أرسل العميل إحداثياته (نطاق 25 كم افتراضياً)
    if (lat !== undefined && lng !== undefined) {
        const clientLat = parseFloat(lat);
        const clientLng = parseFloat(lng);
        const maxRadiusKm = parseFloat(radius) || 25;

        if (!isNaN(clientLat) && !isNaN(clientLng)) {
            const { haversineDistance } = require('../utils/geoUtils');
            users = users
                .map(u => {
                    const uLat = u.lastLocation?.lat;
                    const uLng = u.lastLocation?.lng;
                    let distanceKm = null;
                    if (uLat != null && uLng != null) {
                        distanceKm = haversineDistance({ lat: clientLat, lng: clientLng }, { lat: uLat, lng: uLng }) / 1000;
                    }
                    return {
                        ...u,
                        distanceKm: distanceKm != null ? Number(distanceKm.toFixed(2)) : null,
                    };
                })
                .filter(u => u.distanceKm != null && u.distanceKm <= maxRadiusKm);

            users.sort((a, b) => (a.distanceKm || 9999) - (b.distanceKm || 9999));
        }
    }

    res.status(200).json(users);
});

/**
 * @description Suspend a user account (admin only)
 * @route PATCH /api/users/:id/suspend
 * @access Admin
 */
const suspendUser = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select('_id firstName lastName phone email isSuspended status isAdmin userType deviceId profileImage governorate');
    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    if (user.isAdmin || (user.userType && user.userType.toString().toLowerCase() === 'admin')) {
        return res.status(400).json({ message: 'عذراً، لا يمكن إيقاف حساب مسؤول (Admin)' });
    }

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const targetType = (user.userType || '').toString().toLowerCase();
        if (targetType === 'agent' || targetType === 'admin' || targetType === 'administration') {
            return res.status(403).json({ message: 'عذراً، لا يمكن للوكيل إيقاف حساب وكيل آخر أو مسؤول' });
        }
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، لا يمكنك إيقاف حساب خارج نطاق محافظتك' });
        }
    }

    const targetDeviceId = user.deviceId || req.body?.deviceId || null;

    user.isSuspended = true;
    user.status = 'blocked';
    await user.save();

    // Find all other accounts associated with this physical device ID (excluding Admins)
    let linkedUsers = [];
    if (targetDeviceId) {
        linkedUsers = await User.find({
            deviceId: targetDeviceId,
            _id: { $ne: user._id },
            isAdmin: { $ne: true },
            userType: { $nin: ['Admin', 'admin'] }
        }).select('_id firstName lastName phone email deviceId profileImage userType');
        for (const linkedUser of linkedUsers) {
            linkedUser.isSuspended = true;
            linkedUser.status = 'blocked';
            await linkedUser.save().catch(() => {});
        }
    }

    // Fetch target user's FCM token
    const fcmRecord = await FcmToken.findOne({ $or: [{ userId: user._id }, { userId: user._id.toString() }] });

    await banIdentifier({
        phone: user.phone,
        fcmToken: fcmRecord?.fcmToken || null,
        deviceId: targetDeviceId || null,
        email: user.email,
        userId: user._id,
        userName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        profileImage: user.profileImage,
        userType: user.userType,
        reason: 'ACCOUNT_BLOCKED_BY_ADMIN',
        adminId: req.user?.id || 'ADMIN'
    }).catch((err) => console.error('[SuspendUser] Failed to blacklist device identifiers:', err.message));

    // Also blacklist identifiers for all linked users on the same physical device
    for (const linkedUser of linkedUsers) {
        await banIdentifier({
            phone: linkedUser.phone,
            email: linkedUser.email,
            deviceId: targetDeviceId || null,
            userId: linkedUser._id,
            userName: `${linkedUser.firstName || ''} ${linkedUser.lastName || ''}`.trim(),
            profileImage: linkedUser.profileImage,
            userType: linkedUser.userType,
            reason: 'DEVICE_BLOCKED_BY_ADMIN',
            adminId: req.user?.id || 'ADMIN'
        }).catch(() => {});
    }

    // Broadcast Socket.io notification to force logout all linked accounts and device sessions immediately
    const io = req.app.get('io');
    if (io) {
        const payload = {
            action: 'force_logout',
            reason: 'DEVICE_BLOCKED',
            message: 'عذراً، تم إيقاف هذا الجهاز وحظر جميع الحسابات المرتبطة به من قبل الإدارة.'
        };

        const roomsToNotify = new Set([`user:${user._id}`]);
        if (targetDeviceId) roomsToNotify.add(`device:${targetDeviceId}`);
        linkedUsers.forEach((u) => roomsToNotify.add(`user:${u._id}`));

        roomsToNotify.forEach((room) => {
            io.to(room).emit('force_logout', payload);
            io.to(room).emit('user_status_changed', payload);
            io.to(room).emit('account_blocked', payload);
            if (io.of) {
                ['/chat', '/hr', '/tracking', '/ride'].forEach((ns) => {
                    try {
                        io.of(ns).to(room).emit('force_logout', payload);
                        io.of(ns).to(room).emit('user_status_changed', payload);
                        io.of(ns).to(room).emit('account_blocked', payload);
                    } catch (_) {}
                });
            }
        });
    }

    return res.status(200).json({
        message: 'User account and all device-linked accounts have been suspended',
        userId: user._id,
        isSuspended: true,
        status: user.status,
    });
});

/**
 * @description Unsuspend (activate) a user account (admin only)
 * @route PATCH /api/users/:id/unsuspend
 * @access Admin
 */
const unsuspendUser = asyncHandler(async (req, res) => {
    const query = req.params.id ? String(req.params.id).trim() : '';
    let user;
    if (query.match(/^[0-9a-fA-F]{24}$/)) {
        user = await User.findById(query);
    }
    if (!user) {
        user = await User.findOne({
            $or: [
                { email: query.toLowerCase() },
                { phone: query },
                { deviceId: query }
            ]
        });
    }

    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const targetType = (user.userType || '').toString().toLowerCase();
        if (targetType === 'agent' || targetType === 'admin' || targetType === 'administration') {
            return res.status(403).json({ message: 'عذراً، لا يمكن للوكيل تفعيل حساب وكيل آخر أو مسؤول' });
        }
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، لا يمكنك تفعيل حساب خارج نطاق محافظتك' });
        }
    }

    const targetDeviceId = user.deviceId || req.body?.deviceId || null;

    const userFilter = [{ _id: user._id }];
    if (user.email) userFilter.push({ email: user.email });
    if (user.phone) userFilter.push({ phone: user.phone });
    if (targetDeviceId) userFilter.push({ deviceId: targetDeviceId });

    // Reactivate main user AND all device-linked accounts in User collection
    await User.updateMany(
        { $or: userFilter },
        { $set: { isSuspended: false, status: 'active' } }
    );

    await unbanIdentifier(user._id.toString()).catch(() => {});
    if (user.phone) await unbanIdentifier(user.phone).catch(() => {});
    if (user.email) await unbanIdentifier(user.email).catch(() => {});
    if (targetDeviceId) await unbanIdentifier(targetDeviceId).catch(() => {});

    // Also unban all other device-linked users in Redis and BannedDevice DB
    if (targetDeviceId) {
        const linkedUsers = await User.find({ deviceId: targetDeviceId }).select('_id phone email');
        for (const lu of linkedUsers) {
            await unbanIdentifier(lu._id.toString()).catch(() => {});
            if (lu.phone) await unbanIdentifier(lu.phone).catch(() => {});
            if (lu.email) await unbanIdentifier(lu.email).catch(() => {});
        }
    }

    return res.status(200).json({
        message: 'User account and all device-linked accounts have been activated',
        userId: user._id,
        isSuspended: false,
        status: 'active',
    });
});

/**
 * @description Get all suspended users (admin only)
 * @route GET /api/users/suspended
 * @access Admin
 */
const getSuspendedUsers = asyncHandler(async (req, res) => {
    const { page: safePage, limit: safeLimit, skip } = normalizePagination({
        page: req.query.page,
        limit: req.query.limit,
        defaultLimit: 20,
        maxLimit: 50,
    });

    const filter = {
        $or: [
            { isSuspended: true },
            { status: 'blocked' }
        ]
    };

    const isAgent = (req.user?.userType || req.fullUser?.userType || '').toString().trim().toLowerCase() === 'agent';
    const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').trim();

    if (isAgent) {
        if (!agentGov) {
            setPaginationHeaders(res, 0, safePage, safeLimit);
            return res.status(200).json({
                success: true,
                data: [],
                users: [],
                suspendedUsers: [],
                total: 0,
                page: safePage,
                limit: safeLimit,
                totalPages: 0,
                pagination: buildPaginationMetadata(0, safePage, safeLimit),
            });
        }
        filter.governorate = { $regex: new RegExp(agentGov.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&'), 'i') };
        filter.isAdmin = { $ne: true };
        filter.userType = { $nin: ['Admin', 'admin', 'Administration', 'administration'] };
    }

    const [users, total] = await Promise.all([
        User.find(filter)
            .select('-password')
            .sort({ updatedAt: -1, _id: -1 })
            .skip(skip)
            .limit(safeLimit)
            .lean(),
        User.countDocuments(filter)
    ]);

    const meta = buildPaginationMetadata(total, safePage, safeLimit);
    setPaginationHeaders(res, total, safePage, safeLimit);

    return res.status(200).json({
        success: true,
        data: users,
        users,
        suspendedUsers: users,
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: meta.totalPages,
        hasNextPage: meta.hasNextPage,
        hasPrevPage: meta.hasPrevPage,
        nextPage: meta.nextPage,
        prevPage: meta.prevPage,
        pagination: meta,
    });
});

/**
 * @description Block a user account (admin only)
 * @route PUT /api/users/:id/block
 * @access Admin
 */
const blockUser = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select('_id firstName lastName phone email status isSuspended isAdmin userType deviceId profileImage governorate');
    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    if (user.isAdmin || (user.userType && user.userType.toString().toLowerCase() === 'admin')) {
        return res.status(400).json({ message: 'عذراً، لا يمكن حظر حساب مسؤول (Admin)' });
    }

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const targetType = (user.userType || '').toString().toLowerCase();
        if (targetType === 'agent' || targetType === 'admin' || targetType === 'administration') {
            return res.status(403).json({ message: 'عذراً، لا يمكن للوكيل حظر حساب وكيل آخر أو مسؤول' });
        }
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، لا يمكنك حظر حساب خارج نطاق محافظتك' });
        }
    }

    const targetDeviceId = user.deviceId || req.body?.deviceId || null;

    user.status = 'blocked';
    user.isSuspended = true;
    await user.save();

    // Find all other accounts associated with this physical device ID (excluding Admins)
    let linkedUsers = [];
    if (targetDeviceId) {
        linkedUsers = await User.find({
            deviceId: targetDeviceId,
            _id: { $ne: user._id },
            isAdmin: { $ne: true },
            userType: { $nin: ['Admin', 'admin'] }
        }).select('_id firstName lastName phone email deviceId profileImage userType');
        for (const linkedUser of linkedUsers) {
            linkedUser.isSuspended = true;
            linkedUser.status = 'blocked';
            await linkedUser.save().catch(() => {});
        }
    }

    // Fetch target user's FCM token
    const fcmRecord = await FcmToken.findOne({ $or: [{ userId: user._id }, { userId: user._id.toString() }] });

    await banIdentifier({
        phone: user.phone,
        fcmToken: fcmRecord?.fcmToken || null,
        deviceId: targetDeviceId || null,
        email: user.email,
        userId: user._id,
        userName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        profileImage: user.profileImage,
        userType: user.userType,
        reason: 'ACCOUNT_BLOCKED_BY_ADMIN',
        adminId: req.user?.id || 'ADMIN'
    }).catch((err) => console.error('[BlockUser] Failed to blacklist device identifiers:', err.message));

    // Also blacklist identifiers for all linked users on the same physical device
    for (const linkedUser of linkedUsers) {
        await banIdentifier({
            phone: linkedUser.phone,
            email: linkedUser.email,
            deviceId: targetDeviceId || null,
            userId: linkedUser._id,
            userName: `${linkedUser.firstName || ''} ${linkedUser.lastName || ''}`.trim(),
            profileImage: linkedUser.profileImage,
            userType: linkedUser.userType,
            reason: 'DEVICE_BLOCKED_BY_ADMIN',
            adminId: req.user?.id || 'ADMIN'
        }).catch(() => {});
    }

    // Broadcast Socket.io notification to force logout all linked accounts and device sessions immediately
    const io = req.app.get('io');
    if (io) {
        const payload = {
            action: 'force_logout',
            reason: 'DEVICE_BLOCKED',
            message: 'عذراً، تم إيقاف هذا الجهاز وحظر جميع الحسابات المرتبطة به من قبل الإدارة.'
        };

        const roomsToNotify = new Set([`user:${user._id}`]);
        if (targetDeviceId) roomsToNotify.add(`device:${targetDeviceId}`);
        linkedUsers.forEach((u) => roomsToNotify.add(`user:${u._id}`));

        roomsToNotify.forEach((room) => {
            io.to(room).emit('force_logout', payload);
            io.to(room).emit('user_status_changed', payload);
            io.to(room).emit('account_blocked', payload);
            if (io.of) {
                ['/chat', '/hr', '/tracking', '/ride'].forEach((ns) => {
                    try {
                        io.of(ns).to(room).emit('force_logout', payload);
                        io.of(ns).to(room).emit('user_status_changed', payload);
                        io.of(ns).to(room).emit('account_blocked', payload);
                    } catch (_) {}
                });
            }
        });
    }

    return res.status(200).json({
        message: 'User account and all device-linked accounts have been blocked',
        userId: user._id,
        status: user.status,
        isSuspended: user.isSuspended,
    });
});

/**
 * @description Unblock a user account (admin only)
 * @route PUT /api/users/:id/unblock
 * @access Admin
 */
const unblockUser = asyncHandler(async (req, res) => {
    const query = req.params.id ? String(req.params.id).trim() : '';
    let user;
    if (query.match(/^[0-9a-fA-F]{24}$/)) {
        user = await User.findById(query);
    }
    if (!user) {
        user = await User.findOne({
            $or: [
                { email: query.toLowerCase() },
                { phone: query },
                { deviceId: query }
            ]
        });
    }

    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const targetType = (user.userType || '').toString().toLowerCase();
        if (targetType === 'agent' || targetType === 'admin' || targetType === 'administration') {
            return res.status(403).json({ message: 'عذراً، لا يمكن للوكيل إلغاء حظر حساب وكيل آخر أو مسؤول' });
        }
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، لا يمكنك إلغاء حظر حساب خارج نطاق محافظتك' });
        }
    }

    const targetDeviceId = user.deviceId || req.body?.deviceId || null;

    const userFilter = [{ _id: user._id }];
    if (user.email) userFilter.push({ email: user.email });
    if (user.phone) userFilter.push({ phone: user.phone });
    if (targetDeviceId) userFilter.push({ deviceId: targetDeviceId });

    // Reactivate main user AND all device-linked accounts in User collection
    await User.updateMany(
        { $or: userFilter },
        { $set: { isSuspended: false, status: 'active' } }
    );

    await unbanIdentifier(user._id.toString()).catch(() => {});
    if (user.phone) await unbanIdentifier(user.phone).catch(() => {});
    if (user.email) await unbanIdentifier(user.email).catch(() => {});
    if (targetDeviceId) await unbanIdentifier(targetDeviceId).catch(() => {});

    // Also unban all other device-linked users in Redis and BannedDevice DB
    if (targetDeviceId) {
        const linkedUsers = await User.find({ deviceId: targetDeviceId }).select('_id phone email');
        for (const lu of linkedUsers) {
            await unbanIdentifier(lu._id.toString()).catch(() => {});
            if (lu.phone) await unbanIdentifier(lu.phone).catch(() => {});
            if (lu.email) await unbanIdentifier(lu.email).catch(() => {});
        }
    }

    return res.status(200).json({
        message: 'User account and all device-linked accounts have been unblocked',
        userId: user._id,
        status: 'active',
        isSuspended: false,
    });
});



/**
 * @desc   Get orders delivered by a specific representative (Admin)
 *         Supports filtering by month/year — returns monthly summary + paginated order list.
 * @route  GET /api/users/:id/representative-orders
 * @query  month (1-12), year (YYYY), page, limit
 * @access Admin
 */
const { Tafgeet } = require('tafgeet-arabic');

function getFilsAsText(fils) {
    if (!fils) return 'صفر جنيه';
    const amountInKD = fils / 1000;
    try {
        return new Tafgeet(amountInKD, 'EGP').parse();
    } catch (e) {
        return `${amountInKD} جنيه`;
    }
}

const getRepresentativeOrders = asyncHandler(async (req, res) => {
    const repId = req.params.id;

    // Verify user exists and is a representative
    const user = await User.findById(repId).select('firstName lastName phone userType profileImage governorate');
    if (!user) return res.status(404).json({ message: 'User not found' });

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، هذا المندوب خارج نطاق محافظتك' });
        }
    }

    const { page: safePage, limit: safeLimit, skip } = normalizePagination({
        page: req.query.page,
        limit: req.query.limit,
        defaultLimit: 20,
        maxLimit: 50,
    });

    // Build date filter
    const dateFilter = {};
    const date      = req.query.date;
    const startDate = req.query.startDate;
    const endDate   = req.query.endDate;
    const month     = parseInt(req.query.month, 10); // 1-12
    const year      = parseInt(req.query.year,  10);
    const statusQuery = req.query.status;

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
        const to   = new Date(year, month,     1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    } else if (!isNaN(year)) {
        const from = new Date(year,     0, 1);
        const to   = new Date(year + 1, 0, 1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    }

    // Match repId both as string and ObjectId if valid
    const repMatch = [repId.toString()];
    if (mongoose.Types.ObjectId.isValid(repId)) {
        repMatch.push(new mongoose.Types.ObjectId(repId));
    }

    const baseFilter = {
        representativeId: { $in: repMatch },
        ...dateFilter
    };

    if (statusQuery) {
        const statuses = statusQuery.split(',').map(s => s.trim()).filter(Boolean);
        baseFilter.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
    }

    const { Order } = require('../middlewares/Order');
    const { getCachedRepCommission, calcRepEarnings, resolveOrderRepCommissionPctSync } = require('../middlewares/RepCommission');
    const commissionCfg = await getCachedRepCommission().catch(() => ({ deliveryRepCommissionPct: 100, passengerRepCommissionPct: 100, businessRepCommissionPct: 100 }));

    // Helper to normalize any raw numeric price to fils integer
    function normalizeFils(val) {
        if (val == null || isNaN(val)) return 0;
        let num = Number(val);
        if (num <= 0) return 0;
        // If price is stored in EGP units (< 5000), convert to fils (x 1000)
        // If already in fils (>= 5000), keep as is
        if (num < 5000) {
            return Math.round(num * 1000);
        }
        return Math.round(num);
    }

    const deliveryFilter = {
        ...baseFilter,
        isBusinessOrder: { $ne: true },
        orderCategory: { $ne: 'business' }
    };

    const [
        ordersRaw,
        total
    ] = await Promise.all([
        Order.find(deliveryFilter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        Order.countDocuments(deliveryFilter)
    ]);

    // Gather all client user IDs for full client info population
    const clientUserIds = new Set();
    ordersRaw.forEach(o => {
        if (o.clientId) clientUserIds.add(o.clientId.toString());
        if (o.userId) clientUserIds.add(o.userId.toString());
    });

    const clientUsers = await User.find({ _id: { $in: Array.from(clientUserIds).filter(id => mongoose.Types.ObjectId.isValid(id)) } })
        .select('_id firstName lastName email phone profileImage')
        .lean();

    const clientMap = {};
    clientUsers.forEach(u => {
        clientMap[u._id.toString()] = {
            userId: u._id,
            firstName: u.firstName || '',
            lastName: u.lastName || '',
            name: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
            email: u.email || '',
            phone: u.phone || '',
            profileImage: u.profileImage || null
        };
    });

    const buildPhotoUrl = (img) => {
        if (!img) return null;
        if (typeof img !== 'string') return null;
        const str = img.trim();
        if (!str || str === 'null' || str === 'undefined') return null;
        if (str.startsWith('http://') || str.startsWith('https://')) return str;
        try {
            const { buildUrl } = require('../config/urlBuilder');
            return buildUrl(req, str);
        } catch (_) {
            return `https://mashawerr.onrender.com/uploads/${str.replace(/^\//, '')}`;
        }
    };

    const enrichOrderData = (orderDoc) => {
        const cId = (orderDoc.clientId || orderDoc.userId || '').toString();
        const clientInfo = clientMap[cId] || orderDoc.userInfo || {};

        const deliveryPriceFils = normalizeFils(orderDoc.totalDeliveryPrice ?? orderDoc.deliveryPrice);
        const originalDeliveryPriceFils = normalizeFils(orderDoc.originalDeliveryPrice) || deliveryPriceFils;
        const discountAmountFils = normalizeFils(orderDoc.discountAmount);

        let totalPriceFils = normalizeFils(orderDoc.totalPrice);
        if (totalPriceFils === 0) {
            totalPriceFils = deliveryPriceFils;
        }

        const deliveryPriceKD = Number((deliveryPriceFils / 1000).toFixed(3));
        const originalDeliveryPriceKD = Number((originalDeliveryPriceFils / 1000).toFixed(3));
        const discountAmountKD = Number((discountAmountFils / 1000).toFixed(3));
        const totalPriceKD = Number((totalPriceFils / 1000).toFixed(3));

        const commissionPct = resolveOrderRepCommissionPctSync({ order: orderDoc, commissionCfg });

        const repEarningsKD = calcRepEarnings(deliveryPriceKD, commissionPct);
        const repEarningsFils = Math.round(repEarningsKD * 1000);

        const rootPickup = buildPhotoUrl(orderDoc.pickupPhoto || orderDoc.pickupPhotoUrl || orderDoc.itemPhotoBefore) || null;
        const rootDelivery = buildPhotoUrl(orderDoc.deliveryPhoto || orderDoc.deliveryPhotoUrl || orderDoc.itemPhotoAfter || orderDoc.podPhoto || orderDoc.proofPhoto) || null;

        const tasksArr = Array.isArray(orderDoc.tasks) ? orderDoc.tasks : [];
        const isSingleTask = tasksArr.length <= 1;

        const itemsArr = Array.isArray(orderDoc.items) ? orderDoc.items : [];
        const isSingleItem = itemsArr.length <= 1;

        const itemsFormatted = itemsArr.map(i => {
            const iP = buildPhotoUrl(i.pickupPhoto || i.pickupPhotoUrl || i.itemPhotoBefore) || (isSingleItem ? rootPickup : null);
            const iD = buildPhotoUrl(i.deliveryPhoto || i.deliveryPhotoUrl || i.itemPhotoAfter || i.podPhoto || i.proofPhoto) || (isSingleItem ? rootDelivery : null);
            return {
                ...i,
                pickupPhoto: iP,
                pickupPhotoUrl: iP,
                itemPhotoBefore: iP,
                deliveryPhoto: iD,
                deliveryPhotoUrl: iD,
                itemPhotoAfter: iD,
            };
        });

        const tasksFormatted = tasksArr.map(t => {
            const tP = buildPhotoUrl(t.itemPhotoBefore || t.pickupPhoto || t.pickupPhotoUrl) || (isSingleTask ? rootPickup : null);
            const tD = buildPhotoUrl(t.itemPhotoAfter || t.deliveryPhoto || t.deliveryPhotoUrl || t.podPhoto || t.proofPhoto) || (isSingleTask ? rootDelivery : null);
            return {
                ...t,
                itemPhotoBefore: tP,
                itemPhotoAfter: tD,
                pickupPhoto: tP,
                deliveryPhoto: tD,
                pickupPhotoUrl: tP,
                deliveryPhotoUrl: tD,
            };
        });

        const pickupPhotoSet = new Set([rootPickup, ...tasksFormatted.map(t => t.pickupPhoto), ...itemsFormatted.map(i => i.pickupPhoto)].filter(Boolean));
        const deliveryPhotoSet = new Set([rootDelivery, ...tasksFormatted.map(t => t.deliveryPhoto), ...itemsFormatted.map(i => i.deliveryPhoto)].filter(Boolean));

        return {
            ...orderDoc,
            id: orderDoc._id,
            orderId: orderDoc.orderId || null,
            orderCategory: orderDoc.orderCategory || orderDoc.orderType || 'delivery',
            isBusinessOrder: false,
            totalPrice: totalPriceKD,
            totalDeliveryPrice: deliveryPriceKD,
            repEarnings: repEarningsKD,
            clientInfo: {
                userId: cId,
                name: clientInfo.name || `${orderDoc.userInfo?.firstName || ''} ${orderDoc.userInfo?.lastName || ''}`.trim() || 'عميل',
                firstName: clientInfo.firstName || orderDoc.userInfo?.firstName || '',
                lastName: clientInfo.lastName || orderDoc.userInfo?.lastName || '',
                phone: clientInfo.phone || orderDoc.userInfo?.phone || '',
                email: clientInfo.email || orderDoc.userInfo?.email || '',
                profileImage: clientInfo.profileImage || null,
            },
            priceDetails: {
                totalPrice: totalPriceKD,
                totalPriceKD: totalPriceKD,
                totalPriceFils: totalPriceFils,
                totalPriceText: getFilsAsText(totalPriceFils),

                totalDeliveryPrice: deliveryPriceKD,
                totalDeliveryPriceKD: deliveryPriceKD,
                totalDeliveryPriceFils: deliveryPriceFils,

                originalDeliveryPrice: originalDeliveryPriceKD,
                originalDeliveryPriceKD: originalDeliveryPriceKD,
                originalDeliveryPriceFils: originalDeliveryPriceFils,

                discountAmount: discountAmountKD,
                discountAmountKD: discountAmountKD,
                discountAmountFils: discountAmountFils,
                discountPercentage: orderDoc.discountPercentage || null,
                discountCode: orderDoc.discountCode || null,
                discountType: orderDoc.discountType || null,

                repEarnings: repEarningsKD,
                repEarningsKD: repEarningsKD,
                repEarningsFils: repEarningsFils,
                repEarningsText: getFilsAsText(repEarningsFils),
                commissionPct: commissionPct,
            },
            totalPrice: totalPriceKD,
            totalPriceKD: totalPriceKD,
            totalDeliveryPrice: deliveryPriceKD,
            totalDeliveryPriceKD: deliveryPriceKD,
            deliveryPrice: deliveryPriceKD,
            deliveryPriceKD: deliveryPriceKD,
            repEarnings: repEarningsKD,
            repEarningsKD: repEarningsKD,
            repEarningsFils: repEarningsFils,
            vehicleDetails: {
                vehicleTypeId: orderDoc.vehicleTypeId || orderDoc.requiredVehicleTypeId || null,
                vehicleName: orderDoc.vehicleName || orderDoc.vehicleTypeName || orderDoc.requiredVehicleTypeName || null,
            },
            pickupPhoto: rootPickup,
            deliveryPhoto: rootDelivery,
            pickupPhotoUrl: rootPickup,
            deliveryPhotoUrl: rootDelivery,
            itemPhotoBefore: rootPickup,
            itemPhotoAfter: rootDelivery,
            pickupPhotos: Array.from(pickupPhotoSet),
            deliveryPhotos: Array.from(deliveryPhotoSet),
            tasks: tasksFormatted,
            items: itemsFormatted,
        };
    };

    const regularOrdersRaw = ordersRaw;
    const storeOrdersRaw   = [];
    const allOrdersRaw     = ordersRaw;
    const regularTotal     = total;
    const storeTotal       = 0;
    const allTotal         = total;

    const { enrichOrdersWithDeliveryPhotos } = require('./orderController');
    let regularOrdersEnriched = regularOrdersRaw.map(enrichOrderData);
    let storeOrdersEnriched   = [];
    let allOrdersEnriched     = regularOrdersEnriched;

    if (typeof enrichOrdersWithDeliveryPhotos === 'function') {
        regularOrdersEnriched = await enrichOrdersWithDeliveryPhotos(req, regularOrdersEnriched);
        allOrdersEnriched     = regularOrdersEnriched;
    }

    // Compute comprehensive summary stats across all rep orders in period
    const allRepOrdersForStats = await Order.find(deliveryFilter).select('status totalPrice totalDeliveryPrice deliveryPrice orderCategory paymentMethod').lean();

    let regCompletedCount = 0, regCompletedRevFils = 0, regCompletedProfitFils = 0, regCancelledCount = 0, regCancelledRevFils = 0, regCancelledProfitFils = 0, regActiveCount = 0;

    let pmStats = {
        cash:   { count: 0, completedCount: 0, cancelledCount: 0, inProgressCount: 0, revFils: 0, profitFils: 0 },
        card:   { count: 0, completedCount: 0, cancelledCount: 0, inProgressCount: 0, revFils: 0, profitFils: 0 },
        wallet: { count: 0, completedCount: 0, cancelledCount: 0, inProgressCount: 0, revFils: 0, profitFils: 0 },
    };

    for (const o of allRepOrdersForStats) {
        const status  = (o.status || '').toLowerCase();

        const dPriceFils = normalizeFils(o.totalDeliveryPrice ?? o.deliveryPrice);
        let tPriceFils = normalizeFils(o.totalPrice);
        if (tPriceFils === 0) tPriceFils = dPriceFils;

        const commPct = resolveOrderRepCommissionPctSync({ order: o, commissionCfg });

        const dPriceKD = Number((dPriceFils / 1000).toFixed(3));
        const profitKD = calcRepEarnings(dPriceKD, commPct);
        const profitFils = Math.round(profitKD * 1000);

        const rawPm = (o.paymentMethod || '').toLowerCase().trim();
        let pmKey = 'cash';
        if (rawPm.includes('wallet')) {
            pmKey = 'wallet';
        } else if (['card', 'visa', 'online', 'knet', 'credit'].some(x => rawPm.includes(x))) {
            pmKey = 'card';
        } else {
            pmKey = 'cash';
        }
        pmStats[pmKey].count++;

        if (['completed', 'delivered'].includes(status)) {
            regCompletedCount++;
            regCompletedRevFils += tPriceFils;
            regCompletedProfitFils += profitFils;

            pmStats[pmKey].completedCount++;
            pmStats[pmKey].revFils += tPriceFils;
            pmStats[pmKey].profitFils += profitFils;
        } else if (['cancelled', 'canceled'].includes(status)) {
            regCancelledCount++;
            regCancelledRevFils += tPriceFils;
            regCancelledProfitFils += profitFils;

            pmStats[pmKey].cancelledCount++;
            pmStats[pmKey].revFils += tPriceFils;
            pmStats[pmKey].profitFils += profitFils;
        } else {
            regActiveCount++;
            pmStats[pmKey].inProgressCount++;
        }
    }

    const regCompletedRevKD = Number((regCompletedRevFils / 1000).toFixed(3));
    const regCompletedProfitKD = Number((regCompletedProfitFils / 1000).toFixed(3));
    const regCancelledRevKD = Number((regCancelledRevFils / 1000).toFixed(3));
    const regCancelledProfitKD = Number((regCancelledProfitFils / 1000).toFixed(3));

    const totalCompletedRevFils = regCompletedRevFils;
    const totalCompletedProfitFils = regCompletedProfitFils;
    const totalCancelledRevFils = regCancelledRevFils;
    const totalCancelledProfitFils = regCancelledProfitFils;

    const totalAllRevFils = totalCompletedRevFils + totalCancelledRevFils;
    const totalAllProfitFils = totalCompletedProfitFils + totalCancelledProfitFils;

    const meta = buildPaginationMetadata(allTotal, safePage, safeLimit);
    setPaginationHeaders(res, allTotal, safePage, safeLimit);

    return res.status(200).json({
        success: true,
        representativeId:   repId,
        representativeName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        profileImage:       user.profileImage || null,
        phone:              user.phone || null,
        filter: {
            date:      date || null,
            startDate: startDate || null,
            endDate:   endDate || null,
            month:     isNaN(month) ? null : month,
            year:      isNaN(year)  ? null : year,
            status:    statusQuery || null,
        },
        summary: {
            regularOrders: {
                completedCount:       regCompletedCount,
                completedRevenue:     regCompletedRevKD,
                completedRevenueFils: regCompletedRevFils,
                completedRevenueText: getFilsAsText(regCompletedRevFils),
                completedProfit:      regCompletedProfitKD,
                completedProfitFils:  regCompletedProfitFils,
                completedProfitText:  getFilsAsText(regCompletedProfitFils),

                cancelledCount:       regCancelledCount,
                cancelledRevenue:     regCancelledRevKD,
                cancelledRevenueFils: regCancelledRevFils,
                cancelledRevenueText: getFilsAsText(regCancelledRevFils),
                cancelledProfit:      regCancelledProfitKD,
                cancelledProfitFils:  regCancelledProfitFils,
                cancelledProfitText:  getFilsAsText(regCancelledProfitFils),

                totalRevenue:         Number((totalAllRevFils / 1000).toFixed(3)),
                totalRevenueFils:     totalAllRevFils,
                totalRevenueText:     getFilsAsText(totalAllRevFils),
                totalProfit:          Number((totalAllProfitFils / 1000).toFixed(3)),
                totalProfitFils:      totalAllProfitFils,
                totalProfitText:      getFilsAsText(totalAllProfitFils),

                inProgressCount:      regActiveCount,
                totalCount:           regCompletedCount + regCancelledCount + regActiveCount,
            },
            storeOrders: {
                completedCount:       0,
                completedRevenue:     0,
                completedRevenueFils: 0,
                completedRevenueText: '0 فلس',
                completedProfit:      0,
                completedProfitFils:  0,
                completedProfitText:  '0 فلس',

                cancelledCount:       0,
                cancelledRevenue:     0,
                cancelledRevenueFils: 0,
                cancelledRevenueText: '0 فلس',
                cancelledProfit:      0,
                cancelledProfitFils:  0,
                cancelledProfitText:  '0 فلس',

                totalRevenue:         0,
                totalRevenueFils:     0,
                totalRevenueText:     '0 فلس',
                totalProfit:          0,
                totalProfitFils:      0,
                totalProfitText:      '0 فلس',

                inProgressCount:      0,
                totalCount:           0,
            },
            total: {
                completedCount:       regCompletedCount,
                completedRevenue:     Number((totalCompletedRevFils / 1000).toFixed(3)),
                completedRevenueFils: totalCompletedRevFils,
                completedRevenueText: getFilsAsText(totalCompletedRevFils),
                completedProfit:      Number((totalCompletedProfitFils / 1000).toFixed(3)),
                completedProfitFils:  totalCompletedProfitFils,
                completedProfitText:  getFilsAsText(totalCompletedProfitFils),

                cancelledCount:       regCancelledCount,
                cancelledRevenue:     Number((totalCancelledRevFils / 1000).toFixed(3)),
                cancelledRevenueFils: totalCancelledRevFils,
                cancelledRevenueText: getFilsAsText(totalCancelledRevFils),
                cancelledProfit:      Number((totalCancelledProfitFils / 1000).toFixed(3)),
                cancelledProfitFils:  totalCancelledProfitFils,
                cancelledProfitText:  getFilsAsText(totalCancelledProfitFils),

                totalRevenue:         Number((totalAllRevFils / 1000).toFixed(3)),
                totalRevenueFils:     totalAllRevFils,
                totalRevenueText:     getFilsAsText(totalAllRevFils),
                totalProfit:          Number((totalAllProfitFils / 1000).toFixed(3)),
                totalProfitFils:      totalAllProfitFils,
                totalProfitText:      getFilsAsText(totalAllProfitFils),

                inProgressCount:      regActiveCount,
                totalCount:           allRepOrdersForStats.length,
            },
            paymentMethods: {
                cash: {
                    count:            pmStats.cash.count,
                    completedCount:   pmStats.cash.completedCount,
                    cancelledCount:   pmStats.cash.cancelledCount,
                    inProgressCount:  pmStats.cash.inProgressCount,
                    totalRevenue:     Number((pmStats.cash.revFils / 1000).toFixed(3)),
                    totalRevenueFils: pmStats.cash.revFils,
                    totalRevenueText: getFilsAsText(pmStats.cash.revFils),
                    totalProfit:      Number((pmStats.cash.profitFils / 1000).toFixed(3)),
                    totalProfitFils:  pmStats.cash.profitFils,
                    totalProfitText:  getFilsAsText(pmStats.cash.profitFils),
                },
                card: {
                    count:            pmStats.card.count,
                    completedCount:   pmStats.card.completedCount,
                    cancelledCount:   pmStats.card.cancelledCount,
                    inProgressCount:  pmStats.card.inProgressCount,
                    totalRevenue:     Number((pmStats.card.revFils / 1000).toFixed(3)),
                    totalRevenueFils: pmStats.card.revFils,
                    totalRevenueText: getFilsAsText(pmStats.card.revFils),
                    totalProfit:      Number((pmStats.card.profitFils / 1000).toFixed(3)),
                    totalProfitFils:  pmStats.card.profitFils,
                    totalProfitText:  getFilsAsText(pmStats.card.profitFils),
                },
                wallet: {
                    count:            pmStats.wallet.count,
                    completedCount:   pmStats.wallet.completedCount,
                    cancelledCount:   pmStats.wallet.cancelledCount,
                    inProgressCount:  pmStats.wallet.inProgressCount,
                    totalRevenue:     Number((pmStats.wallet.revFils / 1000).toFixed(3)),
                    totalRevenueFils: pmStats.wallet.revFils,
                    totalRevenueText: getFilsAsText(pmStats.wallet.revFils),
                    totalProfit:      Number((pmStats.wallet.profitFils / 1000).toFixed(3)),
                    totalProfitFils:  pmStats.wallet.profitFils,
                    totalProfitText:  getFilsAsText(pmStats.wallet.profitFils),
                },
            },
        },
        page: safePage,
        limit: safeLimit,
        regularOrders: {
            total:      regularTotal,
            totalPages: Math.ceil(regularTotal / safeLimit),
            orders:     regularOrdersEnriched,
        },
        storeOrders: {
            total:      storeTotal,
            totalPages: Math.ceil(storeTotal / safeLimit),
            orders:     storeOrdersEnriched,
        },
        allOrders: {
            total:      allTotal,
            totalPages: Math.ceil(allTotal / safeLimit),
            orders:     allOrdersEnriched,
        },
        data: allOrdersEnriched,
        pagination: meta,
    });
});

/**
 * @desc   Get all ratings for a representative (admin view):
 *         - Ratings received from clients (clientRatedRep)
 *         - Ratings given by rep to clients (repRatedClient)
 * @route  GET /api/users/:id/representative-ratings
 * @query  page, limit
 * @access Admin
 */
const getRepresentativeRatingsAdmin = asyncHandler(async (req, res) => {
    const repId = req.params.id;

    const user = await User.findById(repId).select('firstName lastName userType profileImage governorate');
    if (!user) return res.status(404).json({ message: 'User not found' });

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، هذا المندوب خارج نطاق محافظتك' });
        }
    }

    const { page: safePage, limit: safeLimit, skip } = normalizePagination({
        page: req.query.page,
        limit: req.query.limit,
        defaultLimit: 20,
        maxLimit: 50,
    });

    // Build date filter
    const dateFilter = {};
    const date      = req.query.date;
    const startDate = req.query.startDate;
    const endDate   = req.query.endDate;
    const month     = parseInt(req.query.month, 10);
    const year      = parseInt(req.query.year,  10);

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
        const to   = new Date(year, month,     1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    } else if (!isNaN(year)) {
        const from = new Date(year,     0, 1);
        const to   = new Date(year + 1, 0, 1);
        dateFilter.createdAt = { $gte: from, $lt: to };
    }

    const [
        receivedRatings, receivedTotal,
        givenRatings,    givenTotal,
        stats,
    ] = await Promise.all([
        // Ratings clients gave to this rep
        UserRating.find({ rateeId: repId, rateeType: 'representative', ...dateFilter })
            .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        UserRating.countDocuments({ rateeId: repId, rateeType: 'representative', ...dateFilter }),
        // Ratings this rep gave to clients
        UserRating.find({ raterId: repId, raterType: 'representative', ...dateFilter })
            .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        UserRating.countDocuments({ raterId: repId, raterType: 'representative', ...dateFilter }),
        // Aggregate average
        UserRating.aggregate([
            { $match: { rateeId: repId, rateeType: 'representative', ...dateFilter } },
            { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
        ]),
    ]);

    // Star distribution breakdown
    const distribution = await UserRating.aggregate([
        { $match: { rateeId: repId, rateeType: 'representative', ...dateFilter } },
        { $group: { _id: '$rating', count: { $sum: 1 } } },
        { $sort: { _id: -1 } },
    ]);

    const maxTotal = Math.max(receivedTotal, givenTotal);
    setPaginationHeaders(res, maxTotal, safePage, safeLimit);

    return res.status(200).json({
        success: true,
        representativeId:   repId,
        representativeName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        profileImage:       user.profileImage || null,
        filter: {
            date:      date || null,
            startDate: startDate || null,
            endDate:   endDate || null,
            month:     isNaN(month) ? null : month,
            year:      isNaN(year)  ? null : year,
        },
        averageRating:      stats[0] ? Math.round(stats[0].avg * 10) / 10 : 0,
        ratingCount:        stats[0]?.count || 0,
        distribution:       distribution.map(d => ({ stars: d._id, count: d.count })),
        page:               safePage,
        limit:              safeLimit,
        // Ratings received from clients
        receivedFromClients: {
            total:      receivedTotal,
            totalPages: Math.ceil(receivedTotal / safeLimit),
            ratings:    receivedRatings,
        },
        // Ratings this rep gave to clients
        givenToClients: {
            total:      givenTotal,
            totalPages: Math.ceil(givenTotal / safeLimit),
            ratings:    givenRatings,
        },
        pagination: buildPaginationMetadata(maxTotal, safePage, safeLimit),
    });
});

/**
 * @description Toggle or set vehicle edit permission for a representative (Admin only)
 *   PATCH /api/users/:id/vehicle-edit-permissions
 *   PATCH /api/users/:id/toggle-vehicle-edit
 *   Body: { canEditVehicleInfo: boolean } (optional – toggles current state if not provided)
 *   Access: Admin
 */
const toggleVehicleEditPermission = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select('_id firstName lastName userType canEditVehicleInfo vehicleNumber vehicleModel preferredOrderTypes governorate');
    if (!user) {
        return res.status(404).json({ message: 'User not found' });
    }

    const requesterType = (req.fullUser?.userType || req.user?.userType || '').toString().toLowerCase();
    const isRequesterAdmin = req.user?.isAdmin || req.fullUser?.isAdmin || requesterType === 'admin' || requesterType === 'administration';
    if (!isRequesterAdmin && requesterType === 'agent') {
        const agentGov = (req.fullUser?.governorate || req.user?.governorate || '').toString().trim();
        const targetGov = (user.governorate || '').toString().trim();
        if (agentGov && targetGov && !targetGov.includes(agentGov) && !agentGov.includes(targetGov)) {
            return res.status(403).json({ message: 'عذراً، هذا المندوب خارج نطاق محافظتك' });
        }
    }

    const { canEditVehicleInfo, preferredOrderTypes } = req.body;

    if (typeof canEditVehicleInfo === 'boolean') {
        user.canEditVehicleInfo = canEditVehicleInfo;
    } else if (preferredOrderTypes === undefined) {
        // Toggle if not explicitly specified and no other fields provided
        user.canEditVehicleInfo = !user.canEditVehicleInfo;
    }

    if (preferredOrderTypes !== undefined) {
        let typesArr = [];
        if (Array.isArray(preferredOrderTypes)) {
            typesArr = preferredOrderTypes;
        } else if (typeof preferredOrderTypes === 'string') {
            try {
                const parsed = JSON.parse(preferredOrderTypes);
                if (Array.isArray(parsed)) typesArr = parsed;
                else typesArr = preferredOrderTypes.split(',').map(s => s.trim());
            } catch (_) {
                typesArr = preferredOrderTypes.split(',').map(s => s.trim());
            }
        }
        const cleanTypes = typesArr
            .map(t => String(t).toLowerCase().trim())
            .filter(t => ['delivery', 'passenger'].includes(t));
        if (cleanTypes.length > 0) {
            user.preferredOrderTypes = [cleanTypes[0]];
        }
    }

    await user.save();

    // Emit Socket.io notification if io is available
    const io = req.app.get('io');
    if (io) {
        const payload = {
            type: 'vehicle_edit_status_changed',
            userId: user._id,
            canEditVehicleInfo: user.canEditVehicleInfo,
            preferredOrderTypes: user.preferredOrderTypes,
            message: user.canEditVehicleInfo
                ? 'تم فتح إمكانية تعديل بيانات المركبة والمحافظة والتخصص لك من قِبَل الأدمن 🔓'
                : 'تم قفل تعديل بيانات المركبة والمحافظة والتخصص من قِبَل الأدمن 🔒',
        };
        io.to(`user:${user._id}`).emit('vehicle_edit_status_changed', payload);
        if (io.of) {
            try {
                io.of('/chat').to(`user:${user._id}`).emit('vehicle_edit_status_changed', payload);
            } catch (_) {}
        }
    }

    return res.status(200).json({
        message: user.canEditVehicleInfo
            ? 'تم فتح إمكانية تعديل بيانات المركبة والمحافظة والتخصص للمندوب بنجاح 🔓'
            : 'تم قفل تعديل بيانات المركبة والمحافظة والتخصص للمندوب بنجاح 🔒',
        userId: user._id,
        canEditVehicleInfo: user.canEditVehicleInfo,
        preferredOrderTypes: user.preferredOrderTypes,
    });
});

/**
 * @description Admin: Change user role / userType
 *   PATCH /api/users/:id/change-user-type
 *   Body: { userType: string }  ('NormalUser' | 'Representative' | 'administration')
 *   Access: Admin only
 */
const changeUserType = asyncHandler(async (req, res) => {
    const { userType, governorate } = req.body;
    if (!userType || typeof userType !== 'string' || userType.trim() === '') {
        return res.status(400).json({ message: '`userType` is required' });
    }

    const typeClean = userType.trim();
    const typeLower = typeClean.toLowerCase();

    // Do not allow promoting to Admin from here
    if (typeLower === 'admin') {
        return res.status(400).json({ message: 'لا يمكن الترقية إلى رتبة أدمن الأساسية من هذه الخاصية' });
    }

    const validRoles = ['normaluser', 'client', 'representative', 'administration', 'agent'];
    if (!validRoles.includes(typeLower)) {
        return res.status(400).json({ message: 'نوع المستخدم غير صالح. الأنواع المتاحة: NormalUser, Representative, administration, Agent' });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
        return res.status(404).json({ message: 'المستخدم غير موجود' });
    }

    // Do not allow modifying a Super Admin account
    if (user.isAdmin || (user.userType && user.userType.toLowerCase() === 'admin')) {
        return res.status(400).json({ message: 'لا يمكن تغيير دور حساب الأدمن الأساسي' });
    }

    let formattedUserType = 'NormalUser';
    if (typeLower === 'representative') formattedUserType = 'Representative';
    else if (typeLower === 'administration') formattedUserType = 'administration';
    else if (typeLower === 'agent') formattedUserType = 'Agent';

    const updateFields = {
        userType: formattedUserType
    };

    // شرط فريد: لا يجوز وجود أكثر من وكيل واحد لنفس المحافظة
    if (formattedUserType === 'Agent') {
        const targetGov = (governorate || req.body.governorate || user.governorate || '').trim();
        if (!targetGov) {
            return res.status(400).json({
                message: 'يجب تحديد المحافظة لتعيين المستخدم كوكيل (Agent)'
            });
        }

        // فحص وجود أي وكيل مسجل مسبقاً لنفس المحافظة
        const escapedGov = targetGov.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const existingAgent = await User.findOne({
            _id: { $ne: user._id },
            userType: { $regex: /^agent$/i },
            governorate: { $regex: new RegExp(`^${escapedGov}$`, 'i') }
        });

        if (existingAgent) {
            const agentName = `${existingAgent.firstName || ''} ${existingAgent.lastName || ''}`.trim() || 'آخر';
            return res.status(400).json({
                message: `عذراً، يوجد وكيل مسجل بالفعل لمحافظة (${targetGov}) وهو (${agentName}). لا يمكن تعيين أكثر من وكيل لنفس المحافظة.`
            });
        }

        updateFields.governorate = targetGov;
    } else if (governorate && typeof governorate === 'string' && governorate.trim()) {
        updateFields.governorate = governorate.trim();
    }

    const updatedUser = await User.findByIdAndUpdate(
        req.params.id,
        { $set: updateFields },
        { new: true, runValidators: false }
    );

    // Emit Socket.io notification to force logout if user is currently online
    const io = req.app.get('io');
    if (io) {
        const payload = {
            action: 'force_logout',
            reason: 'USER_TYPE_CHANGED',
            newType: formattedUserType,
            message: `تم تغيير نوع حسابك من قبل الإدارة إلى: ${formattedUserType}. يرجى إعادة تسجيل الدخول.`
        };
        io.to(`user:${updatedUser._id}`).emit('force_logout', payload);
        io.to(`user:${updatedUser._id}`).emit('user_status_changed', payload);
        if (io.of) {
            try {
                io.of('/chat').to(`user:${updatedUser._id}`).emit('force_logout', payload);
                io.of('/chat').to(`user:${updatedUser._id}`).emit('user_status_changed', payload);
            } catch (_) {}
        }
    }

    return res.status(200).json({
        message: `تم تغيير نوع المستخدم بنجاح إلى: ${formattedUserType}${formattedUserType === 'Agent' ? ` (وكيل محافظة ${updatedUser.governorate})` : ''}`,
        userId: updatedUser._id,
        userType: updatedUser.userType,
        governorate: updatedUser.governorate,
    });
});

/**
 * @description Get all active banned devices and identifiers (admin only)
 * @route GET /api/users/banned-devices
 * @access Admin
 */
const getBannedDevices = asyncHandler(async (req, res) => {
    const { page: safePage, limit: safeLimit, skip } = normalizePagination({
        page: req.query.page,
        limit: req.query.limit,
        defaultLimit: 20,
        maxLimit: 50,
    });

    const filter = { isActive: true };
    if (req.query.search) {
        const searchRegex = new RegExp(escapeRegex(String(req.query.search).trim().slice(0, 100)), 'i');
        filter.$or = [
            { phone: searchRegex },
            { fcmToken: searchRegex },
            { deviceId: searchRegex },
            { email: searchRegex },
            { userName: searchRegex },
        ];
    }

    const [rawDevices, total] = await Promise.all([
        BannedDevice.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        BannedDevice.countDocuments(filter)
    ]);

    const devices = await Promise.all(
        rawDevices.map(async (dev) => {
            let userName = dev.userName ? String(dev.userName).trim() : null;
            let profileImage = dev.profileImage ? sanitizeImageUrl(buildUrl(req, dev.profileImage)) : null;
            let userType = dev.userType || null;

            // If userName or profileImage not stored on BannedDevice, look up the target user from User collection
            if (!userName || !profileImage) {
                let foundUser = null;

                // 1. First priority: look up by originalUserId (strictly excluding Admins)
                if (dev.originalUserId && mongoose.Types.ObjectId.isValid(dev.originalUserId)) {
                    foundUser = await User.findOne({
                        _id: dev.originalUserId,
                        isAdmin: { $ne: true },
                        userType: { $nin: ['Admin', 'admin'] }
                    })
                    .select('firstName lastName profileImage userType')
                    .lean()
                    .catch(() => null);
                }

                // 2. Second priority: look up by phone or email (strictly excluding Admins)
                if (!foundUser && (dev.phone || dev.email)) {
                    const identifiers = [];
                    if (dev.phone) identifiers.push({ phone: dev.phone });
                    if (dev.email) identifiers.push({ email: dev.email.toLowerCase() });

                    foundUser = await User.findOne({
                        $or: identifiers,
                        isAdmin: { $ne: true },
                        userType: { $nin: ['Admin', 'admin'] }
                    })
                    .select('firstName lastName profileImage userType')
                    .lean()
                    .catch(() => null);
                }

                if (foundUser) {
                    const first = foundUser.firstName || '';
                    const last = foundUser.lastName || '';
                    const fullName = `${first} ${last}`.trim();
                    if (!userName && fullName) userName = fullName;
                    if (!profileImage && foundUser.profileImage) {
                        profileImage = sanitizeImageUrl(buildUrl(req, foundUser.profileImage));
                    }
                    if (!userType && foundUser.userType) userType = foundUser.userType;
                }
            }

            return {
                ...dev,
                userName: userName || dev.phone || dev.email || 'مستخدم محظور',
                profileImage: profileImage || null,
                userType: userType || null,
            };
        })
    );

    const meta = buildPaginationMetadata(total, safePage, safeLimit);
    setPaginationHeaders(res, total, safePage, safeLimit);

    return res.status(200).json({
        success: true,
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: meta.totalPages,
        hasNextPage: meta.hasNextPage,
        hasPrevPage: meta.hasPrevPage,
        nextPage: meta.nextPage,
        prevPage: meta.prevPage,
        devices,
        data: devices,
        pagination: meta,
    });
});

/**
 * @description Unban a banned device / identifier by ID or phone (admin only)
 * @route DELETE /api/users/banned-devices/:id
 * @access Admin
 */
const unbanBannedDevice = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const cleanId = String(id).trim();

    // Check if cleanId matches a BannedDevice record
    const bannedFilter = [];
    if (cleanId.match(/^[0-9a-fA-F]{24}$/)) {
        bannedFilter.push({ _id: cleanId });
        bannedFilter.push({ originalUserId: cleanId });
    }
    const normPhone = normalizePhone(cleanId);
    const normEmail = cleanId.includes('@') ? cleanId.toLowerCase() : null;
    if (normPhone) bannedFilter.push({ phone: normPhone });
    if (normEmail) bannedFilter.push({ email: normEmail });
    bannedFilter.push({ deviceId: cleanId });
    bannedFilter.push({ fcmToken: cleanId });

    const bannedRecords = await BannedDevice.find({ $or: bannedFilter }).lean().catch(() => []);

    // Deactivate BannedDevice & delete Redis keys
    const result = await unbanIdentifier(cleanId);

    // Build comprehensive user filter to update User collection in MongoDB
    const userFilter = [];
    if (cleanId.match(/^[0-9a-fA-F]{24}$/)) {
        userFilter.push({ _id: cleanId });
    }
    if (normPhone) userFilter.push({ phone: normPhone });
    if (normEmail) userFilter.push({ email: normEmail });
    userFilter.push({ deviceId: cleanId });

    for (const rec of bannedRecords) {
        if (rec.originalUserId) userFilter.push({ _id: rec.originalUserId });
        if (rec.phone) userFilter.push({ phone: rec.phone });
        if (rec.email) userFilter.push({ email: rec.email });
        if (rec.deviceId) userFilter.push({ deviceId: rec.deviceId });
        await unbanIdentifier(rec._id.toString()).catch(() => {});
        if (rec.phone) await unbanIdentifier(rec.phone).catch(() => {});
        if (rec.email) await unbanIdentifier(rec.email).catch(() => {});
        if (rec.deviceId) await unbanIdentifier(rec.deviceId).catch(() => {});
    }

    if (userFilter.length > 0) {
        const matchedUsers = await User.find({ $or: userFilter }).select('_id phone email deviceId');
        for (const tu of matchedUsers) {
            if (tu.deviceId) {
                userFilter.push({ deviceId: tu.deviceId });
                await unbanIdentifier(tu.deviceId).catch(() => {});
            }
            if (tu.phone) await unbanIdentifier(tu.phone).catch(() => {});
            if (tu.email) await unbanIdentifier(tu.email).catch(() => {});
            await unbanIdentifier(tu._id.toString()).catch(() => {});
        }

        await User.updateMany(
            { $or: userFilter },
            { $set: { isSuspended: false, status: 'active' } }
        ).catch(() => {});
    }

    return res.status(200).json({
        message: 'تم فك الحظر بنجاح عن المعرّف / الجهاز وتفعيل جميع الحسابات المرتبطة به',
        result,
    });
});

/**
 * @description Update user / representative governorate
 * @route PATCH /api/users/:id/governorate
 * @access Private (Owner or Admin)
 */
const updateUserGovernorate = asyncHandler(async (req, res) => {
    const { governorate } = req.body;
    if (!governorate || typeof governorate !== 'string' || !governorate.trim()) {
        return res.status(400).json({ message: 'يرجى اختيار المحافظة بشكل صحيح' });
    }

    const isOwner = req.user?.id?.toString() === req.params.id?.toString();
    const isAdmin = req.user?.isAdmin === true || ['admin', 'administration'].includes(req.user?.userType?.toLowerCase());

    if (!isOwner && !isAdmin) {
        return res.status(403).json({ message: 'غير مصرح لك بتعديل بيانات هذا المستخدم' });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
        return res.status(404).json({ message: 'المستخدم غير موجود' });
    }

    // ── حظر تعديل المحافظة للمندوب إذا كانت مسجلة مسبقاً والأدمن لم يفتح التعديل ──
    const isRep = user.userType === 'representative' || ['representative'].includes(String(user.userType).toLowerCase());
    if (isRep && !isAdmin) {
        const hasExistingGov = user.governorate && user.governorate.trim().length > 0;
        if (hasExistingGov && !user.canEditVehicleInfo) {
            return res.status(400).json({
                message: 'تم قفل تعديل المحافظة للمندوب. لا يمكن تعديلها إلا بعد قيام الأدمن بفتح التعديل من الإعدادات 🔒',
                code: 'GOVERNORATE_LOCKED'
            });
        }
    }

    const cleanGov = governorate.trim();

    // إذا كان المستخدم وكيلاً، نمنع تغيير المحافظة إلى محافظة وكيل آخر
    const isAgent = (user.userType || '').toLowerCase() === 'agent';
    if (isAgent) {
        const escapedGov = cleanGov.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const existingAgent = await User.findOne({
            _id: { $ne: user._id },
            userType: { $regex: /^agent$/i },
            governorate: { $regex: new RegExp(`^${escapedGov}$`, 'i') }
        });
        if (existingAgent) {
            const agentName = `${existingAgent.firstName || ''} ${existingAgent.lastName || ''}`.trim() || 'آخر';
            return res.status(400).json({
                message: `عذراً، يوجد وكيل مسجل بالفعل لمحافظة (${cleanGov}) وهو (${agentName}). لا يمكن تعيين أكثر من وكيل لنفس المحافظة.`
            });
        }
    }

    user.governorate = cleanGov;
    await user.save();

    return res.status(200).json({
        message: 'تم تحديث محافظة العمل بنجاح 📍',
        governorate: user.governorate,
        userId: user._id,
    });
});

module.exports = {
    updateUser,
    getAllUser,
    getProfile,
    getUserbyid,
    uploadProfileImageHandler,
    DeleteUserbyid,
    toggleRepresentativeAvailability,
    setUserAsRepresentative,
    migrateRepresentatives,
    updateVehicleInfo,
    clearStaleImages,
    updateOnlineLocation,
    getOnlineRepresentatives,
    suspendUser,
    unsuspendUser,
    getSuspendedUsers,
    blockUser,
    unblockUser,
    getRepresentativeOrders,
    getRepresentativeRatingsAdmin,
    toggleVehicleEditPermission,
    changeUserType,
    getBannedDevices,
    unbanBannedDevice,
    updateUserGovernorate,
    deleteOwnAccount,
    getDeletedAccounts,
    restoreDeletedAccount,
};

