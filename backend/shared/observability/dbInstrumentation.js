// Logs PostgreSQL (Neon) connection and query FAILURES for every Lambda,
// without changing database/db.js, the pool factory or any model.
//
// pg.Client.prototype.connect/query are wrapped once per process. The
// wrapper only observes: it passes the same arguments through, returns the
// same value and rethrows/forwards the same error.
//
// Logged: SQLSTATE code, statement verb (SELECT/INSERT/...), table and
// constraint names, duration. Never logged: SQL text, parameter values,
// the connection string, or PostgreSQL error messages (they can contain
// submitted data).

const { serializeError } = require('./logger');

const PATCHED = Symbol.for('course-feedback.observability.pgPatched');
const VERBS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'WITH', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SET', 'SAVEPOINT', 'RELEASE']);
const DEFAULT_SLOW_QUERY_MS = 3000;

const statementVerb = (config) => {
    const text = typeof config === 'string' ? config : config && typeof config.text === 'string' ? config.text : '';
    const verb = text.trim().split(/\s+/, 1)[0].toUpperCase();
    return VERBS.has(verb) ? verb : 'OTHER';
};

// SQLSTATE class 23 = integrity constraint violation, 22 = data exception,
// 40 = transaction rollback (e.g. serialization failure). These are usually
// handled by the application (409/400 answers), so they are warnings.
const levelFor = (error) => {
    const code = error && typeof error.code === 'string' ? error.code : '';
    return /^(22|23|40)/.test(code) ? 'warn' : 'error';
};

const instrumentPg = ({ pg, logger, slowQueryMs = DEFAULT_SLOW_QUERY_MS } = {}) => {
    let pgModule = pg;
    if (!pgModule) {
        try {
            pgModule = require('pg');
        } catch {
            return false;
        }
    }

    const Client = pgModule && pgModule.Client;
    if (!Client || !Client.prototype || Client.prototype[PATCHED]) return false;

    const originalConnect = Client.prototype.connect;
    const originalQuery = Client.prototype.query;

    const reportConnectFailure = (error, startedAt) => {
        logger.error('db.connection_failed', {
            database: 'postgresql',
            durationMs: Date.now() - startedAt,
            error: serializeError(error)
        });
    };

    Client.prototype.connect = function connect(callback) {
        const startedAt = Date.now();

        if (typeof callback === 'function') {
            return originalConnect.call(this, (error, ...rest) => {
                if (error) reportConnectFailure(error, startedAt);
                return callback(error, ...rest);
            });
        }

        const result = originalConnect.call(this);
        if (result && typeof result.then === 'function') {
            return result.catch((error) => {
                reportConnectFailure(error, startedAt);
                throw error;
            });
        }
        return result;
    };

    Client.prototype.query = function query(config, values, callback) {
        // Submittables (cursors, streams) manage their own events.
        if (config && typeof config.submit === 'function') {
            return originalQuery.apply(this, arguments);
        }

        const startedAt = Date.now();
        const verb = statementVerb(config);

        const observe = (error) => {
            const durationMs = Date.now() - startedAt;
            if (error) {
                logger[levelFor(error)]('db.query_failed', {
                    database: 'postgresql',
                    statement: verb,
                    durationMs,
                    error: serializeError(error)
                });
            } else if (durationMs >= slowQueryMs) {
                logger.warn('db.slow_query', { database: 'postgresql', statement: verb, durationMs });
            }
        };

        const args = Array.from(arguments);
        const callbackIndex = args.findIndex((arg) => typeof arg === 'function');

        if (callbackIndex !== -1) {
            const userCallback = args[callbackIndex];
            args[callbackIndex] = (error, ...rest) => {
                observe(error);
                return userCallback(error, ...rest);
            };
            return originalQuery.apply(this, args);
        }

        if (config && typeof config.callback === 'function') {
            const userCallback = config.callback;
            config.callback = (error, ...rest) => {
                observe(error);
                return userCallback(error, ...rest);
            };
            return originalQuery.apply(this, args);
        }

        const result = originalQuery.apply(this, args);
        if (result && typeof result.then === 'function') {
            return result.then(
                (value) => {
                    observe(null);
                    return value;
                },
                (error) => {
                    observe(error);
                    throw error;
                }
            );
        }
        return result;
    };

    Client.prototype[PATCHED] = true;
    return true;
};

module.exports = { instrumentPg, statementVerb };
