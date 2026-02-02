// shared/infrastructure/email/email-engine.js
// Purpose:
// - Accept a validated message descriptor
// - Enforce send rules (once per day per key)
// - Send via nodemailer
// - Record send state in email-state.json
//
// This engine:
// - Does NOT build messages
// - Does NOT know about modules
// - Only enforces policy and delivery

const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

const { validateMessageDescriptor } = require("./message-descriptor");

// Where we store "last sent" per email key
const EMAIL_STATE_FILE = path.join(__dirname, "email-state.json");

/** Get YYYY-MM-DD in UTC for stable daily gating */
function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

/** Safe JSON read */
function safeReadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** Atomic-ish write */
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

/** Build nodemailer transport from env vars */
function createTransporterFromEnv() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    throw new Error(
      "SMTP env vars missing. Need SMTP_HOST, SMTP_USER, SMTP_PASS"
    );
  }

  return nodemailer.createTransport({
    host,
    port,
    secure: false,
    auth: { user, pass },
  });
}

/** Decide whether we're allowed to send today for this key */
function canSendToday(state, key) {
  const entry = state?.[key];
  if (!entry || !entry.lastSentDate) return true;
  return entry.lastSentDate !== todayUtc();
}

/** Mark that we sent today for this key */
function markSentToday(state, key) {
  state[key] = { lastSentDate: todayUtc() };
  return state;
}

/**
 * Main engine entry
 * Returns:
 *   { sent: true }
 *   { sent: false, reason }
 */
async function handleEmailDescriptor(descriptor) {
  
  
  validateMessageDescriptor(descriptor);

  // 2. Global disable
  if (!descriptor.enabled) {
    return { sent: false, reason: "disabled" };
  }

  // 3. Create transporter lazily
  const transporter = createTransporterFromEnv();
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;

  // 4. BYPASS SCHEDULE (supplies, manual ops, emergencies)
  if (descriptor.bypassSchedule === true) {
    await transporter.sendMail({
      from,
      to: descriptor.to.join(","),
      cc: descriptor.cc ? descriptor.cc.join(",") : undefined,
      bcc: descriptor.bcc ? descriptor.bcc.join(",") : undefined,
      subject: descriptor.subject,
      text: descriptor.text,
      attachments: descriptor.attachments || [],
    });

    return { sent: true, bypassedSchedule: true };
  }

  // 5. NORMAL DAILY GATING
  const state = safeReadJson(EMAIL_STATE_FILE, {});

  if (!canSendToday(state, descriptor.key)) {
    return { sent: false, reason: "already-sent-today" };
  }

  await transporter.sendMail({
    from,
    to: descriptor.to.join(","),
    cc: descriptor.cc ? descriptor.cc.join(",") : undefined,
    bcc: descriptor.bcc ? descriptor.bcc.join(",") : undefined,
    subject: descriptor.subject,
    text: descriptor.text,
    attachments: descriptor.attachments || [],
  });

  // 6. Persist send state
  markSentToday(state, descriptor.key);
  writeJsonAtomic(EMAIL_STATE_FILE, state);

  return { sent: true };
}

module.exports = { handleEmailDescriptor };
