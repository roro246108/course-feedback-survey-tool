# Logging & Monitoring (CloudWatch on Floci)

Centralised logging, audit logging and monitoring for the five Lambdas.
Floci only. Nothing here deploys to real AWS.

## How it works

```
API Gateway / direct invoke / SQS / schedule
        |
        v
shared/observability/entrypoints/<fn>.handler    <- Lambda "Handler" setting
        |  withObservability(): 1 lambda.invocation line, audit, security events,
        |  lambda.error, lambda.timeout_warning; pg failures -> db.* lines
        v
original handler (authentication/lambda.js, survey-management/..., unchanged)
        |
        v
stdout (one JSON object per line) -> CloudWatch Logs /aws/lambda/<Function>
        -> metric filters -> CourseFeedback/Observability metrics -> alarms, dashboard
```

The layer never logs request or response bodies, headers, cookies, tokens,
passwords, connection strings, SQL text or values, or feedback answers or
comments. Feedback routes are audited with `actor: {type: "anonymous"}` and no IP.

## Run

```bash
docker compose -f infrastructure/floci/docker-compose.yml up -d
bash infrastructure/floci/deploy-local.sh                        # existing deploy (wrapped handlers)
bash infrastructure/floci/observability/setup-monitoring.sh      # retention, IAM, filters, alarms, dashboard
bash infrastructure/floci/observability/check-observability.sh   # safe traffic + 40+ checks
FAULT_INJECTION=1 bash infrastructure/floci/observability/check-observability.sh  # + DB failure drill
```

## Inspect

```bash
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 MSYS_NO_PATHCONV=1
alias awsl='aws --endpoint-url http://localhost:4566'

awsl logs describe-log-groups --query 'logGroups[].[logGroupName,retentionInDays]' --output table
awsl logs describe-log-streams --log-group-name /aws/lambda/SurveyManagementLambda --order-by LastEventTime --descending --max-items 3
awsl logs tail /aws/lambda/SurveyManagementLambda --since 15m
awsl logs filter-log-events --log-group-name /aws/lambda/SurveyManagementLambda --filter-pattern '{ $.logType = "audit" }' --query 'events[].message' --output text
awsl logs filter-log-events --log-group-name /aws/lambda/AuthenticationLambda --filter-pattern '{ $.event = "security.auth_failure" }' --query 'events[].message' --output text
awsl logs filter-log-events --log-group-name /aws/lambda/SurveyReminderLambda --filter-pattern '{ $.event = "db.connection_failed" }' --query 'events[].message' --output text
awsl logs describe-metric-filters --log-group-name /aws/lambda/SurveyManagementLambda --query 'metricFilters[].[filterName,filterPattern]' --output table
awsl cloudwatch list-metrics --namespace CourseFeedback/Observability --output table
awsl cloudwatch get-metric-statistics --namespace CourseFeedback/Observability --metric-name AuthFailures \
  --dimensions Name=FunctionName,Value=SurveyManagementLambda --start-time $(date -u -d '-1 hour' +%FT%TZ) \
  --end-time $(date -u +%FT%TZ) --period 300 --statistics Sum --output table
awsl cloudwatch describe-alarms --alarm-name-prefix cf- --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
awsl cloudwatch describe-alarm-history --alarm-name cf-SurveyManagementLambda-auth-failures --output table
awsl iam get-role-policy --role-name survey-mgmt-role --policy-name survey-mgmt-role-cloudwatch-logs
```

Floci Dash (http://localhost:4566/_floci/ui): CloudWatch Logs > /aws/lambda/<Function> > newest stream.

## Floci vs real AWS

| | Floci (verified) | Real AWS |
|---|---|---|
| Lambda stdout -> log group | yes | yes |
| Metric filters (JSON patterns, dimensions) | yes | yes |
| Alarms evaluate | yes | yes (+ SNS actions via `AlarmTopicArn`) |
| `AWS/Lambda` Invocations/Errors metrics | **no** | yes (template keeps those alarms too) |
| Embedded Metric Format (AnonymousFeedback) | **no** | yes |
| IAM policy enforcement | stored, not enforced | enforced |

The same filters and alarms (300 s periods) are defined in `infrastructure/aws/template.yaml`.
