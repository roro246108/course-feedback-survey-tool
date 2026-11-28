-- 003: least-privilege grants for the analytics_readonly role.
--
-- Run as the schema owner (neondb_owner). GRANT/REVOKE only: no table, row or
-- schema object is created, altered or deleted. Idempotent: running it again
-- leaves the same privileges.
--
-- Prerequisite: the role exists with LOGIN (Neon console -> Roles). Its
-- password is never stored in this file. AnalyticsReportingLambda refuses to
-- start with any other database user (backend/analytics-reporting/config/db.js).
--
-- Resulting access (exactly what the analytics queries use):
--   full SELECT    surveys, courses, semesters, course_instructors,
--                  feedback_submissions, feedback_answers
--                  (anonymous answer tables hold no student identifier)
--   column SELECT  participation(survey_id)            - response-rate COUNT
--                  enrollments(course_id, semester_id)  - enrolled COUNT
--                  users(user_id, full_name, role, account_status, email_verified)
--                  user_sessions(session_id, user_id, expires_at, revoked_at)
--                                                       - bearer-token checks
--   nothing else:  no student_id, e-mail, password hash, token, invitation,
--                  idempotency record or questions table; no write privilege.
--
-- Earlier ad-hoc grants gave this role table-level SELECT on participation,
-- enrollments and questions, which exposed participation.student_id. They are
-- revoked below and replaced by the column grants above.

BEGIN;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics_readonly') THEN
    RAISE EXCEPTION 'Role analytics_readonly does not exist; create it in the Neon console first.';
  END IF;
END
$check$;

-- Start from a clean slate on every table the role may touch.
REVOKE ALL PRIVILEGES ON TABLE
  public.surveys, public.courses, public.semesters, public.course_instructors,
  public.feedback_submissions, public.feedback_answers,
  public.participation, public.enrollments, public.questions,
  public.users, public.user_sessions
FROM analytics_readonly;

REVOKE ALL PRIVILEGES (student_id) ON TABLE public.participation FROM analytics_readonly;
REVOKE ALL PRIVILEGES (student_id) ON TABLE public.enrollments FROM analytics_readonly;

GRANT USAGE ON SCHEMA public TO analytics_readonly;

GRANT SELECT ON TABLE
  public.surveys,
  public.courses,
  public.semesters,
  public.course_instructors,
  public.feedback_submissions,
  public.feedback_answers
TO analytics_readonly;

GRANT SELECT (survey_id) ON TABLE public.participation TO analytics_readonly;
GRANT SELECT (course_id, semester_id) ON TABLE public.enrollments TO analytics_readonly;

GRANT SELECT (user_id, full_name, role, account_status, email_verified)
  ON TABLE public.users TO analytics_readonly;

GRANT SELECT (session_id, user_id, expires_at, revoked_at)
  ON TABLE public.user_sessions TO analytics_readonly;

-- Every session of this role is read-only, even if a future grant is too broad.
ALTER ROLE analytics_readonly SET default_transaction_read_only = on;

COMMIT;
