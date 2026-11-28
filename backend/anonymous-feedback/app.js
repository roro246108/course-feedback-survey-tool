
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const { registerAnonymousFeedbackRoutes } = require("./routes");
const logger = require("./utils/logger");

// ======================================
// Express application for AnonymousFeedbackLambda.
//
// Contains ONLY the Anonymous Feedback routes (no authentication, survey
// management or analytics routes). It reuses the existing routers,
// controllers, services and models unchanged. It does not call listen();
// backend/anonymous-feedback/lambda.js wraps it with serverless-http.
//
// Local development still uses backend/server.js, which mounts the same
// routes through the same registerAnonymousFeedbackRoutes() function.
// ======================================

function requestContext(req, res, next) {
  // Lambda: set from context.awsRequestId in lambda.js. Locally: random.
  req.requestId = req.requestId || crypto.randomUUID();
  res.set("X-Request-Id", req.requestId);

  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

    // Path only: query strings are never logged.
    logger.info("http.request", {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs),
    });

    if (res.statusCode === 429) {
      logger.metric("RateLimited");
    }

    if (res.statusCode >= 500) {
      logger.metric("ServerError", 1, { StatusCode: String(res.statusCode) });
    }
  });

  return next();
}

function notFound(req, res) {
  return res.status(404).json({
    success: false,
    message: "Route not found.",
    code: "NOT_FOUND",
  });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      message: "Malformed JSON request body.",
      code: "INVALID_JSON",
    });
  }

  if (error?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      message: "Request body is too large.",
      code: "PAYLOAD_TOO_LARGE",
    });
  }

  logger.error("http.unhandled_error", {
    requestId: req.requestId,
    error: logger.serializeError(error),
  });

  if (res.headersSent) {
    return next(error);
  }

  return res.status(500).json({
    success: false,
    message: "An unexpected server error occurred.",
    code: "INTERNAL_SERVER_ERROR",
  });
}

function createApp() {
  const app = express();

  app.disable("x-powered-by");
  app.use(requestContext);
  app.use(helmet());

  // CORS is expected to be enforced by API Gateway as well. For HTTP APIs
  // with CORS configured, API Gateway ignores integration CORS headers, so
  // keeping this here is harmless and keeps parity with server.js.
  app.use(
    cors({
      origin: process.env.FRONTEND_URL || "http://localhost:5173",
      credentials: true,
    })
  );

  // Same body limit as server.js.
  app.use(express.json({ limit: "10kb" }));

  registerAnonymousFeedbackRoutes(app);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = {
  createApp,
};
