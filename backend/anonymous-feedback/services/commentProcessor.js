
// ======================================
// Comment processing for AnonymousFeedbackLambda
//
// Pipeline applied to every Text answer, in order:
//   1. sanitizeText()             - type/length checks, control-character
//                                   removal, markup neutralization
//   2. redactPersonalInformation() - rule-based PII redaction
//   3. analyzeSentiment()          - rule-based (keyword) sentiment
//   4. abuse flag                  - rule-based (keyword) abuse detection
//
// Everything here is deterministic and rule-based. There is no machine
// learning or AI model. The functions are isolated so that any stage can
// be replaced later without touching the submission flow.
// ======================================

const MAX_TEXT_ANSWER_LENGTH = 2000;

function createError(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

// ======================================
// Input Sanitization
// ======================================

// Control characters except TAB (\u0009) and LF (\u000A). CR is normalized
// to LF before this runs.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// Bidirectional embedding/override/isolate controls can visually disguise
// text ("Trojan Source"). Ordinary LRM/RLM and ZWJ/ZWNJ, which Arabic and
// emoji text use legitimately, are kept.
const BIDI_CONTROLS = /[‪-‮⁦-⁩]/g;

// Remove complete HTML comments and tags, then defuse any remaining
// tag-opening sequence ("<" directly followed by a letter, "/", "!" or "?")
// by inserting a space. Ordinary text such as "x < y", "<3" or "5/5" is
// unchanged. Comments are stored as plain text, never as HTML.
function neutralizeMarkup(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
    .replace(/<(?=[A-Za-z!/?])/g, "< ");
}

// HTML-escape a value for HTML output contexts outside React (for example
// an HTML e-mail or an HTML report). React already escapes text by
// default. This is not applied before storage: entity-encoding stored text
// would make React show "&#39;" for every apostrophe and would corrupt CSV
// exports.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeText(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw createError(
      "Text answer must be a string.",
      400,
      "INVALID_ANSWER_TYPE"
    );
  }

  const sanitized = neutralizeMarkup(
    value
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      .replace(CONTROL_CHARACTERS, "")
      .replace(BIDI_CONTROLS, "")
  ).trim();

  if (sanitized.length > MAX_TEXT_ANSWER_LENGTH) {
    throw createError(
      `Text answer cannot exceed ${MAX_TEXT_ANSWER_LENGTH} characters.`,
      400,
      "TEXT_ANSWER_TOO_LONG"
    );
  }

  return sanitized;
}

// ======================================
// PII Redaction
// ======================================

// These are rule-based patterns, not a complete PII detector.
// Names and other context-dependent personal details may not be detected.
function redactPersonalInformation(value) {
  if (typeof value !== "string") {
    return value;
  }

  // Redact recognized patterns only; preserve surrounding feedback verbatim.
  let redacted = value.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    "[REDACTED_EMAIL]"
  );

  // Normalize Arabic-Indic and Eastern Arabic-Indic numerals only in a
  // temporary matching copy. Their code points are one UTF-16 unit each, so
  // match offsets still address the original feedback correctly.
  const normalizeDigits = (text) => text.replace(/[٠-٩۰-۹]/g, (digit) => {
    const codePoint = digit.codePointAt(0);
    const start = codePoint >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(codePoint - start);
  });
  let normalizedDigits = normalizeDigits(redacted);

  const redactMatches = (source, normalized, pattern, replacement) => {
    const matches = [...normalized.matchAll(pattern)];

    for (const match of matches.reverse()) {
      source =
        source.slice(0, match.index) +
        replacement +
        source.slice(match.index + match[0].length);
    }

    return source;
  };

  // Egyptian mobile formats, including optional international/local prefixes.
  redacted = redactMatches(
    redacted,
    normalizedDigits,
    /(?<!\d)(?:\+?20|0020|0)?1[0125]\d{8}(?!\d)/g,
    "[REDACTED_PHONE]"
  );
  normalizedDigits = normalizeDigits(redacted);

  // A 14-digit Egyptian national-ID-shaped value. This is a pattern match,
  // not verification that the value is a valid issued national ID.
  redacted = redactMatches(
    redacted,
    normalizedDigits,
    /(?<!\d)\d{14}(?!\d)/g,
    "[REDACTED_ID]"
  );

  return redacted;
}

// ======================================
// Rule-based Sentiment and Abuse Detection
// ======================================

const POSITIVE_WORDS = [
  "good",
  "great",
  "excellent",
  "helpful",
  "amazing",
  "clear",
  "ممتاز",
  "ممتازة",
  "كويس",
  "جيد",
  "رائع",
  "مفيد",
  "مفيدة",
  "واضح",
  "حلو",
];

const NEGATIVE_WORDS = [
  "bad",
  "poor",
  "terrible",
  "awful",
  "confusing",
  "unhelpful",
  "مش كويس",
  "سيء",
  "وحش",
  "صعب",
  "غير مفيد",
  "مش واضح",
  "سيئ",
];

const ABUSIVE_WORDS = [
  "idiot",
  "stupid",
  "damn",
  "غبي",
  "حمار",
  "قذر",
];

function containsKeyword(text, keywords) {
  const normalizedText = text.toLowerCase();

  return keywords.some((word) => {
    const escapedWord = word.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );

    const pattern = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escapedWord}($|[^\\p{L}\\p{N}])`,
      "iu"
    );

    return pattern.test(normalizedText);
  });
}

function analyzeSentiment(text) {
  const positive = containsKeyword(text, POSITIVE_WORDS);
  const negative = containsKeyword(text, NEGATIVE_WORDS);

  if (positive && !negative) {
    return "Positive";
  }

  if (negative && !positive) {
    return "Negative";
  }

  return "Neutral";
}

function isAbusive(text) {
  return containsKeyword(text, ABUSIVE_WORDS);
}

// Redact first so that sentiment/abuse rules never see raw PII.
function processComment(value) {
  const redactedText = redactPersonalInformation(value);

  return {
    text: redactedText,
    sentiment: analyzeSentiment(redactedText),
    isAbusive: isAbusive(redactedText),
  };
}

module.exports = {
  MAX_TEXT_ANSWER_LENGTH,
  sanitizeText,
  neutralizeMarkup,
  escapeHtml,
  redactPersonalInformation,
  analyzeSentiment,
  isAbusive,
  processComment,
};
