const { AppError } = require("@urbackend/common");
const { Project } = require("@urbackend/common");
const { hashApiKey } = require("@urbackend/common");
const {
  setProjectByApiKeyCache,
  getProjectByApiKeyCache,
  deleteProjectByApiKeyCache,
} = require("@urbackend/common");

module.exports = async (req, res, next) => {
  try {
    // x-api-key header is preferred. For browser-navigation endpoints (e.g. social OAuth start),
    // a publishable key may be supplied via the `key` query parameter instead.
    const headerKey = req.header("x-api-key");
    const queryKey =
      typeof req.query?.key === "string" ? req.query.key : undefined;

    // Only allow publishable keys (pk_live_) via query param; secret keys must use the header.
    const apiKey =
      headerKey || (queryKey?.startsWith("pk_live_") ? queryKey : undefined);

    // Striping the key from req.query immediately after reading so it is not forwarded to
    // downstream middleware, controllers, or access logs.
    if (req.query && typeof req.query === "object") {
      delete req.query.key;
    }

    if (!apiKey) {
      return next(new AppError(401, "API key not found"));
    }

    const isSecret = apiKey.startsWith("sk_live_");
    const keyField = isSecret ? "secretKey" : "publishableKey";
    const hashedApi = hashApiKey(apiKey);

    let project = await getProjectByApiKeyCache(isSecret ? hashedApi : apiKey);

    // Treat stale cache entries written before authConfig existed as a miss so they refresh.
    const invalidateIfStale = async (p) => {
      if (!p) return null;
      const missingJwt = p.jwtSecret === null;
      const missingAuthConfig = !Object.prototype.hasOwnProperty.call(p, "authConfig");
      if (!missingJwt && !missingAuthConfig) return p;

      try {
        if (isSecret) {
          // For secret keys we only ever read hashedApi.
          await deleteProjectByApiKeyCache(hashedApi);
        } else {
          // For publishable keys we may have cached under both raw apiKey and hashedApi.
          // (Depending on the producer/reader mismatch.)
          await deleteProjectByApiKeyCache(apiKey);
          await deleteProjectByApiKeyCache(hashedApi);
        }
      } catch (e) {
        // Deletion failure should not block refetch.
        console.error("[verifyApiKey] cache invalidation failed:", e);
      }
      return null;
    };

    project = await invalidateIfStale(project);

    if (!project && !isSecret) {
      project = await getProjectByApiKeyCache(hashedApi);
      project = await invalidateIfStale(project);
    }

    if (!project) {
      const queryCondition = isSecret
        ? { [keyField]: hashedApi }
        : { $or: [{ [keyField]: apiKey }, { [keyField]: hashedApi }] };

      project = await Project.findOne(queryCondition)
        .select(
          `
                    name
                    owner
                    resources
                    collections
                    databaseLimit
                    databaseUsed
                    storageLimit
                    storageUsed
                    jwtSecret
                    allowedDomains
                    isAuthEnabled
                    allowPublicSignup
                    authConfig
                    siteUrl
                `,
        )
        .populate("owner", "isVerified")
        .lean();

      if (!project) {
        return next(
          new AppError(
            401,
            "Please use a valid API key or regenerate a new one from the dashboard.",
            "API key is expired or invalid.",
          ),
        );
      }

      if (!project.owner?.isVerified) {
        return next(
          new AppError(
            401,
            "Verify your account on https://urbackend.bitbros.in/dashboard",
            "Owner not verified",
          ),
        );
      }

      // Normalize authConfig so legacy projects without it still get cache hits
      project.authConfig = {
        defaultRole: project.authConfig?.defaultRole || "user",
        roles:
          Array.isArray(project.authConfig?.roles) && project.authConfig.roles.length > 0
            ? project.authConfig.roles
            : ["user", "admin"],
      };

      const cacheKey = isSecret
        ? hashedApi
        : project[keyField] === apiKey
          ? apiKey
          : hashedApi;
      await setProjectByApiKeyCache(cacheKey, project);
    }

    if (!project.owner?.isVerified) {
      return next(
        new AppError(
          401,
          "Verify your account on https://urbackend.bitbros.in/dashboard",
          "Owner not verified",
        ),
      );
    }

    if (!project.resources) project.resources = {};
    if (!project.resources.db) project.resources.db = { isExternal: false };
    if (!project.resources.storage)
      project.resources.storage = { isExternal: false };

    if (!isSecret) {
      let allowedDomains = project.allowedDomains || ["*"];
      const origin = req.headers.origin || req.headers.referer;

      if (!allowedDomains.includes("*")) {
        if (!origin) {
          return next(
            new AppError(
              403,
              "Forbidden: Origin header missing and this key is restricted to specific domains.",
            ),
          );
        }

        try {
          const parsedOrigin = new URL(origin);
          const originUrl = parsedOrigin.origin;
          const originHostname = parsedOrigin.hostname;

          const isAllowed = allowedDomains.some((domain) => {
            let cleanDomain = domain.trim();
            if (cleanDomain.endsWith("/")) {
              cleanDomain = cleanDomain.slice(0, -1);
            }

            if (cleanDomain.startsWith("*.")) {
              const baseDomain = cleanDomain.substring(2);
              return (
                originHostname === baseDomain ||
                originHostname.endsWith("." + baseDomain)
              );
            }

            return originUrl === cleanDomain || originHostname === cleanDomain;
          });

          if (!isAllowed) {
            return next(
              new AppError(
                403,
                `Forbidden: Origin ${originUrl} is not allowed by this project's CORS policy.`,
              ),
            );
          }
        } catch (err) {
          return next(new AppError(400, "Invalid Origin header format."));
        }
      }
    }

    req.project = project;
    req.hashedApiKey = hashedApi;
    req.keyRole = isSecret ? "secret" : "publishable";
    next();
  } catch (err) {
    console.error("[verifyApiKey] Unexpected error:", err);
    next(new AppError(500, "Internal Server Error"));
  }
};
