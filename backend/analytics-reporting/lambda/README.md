# Analytics & Reporting Lambda

Owner: Analytics & Reporting. Target: Floci (local AWS), one Lambda behind API Gateway.
The Lambda uses a custom API Gateway HTTP API payload format 2.0 adapter around the
existing Express app. Controllers, services and models remain shared with the backend.

Status: **handler implemented and locally tested, not deployed.** Deployment still needs
the database auth-column grants and team confirmation of API Gateway and Floci settings.

## Folder

```
backend/analytics-reporting/lambda/
├── app.js                 Express app with ONLY the Analytics routes (no app.listen)
├── handler.js             API Gateway HTTP API payload format 2.0 adapter
├── handler.test.js        Local adapter, middleware, and event tests
├── local-run.js           Runs app.js on your PC (default port 5060) for testing
├── .env.example           Names of the environment variables the function needs
├── README.md              This file
├── events/                Saved API Gateway (HTTP API, version 2.0) test events (Lab 6 Part 6)
├── iam/
│   ├── trust-policy.json            Lambda may assume the role (Lab 6 Concept 2, file 1)
│   └── analytics-lambda-policy.json Write logs to its OWN log group only (least privilege)
└── floci/
    ├── build-package.js   Builds dist/analytics-lambda.zip with only the files Analytics loads
    ├── deploy-analytics.sh  Lab 6 Way B commands for this one function (NOT run yet)
    └── invoke-event.sh    Sends one saved event to the function (NOT run yet)
```
`dist/` is created by `build-package.js` and is ignored by the existing `.gitignore` ("dist").

## What the function contains (measured with `build-package.js --dry-run`)

Project files loaded by `build-package.js`, plus `lambda/app.js`:

| Area | Files | Owner |
|---|---|---|
| Analytics | 2 routes, 2 controllers, 2 services, and 3 models (including the limited auth lookups) | Analytics |
| Authentication check | `shared/middleware/authenticateToken.js`, `shared/middleware/authorizeRole.js`, `authentication/services/tokenService.js` | shared |
| Database pool | `analytics-reporting/config/db.js` (Analytics queries and auth lookups) | Analytics |

npm packages: `express`, `cors`, `helmet`, `dotenv`, `jsonwebtoken`, `pg` and their
dependencies (93 in total). **No native modules** (no `argon2`), so a package built on
Windows runs on Lambda's Linux runtime.

## How the existing API is reused

| Route (same URLs as `server.js`) | Handled by |
|---|---|
| `GET /api/analytics/overview`, `/feedback-trends`, `/semester-comparison`, `/course-performance`, `/instructor-performance`, `/recent-feedback`, `/rating-distribution`, `/response-rates` | existing `analyticsRoutes.js` → `analyticsController.js` |
| `GET /api/semester-comparison/` | existing `semesterComparisonRoutes.js` → `semesterComparisonController.js` |
| `GET /api/health/analytics` | new, in `app.js` (no database call, Lab 5 pattern) |

The routes keep their own `authenticateToken` + `authorizeRole('Admin','Instructor')`
middleware, so instructor scoping ("never trust instructorId from the frontend") still
applies. Because the URLs do not change, the frontend only needs a new base URL later.

The adapter passes HTTP method, raw path/query, normalized headers, cookies, UTF-8 or
base64 request bodies and the API Gateway request ID to Express. It returns the HTTP
status and headers, with `Set-Cookie` mapped to the payload-v2 `cookies` field. It
rejects non-v2 event shapes rather than guessing how to translate them.

## Neon PostgreSQL connection

- The function reaches Neon over the internet with TLS, like the laptop does today.
  On Floci the function runs in a Docker container, so the PC needs outgoing access to
  Neon (port 5432). Check this on the university network early.
- `DATABASE_URL` is a **function environment variable**, never a file in the zip. It
  must use the pooled `analytics_readonly` account. Lambda startup refuses any other
  username. The local app loads `backend/.env` (which must also name that role); the
  function environment takes precedence over `.env`.
- The Analytics authentication middleware uses this same read-only pool for limited
  `users` and `user_sessions` lookups; it does not select email addresses, password
  hashes or session-token metadata.
- Use Neon's **pooled** connection string (host contains `-pooler`).
- The generic backend authentication pool remains separate for other backend routes;
  Analytics lookups use only the dedicated read-only pool.
- `ACCESS_TOKEN_SECRET` must be the **same** value the Authentication service signs tokens
  with; `authenticateToken` also reads the user's session from the database, so tokens
  only work while the session in Neon is valid.

The current database connection succeeds as `analytics_readonly` on `neondb`. Report
queries pass except instructor performance, and authentication cannot query `users` or
`user_sessions` until the missing column-level SELECT grants below are added by the
database owner. No database changes are made by this Lambda setup.

## Logging

The app writes one JSON request record with request ID, method, path (without query
parameters), response status and duration. Error records contain the request ID, error
type and, when available, SQLSTATE only. It does not log request headers, tokens, bodies
or response data. The invoke helper prints status only, not response bodies that may
contain student feedback. Lambda execution-role log permissions are in `iam/`.

## Pending team confirmations

1. **Rawan (database):** grant or confirm SELECT on `users(user_id, full_name, role,
   account_status, email_verified)` and `user_sessions(session_id, user_id, expires_at,
   revoked_at)`. These are currently missing; authentication and instructor-performance
   queries fail with permission denied. Confirm that the connected Neon branch ID maps
   to `production`. No grant or schema changes were made here.
2. **Fatma (deployment):** confirm the function/role names, AWS/Floci region, HTTP API
   routes and any base-path mapping, whether CORS belongs to API Gateway or this app, and
   the CloudWatch log-group ARN. The checked-out repository has no Floci compose file or
   API Gateway integration definition.
3. Confirm the deployment timeout and memory settings. The script currently uses a
   10-second timeout and `nodejs24.x`; these defaults have not been tested against a
   deployed function.
4. Report export to S3 is not implemented and would require a separately approved S3
   feature and IAM change.

## How to test

Local (works now, no Docker/Floci):
```bash
cd backend
node --test analytics-reporting/lambda/handler.test.js
node analytics-reporting/lambda/local-run.js          # http://localhost:5060
curl http://localhost:5060/api/health/analytics       # 200
curl http://localhost:5060/api/analytics/overview     # 401 (no token)
node analytics-reporting/lambda/floci/build-package.js --dry-run
```

The tests use a test-only signing secret and mocked auth rows; they never print or store
production tokens. The local health and unauthorized event tests need no database
authentication. Authenticated endpoint tests against real sessions require Rawan's
missing read privileges and a valid Admin/Instructor token.

Floci (after the pending items):
```bash
export AWS_PROFILE=floci
bash analytics-reporting/lambda/floci/deploy-analytics.sh
bash analytics-reporting/lambda/floci/invoke-event.sh 01-health.json
MSYS_NO_PATHCONV=1 aws logs tail /aws/lambda/cfst-analytics-reporting --since 30m --format short
```

| Event | Request | Expected statusCode |
|---|---|---|
| 01-health | GET /api/health/analytics | 200 |
| 02-overview | GET /api/analytics/overview (token) | 200 |
| 03-overview-no-token | same, no token | 401 |
| 04-course-performance-invalid-filter | `?semesterId=abc` (token) | 400 |
| 05-semester-comparison | GET /api/semester-comparison/ (token) | 200 |
| 06-rating-distribution-filtered | `?semesterId=1` (token) | 200 |
| 07-unknown-route | GET /api/analytics/does-not-exist (token) | 404 |

Events with `__ACCESS_TOKEN__` need `export TEST_ACCESS_TOKEN=...` (an Admin or Instructor
access token); `invoke-event.sh` fills it into a temporary copy, so no token is ever saved.
