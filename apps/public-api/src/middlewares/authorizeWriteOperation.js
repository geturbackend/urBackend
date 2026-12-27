const { AppError } = require('@urbackend/common');
const { getConnection } = require('@urbackend/common');
const { getCompiledModel } = require('@urbackend/common');
const mongoose = require('mongoose');

module.exports = async (req, res, next) => {
    try {
        if (req.keyRole === 'secret') {
            return next();
        }

        const { collectionName, id } = req.params;
        const project = req.project;
        const collectionConfig = project.collections.find(c => c.name === collectionName);

        if (!collectionConfig) {
            return next(new AppError(404, 'The requested collection does not exist.', 'Collection not found'));
        }

        const rls = collectionConfig.rls || {};
        if (!rls.enabled) {
            return next(new AppError(403, 'Enable RLS for this collection to allow publishable-key writes.', 'Write blocked for publishable key'));
        }

        if (rls.requireAuthForWrite && !req.authUser?.userId) {
            return next(new AppError(401, 'Provide a valid user Bearer token for write operations.', 'Authentication required'));
        }

        const modeRaw = rls.mode || 'public-read';
        const allowedModes = new Set(['public-read', 'private', 'owner-write-only']);
        if (!allowedModes.has(modeRaw)) {
            return next(new AppError(403, 'The collection RLS mode is invalid.', 'Unsupported RLS mode'));
        }

        const ownerField = rls.ownerField || 'userId';

        if (!req.authUser?.userId) {
            return next(new AppError(401, 'Provide a valid user Bearer token for write operations.', 'Authentication required'));
        }

        const authUserId = String(req.authUser.userId);
        const userRole = typeof req.authUser?.role === 'string' ? req.authUser.role : null;
        const bypassRoles = Array.isArray(rls.bypassRoles) ? rls.bypassRoles : [];
        const writeRoles = Array.isArray(rls.writeRoles) ? rls.writeRoles : [];
        const deleteRoles = Array.isArray(rls.deleteRoles) ? rls.deleteRoles : [];
        const method = String(req.method || '').toUpperCase();
        const isUpsertRoute = String(req.path || '').endsWith('/upsert');

        // Role-based bypass (e.g., admin / super_admin)
        if (userRole && bypassRoles.includes(userRole)) {
            return next();
        }

        // Enforce role-gated writes/deletes when configured
        if (method === 'DELETE' && deleteRoles.length > 0) {
            if (!userRole || !deleteRoles.includes(userRole)) {
                return next(new AppError(403, 'Your role does not have delete access to this collection.', 'Forbidden'));
            }
        } else if ((method === 'POST' || method === 'PUT' || method === 'PATCH') && writeRoles.length > 0) {
            if (!userRole || !writeRoles.includes(userRole)) {
                return next(new AppError(403, 'Your role does not have write access to this collection.', 'Forbidden'));
            }
        }

        if (method === 'POST' && isUpsertRoute) {
            if (ownerField === '_id') {
                return next(new AppError(403, "RLS ownerField '_id' is not valid for upsert ownership checks.", 'Upsert denied'));
            }
            req.rlsFilter = { [ownerField]: authUserId };
            const filterOwner = req.body?.filter?.[ownerField];
            if (filterOwner !== undefined && String(filterOwner) !== authUserId) {
                return next(new AppError(403, `Upsert filter ${ownerField} must equal your user id.`, 'RLS owner mismatch'));
            }
            const dataObj = req.body?.data;
            if (dataObj && typeof dataObj === 'object' && !Array.isArray(dataObj)) {
                const hasOps = Object.keys(dataObj).some((k) => k.startsWith('$'));
                if (hasOps) {
                    for (const [op, opVal] of Object.entries(dataObj)) {
                        if (opVal && typeof opVal === 'object' && Object.prototype.hasOwnProperty.call(opVal, ownerField)) {
                            return next(new AppError(403, `${ownerField} cannot be modified via '${op}' under RLS.`, 'Owner field immutable'));
                        }
                    }
                } else if (Object.prototype.hasOwnProperty.call(dataObj, ownerField) && String(dataObj[ownerField]) !== authUserId) {
                    return next(new AppError(403, `${ownerField} cannot be changed under RLS.`, 'Owner field immutable'));
                }
            }
            return next();
        }

        if (method === 'POST') {
            if (ownerField === '_id') {
                return next(new AppError(403, "RLS ownerField '_id' is not valid for insert ownership checks.", 'Insert denied'));
            }

            const bodyItems = Array.isArray(req.body) ? req.body : [req.body];

          if (bodyItems.length === 0) {
    return next(new AppError(400, 'Request body cannot be an empty array.', 'Invalid request body'));
}

for (let i = 0; i < bodyItems.length; i++) {
    const item = bodyItems[i];

    if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return next(new AppError(400, `Item at index ${i} must be a valid object`, 'Invalid request body'));
    }

    const incomingOwner = item?.[ownerField];

    if (incomingOwner === undefined || incomingOwner === null || incomingOwner === '') {
        item[ownerField] = authUserId;
        continue;
    }

    if (String(incomingOwner) !== authUserId) {
        return next(new AppError(403, `Item at index ${i} must have ${ownerField} equal to your user id`, 'RLS owner mismatch'));
    }
}

            return next();
        }

        if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
            if (!id || !mongoose.Types.ObjectId.isValid(id)) {
                return next(new AppError(400, 'The provided document ID is not valid.', 'Invalid ID format'));
            }

            req.rlsFilter = { [ownerField]: authUserId };

            if (method === 'PUT' || method === 'PATCH') {
                if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
                    const hasOps = Object.keys(req.body).some((k) => k.startsWith('$'));
                    if (hasOps) {
                        for (const [op, opVal] of Object.entries(req.body)) {
                            if (opVal && typeof opVal === 'object' && Object.prototype.hasOwnProperty.call(opVal, ownerField)) {
                                if (op === '$set' && String(opVal[ownerField]) === authUserId) {
                                    continue;
                                }
                                return next(new AppError(403, `${ownerField} cannot be changed under RLS.`, 'Owner field immutable'));
                            }
                        }
                    } else if (
                        Object.prototype.hasOwnProperty.call(req.body, ownerField) &&
                        String(req.body[ownerField]) !== authUserId
                    ) {
                        return next(new AppError(403, `${ownerField} cannot be changed under RLS.`, 'Owner field immutable'));
                    }
                }
            }

            return next();
        }

        return next();
    } catch (err) {
        console.error('[authorizeWriteOperation] Unexpected error:', err);
        return next(new AppError(500, 'Internal Server Error'));
    }
};