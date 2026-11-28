// Lambda handler setting: shared/observability/entrypoints/authentication.handler
//
// Wraps the unchanged AuthenticationLambda handler (authentication/lambda.js)
// with the shared observability layer. The original module is loaded on the
// first invocation; its input and output are not modified.

const { withObservability } = require('../withObservability');

module.exports.handler = withObservability({
    functionName: 'AuthenticationLambda',
    loadHandler: () => require('../../../authentication/lambda').handler
});
