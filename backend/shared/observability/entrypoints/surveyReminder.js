// Lambda handler setting: shared/observability/entrypoints/surveyReminder.handler
//
// Wraps the unchanged SurveyReminderLambda handler
// (survey-reminders/lambdaHandler.js). Every run is recorded as a
// system "reminder.run" audit event with its numeric counters only
// (no e-mail addresses or student data).

const { withObservability } = require('../withObservability');

module.exports.handler = withObservability({
    functionName: 'SurveyReminderLambda',
    defaultTrigger: 'schedule',
    loadHandler: () => require('../../../survey-reminders/lambdaHandler').handler
});
