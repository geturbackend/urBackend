const {
  Project,
  Developer,
  createSchemaApiKeySchema,
  updateSchemaApiKeySchema,
  updateSchemaRlsApiKeySchema,
  UNIQUE_SUPPORTED_TYPES_SET,
  resolveEffectivePlan,
  getPlanLimits,
  deleteProjectById,
  setProjectById,
  deleteProjectByApiKeyCache,
  getConnection,
  getCompiledModel,
  clearCompiledModel,
  createUniqueIndexes,
  generateApiKey,
  AppError,
  ApiResponse,
} = require("@urbackend/common");
const { z } = require("zod");

const isNamespaceNotFoundError = (err) => {
  return err && (err.code === 26 || /ns not found/i.test(err.message));
};

const dropCollectionIfExists = async (connection, collectionName) => {
  try {
    await connection.db.dropCollection(collectionName);
  } catch (err) {
    if (!isNamespaceNotFoundError(err)) {
      throw err;
    }
  }
};

const normalizeType = (type) => {
  const str = String(type || "").trim();
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
};

/**
 * Recursively transforms public API field definitions (using `name`)
 * into internal collection model definitions (using `key`).
 */
const transformField = (f, depth = 0) => {
  const mappedType = normalizeType(f.type);
  const wantsUnique = f.unique === true;
  const isTopLevel = depth === 0;

  if (wantsUnique && (!isTopLevel || !UNIQUE_SUPPORTED_TYPES_SET.has(mappedType))) {
    throw new AppError(
      400,
      `Field '${f.name}' can only use unique=true on top-level String, Number, Boolean, or Date fields.`
    );
  }

  const mapped = {
    key: String(f.name).trim(),
    type: mappedType,
    required: f.required === true,
    unique: wantsUnique,
  };

  if (f.default !== undefined) {
    mapped.default = f.default;
  }

  if (f.ref) {
    mapped.ref = String(f.ref).trim();
  }

  if (f.items) {
    const itemType = normalizeType(f.items.type);
    mapped.items = { type: itemType };

    if (f.items.ref) {
      mapped.items.ref = String(f.items.ref).trim();
    }

    if (Array.isArray(f.items.fields)) {
      mapped.items.fields = f.items.fields.map((sf) => transformField(sf, depth + 1));
    }
  }

  if (Array.isArray(f.fields)) {
    mapped.fields = f.fields.map((sf) => transformField(sf, depth + 1));
  }

  return mapped;
};

/**
 * Validates that a `users` collection satisfies the auth schema contract
 * (required String `email` and `password` fields).
 */
const validateUsersSchema = (fields = []) => {
  if (!Array.isArray(fields)) return false;
  const hasEmail = fields.some(
    (f) =>
      String(f.key || "").trim().toLowerCase() === "email" &&
      normalizeType(f.type) === "String" &&
      f.required === true
  );
  const hasPassword = fields.some(
    (f) =>
      String(f.key || "").trim().toLowerCase() === "password" &&
      normalizeType(f.type) === "String" &&
      f.required === true
  );
  return hasEmail && hasPassword;
};

const getDefaultRlsForCollection = (collectionName, fields = []) => {
  const normalizedName = String(collectionName || "").toLowerCase();
  const keys = fields.map((f) => f.key);

  let ownerField = "userId";
  if (normalizedName === "users") {
    ownerField = "_id";
  } else if (keys.includes("userId")) {
    ownerField = "userId";
  } else if (keys.includes("ownerId")) {
    ownerField = "ownerId";
  }

  return {
    enabled: false,
    mode: "public-read",
    ownerField,
    requireAuthForWrite: true,
  };
};

const mergeRlsConfig = (collectionName, fields, rlsInput, existingRls = null) => {
  const base = existingRls || getDefaultRlsForCollection(collectionName, fields);
  if (!rlsInput) return base;
  const merged = {
    enabled: rlsInput.enabled !== undefined ? rlsInput.enabled : base.enabled,
    mode: rlsInput.mode !== undefined ? rlsInput.mode : base.mode,
    ownerField: rlsInput.ownerField !== undefined ? rlsInput.ownerField : base.ownerField,
    requireAuthForWrite:
      rlsInput.requireAuthForWrite !== undefined
        ? rlsInput.requireAuthForWrite
        : base.requireAuthForWrite,
  };
  for (const roleKey of ["readRoles", "writeRoles", "deleteRoles", "bypassRoles"]) {
    if (rlsInput[roleKey] !== undefined) {
      merged[roleKey] = rlsInput[roleKey];
    } else if (existingRls && existingRls[roleKey] !== undefined) {
      merged[roleKey] = existingRls[roleKey];
    }
  }
  return merged;
};

const invalidateProjectCaches = async (fullProject, req) => {
  const projectId = fullProject._id.toString();
  await deleteProjectById(projectId);
  await setProjectById(projectId, fullProject.toObject());
  if (fullProject.publishableKey) {
    await deleteProjectByApiKeyCache(fullProject.publishableKey);
  }
  if (fullProject.secretKey) {
    await deleteProjectByApiKeyCache(fullProject.secretKey);
  }
  if (req?.hashedApiKey) {
    await deleteProjectByApiKeyCache(req.hashedApiKey);
  }
};

const sanitizeProjectForResponse = (fullProject) => {
  const projectObj = fullProject.toObject();
  delete projectObj.publishableKey;
  delete projectObj.secretKey;
  delete projectObj.jwtSecret;
  delete projectObj.byok;
  delete projectObj.resendApiKey;
  delete projectObj.authProviders;
  return projectObj;
};

const handleControllerError = (err, next, fallbackMessage) => {
  if (err instanceof z.ZodError) {
    return next(new AppError(400, err.issues?.[0]?.message || "Invalid schema payload."));
  }
  if (err instanceof AppError) {
    return next(err);
  }
  if (err?.message && err.message.startsWith("Cannot create unique index on")) {
    return next(new AppError(422, err.message));
  }
  console.error(err);
  return next(new AppError(500, fallbackMessage));
};

module.exports.listSchemas = async (req, res, next) => {
  try {
    const project = req.project;
    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    return new ApiResponse(
      { collections: project.collections || [] },
      "Schemas retrieved successfully"
    ).send(res, 200);
  } catch (err) {
    return handleControllerError(err, next, "An error occurred while listing schemas.");
  }
};

module.exports.checkSchema = async (req, res, next) => {
  try {
    const { collectionName } = req.params;
    const project = req.project;

    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    const collectionConfig = project.collections.find(
      (c) => c.name === collectionName
    );

    if (!collectionConfig) {
      return next(new AppError(404, "Schema/Collection not found"));
    }

    return new ApiResponse({ collection: collectionConfig }, "Schema exists").send(res, 200);
  } catch (err) {
    return handleControllerError(err, next, err.message);
  }
};

module.exports.createSchema = async (req, res, next) => {
  let fullProject;
  let connection;
  let compiledCollectionName;
  let collectionWasPersisted = false;
  let collectionNameForRollback;
  let collectionExistedBefore = false;

  try {
    const { name, fields, rls } = createSchemaApiKeySchema.parse(req.body);
    collectionNameForRollback = name;
    const project = req.project;
    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    const projectId = project._id;
    fullProject = await Project.findById(projectId);

    if (!fullProject) {
      return next(new AppError(404, "Project not found"));
    }

    const exists = fullProject.collections.find((c) => c.name === name);
    if (exists) {
      return next(new AppError(400, "Collection/Schema already exists"));
    }

    // Enforce plan collection limit (matching dashboard-api)
    const dev = await Developer.findById(fullProject.owner).select(
      "plan trialEndsAt subscriptionId customLimits isVerified"
    );
    if (dev) {
      const effectivePlan = resolveEffectivePlan(dev);
      const limits = getPlanLimits({
        plan: effectivePlan,
        customLimits: fullProject.customLimits || null,
      });
      if (limits.maxCollections !== -1 && fullProject.collections.length >= limits.maxCollections) {
        return next(
          new AppError(
            403,
            `Collection limit reached (${limits.maxCollections}). Please upgrade your plan to create more collections.`
          )
        );
      }
    }

    if (!fullProject.jwtSecret) {
      fullProject.jwtSecret = generateApiKey("jwt_");
    }

    const transformedFields = fields.map((f) => transformField(f));

    if (name === "users" && !validateUsersSchema(transformedFields)) {
      return next(
        new AppError(
          422,
          "The 'users' collection must have required 'email' and 'password' string fields."
        )
      );
    }

    compiledCollectionName = fullProject.resources.db.isExternal
      ? name
      : `${fullProject._id}_${name}`;

    const newCollectionConfig = {
      name,
      model: transformedFields,
      rls: mergeRlsConfig(name, transformedFields, rls),
    };

    fullProject.collections.push(newCollectionConfig);
    await fullProject.save();
    collectionWasPersisted = true;

    connection = await getConnection(fullProject._id);

    collectionExistedBefore = await connection.db
      .listCollections({ name: compiledCollectionName }, { nameOnly: true })
      .hasNext();

    const Model = getCompiledModel(
      connection,
      newCollectionConfig,
      fullProject._id,
      fullProject.resources.db.isExternal
    );

    await createUniqueIndexes(Model, newCollectionConfig.model);

    await invalidateProjectCaches(fullProject, req);

    const projectObj = sanitizeProjectForResponse(fullProject);
    const createdCollection = projectObj.collections.find((c) => c.name === name);

    return new ApiResponse(
      { collection: createdCollection, project: projectObj },
      "Schema created successfully"
    ).send(res, 201);
  } catch (err) {
    try {
      if (fullProject && collectionWasPersisted) {
        fullProject.collections = fullProject.collections.filter(
          (c) => c.name !== collectionNameForRollback
        );
        await fullProject.save();
      }

      if (connection && compiledCollectionName) {
        clearCompiledModel(connection, compiledCollectionName);

        if (!collectionExistedBefore) {
          await dropCollectionIfExists(connection, compiledCollectionName);
        }
      }
    } catch (rollbackErr) {
      console.error("Create schema rollback failed:", rollbackErr);
    }

    return handleControllerError(err, next, "An error occurred while creating the schema.");
  }
};

module.exports.updateSchema = async (req, res, next) => {
  let fullProject;
  let collectionIndex = -1;
  let previousCollectionSnapshot = null;
  let connection;
  let compiledCollectionName;

  try {
    const { collectionName } = req.params;
    const { fields, rls } = updateSchemaApiKeySchema.parse(req.body);
    const project = req.project;

    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    fullProject = await Project.findById(project._id);
    if (!fullProject) {
      return next(new AppError(404, "Project not found"));
    }

    collectionIndex = fullProject.collections.findIndex((c) => c.name === collectionName);
    if (collectionIndex === -1) {
      return next(new AppError(404, "Schema/Collection not found"));
    }

    const transformedFields = fields.map((f) => transformField(f));

    if (collectionName === "users" && !validateUsersSchema(transformedFields)) {
      return next(
        new AppError(
          422,
          "The 'users' collection must have required 'email' and 'password' string fields."
        )
      );
    }

    const existingCol = fullProject.collections[collectionIndex];
    previousCollectionSnapshot = {
      model: existingCol.model,
      rls: existingCol.rls,
    };

    fullProject.collections[collectionIndex].model = transformedFields;
    fullProject.collections[collectionIndex].rls = mergeRlsConfig(
      collectionName,
      transformedFields,
      rls,
      existingCol.rls
    );

    await fullProject.save();

    connection = await getConnection(fullProject._id);
    compiledCollectionName = fullProject.resources.db.isExternal
      ? collectionName
      : `${fullProject._id}_${collectionName}`;

    clearCompiledModel(connection, compiledCollectionName);

    const Model = getCompiledModel(
      connection,
      fullProject.collections[collectionIndex],
      fullProject._id,
      fullProject.resources.db.isExternal
    );

    await createUniqueIndexes(Model, fullProject.collections[collectionIndex].model);

    await invalidateProjectCaches(fullProject, req);

    const projectObj = sanitizeProjectForResponse(fullProject);
    const updatedCollection = projectObj.collections.find((c) => c.name === collectionName);

    return new ApiResponse(
      { collection: updatedCollection, project: projectObj },
      "Schema updated successfully"
    ).send(res, 200);
  } catch (err) {
    if (fullProject && collectionIndex !== -1 && previousCollectionSnapshot) {
      try {
        fullProject.collections[collectionIndex].model = previousCollectionSnapshot.model;
        fullProject.collections[collectionIndex].rls = previousCollectionSnapshot.rls;
        await fullProject.save();
        if (connection && compiledCollectionName) {
          clearCompiledModel(connection, compiledCollectionName);
        }
      } catch (rollbackErr) {
        console.error("Update schema rollback failed:", rollbackErr);
      }
    }

    return handleControllerError(err, next, "An error occurred while updating the schema.");
  }
};

module.exports.updateSchemaRls = async (req, res, next) => {
  try {
    const { collectionName } = req.params;
    const rlsInput = updateSchemaRlsApiKeySchema.parse(req.body);
    const project = req.project;

    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    const fullProject = await Project.findById(project._id);
    if (!fullProject) {
      return next(new AppError(404, "Project not found"));
    }

    const collectionIndex = fullProject.collections.findIndex((c) => c.name === collectionName);
    if (collectionIndex === -1) {
      return next(new AppError(404, "Schema/Collection not found"));
    }

    const existingCol = fullProject.collections[collectionIndex];
    fullProject.collections[collectionIndex].rls = mergeRlsConfig(
      collectionName,
      existingCol.model || [],
      rlsInput,
      existingCol.rls
    );

    await fullProject.save();
    await invalidateProjectCaches(fullProject, req);

    const updatedCollection = fullProject.collections[collectionIndex];
    return new ApiResponse(
      { collection: updatedCollection },
      "Schema RLS updated successfully"
    ).send(res, 200);
  } catch (err) {
    return handleControllerError(err, next, "An error occurred while updating schema RLS.");
  }
};

module.exports.deleteSchema = async (req, res, next) => {
  try {
    const { collectionName } = req.params;
    const project = req.project;

    if (!project) {
      return next(new AppError(401, "Project missing from request."));
    }

    const fullProject = await Project.findById(project._id);
    if (!fullProject) {
      return next(new AppError(404, "Project not found"));
    }

    const collectionIndex = fullProject.collections.findIndex((c) => c.name === collectionName);
    if (collectionIndex === -1) {
      return next(new AppError(404, "Schema/Collection not found"));
    }

    const isExternal = fullProject.resources?.db?.isExternal;
    const connection = await getConnection(fullProject._id);
    const finalCollectionName = isExternal
      ? collectionName
      : `${fullProject._id}_${collectionName}`;

    await dropCollectionIfExists(connection, finalCollectionName);
    clearCompiledModel(connection, finalCollectionName);

    fullProject.collections.splice(collectionIndex, 1);
    await fullProject.save();

    await invalidateProjectCaches(fullProject, req);

    return new ApiResponse(
      { deleted: collectionName },
      `Collection '${collectionName}' deleted successfully`
    ).send(res, 200);
  } catch (err) {
    return handleControllerError(err, next, "An error occurred while deleting the schema.");
  }
};
