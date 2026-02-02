/**********************************************************************
 * shared/infrastructure/bins.js
 *
 * PURPOSE
 * -------
 * Load and cache authoritative bin/location data from bins.csv
 *********************************************************************/

const fs = require("fs");
const path = require("path");

const BINS_CSV_PATH = path.join(__dirname, "bins.csv");

let binsCache = null;

function loadBins() {
  if (!fs.existsSync(BINS_CSV_PATH)) {
    throw new Error(`[INFRA] bins.csv not found at ${BINS_CSV_PATH}`);
  }

  const raw = fs.readFileSync(BINS_CSV_PATH, "utf8").trim();
  if (!raw) {
    throw new Error("[INFRA] bins.csv is empty");
  }

  const lines = raw.split(/\r?\n/);
  const headers = lines.shift().split(",");

  const rows = lines.map(line => {
    const values = line.split(",");
    const row = {};
    headers.forEach((h, i) => {
      row[h.trim()] = values[i]?.trim() ?? "";
    });
    return row;
  });

  binsCache = rows;

  
}

function getBins() {
  if (!binsCache) {
    throw new Error("[INFRA] Bins not loaded");
  }
  return binsCache;
}

module.exports = {
  loadBins,
  getBins
};