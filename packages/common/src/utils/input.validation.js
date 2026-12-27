const z = require("zod");
const mongoose = require("mongoose");
const {
  MAX_FIELD_DEPTH,
  UNIQUE_SUPPORTED_TYPES,
} = require("./schema.constants");

module.exports.loginSchema = z.object({
  email: z
    .string()
    .min(1, { message: "Email is required." })
    .email({ message: "Invalid email format." })
    .max(100, { message: "Email is too long." }),
  password: z
    .string()
    .min(6, { message: "Password must be at least 6 characters" })
    .max(100, { message: "Password is too long." }),
});

module.exports.signupSchema = z.object({
  username: z
    .string()
    .min(3, { message: "Username must be at least 3 characters." })
    .max(50, { message: "Username must be between 3 and 50 characters." }),

  email: z
    .string()
    .min(1, { message: "Email is required." })
    .email({ message: "Invalid email format." })
    .max(100, { message: "Email is too long." }),

  password: z
    .string()
    .min(6, { message: "Password must be at least 6 characters." })
    .max(100, { message: "Password is too long." }),
});

module.exports.changePasswordSchema = z.object({
  currentPassword: z
    .string()
    .min(1, "Current password is required")
    .max(100, "Password is too long."),
  newPassword: z
    .string()
    .min(6, "New password must be at least 6 characters")
    .max(100, "Password is too long."),
});

module.exports.deleteAccountSchema = z.object({
  password: z
    .string()
    .min(1, "Password is required")
    .max(100, "Password is too long."),
});

module.exports.onlyEmailSchema = z.object({
  email: z
    .string()
    .email("Invalid email format")
    .max(100, "Email is too long."),
});

module.exports.verifyOtpSchema = z.object({
  email: z
    .string()
    .email("Invalid email format")
    .max(100, "Email is too long."),
  otp: z.string().length(6, "OTP must be 6 digits"),
});

module.exports.resetPasswordSchema = z.object({
  email: z.string().email("Invalid email format"),
  otp: z.string().length(6, "OTP must be 6 digits"),
  newPassword: z
    .string()
    .min(6, "Password must be at least 6 characters")
    .max(100, "Password is too long."),
});

module.exports.updateOnboardingSchema = z
  .object({
    completed: z.boolean().optional(),
    steps: z
      .object({
        projectCreated: z.boolean().optional(),
        collectionCreated: z.boolean().optional(),
        firstApiCall: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (data) => !data.steps || Object.values(data.steps).filter((value) => value === true).length <= 1,
    { message: "Only one onboarding step can be completed at a time." },
  )
  .refine(
    (data) => data.completed !== undefined || data.steps !== undefined,
    { message: "At least one onboarding field must be provided." },
  );

module.exports.createProjectSchema = z.object({
  name: z.string().min(1, "Project name is required"),
  description: z.string().optional(),
  templateId: z.string().optional(),
  siteUrl: z.preprocess(
    (val) => (val === "" || val === null ? undefined : val),
    z
      .string()
      .url("Invalid Site URL format")
      .refine(
        (url) => {
          try {
            const parsed = new URL(url);
            return (
              parsed.protocol === "https:" ||
              (parsed.protocol === "http:" &&
                ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname))
            );
          } catch {
            return false;
          }
        },
        "Site URL must use HTTPS (or http://localhost for local development)",
      )
      .optional(),
  ),
});

const buildFieldSchemaZod = (depth = 1) => {
  const base = z
    .object({
      key: z
        .string()
        .min(1, "Field name is required")
        .regex(/^(?!\$)(?!.*\.)\S+$/, {
          message:
            "Field name must not start with '$', contain '.', or include whitespace",
        }),
      type: z.enum([
        "String",
        "Number",
        "Boolean",
        "Date",
        "Object",
        "Array",
        "Ref",
      ]),
      required: z.boolean().optional(),
      unique: z.boolean().optional(),
      default: z.any().optional(),
      ref: z.string().optional(),
      items: z
        .object({
          type: z.enum([
            "String",
            "Number",
            "Boolean",
            "Date",
            "Object",
            "Ref",
          ]),
          ref: z.string().trim().min(1).optional(),
          fields: z.lazy(() =>
            depth < MAX_FIELD_DEPTH
              ? z.array(buildFieldSchemaZod(depth + 1)).optional()
              : z.undefined().optional(),
          ),
        })
        .optional(),
      fields: z.lazy(() =>
        depth < MAX_FIELD_DEPTH
          ? z.array(buildFieldSchemaZod(depth + 1)).optional()
          : z.undefined().optional(),
      ),
    })
    .refine(
      (data) => {
        if (
          data.type === "Object" &&
          (!data.fields || data.fields.length === 0)
        )
          return false;
        if (data.type === "Array") {
          if (!data.items) return false;
          if (
            data.items.type === "Object" &&
            (!data.items.fields || data.items.fields.length === 0)
          )
            return false;
          if (data.items.type === "Ref" && !data.items.ref) return false;
        }
        if (data.type === "Ref" && !data.ref) return false;
        if (
          depth >= MAX_FIELD_DEPTH &&
          (data.type === "Object" ||
            (data.type === "Array" && data.items?.type === "Object"))
        )
          return false;
        if (data.unique === true) {
          if (depth > 1) return false;
          if (!UNIQUE_SUPPORTED_TYPES.includes(data.type)) return false;
        }
        return true;
      },
      {
        message:
          "Invalid field configuration, nesting depth exceeded (max 3 levels), or unique is only supported for top-level primitive fields.",
      },
    )
    .refine(
      (field) => {
        // Reject defaults on required fields
        if (field.required === true && field.default !== undefined)
          return false;
        // Reject defaults for unsupported types
        if (field.default === undefined) return true;
        const unsupported = ["Date", "Object", "Array", "Ref"];
        if (unsupported.includes(field.type)) return false;
        // Type-match check
        if (field.type === "String" && typeof field.default !== "string")
          return false;
        if (field.type === "Number" && typeof field.default !== "number")
          return false;
        if (field.type === "Boolean" && typeof field.default !== "boolean")
          return false;
        return true;
      },
      {
        message:
          "Default value type must match field type, and required fields cannot have defaults",
      },
    );

  return base;
};

const fieldSchemaZod = buildFieldSchemaZod(1);

// SCHEMA - CREATE COLLECTION (DASHBOARD)
module.exports.createCollectionSchema = z.object({
  projectId: z.string().min(1, "Project ID is required"),
  collectionName: z.string().min(1, "Collection Name is required"),
  schema: z.array(fieldSchemaZod).min(1, "At least one field is required"),
});

// SCHEMA - EDIT COLLECTION (DASHBOARD)
module.exports.editCollectionSchema = z.object({
  projectId: z.string().min(1, "Project ID is required"),
  collectionName: z.string().min(1, "Collection Name is required"),
  schema: z.array(fieldSchemaZod).min(1, "At least one field is required"),
});

// SYNC SCHEMA (CLI)
// Validates the full collections array sent by `ub push`.
// Each entry carries a name + model (field definitions).
// RLS is optional but the controller preserves existing RLS for
// known collections and applies safe defaults for new ones.
const syncCollectionEntrySchema = z.object({
  name: z
    .string()
    .min(1, "Collection name is required")
    .max(64, "Collection name is too long")
    .regex(
      /^[a-zA-Z_][a-zA-Z0-9_-]*$/,
      "Collection name must start with a letter or underscore and contain only alphanumeric characters, hyphens, or underscores",
    ),
  model: z.array(fieldSchemaZod).default([]),
});

module.exports.syncSchemaPayload = z.object({
  collections: z
    .array(syncCollectionEntrySchema)
    .min(1, "At least one collection is required")
    .max(100, "Cannot sync more than 100 collections at once")
    .refine(
      (cols) => {
        const names = cols.map((c) => c.name);
        return new Set(names).size === names.length;
      },
      { message: "Duplicate collection names are not allowed" },
    ),
});

// SCHEMA - CREATE / UPDATE COLLECTION (API)
const normalizeTypeName = (type) =>
  typeof type === "string"
    ? type.charAt(0).toUpperCase() + type.slice(1).toLowerCase()
    : "";

const hasUniqueFieldNames = (fields = []) => {
  if (!Array.isArray(fields)) return true;
  const seen = new Set();
  for (const field of fields) {
    const fieldName = String(field?.name || "").trim();
    if (seen.has(fieldName)) return false;
    seen.add(fieldName);
    if (Array.isArray(field?.fields) && !hasUniqueFieldNames(field.fields)) {
      return false;
    }
    if (
      Array.isArray(field?.items?.fields) &&
      !hasUniqueFieldNames(field.items.fields)
    ) {
      return false;
    }
  }
  return true;
};

const roleSlugSchema = z
  .string()
  .trim()
  .min(1, "Role name is required")
  .max(32, "Role name must be 32 characters or fewer")
  .regex(/^[a-z][a-z0-9_-]*$/, "Role name must start with a lowercase letter and contain only lowercase letters, numbers, '_' or '-'.");

const roleListSchema = z.array(roleSlugSchema).max(20, "Maximum 20 roles allowed per rule.");

const rlsConfigApiSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(["public-read", "private", "owner-write-only"]).optional(),
  ownerField: z.string().trim().min(1, "ownerField is required").max(64).optional(),
  requireAuthForWrite: z.boolean().optional(),
  readRoles: roleListSchema.optional(),
  writeRoles: roleListSchema.optional(),
  deleteRoles: roleListSchema.optional(),
  bypassRoles: roleListSchema.optional(),
});

module.exports.roleSlugSchema = roleSlugSchema;
module.exports.updateAuthConfigSchema = z
  .object({
    defaultRole: roleSlugSchema.optional(),
    roles: z.array(roleSlugSchema).min(1, "At least one role is required").max(20).optional(),
  })
  .strict();

const buildApiFieldSchemaZod = (depth = 1) => {
  const base = z
    .object({
      name: z
        .string()
        .trim()
        .min(1, "Field name is required")
        .max(64, "Field name is too long")
        .regex(/^(?!\$)(?!.*\.)\S+$/, {
          message:
            "Field name must not start with '$', contain '.', or include whitespace",
        }),
      type: z.enum([
        "string",
        "number",
        "boolean",
        "date",
        "object",
        "array",
        "ref",
        "String",
        "Number",
        "Boolean",
        "Date",
        "Object",
        "Array",
        "Ref",
      ]),
      required: z.boolean().optional(),
      unique: z.boolean().optional(),
      default: z.any().optional(),
      ref: z.string().trim().min(1).optional(),
      items: z
        .object({
          type: z.enum([
            "string",
            "number",
            "boolean",
            "date",
            "object",
            "ref",
            "String",
            "Number",
            "Boolean",
            "Date",
            "Object",
            "Ref",
          ]),
          ref: z.string().trim().min(1).optional(),
          fields: z.lazy(() =>
            depth < MAX_FIELD_DEPTH
              ? z.array(buildApiFieldSchemaZod(depth + 1)).optional()
              : z.undefined().optional(),
          ),
        })
        .optional(),
      fields: z.lazy(() =>
        depth < MAX_FIELD_DEPTH
          ? z.array(buildApiFieldSchemaZod(depth + 1)).optional()
          : z.undefined().optional(),
      ),
    })
    .refine(
      (data) => {
        const normalType = normalizeTypeName(data.type);
        const itemType = data.items?.type ? normalizeTypeName(data.items.type) : "";

        if (
          normalType === "Object" &&
          (!data.fields || data.fields.length === 0)
        )
          return false;
        if (normalType === "Array") {
          if (!data.items) return false;
          if (
            itemType === "Object" &&
            (!data.items.fields || data.items.fields.length === 0)
          )
            return false;
          if (itemType === "Ref" && !data.items.ref) return false;
        }
        if (normalType === "Ref" && !data.ref) return false;
        if (
          depth >= MAX_FIELD_DEPTH &&
          (normalType === "Object" ||
            (normalType === "Array" && itemType === "Object"))
        )
          return false;
        if (data.unique === true) {
          if (depth > 1) return false;
          if (!UNIQUE_SUPPORTED_TYPES.includes(normalType)) return false;
        }

        return true;
      },
      {
        message:
          "Invalid field configuration, nesting depth exceeded (max 3 levels), or unique is only supported for top-level primitive fields.",
      },
    )
    .refine(
      (field) => {
        // Reject defaults on required fields
        if (field.required === true && field.default !== undefined)
          return false;
        // Reject defaults for unsupported types
        if (field.default === undefined) return true;

        const normalType = normalizeTypeName(field.type);

        const unsupported = ["Date", "Object", "Array", "Ref"];
        if (unsupported.includes(normalType)) return false;

        // Type-match check
        if (normalType === "String" && typeof field.default !== "string")
          return false;
        if (
          normalType === "Number" &&
          (typeof field.default !== "number" || !Number.isFinite(field.default))
        )
          return false;
        if (normalType === "Boolean" && typeof field.default !== "boolean")
          return false;
        return true;
      },
      {
        message:
          "Default value type must match field type, and required fields cannot have defaults",
      },
    );

  return base;
};

const apiFieldsArraySchema = z
  .array(buildApiFieldSchemaZod(1))
  .min(1, "At least one field is required")
  .refine(hasUniqueFieldNames, {
    message: "Duplicate field names are not allowed at the same level",
  });

module.exports.createSchemaApiKeySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Collection Name is required")
    .max(64, "Collection name is too long")
    .regex(
      /^[a-zA-Z_][a-zA-Z0-9_-]*$/,
      "Collection name must start with a letter or underscore and contain only alphanumeric characters, hyphens, or underscores",
    ),
  fields: apiFieldsArraySchema,
  rls: rlsConfigApiSchema.optional(),
});

module.exports.updateSchemaApiKeySchema = z.object({
  fields: apiFieldsArraySchema,
  rls: rlsConfigApiSchema.optional(),
});

module.exports.updateSchemaRlsApiKeySchema = rlsConfigApiSchema.refine(
  (data) => Object.keys(data).length > 0,
  { message: "At least one RLS setting is required" },
);

module.exports.aggregateSchema = z.object({
  pipeline: z
    .array(
      z.record(z.string(), z.unknown()).refine(
        (stage) => Object.keys(stage).length > 0,
        { message: "Each aggregation stage must be a non-empty object." },
      ),
    )
    .min(1, "Pipeline must contain at least one stage."),
});

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isDangerousKey = (key) =>
  key.startsWith('$') || BLOCKED_KEYS.has(key);

const sanitizeValue = (value) => {
  if (Array.isArray(value)) return value.map(sanitizeValue);

  if (value !== null && typeof value === 'object') {
    return sanitize(value);
  }

  return value;
};

const sanitize = (obj) => {
  if (Array.isArray(obj)) {
    return obj.map(sanitizeValue);
  }

  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  const clean = {};

  for (const key of Object.keys(obj)) {
    if (!isDangerousKey(key)) {
      clean[key] = sanitizeValue(obj[key]);
    }
  }

  return clean;
};

module.exports.sanitize = sanitize;

module.exports.sanitizeObjectId = (value) => {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized) return null;
  return mongoose.Types.ObjectId.isValid(normalized) ? normalized : null;
};

module.exports.sanitizeNonEmptyString = (value, options = {}) => {
  if (typeof value !== "string") return null;

  const { maxLength = 1024, allowNullByte = false } = options;
  const normalized = value.trim();

  if (!normalized) return null;
  if (normalized.length > maxLength) return null;
  if (!allowNullByte && normalized.includes("\0")) return null;

  return normalized;
};

const emptyToUndefined = z.preprocess(
  (val) => (val === "" || val === null ? undefined : val),
  z.string().optional(),
);

module.exports.updateExternalConfigSchema = z
  .object({
    dbUri: z.preprocess(
      (val) => (val === "" || val === null ? undefined : val),
      z
        .string()
        .optional()
        .refine((val) => !val || val.startsWith("mongodb"), {
          message: "Invalid Database URI format.",
        }),
    ),
    storageUrl: z.preprocess(
      (val) => (val === "" || val === null ? undefined : val),
      z.string().url("Invalid Storage URL format").optional(),
    ),
    storageKey: emptyToUndefined,
    storageProvider: z.enum(["supabase", "s3", "cloudflare_r2"]).optional(),

    // SCHEMA - AWS S3 / CLOUDFLARE R2 FIELDS
    s3AccessKeyId: emptyToUndefined,
    s3SecretAccessKey: emptyToUndefined,
    s3Region: emptyToUndefined,
    s3Endpoint: z.preprocess(
      (val) => (val === "" || val === null ? undefined : val),
      z.string().url("Invalid Endpoint URL format").optional(),
    ),
    s3Bucket: emptyToUndefined,
    publicUrlHost: emptyToUndefined,
  })
  .refine(
    (data) => {
      if (data.storageProvider === "supabase") {
        if (!data.storageUrl || !data.storageKey) return false;
      }

      if (data.storageProvider === "s3") {
        if (
          !data.s3AccessKeyId ||
          !data.s3SecretAccessKey ||
          !data.s3Region ||
          !data.s3Bucket
        ) {
          return false;
        }
      }

      if (data.storageProvider === "cloudflare_r2") {
        if (
          !data.s3AccessKeyId ||
          !data.s3SecretAccessKey ||
          !data.s3Endpoint ||
          !data.s3Bucket ||
          !data.publicUrlHost
        ) {
          return false;
        }
      }

      // VALIDATION - REQUIRE DB URI OR STORAGE CONFIG
      return !!(
        data.dbUri ||
        data.storageProvider ||
        (data.storageUrl && data.storageKey)
      );
    },
    {
      message:
        "Provide either a DB URI or a complete Storage config for the selected provider.",
    },
  );

const socialProviderConfigSchema = z.object({
  enabled: z.boolean().optional(),
  clientId: emptyToUndefined,
  clientSecret: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || val.trim().length > 0,
      { message: "clientSecret cannot be empty when provided." },
    ),
});

module.exports.updateAuthProvidersSchema = z.object({
  github: socialProviderConfigSchema.optional(),
  google: socialProviderConfigSchema.optional(),
}).refine(
  (data) => !!(data.github || data.google),
  { message: "Provide at least one social auth provider config." },
);

module.exports.userSignupSchema = z.object({
  username: z
    .string()
    .min(3, { message: "Username must be at least 3 characters." })
    .max(50, { message: "Username must be between 3 and 50 characters." })
    .optional(),

  email: z
    .string()
    .min(1, { message: "Email is required." })
    .email({ message: "Invalid email format." })
    .max(100, { message: "Email is too long." }),

  password: z
    .string()
    .min(6, { message: "Password must be at least 6 characters." })
    .max(100, { message: "Password is too long." }),
}).passthrough();

// Webhook event config schema for per-collection events
const webhookEventConfigSchema = z.object({
  insert: z.boolean().optional(),
  update: z.boolean().optional(),
  delete: z.boolean().optional(),
  recover: z.boolean().optional(),
});

// URL validation: HTTPS required (or http://localhost for dev)
const webhookUrlSchema = z
  .string()
  .min(1, "Webhook URL is required")
  .max(2048, "URL is too long")
  .url("Invalid URL format")
  .refine(
    (url) => {
      try {
        const parsed = new URL(url);
        return (
          parsed.protocol === "https:" ||
          (parsed.protocol === "http:" && parsed.hostname === "localhost")
        );
      } catch {
        return false;
      }
    },
    "Webhook URL must use HTTPS (or http://localhost for local development)"
  );

module.exports.createWebhookSchema = z.object({
  name: z
    .string()
    .min(1, "Webhook name is required")
    .max(100, "Webhook name is too long"),
  url: webhookUrlSchema,
  secret: z
    .string()
    .min(16, "Secret must be at least 16 characters")
    .max(256, "Secret is too long"),
  events: z.record(z.string(), webhookEventConfigSchema).optional(),
  enabled: z.boolean().optional(),
});

module.exports.updateWebhookSchema = z.object({
  name: z
    .string()
    .min(1, "Webhook name is required")
    .max(100, "Webhook name is too long")
    .optional(),
  url: webhookUrlSchema.optional(),
  secret: z
    .string()
    .min(16, "Secret must be at least 16 characters")
    .max(256, "Secret is too long")
    .optional(),
  events: z.record(z.string(), webhookEventConfigSchema).optional(),
  enabled: z.boolean().optional(),
}).refine(
  (data) => Object.keys(data).length > 0,
  { message: "At least one field must be provided for update." }
);

module.exports.sendMailSchema = z
  .object({
    to: z.union([
      z.string().email("Invalid recipient email format"),
      z.array(z.string().email("Invalid recipient email format")).nonempty("Recipient list cannot be empty")
    ]),
    replyTo: z.union([
      z.string().email("Invalid replyTo email format"),
      z.array(z.string().email("Invalid replyTo email format")).nonempty("Reply-to list cannot be empty")
    ]).optional(),

    // Direct-send fields (backward compatible)
    subject: z.preprocess(
      (value) => {
        if (typeof value !== "string") return value;
        return value.trim() === "" ? undefined : value;
      },
      z
        .string()
        .min(1, "Subject is required")
        .max(200, "Subject is too long")
        .optional(),
    ),
    html: z.string().optional(),
    text: z.string().optional(),

    // Template-send fields (new)
    templateId: z.preprocess(
      (value) => {
        if (typeof value !== "string") return value;
        return value.trim() === "" ? undefined : value;
      },
      z
        .string()
        .trim()
        .regex(/^[a-fA-F0-9]{24}$/, "Invalid template id")
        .optional(),
    ),
    templateName: z.string().min(1).optional(),
    variables: z.record(z.string(), z.any()).optional(),
  })
  .refine(
    (data) => {
      const usingTemplate =
        (typeof data.templateId === "string" && data.templateId.trim()) ||
        (typeof data.templateName === "string" && data.templateName.trim());

      if (usingTemplate) return true; // template can provide subject/content

      const hasSubject = typeof data.subject === "string" && data.subject.trim().length > 0;
      const hasBody =
        (typeof data.html === "string" && data.html.trim().length > 0) ||
        (typeof data.text === "string" && data.text.trim().length > 0);

      return hasSubject && hasBody;
    },
    {
      message:
        "Provide either (subject + html/text) or a templateId/templateName.",
    },
  )
  .refine(
    (data) => !(data.templateId && data.templateName),
    { message: "Provide only one of templateId or templateName." },
  );
