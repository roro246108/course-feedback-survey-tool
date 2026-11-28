// Lambda handler setting: shared/observability/entrypoints/surveyManagement.handler
//
// Wraps the unchanged SurveyManagementLambda handler
// (survey-management/lambda/surveyManagementLambda.js) with the shared
// observability layer. Input and output are not modified.

const { withObservability } = require('../withObservability');

module.exports.handler = withObservability({
    functionName: 'SurveyManagementLambda',
    loadHandler: () => require('../../../survey-management/lambda/surveyManagementLambda').handler
});
