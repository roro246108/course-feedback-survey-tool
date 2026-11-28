#!/usr/bin/env node
// Configuration helper for the Floci scripts. Local only: it reads files and
// writes files; it never calls AWS or Floci and never prints secret values.
//
//   node floci-config.js functions                 name|handler|role|timeout|memory per line
//   node floci-config.js routes                    function|routeKey per line (from template.yaml)
//   node floci-config.js env <FunctionName> <out>  writes {"Variables":{...}} for --environment
//   node floci-config.js secrets <outDir>          writes <name>.json per secret, prints names/keys
//
// Function settings and API routes come from infrastructure/aws/template.yaml,
// so Floci runs the same handlers and routes that AWS would.

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");

const ROOT = path.resolve(__dirname, "../../..");
const BACKEND = path.join(ROOT, "backend");
const backendRequire = createRequire(path.join(BACKEND, "package.json"));
const YAML = backendRequire("yaml");
const dotenv = backendRequire("dotenv");

const FLOCI = Object.freeze({
  accountId: "000000000000",
  region: "us-east-1",
  // Lambda containers join the Floci Compose network.
  endpointFromLambda: "http://floci:4566",
  frontendUrl: process.env.FLOCI_FRONTEND_URL || "http://localhost:5173",
  eventBusName: "course-feedback-events",
});

const SECRET_NAMES = Object.freeze({
  AuthenticationLambda: "course-feedback/authentication",
  SurveyManagementLambda: "course-feedback/survey-management",
  AnonymousFeedbackLambda: "course-feedback/anonymous-feedback",
  AnalyticsReportingLambda: "course-feedback/analytics-reporting",
  SurveyReminderLambda: "course-feedback/survey-reminder",
});

function loadTemplate() {
  const intrinsics = ["Ref", "GetAtt", "Sub", "If", "Equals", "Not", "And", "Or", "Join", "Select", "Split"];
  const customTags = intrinsics.flatMap((name) =>
    ["scalar", "seq", "map"].map((kind) => ({
      tag: `!${name}`,
      collection: kind === "scalar" ? undefined : kind,
      resolve: (value) => ({ [`Fn::${name}`]: value && value.toJSON ? value.toJSON() : value }),
    }))
  );
  const file = path.join(ROOT, "infrastructure/aws/template.yaml");
  return YAML.parse(fs.readFileSync(file, "utf8"), { customTags });
}

function functionsFromTemplate(template) {
  const globals = template.Globals.Function;
  return Object.entries(template.Resources)
    .filter(([, r]) => r.Type === "AWS::Serverless::Function")
    .map(([logicalId, r]) => {
      const roleLogicalId = r.Properties.Role["Fn::GetAtt"].split(".")[0];
      return {
        logicalId,
        name: r.Properties.FunctionName,
        handler: r.Properties.Handler,
        role: template.Resources[roleLogicalId].Properties.RoleName,
        timeout: r.Properties.Timeout || globals.Timeout || 15,
        memory: r.Properties.MemorySize || 256,
      };
    });
}

function routesFromTemplate(template) {
  const functionsByLogicalId = Object.fromEntries(
    functionsFromTemplate(template).map((fn) => [fn.logicalId, fn.name])
  );
  const integrationTargets = {};

  for (const [logicalId, r] of Object.entries(template.Resources)) {
    if (r.Type === "AWS::ApiGatewayV2::Integration") {
      integrationTargets[logicalId] = functionsByLogicalId[r.Properties.IntegrationUri["Fn::GetAtt"].split(".")[0]];
    }
  }

  return Object.values(template.Resources)
    .filter((r) => r.Type === "AWS::ApiGatewayV2::Route")
    .map((r) => {
      const integration = /\$\{(\w+)\}/.exec(r.Properties.Target["Fn::Sub"])[1];
      return { functionName: integrationTargets[integration], routeKey: r.Properties.RouteKey };
    });
}

function readBackendEnv() {
  const file = path.join(BACKEND, ".env");
  if (!fs.existsSync(file)) {
    throw new Error("backend/.env not found. Copy backend/.env.example and fill it in first.");
  }
  // parse() never touches process.env; values stay in this process only.
  return dotenv.parse(fs.readFileSync(file));
}

function emailMode(env) {
  // Default: dry-run, so no invitation/reset e-mail is sent from Floci.
  return process.env.FLOCI_EMAIL_PROVIDER === "env" ? env.EMAIL_PROVIDER || "resend" : "dry-run";
}

function lambdaEnvironment(functionName) {
  const env = readBackendEnv();
  const common = {
    NODE_ENV: "development", // non-Secure cookies on http://localhost
    DOTENV_CONFIG_QUIET: "true",
    FRONTEND_URL: FLOCI.frontendUrl,
    AWS_ENDPOINT_URL: FLOCI.endpointFromLambda,
    PG_SSL_REJECT_UNAUTHORIZED: "true",
    PG_POOL_MAX: "2",
    // From a laptop each TLS connection to Neon takes ~1.1-1.5 s, with
    // occasional spikes past AWS's 5 s default. In AWS (same region as Neon)
    // the template keeps 5 s.
    PG_CONNECTION_TIMEOUT_MS: "10000",
  };

  const specific = {
    AuthenticationLambda: {
      SECRETS_ARN: SECRET_NAMES.AuthenticationLambda,
      EMAIL_PROVIDER: emailMode(env),
      ...(env.EMAIL_FROM ? { EMAIL_FROM: env.EMAIL_FROM } : {}),
      ...(env.EMAIL_USER ? { EMAIL_USER: env.EMAIL_USER } : {}),
      ACCESS_TOKEN_EXPIRES_IN: env.ACCESS_TOKEN_EXPIRES_IN || "10m",
      REFRESH_TOKEN_EXPIRES_IN_DAYS: env.REFRESH_TOKEN_EXPIRES_IN_DAYS || "7",
    },
    SurveyManagementLambda: {
      SECRETS_ARN: SECRET_NAMES.SurveyManagementLambda,
      EVENT_BUS_NAME: FLOCI.eventBusName,
      SURVEY_EVENTS_ENABLED: "true",
    },
    AnonymousFeedbackLambda: {
      ANONYMOUS_FEEDBACK_SECRET_ID: SECRET_NAMES.AnonymousFeedbackLambda,
      ELIGIBILITY_PROVIDER: process.env.FLOCI_ELIGIBILITY_PROVIDER || "survey-management-lambda",
      SURVEY_MANAGEMENT_LAMBDA_NAME: "SurveyManagementLambda",
      // Floci cold starts are slower than AWS warm invokes.
      SURVEY_MANAGEMENT_TIMEOUT_MS: "8000",
      EVENT_PUBLISHER: "eventbridge",
      EVENT_BUS_NAME: FLOCI.eventBusName,
      LOG_LEVEL: "info",
    },
    AnalyticsReportingLambda: {
      SECRETS_ARN: SECRET_NAMES.AnalyticsReportingLambda,
      REPORTS_BUCKET_NAME: "course-feedback-reports",
      REPORT_URL_TTL_SECONDS: "300",
      // Floci S3: path-style addressing; presigned URLs must name the host
      // the browser can reach (the container sees Floci as http://floci:4566).
      S3_FORCE_PATH_STYLE: "true",
      S3_PUBLIC_ENDPOINT: "http://localhost:4566",
    },
    SurveyReminderLambda: {
      SECRETS_ARN: SECRET_NAMES.SurveyReminderLambda,
      // Always dry-run on Floci: Brevo is never contacted.
      REMINDER_DRY_RUN: "true",
      REMINDER_DEDUPE_MODE: "process-only",
      BREVO_SENDER_EMAIL: env.BREVO_SENDER_EMAIL || "reminders@example.invalid",
      BREVO_SENDER_NAME: env.BREVO_SENDER_NAME || "Course Feedback",
    },
  }[functionName];

  if (!specific) throw new Error(`Unknown function ${functionName}`);
  return { Variables: { ...common, ...specific } };
}

function buildSecrets() {
  const env = readBackendEnv();
  const required = ["DATABASE_URL", "ACCESS_TOKEN_SECRET", "CSRF_SECRET"];
  const missing = required.filter((key) => !env[key]);
  if (missing.length) throw new Error(`backend/.env is missing: ${missing.join(", ")}`);

  const auth = { DATABASE_URL: env.DATABASE_URL, ACCESS_TOKEN_SECRET: env.ACCESS_TOKEN_SECRET, CSRF_SECRET: env.CSRF_SECRET };
  if (emailMode(env) !== "dry-run") {
    if (env.RESEND_API_KEY) auth.RESEND_API_KEY = env.RESEND_API_KEY;
    if (env.EMAIL_APP_PASSWORD) auth.EMAIL_APP_PASSWORD = env.EMAIL_APP_PASSWORD;
  }

  const secrets = {
    [SECRET_NAMES.AuthenticationLambda]: auth,
    [SECRET_NAMES.SurveyManagementLambda]: { DATABASE_URL: env.DATABASE_URL, ACCESS_TOKEN_SECRET: env.ACCESS_TOKEN_SECRET },
    [SECRET_NAMES.AnonymousFeedbackLambda]: { DATABASE_URL: env.DATABASE_URL, ACCESS_TOKEN_SECRET: env.ACCESS_TOKEN_SECRET },
    // Dry-run reminders need no Brevo key.
    [SECRET_NAMES.SurveyReminderLambda]: { DATABASE_URL: env.DATABASE_URL },
  };

  if (env.ANALYTICS_DATABASE_URL) {
    secrets[SECRET_NAMES.AnalyticsReportingLambda] = {
      DATABASE_URL: env.ANALYTICS_DATABASE_URL,
      ACCESS_TOKEN_SECRET: env.ACCESS_TOKEN_SECRET,
    };
  }

  return { secrets, analyticsConfigured: Boolean(env.ANALYTICS_DATABASE_URL) };
}

function main([command, ...args]) {
  const template = loadTemplate();

  if (command === "functions") {
    for (const fn of functionsFromTemplate(template)) {
      process.stdout.write(`${fn.name}|${fn.handler}|${fn.role}|${fn.timeout}|${fn.memory}\n`);
    }
    return;
  }

  if (command === "routes") {
    for (const route of routesFromTemplate(template)) {
      process.stdout.write(`${route.functionName}|${route.routeKey}\n`);
    }
    return;
  }

  if (command === "env") {
    const [functionName, outFile] = args;
    fs.writeFileSync(outFile, JSON.stringify(lambdaEnvironment(functionName)));
    return;
  }

  if (command === "secrets") {
    const [outDir] = args;
    const { secrets, analyticsConfigured } = buildSecrets();
    for (const [name, value] of Object.entries(secrets)) {
      fs.writeFileSync(path.join(outDir, `${name.replace(/\//g, "__")}.json`), JSON.stringify(value), { mode: 0o600 });
      process.stderr.write(`  ${name}: ${Object.keys(value).join(", ")}\n`);
    }
    if (!analyticsConfigured) {
      process.stderr.write(
        "  WARNING: ANALYTICS_DATABASE_URL is not set in backend/.env; AnalyticsReportingLambda will answer 503.\n"
      );
    }
    return;
  }

  throw new Error("Usage: floci-config.js functions | routes | env <FunctionName> <out> | secrets <outDir>");
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[floci-config] ${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { SECRET_NAMES, functionsFromTemplate, routesFromTemplate, lambdaEnvironment, loadTemplate };
