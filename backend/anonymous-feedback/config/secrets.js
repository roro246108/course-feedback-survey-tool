
// ======================================
// AWS Secrets Manager loader for AnonymousFeedbackLambda.
//
// If ANONYMOUS_FEEDBACK_SECRET_ID is set, the secret is read once per cold
// start and its allowed keys are copied into process.env BEFORE the Express
// app (and therefore database/db.js and tokenService.js, which read
// process.env when they are first required) is loaded.
//
// Expected secret value (JSON, SecretString):
//   { "DATABASE_URL": "...", "ACCESS_TOKEN_SECRET": "..." }
//
// If ANONYMOUS_FEEDBACK_SECRET_ID is not set (local development), nothing
// happens and values come from backend/.env via dotenv as before.
//
// Values already present in process.env are NOT overwritten, so an explicit
// Lambda environment variable takes precedence over the secret.
// Secret values are never logged; only key names are.
// ======================================

const logger = require("../utils/logger");

const ALLOWED_SECRET_KEYS = Object.freeze([
  "DATABASE_URL",
  "ACCESS_TOKEN_SECRET",
]);

async function loadSecretsIntoEnv({
  secretId = process.env.ANONYMOUS_FEEDBACK_SECRET_ID,
  client,
  createGetSecretValueCommand,
} = {}) {
  if (!secretId) {
    return { loaded: false, source: "environment", keys: [] };
  }

  if (!client || !createGetSecretValueCommand) {
    const {
      SecretsManagerClient,
      GetSecretValueCommand,
    } = require("@aws-sdk/client-secrets-manager");

    client = client || new SecretsManagerClient({});
    createGetSecretValueCommand =
      createGetSecretValueCommand ||
      ((input) => new GetSecretValueCommand(input));
  }

  const response = await client.send(
    createGetSecretValueCommand({ SecretId: secretId })
  );

  let values;

  try {
    values = JSON.parse(response?.SecretString || "");
  } catch {
    const error = new Error("Secret value is not valid JSON.");
    error.code = "SECRET_FORMAT_INVALID";
    throw error;
  }

  const appliedKeys = [];

  for (const key of ALLOWED_SECRET_KEYS) {
    if (typeof values?.[key] === "string" && values[key] && !process.env[key]) {
      process.env[key] = values[key];
      appliedKeys.push(key);
    }
  }

  logger.info("secrets.loaded", {
    source: "secretsmanager",
    appliedKeys,
  });

  return { loaded: true, source: "secretsmanager", keys: appliedKeys };
}

module.exports = {
  ALLOWED_SECRET_KEYS,
  loadSecretsIntoEnv,
};
