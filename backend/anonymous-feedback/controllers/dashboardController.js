
const dashboardService = require("../services/dashboardService");
const logger = require("../utils/logger");

// Get recent submissions for the dashboard
async function getRecentSubmissions(req, res) {
  try {
    if (!req.user || !req.user.user_id) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const studentId = req.user.user_id;

    const submissions =
      await dashboardService.getRecentSubmissions(studentId);

    return res.status(200).json({
      success: true,
      count: submissions.length,
      data: submissions,
    });

  } catch (error) {
    logger.error("Error fetching recent submissions", { requestId: req.requestId, error: logger.serializeError(error) });

    return res.status(500).json({
      success: false,
      message: "Failed to fetch recent submissions",
    });
  }
}

// Get dashboard statistics
async function getDashboardStats(req, res) {
  try {
    if (!req.user || !req.user.user_id) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const studentId = req.user.user_id;

    const stats = await dashboardService.getDashboardStats(studentId);

    return res.status(200).json({
      success: true,
      data: stats,
    });

  } catch (error) {
    logger.error("Error fetching dashboard statistics", { requestId: req.requestId, error: logger.serializeError(error) });

    return res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard statistics",
    });
  }
}

module.exports = {
  getRecentSubmissions,
  getDashboardStats,
};
