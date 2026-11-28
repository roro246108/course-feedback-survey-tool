// Unit tests for backend/shared/observability (no AWS, no database).
const test = require('node:test');
const assert = require('node:assert/strict');

const { createLogger, redact, serializeError } = require('../shared/observability/logger');
const { instrumentPg, statementVerb } = require('../shared/observability/dbInstrumentation');
const { withObservability } = require('../shared/observability/withObservability');
const { findAuditEntry, normalizeRoute } = require('../shared/observability/auditCatalog');

const captureLogger = (service = 'TestLambda') => {
    const lines = [];
    const logger = createLogger({ service, sink: (line) => lines.push(JSON.parse(line)) });
    return { logger, lines, find: (event) => lines.filter((l) => l.event === event) };
};

const httpEvent = ({ method = 'GET', path = '/api/surveys', headers = {}, body } = {}) => ({
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    headers,
    body,
    requestContext: { requestId: 'api-req-1', stage: '$default', http: { method, path, sourceIp: '203.0.113.9' } }
});

const context = { awsRequestId: 'aws-req-1' };

test('redact removes secrets, tokens, bodies and feedback content at any depth', () => {
    const output = redact({
        password: 'p',
        nested: { accessToken: 't', DATABASE_URL: 'postgres://u:p@h/db', answers: [{ comment: 'x' }] },
        list: [{ studentId: 7, surveyId: 3 }],
        note: 'url postgres://user:pw@host/db and Bearer abc.def.ghi'
    });
    assert.equal(output.password, '[REDACTED]');
    assert.equal(output.nested.accessToken, '[REDACTED]');
    assert.equal(output.nested.DATABASE_URL, '[REDACTED]');
    assert.equal(output.nested.answers, '[REDACTED]');
    assert.equal(output.list[0].studentId, '[REDACTED]');
    assert.equal(output.list[0].surveyId, 3);
    assert.ok(!output.note.includes('pw@host'));
    assert.ok(!output.note.includes('abc.def.ghi'));
});

test('serializeError never includes PostgreSQL messages', () => {
    const pgError = Object.assign(new Error('duplicate key value (email)=(a@b.c)'), {
        severity: 'ERROR', code: '23505', constraint: 'users_email_key', table: 'users'
    });
    const fields = serializeError(pgError);
    assert.equal(fields.code, '23505');
    assert.equal(fields.source, 'postgresql');
    assert.equal(fields.message, undefined);
    assert.ok(!JSON.stringify(fields).includes('a@b.c'));
});

test('route normalisation and audit catalog', () => {
    assert.equal(normalizeRoute('/api/surveys/12/questions/4'), '/api/surveys/{id}/questions/{id}');
    assert.equal(findAuditEntry('POST', '/api/surveys').action, 'survey.create');
    assert.equal(findAuditEntry('PATCH', '/api/surveys/9/status').targetId, '9');
    assert.equal(findAuditEntry('POST', '/api/feedback/submit').anonymous, true);
    assert.equal(findAuditEntry('GET', '/api/surveys'), null);
});

test('successful HTTP invocation: one invocation line, response passed through unchanged', async () => {
    const { logger, find } = captureLogger();
    const response = { statusCode: 200, body: '{"success":true}' };
    const handler = withObservability({
        functionName: 'SurveyManagementLambda', logger, instrumentDatabase: false,
        loadHandler: () => async () => response
    });
    const event = httpEvent();
    const result = await handler(event, context);
    assert.equal(result, response);
    const [line] = find('lambda.invocation');
    assert.equal(line.outcome, 'success');
    assert.equal(line.statusCode, 200);
    assert.equal(line.coldStart, true);
    assert.equal(line.route, '/api/surveys');
    assert.equal(find('audit').length, 0);
    await handler(event, context);
    assert.equal(find('lambda.invocation')[1].coldStart, false);
});

test('401 on an admin operation: security event + denied audit, no actor, no token', async () => {
    const { logger, lines, find } = captureLogger();
    const handler = withObservability({
        functionName: 'SurveyManagementLambda', logger, instrumentDatabase: false,
        resolveActor: () => assert.fail('actor must not be resolved for 401'),
        loadHandler: () => async () => ({ statusCode: 401, body: '{}' })
    });
    await handler(httpEvent({ method: 'POST', path: '/api/surveys', headers: { authorization: 'Bearer secret.jwt.value' }, body: '{"title":"T"}' }), context);
    const [security] = find('security.auth_failure');
    assert.equal(security.reason, 'invalid_or_expired_credentials');
    assert.equal(security.sourceIp, '203.0.113.9');
    const [audit] = find('audit');
    assert.equal(audit.action, 'survey.create');
    assert.equal(audit.result, 'denied');
    assert.equal(audit.actor, undefined);
    const raw = JSON.stringify(lines);
    assert.ok(!raw.includes('secret.jwt.value'));
    assert.ok(!raw.includes('"title"'));
});

test('survey.create success records the verified actor and the new survey ID', async () => {
    const { logger, find } = captureLogger();
    const handler = withObservability({
        functionName: 'SurveyManagementLambda', logger, instrumentDatabase: false,
        resolveActor: (token) => (token === 'good' ? { userId: '5', role: 'Admin' } : undefined),
        loadHandler: () => async () => ({ statusCode: 201, body: JSON.stringify({ success: true, data: { survey_id: 77, status: 'Draft' } }) })
    });
    await handler(httpEvent({ method: 'POST', path: '/api/surveys', headers: { Authorization: 'Bearer good' } }), context);
    const [audit] = find('audit');
    assert.deepEqual(audit.actor, { userId: '5', role: 'Admin' });
    assert.equal(audit.targetId, '77');
    assert.equal(audit.result, 'success');
});

test('feedback submission is audited anonymously (no actor, no IP)', async () => {
    const { logger, find } = captureLogger();
    const handler = withObservability({
        functionName: 'AnonymousFeedbackLambda', logger, instrumentDatabase: false,
        resolveActor: () => assert.fail('feedback must never resolve the student'),
        loadHandler: () => async () => ({ statusCode: 403, body: '{}' })
    });
    await handler(httpEvent({ method: 'POST', path: '/api/feedback/submit', headers: { authorization: 'Bearer x' } }), context);
    const [audit] = find('audit');
    assert.deepEqual(audit.actor, { type: 'anonymous' });
    assert.equal(find('security.auth_failure')[0].sourceIp, undefined);
});

test('exceptions are logged and rethrown unchanged', async () => {
    const { logger, find } = captureLogger();
    const boom = new Error('boom');
    const handler = withObservability({
        functionName: 'SurveyManagementLambda', logger, instrumentDatabase: false,
        loadHandler: () => async () => { throw boom; }
    });
    await assert.rejects(handler(httpEvent({ method: 'DELETE', path: '/api/surveys/3' }), context), (e) => e === boom);
    assert.equal(find('lambda.invocation')[0].outcome, 'exception');
    assert.equal(find('lambda.error')[0].error.message, 'boom');
    assert.equal(find('audit')[0].result, 'failed');
});

test('direct invoke and scheduled reminder runs are classified', async () => {
    const { logger, find } = captureLogger();
    const eligibility = withObservability({
        functionName: 'SurveyManagementLambda', logger, instrumentDatabase: false,
        loadHandler: () => async () => ({ ok: false, error: { code: 'ELIGIBILITY_CHECK_UNAVAILABLE' } })
    });
    await eligibility({ action: 'checkStudentEligibility', surveyId: 1, studentId: 2 }, context);
    const [invocation] = find('lambda.invocation');
    assert.equal(invocation.trigger, 'direct');
    assert.equal(invocation.outcome, 'server_error');
    assert.ok(!JSON.stringify(invocation).includes('studentId'));

    const reminder = withObservability({
        functionName: 'SurveyReminderLambda', defaultTrigger: 'schedule', logger, instrumentDatabase: false,
        loadHandler: () => async () => ({ remindersSent: 0, dryRun: true, dedupeMode: 'none' })
    });
    await reminder({}, context);
    const audit = find('audit').at(-1);
    assert.equal(audit.action, 'reminder.run');
    assert.deepEqual(audit.summary, { remindersSent: 0, dryRun: true });
});

test('pg instrumentation logs failures without SQL text or values', async () => {
    const { logger, lines, find } = captureLogger();
    class FakeClient {
        connect(cb) {
            const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
            if (cb) return cb(error);
            return Promise.reject(error);
        }
        query(config, values, cb) {
            const error = Object.assign(new Error('invalid input "secret-value"'), { severity: 'ERROR', code: '42P01' });
            if (typeof values === 'function') return values(error);
            if (typeof cb === 'function') return cb(error);
            return Promise.reject(error);
        }
    }
    assert.equal(instrumentPg({ pg: { Client: FakeClient }, logger }), true);
    assert.equal(instrumentPg({ pg: { Client: FakeClient }, logger }), false); // patched once

    const client = new FakeClient();
    await assert.rejects(client.query('SELECT * FROM users WHERE email = $1', ['a@b.c']));
    await new Promise((resolve) => client.query('UPDATE surveys SET x = 1', [], () => resolve()));
    await new Promise((resolve) => client.connect(() => resolve()));

    const failures = find('db.query_failed');
    assert.equal(failures.length, 2);
    assert.equal(failures[0].statement, 'SELECT');
    assert.equal(failures[1].statement, 'UPDATE');
    assert.equal(failures[0].error.code, '42P01');
    assert.equal(find('db.connection_failed')[0].error.code, 'ECONNREFUSED');
    const raw = JSON.stringify(lines);
    assert.ok(!raw.includes('a@b.c'));
    assert.ok(!raw.includes('secret-value'));
    assert.ok(!raw.includes('FROM users'));
    assert.equal(statementVerb({ text: '  insert into t values (1)' }), 'INSERT');
});
