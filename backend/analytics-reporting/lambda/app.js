// Analytics & Reporting Lambda - Express app (no app.listen).
//
// Lab 6 approach: the SAME Express routes and controllers run on Lambda.
// This file only assembles an app that contains the Analytics routes.
// It reuses the existing routes/controllers/services/models unchanged and
// does not duplicate any business logic.
//
//   local:  lambda/local-run.js  -> app.listen(...)
//   Lambda: lambda/handler.js    -> API Gateway v2 event adapter

const path = require('path');
const dotenv = require('dotenv');
const { randomUUID } = require('crypto');

// 1. Load settings BEFORE requiring the routes.
//    authentication/services/tokenService.js checks ACCESS_TOKEN_SECRET at
//    require time, so the environment must be ready first (server.js does
//    the same). On Lambda there is no .env file in the package: dotenv finds
//    nothing and the values come from the function's environment variables.
//    dotenv never overrides variables that are already set.
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
    throw new Error('Analytics Lambda requires DATABASE_URL.');
}

let databaseUsername;
try {
    databaseUsername = decodeURIComponent(new URL(databaseUrl).username);
} catch {
    throw new Error('Analytics Lambda DATABASE_URL is invalid.');
}

if (databaseUsername !== 'analytics_readonly') {
    throw new Error(
        'Analytics Lambda DATABASE_URL must use analytics_readonly; refusing to start.'
    );
}

process.env.ANALYTICS_DATABASE_URL = databaseUrl;

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

// 2. The existing Analytics routes (unchanged files).
const analyticsRoutes = require('../routes/analyticsRoutes');
const semesterComparisonRoutes = require('../routes/semesterComparisonRoutes');

const SERVICE_NAME = 'analytics-reporting';

const app = express();

// 3. Same request middleware as backend/server.js, limited to what the
//    Analytics routes need (they use a Bearer token, not cookies or CSRF).
//    PENDING (Fatma): if API Gateway handles CORS, this block can be removed.
app.use(helmet());
app.use((req, res, next) => {
    const requestId =
        typeof req.apiGatewayRequestId === 'string' && req.apiGatewayRequestId
            ? req.apiGatewayRequestId
            : randomUUID();
    const startedAt = process.hrtime.bigint();
    const requestPath =
        req.apiGatewayRequestPath || req.originalUrl || req.path || '/';
    let logged = false;

    req.analyticsRequestId = requestId;
    res.setHeader('x-request-id', requestId);

    const logRequest = () => {
        if (logged) return;
        logged = true;

        console.info(JSON.stringify({
            event: 'analytics_http_request',
            requestId,
            method: req.method,
            path: requestPath.split('?', 1)[0],
            statusCode: res.statusCode,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        }));
    };

    res.once('finish', logRequest);
    res.once('close', logRequest);
    next();
});
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true
}));
app.use(express.json({ limit: '10kb' }));

// 4. Health check (Lab 5 pattern): answers without touching the database,
//    so a failing data request can be told apart from a failed deployment.
app.get('/api/health/analytics', (req, res) => {
    res.status(200).json({ success: true, service: SERVICE_NAME, status: 'ok' });
});

// 5. The same mount paths as backend/server.js, so the frontend URLs do not change.
app.use('/api/analytics', analyticsRoutes);
app.use('/api/semester-comparison', semesterComparisonRoutes);

// 6. Route not found (Lab 4 Step 6), in the project's { success, message } shape.
app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Route not found.' });
});

// 7. Central error handler (Lab 4 Step 7). Never returns error details and never
//    logs the request body. Project-wide logging is a separate, later task.
// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
    if (error && error.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, message: 'Request body is not valid JSON.' });
    }
    console.error(JSON.stringify({
        event: 'analytics_http_error',
        requestId: req.analyticsRequestId,
        errorType: error && error.name ? error.name : 'Error',
        errorCode: error && typeof error.code === 'string' ? error.code : undefined,
    }));
    return res.status(500).json({ success: false, message: 'An unexpected server error occurred.' });
});

module.exports = app;
