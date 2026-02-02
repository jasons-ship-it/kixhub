/**********************************************************************
 * settings.js
 *
 * PURPOSE
 * -------
 * Centralized settings + target-bin persistence layer.
 *
 * This file owns:
 * - Reading/writing settings.json
 * - Reading/writing target-bins.json
 *
 * This file does NOT:
 * - Render UI
 * - Validate business rules
 * - Know about modules
 *********************************************************************/

const fs = require("fs");
const path = require("path");

// ---------------- FILE PATHS ----------------

const SETTINGS_FILE = path.join(__dirname, "settings.json");
const TARGET_BINS_FILE = path.join(__dirname, "target-bins.json");

// ---------------- HELPERS ----------------

function safeReadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`Failed to read ${path.basename(file)}:`, err.message);
    return fallback;
  }
}

function safeWriteJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ---------------- SETTINGS ----------------

function loadSettings() {
  return safeReadJson(SETTINGS_FILE, {});
}

function saveSettings(settings) {
  safeWriteJson(SETTINGS_FILE, settings);
}

// ---------------- TARGET BINS ----------------

function loadTargetBins() {
  return safeReadJson(TARGET_BINS_FILE, []);
}

function saveTargetBins(bins) {
  if (!Array.isArray(bins)) {
    throw new Error("Target bins must be an array");
  }
  safeWriteJson(TARGET_BINS_FILE, bins);
}

// ---------------- EXPORTS ----------------

module.exports = {
  loadSettings,
  saveSettings,
  loadTargetBins,
  saveTargetBins
};