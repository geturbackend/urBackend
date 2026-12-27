const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const mongoose = require('mongoose');
const {
    Project,
    redis,
    authEmailQueue,
    loginSchema, signupSchema, userSignupSchema, resetPasswordSchema, onlyEmailSchema, verifyOtpSchema, changePasswordSchema, roleSlugSchema, sanitize, AppError, ApiResponse,
    getConnection,
    getCompiledModel,
    getUserActiveSessions, getRefreshSession, revokeSessionChain, revokeAllUserSessions
} = require('@urbackend/common');

const hasRequiredField = (usersColConfig, fieldKey) => {
    const model = usersColConfig?.model || [];
    return model.some((f) => f?.key === fieldKey && !!f?.required);
};

const getVerificationField = (usersColConfig) => {
    const modelKeys = (usersColConfig?.model || []).map((f) => f?.key);
    if (modelKeys.includes('emailVerified')) return 'emailVerified';
    if (modelKeys.includes('isVerified')) return 'isVerified';
    if (modelKeys.includes('isverified')) return 'isverified';
    return null;
};

const buildAuthUserPayload = (usersColConfig, parsedData, hashedPassword, verifiedValue) => {
    const { email, password: _password, username, ...otherData } = parsedData;

    const payload = {
        email,
        password: hashedPassword,
        ...otherData,
        createdAt: new Date()
    };

    if (username !== undefined) {
        payload.username = username;
    }

    const verificationField = getVerificationField(usersColConfig);
    if (verificationField !== null) {
        payload[verificationField] = verifiedValue;
    }

    if (hasRequiredField(usersColConfig, 'name') && (payload.name === undefined || payload.name === null || payload.name === '')) {
        const generatedName = username || email.split('@')[0];
        payload.name = generatedName.length >= 3 ? generatedName : generatedName.padEnd(3, '0');
    }

    if (hasRequiredField(usersColConfig, 'username') && (payload.username === undefined || payload.username === null || payload.username === '')) {
        const generatedUsernameBase =
            typeof payload.name === 'string' && payload.name !== ''
                ? payload.name
                : email.split('@')[0];
        const generatedUsername = String(generatedUsernameBase);
        payload.username = generatedUsername.length >= 3 ? generatedUsername : generatedUsername.padEnd(3, '0');
    }

    return payload;
};


// POST REQ FOR SIGNUP
module.exports.signup = async (req, res, next) => {
    try {
        const project = req.project;

        const { email, password, username, ...otherData } = userSignupSchema.parse(req.body);

        // Get Mongoose Model
        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const existingUser = await Model.findOne({ email });
        if (existingUser) {
            return next(new AppError(400, "User already exists with this email."));
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const otp = Math.floor(100000 + Math.random() * 900000).toString();

        const newUserPayload = buildAuthUserPayload(
            usersColConfig,
            { email, password, username, ...otherData },
            hashedPassword,
            false
        );

        // Model.create handles validation and default values
        const result = await Model.create(newUserPayload);

        await redis.set(`project:${project._id}:otp:verification:${email}`, otp, 'EX', 300);

        await authEmailQueue.add('send-verification-email', {
            email,
            otp,
            type: 'verification',
            pname: project.name
        });

        const token = jwt.sign(
            { userId: result._id, projectId: project._id },
            project.jwtSecret,
            { expiresIn: '7d' }
        );

        return new ApiResponse({ token: token, userId: result._id }, "User registered successfully. Please verify your email.").send(res, 201);

    } catch (err) {
        if (err instanceof z.ZodError) {
            return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        }
        next(err);
    }
}

// POST REQ FOR LOGIN
module.exports.login = async (req, res, next) => {
    try {
        const project = req.project;
        const { email, password } = loginSchema.parse(req.body);

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const user = await Model.findOne({ email });
        if (!user) return next(new AppError(400, "Invalid email or password"));

        const validPass = await bcrypt.compare(password, user.password);
        if (!validPass) return next(new AppError(400, "Invalid email or password"));

        const token = jwt.sign(
            { userId: user._id, projectId: project._id },
            project.jwtSecret,
            { expiresIn: '7d' }
        );

        return new ApiResponse({ token }).send(res);

    } catch (err) {
        if (err instanceof z.ZodError) return next(new AppError(400, err.issues?.[0]?.message || 'Validation failed'));
        next(err);
    }
}

// FUNCTION - GET CURRENT USER
module.exports.me = async (req, res, next) => {
    try {
        const project = req.project;
        const tokenHeader = req.header('Authorization');

        if (!tokenHeader) return next(new AppError(401, "Access Denied: No Token Provided"));

        const token = tokenHeader.replace("Bearer ", "");

        try {
            const decoded = jwt.verify(token, project.jwtSecret);
            const usersColConfig = project.collections.find(c => c.name === 'users');
            if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

            const connection = await getConnection(project._id);
            const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

            const user = await Model.findOne(
                { _id: new mongoose.Types.ObjectId(decoded.userId) },
                { password: 0 }
            ).lean();

            if (!user) return next(new AppError(404, "User not found"));

            return new ApiResponse({ user }).send(res);

        } catch (err) {
            return next(new AppError(401, "Invalid or Expired Token"));
        }

    } catch (err) {
        next(err);
    }
}

// POST REQ FOR ADMIN CREATE USER
module.exports.createAdminUser = async (req, res, next) => {
    try {
        const project = req.project;

        const parsedData = userSignupSchema.parse(req.body);
        const { email, password, username, ...otherData } = parsedData;

        // Get Mongoose Model
        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const existingUser = await Model.findOne({ email });
        if (existingUser) {
            return next(new AppError(400, "User already exists with this email."));
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const newUserPayload = buildAuthUserPayload(
            usersColConfig,
            { email, password, username, ...otherData },
            hashedPassword,
            true
        );

        const result = await Model.create(newUserPayload);

        return new ApiResponse({ user: { _id: result._id, email, username, createdAt: newUserPayload.createdAt } }, "User created successfully").send(res, 201);

    } catch (err) {
        if (err instanceof z.ZodError) {
            return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        }
        next(err);
    }
}

module.exports.listAdminUsers = async (req, res, next) => {
    try {
        const project = req.project;
        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 100));
        const skip = (page - 1) * limit;

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const [items, total] = await Promise.all([
            Model.find({}, { password: 0 }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
            Model.countDocuments()
        ]);

        return new ApiResponse(
            { items, total, page, limit },
            ""
        ).send(res);
    } catch (err) {
        next(new AppError(500, "Failed to list admin users"));
    }
};

module.exports.deleteAdminUser = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return next(new AppError(400, "Invalid user ID"));
        }

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const result = await Model.deleteOne({ _id: new mongoose.Types.ObjectId(userId) });
        if (result.deletedCount === 0) {
            return next(new AppError(404, "User not found"));
        }

        return new ApiResponse(
            null,
            "User deleted successfully"
        ).send(res);
    } catch (err) {
        next(new AppError(500, "Failed to delete admin user"));
    }
};

// PATCH REQ FOR ADMIN RESET PASSWORD
module.exports.resetPassword = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;

        const { newPassword } = req.body;

        if (!newPassword || newPassword.length < 6) {
            return next(new AppError(400, "Password must be at least 6 characters"));
        }

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        const result = await Model.updateOne(
            { _id: new mongoose.Types.ObjectId(userId) },
            { $set: { password: hashedPassword } }
        );

        if (result.matchedCount === 0) {
            return next(new AppError(404, "User not found"));
        }

        return new ApiResponse({}, "Password updated successfully").send(res);

    } catch (err) {
        next(err);
    }
}

// POST REQ FOR EMAIL VERIFICATION
module.exports.verifyEmail = async (req, res, next) => {
    try {
        const project = req.project;
        const { email, otp } = verifyOtpSchema.parse(req.body);

        const redisKey = `project:${project._id}:otp:verification:${email}`;
        const storedOtp = await redis.get(redisKey);

        if (!storedOtp || storedOtp !== otp) {
            return next(new AppError(400, "Invalid or expired OTP"));
        }

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const verificationField = getVerificationField(usersColConfig);
        if (!verificationField) {
            return next(new AppError(500, "No verification field found in users schema"));
        }
        const result = await Model.updateOne(
            { email },
            { $set: { [verificationField]: true } }
        );

        if (result.matchedCount === 0) return next(new AppError(404, "User not found"));

        await redis.del(redisKey);
        return new ApiResponse({}, "Email verified successfully").send(res);

    } catch (err) {
        if (err instanceof z.ZodError) return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        next(err);
    }
};

// POST REQ FOR PASSWORD RESET REQUEST
module.exports.requestPasswordReset = async (req, res, next) => {
    try {
        const project = req.project;
        const { email } = onlyEmailSchema.parse(req.body);

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);
        
        const user = await Model.findOne({ email });
        if (!user) {
            return new ApiResponse({}, "If that email exists, a reset code has been sent.").send(res);
        }

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        await redis.set(`project:${project._id}:otp:reset:${email}`, otp, 'EX', 300);

        await authEmailQueue.add('send-reset-email', { email, otp, type: 'password_reset', pname: project.name });

        return new ApiResponse({}, "If that email exists, a reset code has been sent.").send(res);
    } catch (err) {
        if (err instanceof z.ZodError) return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        next(err);
    }
};

// POST REQ FOR PASSWORD RESET CONFIRMATION
module.exports.resetPasswordUser = async (req, res, next) => {
    try {
        const project = req.project;
        const { email, otp, newPassword } = resetPasswordSchema.parse(req.body);

        const redisKey = `project:${project._id}:otp:reset:${email}`;
        const storedOtp = await redis.get(redisKey);

        if (!storedOtp || storedOtp !== otp) {
            return next(new AppError(400, "Invalid or expired OTP"));
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        const collection = await getAuthCollection(project);

        const result = await collection.updateOne(
            { email },
            { $set: { password: hashedPassword } }
        );

        if (result.matchedCount === 0) return next(new AppError(404, "User not found"));

        await redis.del(redisKey);
        return new ApiResponse({}, "Password updated successfully").send(res);

    } catch (err) {
        if (err instanceof z.ZodError) return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        next(err);
    }
};

// PATCH REQ FOR UPDATE PROFILE
module.exports.updateProfile = async (req, res, next) => {
    try {
        const project = req.project;
        
        const tokenHeader = req.header('Authorization');
        if (!tokenHeader) return next(new AppError(401, "Access Denied: No Token Provided"));
        const token = tokenHeader.replace("Bearer ", "");
        
        let decoded;
        try {
            decoded = jwt.verify(token, project.jwtSecret);
        } catch (err) {
            return next(new AppError(401, "Access Denied: Invalid or expired token"));
        }

        const username = req.body.username;
        if (!username || username.length < 3 || username.length > 50) {
            return next(new AppError(400, "Username must be between 3 and 50 characters."));
        }

        const collection = await getAuthCollection(project);

        const result = await collection.updateOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { $set: { username } }
        );

        return new ApiResponse({}, "Profile updated successfully").send(res);

    } catch (err) {
        next(err);
    }
};

// POST REQ FOR CHANGE PASSWORD
module.exports.changePasswordUser = async (req, res, next) => {
    try {
        const project = req.project;
        
        const tokenHeader = req.header('Authorization');
        if (!tokenHeader) return next(new AppError(401, "Access Denied: No Token Provided"));
        const token = tokenHeader.replace("Bearer ", "");
        
        let decoded;
        try {
            decoded = jwt.verify(token, project.jwtSecret);
        } catch (err) {
            return next(new AppError(401, "Access Denied: Invalid or expired token"));
        }

        const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const user = await Model.findOne({ _id: new mongoose.Types.ObjectId(decoded.userId) });
        if (!user) return next(new AppError(404, "User not found"));

        const validPass = await bcrypt.compare(currentPassword, user.password);
        if (!validPass) return next(new AppError(400, "Invalid current password"));

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        await Model.updateOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { $set: { password: hashedPassword } }
        );

        return new ApiResponse({}, "Password changed successfully").send(res);

    } catch (err) {
        if (err instanceof z.ZodError) return next(new AppError(400, err.issues?.[0]?.message || "Validation failed"));
        next(err);
    }
};

// FUNCTION - GET USER DETAILS (ADMIN)
module.exports.getUserDetails = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const user = await Model.findOne(
            { _id: new mongoose.Types.ObjectId(userId) },
            { password: 0 }
        ).lean();
        if (!user) return next(new AppError(404, "User not found"));

        return new ApiResponse({ user }).send(res);
    } catch (err) {
        next(err);
    }
};

// PUT REQ FOR UPDATE ADMIN USER
module.exports.updateAdminUser = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;
        const updateData = req.body;

        delete updateData.password;
        delete updateData._id;

        const sanitizedUpdateData = sanitize(updateData);

        // Get Mongoose Model
        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, "Auth collection not found"));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const result = await Model.updateOne(
            { _id: new mongoose.Types.ObjectId(userId) },
            { $set: sanitizedUpdateData },
            { runValidators: true }
        );

        if (result.matchedCount === 0) {
            return next(new AppError(404, "User not found"));
        }

        return new ApiResponse({}, "User updated successfully").send(res);
    } catch (err) {
        next(err);
    }
};

// GET ACTIVE SESSIONS FOR A USER (Admin)
module.exports.listUserSessions = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;

        // Verify the userId actually exists in this project's users collection
        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (usersColConfig) {
            const connection = await getConnection(project._id);
            const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);
            const userExists = await Model.findOne(
                { _id: new mongoose.Types.ObjectId(userId) },
                { _id: 1 }
            ).lean();
            if (!userExists) {
                return next(new AppError(404, 'User not found in this project'));
            }
        }

        const sessions = await getUserActiveSessions(project._id, userId);
        return new ApiResponse({ sessions }).send(res);
    } catch (err) {
        next(err);
    }
};

// REVOKE A SPECIFIC SESSION FOR A USER (Admin)
module.exports.revokeUserSession = async (req, res, next) => {
    try {
        const projectId = String(req.project._id);
        const { userId, tokenId } = req.params;

        // Fetch the session to verify it really belongs to this project AND this user
        const session = await getRefreshSession(tokenId);

        if (!session
            || String(session.projectId) !== projectId
            || String(session.userId) !== String(userId)) {
            return next(new AppError(404, 'Session not found or does not belong to this user'));
        }

        // Revoke the entire chain starting from this token, cleaning up the user sessions set
        await revokeSessionChain(tokenId);

        return new ApiResponse({}, 'Session revoked successfully').send(res);
    } catch (err) {
        next(err);
    }
};

// UPDATE USER ROLE (Admin)
module.exports.updateAdminUserRole = async (req, res, next) => {
    try {
        const project = req.project;
        const { userId } = req.params;
        const { role } = req.body || {};

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return next(new AppError(400, 'Invalid user ID'));
        }

        const parsedRole = roleSlugSchema.safeParse(role);
        if (!parsedRole.success) {
            return next(new AppError(400, parsedRole.error.issues?.[0]?.message || 'Invalid role name'));
        }
        const nextRole = parsedRole.data;

        const allowedRoles = Array.isArray(project?.authConfig?.roles) && project.authConfig.roles.length > 0
            ? project.authConfig.roles
            : null;
        if (allowedRoles && !allowedRoles.includes(nextRole)) {
            return next(new AppError(400, `Role '${nextRole}' is not allowed. Allowed roles: ${allowedRoles.join(', ')}`));
        }

        const usersColConfig = project.collections.find(c => c.name === 'users');
        if (!usersColConfig) return next(new AppError(404, 'Auth collection not found'));

        const connection = await getConnection(project._id);
        const Model = getCompiledModel(connection, usersColConfig, project._id, project.resources.db.isExternal);

        const updated = await Model.findOneAndUpdate(
            { _id: new mongoose.Types.ObjectId(userId), isDeleted: { $ne: true } },
            { $set: { role: nextRole } },
            { new: true, runValidators: false, projection: { password: 0 } }
        ).lean();

        if (!updated) {
            return next(new AppError(404, 'User not found in this project'));
        }

        if (typeof revokeAllUserSessions === 'function') {
            await revokeAllUserSessions(project._id, userId).catch((revErr) => {
                console.error('[rbac] Failed to revoke user sessions:', revErr?.message || revErr);
            });
        }

        return new ApiResponse({ userId: String(updated._id), role: nextRole }, 'User role updated successfully').send(res);
    } catch (err) {
        next(err);
    }
};
