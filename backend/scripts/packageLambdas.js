#!/usr/bin/env node
// Build the shared Lambda deployment package used by every function.
//
//   cd backend
//   npm run package:lambdas
//
// Output (git-ignored):
//   backend/dist/lambda-package/       staged files  (SAM CodeUri)
//   backend/dist/lambda-package.zip    same content  (Floci / manual upload)
//
// Handlers inside the package (Logging & Monitoring: each one wraps the
// module's original handler with shared/observability/withObservability.js):
//   AuthenticationLambda        shared/observability/entrypoints/authentication.handler
//   SurveyManagementLambda      shared/observability/entrypoints/surveyManagement.handler
//   AnonymousFeedbackLambda     shared/observability/entrypoints/anonymousFeedback.handler
//   AnalyticsReportingLambda    shared/observability/entrypoints/analyticsReporting.handler
//   SurveyReminderLambda        shared/observability/entrypoints/surveyReminder.handler
//
// The script makes NO AWS call and deploys nothing. It copies an allowlist
// of source folders (never .env, tests, scripts or local helpers), installs
// production dependencies for linux/x64, zips the result, then extracts the
// ZIP and invokes every handler from the extracted copy with fake
// configuration (no database, no AWS, no email).

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const BACKEND_DIR = path.resolve(__dirname, "..");
const DIST_DIR = path.join(BACKEND_DIR, "dist");
const STAGE_DIR = path.join(DIST_DIR, "lambda-package");
const ZIP_PATH = path.join(DIST_DIR, "lambda-package.zip");
const EXTRACT_DIR = path.join(DIST_DIR, "lambda-package-zipcheck");

const SOURCE_DIRS = [
  "analytics-reporting",
  "anonymous-feedback",
  "authentication",
  "database",
  "notifications",
  "shared",
  "survey-management",
  "survey-reminders",
];

// File-name exclusions (any folder).
const EXCLUDED = [/^\.env(\..*)?$/, /\.test\.js$/, /^\.gitkeep$/, /^README\.md$/];

// Exact relative paths excluded (local-only helpers and fixtures).
const EXCLUDED_PATHS = new Set([
  "analytics-reporting/lambda/floci",
  "analytics-reporting/lambda/events",
  "analytics-reporting/lambda/iam",
  "analytics-reporting/lambda/local-run.js",
  "database/testConnection.js",
]);

const HANDLERS = Object.freeze({
  AuthenticationLambda: "shared/observability/entrypoints/authentication.handler",
  SurveyManagementLambda: "shared/observability/entrypoints/surveyManagement.handler",
  AnonymousFeedbackLambda: "shared/observability/entrypoints/anonymousFeedback.handler",
  AnalyticsReportingLambda: "shared/observability/entrypoints/analyticsReporting.handler",
  SurveyReminderLambda: "shared/observability/entrypoints/surveyReminder.handler",
});

const log = (message) => process.stdout.write(`[package] ${message}\n`);

function run(command, args, options = {}) {
  if (command === "npm" && process.env.npm_execpath) {
    args = [process.env.npm_execpath, ...args];
    command = process.execPath;
  }

  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && command === "npm",
    ...options,
  });

  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with status ${result.status}`);
  }
}

function isExcluded(source, entry) {
  const relative = path.relative(BACKEND_DIR, path.join(source, entry)).split(path.sep).join("/");
  return EXCLUDED.some((pattern) => pattern.test(entry)) || EXCLUDED_PATHS.has(relative);
}

function copyRecursive(source, target) {
  if (fs.statSync(source).isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source)) {
      if (!isExcluded(source, entry)) {
        copyRecursive(path.join(source, entry), path.join(target, entry));
      }
    }
    return;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function installedVersion(name) {
  const manifest = path.join(BACKEND_DIR, "node_modules", ...name.split("/"), "package.json");
  return JSON.parse(fs.readFileSync(manifest, "utf8")).version;
}

function writePackageJson() {
  const backendPackage = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, "package.json"), "utf8"));
  const dependencies = {};

  // Pin to the exact versions tested locally.
  for (const name of Object.keys(backendPackage.dependencies)) {
    dependencies[name] = installedVersion(name);
  }

  fs.writeFileSync(
    path.join(STAGE_DIR, "package.json"),
    `${JSON.stringify(
      {
        name: "course-feedback-lambdas",
        version: backendPackage.version,
        private: true,
        description: "Shared Lambda deployment package (generated, do not edit)",
        type: "commonjs",
        engines: { node: ">=22" },
        dependencies,
      },
      null,
      2
    )}\n`
  );

  return dependencies;
}

function tarCommand() {
  return process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : "tar";
}

function zipStage() {
  fs.rmSync(ZIP_PATH, { force: true });
  const entries = fs.readdirSync(STAGE_DIR);

  if (process.platform === "linux") {
    run("zip", ["-qr", ZIP_PATH, ...entries], { cwd: STAGE_DIR });
  } else {
    // bsdtar writes "/" separators (PowerShell 5.1 Compress-Archive does not).
    run(tarCommand(), ["-a", "-c", "-f", ZIP_PATH, ...entries], { cwd: STAGE_DIR });
  }
}

function extractZip() {
  fs.rmSync(EXTRACT_DIR, { recursive: true, force: true });
  fs.mkdirSync(EXTRACT_DIR, { recursive: true });

  if (process.platform === "linux") {
    run("unzip", ["-q", ZIP_PATH, "-d", EXTRACT_DIR]);
  } else {
    run(tarCommand(), ["-x", "-f", ZIP_PATH, "-C", EXTRACT_DIR]);
  }
}

function assertNoForbiddenFiles(dir) {
  const forbidden = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/^\.env(\..*)?$/.test(entry.name) && entry.name !== ".env.example") {
        forbidden.push(path.relative(dir, full));
      }
    }
  };
  walk(dir);

  if (forbidden.length > 0) {
    throw new Error(`Environment files must never be packaged: ${forbidden.join(", ")}`);
  }
}

const LAMBDA_IMAGE = "public.ecr.aws/lambda/nodejs:22";

const dockerAvailable = () =>
  process.env.PACKAGE_SKIP_RUNTIME_SMOKE !== "true" &&
  spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

// Invokes each handler from the extracted ZIP in a fresh process, as Lambda
// would. Fake values only; no request below reaches a database or AWS.
//   runtime "host":   this machine's Node.js
//   runtime "lambda": the AWS Lambda nodejs22.x image (Linux, real Node 22),
//                     which also loads argon2's linux-x64 native prebuild.
function smokeTest(runtime = "host") {
  const script = `
    const event = (method, rawPath) => ({ version: "2.0", routeKey: "$default", rawPath, rawQueryString: "",
      headers: { host: "smoke.test" }, requestContext: { requestId: "smoke", http: { method, path: rawPath, sourceIp: "127.0.0.1" } },
      isBase64Encoded: false });
    const ctx = { awsRequestId: "smoke" };
    (async () => {
      const out = {};
      out.authHealth = (await require("./authentication/lambda").handler(event("GET", "/api/auth/health"), ctx)).statusCode;
      out.authAdmin = (await require("./authentication/lambda").handler(event("GET", "/api/admin/students"), ctx)).statusCode;
      out.surveys = (await require("./survey-management/lambda/surveyManagementLambda").handler(event("GET", "/api/surveys"))).statusCode;
      out.feedbackHealth = (await require("./anonymous-feedback/lambda").handler(event("GET", "/api/feedback/health"), ctx)).statusCode;
      out.feedbackSubmit = (await require("./anonymous-feedback/lambda").handler(event("POST", "/api/feedback/submit"), ctx)).statusCode;
      out.analyticsHealth = (await require("./analytics-reporting/lambda/handler").handler(event("GET", "/api/health/analytics"), ctx)).statusCode;
      out.reminderLoaded = typeof require("./survey-reminders/lambdaHandler").handler === "function";
      // Deployed entry points (observability wrappers around the handlers above).
      const wrapped = (name) => require("./shared/observability/entrypoints/" + name).handler;
      out.wrappedAuthHealth = (await wrapped("authentication")(event("GET", "/api/auth/health"), ctx)).statusCode;
      out.wrappedSurveys = (await wrapped("surveyManagement")(event("GET", "/api/surveys"), ctx)).statusCode;
      out.wrappedFeedbackSubmit = (await wrapped("anonymousFeedback")(event("POST", "/api/feedback/submit"), ctx)).statusCode;
      out.wrappedAnalyticsHealth = (await wrapped("analyticsReporting")(event("GET", "/api/health/analytics"), ctx)).statusCode;
      out.wrappedReminderLoaded = typeof wrapped("surveyReminder") === "function";
      process.stderr.write("SMOKE_RESULT " + JSON.stringify(out));
    })().catch((e) => { process.stderr.write("SMOKE_CRASH " + (e && e.stack)); process.exit(1); });
  `;

  const smokeEnv = {
      AWS_LAMBDA_FUNCTION_NAME: "PackageSmokeTest",
      NODE_ENV: "production",
      LOG_LEVEL: "error",
      METRICS_ENABLED: "false",
      DATABASE_URL: "postgresql://analytics_readonly:smoke@127.0.0.1:9/smoke",
      ACCESS_TOKEN_SECRET: "package-smoke-secret-0123456789abcdef0123",
      CSRF_SECRET: "package-smoke-csrf-0123456789abcdef012345",
      FRONTEND_URL: "https://smoke.example.test",
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "re_smoke_not_a_real_key",
      EMAIL_FROM: "no-reply@smoke.example.test",
  };

  const result =
    runtime === "lambda"
      ? spawnSync(
          "docker",
          [
            "run", "--rm", "--network", "none",
            "-v", `${EXTRACT_DIR}:/var/task:ro`, "-w", "/var/task",
            ...Object.entries(smokeEnv).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
            "--entrypoint", "node", LAMBDA_IMAGE, "-e", script,
          ],
          { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } }
        )
      : spawnSync(process.execPath, ["-e", script], {
          cwd: EXTRACT_DIR,
          encoding: "utf8",
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...smokeEnv },
        });

  const marker = result.stderr.match(/SMOKE_RESULT (.*)$/m);
  if (result.status !== 0 || !marker) {
    throw new Error(`Smoke test crashed (status ${result.status}): ${result.stderr.slice(0, 1500)}`);
  }

  const out = JSON.parse(marker[1]);
  const expected = {
    authHealth: 200,
    authAdmin: 401,
    surveys: 401,
    feedbackHealth: 200,
    feedbackSubmit: 401,
    analyticsHealth: 200,
    reminderLoaded: true,
    wrappedAuthHealth: 200,
    wrappedSurveys: 401,
    wrappedFeedbackSubmit: 401,
    wrappedAnalyticsHealth: 200,
    wrappedReminderLoaded: true,
  };

  for (const [key, value] of Object.entries(expected)) {
    if (out[key] !== value) {
      throw new Error(`Smoke check ${key}: expected ${value}, got ${out[key]}`);
    }
  }

  return out;
}

function main() {
  log(`staging into ${path.relative(BACKEND_DIR, STAGE_DIR)}`);
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  for (const dir of SOURCE_DIRS) {
    copyRecursive(path.join(BACKEND_DIR, dir), path.join(STAGE_DIR, dir));
  }

  const dependencies = writePackageJson();
  log(`dependencies: ${Object.entries(dependencies).map(([n, v]) => `${n}@${v}`).join(", ")}`);

  // argon2 ships linux-x64/arm64 prebuilds, so install scripts are not
  // needed; --os/--cpu resolve optional packages for the Lambda platform.
  run(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--os=linux", "--cpu=x64", "--ignore-scripts", "--no-package-lock"],
    { cwd: STAGE_DIR }
  );

  if (!fs.existsSync(path.join(STAGE_DIR, "node_modules", "argon2", "prebuilds", "linux-x64"))) {
    throw new Error("argon2 linux-x64 prebuild missing; AuthenticationLambda would fail to load.");
  }

  assertNoForbiddenFiles(STAGE_DIR);
  zipStage();
  const sizeMb = (fs.statSync(ZIP_PATH).size / (1024 * 1024)).toFixed(2);
  log(`created ${path.relative(BACKEND_DIR, ZIP_PATH)} (${sizeMb} MB)`);

  extractZip();
  assertNoForbiddenFiles(EXTRACT_DIR);
  const outcome = smokeTest("host");
  log(`smoke test on the extracted ZIP passed (host Node ${process.version}): ${JSON.stringify(outcome)}`);

  if (dockerAvailable()) {
    const lambdaOutcome = smokeTest("lambda");
    log(`smoke test on the extracted ZIP passed (${LAMBDA_IMAGE}, no network): ${JSON.stringify(lambdaOutcome)}`);
  } else {
    log(`WARNING: Docker unavailable; smoke test did NOT run on ${LAMBDA_IMAGE}.`);
  }
  fs.rmSync(EXTRACT_DIR, { recursive: true, force: true });

  for (const [name, handler] of Object.entries(HANDLERS)) {
    log(`  ${name.padEnd(26)} ${handler}`);
  }
  log("runtime: nodejs22.x, architecture: x86_64. Nothing was deployed.");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[package] ERROR: ${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { HANDLERS, SOURCE_DIRS };
