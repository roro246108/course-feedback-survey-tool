// FeedbackSubmitted consumer for AnalyticsReportingLambda.
//
// Flow: AnonymousFeedbackLambda -> EventBridge (course-feedback-events)
//       -> rule feedback-submitted-to-analytics -> SQS feedback-events-queue
//       -> event source mapping -> this consumer.
//
// Each SQS message body is an EventBridge envelope whose `detail` is the
// event built by anonymous-feedback/integrations/eventPublisher.js.
//
// Guarantees:
//   * Validation: exact source, detail-type and an allowlist of detail keys.
//     Any extra key (for example a student identifier) rejects the event, so
//     identifying data can never be stored by analytics.
//   * Idempotency: each event is stored once under its random eventId with
//     a create-only write; an SQS redelivery or duplicate publish becomes a
//     no-op instead of a second count.
//   * Retries: failed messages are reported individually (ReportBatchItemFailures)
//     and redelivered by SQS; after maxReceiveCount they move to the DLQ.
//   * Logs carry messageId/eventId/surveyId and an error code only, never
//     the message body.
//
// Stored per event (and nothing else): answerCount, sentimentSummary,
// flaggedCommentCount. No timestamps, no submission or participation IDs.

const { getReportStorage } = require('../storage/reportStorage');

const EVENT_SOURCE = 'course-feedback.anonymous-feedback';
const DETAIL_TYPE = 'FeedbackSubmitted';
const SCHEMA_VERSION = '1.0';
const ALLOWED_DETAIL_KEYS = Object.freeze([
    'schemaVersion', 'eventId', 'eventType', 'occurredAt',
    'surveyId', 'answerCount', 'sentimentSummary', 'flaggedCommentCount',
]);
const SENTIMENT_KEYS = Object.freeze(['Positive', 'Negative', 'Neutral']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class EventValidationError extends Error {
    constructor(reason) {
        super(`Invalid FeedbackSubmitted event: ${reason}`);
        this.name = 'EventValidationError';
        this.code = 'EVENT_INVALID';
        this.reason = reason;
    }
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

const validateFeedbackSubmitted = (envelope) => {
    if (!envelope || typeof envelope !== 'object') throw new EventValidationError('NOT_AN_OBJECT');
    if (envelope.source !== EVENT_SOURCE) throw new EventValidationError('UNEXPECTED_SOURCE');
    if (envelope['detail-type'] !== DETAIL_TYPE) throw new EventValidationError('UNEXPECTED_DETAIL_TYPE');

    const detail = envelope.detail;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new EventValidationError('DETAIL_MISSING');

    const unexpected = Object.keys(detail).filter((key) => !ALLOWED_DETAIL_KEYS.includes(key));
    if (unexpected.length > 0) throw new EventValidationError('UNEXPECTED_FIELDS');

    if (detail.schemaVersion !== SCHEMA_VERSION) throw new EventValidationError('UNSUPPORTED_SCHEMA_VERSION');
    if (detail.eventType !== DETAIL_TYPE) throw new EventValidationError('EVENT_TYPE_MISMATCH');
    if (typeof detail.eventId !== 'string' || !UUID_PATTERN.test(detail.eventId)) throw new EventValidationError('EVENT_ID_INVALID');
    if (typeof detail.occurredAt !== 'string' || Number.isNaN(Date.parse(detail.occurredAt))) throw new EventValidationError('OCCURRED_AT_INVALID');
    if (!Number.isSafeInteger(detail.surveyId) || detail.surveyId <= 0) throw new EventValidationError('SURVEY_ID_INVALID');
    if (!isCount(detail.answerCount)) throw new EventValidationError('ANSWER_COUNT_INVALID');
    if (!isCount(detail.flaggedCommentCount)) throw new EventValidationError('FLAGGED_COUNT_INVALID');

    const sentiment = detail.sentimentSummary;
    if (!sentiment || typeof sentiment !== 'object' || Array.isArray(sentiment)) throw new EventValidationError('SENTIMENT_INVALID');
    if (Object.keys(sentiment).some((key) => !SENTIMENT_KEYS.includes(key))) throw new EventValidationError('SENTIMENT_INVALID');
    if (!SENTIMENT_KEYS.every((key) => isCount(sentiment[key]))) throw new EventValidationError('SENTIMENT_INVALID');

    return {
        eventId: detail.eventId.toLowerCase(),
        surveyId: detail.surveyId,
        record: {
            answerCount: detail.answerCount,
            sentimentSummary: {
                Positive: sentiment.Positive,
                Negative: sentiment.Negative,
                Neutral: sentiment.Neutral,
            },
            flaggedCommentCount: detail.flaggedCommentCount,
        },
    };
};

const eventKey = (surveyId, eventId) => `feedback-events/survey-${surveyId}/${eventId}.json`;

const log = (level, event, fields) => {
    const line = JSON.stringify({ event, ...fields });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.info(line);
};

// Returns 'stored' | 'duplicate'. Throws on invalid input or storage failure.
const processFeedbackSubmitted = async (envelope, { storage = getReportStorage() } = {}) => {
    const { eventId, surveyId, record } = validateFeedbackSubmitted(envelope);

    try {
        await storage.putIfAbsent(eventKey(surveyId, eventId), JSON.stringify(record), 'application/json');
        return { outcome: 'stored', eventId, surveyId };
    } catch (error) {
        if (error && error.code === 'ALREADY_EXISTS') {
            return { outcome: 'duplicate', eventId, surveyId };
        }
        throw error;
    }
};

const isSqsEvent = (event) =>
    Boolean(event && Array.isArray(event.Records) && event.Records.length > 0 &&
        event.Records.every((record) => record && record.eventSource === 'aws:sqs'));

// SQS batch handler. Requires FunctionResponseTypes: [ReportBatchItemFailures].
const handleSqsBatch = async (event, { storage } = {}) => {
    const batchItemFailures = [];
    const summary = { stored: 0, duplicate: 0, failed: 0 };

    for (const message of event.Records) {
        const messageId = message.messageId;
        let envelope;

        try {
            envelope = JSON.parse(message.body);
        } catch {
            summary.failed += 1;
            batchItemFailures.push({ itemIdentifier: messageId });
            log('error', 'analytics_event_rejected', { messageId, reason: 'BODY_NOT_JSON' });
            continue;
        }

        try {
            const result = await processFeedbackSubmitted(envelope, storage ? { storage } : undefined);
            summary[result.outcome] += 1;
            log('info', `analytics_event_${result.outcome}`, {
                messageId,
                eventId: result.eventId,
                surveyId: result.surveyId,
                receiveCount: Number(message.attributes?.ApproximateReceiveCount) || undefined,
            });
        } catch (error) {
            summary.failed += 1;
            batchItemFailures.push({ itemIdentifier: messageId });
            log('error', 'analytics_event_failed', {
                messageId,
                code: error.code || error.name,
                reason: error.reason,
                awsErrorName: error.awsErrorName,
                receiveCount: Number(message.attributes?.ApproximateReceiveCount) || undefined,
            });
        }
    }

    log('info', 'analytics_event_batch', summary);
    return { batchItemFailures };
};

// Sums stored events for the given surveys. Returns one row per survey.
const summarizeSentiment = async (surveyIds, { storage = getReportStorage() } = {}) => {
    const rows = [];

    for (const surveyId of surveyIds) {
        const totals = {
            survey_id: surveyId,
            submissions: 0,
            answers: 0,
            positive_comments: 0,
            negative_comments: 0,
            neutral_comments: 0,
            flagged_comments: 0,
        };

        for (const key of await storage.listKeys(`feedback-events/survey-${surveyId}/`)) {
            const record = JSON.parse(await storage.getText(key));
            totals.submissions += 1;
            totals.answers += record.answerCount;
            totals.positive_comments += record.sentimentSummary.Positive;
            totals.negative_comments += record.sentimentSummary.Negative;
            totals.neutral_comments += record.sentimentSummary.Neutral;
            totals.flagged_comments += record.flaggedCommentCount;
        }

        rows.push(totals);
    }

    return rows;
};

module.exports = {
    ALLOWED_DETAIL_KEYS,
    DETAIL_TYPE,
    EVENT_SOURCE,
    EventValidationError,
    eventKey,
    handleSqsBatch,
    isSqsEvent,
    processFeedbackSubmitted,
    summarizeSentiment,
    validateFeedbackSubmitted,
};
