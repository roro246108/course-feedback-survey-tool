// Server-side CSV reports for AnalyticsReportingLambda.
//
// A report is generated from the existing analytics services (same queries
// as the dashboard endpoints), written once to the private reports bucket
// under reports/<reportId>.csv, and downloaded through a short-lived
// presigned URL. Reports contain aggregates only: no student identifier,
// no comment text, no participation record.
//
// Authorization (object metadata is the source of truth):
//   Admin       may download every report.
//   Instructor  may download only reports scoped to their own user ID;
//               reports they generate are always scoped to themselves.

const crypto = require('crypto');

const analyticsService = require('./analyticsService');
const semesterComparisonService = require('./semesterComparisonService');
const analyticsModel = require('../models/analyticsModel');
const { summarizeSentiment } = require('../events/feedbackEventConsumer');
const { getReportStorage } = require('../storage/reportStorage');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class ReportError extends Error {
    constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const sentimentReport = async (filters, { storage } = {}) => {
    const surveys = await analyticsModel.getSurveysInScope(filters);
    const totals = await summarizeSentiment(surveys.map((s) => s.survey_id), storage ? { storage } : undefined);
    const bySurvey = new Map(totals.map((row) => [row.survey_id, row]));

    return surveys.map((survey) => {
        const { survey_id: _ignored, ...counts } = bySurvey.get(survey.survey_id);
        return {
            survey_id: survey.survey_id,
            survey_title: survey.survey_title,
            status: survey.status,
            course_code: survey.course_code,
            course_name: survey.course_name,
            semester_name: survey.semester_name,
            academic_year: survey.academic_year,
            ...counts,
        };
    });
};

// type -> allowed filters (validated like the GET endpoints) and data source.
const REPORT_TYPES = Object.freeze({
    'course-performance': { filters: ['semesterId', 'instructorId'], fetch: (f) => analyticsService.getCoursePerformance(f) },
    'instructor-performance': { filters: ['semesterId', 'courseId'], fetch: (f) => analyticsService.getInstructorPerformance(f) },
    'response-rates': { filters: ['courseId', 'semesterId', 'instructorId'], fetch: (f) => analyticsService.getResponseRates(f) },
    'rating-distribution': { filters: ['courseId', 'semesterId', 'instructorId'], fetch: (f) => analyticsService.getRatingDistribution(f) },
    'semester-comparison': { filters: ['courseId', 'instructorId'], fetch: (f) => semesterComparisonService.getSemesterComparison(f) },
    'sentiment-summary': { filters: ['courseId', 'semesterId', 'instructorId'], fetch: sentimentReport },
});

// RFC 4180 CSV. Cells starting with = + - @ (or tab/CR) are prefixed with a
// quote so spreadsheet software never evaluates them as formulas.
const csvCell = (value) => {
    if (value === null || value === undefined) return '';
    let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const toCsv = (rows) => {
    if (!rows.length) {
        return 'message\r\nNo data for the selected filters.\r\n';
    }
    const columns = [];
    for (const row of rows) {
        for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    }
    const lines = [columns.map(csvCell).join(',')];
    for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(','));
    return `${lines.join('\r\n')}\r\n`;
};

const describeFilters = (filters) =>
    Object.entries(filters)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${value}`)
        .join(';') || 'none';

const createReport = async ({ user, type, filters, storage = getReportStorage(), now = () => new Date() }) => {
    const definition = REPORT_TYPES[type];
    if (!definition) {
        throw new ReportError(400, `type must be one of: ${Object.keys(REPORT_TYPES).join(', ')}.`, 'INVALID_REPORT_TYPE');
    }

    const rows = await definition.fetch(filters, { storage });
    const csv = toCsv(rows);
    const reportId = crypto.randomUUID();
    const createdAt = now().toISOString();
    const scopeInstructorId = filters.instructorId ? String(filters.instructorId) : 'all';

    try {
        await storage.putIfAbsent(`reports/${reportId}.csv`, csv, 'text/csv; charset=utf-8', {
            'report-type': type,
            'scope-instructor-id': scopeInstructorId,
            'created-by-user-id': String(user.userId),
            'created-by-role': user.role,
            'row-count': String(rows.length),
            filters: describeFilters(filters),
            'created-at': createdAt,
        });
    } catch (error) {
        throw new ReportError(502, 'The report could not be stored. Please try again.', error.code || 'STORAGE_WRITE_FAILED');
    }

    const link = await presign(storage, reportId, type, createdAt);
    return { reportId, type, rowCount: rows.length, filters, scopeInstructorId, createdAt, ...link };
};

const presign = async (storage, reportId, type, createdAt) => {
    const fileName = `${type}-${String(createdAt).slice(0, 10)}-${reportId.slice(0, 8)}.csv`;
    try {
        const { url, expiresInSeconds } = await storage.presignDownload(`reports/${reportId}.csv`, fileName);
        return { downloadUrl: url, expiresInSeconds };
    } catch (error) {
        throw new ReportError(502, 'A download link could not be created.', error.code || 'PRESIGN_FAILED');
    }
};

const canDownload = (user, metadata) =>
    user.role === 'Admin' ||
    (user.role === 'Instructor' && metadata['scope-instructor-id'] === String(user.userId));

const getReportDownload = async ({ user, reportId, storage = getReportStorage() }) => {
    if (typeof reportId !== 'string' || !UUID_PATTERN.test(reportId)) {
        throw new ReportError(400, 'reportId is not valid.', 'INVALID_REPORT_ID');
    }

    let info;
    try {
        info = await storage.head(`reports/${reportId}.csv`);
    } catch (error) {
        if (error.code === 'NOT_FOUND') throw new ReportError(404, 'Report not found.', 'REPORT_NOT_FOUND');
        throw new ReportError(502, 'Report storage is unavailable.', error.code || 'STORAGE_READ_FAILED');
    }

    // Same 404 for "not yours" and "missing": report IDs are not disclosed.
    if (!canDownload(user, info.metadata)) {
        throw new ReportError(404, 'Report not found.', 'REPORT_NOT_FOUND');
    }

    const link = await presign(storage, reportId, info.metadata['report-type'] || 'report', info.metadata['created-at'] || '');
    return {
        reportId,
        type: info.metadata['report-type'],
        rowCount: Number(info.metadata['row-count']),
        scopeInstructorId: info.metadata['scope-instructor-id'],
        ...link,
    };
};

module.exports = {
    REPORT_TYPES,
    ReportError,
    canDownload,
    createReport,
    getReportDownload,
    sentimentReport,
    toCsv,
};
