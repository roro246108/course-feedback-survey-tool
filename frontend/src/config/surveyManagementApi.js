// Base URL for the Survey Management API (surveys, questions, lifecycle and
// the admin Survey Management dashboard).
//
// All routes normally share one origin (src/config/api.js). Set
// VITE_SURVEY_MANAGEMENT_API_URL only to send Survey Management calls to a
// different origin, for example https://<api-id>.execute-api.<region>.amazonaws.com

const trimTrailingSlashes = (value) => value.replace(/\/+$/, '');

const configuredOrigin = import.meta.env?.VITE_SURVEY_MANAGEMENT_API_URL;

export const resolveSurveyManagementApiBase = (
  defaultApiBaseUrl,
  origin = configuredOrigin
) =>
  origin && String(origin).trim()
    ? `${trimTrailingSlashes(String(origin).trim())}/api`
    : trimTrailingSlashes(defaultApiBaseUrl);
