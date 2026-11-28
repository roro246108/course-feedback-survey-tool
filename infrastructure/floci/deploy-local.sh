#!/usr/bin/env bash
# Deploys the whole backend to FLOCI (local AWS emulator) - never to AWS.
#
# Prerequisites: Docker Desktop running, AWS CLI v2, Node.js 22+,
# backend/.env filled in (it supplies the Neon connection and JWT/CSRF secrets).
#
#   docker compose -f infrastructure/floci/docker-compose.yml up -d
#   bash infrastructure/floci/deploy-local.sh        # from the repo root (Git Bash)
#   bash infrastructure/floci/smoke-test.sh
#
# What it does (idempotent; re-run after code changes):
#   1. backend: npm run package:lambdas (builds + smoke-tests the ZIP)
#   2. Secrets Manager: course-feedback/* from backend/.env (values never printed)
#   3. Lambda: creates/updates the five functions from template.yaml settings
#   4. API Gateway HTTP API course-feedback-http-api with the template's routes
#   5. EventBridge Scheduler schedule for reminders (DISABLED, dry-run)
#   6. Writes frontend/.env.floci.local so `npm run dev:floci` proxies /api to Floci
#
# Safety: every AWS CLI call goes to $FLOCI_ENDPOINT, which must be localhost.
# E-mail is dry-run and reminders are dry-run: nothing is sent.

set -euo pipefail

FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
case "$FLOCI_ENDPOINT" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "Refusing to run: FLOCI_ENDPOINT must be a localhost URL (got $FLOCI_ENDPOINT)."; exit 1 ;;
esac

REGION=us-east-1
ACCOUNT=000000000000
RUNTIME="${FLOCI_LAMBDA_RUNTIME:-nodejs22.x}"
# Floci's built-in local key (works with S3 auth enforcement); never real AWS keys.
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=$REGION
unset AWS_PROFILE AWS_SESSION_TOKEN
export AWS_PAGER=""
export MSYS_NO_PATHCONV=1 # keep "/api/..." and "$default" intact in Git Bash

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# Node on Windows needs C:/... paths (MSYS_NO_PATHCONV disables conversion).
floci_config() { node "$(native "$HERE/lib/floci-config.js")" "$@"; }

awsl() { aws --endpoint-url "$FLOCI_ENDPOINT" --region "$REGION" --output text "$@" | tr -d $'\r'; return "${PIPESTATUS[0]}"; }
# AWS CLI on Windows needs C:/... paths for file:// arguments.
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }
step() { printf '\n== %s\n' "$*"; }

step "0. Floci reachable at $FLOCI_ENDPOINT"
awsl sts get-caller-identity --query Account >/dev/null \
  || { echo "Floci is not running. Start it: docker compose -f infrastructure/floci/docker-compose.yml up -d"; exit 1; }

step "1. Build the Lambda package"
(cd "$ROOT/backend" && npm run --silent package:lambdas)
ZIP="$(native "$ROOT/backend/dist/lambda-package.zip")"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

step "2. Secrets Manager (key names only are shown)"
floci_config secrets "$(native "$TMP")"
for FILE in "$TMP"/*.json; do
  NAME="$(basename "$FILE" .json | sed 's#__#/#g')"
  if awsl secretsmanager describe-secret --secret-id "$NAME" >/dev/null 2>&1; then
    awsl secretsmanager put-secret-value --secret-id "$NAME" --secret-string "file://$(native "$FILE")" >/dev/null
  else
    awsl secretsmanager create-secret --name "$NAME" --secret-string "file://$(native "$FILE")" >/dev/null
  fi
  rm -f "$FILE"
  echo "  stored $NAME"
done

step "3. Lambda functions ($RUNTIME, x86_64)"
while IFS='|' read -r NAME HANDLER ROLE TIMEOUT MEMORY; do
  floci_config env "$NAME" "$(native "$TMP/env.json")"
  ENV_ARG="file://$(native "$TMP/env.json")"
  ROLE_ARN="arn:aws:iam::$ACCOUNT:role/$ROLE"

  if awsl lambda get-function --function-name "$NAME" >/dev/null 2>&1; then
    awsl lambda update-function-code --function-name "$NAME" --zip-file "fileb://$ZIP" >/dev/null
    awsl lambda wait function-updated-v2 --function-name "$NAME" 2>/dev/null || true
    awsl lambda update-function-configuration --function-name "$NAME" --handler "$HANDLER" \
      --runtime "$RUNTIME" --timeout "$TIMEOUT" --memory-size "$MEMORY" --environment "$ENV_ARG" >/dev/null
  else
    awsl lambda create-function --function-name "$NAME" --runtime "$RUNTIME" --architectures x86_64 \
      --handler "$HANDLER" --role "$ROLE_ARN" --zip-file "fileb://$ZIP" \
      --timeout "$TIMEOUT" --memory-size "$MEMORY" --environment "$ENV_ARG" >/dev/null
  fi
  awsl lambda wait function-active-v2 --function-name "$NAME" 2>/dev/null || true
  rm -f "$TMP/env.json"
  echo "  $NAME -> $HANDLER"
done < <(floci_config functions)

step "4. HTTP API course-feedback-http-api"
API_ID="$(awsl apigatewayv2 get-apis --query "Items[?Name=='course-feedback-http-api'].ApiId | [0]")"
if [ -z "$API_ID" ] || [ "$API_ID" = "None" ]; then
  API_ID="$(awsl apigatewayv2 create-api --name course-feedback-http-api --protocol-type HTTP --query ApiId)"
fi
# Same CORS rules as template.yaml, for the local frontend origin.
cat > "$TMP/cors.json" <<EOF
{"AllowOrigins":["http://localhost:5173"],"AllowMethods":["GET","POST","PUT","PATCH","DELETE","OPTIONS"],
 "AllowHeaders":["authorization","content-type","x-csrf-token","idempotency-key"],
 "ExposeHeaders":["x-survey-event-status","x-request-id","retry-after"],"AllowCredentials":true,"MaxAge":600}
EOF
awsl apigatewayv2 update-api --api-id "$API_ID" --cors-configuration "file://$(native "$TMP/cors.json")" >/dev/null \
  || echo "  (CORS configuration not accepted by this Floci version)"

declare -A INTEGRATIONS=()
EXISTING_ROUTES="$(awsl apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey' | tr '\t' '\n')"
WANTED_ROUTES="$(floci_config routes | cut -d'|' -f2)"

# Remove routes that are no longer in template.yaml (e.g. renamed methods).
while IFS=$'\t' read -r ROUTE_ID ROUTE_KEY; do
  [ -n "$ROUTE_ID" ] || continue
  if ! grep -qxF "$ROUTE_KEY" <<<"$WANTED_ROUTES"; then
    awsl apigatewayv2 delete-route --api-id "$API_ID" --route-id "$ROUTE_ID" >/dev/null && echo "  removed stale route $ROUTE_KEY"
  fi
done < <(awsl apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].[RouteId,RouteKey]')

while IFS='|' read -r FN ROUTE_KEY; do
  if [ -z "${INTEGRATIONS[$FN]:-}" ]; then
    FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN"
    INTEGRATION_ID="$(awsl apigatewayv2 get-integrations --api-id "$API_ID" \
      --query "Items[?IntegrationUri=='$FN_ARN'].IntegrationId | [0]")"
    if [ -z "$INTEGRATION_ID" ] || [ "$INTEGRATION_ID" = "None" ]; then
      INTEGRATION_ID="$(awsl apigatewayv2 create-integration --api-id "$API_ID" --integration-type AWS_PROXY \
        --payload-format-version 2.0 --integration-uri "$FN_ARN" --query IntegrationId)"
    fi
    INTEGRATIONS[$FN]="$INTEGRATION_ID"
    awsl lambda add-permission --function-name "$FN" --statement-id apigateway-invoke \
      --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
      --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*" >/dev/null 2>&1 || true
  fi

  if ! grep -qxF "$ROUTE_KEY" <<<"$EXISTING_ROUTES"; then
    awsl apigatewayv2 create-route --api-id "$API_ID" --route-key "$ROUTE_KEY" \
      --target "integrations/${INTEGRATIONS[$FN]}" >/dev/null
  fi
done < <(floci_config routes)

if ! awsl apigatewayv2 get-stages --api-id "$API_ID" --query 'Items[].StageName' | grep -q '\$default'; then
  awsl apigatewayv2 create-stage --api-id "$API_ID" --stage-name '$default' --auto-deploy >/dev/null
fi
API_URL="http://$API_ID.execute-api.localhost.floci.io:4566"
echo "  routes: $(floci_config routes | wc -l | tr -d ' ')   url: $API_URL"

# AnonymousFeedbackLambda -> SurveyManagementLambda direct invoke is allowed by
# the identity policy in AWS; Floci does not require it, nothing to add here.

step "4b. SQS event source mapping feedback-events-queue -> AnalyticsReportingLambda"
QUEUE_ARN="arn:aws:sqs:$REGION:$ACCOUNT:feedback-events-queue"
ESM_UUID="$(awsl lambda list-event-source-mappings --function-name AnalyticsReportingLambda \
  --query "EventSourceMappings[?EventSourceArn=='$QUEUE_ARN'].UUID | [0]")"
if [ -z "$ESM_UUID" ] || [ "$ESM_UUID" = "None" ]; then
  ESM_UUID="$(awsl lambda create-event-source-mapping --function-name AnalyticsReportingLambda \
    --event-source-arn "$QUEUE_ARN" --batch-size 10 --maximum-batching-window-in-seconds 1 \
    --function-response-types ReportBatchItemFailures --query UUID)"
fi
echo "  mapping $ESM_UUID ($(awsl lambda get-event-source-mapping --uuid "$ESM_UUID" --query State))"

step "5. Reminder schedule (DISABLED; invoke manually in dry-run)"
# Same target as template.yaml (JSON file: shorthand would parse Input={} as a map).
cat > "$TMP/schedule-target.json" <<EOF
{"Arn":"arn:aws:lambda:$REGION:$ACCOUNT:function:SurveyReminderLambda",
 "RoleArn":"arn:aws:iam::$ACCOUNT:role/survey-reminder-scheduler-role",
 "Input":"{}",
 "DeadLetterConfig":{"Arn":"arn:aws:sqs:$REGION:$ACCOUNT:survey-reminder-dlq"},
 "RetryPolicy":{"MaximumRetryAttempts":0,"MaximumEventAgeInSeconds":3600}}
EOF
SCHEDULE_ARGS=(--name survey-reminder-daily-1000-cairo
  --schedule-expression 'cron(0 10 * * ? *)' --schedule-expression-timezone Africa/Cairo
  --flexible-time-window Mode=OFF --state "${FLOCI_REMINDER_SCHEDULE_STATE:-DISABLED}"
  --target "file://$(native "$TMP/schedule-target.json")")
if awsl scheduler get-schedule --name survey-reminder-daily-1000-cairo >/dev/null 2>&1; then
  awsl scheduler update-schedule "${SCHEDULE_ARGS[@]}" >/dev/null
else
  awsl scheduler create-schedule "${SCHEDULE_ARGS[@]}" >/dev/null
fi
echo "  survey-reminder-daily-1000-cairo: $(awsl scheduler get-schedule --name survey-reminder-daily-1000-cairo --query State)"

step "6. Frontend dev configuration"
cat > "$ROOT/frontend/.env.floci.local" <<EOF
# Written by infrastructure/floci/deploy-local.sh (public values only).
VITE_API_URL=
VITE_DEV_PROXY_TARGET=$API_URL
EOF
echo "  frontend/.env.floci.local -> VITE_DEV_PROXY_TARGET=$API_URL"
echo "$API_URL" > "$HERE/.api-url"

step "Done. Nothing was deployed to AWS."
echo "Next: bash infrastructure/floci/smoke-test.sh   and   cd frontend && npm run dev:floci"
