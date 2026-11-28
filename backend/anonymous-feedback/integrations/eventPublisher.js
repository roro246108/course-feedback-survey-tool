
const crypto = require("crypto");
const EventEmitter = require("events");

const logger = require("../utils/logger");

// ======================================
// FeedbackSubmitted event publishing
//
// Two providers, selected with EVENT_PUBLISHER:
//
//   "local" (default)
//     LOCAL DEVELOPMENT ADAPTER. In-process EventEmitter. Nothing leaves
//     the process; subscribeToFeedbackSubmitted() is used by tests.
//
//   "eventbridge"
//     TARGET AWS INTEGRATION. PutEvents to EVENT_BUS_NAME with
//       Source      = "course-feedback.anonymous-feedback"
//       DetailType  = "FeedbackSubmitted"
//     Delivery to AWS has NOT been tested against a real event bus.
//
// The event detail is built from an explicit allowlist. No student ID,
// submission ID, participation ID, receipt or comment text can be added,
// even if the caller passes them.
// ======================================

const EVENT_SOURCE = "course-feedback.anonymous-feedback";
const EVENT_TYPE = "FeedbackSubmitted";
const SCHEMA_VERSION = "1.0";

const PROVIDERS = Object.freeze({
  LOCAL: "local",
  EVENTBRIDGE: "eventbridge",
});

const localEventBus = new EventEmitter();

function getProvider() {
  return String(process.env.EVENT_PUBLISHER || PROVIDERS.LOCAL)
    .trim()
    .toLowerCase();
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function buildFeedbackSubmittedEvent(
  eventData,
  { now = () => new Date(), randomUUID = crypto.randomUUID } = {}
) {
  if (!eventData || typeof eventData !== "object") {
    throw new Error("Invalid feedback event data.");
  }

  const { surveyId, answerCount, sentimentSummary, flaggedCommentCount } =
    eventData;

  if (!Number.isSafeInteger(surveyId) || surveyId <= 0) {
    throw new Error("Invalid feedback event data: surveyId.");
  }

  if (!isNonNegativeInteger(answerCount)) {
    throw new Error("Invalid feedback event data: answerCount.");
  }

  const summary = {
    Positive: sentimentSummary?.Positive ?? 0,
    Negative: sentimentSummary?.Negative ?? 0,
    Neutral: sentimentSummary?.Neutral ?? 0,
  };

  if (!Object.values(summary).every(isNonNegativeInteger)) {
    throw new Error("Invalid feedback event data: sentimentSummary.");
  }

  const flagged = flaggedCommentCount ?? 0;

  if (!isNonNegativeInteger(flagged)) {
    throw new Error("Invalid feedback event data: flaggedCommentCount.");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    // Random, single-use; lets AnalyticsReportingLambda deduplicate SQS
    // redeliveries. Not derived from, or stored with, any database row.
    eventId: randomUUID(),
    eventType: EVENT_TYPE,
    occurredAt: now().toISOString(),
    surveyId,
    answerCount,
    sentimentSummary: summary,
    flaggedCommentCount: flagged,
  };
}

// ======================================
// EventBridge adapter
// ======================================

function createEventBridgePublisher({ client, eventBusName, createPutEventsCommand }) {
  return async function publish(event) {
    if (!eventBusName) {
      const error = new Error("EVENT_BUS_NAME is not configured.");
      error.code = "EVENT_BUS_NOT_CONFIGURED";
      throw error;
    }

    const response = await client.send(
      createPutEventsCommand({
        Entries: [
          {
            EventBusName: eventBusName,
            Source: EVENT_SOURCE,
            DetailType: EVENT_TYPE,
            Detail: JSON.stringify(event),
          },
        ],
      })
    );

    // PutEvents reports per-entry failures in the response, not as an
    // exception, so the response must be checked explicitly.
    if (response?.FailedEntryCount > 0) {
      const entry = response.Entries?.[0] || {};
      const error = new Error("EventBridge rejected the event.");
      error.code = "EVENT_PUBLISH_REJECTED";
      error.eventBridgeErrorCode = entry.ErrorCode;
      throw error;
    }

    return { eventBridgeEventId: response?.Entries?.[0]?.EventId };
  };
}

let eventBridgePublish = null;

function getEventBridgePublish() {
  if (!eventBridgePublish) {
    // Loaded lazily so local development never needs AWS credentials.
    const {
      EventBridgeClient,
      PutEventsCommand,
    } = require("@aws-sdk/client-eventbridge");

    eventBridgePublish = createEventBridgePublisher({
      // SDK default retry strategy (3 attempts) handles throttling/5xx.
      client: new EventBridgeClient({}),
      eventBusName: process.env.EVENT_BUS_NAME,
      createPutEventsCommand: (input) => new PutEventsCommand(input),
    });
  }

  return eventBridgePublish;
}

// ======================================
// Public API
// ======================================

async function publishFeedbackSubmitted(eventData) {
  const event = buildFeedbackSubmittedEvent(eventData);
  const provider = getProvider();

  if (provider === PROVIDERS.EVENTBRIDGE) {
    await getEventBridgePublish()(event);
  } else if (provider === PROVIDERS.LOCAL) {
    localEventBus.emit(EVENT_TYPE, event);
  } else {
    const error = new Error("Unknown EVENT_PUBLISHER provider.");
    error.code = "EVENT_PUBLISHER_MISCONFIGURED";
    throw error;
  }

  logger.info("event.published", {
    eventType: EVENT_TYPE,
    eventId: event.eventId,
    provider,
    surveyId: event.surveyId,
  });

  return {
    published: true,
    eventType: EVENT_TYPE,
    eventId: event.eventId,
    provider,
  };
}

function subscribeToFeedbackSubmitted(listener) {
  if (typeof listener !== "function") {
    throw new Error("Event listener must be a function.");
  }

  localEventBus.on(EVENT_TYPE, listener);

  return () => {
    localEventBus.off(EVENT_TYPE, listener);
  };
}

module.exports = {
  EVENT_SOURCE,
  EVENT_TYPE,
  SCHEMA_VERSION,
  PROVIDERS,
  buildFeedbackSubmittedEvent,
  createEventBridgePublisher,
  publishFeedbackSubmitted,
  subscribeToFeedbackSubmitted,
  __testing: {
    setEventBridgePublish(publish) {
      eventBridgePublish = publish;
    },
    reset() {
      eventBridgePublish = null;
    },
  },
};
