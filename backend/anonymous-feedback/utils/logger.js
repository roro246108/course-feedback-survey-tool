
// ======================================
// Structured logging, audit logging and CloudWatch metrics for
// AnonymousFeedbackLambda.
//
// - Every log line is one JSON object (CloudWatch Logs Insights can query
//   fields directly).
// - Sensitive keys (student identity, answers, tokens, credentials) are
//   replaced with "[REDACTED]" before anything is written, at any depth.
// - Metrics use the CloudWatch Embedded Metric Format (EMF). In Lambda,
//   CloudWatch extracts metrics from these log lines automatically, so no
//   cloudwatch:PutMetricData permission is needed.
// ======================================

const { AsyncLocalStorage } = require("async_hooks");

const SERVICE_NAME = "AnonymousFeedbackLambda";

// Per-invocation context (the Lambda request ID), set by lambda.js, so every
// log line can be correlated with its invocation without passing it around.
const requestContext = new AsyncLocalStorage();

function runWithRequestContext(context, fn) {
  return requestContext.run(context, fn);
}

function insideLambda() {
  return Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

// Inside Lambda, lines are written to stdout directly so each CloudWatch
// log event is a bare JSON object. Lambda's console wrapper would otherwise
// prefix it with "<timestamp>\t<requestId>\tINFO\t", which stops JSON
// metric filters ({ $.level = "error" }) and EMF extraction from working.
function emit(line, level) {
  if (insideLambda()) {
    process.stdout.write(`${line}\n`);
  } else if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
const METRIC_NAMESPACE = "CourseFeedback/AnonymousFeedback";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

// Keys whose values must never reach logs. Matching ignores case and
// separators, so studentId, student_id and STUDENT-ID are all covered.
const SENSITIVE_KEYS = new Set([
  "studentid",
  "userid",
  "user",
  "email",
  "fullname",
  "answers",
  "answer",
  "textanswer",
  "comment",
  "comments",
  "body",
  "authorization",
  "cookie",
  "cookies",
  "idempotencykey",
  "receiptid",
  "password",
  "token",
  "accesstoken",
  "refreshtoken",
  "databaseurl",
  "connectionstring",
  "secret",
  "secretstring",
]);

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function currentLevel() {
  const configured = String(process.env.LOG_LEVEL || "info").toLowerCase();
  return LEVELS[configured] ?? LEVELS.info;
}

function redact(value, depth = 0) {
  if (depth > 6) {
    return "[TRUNCATED]";
  }

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }

  if (value && typeof value === "object" && !(value instanceof Date)) {
    const output = {};

    for (const [key, nested] of Object.entries(value)) {
      output[key] = SENSITIVE_KEYS.has(normalizeKey(key))
        ? "[REDACTED]"
        : redact(nested, depth + 1);
    }

    return output;
  }

  return value;
}

// Convert an error into loggable fields without leaking data.
// PostgreSQL errors (they carry `severity`) can embed submitted values in
// `message`/`detail`, so only their code and constraint name are logged.
function serializeError(error) {
  if (!error || typeof error !== "object") {
    return { name: "UnknownError" };
  }

  const isPostgresError = typeof error.severity === "string";

  const fields = {
    name: error.name || "Error",
    code: error.code,
    statusCode: error.statusCode,
  };

  if (isPostgresError) {
    fields.constraint = error.constraint;
    fields.source = "postgresql";
  } else {
    fields.message = error.message;
  }

  if (!isPostgresError && currentLevel() <= LEVELS.debug) {
    fields.stack = error.stack;
  }

  return fields;
}

function write(level, message, fields = {}) {
  if (LEVELS[level] < currentLevel()) {
    return;
  }

  const contextRequestId = requestContext.getStore()?.requestId;

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    message,
    ...(contextRequestId ? { requestId: contextRequestId } : {}),
    ...redact(fields),
  };

  // An explicit requestId: undefined must not erase the context value.
  if (entry.requestId === undefined && contextRequestId) {
    entry.requestId = contextRequestId;
  }

  emit(JSON.stringify(entry), level);
}

// Audit records describe what happened to which survey, never who did it.
// Student-level participation is already recorded in the participation table.
function audit(action, fields = {}) {
  write("info", action, { logType: "audit", action, ...fields });
}

function metricsEnabled() {
  const configured = process.env.METRICS_ENABLED;

  if (configured !== undefined) {
    return configured === "true";
  }

  // Default: emit only inside Lambda, where CloudWatch consumes EMF.
  return Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

// Emit one CloudWatch metric in Embedded Metric Format.
// Dimensions must be low-cardinality (e.g. an error code), never an ID.
//
// Every metric is published under the [Service] dimension set, so alarms
// and dashboards can use the total. A metric with extra dimensions is
// additionally published under [Service, ...extra] for the breakdown.
function metric(name, value = 1, dimensions = {}, unit = "Count") {
  if (!metricsEnabled()) {
    return;
  }

  const dimensionKeys = Object.keys(dimensions);
  const dimensionSets = [["Service"]];

  if (dimensionKeys.length > 0) {
    dimensionSets.push(["Service", ...dimensionKeys]);
  }

  const entry = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: dimensionSets,
          Metrics: [{ Name: name, Unit: unit }],
        },
      ],
    },
    Service: SERVICE_NAME,
    ...dimensions,
    [name]: value,
  };

  // Bare JSON line on stdout inside Lambda (see emit()).
  emit(JSON.stringify(entry), "info");
}

module.exports = {
  SERVICE_NAME,
  METRIC_NAMESPACE,
  debug: (message, fields) => write("debug", message, fields),
  info: (message, fields) => write("info", message, fields),
  warn: (message, fields) => write("warn", message, fields),
  error: (message, fields) => write("error", message, fields),
  audit,
  metric,
  runWithRequestContext,
  redact,
  serializeError,
};
