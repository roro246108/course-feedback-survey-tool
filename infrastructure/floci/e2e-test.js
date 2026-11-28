#!/usr/bin/env node
// End-to-end test of the Floci deployment (run deploy-local.sh first).
//
//   node infrastructure/floci/e2e-test.js
//   E2E_FRONTEND_URL=http://localhost:5173 node infrastructure/floci/e2e-test.js   # also via the Vite proxy
//
// What it does
//   * Creates DEDICATED, temporary test data in Neon (5 users, 1 course,
//     2 course assignments, 1 enrollment), all tagged with a random run ID.
//     Passwords are random and exist only in this process's memory.
//   * Drives the real application through the Floci HTTP API:
//     authentication, survey management, anonymous feedback, events,
//     analytics, reports, and reminders (dry run).
//   * Inspects Floci (EventBridge -> SQS, S3, Scheduler, logs) through the
//     AWS CLI pointed ONLY at localhost.
//   * Deletes exactly the rows and objects it created, in a finally block.
//
// Never: real AWS, real e-mail (auth e-mail and reminders are dry-run on
// Floci), real users' rows, printing secrets or tokens.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { createRequire } = require("module");

const ROOT = path.resolve(__dirname, "../..");
const backendRequire = createRequire(path.join(ROOT, "backend", "package.json"));
const { Client } = backendRequire("pg");
const argon2 = backendRequire("argon2");
const dotenv = backendRequire("dotenv");

const FLOCI_ENDPOINT = process.env.FLOCI_ENDPOINT || "http://localhost:4566";
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(FLOCI_ENDPOINT)) {
  console.error("FLOCI_ENDPOINT must be a localhost URL.");
  process.exit(1);
}
const API_URL = (process.env.API_URL || fs.readFileSync(path.join(__dirname, ".api-url"), "utf8")).trim();
if (!/^http:\/\/[a-z0-9]+\.execute-api\.localhost\.floci\.io:4566$/.test(API_URL)) {
  console.error("API URL is not a Floci execute-api URL; run deploy-local.sh first.");
  process.exit(1);
}
const FRONTEND_ORIGIN = "http://localhost:5173";
const SEMESTER_ID = Number(process.env.E2E_SEMESTER_ID || 1);
const REPORTS_BUCKET = "course-feedback-reports";
const ENV = dotenv.parse(fs.readFileSync(path.join(ROOT, "backend", ".env")));

const RUN = crypto.randomBytes(3).toString("hex");
const results = [];
const created = { userIds: [], emails: [], courseId: null, assignmentIds: [], surveyIds: [], reportIds: [] };

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function record(ok, area, label, detail = "") {
  results.push({ ok, area });
  console.log(`${ok ? "PASS" : "FAIL"}  [${area}] ${label}${detail ? ` - ${detail}` : ""}`);
  return ok;
}
const check = (area, label, condition, detail) => record(Boolean(condition), area, label, condition ? "" : detail);

// Floci-only credentials; any real AWS profile or session is removed.
function awsEnv() {
  const env = { ...process.env, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_PAGER: "" };
  delete env.AWS_PROFILE;
  delete env.AWS_SESSION_TOKEN;
  return env;
}

function awsl(args) {
  return new Promise((resolve, reject) => {
    execFile(
      "aws",
      ["--endpoint-url", FLOCI_ENDPOINT, "--region", "us-east-1", "--output", "json", ...args],
      {
        env: awsEnv(),
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(`aws ${args.slice(0, 2).join(" ")}: ${String(stderr).trim().slice(0, 300)}`));
        const text = String(stdout).trim();
        resolve(text ? JSON.parse(text) : {});
      }
    );
  });
}
const queueUrl = (name) => `${FLOCI_ENDPOINT}/000000000000/${name}`;

async function drainQueue(name) {
  const bodies = [];
  for (let i = 0; i < 10; i += 1) {
    const out = await awsl(["sqs", "receive-message", "--queue-url", queueUrl(name), "--max-number-of-messages", "10", "--wait-time-seconds", "1"]);
    const messages = out.Messages || [];
    if (!messages.length) break;
    for (const m of messages) {
      bodies.push(JSON.parse(m.Body));
      await awsl(["sqs", "delete-message", "--queue-url", queueUrl(name), "--receipt-handle", m.ReceiptHandle]);
    }
  }
  return bodies;
}

// Polls the local tap queue until a matching event arrives (consumes it).
async function waitForTapEvent(predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  const seen = [];
  while (Date.now() < deadline) {
    for (const event of await drainQueue("course-feedback-events-tap")) {
      seen.push(event);
      if (predicate(event)) return { event, seen };
    }
    await sleep(1000);
  }
  return { event: null, seen };
}

async function listKeys(prefix) {
  const out = await awsl(["s3api", "list-objects-v2", "--bucket", REPORTS_BUCKET, "--prefix", prefix]);
  return (out.Contents || []).map((o) => o.Key);
}

class Session {
  constructor(label) {
    this.label = label;
    this.cookies = new Map();
    this.accessToken = null;
    this.user = null;
  }

  async request(method, urlPath, { body, headers = {}, auth = true, base = API_URL } = {}) {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        origin: FRONTEND_ORIGIN,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(auth && this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(90000),
    });

    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!value || /expires=Thu, 01 Jan 1970/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  }

  async csrf(base) {
    const response = await this.request("GET", "/api/auth/csrf", { auth: false, base });
    return response.json?.csrfToken;
  }

  async login(email, password, base) {
    const token = await this.csrf(base);
    const response = await this.request("POST", "/api/auth/login", {
      auth: false,
      base,
      body: { email, password },
      headers: { "x-csrf-token": token },
    });
    if (response.status === 200) {
      this.accessToken = response.json.accessToken;
      this.user = response.json.user;
    }
    return response;
  }

  async withCsrf(method, urlPath, options = {}) {
    const token = await this.csrf(options.base);
    return this.request(method, urlPath, { ...options, headers: { ...(options.headers || {}), "x-csrf-token": token } });
  }
}

// ------------------------------------------------------------- test data
async function db() {
  const client = new Client({ connectionString: ENV.DATABASE_URL, ssl: { rejectUnauthorized: true } });
  await client.connect();
  return client;
}

async function setup() {
  const accounts = {
    admin: { role: "Admin" },
    instructor: { role: "Instructor" },
    instructor2: { role: "Instructor" },
    student: { role: "Student" },
    student2: { role: "Student" },
  };

  const client = await db();
  try {
    await client.query("BEGIN");
    for (const [key, account] of Object.entries(accounts)) {
      account.email = `e2e-${key}-${RUN}@example.test`;
      account.password = crypto.randomBytes(18).toString("base64url");
      const hash = await argon2.hash(account.password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
      const row = await client.query(
        `INSERT INTO users (full_name, email, password_hash, role, account_status, email_verified)
         VALUES ($1, $2, $3, $4, 'Active', true) RETURNING user_id`,
        [`E2E ${key} ${RUN}`, account.email, hash, account.role]
      );
      account.userId = row.rows[0].user_id;
      created.userIds.push(account.userId);
      created.emails.push(account.email);
    }

    const course = await client.query(
      "INSERT INTO courses (course_code, course_name, description) VALUES ($1, $2, $3) RETURNING course_id",
      [`E2E-${RUN}`, `E2E Test Course ${RUN}`, "Temporary end-to-end test data"]
    );
    created.courseId = course.rows[0].course_id;

    // Only "instructor" teaches the course; "instructor2" is the outsider.
    const assignment = await client.query(
      "INSERT INTO course_instructors (course_id, semester_id, instructor_id) VALUES ($1, $2, $3) RETURNING course_instructor_id",
      [created.courseId, SEMESTER_ID, accounts.instructor.userId]
    );
    created.assignmentIds.push(assignment.rows[0].course_instructor_id);

    await client.query(
      "INSERT INTO enrollments (student_id, course_id, semester_id) VALUES ($1, $2, $3)",
      [accounts.student.userId, created.courseId, SEMESTER_ID]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }

  return accounts;
}

async function cleanup() {
  const client = await db();
  const summary = {};
  try {
    await client.query("BEGIN");
    const surveys = (
      await client.query("SELECT survey_id FROM surveys WHERE course_instructor_id = ANY($1::int[])", [created.assignmentIds])
    ).rows.map((r) => r.survey_id);

    const run = async (label, sql, params) => {
      summary[label] = (await client.query(sql, params)).rowCount;
    };
    await run("feedback_answers", "DELETE FROM feedback_answers WHERE submission_id IN (SELECT submission_id FROM feedback_submissions WHERE survey_id = ANY($1::int[]))", [surveys]);
    await run("feedback_submissions", "DELETE FROM feedback_submissions WHERE survey_id = ANY($1::int[])", [surveys]);
    await run("feedback_idempotency", "DELETE FROM feedback_idempotency WHERE survey_id = ANY($1::int[])", [surveys]);
    await run("participation", "DELETE FROM participation WHERE survey_id = ANY($1::int[])", [surveys]);
    await run("questions", "DELETE FROM questions WHERE survey_id = ANY($1::int[])", [surveys]);
    await run("surveys", "DELETE FROM surveys WHERE survey_id = ANY($1::int[])", [surveys]);
    await run("enrollments", "DELETE FROM enrollments WHERE course_id = $1", [created.courseId]);
    await run("course_instructors", "DELETE FROM course_instructors WHERE course_instructor_id = ANY($1::int[])", [created.assignmentIds]);
    await run("courses", "DELETE FROM courses WHERE course_id = $1 AND course_code = $2", [created.courseId, `E2E-${RUN}`]);
    await run("auth_audit_logs", "DELETE FROM auth_audit_logs WHERE user_id = ANY($1::int[]) OR email = ANY($2::text[])", [created.userIds, created.emails]);
    await run("user_sessions", "DELETE FROM user_sessions WHERE user_id = ANY($1::int[])", [created.userIds]);
    await run("users", "DELETE FROM users WHERE user_id = ANY($1::int[]) AND email LIKE 'e2e-%@example.test'", [created.userIds]);
    await client.query("COMMIT");
    created.surveyIds = surveys.length ? surveys : created.surveyIds;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }

  // Local Floci objects created by this run.
  for (const surveyId of created.surveyIds) {
    for (const key of await listKeys(`feedback-events/survey-${surveyId}/`).catch(() => [])) {
      await awsl(["s3api", "delete-object", "--bucket", REPORTS_BUCKET, "--key", key]).catch(() => {});
    }
  }
  for (const reportId of created.reportIds) {
    await awsl(["s3api", "delete-object", "--bucket", REPORTS_BUCKET, "--key", `reports/${reportId}.csv`]).catch(() => {});
  }
  return summary;
}

// ----------------------------------------------------------------- tests
async function testAuthentication(accounts, sessions) {
  for (const key of ["admin", "instructor", "instructor2", "student", "student2"]) {
    const session = new Session(key);
    const response = await session.login(accounts[key].email, accounts[key].password);
    check("auth", `${key} logs in (${accounts[key].role})`, response.status === 200 && session.accessToken && session.user?.role === accounts[key].role, `status ${response.status}`);
    check("auth", `${key} receives an HttpOnly refresh cookie`, session.cookies.has("refreshToken"), "no refreshToken cookie");
    sessions[key] = session;
  }

  const [, payload] = sessions.student.accessToken.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  check("auth", "JWT carries subject, role and session id (HS256, audience)", claims.sub === String(accounts.student.userId) && claims.role === "Student" && claims.sid && claims.aud === "course-feedback-client", JSON.stringify(Object.keys(claims)));

  const wrong = await new Session("wrong").login(accounts.student.email, "not-the-password");
  check("auth", "wrong password is rejected", wrong.status === 401, `status ${wrong.status}`);

  const forged = new Session("forged");
  forged.accessToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.invalid";
  check("auth", "invalid token is rejected (401)", (await forged.request("GET", "/api/surveys")).status === 401);

  const expiredToken = backendRequire("jsonwebtoken").sign({ role: "Admin", sid: crypto.randomUUID() }, ENV.ACCESS_TOKEN_SECRET, {
    algorithm: "HS256", subject: String(accounts.admin.userId), issuer: "course-feedback-api", audience: "course-feedback-client", expiresIn: -10,
  });
  const expired = new Session("expired");
  expired.accessToken = expiredToken;
  check("auth", "expired token is rejected (401)", (await expired.request("GET", "/api/surveys")).status === 401);

  const roleChecks = [
    ["admin", "GET", "/api/surveys", 200],
    ["admin", "GET", "/api/admin/students", 200],
    ["admin", "GET", "/api/dashboard/stats", 200],
    ["student", "GET", "/api/surveys", 403],
    ["student", "GET", "/api/admin/students", 403],
    ["student", "GET", "/api/analytics/overview", 403],
    ["instructor", "GET", "/api/admin/students", 403],
    ["instructor", "GET", "/api/surveys", 403],
    ["instructor", "GET", "/api/student/surveys", 403],
    ["admin", "GET", "/api/student/surveys", 403],
    ["instructor", "GET", "/api/analytics/overview", 200],
    ["student", "GET", "/api/student/surveys", 200],
  ];
  for (const [who, method, urlPath, expected] of roleChecks) {
    const response = await sessions[who].request(method, urlPath);
    check("auth", `${who} ${method} ${urlPath} -> ${expected}`, response.status === expected, `got ${response.status}`);
  }

  const refreshed = await sessions.student.withCsrf("POST", "/api/auth/refresh", { auth: false });
  check("auth", "refresh rotates the session and issues a new access token", refreshed.status === 200 && refreshed.json?.accessToken, `status ${refreshed.status}`);
  if (refreshed.status === 200) sessions.student.accessToken = refreshed.json.accessToken;

  // Logout on a separate session so the main student session stays usable.
  const extra = new Session("student-logout");
  await extra.login(accounts.student.email, accounts.student.password);
  const tokenBeforeLogout = extra.accessToken;
  const refreshCookie = extra.cookies.get("refreshToken");
  const logout = await extra.withCsrf("POST", "/api/auth/logout");
  check("auth", "logout succeeds", logout.status === 200 || logout.status === 204, `status ${logout.status}`);
  const afterLogout = new Session("after-logout");
  afterLogout.accessToken = tokenBeforeLogout;
  check("auth", "access token of a logged-out session is rejected", (await afterLogout.request("GET", "/api/student/surveys")).status === 401);
  afterLogout.cookies.set("refreshToken", refreshCookie);
  const replay = await afterLogout.withCsrf("POST", "/api/auth/refresh", { auth: false });
  check("auth", "refresh token of a logged-out session is rejected", replay.status === 401 || replay.status === 403, `status ${replay.status}`);
}

function cairoDate(offsetDays = 0) {
  const now = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(now);
}

async function testSurveyManagement(accounts, sessions, state) {
  const base = {
    title: `E2E Survey ${RUN}`,
    description: "Temporary end-to-end test survey",
    course_id: created.courseId,
    semester_id: SEMESTER_ID,
    instructor_id: accounts.instructor.userId,
    opening_date: cairoDate(0),
    closing_date: cairoDate(5),
    status: "Draft",
    questions: [
      { question_text: "Rate the course overall", question_type: "Rating", is_required: true },
      { question_text: "What should be improved?", question_type: "Text", is_required: true },
    ],
  };

  const createdSurvey = await sessions.admin.request("POST", "/api/surveys", { body: base });
  const surveyId = createdSurvey.json?.data?.survey_id;
  check("survey", "admin creates a Draft survey with questions", createdSurvey.status === 201 && surveyId, `status ${createdSurvey.status} ${createdSurvey.json?.message || ""}`);
  if (!surveyId) throw new Error("Survey creation failed; later steps depend on it.");
  state.surveyId = surveyId;
  created.surveyIds.push(surveyId);

  const instructorCreate = await sessions.instructor.request("POST", "/api/surveys", { body: base });
  check("survey", "instructor cannot create surveys (403)", instructorCreate.status === 403, `got ${instructorCreate.status}`);

  const current = await sessions.admin.request("GET", `/api/surveys/${surveyId}/questions`);
  // GET /questions returns the survey with its questions.
  const questions = current.json?.data?.questions || [];
  const edited = await sessions.admin.request("PUT", `/api/surveys/${surveyId}`, {
    body: { ...base, title: `E2E Survey ${RUN} (edited)`, questions: questions.map((q) => ({ question_id: q.question_id, question_text: q.question_text, question_type: q.question_type, is_required: q.is_required })) },
  });
  check("survey", "admin edits the survey", edited.status === 200 && /edited/.test(edited.json?.data?.title || ""), `status ${edited.status} ${edited.json?.message || ""}`);

  const added = await sessions.admin.request("POST", `/api/surveys/${surveyId}/questions`, {
    body: { question_text: "How clear were the lectures?", question_type: "Rating", is_required: false },
  });
  const addedId = added.json?.data?.question_id;
  check("survey", "admin adds a question", added.status === 201 && addedId, `status ${added.status} ${added.json?.message || ""}`);

  const updated = await sessions.admin.request("PUT", `/api/surveys/${surveyId}/questions/${addedId}`, {
    body: { question_text: "How clear were the lectures and labs?", question_type: "Rating", is_required: false },
  });
  check("survey", "admin updates a question", updated.status === 200, `status ${updated.status} ${updated.json?.message || ""}`);

  const listed = await sessions.admin.request("GET", `/api/surveys/${surveyId}/questions`);
  state.questions = listed.json?.data?.questions || [];
  check("survey", "survey now has 3 questions", state.questions.length === 3, `got ${state.questions.length}`);

  await drainQueue("course-feedback-events-tap");
  const published = await sessions.admin.request("PATCH", `/api/surveys/${surveyId}/status`, { body: { status: "Published" } });
  check("survey", "admin publishes the survey", published.status === 200 && published.json?.data?.status === "Published", `status ${published.status} ${published.json?.message || ""}`);
  check("events", "SurveyManagementLambda reports the event as published", published.headers.get("x-survey-event-status") === "published", `header=${published.headers.get("x-survey-event-status")}`);

  const { event } = await waitForTapEvent((e) => e["detail-type"] === "SurveyPublished" && e.detail?.surveyId === surveyId);
  check("events", "SurveyPublished reached its EventBridge target (SQS)", event, "not received within 30 s");
  if (event) {
    check("events", "SurveyPublished source/detail are correct", event.source === "course-feedback.survey-management" && event.detail.status === "Published" && event.detail.courseId === created.courseId && event.detail.eventId, JSON.stringify(event.detail).slice(0, 200));
  }
}

async function testFeedback(accounts, sessions, state) {
  const { surveyId } = state;
  const available = await sessions.student.request("GET", "/api/student/surveys");
  const list = available.json?.data || [];
  check("feedback", "enrolled student sees the published survey", list.some((s) => Number(s.survey_id) === surveyId), `status ${available.status}, ${list.length} surveys`);

  const outsiderList = await sessions.student2.request("GET", "/api/student/surveys");
  check("feedback", "non-enrolled student does not see it", !(outsiderList.json?.data || []).some((s) => Number(s.survey_id) === surveyId));

  const detail = await sessions.student.request("GET", `/api/student/surveys/${surveyId}`);
  check("feedback", "student loads the survey questions", detail.status === 200, `status ${detail.status}`);

  const [rating, text, optional] = state.questions;
  const answers = [
    { question_id: rating.question_id, rating_value: 5 },
    { question_id: text.question_id, text_answer: "Great course, very clear and helpful. Email me at someone@example.com" },
    { question_id: optional.question_id, rating_value: 4 },
  ];

  const outsider = await sessions.student2.request("POST", "/api/feedback/submit", {
    body: { survey_id: surveyId, answers },
    headers: { "idempotency-key": `e2e-${RUN}-outsider` },
  });
  check("feedback", "non-enrolled student cannot submit (403)", outsider.status === 403 && outsider.json?.code === "STUDENT_NOT_ELIGIBLE", `status ${outsider.status} ${outsider.json?.code}`);

  await drainQueue("course-feedback-events-tap");
  const key = `e2e-${RUN}-first`;
  const submitted = await sessions.student.request("POST", "/api/feedback/submit", { body: { survey_id: surveyId, answers }, headers: { "idempotency-key": key } });
  check("feedback", "student submits anonymous feedback (eligibility via SurveyManagementLambda)", submitted.status === 201 || submitted.status === 200, `status ${submitted.status} ${submitted.json?.code || ""}`);
  check("feedback", "response carries an anonymous receipt and no internal IDs", submitted.json?.data?.receipt && !("submissionId" in (submitted.json?.data || {})), JSON.stringify(Object.keys(submitted.json?.data || {})));

  const replay = await sessions.student.request("POST", "/api/feedback/submit", { body: { survey_id: surveyId, answers }, headers: { "idempotency-key": key } });
  check("feedback", "idempotent replay is accepted without a second write", (replay.status === 200 || replay.status === 201) && replay.json?.data?.alreadyProcessed === true, `status ${replay.status}`);

  const duplicate = await sessions.student.request("POST", "/api/feedback/submit", { body: { survey_id: surveyId, answers }, headers: { "idempotency-key": `e2e-${RUN}-second` } });
  check("feedback", "second submission is rejected (409 ALREADY_SUBMITTED)", duplicate.status === 409 && duplicate.json?.code === "ALREADY_SUBMITTED", `status ${duplicate.status} ${duplicate.json?.code}`);

  const client = await db();
  try {
    await client.query("BEGIN READ ONLY");
    const counts = (await client.query(
      `SELECT (SELECT COUNT(*) FROM feedback_submissions WHERE survey_id = $1)::int AS submissions,
              (SELECT COUNT(*) FROM participation WHERE survey_id = $1)::int AS participation`,
      [surveyId]
    )).rows[0];
    check("feedback", "exactly one anonymous submission and one participation row", counts.submissions === 1 && counts.participation === 1, JSON.stringify(counts));
    const stored = (await client.query(
      "SELECT fa.text_answer FROM feedback_answers fa JOIN feedback_submissions fs ON fs.submission_id = fa.submission_id WHERE fs.survey_id = $1 AND fa.text_answer IS NOT NULL",
      [surveyId]
    )).rows[0]?.text_answer || "";
    check("feedback", "personal data in the comment was redacted before storage", !stored.includes("someone@example.com"), "email address stored");
    const columns = (await client.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('feedback_submissions','feedback_answers') AND column_name IN ('student_id','user_id','participation_id')"
    )).rows;
    check("feedback", "answer tables have no link to the student", columns.length === 0, JSON.stringify(columns));
    await client.query("ROLLBACK");
  } finally {
    await client.end();
  }

  const { event } = await waitForTapEvent((e) => e["detail-type"] === "FeedbackSubmitted" && e.detail?.surveyId === surveyId);
  check("events", "FeedbackSubmitted reached its EventBridge targets", event, "not received within 30 s");
  if (event) {
    const allowed = ["schemaVersion", "eventId", "eventType", "occurredAt", "surveyId", "answerCount", "sentimentSummary", "flaggedCommentCount"];
    check("events", "FeedbackSubmitted has the allowlisted fields only (no student identity)", Object.keys(event.detail).every((k) => allowed.includes(k)) && !JSON.stringify(event).includes(String(accounts.student.email)), JSON.stringify(Object.keys(event.detail)));
    check("events", "FeedbackSubmitted counts are correct", event.detail.answerCount === 3 && event.detail.sentimentSummary.Positive + event.detail.sentimentSummary.Neutral + event.detail.sentimentSummary.Negative === 1, JSON.stringify(event.detail));
    state.feedbackEvent = event;
  }
}

async function waitForKeys(prefix, expected, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let keys = [];
  while (Date.now() < deadline) {
    keys = await listKeys(prefix);
    if (keys.length >= expected) return keys;
    await sleep(1500);
  }
  return keys;
}

async function testEventProcessing(accounts, sessions, state) {
  const prefix = `feedback-events/survey-${state.surveyId}/`;
  const keys = await waitForKeys(prefix, 1);
  check("consumer", "AnalyticsReportingLambda consumed FeedbackSubmitted from SQS and stored it", keys.length === 1, `${keys.length} objects`);

  const summary = await sessions.instructor.request("GET", `/api/analytics/sentiment-summary?courseId=${created.courseId}`);
  const row = (summary.json?.data || []).find((r) => r.survey_id === state.surveyId);
  check("consumer", "analytics sentiment summary reflects the processed event", summary.status === 200 && row?.submissions === 1 && row?.answers === 3, `status ${summary.status} ${JSON.stringify(row)}`);

  if (state.feedbackEvent) {
    // Duplicate delivery: the same EventBridge envelope sent twice more.
    for (let i = 0; i < 2; i += 1) {
      await awsl(["sqs", "send-message", "--queue-url", queueUrl("feedback-events-queue"), "--message-body", JSON.stringify(state.feedbackEvent)]);
    }
    await sleep(8000);
    const after = await listKeys(prefix);
    const again = await sessions.instructor.request("GET", `/api/analytics/sentiment-summary?courseId=${created.courseId}`);
    const rowAgain = (again.json?.data || []).find((r) => r.survey_id === state.surveyId);
    check("consumer", "duplicate deliveries are not counted twice", after.length === 1 && rowAgain?.submissions === 1, `${after.length} objects, submissions=${rowAgain?.submissions}`);
  }

  // Poison message through the real path (EventBridge rule -> SQS): an event
  // that carries a student identifier must be rejected, retried, then DLQ'd.
  await drainQueue("feedback-events-dlq");
  await awsl(["sqs", "set-queue-attributes", "--queue-url", queueUrl("feedback-events-queue"), "--attributes", "VisibilityTimeout=2"]);
  try {
    const poison = {
      schemaVersion: "1.0", eventId: crypto.randomUUID(), eventType: "FeedbackSubmitted", occurredAt: new Date().toISOString(),
      surveyId: state.surveyId, answerCount: 1, sentimentSummary: { Positive: 0, Negative: 0, Neutral: 0 }, flaggedCommentCount: 0,
      studentId: 999999,
    };
    const entries = [{ Source: "course-feedback.anonymous-feedback", DetailType: "FeedbackSubmitted", Detail: JSON.stringify(poison), EventBusName: "course-feedback-events" }];
    const put = await awsl(["events", "put-events", "--entries", JSON.stringify(entries)]);
    check("dlq", "test event with a student identifier accepted by EventBridge", put.FailedEntryCount === 0, JSON.stringify(put));

    const deadline = Date.now() + 90000;
    let dead = [];
    while (Date.now() < deadline && !dead.length) {
      await sleep(3000);
      dead = (await drainQueue("feedback-events-dlq")).filter((m) => m.detail?.eventId === poison.eventId);
    }
    check("dlq", "message failing validation was retried and moved to feedback-events-dlq", dead.length === 1, "not in DLQ within 90 s");
    const stored = await listKeys(prefix);
    check("dlq", "the rejected event was never stored", stored.length === 1, `${stored.length} objects`);
  } finally {
    await awsl(["sqs", "set-queue-attributes", "--queue-url", queueUrl("feedback-events-queue"), "--attributes", "VisibilityTimeout=90"]);
  }
}

async function testAnalytics(accounts, sessions, state) {
  for (const urlPath of ["/api/analytics/overview", "/api/analytics/course-performance", "/api/analytics/feedback-trends", "/api/semester-comparison"]) {
    const response = await sessions.instructor.request("GET", urlPath);
    check("analytics", `instructor GET ${urlPath} -> 200`, response.status === 200 && response.json?.success === true, `status ${response.status} ${response.json?.message || ""}`);
  }

  const rates = await sessions.admin.request("GET", `/api/analytics/response-rates?courseId=${created.courseId}`);
  const row = (rates.json?.data || []).find((r) => r.survey_id === state.surveyId);
  check("analytics", "admin response rate for the test survey is 1 of 1 (100%)", row?.participated_students === 1 && row?.enrolled_students === 1 && row?.response_rate === 100, JSON.stringify(row));

  const outsiderView = await sessions.instructor2.request("GET", `/api/analytics/response-rates?courseId=${created.courseId}`);
  check("analytics", "another instructor sees none of this course's surveys", outsiderView.status === 200 && !(outsiderView.json?.data || []).some((r) => r.survey_id === state.surveyId), `status ${outsiderView.status}`);

  const semesters = await sessions.admin.request("GET", "/api/semester-comparison");
  check("analytics", "semester comparison returns semesters", semesters.status === 200 && Array.isArray(semesters.json?.data) && semesters.json.data.length > 0, `status ${semesters.status}`);

  check("analytics", "student cannot read analytics (403)", (await sessions.student.request("GET", "/api/semester-comparison")).status === 403);
  check("analytics", "unauthenticated request is rejected (401)", (await new Session("anon").request("GET", "/api/analytics/overview")).status === 401);
}

async function testReports(accounts, sessions, state) {
  const createdReport = await sessions.instructor.request("POST", "/api/analytics/reports", {
    body: { type: "response-rates", courseId: created.courseId, instructorId: accounts.instructor2.userId },
  });
  const report = createdReport.json?.data;
  check("reports", "instructor generates a server-side CSV report", createdReport.status === 201 && report?.reportId, `status ${createdReport.status} ${createdReport.json?.message || ""}`);
  if (!report?.reportId) return;
  created.reportIds.push(report.reportId);
  check("reports", "instructor report is forced to their own scope", report.scopeInstructorId === String(accounts.instructor.userId), `scope ${report.scopeInstructorId}`);

  const head = await awsl(["s3api", "head-object", "--bucket", REPORTS_BUCKET, "--key", `reports/${report.reportId}.csv`]);
  check("reports", "report object is stored in the Floci S3 bucket with scope metadata", head.Metadata?.["scope-instructor-id"] === String(accounts.instructor.userId), JSON.stringify(head.Metadata));

  const download = await fetch(report.downloadUrl, { signal: AbortSignal.timeout(30000) });
  const csv = await download.text();
  check("reports", "presigned URL downloads the CSV", download.status === 200 && csv.startsWith("survey_id,") && csv.includes(`E2E-${RUN}`), `status ${download.status}`);
  check("reports", "CSV holds aggregates only (no student identity)", !csv.includes(accounts.student.email) && !/student_id/.test(csv));

  const anonymous = await fetch(`${FLOCI_ENDPOINT}/${REPORTS_BUCKET}/reports/${report.reportId}.csv`, { signal: AbortSignal.timeout(30000) });
  check("reports", "unsigned S3 access to the report is denied", anonymous.status === 403, `status ${anonymous.status}`);
  const tampered = await fetch(report.downloadUrl.replace(report.reportId, crypto.randomUUID()), { signal: AbortSignal.timeout(30000) });
  check("reports", "a presigned URL cannot be reused for another object", tampered.status === 403, `status ${tampered.status}`);

  const adminDownload = await sessions.admin.request("GET", `/api/analytics/reports/${report.reportId}/download`);
  check("reports", "admin can download any report", adminDownload.status === 200 && adminDownload.json?.data?.downloadUrl, `status ${adminDownload.status}`);

  const otherInstructor = await sessions.instructor2.request("GET", `/api/analytics/reports/${report.reportId}/download`);
  check("reports", "another instructor cannot download it (404)", otherInstructor.status === 404, `status ${otherInstructor.status}`);
  check("reports", "student cannot use the report API (403)", (await sessions.student.request("GET", `/api/analytics/reports/${report.reportId}/download`)).status === 403);
  check("reports", "unauthenticated report download is rejected (401)", (await new Session("anon").request("GET", `/api/analytics/reports/${report.reportId}/download`)).status === 401);

  const invalid = await sessions.admin.request("POST", "/api/analytics/reports", { body: { type: "everything" } });
  check("reports", "unknown report type is rejected (400)", invalid.status === 400, `status ${invalid.status}`);
  const badFilter = await sessions.admin.request("POST", "/api/analytics/reports", { body: { type: "response-rates", courseId: "1; DROP TABLE" } });
  check("reports", "invalid filter is rejected (400)", badFilter.status === 400, `status ${badFilter.status}`);

  const sentiment = await sessions.admin.request("POST", "/api/analytics/reports", { body: { type: "sentiment-summary", courseId: created.courseId } });
  if (sentiment.json?.data?.reportId) created.reportIds.push(sentiment.json.data.reportId);
  const sentimentCsv = sentiment.json?.data?.downloadUrl ? await (await fetch(sentiment.json.data.downloadUrl)).text() : "";
  check("reports", "admin sentiment-summary report contains the processed event counts", sentiment.status === 201 && /,1,3,/.test(sentimentCsv), `status ${sentiment.status}`);
}

async function testCloseSurvey(accounts, sessions, state) {
  await drainQueue("course-feedback-events-tap");
  const closed = await sessions.admin.request("PATCH", `/api/surveys/${state.surveyId}/status`, { body: { status: "Closed" } });
  check("survey", "admin closes the survey", closed.status === 200 && closed.json?.data?.status === "Closed", `status ${closed.status}`);
  const { event } = await waitForTapEvent((e) => e["detail-type"] === "SurveyClosed" && e.detail?.surveyId === state.surveyId);
  check("events", "SurveyClosed reached its EventBridge target", event && event.detail.previousStatus === "Published", event ? JSON.stringify(event.detail).slice(0, 160) : "not received");

  const late = await sessions.student.request("GET", "/api/student/surveys");
  check("feedback", "closed survey is no longer offered to students", !(late.json?.data || []).some((s) => Number(s.survey_id) === state.surveyId));
}

async function testReminders() {
  const out = await awsl(["lambda", "invoke", "--function-name", "SurveyReminderLambda", "--cli-binary-format", "raw-in-base64-out", "--payload", "{}", path.join(require("os").tmpdir(), `reminder-${RUN}.json`)]).catch((e) => ({ error: e.message }));
  const file = path.join(require("os").tmpdir(), `reminder-${RUN}.json`);
  const summary = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  fs.rmSync(file, { force: true });
  check("reminders", "manual invocation runs in dry-run mode (no Brevo call)", !out.error && summary.dryRun === true && summary.failed === 0, JSON.stringify(summary).slice(0, 200));

  const config = await awsl(["lambda", "get-function-configuration", "--function-name", "SurveyReminderLambda"]);
  const vars = config.Environment?.Variables || {};
  check("reminders", "Lambda is configured with REMINDER_DRY_RUN=true and no Brevo key in its environment", vars.REMINDER_DRY_RUN === "true" && !("BREVO_API_KEY" in vars));

  const schedule = await awsl(["scheduler", "get-schedule", "--name", "survey-reminder-daily-1000-cairo"]);
  check("reminders", "daily schedule exists, targets SurveyReminderLambda, and is DISABLED", schedule.State === "DISABLED" && /function:SurveyReminderLambda$/.test(schedule.Target?.Arn || ""), `${schedule.State} ${schedule.Target?.Arn}`);

  // Scheduler -> Lambda: a temporary one-time schedule ~70 s ahead.
  const name = `e2e-reminder-once-${RUN}`;
  const at = new Date(Date.now() + 70000).toISOString().slice(0, 19);
  const since = Date.now();
  await awsl(["scheduler", "create-schedule", "--name", name, "--schedule-expression", `at(${at})`, "--flexible-time-window", "Mode=OFF",
    "--action-after-completion", "DELETE",
    "--target", JSON.stringify({ Arn: "arn:aws:lambda:us-east-1:000000000000:function:SurveyReminderLambda", RoleArn: "arn:aws:iam::000000000000:role/survey-reminder-scheduler-role", Input: "{}" })]);
  let invoked = false;
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline && !invoked) {
    await sleep(5000);
    const logs = await awsl(["logs", "filter-log-events", "--log-group-name", "/aws/lambda/SurveyReminderLambda", "--start-time", String(since)]).catch(() => ({ events: [] }));
    // Floci streams application output (no START/REPORT lines).
    invoked = (logs.events || []).some((e) => /\[survey-reminders\] run completed/.test(e.message));
  }
  await awsl(["scheduler", "delete-schedule", "--name", name]).catch(() => {});
  check("reminders", "EventBridge Scheduler invoked SurveyReminderLambda (one-time test schedule)", invoked, "no invocation logged within 150 s");
}

async function testFrontendProxy(accounts) {
  const base = process.env.E2E_FRONTEND_URL;
  if (!base) return;
  const page = await fetch(base, { signal: AbortSignal.timeout(30000) });
  check("frontend", "Vite dev server serves the React app", page.status === 200 && /<div id="root">/.test(await page.text()), `status ${page.status}`);
  const session = new Session("frontend-student");
  const login = await session.login(accounts.student.email, accounts.student.password, base);
  check("frontend", "login through the frontend origin (Vite proxy -> Floci API)", login.status === 200, `status ${login.status}`);
  const surveys = await session.request("GET", "/api/student/surveys", { base });
  check("frontend", "protected student API through the frontend origin", surveys.status === 200, `status ${surveys.status}`);
  const refreshed = await session.withCsrf("POST", "/api/auth/refresh", { auth: false, base });
  check("frontend", "session restore with first-party cookies (refresh)", refreshed.status === 200, `status ${refreshed.status}`);

  // Same calls as ExportReports "Generate on server" (services/reportService.js).
  const instructor = new Session("frontend-instructor");
  await instructor.login(accounts.instructor.email, accounts.instructor.password, base);
  const generated = await instructor.withCsrf("POST", "/api/analytics/reports", { base, body: { type: "course-performance", courseId: created.courseId } });
  const reportId = generated.json?.data?.reportId;
  if (reportId) created.reportIds.push(reportId);
  const file = reportId ? await fetch(generated.json.data.downloadUrl, { signal: AbortSignal.timeout(30000) }) : null;
  check("frontend", "server report generated through the frontend origin and downloadable from Floci S3", generated.status === 201 && file?.status === 200 && (await file.text()).includes(`E2E-${RUN}`), `status ${generated.status}`);
}

// ------------------------------------------------------------------ main
(async () => {
  console.log(`E2E run ${RUN} against ${API_URL} (Floci ${FLOCI_ENDPOINT})`);
  let accounts;
  const sessions = {};
  const state = {};
  let fatal = null;

  try {
    accounts = await setup();
    console.log(`Test data created: users ${created.userIds.join(",")} course ${created.courseId}`);
    const steps = [testAuthentication, testSurveyManagement, testFeedback, testEventProcessing, testAnalytics, testReports, testCloseSurvey, testReminders, testFrontendProxy];
    for (const step of steps) {
      try {
        await step(accounts, sessions, state);
      } catch (error) {
        record(false, step.name, "step crashed", error.message.slice(0, 300));
        if (step === testSurveyManagement) throw error;
      }
    }
  } catch (error) {
    fatal = error;
  } finally {
    try {
      const removed = await cleanup();
      console.log(`Cleanup: ${JSON.stringify(removed)}; S3 objects for surveys ${created.surveyIds.join(",") || "-"} and ${created.reportIds.length} reports removed`);
    } catch (error) {
      console.log(`CLEANUP FAILED: ${error.message} (run ID ${RUN}; rows are tagged e2e-*-${RUN}@example.test / E2E-${RUN})`);
      process.exitCode = 1;
    }
  }

  if (fatal) console.log(`FATAL: ${fatal.message}`);
  const failed = results.filter((r) => !r.ok).length;
  const byArea = {};
  for (const r of results) {
    byArea[r.area] = byArea[r.area] || { pass: 0, fail: 0 };
    byArea[r.area][r.ok ? "pass" : "fail"] += 1;
  }
  console.log(`\nSummary by area: ${JSON.stringify(byArea)}`);
  console.log(`Result: ${results.length - failed} passed, ${failed} failed`);
  if (failed || fatal) process.exitCode = 1;
})();
