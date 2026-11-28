# course-feedback-survey-tool
A serverless course feedback survey system with anonymous submissions, survey management, and analytics and reporting.

## Backend email delivery

The backend selects its email provider with `EMAIL_PROVIDER`. Set it to `gmail`
to use Gmail SMTP with `EMAIL_USER` and `EMAIL_APP_PASSWORD`, or set it to
`resend` to use `RESEND_API_KEY` and `EMAIL_FROM`. If the selector is omitted,
the backend defaults to Resend for compatibility. Keep all credentials in the
backend runtime environment; never commit them.


### Brevo survey reminder email service

The Brevo transactional email service is separate from the configured Gmail and
Resend providers. It does not change `EMAIL_PROVIDER` or redirect authentication
emails. The future survey reminder service must call the Brevo-specific sender.

For local development, add these placeholders to the backend's local
environment configuration or set them in the process environment:

```dotenv
BREVO_API_KEY=
BREVO_SENDER_EMAIL=
BREVO_SENDER_NAME=
```

Generate your own key in the Brevo dashboard under **SMTP & API → API Keys**.
Use a sender address verified with Brevo. `BREVO_SENDER_NAME` is optional
according to the Brevo API; the sender email and API key are required. Keep real
values out of source control and do not share the API key.

For a controlled test, configure exactly one `BREVO_TEST_RECIPIENT` address
that you control. Only after explicit approval, from the `backend` directory
run `node scripts/testBrevoEmail.js --confirm-send`. The script sends one
message with the subject `Course Feedback System - Brevo Integration Test`;
without the confirmation flag or a valid single recipient, it sends nothing.

The Brevo adapter uses Node.js built-in `fetch` and `AbortController` (Node.js
18 or later). The backend package does not currently declare a Node.js engine
version. Variable names (no values) are listed in `backend/.env.example`.

### Survey reminder execution

The reminder Lambda-compatible handler and deployment-stage notes are in
[`backend/survey-reminders/README.md`](./backend/survey-reminders/README.md).
The handler is not deployed. Its EventBridge Scheduler schedule (disabled,
dry-run by default) is defined in `infrastructure/aws/template.yaml`.



## Running, testing and deploying

Nothing in this repository has been deployed. The pieces are:

| Environment | How it runs | Configuration |
|---|---|---|
| Local development | `backend/server.js` (Express, all modules) + Vite | `backend/.env`, `frontend/.env.example` |
| Floci (local AWS) | Five Lambdas behind one HTTP API on Floci | `infrastructure/floci/` |
| AWS (production) | AWS SAM stack | `infrastructure/aws/template.yaml`, `samconfig.toml` |

```bash
# Local development
cd backend && npm ci && npm start          # http://localhost:5000
cd frontend && npm ci && npm run dev       # http://localhost:5173

# Tests and checks (no AWS, no e-mail)
cd backend && npm test && npm run db:check # db:check is read-only
cd backend && npm run package:lambdas && npm run validate:deploy
cd frontend && npm test && npm run build

# Floci (Docker Desktop running; Git Bash from the repo root)
docker compose -f infrastructure/floci/docker-compose.yml up -d
bash infrastructure/floci/deploy-local.sh
bash infrastructure/floci/smoke-test.sh
node infrastructure/floci/e2e-test.js      # full E2E; creates and removes its own test data in Neon
cd frontend && npm run dev:floci           # app on http://localhost:5173 -> Floci
```

Floci notes:
- `deploy-local.sh` is idempotent; re-run it after code changes. It also recycles the
  Lambda containers, which resets the in-memory login rate limit (10 attempts / 15 min)
  before another E2E run.
- Floci S3 runs with authentication enforced (local key `test`/`test`), so the reports
  bucket is private; reports are downloaded through 5-minute presigned URLs.
- E-mail (authentication) and survey reminders are dry-run on Floci; nothing is sent.
- `npm run dev:floci` needs port 5173 free (stop a normal `npm run dev` first).

The AWS deployment checklist is at the top of `infrastructure/aws/template.yaml`.
