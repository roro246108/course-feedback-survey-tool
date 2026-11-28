#!/usr/bin/env bash
# Generates safe traffic on FLOCI and verifies logging, audit and monitoring.
#
#   bash infrastructure/floci/observability/check-observability.sh
#   FAULT_INJECTION=1 bash infrastructure/floci/observability/check-observability.sh
#
# Traffic is SAFE for the shared Neon database:
#   - health checks (no database)
#   - requests rejected before any database write (no token, fake token,
#     missing CSRF token, malformed JSON)
#   - SurveyReminderLambda in dry-run (SELECT only, no e-mail)
#   - AnalyticsReportingLambda invoked DIRECTLY with one malformed SQS record
#     (rejected during validation: no database, no S3 write, no real queue)
#   - FAULT_INJECTION=1 only: SurveyReminderLambda is pointed at an
#     unreachable PostgreSQL address for ONE dry-run invocation, then its
#     original environment is restored (Neon is never contacted).
#
# Then it checks: log lines, audit/security records, metrics, alarm states,
# IAM log policies, retention, and that canary secrets never reached a log.

set -uo pipefail

FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
case "$FLOCI_ENDPOINT" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "FLOCI_ENDPOINT must be localhost."; exit 1 ;;
esac

REGION=us-east-1
NAMESPACE=CourseFeedback/Observability
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
unset AWS_PROFILE AWS_SESSION_TOKEN
export MSYS_NO_PATHCONV=1

HERE="$(cd "$(dirname "$0")" && pwd)"
API_URL="${API_URL:-$(cat "$HERE/../.api-url" 2>/dev/null || true)}"
[ -n "$API_URL" ] || { echo "API URL unknown: run infrastructure/floci/deploy-local.sh first."; exit 1; }

awsl() { aws --endpoint-url "$FLOCI_ENDPOINT" --region "$REGION" "$@" </dev/null | tr -d $'\r'; return "${PIPESTATUS[0]}"; }
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }
TMP="$(mktemp -d)"
FUNCTIONS="AuthenticationLambda SurveyManagementLambda AnonymousFeedbackLambda AnalyticsReportingLambda SurveyReminderLambda"
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); echo "  PASS  $*"; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL  $*"; }
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$@"; }

# Canary values: if any of them appears in a log line, redaction failed.
CANARY_TOKEN="obs-canary-token-$RANDOM$RANDOM"
CANARY_SECRET="obs-canary-password-$RANDOM$RANDOM"

REMINDER_ENV_BACKUP=""
restore_reminder() {
  if [ -n "$REMINDER_ENV_BACKUP" ] && [ -f "$REMINDER_ENV_BACKUP" ]; then
    awsl lambda update-function-configuration --function-name SurveyReminderLambda \
      --environment "file://$(native "$REMINDER_ENV_BACKUP")" >/dev/null \
      && echo "  SurveyReminderLambda environment restored"
    awsl lambda wait function-updated-v2 --function-name SurveyReminderLambda 2>/dev/null || true
    REMINDER_ENV_BACKUP=""
  fi
}
trap 'restore_reminder; rm -rf "$TMP"' EXIT

START_MS=$(( $(date +%s) * 1000 ))
echo "API: $API_URL"

echo "-- 1. Successful operations"
[ "$(status "$API_URL/api/auth/health")" = 200 ] && pass "auth health 200" || fail "auth health"
[ "$(status "$API_URL/api/feedback/health")" = 200 ] && pass "feedback health 200" || fail "feedback health"
[ "$(status "$API_URL/api/health/analytics")" = 200 ] && pass "analytics health 200" || fail "analytics health"
awsl lambda invoke --function-name SurveyReminderLambda --cli-binary-format raw-in-base64-out \
  --payload '{}' "$(native "$TMP/reminder.json")" >/dev/null 2>&1
grep -q '"dryRun":true' "$TMP/reminder.json" 2>/dev/null && pass "reminder dry run (no e-mail)" || fail "reminder dry run: $(head -c 200 "$TMP/reminder.json" 2>/dev/null)"

echo "-- 2. Failed and unauthorized operations (rejected before any database write)"
for i in 1 2 3 4 5 6; do status "$API_URL/api/surveys" >/dev/null; done
pass "6 x GET /api/surveys without token"
S=$(status -X POST -H "Authorization: Bearer $CANARY_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"x\",\"password\":\"$CANARY_SECRET\"}" "$API_URL/api/surveys")
[ "$S" = 401 ] && pass "POST /api/surveys with invalid token -> 401" || fail "POST /api/surveys invalid token -> $S"
S=$(status -X POST -H 'Content-Type: application/json' -d '{not json' "$API_URL/api/surveys")
[ "$S" = 400 ] && pass "POST /api/surveys malformed JSON -> 400" || fail "malformed JSON -> $S"
S=$(status -X POST -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json' \
  -d "{\"email\":\"canary@example.invalid\",\"password\":\"$CANARY_SECRET\"}" "$API_URL/api/auth/login")
[ "$S" = 403 ] && pass "POST /api/auth/login without CSRF -> 403" || fail "login without CSRF -> $S"
S=$(status -X POST -H "Authorization: Bearer $CANARY_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"surveyId\":1,\"answers\":[{\"comment\":\"$CANARY_SECRET\"}]}" "$API_URL/api/feedback/submit")
[ "$S" = 401 ] && pass "POST /api/feedback/submit with invalid token -> 401" || fail "feedback submit -> $S"
S=$(status -H "Authorization: Bearer $CANARY_TOKEN" "$API_URL/api/analytics/overview")
[ "$S" = 401 ] && pass "GET /api/analytics/overview with invalid token -> 401" || fail "analytics overview -> $S"

echo "-- 3. Server-side failure (malformed SQS record, direct invoke, no side effects)"
cat > "$TMP/sqs.json" <<'EOF'
{"Records":[{"messageId":"observability-check-1","eventSource":"aws:sqs","body":"not-json","attributes":{"ApproximateReceiveCount":"1"}}]}
EOF
awsl lambda invoke --function-name AnalyticsReportingLambda --cli-binary-format raw-in-base64-out \
  --payload "file://$(native "$TMP/sqs.json")" "$(native "$TMP/sqs-out.json")" >/dev/null 2>&1
grep -q 'observability-check-1' "$TMP/sqs-out.json" 2>/dev/null && pass "batch item failure reported" || fail "SQS batch: $(head -c 200 "$TMP/sqs-out.json" 2>/dev/null)"

if [ "${FAULT_INJECTION:-0}" = 1 ]; then
  echo "-- 4. Database failure (fault injection, reverted automatically)"
  awsl lambda get-function-configuration --function-name SurveyReminderLambda \
    --query '{Variables: Environment.Variables}' --output json > "$TMP/reminder-env.json"
  REMINDER_ENV_BACKUP="$TMP/reminder-env.json"
  node -e '
    const fs = require("fs"); const env = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    env.Variables.DATABASE_URL = "postgres://observability:probe@10.255.255.1:5432/unreachable";
    env.Variables.PG_CONNECTION_TIMEOUT_MS = "2000";
    env.Variables.REMINDER_DRY_RUN = "true";
    fs.writeFileSync(process.argv[2], JSON.stringify(env));
  ' "$(native "$TMP/reminder-env.json")" "$(native "$TMP/reminder-fault.json")"
  awsl lambda update-function-configuration --function-name SurveyReminderLambda \
    --environment "file://$(native "$TMP/reminder-fault.json")" >/dev/null
  awsl lambda wait function-updated-v2 --function-name SurveyReminderLambda 2>/dev/null || true
  awsl lambda invoke --function-name SurveyReminderLambda --cli-binary-format raw-in-base64-out \
    --payload '{}' "$(native "$TMP/reminder-fault-out.json")" >/dev/null 2>&1
  pass "reminder invoked against an unreachable database ($(head -c 120 "$TMP/reminder-fault-out.json" 2>/dev/null))"
  restore_reminder
fi

echo "-- 5. Log lines in CloudWatch Logs (waiting for ingestion)"
sleep 5
count_events() { # group pattern
  awsl logs filter-log-events --log-group-name "$1" --start-time "$START_MS" \
    --filter-pattern "$2" --query 'length(events)' --output text
}
expect_events() { # label group pattern
  local n; n="$(count_events "$2" "$3")"
  if [ -n "$n" ] && [ "$n" != "None" ] && [ "$n" -gt 0 ]; then pass "$1 ($n)"; else fail "$1 (0)"; fi
}
for FN in $FUNCTIONS; do
  expect_events "$FN lambda.invocation lines" "/aws/lambda/$FN" '{ $.event = "lambda.invocation" }'
done
expect_events "security.auth_failure (SurveyManagement)" /aws/lambda/SurveyManagementLambda '{ $.event = "security.auth_failure" }'
expect_events "audit survey.create denied" /aws/lambda/SurveyManagementLambda '{ ($.action = "survey.create") && ($.result = "denied") }'
expect_events "audit survey.create rejected (400)" /aws/lambda/SurveyManagementLambda '{ ($.action = "survey.create") && ($.result = "rejected") }'
expect_events "audit auth.login denied" /aws/lambda/AuthenticationLambda '{ ($.action = "auth.login") && ($.result = "denied") }'
expect_events "audit feedback.submit (anonymous actor)" /aws/lambda/AnonymousFeedbackLambda '{ ($.action = "feedback.submit") && ($.actor.type = "anonymous") }'
expect_events "audit analytics.query denied" /aws/lambda/AnalyticsReportingLambda '{ ($.action = "analytics.query") && ($.result = "denied") }'
expect_events "audit reminder.run" /aws/lambda/SurveyReminderLambda '{ $.action = "reminder.run" }'
expect_events "server_error from SQS batch failure" /aws/lambda/AnalyticsReportingLambda '{ ($.event = "lambda.invocation") && ($.outcome = "server_error") }'
if [ "${FAULT_INJECTION:-0}" = 1 ]; then
  expect_events "db.connection_failed (fault injection)" /aws/lambda/SurveyReminderLambda '{ $.event = "db.connection_failed" }'
fi

echo "-- 6. No secrets, tokens or feedback content in any log group"
for FN in $FUNCTIONS; do
  LEAKS=0
  for NEEDLE in "$CANARY_TOKEN" "$CANARY_SECRET" "canary@example.invalid" "observability:probe"; do
    N="$(count_events "/aws/lambda/$FN" "\"$NEEDLE\"")"
    [ -n "$N" ] && [ "$N" != "None" ] && [ "$N" -gt 0 ] && LEAKS=$((LEAKS+N))
  done
  [ "$LEAKS" -eq 0 ] && pass "$FN: no canary value logged" || fail "$FN: $LEAKS log lines contain canary values"
done

echo "-- 7. Metrics ($NAMESPACE)"
metric_sum() { # metric function
  awsl cloudwatch get-metric-statistics --namespace "$NAMESPACE" --metric-name "$1" \
    --dimensions "Name=FunctionName,Value=$2" --start-time "$(date -u -d '-15 min' +%FT%TZ)" \
    --end-time "$(date -u -d '+5 min' +%FT%TZ)" --period 60 --statistics Sum \
    --query 'sum(Datapoints[].Sum)' --output text
}
expect_metric() { # metric function
  local v; v="$(metric_sum "$1" "$2")"
  if [ -n "$v" ] && [ "$v" != "None" ] && [ "${v%%.*}" -gt 0 ] 2>/dev/null; then pass "$1/$2 = $v"; else fail "$1/$2 = ${v:-none}"; fi
}
expect_metric Invocations SurveyManagementLambda
expect_metric FailedRequests SurveyManagementLambda
expect_metric AuthFailures SurveyManagementLambda
expect_metric ServerErrors AnalyticsReportingLambda
expect_metric Invocations SurveyReminderLambda
[ "${FAULT_INJECTION:-0}" = 1 ] && expect_metric DatabaseFailures SurveyReminderLambda

echo "-- 8. Alarms (waiting up to 90 s for evaluation)"
expect_alarm() { # name
  local state=""
  for _ in $(seq 1 18); do
    state="$(awsl cloudwatch describe-alarms --alarm-names "$1" --query 'MetricAlarms[0].StateValue' --output text)"
    [ "$state" = ALARM ] && break
    sleep 5
  done
  [ "$state" = ALARM ] && pass "$1 -> ALARM" || fail "$1 -> $state"
}
expect_alarm cf-SurveyManagementLambda-auth-failures
expect_alarm cf-AnalyticsReportingLambda-server-errors
[ "${FAULT_INJECTION:-0}" = 1 ] && expect_alarm cf-SurveyReminderLambda-database-failures
echo "  all alarm states:"
awsl cloudwatch describe-alarms --alarm-name-prefix cf- --query 'MetricAlarms[].[AlarmName,StateValue]' --output text | sed 's/^/    /'

echo "-- 9. Infrastructure"
for FN in $FUNCTIONS; do
  R="$(awsl logs describe-log-groups --log-group-name-prefix "/aws/lambda/$FN" --query "logGroups[?logGroupName=='/aws/lambda/$FN'].retentionInDays | [0]" --output text)"
  [ -n "$R" ] && [ "$R" != "None" ] && pass "/aws/lambda/$FN retention $R days" || fail "/aws/lambda/$FN retention not set"
done
for ROLE in authentication-role survey-mgmt-role anonymous-feedback-role analytics-reporting-role survey-reminder-role; do
  awsl iam get-role-policy --role-name "$ROLE" --policy-name "$ROLE-cloudwatch-logs" >/dev/null 2>&1 \
    && pass "IAM $ROLE has $ROLE-cloudwatch-logs" || fail "IAM $ROLE-cloudwatch-logs missing"
done
H="$(awsl lambda get-function-configuration --function-name SurveyManagementLambda --query Handler --output text)"
[ "$H" = shared/observability/entrypoints/surveyManagement.handler ] && pass "SurveyManagementLambda handler is the observability entry point" || fail "handler is $H"

echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
