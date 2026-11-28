#!/usr/bin/env bash
# Sends one saved test event to the Analytics Lambda on Floci (Lab 6 Part 6, Way B).
# PREPARED, NOT RUN.
#
# Usage (Git Bash, from the backend folder):
#   export AWS_PROFILE=floci
#   export TEST_ACCESS_TOKEN='...'   # a real access token from logging in as an Admin or Instructor
#                                    # (only needed for events containing __ACCESS_TOKEN__)
#   bash analytics-reporting/lambda/floci/invoke-event.sh 02-overview.json
#
# The token is placed into a temporary copy of the event outside the project and
# deleted afterwards. The saved event files never contain a real token.

set -euo pipefail
export MSYS_NO_PATHCONV=1

FUNCTION_NAME="${FUNCTION_NAME:-cfst-analytics-reporting}"
HERE="$(cd "$(dirname "$0")" && pwd)"
EVENT="$(dirname "$HERE")/events/${1:?Give an event file name, e.g. 01-health.json}"

[ -f "$EVENT" ] || { echo "No such event: $EVENT"; exit 1; }

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

if grep -q "__ACCESS_TOKEN__" "$EVENT"; then
  : "${TEST_ACCESS_TOKEN:?This event needs a token: export TEST_ACCESS_TOKEN first}"
  node -e '
    const fs = require("fs");
    const text = fs.readFileSync(process.argv[1], "utf8").replace("__ACCESS_TOKEN__", process.env.TEST_ACCESS_TOKEN);
    fs.writeFileSync(process.argv[2], text);
  ' "$EVENT" "$TMP_DIR/event.json"
else
  cp "$EVENT" "$TMP_DIR/event.json"
fi

aws lambda invoke --function-name "$FUNCTION_NAME" \
  --payload "file://$TMP_DIR/event.json" \
  --cli-binary-format raw-in-base64-out "$TMP_DIR/result.json" >/dev/null

node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log("statusCode:", r.statusCode);
' "$TMP_DIR/result.json"

echo "Logs: aws logs tail /aws/lambda/$FUNCTION_NAME --since 10m --format short"
