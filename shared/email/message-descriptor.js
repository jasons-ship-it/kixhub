// shared/infrastructure/email/message-descriptor.js
// Purpose:
// - Defines what an "email request" looks like (the message descriptor).
// - Validates the descriptor shape so the engine can stay dumb and reliable.
//
// This file must NOT:
// - read CSVs
// - send emails
// - touch nodemailer
// - contain module business logic

function isNonEmptyString(x) {
  return typeof x === "string" && x.trim().length > 0;
}

function isBool(x) {
  return typeof x === "boolean";
}

function isArrayOfStrings(arr) {
  return Array.isArray(arr) && arr.every(isNonEmptyString);
}

function validateAttachments(attachments) {
  if (attachments == null) return;

  if (!Array.isArray(attachments)) {
    throw new Error("message.attachments must be an array when provided");
  }

  for (const a of attachments) {
    if (!a || typeof a !== "object") {
      throw new Error("Each attachment must be an object { filename, path }");
    }
    if (!isNonEmptyString(a.filename)) {
      throw new Error("Each attachment must have a non-empty filename");
    }
    if (!isNonEmptyString(a.path)) {
      throw new Error("Each attachment must have a non-empty path");
    }
  }
}

/**
 * Validate a message descriptor.
 * Returns true if valid, otherwise throws an Error with a useful message.
 *
 * Required fields:
 * - key: string (unique identifier used for daily gating)
 * - enabled: boolean
 * - subject: string
 * - text: string
 * - to: array of email strings OR comma-separated string
 *
 * Optional fields:
 * - cc, bcc: array of email strings
 * - attachments: [{ filename, path }]
 * - sendOnEmpty: boolean
 * - bypassSchedule: boolean (skip once-per-day gating)
 * - meta: object (for logs/debugging only)
 */
function validateMessageDescriptor(msg) {
  if (!msg || typeof msg !== "object") {
    throw new Error("Email message must be an object");
  }

  if (!isNonEmptyString(msg.key)) {
    throw new Error("message.key is required and must be a non-empty string");
  }

  if (!isBool(msg.enabled)) {
    throw new Error("message.enabled is required and must be boolean");
  }

  if (!isNonEmptyString(msg.subject)) {
    throw new Error("message.subject is required and must be a non-empty string");
  }

  if (!isNonEmptyString(msg.text)) {
    throw new Error("message.text is required and must be a non-empty string");
  }

  // Accept "to" as array or comma-separated string
  if (typeof msg.to === "string") {
    const parts = msg.to
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);

    if (!parts.length) {
      throw new Error("message.to must contain at least one recipient");
    }

    msg.to = parts;
  }

  if (!isArrayOfStrings(msg.to)) {
    throw new Error(
      "message.to must be an array of email strings or a comma-separated string"
    );
  }

  if (msg.cc != null && !isArrayOfStrings(msg.cc)) {
    throw new Error("message.cc must be an array of email strings when provided");
  }

  if (msg.bcc != null && !isArrayOfStrings(msg.bcc)) {
    throw new Error("message.bcc must be an array of email strings when provided");
  }

  if (msg.sendOnEmpty != null && !isBool(msg.sendOnEmpty)) {
    throw new Error("message.sendOnEmpty must be boolean when provided");
  }

  if (msg.bypassSchedule != null && !isBool(msg.bypassSchedule)) {
    throw new Error("message.bypassSchedule must be boolean when provided");
  }

  if (msg.meta != null && typeof msg.meta !== "object") {
    throw new Error("message.meta must be an object when provided");
  }

  validateAttachments(msg.attachments);

  return true;
}

module.exports = { validateMessageDescriptor };
