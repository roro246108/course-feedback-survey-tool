// Centralised structured logger for every Lambda (Logging & Monitoring).
//
// - One JSON object per line, so CloudWatch Logs metric filters
//   ({ $.event = "..." }) and Logs Insights can use the fields directly.
// - Inside Lambda the line is written to stdout as-is. console.* would add a
//   "<time>\t<requestId>\tINFO\t" prefix, which breaks JSON metric filters.
// - Sensitive keys are replaced by "[REDACTED]" at any depth BEFORE writing:
//   passwords, tokens, cookies, connection strings, secrets, request bodies,
//   feedback answers/comments and student identity.
// - Errors are reduced to name/code; PostgreSQL error messages are never
//   logged because they can contain submitted values.

const SERVICE_FALLBACK = 'course-feedback';

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });

// Compared after lower-casing and removing separators (student_id == studentId).
const SENSITIVE_KEYS = new Set([
    'password', 'newpassword', 'currentpassword', 'passwordhash',
    'token', 'accesstoken', 'refreshtoken', 'idtoken', 'csrftoken', 'xcsrftoken',
    'authorization', 'cookie', 'cookies', 'setcookie',
    'secret', 'secrets', 'secretstring', 'clientsecret', 'apikey',
    'databaseurl', 'analyticsdatabaseurl', 'connectionstring',
    'accesstokensecret', 'csrfsecret', 'resendapikey', 'brevoapikey', 'emailapppassword',
    'body', 'rawbody', 'answers', 'answer', 'textanswer', 'comment', 'comments',
    'studentid', 'email', 'fullname', 'receiptid', 'idempotencykey'
]);

const normalizeKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

const isSensitiveKey = (key) => SENSITIVE_KEYS.has(normalizeKey(key));

const currentLevel = (env = process.env) => {
    const configured = String(env.LOG_LEVEL || 'info').toLowerCase();
    return LEVELS[configured] ?? LEVELS.info;
};

const redact = (value, depth = 0) => {
    if (depth > 6) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

    if (value && typeof value === 'object' && !(value instanceof Date)) {
        const output = {};
        for (const [key, nested] of Object.entries(value)) {
            if (nested === undefined) continue;
            output[key] = isSensitiveKey(key) ? '[REDACTED]' : redact(nested, depth + 1);
        }
        return output;
    }

    // Defence in depth: a connection string or bearer token inside a string.
    if (typeof value === 'string') {
        return value
            .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, 'postgres://[REDACTED]')
            .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]');
    }

    return value;
};

// Loggable error fields only. PostgreSQL errors carry `severity`; their
// message/detail can echo submitted values, so only codes are kept.
const serializeError = (error) => {
    if (!error || typeof error !== 'object') {
        return { name: 'UnknownError' };
    }

    const isPostgresError = typeof error.severity === 'string';
    const fields = {
        name: error.name || 'Error',
        code: typeof error.code === 'string' || typeof error.code === 'number' ? error.code : undefined,
        statusCode: typeof error.statusCode === 'number' ? error.statusCode : undefined
    };

    if (isPostgresError) {
        fields.source = 'postgresql';
        fields.constraint = error.constraint;
        fields.table = error.table;
    } else if (typeof error.message === 'string') {
        fields.message = redact(error.message.slice(0, 300));
    }

    return fields;
};

const insideLambda = (env = process.env) => Boolean(env.AWS_LAMBDA_FUNCTION_NAME);

const createLogger = ({
    service = process.env.AWS_LAMBDA_FUNCTION_NAME || SERVICE_FALLBACK,
    env = process.env,
    sink
} = {}) => {
    const out = sink || ((line, level) => {
        if (insideLambda(env)) {
            process.stdout.write(`${line}\n`);
        } else if (level === 'error') {
            console.error(line);
        } else if (level === 'warn') {
            console.warn(line);
        } else {
            console.log(line);
        }
    });

    const write = (level, event, fields = {}) => {
        if (LEVELS[level] < currentLevel(env)) return;

        const entry = {
            timestamp: new Date().toISOString(),
            level,
            service,
            event,
            ...redact(fields)
        };

        try {
            out(JSON.stringify(entry), level);
        } catch {
            // Logging must never break a request.
        }
    };

    return {
        service,
        debug: (event, fields) => write('debug', event, fields),
        info: (event, fields) => write('info', event, fields),
        warn: (event, fields) => write('warn', event, fields),
        error: (event, fields) => write('error', event, fields),
        // Audit records: who (when allowed), did what, to which resource,
        // with which result. Never the content of the request.
        audit: (action, fields = {}) => {
            const level = fields.result === 'success' ? 'info' : 'warn';
            write(level, 'audit', { logType: 'audit', action, ...fields });
        },
        // Security-relevant rejections (401/403/429, invalid tokens).
        security: (event, fields = {}) => write('warn', event, { logType: 'security', ...fields })
    };
};

module.exports = {
    LEVELS,
    SENSITIVE_KEYS,
    createLogger,
    isSensitiveKey,
    redact,
    serializeError
};
