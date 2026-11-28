#!/bin/sh
# Floci ready hook: creates the project's non-Lambda resources.
# Runs INSIDE the Floci container after the API is up. Idempotent: resources
# that already exist are kept. No secrets are created here (secret values
# come from backend/.env via ../deploy-local.sh on your machine).
#
# A failing ready hook stops Floci, so every step tolerates "already exists".

set -u

REGION=us-east-1
ACCOUNT=000000000000
# Floci's built-in local key (required when S3 auth enforcement is on).
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=$REGION
awsl() { aws --endpoint-url http://localhost:4566 --region "$REGION" "$@"; }
step() { echo "[course-feedback-init] $*"; }

# --- S3: frontend bucket + private reports bucket ---------------------------
for BUCKET in course-feedback-web course-feedback-reports; do
  step "S3 bucket $BUCKET"
  awsl s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 \
    || awsl s3api create-bucket --bucket "$BUCKET" >/dev/null
done
awsl s3api put-public-access-block --bucket course-feedback-reports \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true \
  >/dev/null 2>&1 || true

# --- EventBridge bus ----------------------------------------------------------
step "EventBridge bus course-feedback-events"
awsl events describe-event-bus --name course-feedback-events >/dev/null 2>&1 \
  || awsl events create-event-bus --name course-feedback-events >/dev/null

# --- SQS ------------------------------------------------------------------------
# survey-reminder-dlq:        failed scheduled reminder invocations
# feedback-events-dlq:        FeedbackSubmitted messages that failed 3 times
# course-feedback-events-tap: LOCAL ONLY; copy of every bus event for inspection
for QUEUE in survey-reminder-dlq feedback-events-dlq course-feedback-events-tap; do
  step "SQS queue $QUEUE"
  awsl sqs create-queue --queue-name "$QUEUE" >/dev/null 2>&1 || true
done

# Same settings as template.yaml: visibility 90 s, 3 receives, then the DLQ.
step "SQS queue feedback-events-queue (redrive -> feedback-events-dlq)"
cat > /tmp/feedback-queue-attributes.json <<EOF
{
  "VisibilityTimeout": "90",
  "MessageRetentionPeriod": "345600",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:$REGION:$ACCOUNT:feedback-events-dlq\",\"maxReceiveCount\":\"3\"}"
}
EOF
awsl sqs create-queue --queue-name feedback-events-queue \
  --attributes file:///tmp/feedback-queue-attributes.json >/dev/null 2>&1 || true
rm -f /tmp/feedback-queue-attributes.json

# --- EventBridge rules ----------------------------------------------------------
step "EventBridge rule feedback-submitted-to-analytics -> feedback-events-queue"
awsl events put-rule --name feedback-submitted-to-analytics \
  --event-bus-name course-feedback-events \
  --event-pattern '{"source":["course-feedback.anonymous-feedback"],"detail-type":["FeedbackSubmitted"]}' >/dev/null || true
awsl events put-targets --rule feedback-submitted-to-analytics \
  --event-bus-name course-feedback-events \
  --targets "Id=feedback-events-queue,Arn=arn:aws:sqs:$REGION:$ACCOUNT:feedback-events-queue" >/dev/null || true

step "EventBridge rule course-feedback-events-tap -> SQS (local inspection)"
awsl events put-rule --name course-feedback-events-tap \
  --event-bus-name course-feedback-events \
  --event-pattern '{"source":["course-feedback.survey-management","course-feedback.anonymous-feedback"]}' >/dev/null || true
awsl events put-targets --rule course-feedback-events-tap \
  --event-bus-name course-feedback-events \
  --targets "Id=tap,Arn=arn:aws:sqs:$REGION:$ACCOUNT:course-feedback-events-tap" >/dev/null || true

# --- IAM roles (trust policies match infrastructure/aws/template.yaml) -------
LAMBDA_TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
SCHEDULER_TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"scheduler.amazonaws.com"},"Action":"sts:AssumeRole"}]}'

for ROLE in authentication-role survey-mgmt-role anonymous-feedback-role analytics-reporting-role survey-reminder-role; do
  step "IAM role $ROLE"
  awsl iam get-role --role-name "$ROLE" >/dev/null 2>&1 \
    || awsl iam create-role --role-name "$ROLE" --assume-role-policy-document "$LAMBDA_TRUST" >/dev/null
done
step "IAM role survey-reminder-scheduler-role"
awsl iam get-role --role-name survey-reminder-scheduler-role >/dev/null 2>&1 \
  || awsl iam create-role --role-name survey-reminder-scheduler-role --assume-role-policy-document "$SCHEDULER_TRUST" >/dev/null

# --- CloudWatch log groups ---------------------------------------------------
for FN in AuthenticationLambda SurveyManagementLambda AnonymousFeedbackLambda AnalyticsReportingLambda SurveyReminderLambda; do
  step "Log group /aws/lambda/$FN"
  awsl logs create-log-group --log-group-name "/aws/lambda/$FN" >/dev/null 2>&1 || true
done

step "done"
exit 0
