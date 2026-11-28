// Lambda handler setting: shared/observability/entrypoints/analyticsReporting.handler
//
// Wraps the unchanged AnalyticsReportingLambda handler
// (analytics-reporting/lambda/handler.js): HTTP requests and the SQS
// FeedbackSubmitted consumer. Input and output are not modified.

const { withObservability } = require('../withObservability');

module.exports.handler = withObservability({
    functionName: 'AnalyticsReportingLambda',
    loadHandler: () => require('../../../analytics-reporting/lambda/handler').handler
});
