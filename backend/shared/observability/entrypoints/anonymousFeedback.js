// Lambda handler setting: shared/observability/entrypoints/anonymousFeedback.handler
//
// Wraps the unchanged AnonymousFeedbackLambda handler
// (anonymous-feedback/lambda.js). Its own redacting logger and audit lines
// stay as they are; this layer adds the uniform invocation record. Feedback
// routes are marked anonymous: no caller identity or IP is ever recorded.

const { withObservability } = require('../withObservability');

module.exports.handler = withObservability({
    functionName: 'AnonymousFeedbackLambda',
    loadHandler: () => require('../../../anonymous-feedback/lambda').handler
});
