#!/usr/bin/env bash
# Logging & Monitoring on FLOCI (local AWS emulator) - never real AWS.
#
#   bash infrastructure/floci/observability/setup-monitoring.sh   # from the repo root (Git Bash)
#
# Idempotent (safe to re-run). It REUSES what already exists and adds only
# what is missing:
#   1. CloudWatch log groups /aws/lambda/<Function> (reused; created if absent)
#      + retention policy (LOG_RETENTION_DAYS, default 30, same as template.yaml)
#   2. IAM: one inline policy per existing Lambda role allowing ONLY
#      logs:CreateLogStream + logs:PutLogEvents on its OWN log group
#      (least privilege, same statements as infrastructure/aws/template.yaml)
#   3. Metric filters on the structured JSON lines written by
#      backend/shared/observability (namespace CourseFeedback/Observability)
#   4. CloudWatch alarms on those metrics
#   5. CloudWatch dashboard course-feedback-observability
#
# Floci notes (verified on this project's Floci):
#   - Floci does NOT publish AWS/Lambda metrics (Invocations, Errors) and does
#     NOT extract Embedded Metric Format; that is why invocation and error
#     metrics are derived from log lines with metric filters here.
#   - Floci stores IAM policies but does not enforce them by default.
#
# No Neon access, no secrets, no e-mail. Every call goes to localhost.

set -euo pipefail

FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
case "$FLOCI_ENDPOINT" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "Refusing to run: FLOCI_ENDPOINT must be a localhost URL (got $FLOCI_ENDPOINT)."; exit 1 ;;
esac

REGION=us-east-1
ACCOUNT=000000000000
NAMESPACE=CourseFeedback/Observability
RETENTION_DAYS="${LOG_RETENTION_DAYS:-30}"
# Short periods so alarms react during a lab demo; template.yaml uses 300 s.
ALARM_PERIOD="${ALARM_PERIOD_SECONDS:-60}"
AUTH_FAILURE_THRESHOLD="${AUTH_FAILURE_THRESHOLD:-5}"

export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
unset AWS_PROFILE AWS_SESSION_TOKEN
export MSYS_NO_PATHCONV=1

awsl() { aws --endpoint-url "$FLOCI_ENDPOINT" --region "$REGION" --output text "$@" </dev/null | tr -d $'\r'; return "${PIPESTATUS[0]}"; }
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }
step() { printf '\n== %s\n' "$*"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Function | IAM role (names match infrastructure/aws/template.yaml)
FUNCTIONS="AuthenticationLambda|authentication-role
SurveyManagementLambda|survey-mgmt-role
AnonymousFeedbackLambda|anonymous-feedback-role
AnalyticsReportingLambda|analytics-reporting-role
SurveyReminderLambda|survey-reminder-role"

step "0. Floci reachable at $FLOCI_ENDPOINT"
awsl sts get-caller-identity --query Account >/dev/null \
  || { echo "Floci is not running: docker compose -f infrastructure/floci/docker-compose.yml up -d"; exit 1; }

step "1. Log groups (reuse) + retention ${RETENTION_DAYS} days"
while IFS='|' read -r FN ROLE; do
  GROUP="/aws/lambda/$FN"
  if [ "$(awsl logs describe-log-groups --log-group-name-prefix "$GROUP" --query "logGroups[?logGroupName=='$GROUP'] | length(@)")" = "1" ]; then
    STATE=reused
  else
    awsl logs create-log-group --log-group-name "$GROUP" >/dev/null
    STATE=created
  fi
  awsl logs put-retention-policy --log-group-name "$GROUP" --retention-in-days "$RETENTION_DAYS" >/dev/null \
    || echo "  (retention not accepted by this Floci version)"
  echo "  $GROUP ($STATE)"
done <<<"$FUNCTIONS"

step "2. IAM: least-privilege CloudWatch Logs policy per Lambda role"
while IFS='|' read -r FN ROLE; do
  if ! awsl iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
    echo "  WARNING: role $ROLE not found (start Floci with its init hook first); skipped"
    continue
  fi
  cat > "$TMP/policy.json" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "WriteOwnLogGroupOnly",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:$REGION:$ACCOUNT:log-group:/aws/lambda/$FN:*"
    }
  ]
}
EOF
  awsl iam put-role-policy --role-name "$ROLE" --policy-name "$ROLE-cloudwatch-logs" \
    --policy-document "file://$(native "$TMP/policy.json")" >/dev/null
  echo "  $ROLE -> $ROLE-cloudwatch-logs (/aws/lambda/$FN only)"
done <<<"$FUNCTIONS"

step "3. Metric filters ($NAMESPACE, dimension FunctionName)"
# name ~ filter pattern ~ metric value  ("~" because patterns contain "||")
FILTERS='Invocations~{ $.event = "lambda.invocation" }~1
ServerErrors~{ ($.event = "lambda.invocation") && (($.outcome = "server_error") || ($.outcome = "exception")) }~1
FailedRequests~{ ($.event = "lambda.invocation") && ($.statusCode >= 400) }~1
Duration~{ ($.event = "lambda.invocation") && ($.durationMs >= 0) }~$.durationMs
AuthFailures~{ $.event = "security.auth_failure" }~1
DatabaseFailures~{ ($.event = "db.query_failed") || ($.event = "db.connection_failed") }~1
LambdaTimeoutWarnings~{ $.event = "lambda.timeout_warning" }~1'

while IFS='|' read -r FN ROLE; do
  GROUP="/aws/lambda/$FN"
  while IFS='~' read -r METRIC PATTERN VALUE; do
    cat > "$TMP/transform.json" <<EOF
[{"metricName":"$METRIC","metricNamespace":"$NAMESPACE","metricValue":"$VALUE","dimensions":{"FunctionName":"\$.service"}}]
EOF
    awsl logs put-metric-filter --log-group-name "$GROUP" --filter-name "cf-$METRIC" \
      --filter-pattern "$PATTERN" --metric-transformations "file://$(native "$TMP/transform.json")" >/dev/null
  done <<<"$FILTERS"

  # Audit events per action and result (e.g. survey.create / denied).
  cat > "$TMP/transform.json" <<EOF
[{"metricName":"AuditEvents","metricNamespace":"$NAMESPACE","metricValue":"1","dimensions":{"FunctionName":"\$.service","Action":"\$.action","Result":"\$.result"}}]
EOF
  awsl logs put-metric-filter --log-group-name "$GROUP" --filter-name "cf-AuditEvents" \
    --filter-pattern '{ $.logType = "audit" }' --metric-transformations "file://$(native "$TMP/transform.json")" >/dev/null
  echo "  $GROUP: $(awsl logs describe-metric-filters --log-group-name "$GROUP" --query 'length(metricFilters)') filters"
done <<<"$FUNCTIONS"

step "4. Alarms (period ${ALARM_PERIOD}s)"
put_alarm() { # name metric function threshold description
  awsl cloudwatch put-metric-alarm --alarm-name "$1" --alarm-description "$5" \
    --namespace "$NAMESPACE" --metric-name "$2" --dimensions "Name=FunctionName,Value=$3" \
    --statistic Sum --period "$ALARM_PERIOD" --evaluation-periods 1 --threshold "$4" \
    --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data notBreaching >/dev/null
  echo "  $1"
}
while IFS='|' read -r FN ROLE; do
  put_alarm "cf-$FN-server-errors" ServerErrors "$FN" 1 \
    "$FN returned a 5xx answer, failed a direct invoke/batch, or threw an exception."
  put_alarm "cf-$FN-database-failures" DatabaseFailures "$FN" 1 \
    "$FN could not connect to or query PostgreSQL (Neon)."
  if [ "$FN" != "SurveyReminderLambda" ]; then
    put_alarm "cf-$FN-auth-failures" AuthFailures "$FN" "$AUTH_FAILURE_THRESHOLD" \
      "$AUTH_FAILURE_THRESHOLD or more 401/403 answers from $FN in ${ALARM_PERIOD}s (possible brute force or misconfiguration)."
  fi
done <<<"$FUNCTIONS"

step "5. Dashboard course-feedback-observability"
node -e '
const [ns, region] = process.argv.slice(1);
const fns = ["AuthenticationLambda","SurveyManagementLambda","AnonymousFeedbackLambda","AnalyticsReportingLambda","SurveyReminderLambda"];
const widget = (title, metric, stat, x, y) => ({ type: "metric", x, y, width: 12, height: 6, properties: {
  title, region, stat, period: 60, view: "timeSeries",
  metrics: fns.map((fn) => [ns, metric, "FunctionName", fn]) } });
const body = { widgets: [
  widget("Invocations", "Invocations", "Sum", 0, 0),
  widget("Server errors (5xx / exceptions)", "ServerErrors", "Sum", 12, 0),
  widget("Failed requests (HTTP >= 400)", "FailedRequests", "Sum", 0, 6),
  widget("Duration (ms, average)", "Duration", "Average", 12, 6),
  widget("Authentication / authorization failures", "AuthFailures", "Sum", 0, 12),
  widget("Database failures", "DatabaseFailures", "Sum", 12, 12),
  { type: "log", x: 0, y: 18, width: 24, height: 6, properties: { title: "Recent audit events", region,
    query: "SOURCE '/aws/lambda/SurveyManagementLambda' | SOURCE '/aws/lambda/AnonymousFeedbackLambda' | fields @timestamp, service, action, result, statusCode | filter logType = 'audit' | sort @timestamp desc | limit 50" } }
] };
process.stdout.write(JSON.stringify(body));
' "$NAMESPACE" "$REGION" > "$TMP/dashboard.json"
awsl cloudwatch put-dashboard --dashboard-name course-feedback-observability \
  --dashboard-body "file://$(native "$TMP/dashboard.json")" >/dev/null \
  && echo "  course-feedback-observability" \
  || echo "  (dashboards not accepted by this Floci version)"

step "Done (Floci only; nothing was deployed to AWS)."
echo "Check:  bash infrastructure/floci/observability/check-observability.sh"
