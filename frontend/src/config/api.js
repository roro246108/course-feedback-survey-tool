// Single source of truth for backend URLs.
//
// VITE_API_URL is the origin that serves /api/*:
//   "" (empty)       -> same origin as the website. Used behind CloudFront
//                       (production) and with the Vite dev proxy (Floci), so
//                       the refresh-token and CSRF cookies stay first-party.
//   "https://host"   -> an explicit API origin.
//   unset            -> production build: same origin;
//                       dev server and tests: http://localhost:5000 (Express).
//
// import.meta.env is undefined when services run under plain Node (tests).

const LOCAL_EXPRESS_ORIGIN = "http://localhost:5000";

export const resolveApiOrigin = (configured, isProductionBuild = false) =>
  (configured === undefined || configured === null
    ? isProductionBuild
      ? ""
      : LOCAL_EXPRESS_ORIGIN
    : String(configured).trim()
  ).replace(/\/+$/, "");

export const API_ORIGIN = resolveApiOrigin(
  import.meta.env?.VITE_API_URL,
  import.meta.env?.PROD === true
);

// Base for every backend route, e.g. `${API_BASE_URL}/auth/login`.
export const API_BASE_URL = `${API_ORIGIN}/api`;

export const AUTH_API_URL = `${API_BASE_URL}/auth`;
export const ANALYTICS_API_URL = `${API_BASE_URL}/analytics`;
export const SEMESTER_COMPARISON_API_URL = `${API_BASE_URL}/semester-comparison`;
