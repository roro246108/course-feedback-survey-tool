// Express application for AuthenticationLambda.
//
// Contains ONLY the Authentication routes (/api/auth/*) and the Admin user
// management routes (/api/admin/*). It reuses the existing routers,
// controllers, services and models unchanged and does not call listen();
// authentication/lambda.js wraps it with serverless-http.
//
// Local development still uses backend/server.js, which mounts the same
// routers on the same paths.

const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");

function createAuthApp({ env = process.env } = {}) {
  // Required here (not at file load) because these modules validate
  // ACCESS_TOKEN_SECRET, CSRF_SECRET and FRONTEND_URL when first loaded.
  const authRoutes = require("./routes/authRoutes");
  const adminUserRoutes = require("./routes/adminUserRoutes");

  const app = express();

  app.disable("x-powered-by");

  // Behind API Gateway (and CloudFront in production) the client address
  // arrives in X-Forwarded-For. Trust exactly one proxy hop so
  // express-rate-limit keys on the address API Gateway saw.
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(
    cors({
      origin: env.FRONTEND_URL || "http://localhost:5173",
      credentials: true,
    })
  );
  app.use(express.json({ limit: "10kb" }));
  app.use(cookieParser());

  // Dependency-free liveness check (no database call).
  app.get("/api/auth/health", (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ success: true, service: "authentication" });
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/admin", adminUserRoutes);

  app.use((req, res) =>
    res.status(404).json({ success: false, message: "Route not found." })
  );

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (error?.type === "entity.parse.failed") {
      return res.status(400).json({ success: false, message: "Malformed JSON request body." });
    }

    if (error?.type === "entity.too.large") {
      return res.status(413).json({ success: false, message: "Request body is too large." });
    }

    // Error metadata only; never request bodies, tokens or passwords.
    console.error(
      JSON.stringify({
        event: "auth_unhandled_error",
        requestId: req.requestId,
        errorName: error?.name,
        errorCode: typeof error?.code === "string" ? error.code : undefined,
      })
    );

    if (res.headersSent) {
      return next(error);
    }

    return res.status(500).json({
      success: false,
      message: "An unexpected server error occurred.",
    });
  });

  return app;
}

module.exports = { createAuthApp };
