#!/usr/bin/env node
// Read-only Neon PostgreSQL readiness check.
//
//   cd backend && npm run db:check
//
// Runs only catalog queries inside READ ONLY transactions. It never reads
// application rows, never writes, and prints no connection details or data.
// Checks: connectivity + TLS, every table the code uses, the columns added by
// migration 002, and (if ANALYTICS_DATABASE_URL is set) that analytics_readonly
// can read the analytics tables (migration 003).

const path = require("path");
const dotenv = require("dotenv");
const { Client } = require("pg");

dotenv.config({ path: path.resolve(__dirname, "../.env"), quiet: true });

const REQUIRED_TABLES = [
  "users", "user_sessions", "auth_audit_logs", "account_invitations",
  "email_verification_tokens", "password_reset_tokens",
  "courses", "semesters", "course_instructors", "enrollments",
  "surveys", "questions", "participation",
  "feedback_submissions", "feedback_answers", "feedback_idempotency",
];

// Columns the current code depends on (migration 002 adds the first two).
const REQUIRED_COLUMNS = [
  ["users", "personal_email"],
  ["account_invitations", "academic_email"],
  ["users", "account_status"],
  ["users", "email_verified"],
  ["user_sessions", "revoked_at"],
  ["participation", "student_id"],
  ["feedback_idempotency", "payload_hash"],
];

// Anonymity: answer tables must not hold a student identifier.
const ANONYMOUS_TABLES = ["feedback_submissions", "feedback_answers"];

const ANALYTICS_READS = [
  "SELECT 1 FROM surveys LIMIT 0",
  "SELECT 1 FROM feedback_answers LIMIT 0",
  "SELECT survey_id FROM participation LIMIT 0",
  "SELECT user_id, role, account_status, email_verified FROM users LIMIT 0",
  "SELECT session_id, user_id, expires_at, revoked_at FROM user_sessions LIMIT 0",
];

const results = [];
const record = (status, label, detail = "") => {
  results.push(status);
  process.stdout.write(`${status.padEnd(7)} ${label}${detail ? ` - ${detail}` : ""}\n`);
};

async function withReadOnlyClient(connectionString, fn) {
  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
  });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

async function checkMain(connectionString) {
  await withReadOnlyClient(connectionString, async (db) => {
    // Client-side check: pg_stat_ssl describes the pooler's own hop on Neon.
    const socket = db.connection && db.connection.stream;
    record(
      socket && socket.encrypted && socket.authorized ? "PASS" : "FAIL",
      "connection uses TLS with a verified certificate"
    );

    const tables = await db.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
    );
    const present = new Set(tables.rows.map((r) => r.table_name));
    const missingTables = REQUIRED_TABLES.filter((t) => !present.has(t));
    record(missingTables.length ? "FAIL" : "PASS", `${REQUIRED_TABLES.length} required tables`, missingTables.join(", "));

    const columns = await db.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'"
    );
    const columnSet = new Set(columns.rows.map((r) => `${r.table_name}.${r.column_name}`));
    const missingColumns = REQUIRED_COLUMNS.filter(([t, c]) => !columnSet.has(`${t}.${c}`)).map(([t, c]) => `${t}.${c}`);
    record(
      missingColumns.length ? "FAIL" : "PASS",
      "required columns (incl. migration 002)",
      missingColumns.length ? `missing ${missingColumns.join(", ")}` : ""
    );

    const leaking = ANONYMOUS_TABLES.filter((t) => columnSet.has(`${t}.student_id`) || columnSet.has(`${t}.user_id`));
    record(leaking.length ? "FAIL" : "PASS", "anonymous answer tables hold no student/user id", leaking.join(", "));

    const role = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'analytics_readonly'");
    record(role.rowCount ? "PASS" : "WARN", "role analytics_readonly exists", role.rowCount ? "" : "create it, then apply migration 003");
  });
}

async function checkAnalytics(connectionString) {
  let username;
  try {
    username = decodeURIComponent(new URL(connectionString).username);
  } catch {
    record("FAIL", "ANALYTICS_DATABASE_URL is a valid URL");
    return;
  }
  if (username !== "analytics_readonly") {
    record("FAIL", "ANALYTICS_DATABASE_URL uses analytics_readonly");
    return;
  }

  await withReadOnlyClient(connectionString, async (db) => {
    for (const sql of ANALYTICS_READS) {
      try {
        await db.query("SAVEPOINT s");
        await db.query(sql);
        await db.query("RELEASE SAVEPOINT s");
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT s");
        record("FAIL", "analytics_readonly grant", `${sql.split(" FROM ")[1].split(" ")[0]}: ${error.code}`);
        return;
      }
    }
    record("PASS", "analytics_readonly can read every analytics table (migration 003)");

    await db.query("SAVEPOINT s");
    const forbidden = await db
      .query("SELECT student_id FROM participation LIMIT 0")
      .then(() => false, () => true);
    await db.query("ROLLBACK TO SAVEPOINT s");
    record(forbidden ? "PASS" : "FAIL", "analytics_readonly cannot read participation.student_id");
  });

  // Privilege check, not just the read-only default: a READ WRITE
  // transaction with a statement that matches no row. PostgreSQL checks the
  // UPDATE privilege before execution, so 42501 proves the role cannot write.
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    await client.query("BEGIN READ WRITE");
    const outcome = await client
      .query("UPDATE surveys SET title = title WHERE false")
      .then(() => "allowed", (error) => error.code);
    record(outcome === "42501" ? "PASS" : "FAIL", "analytics_readonly has no UPDATE privilege", outcome === "42501" ? "" : `got ${outcome}`);
    await client.query("ROLLBACK");
    const fresh = await client.query("SHOW default_transaction_read_only");
    record(fresh.rows[0].default_transaction_read_only === "on" ? "PASS" : "FAIL", "analytics_readonly sessions default to read-only");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

async function main() {
  if (!process.env.DATABASE_URL) {
    record("BLOCKED", "DATABASE_URL is not set in backend/.env");
  } else {
    try {
      await checkMain(process.env.DATABASE_URL);
    } catch (error) {
      record("FAIL", "connect to DATABASE_URL", error.code || error.name);
    }
  }

  if (!process.env.ANALYTICS_DATABASE_URL) {
    record("BLOCKED", "ANALYTICS_DATABASE_URL is not set; analytics cannot be verified");
  } else {
    try {
      await checkAnalytics(process.env.ANALYTICS_DATABASE_URL);
    } catch (error) {
      record("FAIL", "connect to ANALYTICS_DATABASE_URL", error.code || error.name);
    }
  }

  process.exitCode = results.includes("FAIL") ? 1 : 0;
}

main();
