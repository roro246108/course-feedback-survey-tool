// Runs the Analytics Lambda app on your PC, separately from backend/server.js.
// Use it to check the Lambda app before it is packaged.
//
//   cd backend
//   node analytics-reporting/lambda/local-run.js            (port 5060)
//   ANALYTICS_LAMBDA_PORT=5070 node analytics-reporting/lambda/local-run.js

const app = require('./app');

const PORT = Number(process.env.ANALYTICS_LAMBDA_PORT) || 5060;

const server = app.listen(PORT, error => {
    if (error) {
        console.error(`Could not start on port ${PORT}: ${error.message}`);
        process.exit(1);
    }
    console.log(`Analytics Lambda app (local) on http://localhost:${PORT}`);
    console.log(`Health: http://localhost:${PORT}/api/health/analytics`);
});

module.exports = server;
