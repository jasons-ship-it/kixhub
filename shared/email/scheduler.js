// shared/email/scheduler.js
// Purpose:
// - Orchestrates "when" emails are evaluated and queued for sending.
// - Loads settings once per run.
// - Calls report builders to produce message descriptors.
// - Hands descriptors to the email engine.
//
// This file must NOT:
// - build email bodies
// - read reporting CSVs directly
// - implement rate limits
// - touch nodemailer

const fs = require("fs");
const path = require("path");

const { handleEmailDescriptor } = require("./email-engine");
const { buildCycleCountDailyEmail } = require("../reporting/cyclecount-daily-email");

/** Safe JSON loader for settings. */
function safeReadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Run one scheduler pass.
 * repoRoot should be the absolute path to C:\kixhub so paths stay stable.
 */
async function runEmailSchedulerOnce(repoRoot) {
  const settingsPath = path.join(repoRoot, "modules", "settings", "settings.json");
  const settings = safeReadJson(settingsPath, {});
  const seenKeys = new Set();

  const builders = [
    () => buildCycleCountDailyEmail(settings, repoRoot),
  ];

  for (const build of builders) {
    let descriptor = null;

    try {
      descriptor = build();
    } catch (e) {
      console.error(`[email-scheduler] Builder failed (${build.name}):`, e?.message || e);
      continue;
    }

    if (!descriptor) continue;

    // ✅ STEP 4 LIVES HERE
    if (seenKeys.has(descriptor.key)) {
      console.error(
        `[email-scheduler] Duplicate email key detected: ${descriptor.key}`
      );
      continue;
    }
    seenKeys.add(descriptor.key);

    try {
      const result = await handleEmailDescriptor(descriptor);
      if (result.sent) {
        console.log(`[email-scheduler] Sent: ${descriptor.key}`);
      } 
    } catch (e) {
      console.error(
        `[email-scheduler] Engine failed for ${descriptor.key}:`,
        e?.message || e
      );
    }
  }
}


/**
 * Start a recurring interval.
 * Keep interval modest (ex: 5 minutes) because engine enforces "once per day" anyway.
 */
function startEmailScheduler(repoRoot, intervalMs = 5 * 60 * 1000) {
  // Kick once on start
  runEmailSchedulerOnce(repoRoot).catch(err => {
    console.error("[email-scheduler] Initial run failed:", err?.message || err);
  });

  // Then loop
  setInterval(() => {
    runEmailSchedulerOnce(repoRoot).catch(err => {
      console.error("[email-scheduler] Scheduled run failed:", err?.message || err);
    });
  }, intervalMs);
}

module.exports = { runEmailSchedulerOnce, startEmailScheduler };
