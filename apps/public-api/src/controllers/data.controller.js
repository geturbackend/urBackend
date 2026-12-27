const { sanitize } = require("@urbackend/common");
const mongoose = require("mongoose");
const { Project } = require("@urbackend/common");
const { getConnection } = require("@urbackend/common");
const { getCompiledModel } = require("@urbackend/common");
const { QueryEngine } = require("@urbackend/common");
const {
  validateData,
  validateUpdateData,
  validateAtomicUpdate,
  hasUpdateOperators,
  aggregateSchema,
  webhookQueue,
} = require("@urbackend/common");
const { performance } = require('perf_hooks');
const { z } = require("zod");
const {
  AppError,
  ApiResponse,
  enqueueCollectionCleanup,
  syncCollectionCleanup
} = require("@urbackend/common");

const isDebug = process.env.DEBUG === 'true';

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

const isDuplicateKeyError = (err) => {
  return err && err.code === 11000;
};

const BLOCKED_AGGREGATION_STAGES = new Set(["$out", "$merge"]);

const containsBlockedAggregationStage = (pipeline = []) => {
  return pipeline.some((stage) =>
    Object.keys(stage || {}).some((key) => BLOCKED_AGGREGATION_STAGES.has(key)),
  );
};

/**
 * Atomically reserves `bytes` against the project's live databaseLimit in MongoDB
 * (avoiding stale API-key cached `databaseUsed` and concurrent write races).
 */
const reserveDatabaseBytes = async (projectId, bytes) => {
  if (!bytes || bytes <= 0) return true;
  const result = await Project.updateOne(
    {
      _id: projectId,
      $expr: {
        $lte: [{ $add: [{ $ifNull: ["$databaseUsed", 0] }, bytes] }, "$databaseLimit"],
      },
    },
    { $inc: { databaseUsed: bytes } },
  );
  return result?.matchedCount > 0;
};

const adjustDatabaseBytes = async (projectId, delta) => {
  if (!delta) return;
  await Project.updateOne({ _id: projectId }, { $inc: { databaseUsed: delta } });
};

// INSERT DATA
module.exports.insertData = async (req, res, next) => {
  let reservedBytes = 0;
  let projectIdForRollback = null;
  try {
    let start;
    if (isDebug) start = performance.now();
    const { collectionName } = req.params;
    const project = req.project;

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig)
      return next(new AppError(404, "Collection not found"));

    const schemaRules = collectionConfig.model;
    const incomingData = req.body;

    const { error, cleanData } = validateData(incomingData, schemaRules);
    if (error) return next(new AppError(400, error));

    // Prevent manual injection of soft-delete fields
    delete cleanData.isDeleted;
    delete cleanData.deletedAt;

    const safeData = sanitize(cleanData);

    let docSize = 0;
    if (!project.resources.db.isExternal) {
      const docForSize = safeData._id
        ? safeData
        : { ...safeData, _id: new mongoose.Types.ObjectId() };
      docSize = mongoose.mongo.BSON.calculateObjectSize(docForSize);
      const reserved = await reserveDatabaseBytes(project._id, docSize);
      if (!reserved) {
        return next(new AppError(403, "Database limit exceeded."));
      }
      reservedBytes = docSize;
      projectIdForRollback = project._id;
    }

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const result = await Model.create(safeData);
    reservedBytes = 0;

    if (!project.resources.db.isExternal && result) {
      const actualSize = mongoose.mongo.BSON.calculateObjectSize(
        result.toObject ? result.toObject() : result,
      );
      await adjustDatabaseBytes(project._id, actualSize - docSize);
    }

    await webhookQueue.add('trigger-webhook', {
      projectId: project._id,
      event: 'document.inserted',
      collection: collectionName,
      payload: result.toObject ? result.toObject() : result
    }, { removeOnComplete: true });

    if (isDebug) console.log(`[DEBUG] insert data took ${(performance.now() - start).toFixed(2)}ms`);
    return new ApiResponse(result).send(res, 201);
  } catch (err) {
    if (reservedBytes > 0 && projectIdForRollback) {
      await adjustDatabaseBytes(projectIdForRollback, -reservedBytes).catch(() => {});
    }
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }

    if (isDuplicateKeyError(err)) {
      return next(new AppError(409, "Duplicate value violates unique constraint."));
    }

    return next(new AppError(500, "An error occurred while processing your request"));
  }
};

// BULK INSERT DATA
module.exports.bulkInsertData = async (req, res, next) => {
  try {
    const MAX_BULK_INSERT_LIMIT = 100;

    const { collectionName } = req.params;
    const project = req.project;
    const incomingData = req.body;

    if (!Array.isArray(incomingData)) {
      return next(new AppError(400, "Request body must be an array of objects"));
    }

    if (incomingData.length === 0) {
      return next(new AppError(400, "Request body cannot be empty"));
    }

    if (incomingData.length > MAX_BULK_INSERT_LIMIT) {
      return next(
        new AppError(400, `Maximum ${MAX_BULK_INSERT_LIMIT} records allowed`)
      );
    }

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName
    );

    if (!collectionConfig) {
      return next(new AppError(404, "Collection not found"));
    }

    const schemaRules = collectionConfig.model;

    const validData = [];
    const invalidIndices = [];

    incomingData.forEach((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        invalidIndices.push(index);
        return;
      }

      const { error, cleanData } = validateData(item, schemaRules);

      if (error) {
        invalidIndices.push(index);
      } else {
        // Prevent manual injection of soft-delete fields
        delete cleanData.isDeleted;
        delete cleanData.deletedAt;

        validData.push(sanitize({
          ...cleanData,
          isDeleted: false,
          deletedAt: null
        }));
      }
    });

    if (invalidIndices.length > 0) {
      return next(
        new AppError(400, `Invalid records at index: ${invalidIndices.join(", ")}`)
      );
    }

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal
    );
    let totalDocSize = 0;

    if (!project.resources.db.isExternal) {
      for (const data of validData) {
        const docForSize = data._id
          ? data
          : { ...data, _id: new mongoose.Types.ObjectId() };

        totalDocSize += mongoose.mongo.BSON.calculateObjectSize(docForSize);
      }

      if ((project.databaseUsed || 0) + totalDocSize > project.databaseLimit) {
        return next(
          new AppError(403, "Database limit exceeded.")
        );
      }
    }

    const result = await Model.insertMany(validData, { ordered: true });

    if (!project.resources.db.isExternal) {
      await Project.updateOne(
        { _id: project._id },
        { $inc: { databaseUsed: totalDocSize } }
      );
    }

    return res.status(201).json({
      success: true,
      data: {
        insertedCount: result.length,
      },
      message: "Bulk insert successful",
    });
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }

    if (isDuplicateKeyError(err)) {
      return next(
        new AppError(409, "Duplicate value violates unique constraint.")
      );
    }

    return next(new AppError(500, "Failed to insert bulk data"));
  }
};


// GET ALL DATA
module.exports.getAllData = async (req, res, next) => {
  try {
    let start;
    if (isDebug) start = performance.now();
    const { collectionName } = req.params;
    const project = req.project;

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig)
      return next(new AppError(404, "Collection not found"));


    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const baseFilter = req.rlsFilter && typeof req.rlsFilter === 'object' ? req.rlsFilter : {};

    if (req.query.count === 'true') {
      const countEngine = new QueryEngine(Model.find(), req.query);
      const mongoFilter = countEngine._buildMongoQuery(true);
      const mergedFilter = Object.keys(baseFilter).length > 0
        ? { $and: [mongoFilter, baseFilter] }
        : mongoFilter;

      const countQuery = Model.countDocuments(mergedFilter);

      if (countEngine.hasRegexFilter && countQuery && typeof countQuery.maxTimeMS === 'function') {
        countQuery.maxTimeMS(QueryEngine.REGEX_MAX_TIME_MS);
      }

      const count = await countQuery;

      return new ApiResponse({ count }, "Count fetched successfully.").send(res, 200);
    }

    const parsedLimit = parseInt(req.query.limit, 10);
    const limit = Math.max(1, Math.min(Number.isNaN(parsedLimit) ? 100 : parsedLimit, 1000));
    const normalizedQuery = { ...req.query, limit: String(limit) };

    const features = new QueryEngine(Model.find(), normalizedQuery).filter();

    if (Object.keys(baseFilter).length > 0) {
      features.query = features.query.and([baseFilter]);
    }

   features.sort().limitFields().populate();

    const total = await features.count();

    const useCursor = !!req.query.cursor;
    if (useCursor) {
      features.cursorPaginate();
    } else {
      features.paginate();
    }

    const data = await features.query.lean();

    let items = data;
    let nextCursor = null;
    if (useCursor) {

      features.generateNextCursor(data, limit);
      items = data.slice(0, limit);
      nextCursor = features.nextCursor;
    }

    if (isDebug) console.log(`[DEBUG] getall took ${(performance.now() - start).toFixed(2)}ms`);

    const responseMeta = useCursor
      ? {
        total,
        cursor: req.query.cursor || null,
        nextCursor,
        limit,
        hasMore: nextCursor !== null,
      }
      : {
        total,
        page: parseInt(req.query.page, 10) || 1,
        limit,
        hasMore: (parseInt(req.query.page, 10) || 1) * limit < total,
      };

    return new ApiResponse({
      items,
      ...responseMeta,
    }, "Data fetched successfully").send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }

    if (err && (err.statusCode === 400 || err.name === 'QueryFilterError')) {
      return next(new AppError(400, err.message || "Invalid query filter.", "Query Filter Error"));
    }

    return next(new AppError(500, "Failed to fetch data."));
  }
};
// GET SINGLE DOC
module.exports.getSingleDoc = async (req, res, next) => {
  try {
    const { collectionName, id } = req.params;
    const project = req.project;

    if (!isValidId(id))
      return next(new AppError(400, "Invalid ID format."));

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig)
      return next(new AppError(404, "Collection not found"));

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const baseFilter = req.rlsFilter && typeof req.rlsFilter === 'object' ? req.rlsFilter : {};

    // Soft delete filter
    const includeDeleted = req.query.include_deleted === 'true';
    const softDeleteFilter = includeDeleted ? {} : { isDeleted: { $ne: true } };

    let query = Model.findOne({ $and: [{ _id: id }, baseFilter, softDeleteFilter] });

    if (req.query.fields) {
      query = query.select(req.query.fields.split(',').join(' '));
    } else {
      query = query.select('-__v');
    }

    if (req.query.meta === 'false') {
      query = query.select('-schemaVersion -createdAt -updatedAt -__v');
    }

    const rawPopulateParam = req.query.populate || req.query.expand;

    if (rawPopulateParam) {
      const populateParam = Array.isArray(rawPopulateParam)
        ? rawPopulateParam.join(',')
        : String(rawPopulateParam);

      const fields = populateParam.split(',').map(f => f.trim()).filter(Boolean);

      fields.forEach(f => {
        query = query.populate({
          path: f,
          match: includeDeleted ? {} : { isDeleted: { $ne: true } }
        });
      });
    }

    const doc = await query.lean();
    if (!doc) return next(new AppError(404, "Document not found."));

    return new ApiResponse(doc).send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }
    return next(new AppError(500, "An error occurred while processing your request"));
  }
};

// AGGREGATE DATA
module.exports.aggregateData = async (req, res, next) => {
  try {
    let start;
    if (isDebug) start = performance.now();
    const { collectionName } = req.params;
    const project = req.project;

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );

    if (!collectionConfig) {
      return next(new AppError(404, "Collection not found"));
    }

    const { pipeline } = aggregateSchema.parse(req.body || {});

    if (containsBlockedAggregationStage(pipeline)) {
      return next(new AppError(400, "Aggregation pipeline contains blocked stage.", "Validation Error"));
    }

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const baseFilter =
      req.rlsFilter && typeof req.rlsFilter === "object" ? req.rlsFilter : {};

    const includeDeleted = req.query?.include_deleted === 'true';
    const softDeleteFilter = includeDeleted ? {} : { isDeleted: { $ne: true } };

    const filter = { ...baseFilter, ...softDeleteFilter };

    // $geoNear and $search must be the first stage in the pipeline if present
    let effectivePipeline = [];
    const firstStage = pipeline.length > 0 ? Object.keys(pipeline[0])[0] : null;

    if (firstStage === '$geoNear' || firstStage === '$search') {
      effectivePipeline = [
        pipeline[0],
        { $match: filter },
        ...pipeline.slice(1)
      ];
    } else {
      effectivePipeline = [
        { $match: filter },
        ...pipeline
      ];
    }

    const data = await Model.aggregate(effectivePipeline);

    if (isDebug) console.log(`[DEBUG] aggregate took ${(performance.now() - start).toFixed(2)}ms`);

    return new ApiResponse(data, "Aggregation executed successfully.").send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }

    if (err instanceof z.ZodError) {
      return next(new AppError(400, err.issues?.[0]?.message || "Invalid aggregation payload.", "Validation Error"));
    }

    return next(new AppError(500, "Failed to execute aggregation."));
  }
};

// UPDATE DATA (supports plain partial updates AND atomic operators: $set, $inc, $unset, $push, $pull, $addToSet)
module.exports.updateSingleData = async (req, res, next) => {
  try {
    const { collectionName, id } = req.params;
    const project = req.project;
    const incomingData = req.body;

    if (!isValidId(id))
      return next(new AppError(400, "Invalid ID format."));

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig)
      return next(new AppError(404, "Collection not found"));

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const schemaRules = collectionConfig.model;
    const isOperatorUpdate = hasUpdateOperators(incomingData);

    let mongoUpdate;
    let isIncOnly = false;
    if (isOperatorUpdate) {
      const protectedFields = [];
      if (req.keyRole !== 'secret' && collectionConfig.rls?.enabled) {
        const ownerField = collectionConfig.rls.ownerField || 'userId';
        protectedFields.push(ownerField);
      }

      const { error: opError, updateDoc } = validateAtomicUpdate(
        incomingData,
        schemaRules,
        { protectedFields },
      );
      if (opError) {
        return next(new AppError(400, opError));
      }

      mongoUpdate = {};
      for (const [op, opPayload] of Object.entries(updateDoc)) {
        if (op === '$push' || op === '$addToSet') {
          const sanitizedOp = {};
          for (const [fieldKey, val] of Object.entries(opPayload)) {
            if (val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.$each)) {
              sanitizedOp[fieldKey] = { $each: val.$each.map((item) => (typeof item === 'object' && item !== null ? sanitize(item) : item)) };
            } else {
              sanitizedOp[fieldKey] = typeof val === 'object' && val !== null && !Array.isArray(val) ? sanitize(val) : val;
            }
          }
          mongoUpdate[op] = sanitizedOp;
        } else {
          mongoUpdate[op] = sanitize(opPayload);
        }
      }

      const ops = Object.keys(mongoUpdate);
      isIncOnly = ops.length === 1 && ops[0] === '$inc';
    } else {
      const { error: validationError, updateData } = validateUpdateData(
        incomingData,
        schemaRules,
      );

      if (validationError)
        return next(new AppError(400, validationError));

      // Prevent manual injection of soft-delete fields
      delete updateData.isDeleted;
      delete updateData.deletedAt;

      const sanitizedData = sanitize(updateData);
      mongoUpdate = { $set: sanitizedData };
    }

    const baseFilter = req.rlsFilter && typeof req.rlsFilter === 'object' ? req.rlsFilter : {};
    const queryFilter = { $and: [{ _id: id }, { isDeleted: { $ne: true } }, baseFilter] };

    let result;

    // Only enforce quota for internal databases (skip extra pre-read on pure numeric $inc hot path)
    if (!project.resources.db.isExternal && !isIncOnly) {
      // 1. Fetch existing doc securely
      const existingDoc = await Model.findOne(queryFilter).lean();
      if (!existingDoc) {
        return next(new AppError(404, "Document not found."));
      }

      // 2. Calculate sizes (approximate upper bound for operator updates)
      const oldSize = mongoose.mongo.BSON.calculateObjectSize(existingDoc);
      const setPayload = mongoUpdate.$set || {};
      const simulatedNewDoc = { ...existingDoc, ...setPayload };
      let newSize = mongoose.mongo.BSON.calculateObjectSize(simulatedNewDoc);
      if (mongoUpdate.$push) {
        newSize += mongoose.mongo.BSON.calculateObjectSize(mongoUpdate.$push);
      }
      if (mongoUpdate.$addToSet) {
        newSize += mongoose.mongo.BSON.calculateObjectSize(mongoUpdate.$addToSet);
      }
      const sizeDelta = newSize - oldSize;

      // 3. Atomically reserve quota if size is increasing
      let reservedDelta = 0;
      if (sizeDelta > 0) {
        const reserved = await reserveDatabaseBytes(project._id, sizeDelta);
        if (!reserved) {
          return next(new AppError(403, "Storage quota exceeded. Please upgrade your plan."));
        }
        reservedDelta = sizeDelta;
      }

      // 4. Update the document atomically (release reservation on failure/miss)
      try {
        result = await Model.findOneAndUpdate(
          queryFilter,
          mongoUpdate,
          { new: true, runValidators: true },
        ).lean();
      } catch (updateErr) {
        if (reservedDelta > 0) {
          await adjustDatabaseBytes(project._id, -reservedDelta).catch(() => {});
        }
        throw updateErr;
      }

      if (!result) {
        if (reservedDelta > 0) {
          await adjustDatabaseBytes(project._id, -reservedDelta).catch(() => {});
        }
        return next(new AppError(404, "Document not found."));
      }

      // 5. Reconcile actual delta atomically against reservation
      const actualNewSize = mongoose.mongo.BSON.calculateObjectSize(result);
      const actualDelta = actualNewSize - oldSize;
      await adjustDatabaseBytes(project._id, actualDelta - reservedDelta);
    } else {
      // External DB or pure atomic $inc (no size growth)
      result = await Model.findOneAndUpdate(
        queryFilter,
        mongoUpdate,
        { new: true, runValidators: true },
      ).lean();

      if (!result) return next(new AppError(404, "Document not found."));
    }

    await webhookQueue.add('trigger-webhook', {
      projectId: project._id,
      event: 'document.updated',
      collection: collectionName,
      payload: result
    }, { removeOnComplete: true });

    return new ApiResponse(result, "Updated").send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }

    if (isDuplicateKeyError(err)) {
      return next(new AppError(409, "Duplicate value violates unique constraint."));
    }

    return next(new AppError(500, "An error occurred while processing your request"));
  }
};

// ATOMIC UPSERT DATA
module.exports.upsertData = async (req, res, next) => {
  try {
    const { collectionName } = req.params;
    const project = req.project;
    const { filter, data } = req.body || {};

    if (!filter || typeof filter !== 'object' || Array.isArray(filter) || Object.keys(filter).length === 0) {
      return next(new AppError(400, "Upsert requires a non-empty 'filter' object."));
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return next(new AppError(400, "Upsert requires a 'data' object."));
    }

    const unsafeFilterKey = Object.keys(filter).find(
      (k) => k.startsWith('$') || k === 'isDeleted' || k === 'deletedAt' || k.includes('.') || k === '__proto__' || k === 'constructor' || k === 'prototype',
    );
    if (unsafeFilterKey) {
      return next(new AppError(400, `Invalid filter field '${unsafeFilterKey}'.`));
    }

    const collectionConfig = project.collections.find((c) => c.name === collectionName);
    if (!collectionConfig) {
      return next(new AppError(404, "Collection not found"));
    }

    const safeFilter = sanitize(filter);
    delete safeFilter.isDeleted;
    delete safeFilter.deletedAt;

    const rlsBaseFilter = req.rlsFilter && typeof req.rlsFilter === 'object' ? req.rlsFilter : {};
    const mergedFilter = {
      ...safeFilter,
      ...rlsBaseFilter,
      isDeleted: { $ne: true },
    };

    const schemaRules = collectionConfig.model;
    const isOpData = hasUpdateOperators(data);
    let updateDoc;

    if (isOpData) {
      const protectedFields = [];
      if (req.keyRole !== 'secret' && collectionConfig.rls?.enabled) {
        protectedFields.push(collectionConfig.rls.ownerField || 'userId');
      }
      const { error: opError, updateDoc: validatedOps } = validateAtomicUpdate(data, schemaRules, { protectedFields });
      if (opError) return next(new AppError(400, opError));
      updateDoc = {};
      for (const [op, opPayload] of Object.entries(validatedOps)) {
        updateDoc[op] = sanitize(opPayload);
      }
      if (Object.keys(rlsBaseFilter).length > 0) {
        updateDoc.$setOnInsert = { ...safeFilter, ...rlsBaseFilter };
      } else {
        updateDoc.$setOnInsert = { ...safeFilter };
      }
    } else {
      const { error: validationError, updateData } = validateUpdateData(data, schemaRules);
      if (validationError) return next(new AppError(400, validationError));
      delete updateData.isDeleted;
      delete updateData.deletedAt;
      const sanitizedData = sanitize(updateData);
      updateDoc = {
        $set: sanitizedData,
        $setOnInsert: { ...safeFilter, ...rlsBaseFilter },
      };
      // Avoid conflict between $set and $setOnInsert for the same key
      for (const key of Object.keys(updateDoc.$set)) {
        if (Object.prototype.hasOwnProperty.call(updateDoc.$setOnInsert, key)) {
          delete updateDoc.$setOnInsert[key];
        }
      }
      if (Object.keys(updateDoc.$setOnInsert).length === 0) {
        delete updateDoc.$setOnInsert;
      }
    }

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const existing = await Model.findOne(mergedFilter).lean();
    let reservedDelta = 0;
    if (!project.resources.db.isExternal) {
      const oldEstimatedSize = existing ? mongoose.mongo.BSON.calculateObjectSize(existing) : 0;
      const baseCandidate = existing
        ? { ...existing, ...(updateDoc.$set || {}) }
        : { ...safeFilter, ...(updateDoc.$setOnInsert || {}), ...(updateDoc.$set || {}) };
      let newEstimatedSize = mongoose.mongo.BSON.calculateObjectSize(baseCandidate);
      if (updateDoc.$push) {
        newEstimatedSize += mongoose.mongo.BSON.calculateObjectSize(updateDoc.$push);
      }
      if (updateDoc.$addToSet) {
        newEstimatedSize += mongoose.mongo.BSON.calculateObjectSize(updateDoc.$addToSet);
      }
      const estimatedDelta = newEstimatedSize - oldEstimatedSize;
      if (estimatedDelta > 0) {
        const reserved = await reserveDatabaseBytes(project._id, estimatedDelta);
        if (!reserved) {
          return next(new AppError(403, "Database limit exceeded."));
        }
        reservedDelta = estimatedDelta;
      }
    }

    let writeMeta;
    try {
      writeMeta = await Model.findOneAndUpdate(
        mergedFilter,
        updateDoc,
        {
          new: true,
          upsert: true,
          runValidators: true,
          setDefaultsOnInsert: true,
          includeResultMetadata: true,
        },
      ).lean();
    } catch (upsertErr) {
      if (reservedDelta > 0) {
        await adjustDatabaseBytes(project._id, -reservedDelta).catch(() => {});
      }
      throw upsertErr;
    }

    const result = writeMeta && Object.prototype.hasOwnProperty.call(writeMeta, 'value')
      ? writeMeta.value
      : writeMeta;
    const wasUpdated =
      writeMeta?.lastErrorObject?.updatedExisting !== undefined
        ? Boolean(writeMeta.lastErrorObject.updatedExisting)
        : Boolean(existing);

    if (!project.resources.db.isExternal && result) {
      const oldSize = wasUpdated && existing ? mongoose.mongo.BSON.calculateObjectSize(existing) : 0;
      const newSize = mongoose.mongo.BSON.calculateObjectSize(result);
      const actualDelta = newSize - oldSize;
      await adjustDatabaseBytes(project._id, actualDelta - reservedDelta);
    } else if (reservedDelta > 0) {
      await adjustDatabaseBytes(project._id, -reservedDelta).catch(() => {});
    }

    await webhookQueue.add('trigger-webhook', {
      projectId: project._id,
      event: wasUpdated ? 'document.updated' : 'document.inserted',
      collection: collectionName,
      payload: result,
    }, { removeOnComplete: true });

    return new ApiResponse(result, wasUpdated ? "Updated" : "Created").send(res, wasUpdated ? 200 : 201);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }
    if (isDuplicateKeyError(err)) {
      return next(new AppError(409, "Duplicate value violates unique constraint."));
    }
    return next(new AppError(500, "Failed to upsert document."));
  }
};

/**
 * Soft-deletes a single document by its ID (moves it to trash).
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 */
module.exports.deleteSingleDoc = async (req, res, next) => {
  try {
    const { collectionName, id } = req.params;
    const project = req.project;

    if (!isValidId(id))
      return next(new AppError(400, "Invalid ID format."));

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig)
      return next(new AppError(404, "Collection not found"));

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const result = await Model.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true }, ...(req.rlsFilter || {}) },
      {
        $set: {
          isDeleted: true,
          deletedAt: new Date()
        }
      },
      { new: false } // return the original document for webhook
    ).lean();

    if (!result)
      return next(new AppError(404, "Document not found."));

    // We don't decrement databaseUsed here because the document still occupies space.
    // It will be decremented during hard delete in the background worker.
    try {
      await enqueueCollectionCleanup(project._id, collectionName);
    } catch (err) {
      console.error("Failed to enqueue trash cleanup job", { projectId: String(project._id), collectionName, err });
    }

    await webhookQueue.add('trigger-webhook', {
      projectId: project._id,
      event: 'document.deleted',
      collection: collectionName,
      payload: result
    }, { removeOnComplete: true });

    return new ApiResponse({ id }, "Document moved to trash").send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }
    return next(new AppError(500, "An error occurred while processing your request"));
  }
};

/**
 * Recovers a single soft-deleted document from trash.
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @param {import('express').NextFunction} next - Express next function.
 */
module.exports.recoverSingleDoc = async (req, res, next) => {
  try {
    const { collectionName, id } = req.params;
    const project = req.project;

    if (!isValidId(id)) {
      return next(new AppError(400, "Invalid document ID format."));
    }

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName,
    );
    if (!collectionConfig) {
      return next(new AppError(404, "Collection not found"));
    }

    const connection = await getConnection(project._id);
    const Model = getCompiledModel(
      connection,
      collectionConfig,
      project._id,
      project.resources.db.isExternal,
    );

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const result = await Model.findOneAndUpdate(
      {
        _id: id,
        isDeleted: true,
        deletedAt: { $gte: thirtyDaysAgo },
        ...(req.rlsFilter || {})
      },
      {
        $set: {
          isDeleted: false,
          deletedAt: null
        }
      },
      { new: true }
    ).lean();

    if (!result) {
      return next(new AppError(404, "Document not found or recovery window expired (30 days)."));
    }

    await webhookQueue.add('trigger-webhook', {
      projectId: project._id,
      event: 'document.recovered',
      collection: collectionName,
      payload: result
    }, { removeOnComplete: true });

    try {
      await syncCollectionCleanup(project._id, collectionName);
    } catch (err) {
      console.error("Failed to sync trash cleanup job after recovery", { projectId: String(project._id), collectionName, err });
    }

    return new ApiResponse(result, "Document recovered from trash").send(res, 200);
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(err);
    }
    if (isDuplicateKeyError(err)) {
      return next(new AppError(409, "Cannot restore document: a unique field value conflicts with an existing active document."));
    }
    return next(new AppError(500, "Failed to recover document."));
  }
};
