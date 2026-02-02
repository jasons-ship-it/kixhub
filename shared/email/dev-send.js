/**
 * DEV EMAIL TRIGGER
 *
 * Purpose:
 * - Manually build and send ONE email immediately
 * - Bypass scheduler timing
 * - Surface full debug output
 *
 * This file is for local/dev use only.
 * If this ever feels “important”, delete it and rethink your life choices.
 */

const path = require("path");

// --- CONFIG --------------------------------------------------

// Absolute repo root (C:\kixhub)
const repoRoot = path.resolve(__dirname, "..", "..");

// Toggle behavior here
const FORCE_SEND = true;   // true = send no matter what
const DEBUG = true;        // true = verbose console output

// Pick ONE builder to test
const { buildCycleCountDailyEmail } =
  require("../reporting/cyclecount-daily-email");

// Engine entry
const { handleEmailDescriptor } =
  require("./email-engine");

// ------------------------------------------------------------

async function main() {
  console.log("=== DEV EMAIL SEND START ===");
  console.log("Repo root:", repoRoot);
  console.log("Force send:", FORCE_SEND);
  console.log("Debug:", DEBUG);
  console.log("");

  let descriptor;

  try {
    // Load settings inside the builder like production does
    const settingsPath = path.join(
      repoRoot,
      "modules",
      "settings",
      "settings.json"
    );

    const settings = require(settingsPath);

    descriptor = buildCycleCountDailyEmail(settings, repoRoot);
    descriptor.subject = `[DEV TEST] ${descriptor.subject}`;

  } catch (err) {
    console.error("[dev-send] Failed to build descriptor:");
    console.error(err);
    process.exit(1);
  }

  if (!descriptor) {
    console.warn("[dev-send] Builder returned null. Nothing to send.");
    process.exit(0);
  }

  if (DEBUG) {
    console.log("---- DESCRIPTOR ----");
    console.dir(descriptor, { depth: null });
    console.log("--------------------\n");
  }

  try {
    const result = await handleEmailDescriptor(descriptor, {
      forceSend: FORCE_SEND,
      debug: DEBUG,
    });

    console.log("---- ENGINE RESULT ----");
    console.dir(result, { depth: null });
    console.log("-----------------------");
  } catch (err) {
    console.error("[dev-send] Engine threw an error:");
    console.error(err);
    process.exit(1);
  }

  console.log("\n=== DEV EMAIL SEND END ===");
  process.exit(0);
}

main();
