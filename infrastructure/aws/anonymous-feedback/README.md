# AnonymousFeedbackLambda: AWS deployment runbook

Scope: **AnonymousFeedbackLambda only**, meaning its IAM role, secret, function, logs and monitoring. Nothing here creates or changes SurveyManagementLambda, AnalyticsReportingLambda, the EventBridge bus or the HTTP API.

> **Superseded for deployment.** The whole system (all five Lambdas, the shared
> HTTP API, EventBridge, IAM, CloudWatch, S3 + CloudFront) is now defined in
> [`infrastructure/aws/template.yaml`](../template.yaml), built from the shared
> package `backend/dist/lambda-package` (`npm run package:lambdas`). Its header
> holds the deployment checklist. This file is kept for the AnonymousFeedbackLambda
> rationale (permissions, secrets, monitoring); where its commands differ, the
> template wins.

**Status of everything in this folder: Prepared for AWS.** Nothing has been created in AWS. Each step below names its own verification, and a step is "Verified in AWS" only after you have done that check.

## Contents

| Path | Purpose | Use now? |
|---|---|---|
| `anonymous-feedback-role.trust-policy.json` | Role trust: only `lambda.amazonaws.com` | Yes |
| `anonymous-feedback-role.policy.template.json` | **Base** inline policy: own log group + own secret | Yes |
| `lambda-function.config.template.json` | Function settings (runtime, handler, memory, timeout, env vars, logging) | Yes |
| `cloudwatch/metric-filter.template.json` | `ErrorLogEvents` metric from `{ $.level = "error" }` | Yes |
| `cloudwatch/alarms.template.json` | 6 alarms now + 2 pending | Yes (6) |
| `cloudwatch/dashboard.template.json` | Dashboard source | Yes |
| `test-events/*.json` | Lambda console test events (API Gateway HTTP API v2) | Yes |
| `pending/…eventbridge.policy.template.json` | `events:PutEvents` on `course-feedback-events` | Pending team (bus) |
| `pending/…survey-management-invoke.policy.template.json` | `lambda:InvokeFunction` on SurveyManagementLambda | Pending team (name + contract) |
| `pending/…kms-decrypt.policy.template.json` | `kms:Decrypt` | Only for a customer-managed KMS key |
| `pending/api-gateway-invoke-permission.template.json` | Resource-based permission for API Gateway | Pending team (HTTP API) |

## 0. Values you must provide (never guessed here)

| Placeholder | What | Where to find it |
|---|---|---|
| `${AWS_REGION}` | One region for the function, secret, log group and (later) the event bus | Your choice. Must match the team's region for EventBridge and API Gateway |
| `${AWS_ACCOUNT_ID}` | 12-digit account ID | Console, account menu (top right) |
| `${FRONTEND_ORIGIN}` | Origin allowed by CORS, e.g. the S3 website origin, with no trailing slash | Frontend owner |
| `${ALARM_ACTION_ARN}` | Optional SNS topic ARN for alarm e-mails | Create in step 7 or omit |

Render the templates with your values (local, no AWS call):

```bash
cd backend
npm run package:anonymous-feedback          # builds and verifies the ZIP
npm run aws:render:anonymous-feedback -- --region <region> --account-id <account-id> --frontend-origin <https://origin>
# optional: --alarm-action-arn <sns-topic-arn>
```

The output goes to `backend/dist/aws-anonymous-feedback/` (git-ignored) and contains:
- ready-to-paste JSON;
- per-alarm CLI input files;
- `commands.txt`, an AWS CLI alternative to the Console steps.

Pending templates are rendered only when their values are supplied.

---

## 1. Secrets Manager: `course-feedback/anonymous-feedback`

1. Console → **Secrets Manager** (in your region) → **Store a new secret**.
2. **Secret type:** *Other type of secret*. Under **Key/value pairs** add exactly two keys:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | The **existing** Neon connection string used by the backend |
   | `ACCESS_TOKEN_SECRET` | The **existing** JWT secret used by the login service. Do **not** generate a new one: tokens issued at login would then be rejected with 401 |

   Type or paste the values **only into the Console**, never into chat, tickets or files.
   - **Remove surrounding quotes.** In `backend/.env`, `DATABASE_URL` is written inside double quotes. Paste only the text *between* the quotes. A quoted value makes every authenticated request fail with 500. This was reproduced locally.
   - **Recommended:** in the connection string, use `sslmode=verify-full` instead of `sslmode=require`.
     - pg already treats `require` as `verify-full`, so behaviour does not change; this was verified against Neon.
     - It removes a 7-line plain-text pg warning from every cold-start log.
   - **Recommended:** use Neon's **pooled** host (the `-pooler` endpoint) for Lambda.
3. **Encryption key:** keep `aws/secretsmanager`. With the AWS-managed key, **no `kms:Decrypt` permission is needed**. If your organisation requires a customer-managed key, add `pending/…kms-decrypt.policy.template.json` in step 3 (render with `--secret-kms-key-id`).
4. Next → **Secret name:** `course-feedback/anonymous-feedback`. You can add the description "AnonymousFeedbackLambda: DATABASE_URL, ACCESS_TOKEN_SECRET".
5. Next → **Automatic rotation:** leave **off**. Rotating `ACCESS_TOKEN_SECRET` must be coordinated with the login service.
6. **Store.** The ARN ends in `course-feedback/anonymous-feedback-XXXXXX`; the base policy matches that suffix with `-??????`.

*Verify:* the secret detail page shows exactly the two keys. Use **Retrieve secret value** only if needed, and don't screenshot it.

### Environment-variable precedence (existing behaviour, preserved)

`config/secrets.js` copies `DATABASE_URL` and `ACCESS_TOKEN_SECRET` from the secret **only if they are not already set**. So **do not** define either as a Lambda environment variable: an explicit variable silently wins over the secret.

## 2. CloudWatch log group (create before the function)

1. Console → **CloudWatch** → **Logs** → **Log groups** → **Create log group**.
2. **Log group name:** `/aws/lambda/AnonymousFeedbackLambda`. **Retention:** **1 month (30 days)**. **Log class:** Standard. Create.

Why 30 days:
- long enough to investigate incidents;
- short enough to limit how long request timing data is kept, since request timing is one of the anonymity correlation risks in the report (§12.6, P8).

The logs never contain student IDs, tokens, comments or connection strings (tested).

## 3. IAM role `anonymous-feedback-role`

1. Console → **IAM** → **Roles** → **Create role**.
2. **Trusted entity type:** *AWS service*. **Use case:** *Lambda* → Next.
3. **Add permissions:** select **nothing**. Do not attach `AWSLambdaBasicExecutionRole`: its log permissions apply to every log group in the account. → Next.
4. **Role name:** `anonymous-feedback-role` → **Create role**.
5. Open the role → **Trust relationships**. It must equal `anonymous-feedback-role.trust-policy.json` (only `lambda.amazonaws.com`, `sts:AssumeRole`).
6. **Permissions** → **Add permissions** → **Create inline policy** → **JSON**. Paste the rendered `anonymous-feedback-role.policy.json` → Next → **Policy name:** `anonymous-feedback-base` → **Create policy**.

| Statement | Action | Resource | Why |
|---|---|---|---|
| `CreateOwnLogGroupIfMissing` | `logs:CreateLogGroup` | own log group only | Lambda can recreate its group if deleted |
| `WriteOwnLogStreams` | `logs:CreateLogStream`, `logs:PutLogEvents` | `…log-group:/aws/lambda/AnonymousFeedbackLambda:log-stream:*` | Logs and EMF metrics |
| `ReadOwnSecretOnly` | `secretsmanager:GetSecretValue` | `…secret:course-feedback/anonymous-feedback-??????` | Cold-start secret read |

Not needed:
- `cloudwatch:PutMetricData` (metrics use EMF through logs);
- VPC/ENI permissions (no VPC);
- `AdministratorAccess` or any wildcard.

*Verify:* IAM → role → **Permissions** shows only `anonymous-feedback-base`. If IAM Access Analyzer is available, run **Validate policy** on the JSON.

## 4. Lambda function `AnonymousFeedbackLambda`

1. Build the package: `cd backend && npm run package:anonymous-feedback`. The script builds `backend/dist/anonymous-feedback-lambda.zip` and verifies the **extracted ZIP**:
   - health 200;
   - unauthenticated submit 401;
   - init failure 503;
   - bare-JSON logs;
   - no secrets in the output.

   **Upload only this ZIP**, never a ZIP of the whole project.
2. Console → **Lambda** → **Functions** → **Create function** → *Author from scratch*:
   - **Function name:** `AnonymousFeedbackLambda`
   - **Runtime:** *Node.js 22.x* (Node ≥ 20 is required by the bundled AWS SDK clients)
   - **Architecture:** *x86_64*
   - **Permissions** → *Change default execution role* → *Use an existing role* → `anonymous-feedback-role`
   - **Advanced settings:** leave **VPC disabled** (Neon and the AWS APIs are reached over the internet), **Function URL disabled**.
   - **Create function**.
3. **Code** → **Upload from** → *.zip file* → select `backend/dist/anonymous-feedback-lambda.zip` → Save.
4. **Code** → **Runtime settings** → Edit → **Handler:** `anonymous-feedback/lambda.handler` → Save.
5. **Configuration** → **General configuration** → Edit → **Memory:** 256 MB, **Timeout:** 0 min 15 s → Save.
   - 15 s covers a Neon cold wake-up, the 5 s connection timeout and a full submission.
   - It stays under API Gateway's 30 s integration limit.
6. **Configuration** → **Environment variables** → Edit → add exactly:

   | Key | Value | Note |
   |---|---|---|
   | `ANONYMOUS_FEEDBACK_SECRET_ID` | `course-feedback/anonymous-feedback` | Secret name (or ARN) |
   | `FRONTEND_URL` | `${FRONTEND_ORIGIN}` | CORS origin |
   | `ELIGIBILITY_PROVIDER` | `local-db` | **Interim:** checks enrollment directly in Neon. Switch in step 9 |
   | `EVENT_PUBLISHER` | `local` | **Interim:** events stay in-process (not delivered). Switch in step 9 |
   | `LOG_LEVEL` | `info` | |
   | `DB_CONNECTION_TIMEOUT_MS` | `5000` | Fail fast (500) instead of hanging if Neon is unreachable |
   | `NODE_ENV` | `production` | |

   Do **not** add `DATABASE_URL`, `ACCESS_TOKEN_SECRET` or any `AWS_*` variable.
7. **Configuration** → **Monitoring and operations tools** → **Logging configuration** → Edit:
   - **Log format:** *Text*. (Application logs are bare JSON either way; Text keeps Lambda's START/END/REPORT lines readable.)
   - **Log group:** `/aws/lambda/AnonymousFeedbackLambda`.
8. Optional: **Configuration → Concurrency → Reserved concurrency**, e.g. 10. This caps simultaneous Neon connections. It is unavailable if the account's total concurrency limit is 10.

**Neon network check.** If the Neon project has **IP Allow** enabled, Lambda's egress IPs are dynamic and will be blocked. Disable IP Allow for this project, or use a VPC with a NAT gateway and a static IP (a larger change, not prepared here).

## 5. Verify the function (Console test events)

Lambda → **Test** tab → **Create new event** → paste a file from `test-events/` → Save → **Test**.

| Event | Expected | Proves |
|---|---|---|
| `01-health.json` | `statusCode: 200`, body `{"success":true,"service":"anonymous-feedback"}` | Package, handler, runtime, and secret read at cold start (an unreadable secret gives 503) |
| `02-unauthenticated-submit.json` | `statusCode: 401`, `Authentication required.` | Auth middleware active |
| `03-authenticated-open-surveys.json` | `statusCode: 200` | **Neon connectivity**, and `ACCESS_TOKEN_SECRET` matches the login service |
| `04-authenticated-invalid-submit-no-write.json` | `statusCode: 400`, `code: INVALID_ANSWERS` | Validation and the `FeedbackRejected` metric. **Writes no data** |

For events 03 and 04 you need a **fresh Student access token** (valid 10 minutes):
1. Log in as a test Student through the existing frontend and backend (same Neon database and secret).
2. Copy `accessToken` from the response of `POST /api/auth/login` or `/api/auth/refresh` (browser DevTools → Network).
3. Paste it **in the Console only**, replacing `PASTE_…`, and keep the test event **Private**.
4. Delete the event afterwards.

Possible outcomes:
- 401 `Invalid or expired access token.` → the secret's `ACCESS_TOKEN_SECRET` differs from the login service's (or the token expired).
- 500 → check the log line `error.code`. Typical causes: a quoted `DATABASE_URL`, or a Neon IP allowlist.

*Verify logs:*
- CloudWatch → log group → latest stream: application lines are single JSON objects with `requestId`.
- **Logs Insights** on the group: `fields @message | filter @message like /eyJ|postgres|ACCESS_TOKEN/` must return **0 rows**.

*Verify metrics:* CloudWatch → **Metrics** → *Custom namespaces* → `CourseFeedback/AnonymousFeedback` → *Service* → `FeedbackRejected` appears a few minutes after event 04.

## 6. Metric filter

The log group → **Metric filters** → **Create metric filter**:
- **Filter pattern:** `{ $.level = "error" }`, then **Test pattern**;
- **Filter name:** `AnonymousFeedbackLambda-ErrorLogEvents`;
- **Namespace:** `CourseFeedback/AnonymousFeedback`, **Metric name:** `ErrorLogEvents`, **Value:** `1`, **Unit:** Count → Create.

This works because every application log line is bare JSON. In Lambda the logger writes to stdout directly (`utils/logger.js`), so no Lambda prefix is added. The EMF metrics need no filter.

## 7. Alarms (optional SNS topic first)

Optional: **SNS** → **Topics** → **Create topic** (Standard), e.g. `course-feedback-alerts` → **Create subscription** → Email → confirm the e-mail. Use its ARN as `--alarm-action-arn` when rendering.

The easiest way to create the alarms is **AWS CloudShell** (Console toolbar), which needs no local credentials:
1. Upload `backend/dist/aws-anonymous-feedback/cloudwatch/alarms/*.json`.
2. Run the `put-metric-alarm` lines from `commands.txt`.

In the CloudWatch Console, custom metrics can only be selected after they have data.

| Alarm | Metric (namespace) | Condition | Status |
|---|---|---|---|
| `…-FunctionErrors` | `Errors` (AWS/Lambda) | ≥ 1 in 5 min | Use now |
| `…-Throttles` | `Throttles` (AWS/Lambda) | ≥ 1 in 5 min | Use now |
| `…-DurationNearTimeout` | `Duration` p95 (AWS/Lambda) | > 10 s, 2 of 3 × 5 min | Use now |
| `…-InitFailed` | `InitFailed` (custom, `Service`) | ≥ 1 in 5 min | Use now |
| `…-ServerErrors` | `ServerError` (custom, `Service`) | ≥ 5 in 5 min | Use now |
| `…-ErrorLogEvents` | `ErrorLogEvents` (metric filter) | ≥ 5 in 5 min | Use now (after step 6) |
| `…-EventPublishFailed` | `EventPublishFailed` | ≥ 1 in 5 min | **Pending**: after `EVENT_PUBLISHER=eventbridge` |
| `…-EligibilityCheckFailed` | `EligibilityCheckFailed` | ≥ 3 in 5 min | **Pending**: after `ELIGIBILITY_PROVIDER=survey-management-lambda` |

All alarms use `TreatMissingData = notBreaching`. Every custom metric is published under the `[Service]` dimension (the total) and, where relevant, `[Service, ErrorCode|Reason|StatusCode]` (the breakdown).

## 8. Dashboard

CloudWatch → **Dashboards** → **Create dashboard** → name `AnonymousFeedbackLambda` → close the widget wizard → **Actions → View/edit source** → paste the rendered `cloudwatch/dashboard.json` → **Update** → **Save**.

The dashboard shows:
- invocations, errors and throttles;
- duration p50/p95/max;
- concurrency;
- feedback outcomes and rejections by error code;
- failures and eligibility metrics;
- recent error and warning logs;
- HTTP responses by path and status.

## 9. Pending integrations (do not do until the dependency exists)

| When | Do |
|---|---|
| The team has created event bus `course-feedback-events` and its Analytics rule | Render as usual. Add inline policy `anonymous-feedback-eventbridge` from `pending/anonymous-feedback-role.eventbridge.policy.json`. Set `EVENT_PUBLISHER=eventbridge` and `EVENT_BUS_NAME=course-feedback-events`. Create the `EventPublishFailed` alarm |
| SurveyManagement owner confirms the function name and the eligibility contract (report §12.11) | Render with `--survey-management-lambda-name <name>`. Add inline policy `anonymous-feedback-survey-management-invoke`. Set `ELIGIBILITY_PROVIDER=survey-management-lambda`, `SURVEY_MANAGEMENT_LAMBDA_NAME=<name>` and optionally `SURVEY_MANAGEMENT_TIMEOUT_MS=2000`. Create the `EligibilityCheckFailed` alarm. **Raise the timeout to 20 s** (eligibility can take 3 × 2 s plus backoff) |
| The team's HTTP API exists | Add a Lambda integration (payload **2.0**) for the routes in report §12.11 with **no JWT authorizer**: HTTP API JWT authorizers cannot verify the project's HS256 tokens, so this Lambda authenticates. The API Gateway Console adds the invoke permission automatically. Otherwise use `pending/api-gateway-invoke-permission.json` (render with `--http-api-id`) |
| A customer-managed KMS key protects the secret | Add `pending/…kms-decrypt.policy.json` (render with `--secret-kms-key-id`) |

## Updating the code later

1. `npm run package:anonymous-feedback`.
2. Lambda → **Code** → **Upload from .zip** → Save.
3. Re-run test events 01 and 02.

Configuration and secrets are kept across uploads.
