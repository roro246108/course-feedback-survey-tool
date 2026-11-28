#!/usr/bin/env node
// Pre-deployment validation. Local only: no AWS call, no database call.
//
//   cd backend && npm run validate:deploy
//
// Gates (FAIL blocks deployment; WARN must be reviewed):
//   1. backend and frontend manifests / lockfiles parse
//   2. backend unit + integration tests pass (npm test)
//   3. the Lambda package exists, is newer than the source, has every
//      handler and contains no .env file
//   4. infrastructure template checks pass (handlers, routes, IAM, secrets)
//   5. samconfig.toml placeholders are filled in
//   6. no secret-looking value is tracked by Git
//   7. the frontend production build exists and calls the API same-origin

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const BACKEND = path.resolve(__dirname, "..");
const ROOT = path.resolve(BACKEND, "..");
const results = [];

const record = (status, label, detail = "") => {
  results.push(status);
  process.stdout.write(`${status.padEnd(5)} ${label}${detail ? ` - ${detail}` : ""}\n`);
};

const run = (args, cwd = BACKEND) =>
  spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, LOG_LEVEL: "error" } });

function newestMtime(dir, skip = /node_modules|dist|tests|\.test\.js$/) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full, skip) : fs.statSync(full).mtimeMs);
  }
  return newest;
}

// 1. Manifests
for (const file of ["backend/package.json", "backend/package-lock.json", "frontend/package.json", "frontend/package-lock.json"]) {
  try {
    JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    record("PASS", `${file} is valid JSON`);
  } catch (error) {
    record("FAIL", `${file} is valid JSON`, error.message);
  }
}

// 2. Tests
{
  const backendPackage = JSON.parse(fs.readFileSync(path.join(BACKEND, "package.json"), "utf8"));
  // Same command as "npm test", run without a shell.
  const testArgs = backendPackage.scripts.test
    .replace(/^node\s+/, "")
    .match(/"[^"]+"|\S+/g)
    .map((arg) => arg.replace(/^"|"$/g, ""));
  const testRun = run(testArgs);
  const summary = (testRun.stdout || "").match(/ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/);
  record(
    testRun.status === 0 ? "PASS" : "FAIL",
    "backend test suite",
    summary ? `${summary[1]} passed, ${summary[2]} failed` : `exit ${testRun.status}`
  );
}

// 3. Lambda package
{
  const { HANDLERS, SOURCE_DIRS } = require("./packageLambdas");
  const stage = path.join(BACKEND, "dist", "lambda-package");
  const zip = path.join(BACKEND, "dist", "lambda-package.zip");

  if (!fs.existsSync(stage) || !fs.existsSync(zip)) {
    record("FAIL", "Lambda package built", "run: npm run package:lambdas");
  } else {
    const sourceNewest = Math.max(...SOURCE_DIRS.map((d) => newestMtime(path.join(BACKEND, d))));
    record(
      fs.statSync(zip).mtimeMs >= sourceNewest ? "PASS" : "FAIL",
      "Lambda package is newer than the backend source",
      fs.statSync(zip).mtimeMs >= sourceNewest ? "" : "rebuild: npm run package:lambdas"
    );

    const missing = Object.entries(HANDLERS)
      .filter(([, handler]) => !fs.existsSync(path.join(stage, `${handler.slice(0, handler.lastIndexOf("."))}.js`)))
      .map(([name]) => name);
    record(missing.length ? "FAIL" : "PASS", "every handler is in the package", missing.join(", "));

    const envFiles = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/^\.env/.test(e.name)) envFiles.push(path.relative(stage, full));
      }
    };
    walk(stage);
    record(envFiles.length ? "FAIL" : "PASS", "package contains no .env file", envFiles.join(", "));
  }
}

// 4. Template checks
{
  const infra = run(["--test", "--test-reporter=tap", "tests/infrastructureTemplate.test.js"]);
  const fail = (infra.stdout.match(/^# fail (\d+)/m) || [])[1];
  record(infra.status === 0 ? "PASS" : "FAIL", "infrastructure/aws/template.yaml checks", fail ? `${fail} failed` : "");
}

// 5. samconfig placeholders
{
  const samconfig = fs.readFileSync(path.join(ROOT, "infrastructure/aws/samconfig.toml"), "utf8");
  const placeholders = [...new Set(samconfig.match(/<[a-z0-9@.-]+>/gi) || [])];
  record(
    placeholders.length ? "WARN" : "PASS",
    "samconfig.toml parameters filled in",
    placeholders.length ? `still contains ${placeholders.join(" ")}` : ""
  );
  record(
    /FrontendOrigin=https:\/\/pending\.invalid/.test(samconfig) ? "WARN" : "PASS",
    "FrontendOrigin set to the real site origin",
    "pending.invalid is only for the first deploy"
  );
}

// 6. Secret scan of tracked files
{
  // Tracked files plus new files Git would commit (ignored files excluded).
  const git = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  const files = git.stdout.split("\n").filter((f) => f && !/package-lock\.json$|\.(png|jpe?g|svg|docx|zip)$/i.test(f));
  const patterns = [
    [/postgres(ql)?:\/\/[^:\s"'`]+:[^@\s"'`]{6,}@(?!127\.0\.0\.1|localhost|db\/)/i, "database URL with password"],
    [/xkeysib-[A-Za-z0-9-]{20,}/, "Brevo API key"],
    [/\bre_[A-Za-z0-9]{20,}\b/, "Resend API key"],
    [/AKIA[0-9A-Z]{16}/, "AWS access key"],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  ];
  const hits = [];
  for (const file of files) {
    if (/^backend\/\.env$/.test(file)) hits.push(`${file} (tracked .env)`);
    let text;
    try {
      text = fs.readFileSync(path.join(ROOT, file), "utf8");
    } catch {
      continue;
    }
    for (const [pattern, label] of patterns) {
      if (pattern.test(text)) hits.push(`${file} (${label})`);
    }
  }
  record(hits.length ? "FAIL" : "PASS", "no secrets tracked by Git", hits.join("; "));
}

// 7. Frontend build
{
  const dist = path.join(ROOT, "frontend", "dist");
  if (!fs.existsSync(path.join(dist, "index.html"))) {
    record("WARN", "frontend production build present", "run: cd frontend && npm run build");
  } else {
    const assets = fs.readdirSync(path.join(dist, "assets")).filter((f) => f.endsWith(".js"));
    const bundle = assets.map((f) => fs.readFileSync(path.join(dist, "assets", f), "utf8")).join("\n");
    const sameOrigin = /`\$\{[^`]*\(void 0,!0\)\}\/api`|""\s*\+\s*"\/api"/.test(bundle) || !/localhost:5000\/api/.test(bundle);
    record(sameOrigin ? "PASS" : "WARN", "frontend build calls /api on its own origin");
  }
}

const failed = results.filter((s) => s === "FAIL").length;
const warned = results.filter((s) => s === "WARN").length;
process.stdout.write(`\n${failed} FAIL, ${warned} WARN. ${failed ? "NOT ready to deploy." : "Local gates passed."} Nothing was deployed.\n`);
process.exitCode = failed ? 1 : 0;
