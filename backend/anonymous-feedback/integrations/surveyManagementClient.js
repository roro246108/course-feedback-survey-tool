
const feedbackModel = require("../models/feedbackModel");
const logger = require("../utils/logger");

// ======================================
// Student eligibility verification
//
// Two providers, selected with ELIGIBILITY_PROVIDER:
//
//   "local-db" (default)
//     LOCAL DEVELOPMENT ADAPTER. Not the target integration. Reads
//     enrollment directly from the shared Neon database through the
//     submission transaction client. No cache: the result is read inside
//     the same transaction that writes participation.
//
//   "survey-management-lambda"
//     TARGET AWS INTEGRATION. Synchronously invokes SurveyManagementLambda
//     (InvocationType RequestResponse) with IAM credentials, caches
//     definitive answers for 60 s, retries failed calls up to 2 times and
//     fails closed (503 ELIGIBILITY_CHECK_UNAVAILABLE) when no definitive
//     answer is obtained.
//
//     The request/response contract is the one SurveyManagementLambda
//     implements (action "checkStudentEligibility"). All contract-specific
//     code is in buildEligibilityRequest() and parseEligibilityResponse(),
//     and tests/eligibilityContract.test.js runs both sides together.
// ======================================

const PROVIDERS = Object.freeze({
  LOCAL_DB: "local-db",
  SURVEY_MANAGEMENT_LAMBDA: "survey-management-lambda",
});

const DEFAULTS = Object.freeze({
  cacheTtlMs: 60_000,
  maxRetries: 2,
  timeoutMs: 2_000,
  retryDelayMs: 100,
  maxCacheEntries: 5_000,
});

function createError(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function unavailableError() {
  return createError(
    "Student eligibility could not be verified. Please try again.",
    503,
    "ELIGIBILITY_CHECK_UNAVAILABLE"
  );
}

// A failure inside one attempt. `retryable` decides whether another
// attempt is made; the caller always receives unavailableError().
class EligibilityAttemptError extends Error {
  constructor(reason, retryable) {
    super(reason);
    this.name = "EligibilityAttemptError";
    this.reason = reason;
    this.retryable = retryable;
  }
}

function getProvider() {
  return String(process.env.ELIGIBILITY_PROVIDER || PROVIDERS.LOCAL_DB)
    .trim()
    .toLowerCase();
}

// The remote provider must not be called while the submission transaction
// holds the survey row lock (network latency plus retries would serialize
// every submission for that survey). feedbackService therefore resolves
// remote eligibility before opening the transaction.
function requiresPreTransactionCheck() {
  return getProvider() === PROVIDERS.SURVEY_MANAGEMENT_LAMBDA;
}

// ======================================
// Contract (matches SurveyManagementLambda's direct-invoke handler in
// backend/survey-management/lambda/surveyManagementLambda.js)
//
//   Request:  { action: "checkStudentEligibility", surveyId, studentId }
//   Success:  { ok: true,  data: { surveyId, eligible, reason } }
//   Failure:  { ok: false, error: { code, message } }
//
// SurveyManagementLambda evaluates the whole survey lifecycle and returns
// the first failing reason. This service already checks openness and
// duplicate participation inside its own transaction (with accurate 403/409
// responses), so for submission purposes "eligible" means the student is an
// active student enrolled in the survey's course and semester - the same
// meaning as the local-db provider.
// ======================================

const DIRECT_ACTION = "checkStudentEligibility";

// Reasons that say nothing against enrollment; the submission transaction
// reports these cases itself (SURVEY_NOT_OPEN, ALREADY_SUBMITTED).
const ENROLLMENT_OK_REASONS = Object.freeze(
  new Set([
    "ELIGIBLE",
    "SURVEY_NOT_PUBLISHED",
    "SURVEY_NOT_OPEN",
    "ALREADY_PARTICIPATED",
  ])
);

function buildEligibilityRequest(surveyId, studentId) {
  return {
    action: DIRECT_ACTION,
    surveyId,
    studentId,
  };
}

function interpretEligibilityData(data) {
  if (!data || typeof data.eligible !== "boolean") {
    throw new EligibilityAttemptError("CONTRACT_VIOLATION", false);
  }

  const reason = typeof data.reason === "string" ? data.reason : undefined;
  const eligible = data.eligible || (reason !== undefined && ENROLLMENT_OK_REASONS.has(reason));

  return { eligible, reason };
}

// Accepts the SurveyManagementLambda envelope { ok, data | error }, a bare
// { eligible, reason } object, or an API Gateway proxy-shaped result
// { statusCode, body: "<json>" }.
function parseEligibilityResponse(rawPayload) {
  let payload;

  try {
    payload = JSON.parse(Buffer.from(rawPayload || []).toString("utf8"));
  } catch {
    throw new EligibilityAttemptError("MALFORMED_RESPONSE", false);
  }

  if (payload && typeof payload === "object" && typeof payload.ok === "boolean") {
    if (payload.ok) {
      return interpretEligibilityData(payload.data);
    }

    const code = payload.error?.code;
    // Transient on the callee side (database or secret unavailable): retry.
    if (code === "ELIGIBILITY_CHECK_UNAVAILABLE" || code === "SERVICE_UNAVAILABLE") {
      throw new EligibilityAttemptError(`UPSTREAM_${code}`, true);
    }

    throw new EligibilityAttemptError(`UPSTREAM_${code || "ERROR"}`, false);
  }

  if (payload && typeof payload === "object" && "statusCode" in payload) {
    const statusCode = Number(payload.statusCode);

    if (statusCode >= 500) {
      throw new EligibilityAttemptError("UPSTREAM_5XX", true);
    }

    if (statusCode < 200 || statusCode >= 300) {
      throw new EligibilityAttemptError("UPSTREAM_NON_2XX", false);
    }

    try {
      payload =
        typeof payload.body === "string"
          ? JSON.parse(payload.body)
          : payload.body;
    } catch {
      throw new EligibilityAttemptError("MALFORMED_RESPONSE", false);
    }

    // Unwrap this project's usual { success, data } envelope if present.
    if (payload && typeof payload === "object" && payload.data) {
      payload = payload.data;
    }
  }

  return interpretEligibilityData(payload);
}

// ======================================
// SurveyManagementLambda adapter
// ======================================

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, controller) {
  let timer;

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new EligibilityAttemptError("TIMEOUT", true));
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createLambdaEligibilityChecker({
  lambdaClient,
  functionName,
  cacheTtlMs = DEFAULTS.cacheTtlMs,
  maxRetries = DEFAULTS.maxRetries,
  timeoutMs = DEFAULTS.timeoutMs,
  retryDelayMs = DEFAULTS.retryDelayMs,
  maxCacheEntries = DEFAULTS.maxCacheEntries,
  now = Date.now,
  sleep = defaultSleep,
  createInvokeCommand,
} = {}) {
  // In-memory cache, per Lambda execution environment. Keys contain the
  // student ID; they live only in process memory and are never logged.
  const cache = new Map();

  function readCache(key) {
    const entry = cache.get(key);

    if (!entry) {
      return undefined;
    }

    if (now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }

    return entry.eligible;
  }

  function writeCache(key, eligible) {
    if (cache.size >= maxCacheEntries) {
      const currentTime = now();

      for (const [storedKey, entry] of cache) {
        if (currentTime >= entry.expiresAt) {
          cache.delete(storedKey);
        }
      }

      // Still full: evict the oldest insertion.
      if (cache.size >= maxCacheEntries) {
        cache.delete(cache.keys().next().value);
      }
    }

    cache.set(key, { eligible, expiresAt: now() + cacheTtlMs });
  }

  async function invokeOnce(surveyId, studentId) {
    const controller = new AbortController();
    const command = createInvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(
        JSON.stringify(buildEligibilityRequest(surveyId, studentId))
      ),
    });

    let response;

    try {
      response = await withTimeout(
        lambdaClient.send(command, { abortSignal: controller.signal }),
        timeoutMs,
        controller
      );
    } catch (error) {
      if (error instanceof EligibilityAttemptError) {
        throw error;
      }

      // SDK/transport failure (throttling, network, 5xx, permissions).
      const attemptError = new EligibilityAttemptError("INVOKE_FAILED", true);
      attemptError.sdkErrorName = error?.name;
      throw attemptError;
    }

    // The function ran but threw (unhandled error inside the callee).
    if (response?.FunctionError) {
      throw new EligibilityAttemptError("FUNCTION_ERROR", true);
    }

    return parseEligibilityResponse(response?.Payload);
  }

  async function check(surveyId, studentId) {
    if (!functionName) {
      logger.error("eligibility.misconfigured", {
        reason: "SURVEY_MANAGEMENT_LAMBDA_NAME is not set",
      });
      logger.metric("EligibilityCheckFailed", 1, { Reason: "MISCONFIGURED" });
      throw unavailableError();
    }

    const cacheKey = `${surveyId}:${studentId}`;
    const cached = readCache(cacheKey);

    if (cached !== undefined) {
      logger.metric("EligibilityCacheHit");
      return cached;
    }

    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const result = await invokeOnce(surveyId, studentId);
        writeCache(cacheKey, result.eligible);
        return result.eligible;
      } catch (error) {
        lastError = error;

        logger.warn("eligibility.attempt_failed", {
          attempt: attempt + 1,
          maxAttempts: maxRetries + 1,
          reason: error.reason || "UNKNOWN",
          sdkErrorName: error.sdkErrorName,
          surveyId,
        });

        if (!error.retryable || attempt === maxRetries) {
          break;
        }

        logger.metric("EligibilityRetry");
        await sleep(retryDelayMs * 2 ** attempt);
      }
    }

    // Fail closed: never accept a submission without a definitive answer.
    logger.error("eligibility.unavailable", {
      reason: lastError?.reason || "UNKNOWN",
      surveyId,
    });
    logger.metric("EligibilityCheckFailed", 1, {
      Reason: lastError?.reason || "UNKNOWN",
    });

    throw unavailableError();
  }

  return {
    check,
    clearCache: () => cache.clear(),
    cacheSize: () => cache.size,
  };
}

// ======================================
// Provider wiring
// ======================================

let lambdaChecker = null;

function getLambdaChecker() {
  if (!lambdaChecker) {
    // Loaded lazily so local development never needs AWS credentials.
    const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");

    lambdaChecker = createLambdaEligibilityChecker({
      // SDK-level retries are disabled; this adapter owns retry policy
      // (1 attempt + 2 retries) so the total attempt count is predictable.
      lambdaClient: new LambdaClient({ maxAttempts: 1 }),
      functionName: process.env.SURVEY_MANAGEMENT_LAMBDA_NAME,
      timeoutMs:
        Number(process.env.SURVEY_MANAGEMENT_TIMEOUT_MS) || DEFAULTS.timeoutMs,
      createInvokeCommand: (input) => new InvokeCommand(input),
    });
  }

  return lambdaChecker;
}

// Local development adapter: eligibility is read from the shared database.
// Passing the submission transaction client avoids a stale process-local cache.
async function checkLocalEligibility(surveyId, studentId, db) {
  try {
    return await feedbackModel.checkStudentEligibility(
      surveyId,
      studentId,
      db
    );
  } catch {
    throw unavailableError();
  }
}

async function checkStudentEligibility(surveyId, studentId, db) {
  const provider = getProvider();

  if (provider === PROVIDERS.LOCAL_DB) {
    return checkLocalEligibility(surveyId, studentId, db);
  }

  if (provider === PROVIDERS.SURVEY_MANAGEMENT_LAMBDA) {
    return getLambdaChecker().check(surveyId, studentId);
  }

  // Unknown configuration: fail closed rather than guessing.
  logger.error("eligibility.misconfigured", {
    reason: "Unknown ELIGIBILITY_PROVIDER",
  });
  throw unavailableError();
}

module.exports = {
  PROVIDERS,
  checkStudentEligibility,
  requiresPreTransactionCheck,
  createLambdaEligibilityChecker,
  buildEligibilityRequest,
  parseEligibilityResponse,
  __testing: {
    setLambdaChecker(checker) {
      lambdaChecker = checker;
    },
    reset() {
      lambdaChecker = null;
    },
  },
};
