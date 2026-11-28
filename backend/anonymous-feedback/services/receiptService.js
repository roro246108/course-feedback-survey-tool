
const crypto = require("crypto");

// ======================================
// Anonymous Submission Receipt
//
// receiptId = "AFR-" + first 64 bits of
//             HMAC-SHA256(key = raw Idempotency-Key,
//                         data = "anonymous-feedback-receipt:v1:<surveyId>")
//
// Properties:
// - Contains no student ID, submission ID, participation ID or timestamp.
// - Is never stored. The database keeps only SHA-256(Idempotency-Key) and a
//   payload HMAC, and neither of them can reproduce the receipt without
//   the raw key, which only the client keeps.
// - Is deterministic, so an idempotent replay returns the same receipt.
//
// Limitation (by design): because nothing maps a receipt to a stored row,
// the server cannot look a receipt up later. It is a confirmation code for
// the student, not a retrieval or proof-of-content token.
// ======================================

const RECEIPT_PREFIX = "AFR";
const RECEIPT_CONTEXT = "anonymous-feedback-receipt:v1:";

function createAnonymousReceipt(surveyId, idempotencyKey) {
  if (typeof idempotencyKey !== "string" || !idempotencyKey) {
    throw new Error("An idempotency key is required to issue a receipt.");
  }

  const digest = crypto
    .createHmac("sha256", idempotencyKey)
    .update(`${RECEIPT_CONTEXT}${surveyId}`)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();

  return {
    receiptId: `${RECEIPT_PREFIX}-${digest.match(/.{4}/g).join("-")}`,
    surveyId,
    status: "Recorded",
  };
}

const RECEIPT_ID_PATTERN = /^AFR-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;

module.exports = {
  createAnonymousReceipt,
  RECEIPT_ID_PATTERN,
};
