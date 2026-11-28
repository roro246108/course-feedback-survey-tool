#!/usr/bin/env bash
# End-to-end checks against the Floci deployment (run deploy-local.sh first).
# Read-only towards Neon except where stated; no e-mail is sent; no AWS call.
#
#   bash infrastructure/floci/smoke-test.sh
#
# Optional authenticated checks: export TEST_ACCESS_TOKEN=<Admin or Instructor
# access token from a local login>. The token is sent only to Floci.

set -uo pipefail

FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
case "$FLOCI_ENDPOINT" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "FLOCI_ENDPOINT must be localhost."; exit 1 ;;
esac

REGION=us-east-1
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
unset AWS_PROFILE AWS_SESSION_TOKEN
export MSYS_NO_PATHCONV=1

HERE="$(cd "$(dirname "$0")" && pwd)"
API_URL="${API_URL:-$(cat "$HERE/.api-url" 2>/dev/null || true)}"
[ -n "$API_URL" ] || { echo "API URL unknown: run deploy-local.sh first."; exit 1; }

awsl() { aws --endpoint-url "$FLOCI_ENDPOINT" --region "$REGION" "$@" | tr -d $'\r'; return "${PIPESTATUS[0]}"; }
PASS=0; FAIL=0
check() { # check <label> <expected-status> <curl args...>
  local label="$1" expected="$2"; shift 2
  local status
  status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$@")"
  if [ "$status" = "$expected" ]; then PASS=$((PASS+1)); echo "PASS  $label ($status)";
  else FAIL=$((FAIL+1)); echo "FAIL  $label (expected $expected, got $status)"; fi
}

echo "API: $API_URL"
echo "-- Health (no database)"
check "AuthenticationLambda     GET /api/auth/health"       200 "$API_URL/api/auth/health"
check "AnonymousFeedbackLambda  GET /api/feedback/health"   200 "$API_URL/api/feedback/health"
check "AnalyticsReportingLambda GET /api/health/analytics"  200 "$API_URL/api/health/analytics"

echo "-- Auth enforcement (rejected before any database query)"
check "GET  /api/auth/csrf issues a token"                  200 "$API_URL/api/auth/csrf"
check "POST /api/auth/login without CSRF"                   403 -X POST -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json' -d '{}' "$API_URL/api/auth/login"
check "GET  /api/surveys without token"                     401 "$API_URL/api/surveys"
check "GET  /api/dashboard/stats without token"             401 "$API_URL/api/dashboard/stats"
check "GET  /api/student/surveys without token"             401 "$API_URL/api/student/surveys"
check "POST /api/feedback/submit without token"             401 -X POST -H 'Content-Type: application/json' -d '{}' "$API_URL/api/feedback/submit"
check "GET  /api/analytics/overview without token"          401 "$API_URL/api/analytics/overview"
check "GET  /api/admin/students without token"              401 "$API_URL/api/admin/students"

if [ -n "${TEST_ACCESS_TOKEN:-}" ]; then
  echo "-- Authenticated reads (Neon, SELECT only)"
  AUTH=(-H "Authorization: Bearer $TEST_ACCESS_TOKEN")
  check "GET /api/analytics/overview"      200 "${AUTH[@]}" "$API_URL/api/analytics/overview"
  check "GET /api/semester-comparison"     200 "${AUTH[@]}" "$API_URL/api/semester-comparison"
fi

echo "-- Direct invoke: SurveyManagementLambda eligibility contract (SELECT only)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
OUT="$(cygpath -m "$TMP/elig.json" 2>/dev/null || echo "$TMP/elig.json")"
awsl lambda invoke --function-name SurveyManagementLambda --cli-binary-format raw-in-base64-out \
  --payload '{"action":"checkStudentEligibility","surveyId":"invalid","studentId":1}' "$OUT" >/dev/null 2>&1
if grep -q '"INVALID_REQUEST"' "$TMP/elig.json" 2>/dev/null; then PASS=$((PASS+1)); echo "PASS  eligibility invalid request -> INVALID_REQUEST";
else FAIL=$((FAIL+1)); echo "FAIL  eligibility direct invoke: $(head -c 200 "$TMP/elig.json" 2>/dev/null)"; fi

echo "-- SurveyReminderLambda dry run (reads Neon, sends nothing)"
OUT="$(cygpath -m "$TMP/reminder.json" 2>/dev/null || echo "$TMP/reminder.json")"
awsl lambda invoke --function-name SurveyReminderLambda --cli-binary-format raw-in-base64-out \
  --payload '{}' "$OUT" >/dev/null 2>&1
if grep -q '"dryRun":true' "$TMP/reminder.json" 2>/dev/null; then PASS=$((PASS+1)); echo "PASS  reminder dry run: $(head -c 300 "$TMP/reminder.json")";
else FAIL=$((FAIL+1)); echo "FAIL  reminder dry run: $(head -c 300 "$TMP/reminder.json" 2>/dev/null)"; fi

echo "-- Events seen on course-feedback-events (local tap queue)"
QUEUE_URL="$(awsl sqs get-queue-url --queue-name course-feedback-events-tap --query QueueUrl --output text 2>/dev/null)"
if [ -n "$QUEUE_URL" ]; then
  awsl sqs receive-message --queue-url "$QUEUE_URL" --max-number-of-messages 10 --visibility-timeout 0 \
    --query 'Messages[].Body' --output text 2>/dev/null | head -c 2000; echo
  echo "      (publish a survey or submit feedback in the app, then re-run to see events)"
fi

echo
echo "Result: $PASS passed, $FAIL failed"
echo "Logs:   aws --endpoint-url $FLOCI_ENDPOINT logs tail /aws/lambda/<FunctionName> --since 15m"
[ "$FAIL" -eq 0 ]
