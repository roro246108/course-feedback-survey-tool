const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');

const TEST_SECRET = randomBytes(32).toString('hex');
process.env.ACCESS_TOKEN_SECRET = TEST_SECRET;
process.env.FRONTEND_URL = 'http://localhost:5173';
// Isolated from backend/.env: a non-routable analytics_readonly URL. Every
// test that reaches the database replaces the pool's query method first.
process.env.DATABASE_URL = 'postgresql://analytics_readonly:unused@127.0.0.1:9/analytics_test';
delete process.env.ANALYTICS_DATABASE_URL;

const jwt = require('jsonwebtoken');
const analyticsDb = require('../config/db');
const { handler, _test: adapter } = require('./handler');

const readEvent = name => JSON.parse(
    fs.readFileSync(path.join(__dirname, 'events', name), 'utf8')
);

const createToken = () => jwt.sign(
    { sid: 'lambda-test-session' },
    TEST_SECRET,
    {
        algorithm: 'HS256',
        subject: '42',
        issuer: 'course-feedback-api',
        audience: 'course-feedback-client',
        expiresIn: '1m',
    }
);

function mockReadOnlyAuth() {
    const originalQuery = analyticsDb.query;
    analyticsDb.query = async (sql, params) => {
        if (/FROM user_sessions/i.test(sql)) {
            return {
                rows: [{
                    session_id: params[0],
                    user_id: params[1],
                    expires_at: new Date(Date.now() + 60_000),
                }],
            };
        }
        if (/FROM users/i.test(sql)) {
            return {
                rows: [{
                    user_id: params[0],
                    role: 'Admin',
                    account_status: 'Active',
                    email_verified: true,
                }],
            };
        }
        throw new Error('Unexpected query in authentication-only test mock.');
    };
    return () => {
        analyticsDb.query = originalQuery;
    };
}

test('HTTP API v2 health fixture returns JSON and request ID', async () => {
    const event = readEvent('01-health.json');
    const response = await handler(event, { awsRequestId: 'health-test-id' });

    assert.equal(response.statusCode, 200);
    assert.equal(response.isBase64Encoded, false);
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(response.headers['x-request-id'], 'health-test-id');
    assert.deepEqual(JSON.parse(response.body), {
        success: true,
        service: 'analytics-reporting',
        status: 'ok',
    });
});

test('request logs omit query strings, headers, and body content', async () => {
    const marker = randomBytes(18).toString('hex');
    const event = readEvent('01-health.json');
    event.rawQueryString = `private=${marker}`;
    event.headers.authorization = `Bearer ${marker}`;
    event.body = marker;

    const logged = [];
    const originalInfo = console.info;
    console.info = value => logged.push(value);

    try {
        await handler(event, { awsRequestId: 'redaction-test-id' });
    } finally {
        console.info = originalInfo;
    }

    const record = JSON.parse(logged[0]);
    assert.equal(record.requestId, 'redaction-test-id');
    assert.equal(record.method, 'GET');
    assert.equal(record.path, '/api/health/analytics');
    assert.equal(typeof record.statusCode, 'number');
    assert.equal(typeof record.durationMs, 'number');
    assert.doesNotMatch(JSON.stringify(record), new RegExp(marker));
});

test('protected Analytics route rejects missing and invalid bearer tokens', async () => {
    const missing = await handler(readEvent('03-overview-no-token.json'));
    const invalid = readEvent('02-overview.json');
    invalid.headers.authorization = 'Bearer invalid-test-token';
    const invalidResponse = await handler(invalid);

    assert.equal(missing.statusCode, 401);
    assert.equal(invalidResponse.statusCode, 401);
});

test('authenticated invalid-filter fixture reaches the existing controller', async () => {
    const restoreQuery = mockReadOnlyAuth();
    const event = readEvent('04-course-performance-invalid-filter.json');
    event.headers.authorization = `Bearer ${createToken()}`;

    try {
        const response = await handler(event);
        assert.equal(response.statusCode, 400);
        assert.match(JSON.parse(response.body).message, /semesterId/);
    } finally {
        restoreQuery();
    }
});

test('authenticated unknown Analytics route returns the Express 404 response', async () => {
    const restoreQuery = mockReadOnlyAuth();
    const event = readEvent('07-unknown-route.json');
    event.headers.authorization = `Bearer ${createToken()}`;

    try {
        const response = await handler(event);
        assert.equal(response.statusCode, 404);
        assert.deepEqual(JSON.parse(response.body), {
            success: false,
            message: 'Route not found.',
        });
    } finally {
        restoreQuery();
    }
});

test('HTTP API v2 query, cookie, and base64 body values map to Express request fields', () => {
    const req = adapter.getRequest({
        version: '2.0',
        rawPath: '/api/analytics/course-performance',
        rawQueryString: 'courseId=8&courseId=9',
        headers: { origin: 'https://survey.example' },
        cookies: ['session=one', 'preference=two'],
        body: Buffer.from('{"ok":true}').toString('base64'),
        isBase64Encoded: true,
        requestContext: {
            http: {
                method: 'POST',
                path: '/api/analytics/course-performance',
                sourceIp: '127.0.0.1',
            },
        },
    }, 'adapter-test-id');

    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/analytics/course-performance?courseId=8&courseId=9');
    assert.equal(req.headers.cookie, 'session=one; preference=two');
    assert.equal(req.apiGatewayRequestId, 'adapter-test-id');
    assert.equal(req.apiGatewayRequestPath, '/api/analytics/course-performance');
    assert.equal(req.read().toString('utf8'), '{"ok":true}');
});

test('invalid API Gateway format and malformed JSON return 400', async () => {
    const invalidEvent = await handler({ version: '1.0' });
    const malformedJson = await handler({
        version: '2.0',
        rawPath: '/unknown',
        rawQueryString: '',
        headers: { 'content-type': 'application/json' },
        body: '{"broken":',
        isBase64Encoded: false,
        requestContext: {
            http: { method: 'POST', path: '/unknown', sourceIp: '127.0.0.1' },
        },
    });

    assert.equal(invalidEvent.statusCode, 400);
    assert.equal(malformedJson.statusCode, 400);
    assert.match(JSON.parse(malformedJson.body).message, /valid JSON/);
});

test('Lambda refuses to start with an owner-role DATABASE_URL without exposing it', () => {
    const result = spawnSync(process.execPath, [
        '-e',
        `try {
            require('./app');
            console.log('STARTED');
        } catch (error) {
            console.log(error.message.includes('analytics_readonly') ? 'OWNER_REJECTED' : 'OTHER_ERROR');
        }`,
    ], {
        cwd: __dirname,
        encoding: 'utf8',
        env: {
            ...process.env,
            DATABASE_URL: 'postgresql://neondb_owner@127.0.0.1/neondb',
        },
    });

    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), 'OWNER_REJECTED');
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /neondb_owner|postgresql:\/\//);
});

test('CORS preflight responds before authentication middleware', async () => {
    const response = await handler({
        version: '2.0',
        rawPath: '/api/analytics/overview',
        rawQueryString: '',
        headers: {
            origin: 'http://localhost:5173',
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization',
        },
        requestContext: {
            http: {
                method: 'OPTIONS',
                path: '/api/analytics/overview',
                sourceIp: '127.0.0.1',
            },
        },
    });

    assert.equal(response.statusCode, 204);
    assert.equal(response.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.match(response.headers['access-control-allow-headers'], /authorization/i);
});

test('API Gateway response serializes Set-Cookie as the v2 cookies field', () => {
    const req = adapter.getRequest({
        version: '2.0',
        rawPath: '/',
        headers: {},
        requestContext: { http: { method: 'GET', path: '/', sourceIp: '127.0.0.1' } },
    }, 'cookie-test-id');
    const res = adapter.createResponse(req);
    res.setHeader('Set-Cookie', ['session=one; Path=/', 'theme=dark; Path=/']);
    res.end('ok');
    const response = adapter.toLambdaResponse(res);

    assert.deepEqual(response.cookies, ['session=one; Path=/', 'theme=dark; Path=/']);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.body, 'ok');
});

test('binary response buffers are base64 encoded for API Gateway v2', () => {
    const res = adapter.createResponse({});
    const body = Buffer.from([0, 0xff, 0x7f]);
    res.setHeader('content-type', 'application/octet-stream');
    res.end(body);
    const response = adapter.toLambdaResponse(res);

    assert.equal(response.isBase64Encoded, true);
    assert.equal(Buffer.from(response.body, 'base64').toString('hex'), body.toString('hex'));
});
