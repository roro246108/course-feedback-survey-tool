
const dashboardRoutes = require("./dashboardRoutes");
const feedbackRoutes = require("./feedbackRoutes");
const studentSurveyRoutes = require("./studentSurveyRoutes");

// Single source of truth for where Anonymous Feedback routes are mounted.
// Used by the local monolith (backend/server.js) and by the Lambda app
// (backend/anonymous-feedback/app.js), so both expose identical paths.
function registerAnonymousFeedbackRoutes(app) {
  // Dependency-free liveness check (no database or AWS calls).
  app.get("/api/feedback/health", (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      service: "anonymous-feedback",
    });
  });

  app.use("/api/feedback/dashboard", dashboardRoutes);
  app.use("/api/student", studentSurveyRoutes);
  app.use("/api", feedbackRoutes);

  return app;
}

module.exports = {
  registerAnonymousFeedbackRoutes,
};
