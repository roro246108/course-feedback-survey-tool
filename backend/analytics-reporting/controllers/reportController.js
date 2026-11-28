// Report and sentiment endpoints (mounted under /api/analytics, after the
// router's authenticateToken + authorizeRole('Admin', 'Instructor')).
//
//   POST /api/analytics/reports                       { type, courseId?, semesterId?, instructorId? }
//   GET  /api/analytics/reports/:reportId/download    -> presigned URL
//   GET  /api/analytics/sentiment-summary             ?courseId&semesterId&instructorId

const { RequestError, getAuthorizedFilters } = require('./analyticsController');
const reportService = require('../services/reportService');

const respondError = (res, error, fallback) => {
    if (error instanceof RequestError || error instanceof reportService.ReportError) {
        return res.status(error.status).json({ success: false, message: error.message, ...(error.code ? { code: error.code } : {}) });
    }

    console.error(JSON.stringify({ event: 'analytics_report_error', errorName: error && error.name, errorCode: error && error.code }));
    return res.status(500).json({ success: false, message: fallback });
};

// The body is validated with the same rules as query filters.
const bodyAsQuery = (body) => {
    const query = {};
    for (const key of ['courseId', 'semesterId', 'instructorId']) {
        const value = body?.[key];
        if (value !== undefined && value !== null && value !== '') query[key] = String(value);
    }
    return query;
};

const createReport = async (req, res) => {
    try {
        const type = req.body?.type;
        const definition = reportService.REPORT_TYPES[type];
        if (!definition) {
            throw new reportService.ReportError(
                400,
                `type must be one of: ${Object.keys(reportService.REPORT_TYPES).join(', ')}.`,
                'INVALID_REPORT_TYPE'
            );
        }

        const filters = await getAuthorizedFilters({ query: bodyAsQuery(req.body), user: req.user }, definition.filters);
        const report = await reportService.createReport({ user: req.user, type, filters });

        res.set('Cache-Control', 'no-store');
        return res.status(201).json({ success: true, data: report });
    } catch (error) {
        return respondError(res, error, 'Failed to generate the report.');
    }
};

const downloadReport = async (req, res) => {
    try {
        const data = await reportService.getReportDownload({ user: req.user, reportId: req.params.reportId });
        res.set('Cache-Control', 'no-store');
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respondError(res, error, 'Failed to prepare the download.');
    }
};

const getSentimentSummary = async (req, res) => {
    try {
        const filters = await getAuthorizedFilters(req, ['courseId', 'semesterId', 'instructorId']);
        const data = await reportService.sentimentReport(filters);
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respondError(res, error, 'Failed to fetch the sentiment summary.');
    }
};

module.exports = { createReport, downloadReport, getSentimentSummary };
