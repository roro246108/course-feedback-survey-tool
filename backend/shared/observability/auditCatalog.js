// Which HTTP operations produce an audit record, and under which name.
//
// anonymous: true  -> the record NEVER contains the caller (student identity
//                     must not be linkable to feedback).
// target           -> path parameter (by position in the match) recorded as
//                     the affected resource ID.
//
// Read-only Survey Management and dashboard requests are not audited; they
// still produce one lambda.invocation log line each.

const ENTRIES = [
    // Survey Management (Admin)
    ['POST', /^\/api\/surveys$/, 'survey.create', { resource: 'survey' }],
    ['PUT', /^\/api\/surveys\/(\d+)$/, 'survey.update', { resource: 'survey', target: 1 }],
    ['DELETE', /^\/api\/surveys\/(\d+)$/, 'survey.delete', { resource: 'survey', target: 1 }],
    ['PATCH', /^\/api\/surveys\/(\d+)\/status$/, 'survey.status.change', { resource: 'survey', target: 1 }],
    ['POST', /^\/api\/surveys\/(\d+)\/questions$/, 'survey.question.create', { resource: 'survey', target: 1 }],
    ['PUT', /^\/api\/surveys\/(\d+)\/questions\/reorder$/, 'survey.question.reorder', { resource: 'survey', target: 1 }],
    ['PUT', /^\/api\/surveys\/(\d+)\/questions\/(\d+)$/, 'survey.question.update', { resource: 'survey', target: 1 }],
    ['DELETE', /^\/api\/surveys\/(\d+)\/questions\/(\d+)$/, 'survey.question.delete', { resource: 'survey', target: 1 }],

    // Anonymous feedback (never record who submitted)
    ['POST', /^\/api\/feedback\/submit$/, 'feedback.submit', { resource: 'survey', anonymous: true }],
    ['POST', /^\/api\/surveys\/(\d+)\/responses$/, 'feedback.submit', { resource: 'survey', target: 1, anonymous: true }],

    // Authentication (request bodies, e-mails and tokens are never logged)
    ['POST', /^\/api\/auth\/login$/, 'auth.login', {}],
    ['POST', /^\/api\/auth\/logout$/, 'auth.logout', {}],
    ['POST', /^\/api\/auth\/refresh$/, 'auth.session.refresh', {}],
    ['POST', /^\/api\/auth\/verify-email$/, 'auth.email.verify', {}],
    ['POST', /^\/api\/auth\/resend-verification$/, 'auth.email.resend_verification', {}],
    ['POST', /^\/api\/auth\/accept-invitation$/, 'auth.invitation.accept', {}],
    ['POST', /^\/api\/auth\/forgot-password$/, 'auth.password.reset_request', {}],
    ['POST', /^\/api\/auth\/reset-password$/, 'auth.password.reset', {}],
    ['POST', /^\/api\/auth\/invitations$/, 'admin.invitation.create', { resource: 'invitation' }],

    // Admin user management
    ['PATCH', /^\/api\/admin\/students\/(\d+)$/, 'admin.student.update', { resource: 'student', target: 1 }],
    ['PATCH', /^\/api\/admin\/students\/(\d+)\/status$/, 'admin.student.status.change', { resource: 'student', target: 1 }],
    ['POST', /^\/api\/admin\/students\/(\d+)\/enrollments$/, 'admin.student.enrollment.create', { resource: 'student', target: 1 }],
    ['DELETE', /^\/api\/admin\/students\/(\d+)\/enrollments\/\d+\/\d+$/, 'admin.student.enrollment.delete', { resource: 'student', target: 1 }],
    ['POST', /^\/api\/admin\/instructors\/(\d+)\/course-assignments$/, 'admin.instructor.assignment.create', { resource: 'instructor', target: 1 }],
    ['DELETE', /^\/api\/admin\/instructors\/(\d+)\/course-assignments\/\d+\/\d+$/, 'admin.instructor.assignment.delete', { resource: 'instructor', target: 1 }],

    // Analytics & reporting
    ['POST', /^\/api\/analytics\/reports$/, 'analytics.report.generate', { resource: 'report' }],
    ['GET', /^\/api\/analytics\/reports\/([\w-]+)\/download$/, 'analytics.report.download', { resource: 'report', target: 1 }],
    ['GET', /^\/api\/analytics\/[\w-]+$/, 'analytics.query', { resource: 'analytics' }],
    ['GET', /^\/api\/semester-comparison$/, 'analytics.semester_comparison.query', { resource: 'analytics' }]
];

const findAuditEntry = (method, path) => {
    for (const [entryMethod, pattern, action, options] of ENTRIES) {
        if (entryMethod !== method) continue;
        const match = pattern.exec(path);
        if (match) {
            const targetId = options.target ? match[options.target] : undefined;
            return { action, ...options, targetId };
        }
    }
    return null;
};

// Paths are logged with numeric and UUID segments replaced, so log lines
// group by route and carry no IDs outside the audit fields.
const normalizeRoute = (path) =>
    String(path || '/')
        .split('?', 1)[0]
        .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/{uuid}')
        .replace(/\/\d+(?=\/|$)/g, '/{id}');

const isAnonymousRoute = (path) =>
    /^\/api\/(feedback|student)(\/|$)/.test(path) || /^\/api\/surveys\/\d+\/responses$/.test(path);

module.exports = { ENTRIES, findAuditEntry, isAnonymousRoute, normalizeRoute };
