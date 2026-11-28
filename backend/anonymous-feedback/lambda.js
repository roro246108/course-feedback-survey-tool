
// ======================================
// AWS Lambda entry point for AnonymousFeedbackLambda.
//
// Handler setting (ZIP root = contents of the packaged backend subset):
//   anonymous-feedback/lambda.handler
//
// Flow per cold start:
//   1. loadSecretsIntoEnv()  - optional Secrets Manager -> process.env
//   2. require("./app")      - loads existing routes/controllers/models;
//                              database/db.js creates ONE pg Pool here
//   3. serverless-http       - adapts API Gateway HTTP API (payload 2.0)
//                              and REST (1.0) events to Express
// Warm invocations reuse the same app instance and pg Pool.
// ======================================

const serverless = require("serverless-http");

const { loadSecretsIntoEnv } = require("./config/secrets");
const logger = require("./utils/logger");

let appHandlerPromise = null;

async function initialize() {
  // database/db.js calls dotenv.config(); there is no .env file on Lambda,
  // but dotenv still prints an unstructured "injected env (0)" line on
  // every cold start. Silence it here only (local server.js is unaffected).
  if (process.env.DOTENV_CONFIG_QUIET === undefined) {
    process.env.DOTENV_CONFIG_QUIET = "true";
  }

  await loadSecretsIntoEnv();

  // Required only after secrets are in process.env, because db.js and
  // tokenService.js read their configuration at require time.
  const { createApp } = require("./app");
  const app = createApp();

  // The shared pool (database/db.js) has no 'error' listener. In Lambda,
  // Neon may close idle sockets while the environment is frozen; pg then
  // emits 'error' on the pool, which would crash the process without a
  // listener. pg discards the broken client and opens a new one on the
  // next query.
  const pool = require("../database/db");

  // database/db.js sets no connection timeout, and pg's default is "wait
  // forever". In Lambda an unreachable or slow-waking Neon endpoint would
  // hold the request until the function timeout (no response, no log from
  // this code). pg-pool reads this option on every new connection, so it
  // can be applied here without changing the shared db.js.
  if (!pool.options.connectionTimeoutMillis) {
    const configured = Number(process.env.DB_CONNECTION_TIMEOUT_MS);
    pool.options.connectionTimeoutMillis =
      Number.isSafeInteger(configured) && configured > 0 ? configured : 5000;
  }

  if (pool.listenerCount("error") === 0) {
    pool.on("error", (error) => {
      logger.warn("db.idle_client_error", { error: logger.serializeError(error) });
    });
  }

  return serverless(app, {
    request(request, event, context) {
      request.requestId = context?.awsRequestId;
    },
  });
}

function serviceUnavailable() {
  return {
    statusCode: 503,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      success: false,
      message: "Service temporarily unavailable.",
      code: "SERVICE_UNAVAILABLE",
    }),
  };
}

async function handler(event, context) {
  if (context) {
    // Do not wait for idle pg pool sockets before returning.
    context.callbackWaitsForEmptyEventLoop = false;
  }

  // Every log line of this invocation carries the Lambda request ID.
  return logger.runWithRequestContext(
    { requestId: context?.awsRequestId },
    () => handleInvocation(event, context)
  );
}

async function handleInvocation(event, context) {
  if (!appHandlerPromise) {
    appHandlerPromise = initialize().catch((error) => {
      // Allow the next invocation to retry initialization.
      appHandlerPromise = null;
      throw error;
    });
  }

  let appHandler;

  try {
    appHandler = await appHandlerPromise;
  } catch (error) {
    logger.error("lambda.init_failed", {
      requestId: context?.awsRequestId,
      error: logger.serializeError(error),
    });
    logger.metric("InitFailed");
    return serviceUnavailable();
  }

  return appHandler(event, context);
}

module.exports = {
  handler,
  __testing: {
    reset() {
      appHandlerPromise = null;
    },
  },
};
