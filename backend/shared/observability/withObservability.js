// Observability wrapper for every Lambda handler.
//
// handler = withObservability({ functionName, loadHandler })
//
// For every invocation it writes ONE "lambda.invocation" line (trigger,
// route, status, outcome, duration, cold start) and, when relevant:
//   audit                  - important operations (catalog in auditCatalog.js)
//   security.auth_failure  - 401/403 answers
//   security.rate_limited  - 429 answers
//   lambda.error           - exceptions thrown by the handler (rethrown)
//   lambda.timeout_warning - the invocation is about to hit its timeout
//   db.*                   - PostgreSQL failures (dbInstrumentation.js)
//
// The wrapped handler's input and output are passed through unchanged.
// Request/response bodies, headers, cookies and tokens are never logged.

const { createLogger, serializeError } = require('./logger');
const { instrumentPg } = require('./dbInstrumentation');
const { findAuditEntry, isAnonymousRoute, normalizeRoute } = require('./auditCatalog');

const TIMEOUT_WARNING_MARGIN_MS = 1000;

const detectTrigger = (event, defaultTrigger) => {
    if (event && event.version === '2.0' && event.requestContext && event.requestContext.http) return 'apigateway';
    if (event && typeof event.httpMethod === 'string' && event.requestContext) return 'apigateway-v1';
    if (event && Array.isArray(event.Records) && event.Records[0] && event.Records[0].eventSource === 'aws:sqs') return 'sqs';
    if (event && (event.source === 'aws.events' || event.source === 'aws.scheduler')) return 'schedule';
    if (event && typeof event.action === 'string') return 'direct';
    return defaultTrigger || 'direct';
};

const httpDetails = (event) => {
    if (event.version === '2.0') {
        let path = event.rawPath || '/';
        const stage = event.requestContext.stage;
        if (stage && stage !== '$default' && path.startsWith(`/${stage}/`)) path = path.slice(stage.length + 1);
        if (path.length > 1) path = path.replace(/\/+$/, '');
        return {
            method: String(event.requestContext.http.method || '').toUpperCase(),
            path,
            routeKey: event.routeKey,
            apiRequestId: event.requestContext.requestId,
            sourceIp: event.requestContext.http.sourceIp,
            headers: event.headers || {}
        };
    }
    return {
        method: String(event.httpMethod).toUpperCase(),
        path: event.path || '/',
        routeKey: event.resource,
        apiRequestId: event.requestContext.requestId,
        sourceIp: event.requestContext.identity && event.requestContext.identity.sourceIp,
        headers: event.headers || {}
    };
};

const bearerToken = (headers) => {
    const value = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization');
    const header = value && typeof value[1] === 'string' ? value[1] : '';
    return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
};

// Verified (never just decoded) caller identity for audit records. The
// access-token secret is in process.env once the inner handler has loaded
// its configuration, so this runs after the handler.
const defaultResolveActor = (token) => {
    if (!token || !process.env.ACCESS_TOKEN_SECRET) return undefined;
    try {
        const { verifyAccessToken } = require('../../authentication/services/tokenService');
        const payload = verifyAccessToken(token);
        if (payload && typeof payload.sub === 'string') {
            return { userId: payload.sub, role: typeof payload.role === 'string' ? payload.role : undefined };
        }
    } catch {
        // Invalid/expired token: the request was rejected; no actor.
    }
    return undefined;
};

const parseJsonBody = (response) => {
    if (!response || typeof response.body !== 'string' || response.isBase64Encoded) return undefined;
    try {
        return JSON.parse(response.body);
    } catch {
        return undefined;
    }
};

const resultFor = (statusCode) => {
    if (statusCode >= 200 && statusCode < 400) return 'success';
    if (statusCode === 401 || statusCode === 403) return 'denied';
    if (statusCode === 429) return 'throttled';
    if (statusCode >= 400 && statusCode < 500) return 'rejected';
    return 'failed';
};

const outcomeFor = (statusCode) => {
    if (statusCode >= 500) return 'server_error';
    if (statusCode >= 400) return 'client_error';
    return 'success';
};

// Only flat numeric/boolean fields of a non-HTTP result are logged
// (e.g. reminder run counters), never nested data.
const summarizeResult = (result) => {
    if (!result || typeof result !== 'object') return undefined;
    const summary = {};
    for (const [key, value] of Object.entries(result)) {
        if (typeof value === 'number' || typeof value === 'boolean') summary[key] = value;
    }
    return Object.keys(summary).length ? summary : undefined;
};

const withObservability = ({
    functionName,
    loadHandler,
    defaultTrigger,
    logger = createLogger({ service: functionName }),
    resolveActor = defaultResolveActor,
    instrumentDatabase = true
}) => {
    if (instrumentDatabase) instrumentPg({ logger });

    let innerHandler = null;
    let coldStart = true;

    return async function observedHandler(event, context = {}) {
        const startedAt = Date.now();
        const isColdStart = coldStart;
        coldStart = false;

        const trigger = detectTrigger(event, defaultTrigger);
        const base = {
            function: functionName,
            requestId: context.awsRequestId,
            trigger,
            coldStart: isColdStart
        };

        let http;
        if (trigger === 'apigateway' || trigger === 'apigateway-v1') {
            http = httpDetails(event);
            base.method = http.method;
            base.route = normalizeRoute(http.path);
            base.routeKey = http.routeKey;
            base.apiRequestId = http.apiRequestId;
        } else if (trigger === 'direct' && event && typeof event.action === 'string') {
            base.action = event.action.slice(0, 64);
        } else if (trigger === 'sqs') {
            base.records = event.Records.length;
        }

        let timeoutTimer = null;
        if (typeof context.getRemainingTimeInMillis === 'function') {
            const remaining = context.getRemainingTimeInMillis();
            if (remaining > TIMEOUT_WARNING_MARGIN_MS) {
                timeoutTimer = setTimeout(() => {
                    logger.error('lambda.timeout_warning', { ...base, elapsedMs: Date.now() - startedAt });
                }, remaining - TIMEOUT_WARNING_MARGIN_MS);
                if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
            }
        }

        try {
            if (!innerHandler) innerHandler = loadHandler();
            const response = await innerHandler(event, context);
            const durationMs = Date.now() - startedAt;

            if (http) {
                const statusCode = Number(response && response.statusCode) || 200;
                logger[statusCode >= 500 ? 'error' : 'info']('lambda.invocation', {
                    ...base,
                    statusCode,
                    outcome: outcomeFor(statusCode),
                    durationMs
                });
                recordHttpSideEvents({ logger, resolveActor, base, http, statusCode, response, durationMs });
            } else {
                const failed = response && (response.ok === false || response.success === false);
                const failureCode = failed && response.error && typeof response.error.code === 'string'
                    ? response.error.code
                    : undefined;
                const batchFailures = response && Array.isArray(response.batchItemFailures)
                    ? response.batchItemFailures.length
                    : undefined;
                const serverSideFailure = failureCode && /UNAVAILABLE|FAILED/.test(failureCode);

                logger[serverSideFailure || batchFailures ? 'error' : 'info']('lambda.invocation', {
                    ...base,
                    outcome: serverSideFailure || batchFailures ? 'server_error' : failed ? 'client_error' : 'success',
                    errorCode: failureCode,
                    batchItemFailures: batchFailures,
                    result: trigger === 'schedule' || trigger === 'direct' ? summarizeResult(response) : undefined,
                    durationMs
                });

                if (functionName === 'SurveyReminderLambda') {
                    logger.audit('reminder.run', {
                        function: functionName,
                        requestId: context.awsRequestId,
                        actor: { type: 'system', trigger },
                        result: failed ? 'failed' : 'success',
                        summary: summarizeResult(response)
                    });
                }
            }

            return response;
        } catch (error) {
            const durationMs = Date.now() - startedAt;
            logger.error('lambda.invocation', { ...base, outcome: 'exception', durationMs });
            logger.error('lambda.error', { ...base, durationMs, error: serializeError(error) });

            if (http) {
                const entry = findAuditEntry(http.method, http.path);
                if (entry) {
                    logger.audit(entry.action, {
                        function: functionName,
                        requestId: context.awsRequestId,
                        resource: entry.resource,
                        targetId: entry.targetId,
                        result: 'failed',
                        statusCode: 500
                    });
                }
            } else if (functionName === 'SurveyReminderLambda') {
                logger.audit('reminder.run', {
                    function: functionName,
                    requestId: context.awsRequestId,
                    actor: { type: 'system', trigger },
                    result: 'failed'
                });
            }
            throw error;
        } finally {
            if (timeoutTimer) clearTimeout(timeoutTimer);
        }
    };
};

function recordHttpSideEvents({ logger, resolveActor, base, http, statusCode, response, durationMs }) {
    try {
        const anonymous = isAnonymousRoute(http.path);
        const token = bearerToken(http.headers);

        if (statusCode === 401 || statusCode === 403) {
            logger.security('security.auth_failure', {
                function: base.function,
                requestId: base.requestId,
                method: http.method,
                route: base.route,
                statusCode,
                reason: statusCode === 401
                    ? token ? 'invalid_or_expired_credentials' : 'missing_credentials'
                    : 'forbidden',
                // Client address only where it cannot de-anonymise feedback.
                sourceIp: anonymous ? undefined : http.sourceIp
            });
        } else if (statusCode === 429) {
            logger.security('security.rate_limited', {
                function: base.function,
                requestId: base.requestId,
                method: http.method,
                route: base.route,
                sourceIp: anonymous ? undefined : http.sourceIp
            });
        }

        const entry = findAuditEntry(http.method, http.path);
        if (!entry) return;

        let targetId = entry.targetId;
        if (!targetId && entry.action === 'survey.create' && statusCode < 300) {
            const body = parseJsonBody(response);
            const id = body && body.data && body.data.survey_id;
            if (id !== undefined) targetId = String(id);
        }

        const actor = entry.anonymous || statusCode === 401
            ? (entry.anonymous ? { type: 'anonymous' } : undefined)
            : resolveActor(token);

        logger.audit(entry.action, {
            function: base.function,
            requestId: base.requestId,
            apiRequestId: base.apiRequestId,
            actor,
            resource: entry.resource,
            targetId,
            result: resultFor(statusCode),
            statusCode,
            durationMs
        });
    } catch (error) {
        logger.warn('observability.audit_failed', { error: serializeError(error) });
    }
}

module.exports = { withObservability, detectTrigger, resultFor };
