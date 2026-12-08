jest.mock("@urbackend/common", () => {
  const inputValidation = jest.requireActual("@urbackend/common/src/utils/input.validation");
  const schemaConstants = jest.requireActual("@urbackend/common/src/utils/schema.constants");
  const AppError = jest.requireActual("@urbackend/common/src/utils/AppError");
  const ApiResponse = jest.requireActual("@urbackend/common/src/utils/ApiResponse");
  return {
    ...inputValidation,
    ...schemaConstants,
    AppError,
    ApiResponse,
    Project: {
      findById: jest.fn(),
    },
    Developer: {
      findById: jest.fn(),
    },
    resolveEffectivePlan: jest.fn(() => "free"),
    getPlanLimits: jest.fn(() => ({ maxCollections: 5 })),
    deleteProjectById: jest.fn().mockResolvedValue(undefined),
    setProjectById: jest.fn().mockResolvedValue(undefined),
    deleteProjectByApiKeyCache: jest.fn().mockResolvedValue(undefined),
    getConnection: jest.fn(),
    getCompiledModel: jest.fn(),
    clearCompiledModel: jest.fn(),
    createUniqueIndexes: jest.fn().mockResolvedValue(undefined),
    generateApiKey: jest.fn(() => "jwt_generated_123"),
  };
});

const {
  Project,
  Developer,
  getPlanLimits,
  getConnection,
  getCompiledModel,
  clearCompiledModel,
  createUniqueIndexes,
  deleteProjectById,
  setProjectById,
} = require("@urbackend/common");
const schemaController = require("../controllers/schema.controller");

const makeRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const makeMockConnection = (hasNextValue = false) => ({
  db: {
    listCollections: jest.fn(() => ({
      hasNext: jest.fn().mockResolvedValue(hasNextValue),
    })),
    dropCollection: jest.fn().mockResolvedValue(true),
  },
});

const makeProjectDoc = (overrides = {}) => {
  const doc = {
    _id: "proj_1",
    owner: "dev_1",
    publishableKey: "pk_live_1",
    secretKey: "sk_live_1",
    jwtSecret: "jwt_1",
    resources: { db: { isExternal: false } },
    collections: [],
    save: jest.fn().mockResolvedValue(true),
    toObject: jest.fn(function () {
      return {
        _id: this._id,
        owner: this.owner,
        publishableKey: this.publishableKey,
        secretKey: this.secretKey,
        jwtSecret: this.jwtSecret,
        resources: this.resources,
        collections: JSON.parse(JSON.stringify(this.collections)),
      };
    }),
    ...overrides,
  };
  return doc;
};

describe("public-api schema.controller", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getPlanLimits.mockReturnValue({ maxCollections: 5 });
    Developer.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: "dev_1", plan: "free" }),
    });
    getCompiledModel.mockReturnValue({});
    createUniqueIndexes.mockResolvedValue(undefined);
  });

  test("listSchemas returns all project collections", async () => {
    const req = { project: { collections: [{ name: "posts", model: [] }] } };
    const res = makeRes();
    const next = jest.fn();

    await schemaController.listSchemas(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: { collections: [{ name: "posts", model: [] }] },
      })
    );
  });

  test("createSchema preserves defaults, Array of Ref, Array of Object, and sets default RLS", async () => {
    const fullProject = makeProjectDoc();
    Project.findById.mockResolvedValue(fullProject);
    const conn = makeMockConnection(false);
    getConnection.mockResolvedValue(conn);

    const req = {
      project: { _id: "proj_1" },
      hashedApiKey: "hashed_sk",
      body: {
        name: "assessments",
        fields: [
          { name: "title", type: "string", required: true, unique: true },
          { name: "status", type: "String", required: false, default: "draft" },
          { name: "ownerId", type: "Ref", ref: "users", required: true },
          { name: "reviewerIds", type: "Array", items: { type: "Ref", ref: "users" } },
          {
            name: "options",
            type: "Array",
            items: {
              type: "Object",
              fields: [
                { name: "text", type: "String", required: true },
                { name: "is_correct", type: "Boolean", default: false },
              ],
            },
          },
        ],
      },
    };
    const res = makeRes();
    const next = jest.fn();

    await schemaController.createSchema(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(fullProject.collections).toHaveLength(1);
    const created = fullProject.collections[0];
    expect(created.name).toBe("assessments");
    expect(created.model[1]).toMatchObject({
      key: "status",
      type: "String",
      required: false,
      default: "draft",
    });
    expect(created.model[3]).toMatchObject({
      key: "reviewerIds",
      type: "Array",
      items: { type: "Ref", ref: "users" },
    });
    expect(created.model[4].items.fields[1]).toMatchObject({
      key: "is_correct",
      type: "Boolean",
      default: false,
    });
    expect(created.rls).toEqual({
      enabled: false,
      mode: "public-read",
      ownerField: "ownerId",
      requireAuthForWrite: true,
    });
    expect(deleteProjectById).toHaveBeenCalledWith("proj_1");
    expect(setProjectById).toHaveBeenCalled();
  });

  test("createSchema rejects invalid collection name, empty fields, and duplicate field names", async () => {
    const res = makeRes();

    for (const badBody of [
      { name: "123_invalid", fields: [{ name: "title", type: "String" }] },
      { name: "valid_name", fields: [] },
      {
        name: "valid_name",
        fields: [
          { name: "title", type: "String" },
          { name: "title", type: "Number" },
        ],
      },
      {
        name: "valid_name",
        fields: [{ name: "status", type: "String", required: true, default: "draft" }],
      },
    ]) {
      const next = jest.fn();
      await schemaController.createSchema(
        { project: { _id: "proj_1" }, body: badBody },
        res,
        next
      );
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    }
  });

  test("createSchema enforces users collection contract (422)", async () => {
    const fullProject = makeProjectDoc();
    Project.findById.mockResolvedValue(fullProject);

    const next = jest.fn();
    await schemaController.createSchema(
      {
        project: { _id: "proj_1" },
        body: {
          name: "users",
          fields: [{ name: "email", type: "String", required: true }],
        },
      },
      makeRes(),
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
  });

  test("createSchema enforces plan maxCollections limit (403)", async () => {
    const fullProject = makeProjectDoc({
      collections: [{ name: "c1" }, { name: "c2" }],
    });
    Project.findById.mockResolvedValue(fullProject);
    getPlanLimits.mockReturnValue({ maxCollections: 2 });

    const next = jest.fn();
    await schemaController.createSchema(
      {
        project: { _id: "proj_1" },
        body: {
          name: "c3",
          fields: [{ name: "title", type: "String" }],
        },
      },
      makeRes(),
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  test("updateSchema updates fields, recompiles model, and rolls back on unique index failure", async () => {
    const fullProject = makeProjectDoc({
      collections: [
        {
          name: "posts",
          model: [{ key: "title", type: "String", required: true, unique: false }],
          rls: { enabled: false, mode: "public-read", ownerField: "userId", requireAuthForWrite: true },
        },
      ],
    });
    Project.findById.mockResolvedValue(fullProject);
    getConnection.mockResolvedValue(makeMockConnection(true));

    const res = makeRes();
    const next = jest.fn();
    await schemaController.updateSchema(
      {
        project: { _id: "proj_1" },
        params: { collectionName: "posts" },
        body: {
          fields: [
            { name: "title", type: "String", required: true, unique: true },
            { name: "views", type: "Number", default: 0 },
          ],
          rls: { enabled: true, mode: "private" },
        },
      },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(clearCompiledModel).toHaveBeenCalledWith(expect.anything(), "proj_1_posts");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(fullProject.collections[0].rls.enabled).toBe(true);
    expect(fullProject.collections[0].rls.mode).toBe("private");

    // Now test rollback on createUniqueIndexes error
    createUniqueIndexes.mockRejectedValueOnce(new Error("Cannot create unique index on 'title'"));
    const nextErr = jest.fn();
    await schemaController.updateSchema(
      {
        project: { _id: "proj_1" },
        params: { collectionName: "posts" },
        body: {
          fields: [{ name: "slug", type: "String", unique: true }],
        },
      },
      makeRes(),
      nextErr
    );
    expect(nextErr).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
    expect(fullProject.collections[0].model[0].key).toBe("title");
  });

  test("updateSchemaRls updates RLS config", async () => {
    const fullProject = makeProjectDoc({
      collections: [
        {
          name: "posts",
          model: [{ key: "title", type: "String" }],
          rls: { enabled: false, mode: "public-read", ownerField: "userId", requireAuthForWrite: true },
        },
      ],
    });
    Project.findById.mockResolvedValue(fullProject);

    const res = makeRes();
    const next = jest.fn();
    await schemaController.updateSchemaRls(
      {
        project: { _id: "proj_1" },
        params: { collectionName: "posts" },
        body: { enabled: true, mode: "private", ownerField: "authorId" },
      },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(fullProject.collections[0].rls).toEqual({
      enabled: true,
      mode: "private",
      ownerField: "authorId",
      requireAuthForWrite: true,
    });
  });

  test("deleteSchema drops collection, clears model, and removes collection", async () => {
    const fullProject = makeProjectDoc({
      collections: [{ name: "posts", model: [] }],
    });
    Project.findById.mockResolvedValue(fullProject);
    const conn = makeMockConnection(true);
    getConnection.mockResolvedValue(conn);

    const res = makeRes();
    const next = jest.fn();
    await schemaController.deleteSchema(
      {
        project: { _id: "proj_1" },
        params: { collectionName: "posts" },
      },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(conn.db.dropCollection).toHaveBeenCalledWith("proj_1_posts");
    expect(clearCompiledModel).toHaveBeenCalledWith(conn, "proj_1_posts");
    expect(fullProject.collections).toHaveLength(0);
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
