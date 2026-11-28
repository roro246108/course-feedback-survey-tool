#!/usr/bin/env bash
# Deploys ONLY the Analytics Lambda to Floci, following Lab 6 Part 3 and Part 5 (Way B).
# PREPARED, NOT RUN. Run it only after:
#   1. the team agrees the function name, role names and environment values (Fatma),
#   2. Rawan confirms the required read-only auth-column grants,
#   3. Floci is running: docker compose -f <floci compose file> up -d.
#
# Usage (Git Bash, from the backend folder):
#   export AWS_PROFILE=floci
#   export DATABASE_URL='...'            # Neon pooled analytics_readonly connection (never printed)
#   export ACCESS_TOKEN_SECRET='...'     # same secret as the Authentication service
#   export FRONTEND_URL='http://localhost:5173'
#   bash analytics-reporting/lambda/floci/deploy-analytics.sh

set -euo pipefail
export MSYS_NO_PATHCONV=1   # stops Git Bash turning /aws/... paths into Windows paths

FUNCTION_NAME="${FUNCTION_NAME:-cfst-analytics-reporting}"       # PENDING: confirm with Fatma
ROLE_NAME="${ROLE_NAME:-cfst-analytics-reporting-role}"           # PENDING: confirm with Fatma
POLICY_NAME="${POLICY_NAME:-cfst-analytics-reporting-access}"
ACCOUNT_ID="000000000000"                                         # Floci account
RUNTIME="${RUNTIME:-nodejs24.x}"                                  # Lab 6 runtime
HANDLER="analytics-reporting/lambda/handler.handler"              # path inside the zip

HERE="$(cd "$(dirname "$0")" && pwd)"
LAMBDA_DIR="$(dirname "$HERE")"
ZIP="$LAMBDA_DIR/dist/analytics-lambda.zip"

: "${DATABASE_URL:?Export DATABASE_URL first}"
: "${ACCESS_TOKEN_SECRET:?Export ACCESS_TOKEN_SECRET first}"
: "${FRONTEND_URL:?Export FRONTEND_URL first}"

node -e '
  try {
    const username = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
    if (username !== "analytics_readonly") {
      console.error("DATABASE_URL must use analytics_readonly. No deployment was started.");
      process.exit(1);
    }
  } catch {
    console.error("DATABASE_URL is invalid. No deployment was started.");
    process.exit(1);
  }
'

if [ ! -f "$LAMBDA_DIR/handler.js" ]; then
  echo "STOP: $LAMBDA_DIR/handler.js does not exist. Nothing was deployed."
  exit 1
fi

echo "== 1. Build the package"
node "$HERE/build-package.js"

echo "== 2. IAM role and policy (Lab 6 Part 3)"
if ! aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE_NAME" \
    --assume-role-policy-document "file://$LAMBDA_DIR/iam/trust-policy.json" >/dev/null
fi
POLICY_ARN="arn:aws:iam::$ACCOUNT_ID:policy/$POLICY_NAME"
if ! aws iam get-policy --policy-arn "$POLICY_ARN" >/dev/null 2>&1; then
  aws iam create-policy --policy-name "$POLICY_NAME" \
    --policy-document "file://$LAMBDA_DIR/iam/analytics-lambda-policy.json" >/dev/null
fi
aws iam attach-role-policy --role-name "$ROLE_NAME" --policy-arn "$POLICY_ARN"

echo "== 3. Environment variables (written to a temporary file outside the project, then deleted)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
node -e '
  const fs = require("fs");
  const vars = {
    DATABASE_URL: process.env.DATABASE_URL,
    ACCESS_TOKEN_SECRET: process.env.ACCESS_TOKEN_SECRET,
    FRONTEND_URL: process.env.FRONTEND_URL,
    NODE_ENV: "production"
  };
  if (process.env.ACCESS_TOKEN_EXPIRES_IN) vars.ACCESS_TOKEN_EXPIRES_IN = process.env.ACCESS_TOKEN_EXPIRES_IN;
  fs.writeFileSync(process.argv[1], JSON.stringify({ Variables: vars }));
' "$TMP_DIR/env.json"

echo "== 4. Create or update the function (Lab 6 Part 5 / Part 8)"
if aws lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$FUNCTION_NAME" --zip-file "fileb://$ZIP" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
  aws lambda update-function-configuration --function-name "$FUNCTION_NAME" \
    --environment "file://$TMP_DIR/env.json" --timeout 10 >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
else
  aws lambda create-function --function-name "$FUNCTION_NAME" \
    --runtime "$RUNTIME" --handler "$HANDLER" \
    --role "arn:aws:iam::$ACCOUNT_ID:role/$ROLE_NAME" \
    --zip-file "fileb://$ZIP" --timeout 10 \
    --environment "file://$TMP_DIR/env.json" >/dev/null
  aws lambda wait function-active-v2 --function-name "$FUNCTION_NAME"
fi

aws lambda get-function --function-name "$FUNCTION_NAME" \
  --query "Configuration.[FunctionName,Handler,Runtime,State]" --output text
echo "Done. Test with: bash $HERE/invoke-event.sh 01-health.json"
