// AWS Lambda entry point for AuthenticationLambda.
//
// Handler: authentication/lambda.handler
//
// Serves /api/auth/* (login, refresh, logout, CSRF, email verification,
// invitations, password reset) and /api/admin/* (Admin user management)
// through API Gateway HTTP API (payload 2.0).
//
// Per cold start:
//   1. Secrets Manager (SECRETS_ARN) -> process.env, only the keys below,
//      never overwriting values already set.
//   2. The Express app is required (tokenService, csrfProtection and the
//      database pool read their configuration at require time).
// Warm invocations reuse the app and the pg pool.

const serverless = require("serverless-http");
const { createRuntimeConfigLoader } = require("../survey-management/lambda/runtimeConfig");

const ALLOWED_SECRET_KEYS = Object.freeze([
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "CSRF_SECRET",
  "RESEND_API_KEY",
  "EMAIL_APP_PASSWORD",
]);

const REQUIRED_KEYS = Object.freeze([
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
  "CSRF_SECRET",
  "FRONTEND_URL",
]);

function serviceUnavailable() {
  return {
    statusCode: 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify({
      success: false,
      message: "The authentication service is temporarily unavailable.",
    }),
  };
}

function createAuthenticationLambda({
  env = process.env,
  configLoader = createRuntimeConfigLoader({ env, allowedKeys: ALLOWED_SECRET_KEYS }),
  appFactory = () => require("./app").createAuthApp({ env }),
  logger = console,
} = {}) {
  let appHandler = null;

  return async function handler(event, context) {
    if (context) {
      // Do not wait for idle pg pool sockets before returning.
      context.callbackWaitsForEmptyEventLoop = false;
    }

    if (!appHandler) {
      try {
        // dotenv (database/db.js, emailService.js) finds no .env in Lambda.
        if (env.DOTENV_CONFIG_QUIET === undefined) env.DOTENV_CONFIG_QUIET = "true";

        await configLoader.load({ requiredKeys: [...REQUIRED_KEYS] });
        appHandler = serverless(appFactory(), {
          request(request, lambdaEvent, lambdaContext) {
            request.requestId = lambdaContext?.awsRequestId;
          },
        });
      } catch (error) {
        // Only codes and key names are logged, never values.
        logger.error(
          JSON.stringify({
            event: "auth_lambda_init_failed",
            errorName: error?.name,
            errorCode: error?.code,
            missingKeys: error?.details?.missingKeys,
          })
        );
        return serviceUnavailable();
      }
    }

    return appHandler(event, context);
  };
}

const handler = createAuthenticationLambda();

module.exports = {
  ALLOWED_SECRET_KEYS,
  REQUIRED_KEYS,
  createAuthenticationLambda,
  handler,
};
