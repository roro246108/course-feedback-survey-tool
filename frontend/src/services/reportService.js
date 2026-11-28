import { ANALYTICS_API_URL } from "../config/api.js";


export const SERVER_REPORT_TYPES = Object.freeze({
  courses: "course-performance",
  instructors: "instructor-performance",
  "response-rates": "response-rates",
  distribution: "rating-distribution",
  semesters: "semester-comparison",
});

async function readResponse(response, fallbackMessage) {
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The server returned an invalid response.");
  }
  if (!response.ok || !result?.success) {
    throw new Error(result?.message || fallbackMessage);
  }
  return result.data;
}

// filters: { courseId, semesterId, instructorId } with "all" meaning unset.
export async function generateServerReport(apiFetch, type, filters = {}) {
  const body = { type };
  for (const key of ["courseId", "semesterId", "instructorId"]) {
    const value = filters[key];
    if (value !== undefined && value !== null && value !== "" && value !== "all") {
      body[key] = Number(value);
    }
  }

  const response = await apiFetch(`${ANALYTICS_API_URL}/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return readResponse(response, "The report could not be generated.");
}

export async function getServerReportDownload(apiFetch, reportId) {
  const response = await apiFetch(
    `${ANALYTICS_API_URL}/reports/${encodeURIComponent(reportId)}/download`
  );
  return readResponse(response, "The report download could not be prepared.");
}
