// shared/reporting/cyclecount-daily-email.js
// Purpose:
// - Business logic for the cycle count daily email.
// - Reads reporting CSVs, summarizes, chooses attachments.
// - Produces a message descriptor object for the email engine to send.
//
// This file must NOT:
// - send emails
// - read/write email-state.json
// - touch nodemailer

const fs = require("fs");
const path = require("path");

/** 24h cutoff in ms for "recent activity" summaries */
function cutoff24hMs() {
  return Date.now() - 24 * 60 * 60 * 1000;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function safeReadText(filePath) {
  try {
    if (!fs.existsSync(filePath)) return "";
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/**
 * Simple CSV reader for "flat" CSVs (no embedded commas in quotes).
 * This matches your current style and keeps dependencies out.
 */
function readCsvRows(filePath) {
  const raw = safeReadText(filePath);
  if (!raw) return [];

  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];

  const headers = lines.shift().split(",").map(h => h.replace(/"/g, ""));

  return lines.map(line => {
    const cells = line.split(",").map(c => c.replace(/^"|"$/g, ""));
    const obj = {};
    headers.forEach((h, i) => (obj[h] = cells[i] ?? ""));
    return obj;
  });
}

/**
 * Cheap activity detector: looks for today's date at start of any row.
 * Works when your CSVs start with "YYYY-MM-DD..." in first column.
 */
function fileHasTodayRows(csvPath) {
  if (!fs.existsSync(csvPath)) return false;
  const today = todayUtc();
  const lines = safeReadText(csvPath).split(/\r?\n/);
  return lines.some(l => l.startsWith(today));
}

/**
 * Summary: CHANGES (last 24h)
 * Expected columns (based on your older file):
 * - TimestampUTC, SKU, Operator, DeltaComputed
 */
function summarizeChanges(changesCsvPath) {
  const rows = readCsvRows(changesCsvPath);

  const bySku = {};
  const byOperator = {};
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const r of rows) {
    if (!r.TimestampUTC) continue;
    if (Date.parse(r.TimestampUTC) < cutoff24hMs()) continue;

    const sku = r.SKU || "(blank)";
    const operator = r.Operator || "(unknown)";
    const delta = Number(r.DeltaComputed) || 0;

    if (delta > 0) totalAdded += delta;
    if (delta < 0) totalRemoved += Math.abs(delta);

    bySku[sku] = (bySku[sku] || 0) + delta;

    if (!byOperator[operator]) byOperator[operator] = { added: 0, removed: 0 };
    if (delta > 0) byOperator[operator].added += delta;
    if (delta < 0) byOperator[operator].removed += Math.abs(delta);
  }

  return { totalAdded, totalRemoved, bySku, byOperator };
}

function buildEmailTextSummary({ changesCsvPath }) {
  const date = todayUtc();
  const changes = summarizeChanges(changesCsvPath);

  const lines = [];
  lines.push("CYCLE COUNT DAILY SUMMARY");
  lines.push(`Date (UTC): ${date}`);
  lines.push("");

  lines.push(`Total units added:   ${changes.totalAdded}`);
  lines.push(`Total units removed: ${changes.totalRemoved}`);
  lines.push("");

  lines.push("CHANGES BY SKU:");
  const skuEntries = Object.entries(changes.bySku);
  if (!skuEntries.length) {
    lines.push("  (none)");
  } else {
    for (const [sku, delta] of skuEntries) {
      lines.push(`  ${sku}: ${delta > 0 ? "+" : ""}${delta}`);
    }
  }

  lines.push("");
  lines.push("CHANGES BY OPERATOR:");
  const opEntries = Object.entries(changes.byOperator);
  if (!opEntries.length) {
    lines.push("  (none)");
  } else {
    for (const [op, v] of opEntries) {
      lines.push(`  ${op}: +${v.added} / -${v.removed}`);
    }
  }

  lines.push("");
  lines.push("Detailed CSV files are attached (if enabled).");
  lines.push("This is an automated message.");

  return lines.join("\n");
}

/**
 * Build and return the message descriptor for cycle count daily.
 * Returns null if it should not send anything at all.
 *
 * Inputs:
 * - settings: object loaded from modules/settings/settings.json
 * - repoRoot: absolute path to C:\kixhub (pass from scheduler)
 */
function buildCycleCountDailyEmail(settings, repoRoot) {
  const emailCfg = settings?.email;
  if (!emailCfg?.enabled) return null;

  // These are in your current tree:
  // shared/reporting/cyclecount_actions.csv
  // shared/reporting/cyclecount_changes.csv
  // shared/reporting/cyclecount_flags.csv
  const reportingDir = path.join(repoRoot, "shared", "reporting");

  const ACTIONS_CSV = path.join(reportingDir, "cyclecount_actions.csv");
  const CHANGES_CSV = path.join(reportingDir, "cyclecount_changes.csv");
  const FLAGS_CSV = path.join(reportingDir, "cyclecount_flags.csv");

  // Detect activity. If nothing happened and config says "do not send", bail.
  const hasActivity =
    fileHasTodayRows(ACTIONS_CSV) ||
    fileHasTodayRows(CHANGES_CSV) ||
    fileHasTodayRows(FLAGS_CSV);

  const sendOnEmpty = emailCfg.sendOnZeroActivity !== false;
  if (!hasActivity && !sendOnEmpty) return null;

  // Attachments are optional per config and file existence.
  const attachments = [];

  if (emailCfg.attachCsv?.actions && fs.existsSync(ACTIONS_CSV)) {
    attachments.push({ filename: "cyclecount_actions.csv", path: ACTIONS_CSV });
  }

  if (emailCfg.attachCsv?.changes && fs.existsSync(CHANGES_CSV)) {
    attachments.push({ filename: "cyclecount_changes.csv", path: CHANGES_CSV });
  }

  if (emailCfg.attachCsv?.flags && fs.existsSync(FLAGS_CSV)) {
    attachments.push({ filename: "cyclecount_flags.csv", path: FLAGS_CSV });
  }

  const to = Array.isArray(emailCfg.to) ? emailCfg.to : [];

  return {
    key: "cyclecount-daily",
    enabled: true,
    to,
    subject: `Cycle Count Daily Summary - ${todayUtc()}`,
    text: buildEmailTextSummary({ changesCsvPath: CHANGES_CSV }),
    attachments,
    sendOnEmpty,
    meta: {
      module: "cycle-count",
      report: "daily-summary",
      hasActivity,
    },
  };
}

module.exports = { buildCycleCountDailyEmail };
