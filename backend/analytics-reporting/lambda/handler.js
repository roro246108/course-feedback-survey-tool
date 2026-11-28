const { randomUUID } = require('crypto');
const { Readable } = require('stream');
const app = require('./app');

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
    const res = Object.create(app.response);
    Object.assign(res, {
        app,
        req,
        locals: {},
        statusCode: 200,
        statusMessage: '',
        _events: Object.create(null),
        _eventsCount: 0,
        _headers: new Map(),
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
        this._headers.set(String(name).toLowerCase(), value);
        return this;
    };
    res.getHeader = function getHeader(name) {
        return this._headers.get(String(name).toLowerCase());
    };
    res.getHeaders = function getHeaders() {
        return Object.fromEntries(this._headers);
    };
    res.getHeaderNames = function getHeaderNames() {
        return [...this._headers.keys()];
    };
    res.hasHeader = function hasHeader(name) {
        return this._headers.has(String(name).toLowerCase());
    };
    res.removeHeader = function removeHeader(name) {
        this._headers.delete(String(name).toLowerCase());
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

    for (const [name, value] of res._headers) {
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

    try {
        const req = getRequest(event, requestId);
        const res = createResponse(req);
        const responseReady = new Promise(resolve => {
            res.once('finish', () => resolve(toLambdaResponse(res)));
        });

        app.handle(req, res);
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
