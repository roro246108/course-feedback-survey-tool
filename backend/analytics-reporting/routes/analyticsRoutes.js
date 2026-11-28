
const express = require('express');
const router = express.Router();
<<<<<<< Updated upstream
const authenticateToken = require('../../shared/middleware/authenticateToken');
=======

// Session and user lookups go through the analytics_readonly connection and
// select only the columns authentication needs (same as semesterComparisonRoutes).
const authenticateToken = require('../../shared/middleware/authenticateToken')
    .createAuthenticateToken({
        db: require('../config/db'),
        sessionStore: require('../models/analyticsAuthModel'),
        userStore: require('../models/analyticsAuthModel'),
    });
>>>>>>> Stashed changes
const authorizeRole = require('../../shared/middleware/authorizeRole');

const {
    getOverview,
    getFeedbackTrends,
    getSemesterComparison,
    getCoursePerformance,
    getInstructorPerformance,
    getRecentFeedback,
    getRatingDistribution,
    getResponseRates
} = require('../controllers/analyticsController');

router.use(authenticateToken, authorizeRole('Admin', 'Instructor'));

// Overall Analytics
router.get('/overview', getOverview);

// Feedback Trends
router.get('/feedback-trends', getFeedbackTrends);

// Semester Comparison
router.get('/semester-comparison', getSemesterComparison);

// Course Performance
router.get('/course-performance', getCoursePerformance);

// Instructor Performance
router.get('/instructor-performance', getInstructorPerformance);

// Recent Feedback
router.get('/recent-feedback', getRecentFeedback);

// Rating Distribution (count of answers for each rating 1-5)
router.get('/rating-distribution', getRatingDistribution);

// Response Rates (enrolled vs. participated students per survey, counts only)
router.get('/response-rates', getResponseRates);

<<<<<<< Updated upstream
module.exports = router;
=======
// Event-driven sentiment summary and server-side CSV reports (S3)
const reportController = require('../controllers/reportController');
router.get('/sentiment-summary', reportController.getSentimentSummary);
router.post('/reports', reportController.createReport);
router.get('/reports/:reportId/download', reportController.downloadReport);

module.exports = router;
>>>>>>> Stashed changes
