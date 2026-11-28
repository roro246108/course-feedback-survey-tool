#!/usr/bin/env node
// ======================================
// Build the AnonymousFeedbackLambda deployment ZIP.
//
//   cd backend
//   npm run package:anonymous-feedback
//
// Output (git-ignored via the root "dist" rule):
//   backend/dist/anonymous-feedback-lambda/       staged files
//   backend/dist/anonymous-feedback-lambda.zip    upload this
//
// Lambda handler setting: anonymous-feedback/lambda.handler
//
// The script DOES NOT deploy anything and makes no AWS call.
// It copies an explicit allowlist of source files (so .env, tests, scripts
// and other teams' modules are never included), writes a trimmed
// package.json pinned to the versions installed in backend/node_modules,
// installs production dependencies for linux-x64, zips the result and runs
// a smoke test on the staged package.
// ======================================

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const BACKEND_DIR = path.resolve(__dirname, "..");
const DIST_DIR = path.join(BACKEND_DIR, "dist");
const STAGE_DIR = path.join(DIST_DIR, "anonymous-feedback-lambda");
const ZIP_PATH = path.join(DIST_DIR, "anonymous-feedback-lambda.zip");

// Source files reachable from anonymous-feedback/lambda.js.
// The smoke test below fails if anything required is missing.
const SOURCE_DIRS = ["anonymous-feedback"];
const SOURCE_FILES = [
  "database/db.js",
  "shared/middleware/authenticateToken.js",
  "shared/middleware/rateLimitMiddleware.js",
  "authentication/services/tokenService.js",
  "authentication/models/sessionModel.js",
  "authentication/models/authModel.js",
];

// Runtime dependencies of the files above.
const DEPENDENCIES = [
  "express",
  "cors",
  "helmet",
  "dotenv",
  "pg",
  "jsonwebtoken",
  "serverless-http",
  "@aws-sdk/client-lambda",
  "@aws-sdk/client-eventbridge",
  "@aws-sdk/client-secrets-manager",
];

const EXCLUDED_NAMES = [/^\.env(\..*)?$/, /\.test\.js$/, /^\.gitkeep$/];

function log(message) {
  process.stdout.write(`[package] ${message}\n`);
}

function run(command, args, options = {}) {
  // Run npm through its own JS entry point when available (set by
  // "npm run"), so no shell is needed on Windows.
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

function isExcluded(name) {
  return EXCLUDED_NAMES.some((pattern) => pattern.test(name));
}

function copyRecursive(source, target) {
  const stat = fs.statSync(source);

  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });

    for (const entry of fs.readdirSync(source)) {
      if (!isExcluded(entry)) {
        copyRecursive(path.join(source, entry), path.join(target, entry));
      }
    }
    return;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function installedVersion(packageName) {
  const manifest = path.join(BACKEND_DIR, "node_modules", ...packageName.split("/"), "package.json");
  return JSON.parse(fs.readFileSync(manifest, "utf8")).version;
}

function writePackageJson() {
  const backendPackage = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, "package.json"), "utf8"));
  const dependencies = {};

  for (const name of DEPENDENCIES) {
    if (!backendPackage.dependencies?.[name]) {
      throw new Error(`${name} is not declared in backend/package.json`);
    }
    dependencies[name] = installedVersion(name);
  }

  const manifest = {
    name: "anonymous-feedback-lambda",
    version: backendPackage.version,
    private: true,
    description: "AnonymousFeedbackLambda deployment package (generated, do not edit)",
    type: "commonjs",
    main: "anonymous-feedback/lambda.js",
    engines: { node: ">=20" },
    dependencies,
  };

  fs.writeFileSync(path.join(STAGE_DIR, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dependencies;
}

function zipStage() {
  fs.rmSync(ZIP_PATH, { force: true });
  const entries = fs.readdirSync(STAGE_DIR);

  if (process.platform === "win32") {
    // Use Windows' bundled bsdtar (writes "/" separators, unlike
    // Windows PowerShell 5.1 Compress-Archive, whose "\" separators break
    // Lambda's file lookup).
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    run(tar, ["-a", "-c", "-f", ZIP_PATH, ...entries], { cwd: STAGE_DIR });
  } else if (process.platform === "darwin") {
    run("tar", ["-a", "-c", "-f", ZIP_PATH, ...entries], { cwd: STAGE_DIR });
  } else {
    run("zip", ["-qr", ZIP_PATH, ...entries], { cwd: STAGE_DIR });
  }
}

const EXTRACT_DIR = path.join(DIST_DIR, "anonymous-feedback-lambda-zipcheck");

// Extract the produced ZIP into a separate folder, so the smoke test runs
// the exact bytes that will be uploaded (not the staging folder).
function extractZip() {
  fs.rmSync(EXTRACT_DIR, { recursive: true, force: true });
  fs.mkdirSync(EXTRACT_DIR, { recursive: true });

  if (process.platform === "win32") {
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    run(tar, ["-x", "-f", ZIP_PATH, "-C", EXTRACT_DIR]);
  } else if (process.platform === "darwin") {
    run("tar", ["-x", "-f", ZIP_PATH, "-C", EXTRACT_DIR]);
  } else {
    run("unzip", ["-q", ZIP_PATH, "-d", EXTRACT_DIR]);
  }
}

// Run the handler from the extracted ZIP in a fresh process, as Lambda
// would (AWS_LAMBDA_FUNCTION_NAME set, no .env, no AWS or database call).
// Returns statuses and the process output for inspection.
function runExtractedHandler(env) {
  const script = `
    const { handler } = require("./anonymous-feedback/lambda");
    const event = (method, rawPath) => ({ version: "2.0", routeKey: "$default", rawPath, rawQueryString: "",
      headers: {}, requestContext: { http: { method, path: rawPath } }, isBase64Encoded: false });
    (async () => {
      const health = await handler(event("GET", "/api/feedback/health"), { awsRequestId: "smoke-health" });
      const unauth = await handler(event("POST", "/api/feedback/submit"), { awsRequestId: "smoke-unauth" });
      process.stderr.write("SMOKE_RESULT " + JSON.stringify({ health: health.statusCode, unauth: unauth.statusCode, body: health.body }));
    })().catch((e) => { process.stderr.write("SMOKE_CRASH " + (e && e.name)); process.exit(1); });
  `;

  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: EXTRACT_DIR,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      AWS_LAMBDA_FUNCTION_NAME: "AnonymousFeedbackLambda",
      LOG_LEVEL: "info",
      ...env,
    },
  });

  const marker = result.stderr.match(/SMOKE_RESULT (.*)$/m);
  if (result.status !== 0 || !marker) {
    throw new Error(`Smoke test crashed (status ${result.status}): ${result.stderr.slice(0, 500)}`);
  }

  const lines = result.stdout.split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      JSON.parse(line);
    } catch {
      throw new Error(`Non-JSON line written by the handler: ${line.slice(0, 200)}`);
    }
  }

  return { ...JSON.parse(marker[1]), lines, output: result.stdout };
}

function smokeTest() {
  // 1. Normal configuration.
  const normal = runExtractedHandler({
    DATABASE_URL: "postgresql://smoke:smoke@127.0.0.1:1/smoke",
    ACCESS_TOKEN_SECRET: "smoke-test-secret-smoke-test-secret-0000",
  });

  if (normal.health !== 200 || normal.unauth !== 401) {
    throw new Error(`Unexpected statuses: health=${normal.health} unauth=${normal.unauth}`);
  }
  if (!normal.lines.some((line) => JSON.parse(line).message === "http.request")) {
    throw new Error("Expected JSON request logs on stdout");
  }

  // 2. Initialization failure: an ACCESS_TOKEN_SECRET shorter than 32 bytes
  //    makes tokenService throw at load. Expect 503, a logged failure, and
  //    no secret value anywhere in the output.
  const badSecret = "too-short-secret";
  const badDatabaseUrl = "postgresql://smoke-user:smoke-password-value@127.0.0.1:1/smoke";
  const failure = runExtractedHandler({ DATABASE_URL: badDatabaseUrl, ACCESS_TOKEN_SECRET: badSecret });

  if (failure.health !== 503 || failure.unauth !== 503) {
    throw new Error(`Init failure should return 503, got ${failure.health}/${failure.unauth}`);
  }
  if (!failure.lines.some((line) => JSON.parse(line).message === "lambda.init_failed")) {
    throw new Error("Init failure was not logged");
  }
  if (!failure.lines.some((line) => JSON.parse(line).InitFailed === 1)) {
    throw new Error("InitFailed metric was not emitted");
  }
  if ([badSecret, "smoke-password-value"].some((secret) => failure.output.includes(secret))) {
    throw new Error("A secret value appeared in the handler output");
  }

  return {
    health: normal.health,
    unauth: normal.unauth,
    initFailure: failure.health,
    jsonLines: normal.lines.length + failure.lines.length,
  };
}

function main() {
  log(`staging into ${path.relative(BACKEND_DIR, STAGE_DIR)}`);
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  for (const dir of SOURCE_DIRS) {
    copyRecursive(path.join(BACKEND_DIR, dir), path.join(STAGE_DIR, dir));
  }
  for (const file of SOURCE_FILES) {
    copyRecursive(path.join(BACKEND_DIR, file), path.join(STAGE_DIR, file));
  }

  const dependencies = writePackageJson();
  log(`dependencies: ${Object.entries(dependencies).map(([n, v]) => `${n}@${v}`).join(", ")}`);

  // All dependencies are pure JavaScript; --os/--cpu make npm resolve any
  // optional platform-specific packages for the Lambda platform.
  run(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--os=linux", "--cpu=x64", "--ignore-scripts"],
    { cwd: STAGE_DIR }
  );

  zipStage();
  const sizeMb = (fs.statSync(ZIP_PATH).size / (1024 * 1024)).toFixed(2);
  log(`created ${path.relative(BACKEND_DIR, ZIP_PATH)} (${sizeMb} MB)`);

  extractZip();
  const outcome = smokeTest();
  log(
    `smoke test on the extracted ZIP passed (health=${outcome.health}, ` +
      `unauthenticated submit=${outcome.unauth}, init failure=${outcome.initFailure}, ` +
      `${outcome.jsonLines} bare-JSON log lines, no secrets in output)`
  );
  fs.rmSync(EXTRACT_DIR, { recursive: true, force: true });
  log("handler: anonymous-feedback/lambda.handler   runtime: nodejs22.x (Node >= 20 required)");
  log("Nothing was deployed.");
}

try {
  main();
} catch (error) {
  process.stderr.write(`[package] ERROR: ${error.message}\n`);
  process.exit(1);
}
