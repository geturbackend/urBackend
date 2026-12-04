const mongoose = require('mongoose');
const { Project, Developer } = require('@urbackend/common/src/models');
const { forwardToPythonService } = require('../utils/internalPythonClient');
const { AppError, ApiResponse, getProjectAccessQuery, resolveEffectivePlan } = require('@urbackend/common');
const redis = require('@urbackend/common/src/config/redis');
const { decrypt } = require('@urbackend/common/src/utils/encryption');
const { encryptForTransit } = require('../utils/transitEncryption');

const BYOK_SELECT_FIELDS = '+byok.groqKey.encrypted +byok.groqKey.iv +byok.groqKey.tag +byok.openaiKey.encrypted +byok.openaiKey.iv +byok.openaiKey.tag';

function resolveHierarchicalKey(project, dev, keyName, contextLabel, projectId, developerId) {
    let resolved = null;
    if (project.byok?.[keyName]?.encrypted) {
        resolved = decrypt(project.byok[keyName]);
        if (!resolved) {
            console.warn(`[${contextLabel}] Project-level BYOK ${keyName} decryption failed for project ${projectId}`);
        }
    }
    if (!resolved && dev?.byok?.[keyName]?.encrypted) {
        resolved = decrypt(dev.byok[keyName]);
        if (!resolved) {
            console.warn(`[${contextLabel}] Developer-level BYOK ${keyName} decryption failed for developer ${developerId}`);
        }
    }
    return resolved;
}

function resolveEncryptedByok(project, dev, contextLabel, projectId, developerId) {
    const resolvedGroqKey = resolveHierarchicalKey(project, dev, 'groqKey', contextLabel, projectId, developerId);
    const resolvedOpenaiKey = resolveHierarchicalKey(project, dev, 'openaiKey', contextLabel, projectId, developerId);

    const payload = {};
    if (resolvedGroqKey) payload.groqKey = encryptForTransit(resolvedGroqKey);
    if (resolvedOpenaiKey) payload.openaiKey = encryptForTransit(resolvedOpenaiKey);

    return {
        encryptedByok: Object.keys(payload).length > 0 ? payload : null,
        hasGroqKey: !!resolvedGroqKey,
        hasOpenaiKey: !!resolvedOpenaiKey,
    };
}

/**
 * Controller to handle AI Query Builder requests.
 */
const queryBuilder = async (req, res, next) => {
    try {
        const { projectId } = req.params;
        const { collectionName, prompt } = req.body;

        if (!mongoose.Types.ObjectId.isValid(projectId)) {
            throw new AppError(400, "Invalid project ID");
        }

        if (typeof collectionName !== 'string' || typeof prompt !== 'string') {
            throw new AppError(400, "Collection name and prompt must be strings");
        }

        const safeCollectionName = collectionName.trim();
        const safePrompt = prompt.trim();

        if (!safeCollectionName || !safePrompt) {
            throw new AppError(400, "Collection name and prompt are required");
        }
        if (safePrompt.length > 1000) {
           throw new AppError(400, "Prompt exceeds the maximum allowed length of 1000 characters");
       }

        if (safeCollectionName === 'users') {
            throw new AppError(403, "Cannot query the users collection via AI");
        }

        // 1. Load collection and project details (including BYOK fields in a single query)
        const project = await Project.findOne({
            _id: projectId,
            ...getProjectAccessQuery(req.user._id)
        }).select(BYOK_SELECT_FIELDS);

        if (!project) {
            throw new AppError(404, "Project not found or access denied");
        }

        const collection = project.collections.find(
            col => col.name.toLowerCase() === safeCollectionName.toLowerCase()
        );

        if (!collection) {
            throw new AppError(404, `Collection '${safeCollectionName}' not found in this project`);
        }

        // Allowed fields whitelist for output validation
        const allowedFields = new Set([
            ...collection.model.map(field => field.key),
            '_id',
            'createdAt',
            'updatedAt'
        ]);
        
        // 2. Extract simplified schema fields for the LLM
        // We only send key and type to save tokens and prevent confusion
        const schemaFields = collection.model.map(field => ({
            key: field.key,
            type: field.type
        }));
        
        // Add implicit MongoDB fields
        schemaFields.push(
            { key: "_id", type: "OBJECTID" },
            { key: "createdAt", type: "DATE" },
            { key: "updatedAt", type: "DATE" }
        );

        // ── Hierarchical BYOK Resolution ──
        const dev = await Developer.findById(req.user._id).select('+byok');
        const { encryptedByok } = resolveEncryptedByok(
            project,
            dev,
            'QueryBuilder',
            projectId,
            req.user._id
        );

        // Resolve effective plan dynamically based on DB (handling subscription expiry safely)
        const effectivePlan = dev ? resolveEffectivePlan(dev) : 'free';

        // 3. Forward request to Python Service
        const aiResponse = await forwardToPythonService('/ai/query-builder', {
            prompt: safePrompt,
            schema_fields: schemaFields,
            developer_id: req.user._id.toString(),
            plan: effectivePlan,
            encrypted_byok: encryptedByok
        });

        // 4. Return the structured JSON to the frontend
        // Ensure filters is always an array to prevent frontend crash
        const rawFilters = Array.isArray(aiResponse.filters) ? aiResponse.filters : [];
        const allowedOperators = new Set(['=', '_gt', '_lt', '_gte', '_lte', '_ne', '_regex']);
        const safeFilters = rawFilters.filter(f => {
            const isPrimitiveValue = ['string', 'number', 'boolean'].includes(typeof f?.value);
            return (
                f &&
                typeof f.field === 'string' &&
                typeof f.operator === 'string' &&
                allowedFields.has(f.field) &&
                allowedOperators.has(f.operator) &&
                isPrimitiveValue
            );
        });

        return new ApiResponse({
            filters: safeFilters,
            sort: typeof aiResponse.sort === 'string' ? aiResponse.sort : '-createdAt'
        }, "Query built successfully").send(res);

    } catch (error) {
        // Forward expected AppErrors
        if (error instanceof AppError) {
            return next(error);
        }
        
        // Wrap Python/Axios errors
        if (error.response && error.response.data) {
            console.error("AI Service returned error:", error.response.status, error.response.data);
            
            let errorMessage = "AI Service Error";
            if (typeof error.response.data === 'string') {
                errorMessage = error.response.data;
            } else if (error.response.data.detail) {
                errorMessage = typeof error.response.data.detail === 'string' ? error.response.data.detail : JSON.stringify(error.response.data.detail);
            } else {
                errorMessage = JSON.stringify(error.response.data);
            }
            
            return next(new AppError(error.response.status || 500, errorMessage));
        }

        console.error("AI Query Builder unexpected error:", error);
        next(new AppError(500, "Failed to build query via AI"));
    }
};

const ccSessionKey = (projectId, developerId) =>
  `ai:cc:session:${projectId}:${developerId}`;

const collectionCreator = async (req, res, next) => {
    let hasByok = false;

    try {
        const { projectId } = req.params;
        const { userMessage, model } = req.body;

        if (typeof userMessage !== 'string' || userMessage.trim().length === 0) {
            throw new AppError(400, "User message is required");
        }
        if (userMessage.length > 2000) {
            throw new AppError(400, "Message exceeds the maximum allowed length of 2000 characters");
        }
        const safeUserMessage = userMessage.trim();

        if (!mongoose.Types.ObjectId.isValid(projectId)) {
            throw new AppError(400, "Invalid project ID");
        }

        // 1. Check access
        const project = await Project.findOne({
            _id: projectId,
            ...getProjectAccessQuery(req.user._id)
        }).select(BYOK_SELECT_FIELDS);

        if (!project) {
            throw new AppError(404, "Project not found or access denied");
        }

        // 2. Load Redis session
        const sessionKey = ccSessionKey(projectId, req.user._id);
        const sessionStr = await redis.get(sessionKey);

        let session = { messages: [], hasByok: false };
        try {
            if (sessionStr) session = JSON.parse(sessionStr);
        } catch (e) {
            console.warn("Invalid session data in Redis, resetting chat transcript");
        }

        // 3. BYOK resolution
        const selectedModel = model || 'gpt-6-luna';
        const isOpenAiModel = selectedModel === 'gpt-6-luna' || (selectedModel.startsWith('gpt-') && !selectedModel.includes('/'));

        const dev = await Developer.findById(req.user._id).select('+byok +plan +trialEndsAt +subscriptionId');
        const { encryptedByok, hasGroqKey, hasOpenaiKey } = resolveEncryptedByok(
            project,
            dev,
            'CollectionCreator',
            projectId,
            req.user._id
        );
        hasByok = isOpenAiModel ? hasOpenaiKey : hasGroqKey;

        const PLATFORM_ITERATION_LIMIT = 20;
        let iterations = Math.floor(session.messages.length / 2);

        if (!hasByok && iterations >= PLATFORM_ITERATION_LIMIT) {
            const keyLabel = isOpenAiModel ? 'OpenAI' : 'Groq';
            throw new AppError(403, `Session iteration limit reached (${PLATFORM_ITERATION_LIMIT}/${PLATFORM_ITERATION_LIMIT}). Add your ${keyLabel} API key in Settings for unlimited usage.`);
        }

        // 5. Update session
        session.messages.push({ role: "user", content: safeUserMessage });
        session.hasByok = hasByok;
        if (session.messages.length > 50) {
             session.messages = session.messages.slice(-50);
        }

        const effectivePlan = dev ? resolveEffectivePlan(dev) : 'free';

        // 6. Forward request
        const aiResponse = await forwardToPythonService('/ai/collection-creator', {
            messages: session.messages,
            developer_id: req.user._id.toString(),
            plan: effectivePlan,
            encrypted_byok: encryptedByok,
            model: selectedModel
        });

        const allowedTypes = new Set(['String', 'Number', 'Boolean', 'Date', 'Object', 'Array', 'Ref']);
        let safeSchema = null;
        
        if (['schema', 'complete'].includes(aiResponse.type) && Array.isArray(aiResponse.schema)) {
            const sanitizeFields = (fields) => {
                return (fields || []).filter(f => f.name && allowedTypes.has(f.type)).map(f => {
                    const fieldDef = {
                        name: f.name,
                        type: f.type,
                        required: !!f.required
                    };
                    if (f.type === 'Ref') {
                        fieldDef.ref = f.ref || 'users';
                    } else if (f.type === 'Array') {
                        if (f.items && typeof f.items === 'object') {
                            const itemDef = { type: f.items.type || 'String' };
                            if (f.items.type === 'Ref') {
                                itemDef.ref = f.items.ref || 'users';
                            } else if (f.items.type === 'Object' && Array.isArray(f.items.fields) && f.items.fields.length > 0) {
                                itemDef.fields = sanitizeFields(f.items.fields);
                            }
                            fieldDef.items = itemDef;
                        } else {
                            fieldDef.items = { type: typeof f.items === 'string' ? f.items : 'String' };
                        }
                    } else if (f.type === 'Object' && Array.isArray(f.fields) && f.fields.length > 0) {
                        fieldDef.fields = sanitizeFields(f.fields);
                    }
                    if (f.unique !== undefined && !['Array', 'Object', 'Ref'].includes(f.type)) {
                        fieldDef.unique = !!f.unique;
                    }
                    return fieldDef;
                });
            };

            safeSchema = aiResponse.schema
                .filter(c => c.collection && c.collection.toLowerCase() !== 'users')
                .map(c => ({
                    collection: c.collection,
                    fields: sanitizeFields(c.fields)
                }))
                .filter(c => c.fields.length > 0);
        }

        // 7. Save session with TTL
        session.messages.push({ role: "assistant", content: aiResponse.message });
        await redis.set(sessionKey, JSON.stringify(session), 'EX', 7200);

        return new ApiResponse({
            type: aiResponse.type,
            message: aiResponse.message,
            schema: safeSchema,
            iterationsLeft: hasByok ? null : Math.max(0, PLATFORM_ITERATION_LIMIT - iterations),
            iterationLimit: hasByok ? null : PLATFORM_ITERATION_LIMIT
        }, "Agent responded successfully").send(res);

    } catch (error) {
        if (error instanceof AppError) {
            return next(error);
        }
        
        if (error.response && error.response.data) {
            console.error("AI Service returned error:", error.response.status, error.response.data);
            
            let errorMessage = "AI Service Error";
            if (typeof error.response.data === 'string') {
                errorMessage = error.response.data;
            } else if (error.response.data.detail) {
                errorMessage = typeof error.response.data.detail === 'string' ? error.response.data.detail : JSON.stringify(error.response.data.detail);
            } else {
                errorMessage = JSON.stringify(error.response.data);
            }
            
            return next(new AppError(error.response.status || 500, errorMessage));
        }

        console.error("AI Collection Creator unexpected error:", error);
        next(new AppError(500, "Failed to chat with AI agent"));
    }
};

const clearCollectionCreatorSession = async (req, res, next) => {
    try {
        const { projectId } = req.params;
        await redis.del(ccSessionKey(projectId, req.user._id));
        return new ApiResponse({}, "Session cleared").send(res);
    } catch(err) {
        console.error("clearCollectionCreatorSession error", err);
        return next(new AppError(500, "Failed to clear session"));
    }
};

module.exports = {
    queryBuilder,
    collectionCreator,
    clearCollectionCreatorSession
};

