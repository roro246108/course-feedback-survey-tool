const { randomUUID } = require('crypto');
const { Readable } = require('stream');
const { createRuntimeConfigLoader } = require('../../survey-management/lambda/runtimeConfig');

// In AWS, SECRETS_ARN names this Lambda's secret ({ DATABASE_URL,
// ACCESS_TOKEN_SECRET }). It is read once per cold start, BEFORE ./app is
// required, because app.js and tokenService.js read process.env at load.
// Without SECRETS_ARN (local runs, tests) values come from the environment.
const ALLOWED_SECRET_KEYS = Object.freeze(['DATABASE_URL', 'ACCESS_TOKEN_SECRET']);
const REQUIRED_KEYS = Object.freeze(['DATABASE_URL', 'ACCESS_TOKEN_SECRET']);
const configLoader = createRuntimeConfigLoader({ allowedKeys: ALLOWED_SECRET_KEYS });

let app = null;
const getApp = () => {
    if (!app) app = require('./app');
    return app;
};

function getRequest(event, requestId) {
    if (
        !event ||
        event.version !== '2.0' ||
        !event.requestContext ||
        !event.requestContext.http
    ) {
        throw new TypeError('Expected an API Gateway HTTP API payload format 2.0 event.');
    }

    const method = event.requestContext.http.method;
    const rawPath = event.rawPath || event.requestContext.http.path;
    if (typeof method !== 'string' || typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
        throw new TypeError('API Gateway event is missing its HTTP method or path.');
    }

    const queryString = typeof event.rawQueryString === 'string'
        ? event.rawQueryString
        : new URLSearchParams(event.queryStringParameters || {}).toString();
    const url = queryString ? `${rawPath}?${queryString}` : rawPath;
    const headers = {};

    for (const [name, value] of Object.entries(event.headers || {})) {
        if (typeof value === 'string') {
            headers[name.toLowerCase()] = value;
        } else if (Array.isArray(value)) {
            headers[name.toLowerCase()] = value.join(', ');
        }
    }

    if (Array.isArray(event.cookies) && event.cookies.length > 0) {
        const eventCookies = event.cookies.filter(value => typeof value === 'string');
        if (eventCookies.length > 0) {
            const existing = headers.cookie;
            headers.cookie = existing
                ? `${existing}; ${eventCookies.join('; ')}`
                : eventCookies.join('; ');
        }
    }

    if (!headers.host) headers.host = 'lambda.local';

    const body = event.body == null
        ? Buffer.alloc(0)
        : event.isBase64Encoded
            ? Buffer.from(event.body, 'base64')
            : Buffer.from(String(event.body), 'utf8');
    if (body.length > 0 && !headers['content-length'] && !headers['transfer-encoding']) {
        headers['content-length'] = String(body.length);
    }

    const req = new Readable({ read() {} });
    const app = getApp();
    Object.setPrototypeOf(req, app.request);
    Object.assign(req, {
        method: method.toUpperCase(),
        url,
        headers,
        rawHeaders: Object.entries(headers).flatMap(([name, value]) => [name, value]),
        httpVersion: '1.1',
        httpVersionMajor: 1,
        httpVersionMinor: 1,
        complete: true,
        aborted: false,
        trailers: {},
        rawTrailers: [],
        apiGatewayRequestId: requestId,
        apiGatewayRequestPath: rawPath,
        socket: {
            encrypted: true,
            remoteAddress: event.requestContext.http.sourceIp || '127.0.0.1',
            remotePort: 443,
            localAddress: '127.0.0.1',
            localPort: 0,
            readable: true,
            writable: true,
            destroyed: false,
            setTimeout() {},
            setNoDelay() {},
            setKeepAlive() {},
        },
    });

    req.push(body);
    req.push(null);
    return req;
}

function createResponse(req) {
    const app = getApp();
    const res = Object.create(app.response);
    Object.assign(res, {
        app,
        req,
        locals: {},
        statusCode: 200,
        statusMessage: '',
        _events: Object.create(null),
        _eventsCount: 0,
        // Not "_headers": on Node 22 that is a deprecated OutgoingMessage accessor
        // that calls getHeaders(), which would recurse forever.
        _adapterHeaders: new Map(),
        _chunks: [],
        _ended: false,
    });
    Object.defineProperties(res, {
        headersSent: { configurable: true, enumerable: true, writable: true, value: false },
        finished: { configurable: true, enumerable: true, writable: true, value: false },
        writableEnded: { configurable: true, enumerable: true, writable: true, value: false },
    });

    res.setHeader = function setHeader(name, value) {
        if (this.headersSent) {
            throw new Error('Cannot set headers after the response has started.');
        }
        this._adapterHeaders.set(String(name).toLowerCase(), value);
        return this;
    };
    res.getHeader = function getHeader(name) {
        return this._adapterHeaders.get(String(name).toLowerCase());
    };
    res.getHeaders = function getHeaders() {
        return Object.fromEntries(this._adapterHeaders);
    };
    res.getHeaderNames = function getHeaderNames() {
        return [...this._adapterHeaders.keys()];
    };
    res.hasHeader = function hasHeader(name) {
        return this._adapterHeaders.has(String(name).toLowerCase());
    };
    res.removeHeader = function removeHeader(name) {
        this._adapterHeaders.delete(String(name).toLowerCase());
    };
    res.appendHeader = function appendHeader(name, value) {
        const current = this.getHeader(name);
        const values = current === undefined
            ? []
            : Array.isArray(current) ? current : [current];
        const additions = Array.isArray(value) ? value : [value];
        this.setHeader(name, values.concat(additions));
        return this;
    };
    res.writeHead = function writeHead(statusCode, statusMessage, headers) {
        this.statusCode = statusCode;
        if (typeof statusMessage === 'string') {
            this.statusMessage = statusMessage;
        } else {
            headers = statusMessage;
        }
        if (headers) {
            for (const [name, value] of Object.entries(headers)) {
                this.setHeader(name, value);
            }
        }
        this.headersSent = true;
        return this;
    };
    res.flushHeaders = function flushHeaders() {
        this.headersSent = true;
    };
    res.write = function write(chunk, encoding, callback) {
        if (typeof encoding === 'function') callback = encoding;
        if (chunk !== undefined && chunk !== null) {
            this._chunks.push(Buffer.isBuffer(chunk)
                ? chunk
                : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
        }
        this.headersSent = true;
        if (callback) callback();
        return true;
    };
    res.end = function end(chunk, encoding, callback) {
        if (typeof chunk === 'function') {
            callback = chunk;
            chunk = undefined;
        } else if (typeof encoding === 'function') {
            callback = encoding;
        }
        if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
        if (!this._ended) {
            this._ended = true;
            this.headersSent = true;
            this.finished = true;
            this.writableEnded = true;
            this.emit('finish');
        }
        if (callback) callback();
        return this;
    };

    return res;
}

function toLambdaResponse(res) {
    const bodyBuffer = Buffer.concat(res._chunks);
    const headers = {};
    let cookies = [];

    for (const [name, value] of res._adapterHeaders) {
        if (name === 'set-cookie') {
            cookies = Array.isArray(value) ? value.map(String) : [String(value)];
        } else {
            headers[name] = Array.isArray(value)
                ? value.map(String).join(', ')
                : String(value);
        }
    }

    const bodyText = bodyBuffer.toString('utf8');
    const validUtf8 = Buffer.from(bodyText, 'utf8').equals(bodyBuffer);
    const isBase64Encoded = !validUtf8;

    return {
        statusCode: res.statusCode,
        headers,
        ...(cookies.length > 0 ? { cookies } : {}),
        isBase64Encoded,
        body: isBase64Encoded ? bodyBuffer.toString('base64') : bodyText,
    };
}

exports.handler = async function handler(event, context = {}) {
    const requestId = event && event.requestContext && event.requestContext.requestId
        ? event.requestContext.requestId
        : context.awsRequestId || randomUUID();

    if (context && typeof context === 'object') {
        context.callbackWaitsForEmptyEventLoop = false;
    }

    // SQS event source mapping: FeedbackSubmitted events (no database use).
    const consumer = require('../events/feedbackEventConsumer');
    if (consumer.isSqsEvent(event)) {
        // Throwing here would retry the whole batch; per-message failures are
        // reported in batchItemFailures instead.
        return consumer.handleSqsBatch(event);
    }

    try {
        await configLoader.load({ requiredKeys: [...REQUIRED_KEYS] });
        getApp();
    } catch (error) {
        // Only the error type/code is logged, never configuration values.
        console.error(JSON.stringify({
            event: 'analytics_init_failed',
            requestId,
            errorType: error && error.name ? error.name : 'Error',
            errorCode: error && typeof error.code === 'string' ? error.code : undefined,
        }));
        return {
            statusCode: 503,
            headers: { 'content-type': 'application/json' },
            isBase64Encoded: false,
            body: JSON.stringify({
                success: false,
                message: 'The analytics service is temporarily unavailable.',
                requestId,
            }),
        };
    }

    try {
        const req = getRequest(event, requestId);
        const res = createResponse(req);
        const responseReady = new Promise(resolve => {
            res.once('finish', () => resolve(toLambdaResponse(res)));
        });

        getApp().handle(req, res);
        return await responseReady;
    } catch (error) {
        console.error(JSON.stringify({
            event: 'analytics_adapter_error',
            requestId,
            errorType: error && error.name ? error.name : 'Error',
        }));
        return {
            statusCode: 400,
            headers: { 'content-type': 'application/json' },
            isBase64Encoded: false,
            body: JSON.stringify({
                success: false,
                message: 'Invalid API Gateway request.',
                requestId,
            }),
        };
    }
};

exports._test = {
    getRequest,
    createResponse,
    toLambdaResponse,
};
