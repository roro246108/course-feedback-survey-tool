
const express = require('express');
const router = express.Router();
<<<<<<< Updated upstream
=======
const authenticateToken = require('../../shared/middleware/authenticateToken')
    .createAuthenticateToken({
        db: require('../config/db'),
        sessionStore: require('../models/analyticsAuthModel'),
        userStore: require('../models/analyticsAuthModel'),
    });
const authorizeRole = require('../../shared/middleware/authorizeRole');
>>>>>>> Stashed changes

const semesterComparisonController = require('../controllers/semesterComparisonController');

router.get(
    '/',
    semesterComparisonController.getSemesterComparison
);

module.exports = router;
