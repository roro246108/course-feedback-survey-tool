const { Pool } = require('pg');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({
    path: path.resolve(__dirname, '../../.env'),
    quiet: true,
});

const connectionString =
    process.env.ANALYTICS_DATABASE_URL || process.env.DATABASE_URL;

let pool;

function getPool() {
    if (!pool) {
        if (!connectionString) {
            throw new Error(
                'Analytics database is not configured. Set ANALYTICS_DATABASE_URL to the analytics_readonly account.'
            );
        }

        let username;
        try {
            username = decodeURIComponent(new URL(connectionString).username);
        } catch {
            throw new Error(
                'Analytics database URL is invalid; refusing to connect.'
            );
        }

        if (username !== 'analytics_readonly') {
            throw new Error(
                'Analytics database must use analytics_readonly; refusing to connect with another role.'
            );
        }

        pool = new Pool({
            connectionString,
            ssl: {
                rejectUnauthorized: false,
            },
        });
    }

    return pool;
}

module.exports = {
    query: (...args) => getPool().query(...args),
    connect: (...args) => getPool().connect(...args),
    end: () => (pool ? pool.end() : Promise.resolve()),
};
