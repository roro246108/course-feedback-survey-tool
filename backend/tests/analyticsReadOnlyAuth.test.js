const assert = require('node:assert/strict');
const { test } = require('node:test');

const TEST_SECRET = 'analytics-auth-test-secret-32-bytes-minimum';
process.env.ACCESS_TOKEN_SECRET = TEST_SECRET;

const jwt = require('jsonwebtoken');
const authenticateToken = require('../shared/middleware/authenticateToken');
const analyticsAuthModel = require('../analytics-reporting/models/analyticsAuthModel');

function createResponse() {
    return {
        statusCode: null,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
    };
}

test('Analytics authentication uses the supplied database for session and user lookups', async () => {
    const readOnlyDb = { name: 'analytics-readonly' };
    const calls = [];
    const middleware = authenticateToken.createAuthenticateToken({
        db: readOnlyDb,
        sessionStore: {
            async findActiveSession(sessionId, userId, db) {
                calls.push({ kind: 'session', sessionId, userId, db });
                return { session_id: sessionId };
            },
        },
        userStore: {
            async findUserById(userId, db) {
                calls.push({ kind: 'user', userId, db });
                return {
                    user_id: userId,
                    role: 'Instructor',
                    account_status: 'Active',
                    email_verified: true,
                };
            },
        },
    });
    const token = jwt.sign(
        { sid: 'analytics-session' },
        TEST_SECRET,
        {
            algorithm: 'HS256',
            subject: '42',
            issuer: 'course-feedback-api',
            audience: 'course-feedback-client',
            expiresIn: '1m',
        }
    );
    const req = {
        headers: {
            authorization: `Bearer ${token}`,
        },
    };
    const res = createResponse();
    let nextCalled = false;

    await middleware(req, res, error => {
        if (error) throw error;
        nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.deepEqual(calls.map(call => call.kind), ['session', 'user']);
    assert.ok(calls.every(call => call.db === readOnlyDb));
    assert.deepEqual(req.user, {
        userId: 42,
        role: 'Instructor',
        sessionId: 'analytics-session',
    });
});

test('Analytics user lookup selects only authorization columns', async () => {
    let queryText;
    const user = {
        user_id: 42,
        role: 'Instructor',
        account_status: 'Active',
        email_verified: true,
    };

    const result = await analyticsAuthModel.findUserById(42, {
        async query(sql) {
            queryText = sql;
            return { rows: [user] };
        },
    });

    assert.deepEqual(result, user);
    assert.match(queryText, /user_id,\s*role,\s*account_status,\s*email_verified/i);
    assert.doesNotMatch(queryText, /password_hash|personal_email|\bemail\b/i);
});

test('Analytics session lookup selects no refresh-token or session metadata', async () => {
    let queryText;
    const session = {
        session_id: 'analytics-session',
        user_id: 42,
        expires_at: new Date(),
    };

    const result = await analyticsAuthModel.findActiveSession(
        'analytics-session',
        42,
        {
            async query(sql) {
                queryText = sql;
                return { rows: [session] };
            },
        }
    );

    assert.deepEqual(result, session);
    assert.match(queryText, /session_id,\s*user_id,\s*expires_at/i);
    assert.match(queryText, /revoked_at\s+IS\s+NULL/i);
    assert.doesNotMatch(queryText, /refresh_token_hash|family_id|user_agent/i);
});
