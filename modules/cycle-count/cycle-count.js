/**********************************************************************
 * ENVIRONMENT + CORE DEPENDENCIES
 *
 * Purpose:
 * - Load environment variables
 * - Pull in all runtime libraries required by the cycle count system
 *
 * Notes:
 * - dotenv allows secrets and config to live outside source control
 * - express is the HTTP server
 * - node-fetch is used for Cin7 API calls
 * - fs/path are used heavily for CSV + JSON persistence
 * - crypto is used later for idempotency / hashing
 **********************************************************************/


const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config({ quiet: true });


/**********************************************************************
 * EXTERNAL SYSTEM CONFIGURATION (Cin7 / DEAR)
 *
 * These values MUST come from environment variables.
 * They should never be hardcoded.
 *
 * CIN7_ACCOUNT_ID / CIN7_APP_KEY:
 * - Authentication headers for every Cin7 API call
 **********************************************************************/

const CIN7_ACCOUNT_ID = process.env.CIN7_ACCOUNT_ID;
const CIN7_APP_KEY = process.env.CIN7_APP_KEY;

if (!CIN7_ACCOUNT_ID || !CIN7_APP_KEY) {
	throw new Error("FATAL: Missing Cin7 credentials (CIN7_ACCOUNT_ID / CIN7_APP_KEY)");
}

/**********************************************************************
 * WAREHOUSE CONTEXT
 *
 * Used primarily for:
 * - Logging
 * - Reporting
 * - Human-readable identification
 *
 * Default is Nashville if not explicitly provided.
 **********************************************************************/

const WAREHOUSE_NAME = process.env.WAREHOUSE_NAME || "Ngroup Nashville";



/**********************************************************************
 * CIN7 API ENDPOINT DEFINITIONS
 *
 * These are centralized here so:
 * - URLs are not duplicated throughout logic
 * - Future API version changes are isolated
 *
 * STOCK_ADJUST_URL:
 * - Used to POST inventory adjustments
 *
 * PRODUCT_AVAIL_URL:
 * - Used to GET expected stock levels per bin
 *
 * PRODUCT_URL:
 * - Used for remediation (reactivating deprecated products)
 **********************************************************************/

const STOCK_ADJUST_URL =
  "https://inventory.dearsystems.com/ExternalApi/v2/StockAdjustment";

const PRODUCT_AVAIL_URL =
  "https://inventory.dearsystems.com/ExternalApi/v2/ref/productavailability";

const PRODUCT_URL =
  "https://inventory.dearsystems.com/ExternalApi/v2/product";



/**********************************************************************
 * LOCAL MASTER DATA FILES
 *
 * These files act as authoritative truth sources:
 * - Products CSV = SKU/UPC/cost master
 * - Rack file    = valid bin locations
 * - Target bins  = operational priority queue
 *
 * Note:
 * - In the new architecture, these will likely move to:
 *   shared/infrastructure/
 **********************************************************************/

const SHARED_INFRA_PATH = path.join(__dirname, "..", "..", "shared", "infrastructure");

const PRODUCTS_FILE = path.join(SHARED_INFRA_PATH, "Products_1-09-26.csv");
const RACK_FILE = path.join(SHARED_INFRA_PATH, "Warehouse Bins - Locations.csv");
const TARGET_BINS_FILE = path.join(__dirname, "..", "settings", "target-bins.json");

const SETTINGS_FILE = path.join(__dirname, "..", "settings", "settings.json");

function loadSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) return null;

  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch (e) {
    console.error("[SETTINGS_ERROR] Failed to parse settings.json:", e.message);
    return null;
  }
}


/**********************************************************************
 * AUDIT / LOG FILES
 *
 * These CSVs are append-only and form your forensic trail.
 * They are a major reason this tool is trustworthy.
 *
 * ACTIONS_CSV:
 * - Every count attempt (even failures)
 *
 * CHANGES_CSV:
 * - Successful inventory changes
 *
 * EXCEPTIONS_CSV:
 * - Errors, mismatches, Cin7 rejections
 *
 * FLAGS_CSV:
 * - Manual bin flags raised by operators
 **********************************************************************/

const REPORTING_PATH = path.join(__dirname, "..", "..", "shared", "reporting");

const ACTIONS_CSV    = path.join(REPORTING_PATH, "cyclecount_actions.csv");
const CHANGES_CSV    = path.join(REPORTING_PATH, "cyclecount_changes.csv");
const EXCEPTIONS_CSV = path.join(REPORTING_PATH, "cyclecount_exceptions.csv");
const FLAGS_CSV      = path.join(REPORTING_PATH, "cyclecount_flags.csv");


/**********************************************************************
 * IN-MEMORY RUNTIME STATE
 *
 * These structures are populated at boot and used for fast lookups.
 * They are NOT persisted directly.
 *
 * productBySku:
 * - SKU → product metadata
 *
 * productByUpc:
 * - UPC → product metadata
 *
 * validBins:
 * - Set of all legal bin locations
 **********************************************************************/

const productBySku = new Map(); // SKU -> { sku, upc, averageCost }
const productByUpc = new Map(); // UPC -> { sku, upc, averageCost }
const validBins = new Set();
const TARGET_BIN_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours


/**********************************************************************
 * GENERAL HELPER FUNCTIONS
 *
 * These functions:
 * - Normalize inputs
 * - Generate timestamps
 * - Handle CSV persistence
 * - Abstract Cin7 header creation
 *
 * They are intentionally small and reusable.
 **********************************************************************/

function nowUtcIso() {
  return new Date().toISOString();
}



/**********************************************************************
 * TARGET BIN QUEUE MANAGEMENT
 *
 * Purpose:
 * - If the currently-counted bin matches the HEAD of the target list,
 *   remove it once successfully completed.
 *
 * Important:
 * - This ONLY removes the head, never reorders the list.
 * - This preserves intentional sequencing.
 **********************************************************************/

/**********************************************************************
 * TARGET BIN QUEUE MANAGEMENT
 **********************************************************************/

function removeTargetBinIfEligible(binJustCounted) {
  try {
    if (!fs.existsSync(TARGET_BINS_FILE)) return;

    const data = JSON.parse(fs.readFileSync(TARGET_BINS_FILE, "utf8"));
    if (!Array.isArray(data.bins) || data.bins.length === 0) return;

    const now = Date.now();

    const idx = data.bins.findIndex(entry => {
      if (entry.bin !== binJustCounted) return false;
      const eligibleAt = Date.parse(entry.eligibleAt || 0);
      return eligibleAt && eligibleAt <= now;
    });

    if (idx === -1) return;

    data.bins.splice(idx, 1);

    fs.writeFileSync(
      TARGET_BINS_FILE,
      JSON.stringify({ bins: data.bins }, null, 2),
      "utf8"
    );

    console.log(`Target bin completed and removed: ${binJustCounted}`);
  } catch (err) {
    console.error("Failed to remove target bin:", err.message);
  }
}


/**********************************************************************
 * CIN7 REQUEST HEADERS
 *
 * Centralized so authentication logic is never duplicated.
 **********************************************************************/

function cin7Headers() {
  return {
    "Content-Type": "application/json",
    "api-auth-accountid": CIN7_ACCOUNT_ID,
    "api-auth-applicationkey": CIN7_APP_KEY
  };
}



/**********************************************************************
 * NORMALIZATION UTILITIES
 *
 * These enforce consistency across:
 * - Scanner input
 * - Manual input
 * - CSV data
 **********************************************************************/

function norm(s) {
  return String(s || "").trim();
}

function normUpper(s) {
  return norm(s).toUpperCase();
}

function normalizeBin(bin) {
  return normUpper(bin);
}

function normalizeSku(code) {
  return normUpper(code);
}

function normalizeUpc(code) {
  return norm(code); // UPCs remain numeric strings
}



/**********************************************************************
 * VALIDATION HELPERS
 *
 * Used to distinguish SKU vs UPC and reject garbage input early.
 **********************************************************************/

function isProbablyUpc(code) {
  const s = norm(code);
  return (
    /^\d{8}$/.test(s) ||
    /^\d{12}$/.test(s) ||
    /^\d{13}$/.test(s) ||
    /^\d{14}$/.test(s)
  );
}

function isValidSku(code) {
  const s = normUpper(code);
  return /^[A-Z0-9\-]{3,40}$/.test(s);
}


/**********************************************************************
 * TARGET BIN VARIANCE EVALUATION
 *
 * Purpose:
 * - Calculate totalExpected and totalDeltaAbs
 * - Decide whether a bin should be enqueued as a target
 *
 * This is the SINGLE source of truth for target-bin logic.
 **********************************************************************/
function evaluateTargetBinVariance({ bin, counts, expectedBySku }) {
  let totalExpected = 0;
  let totalDeltaAbs = 0;

  for (const row of counts) {
    const sku = normalizeSku(row.sku);
    const prev = expectedBySku.get(sku) || 0;
    const next = Number(row.quantity) || 0;

    totalExpected += prev;
    totalDeltaAbs += Math.abs(next - prev);
  }

  return { totalExpected, totalDeltaAbs };
}

/**********************************************************************
 * maybeAutoEnqueueTargetBin
 *
 * Purpose:
 * - SINGLE gatekeeper for adding bins to target-bins.json
 * - Used by:
 *   • startup scan
 *   • post-count re-evaluation
 *
 * Rules:
 * - Honors varianceMonitoring settings
 * - Never removes bins
 * - Only appends when thresholds are breached
 **********************************************************************/
function maybeAutoEnqueueTargetBin({
  bin,
  totalExpected,
  totalDeltaAbs,
  source = "AUTO"
}) {
  const settings = loadSettings();
  const vm = settings?.varianceMonitoring;
  if (!vm?.enabled) return;

  const { unitThreshold, minimumExpectedUnits } = vm;

  if (
    totalExpected < minimumExpectedUnits ||
    totalDeltaAbs < unitThreshold
  ) {
    return;
  }

  let data = { bins: [] };
  if (fs.existsSync(TARGET_BINS_FILE)) {
    data = JSON.parse(fs.readFileSync(TARGET_BINS_FILE, "utf8"));
  }

  // prevent duplicate active entries
  if (data.bins.some(b => b.bin === bin)) return;

  const now = Date.now();
  const eligibleAt = new Date(
    now + TARGET_BIN_COOLDOWN_MS
  ).toISOString();

  data.bins.push({
    bin,
    reason: `UNIT_VARIANCE_${totalDeltaAbs}`,
    addedAt: new Date(now).toISOString(),
    eligibleAt,
    source
  });

  fs.writeFileSync(
    TARGET_BINS_FILE,
    JSON.stringify(data, null, 2),
    "utf8"
  );

  console.log("[TARGET_BIN_ENQUEUED]", {
    bin,
    totalExpected,
    totalDeltaAbs,
    source
  });
}


/**********************************************************************
 * CSV WRITE UTILITIES
 *
 * appendCsvRow:
 * - Creates file with headers if missing
 * - Appends safely otherwise
 **********************************************************************/

function csvEscape(v) {
  const s = String(v ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

function appendCsvRow(filePath, headerLine, rowArray) {
  const line = rowArray.map(csvEscape).join(",") + "\n";
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, headerLine + "\n" + line, "utf8");
  } else {
    fs.appendFileSync(filePath, line, "utf8");
  }
}



/**********************************************************************
 * CSV PARSING + LOADING
 *
 * parseCsv:
 * - RFC4180-ish implementation
 * - Handles quotes, commas, newlines
 *
 * loadCsv:
 * - Converts CSV into array of objects keyed by headers
 **********************************************************************/

function parseCsv(raw) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      continue;
    }

    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }

    if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }

    if (ch === "\r") continue;

    cell += ch;
  }

  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

function loadCsv(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const table = parseCsv(raw);

  while (
    table.length &&
    table[table.length - 1].every(c => String(c ?? "").trim() === "")
  ) {
    table.pop();
  }

  if (!table.length) return [];

  const headers = table.shift().map(h => String(h ?? "").trim());

  return table
    .filter(r => r.some(c => String(c ?? "").trim() !== ""))
    .map(r => {
      const obj = {};
      headers.forEach((h, i) => {
        obj[h] = (r[i] ?? "").toString().trim();
      });
      return obj;
    });
}




/**********************************************************************
 * LOGGING & AUDIT TRAIL
 *
 * Purpose:
 * - Create a permanent, append-only forensic record of:
 *   - Every attempt
 *   - Every successful change
 *   - Every exception
 *   - Every manual flag
 *
 * Design philosophy:
 * - CSV is intentional: human-readable, diffable, portable
 * - These logs are the system of record when disputes happen
 *
 * This entire section is CORE and should NOT be removed.
 **********************************************************************/



/**********************************************************************
 * logAttempt
 *
 * Records:
 * - Every cycle count attempt, success or failure
 *
 * Used for:
 * - Operational visibility
 * - Cin7 error correlation
 * - “Who touched what, when, and how”
 **********************************************************************/

function logAttempt({
  attemptId,
  operator,
  bin,
  status,
  stage,
  message,
  cin7Status,
  cin7Body,
  linesSent
}) {
  const header =
    "TimestampUTC,AttemptID,Operator,Bin,Status,Stage,Message,Cin7Status,Cin7Body,LinesSent";

  appendCsvRow(ACTIONS_CSV, header, [
    nowUtcIso(),
    attemptId,
    operator,
    bin,
    status,
    stage,
    message || "",
    cin7Status || "",
    (cin7Body || "").slice(0, 2000), // defensive truncation
    linesSent ?? ""
  ]);
}



/**********************************************************************
 * logChange
 *
 * Records:
 * - Actual inventory deltas that were accepted by Cin7
 *
 * This is your:
 * - Financial trail
 * - Inventory movement justification
 *
 * Delta is calculated here so it is never ambiguous later.
 **********************************************************************/

function logChange({
  attemptId,
  operator,
  bin,
  sku,
  upc,
  previousQty,
  finalQty
}) {
  const header =
    "TimestampUTC,AttemptID,Operator,Bin,SKU,UPC,PreviousQty,FinalQty,Delta";

  const delta = Number(finalQty) - Number(previousQty);

  appendCsvRow(CHANGES_CSV, header, [
    nowUtcIso(),
    attemptId,
    operator,
    bin,
    sku,
    upc || "",
    previousQty,
    finalQty,
    delta
  ]);
}



/**********************************************************************
 * logException
 *
 * Records:
 * - Any failure condition worth investigation
 *
 * Includes:
 * - Validation errors
 * - Cin7 rejections
 * - Logical inconsistencies
 *
 * This is not noise. This is signal.
 **********************************************************************/

function logException({
  attemptId,
  operator,
  bin,
  code,
  reason,
  detail
}) {
  const header =
    "TimestampUTC,AttemptID,Operator,Bin,Code,Reason,Detail";

  appendCsvRow(EXCEPTIONS_CSV, header, [
    nowUtcIso(),
    attemptId,
    operator,
    bin,
    code || "",
    reason,
    detail || ""
  ]);
}



/**********************************************************************
 * logFlag
 *
 * Records:
 * - Operator-raised concerns that are NOT system errors
 *
 * Examples:
 * - Broken bin
 * - Mixed SKUs
 * - Physical obstruction
 *
 * Flags are intentionally lightweight.
 **********************************************************************/

function logFlag({ operator, bin, note }) {
  const header =
    "TimestampUTC,Operator,Bin,Note";

  appendCsvRow(FLAGS_CSV, header, [
    nowUtcIso(),
    operator || "",
    bin || "",
    note || ""
  ]);
}



/**********************************************************************
 * MASTER DATA LOADING
 *
 * These functions populate in-memory maps used everywhere else.
 *
 * Important:
 * - Fail fast
 * - Fail loud
 * - A broken master means a broken system
 **********************************************************************/



/**********************************************************************
 * loadProducts
 *
 * Loads:
 * - SKU → UPC → AverageCost mappings
 *
 * Validates:
 * - Required headers
 * - Duplicate SKUs
 * - Duplicate UPCs
 * - Missing or invalid costs
 *
 * This function is FATAL if it fails.
 **********************************************************************/

function loadProducts() {
  if (!fs.existsSync(PRODUCTS_FILE)) {
    throw new Error(`FATAL: Missing products CSV: ${PRODUCTS_FILE}`);
  }

  const rows = loadCsv(PRODUCTS_FILE);

  if (!rows.length) {
    throw new Error(`FATAL: Products CSV loaded 0 rows: ${PRODUCTS_FILE}`);
  }

  const required = ["ProductCode", "Barcode", "AverageCost"];
  const headers = Object.keys(rows[0]);

  for (const h of required) {
    if (!headers.includes(h)) {
      throw new Error(
        `FATAL: Products CSV missing required header "${h}". Found: ${headers.join(", ")}`
      );
    }
  }

  productBySku.clear();
  productByUpc.clear();

  let badCost = 0;
  let dupSku = 0;
  let dupUpc = 0;

  for (const row of rows) {
    const sku = normalizeSku(row.ProductCode);
    if (!sku) continue;

    let upc = normalizeUpc(row.Barcode)
      .replace(/\s+/g, "");

    // Defensive cleanup for upstream garbage like "12345.0"
    if (upc.includes(".")) upc = upc.split(".")[0];

    const avgNum = Number(String(row.AverageCost ?? "").trim());
    const averageCost = Number.isFinite(avgNum) ? avgNum : null;
    if (!averageCost || averageCost <= 0) badCost++;

    const product = { sku, upc, averageCost };

    if (productBySku.has(sku)) dupSku++;
    productBySku.set(sku, product);

    if (upc) {
      if (productByUpc.has(upc)) dupUpc++;
      productByUpc.set(upc, product);
    }
  }

  if (productBySku.size === 0) {
    throw new Error(
      `FATAL: Products CSV produced 0 SKUs after normalization`
    );
  }

  if (dupSku) console.warn(`[CATALOG] Duplicate SKUs encountered: ${dupSku}`);
  if (dupUpc) console.warn(`[CATALOG] Duplicate UPCs encountered: ${dupUpc}`);
  if (badCost) console.warn(`[CATALOG] Rows with invalid AverageCost: ${badCost}`);
}



/**********************************************************************
* loadBins
*
* Loads:
* - All valid bin identifiers from the rack layout CSV
*
* Behavior:
* - Treats ANY non-empty cell as a bin
* - Normalizes aggressively
*
* Missing or empty rack file is FATAL.
**********************************************************************/
function loadBins() {
	if (!fs.existsSync(RACK_FILE)) {
		throw new Error(`FATAL: Missing Warehouse Bins CSV: ${RACK_FILE}`);
	}


	const rows = loadCsv(RACK_FILE);


	validBins.clear();


	for (const row of rows) {
		for (const value of Object.values(row)) {
			if (typeof value === "string" && value.trim()) {
				validBins.add(normalizeBin(value));
			}
		}
	}


	if (validBins.size === 0) {
		throw new Error("FATAL: Rack file loaded but produced 0 bins");
	}


	
}



/**********************************************************************
 * resolveFromMaster
 *
 * Purpose:
 * - Given a raw scan or input:
 *   - Try SKU lookup
 *   - Fall back to UPC lookup
 *
 * Returns:
 * - { sku, upc, averageCost } or null
 **********************************************************************/

function resolveFromMaster(codeRaw) {
  const raw = norm(codeRaw);
  if (!raw) return null;

  const sku = normalizeSku(raw);
  if (productBySku.has(sku)) {
    return productBySku.get(sku);
  }

  const upc = normalizeUpc(raw);
  if (productByUpc.has(upc)) {
    return productByUpc.get(upc);
  }

  return null;
}



/**********************************************************************
 * CIN7 THROTTLE QUEUE
 *
 * Purpose:
 * - Enforce a single-lane request pipeline to Cin7
 * - Prevent API rate limit violations
 *
 * Characteristics:
 * - One request every ~1100ms
 * - ~54 calls per minute
 *
 * This is critical for stability.
 **********************************************************************/

const cin7Queue = [];
let cin7Busy = false;

function queueCin7(taskFn) {
  return new Promise((resolve, reject) => {
    cin7Queue.push({ taskFn, resolve, reject });
    drainCin7Queue();
  });
}

async function drainCin7Queue() {
  if (cin7Busy) return;
  cin7Busy = true;

  while (cin7Queue.length) {
    const { taskFn, resolve, reject } = cin7Queue.shift();
    try {
      const out = await taskFn();
      resolve(out);
    } catch (e) {
      reject(e);
    }
    await new Promise(r => setTimeout(r, 1100));
  }

  cin7Busy = false;
}

async function cin7Fetch(url, opts, timeoutMs = 30000) {
  return queueCin7(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    
    try {
      return await fetch(url, { ...opts, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  });
}



/**********************************************************************
 * CIN7 BIN STATE FETCH
 *
 * Purpose:
 * - Retrieve expected inventory for a specific bin
 *
 * Behavior:
 * - Pulls by Location, filters by Warehouse + Bin
 * - De-dupes by SKU
 *
 * Returns:
 * - Array of { sku, onHand }
 **********************************************************************/

async function fetchBinState(binNorm) {
  const url =
    PRODUCT_AVAIL_URL +
    `?Page=1&Limit=500&Location=${encodeURIComponent(binNorm)}`;

  const resp = await cin7Fetch(url, {
    method: "GET",
    headers: cin7Headers()
  });

  const text = await resp.text();

  if (!resp.ok) {
    const err = new Error(
      `Cin7 productavailability error ${resp.status}: ${text}`
    );
    err.status = resp.status;
    err.body = text;
    throw err;
  }

  const data = JSON.parse(text);

  const list = Array.isArray(data.ProductAvailabilityList)
    ? data.ProductAvailabilityList
    : [];

  const expected = list
    .filter(x => {
      const loc = String(x.Location || "").trim();
      const b = normalizeBin(x.Bin || "");
      return loc === WAREHOUSE_NAME && b === binNorm;
    })
    .map(x => ({
      sku: normalizeSku(x.SKU),
      onHand: Number(x.OnHand) || 0
    }));

  const bySku = new Map();
  for (const e of expected) {
    if (!bySku.has(e.sku)) bySku.set(e.sku, e);
  }

  return Array.from(bySku.values());
}












/**********************************************************************
 * CIN7 PRODUCT REMEDIATION
 *
 * Purpose:
 * - Recover from Cin7 rejecting stock adjustments due to
 *   products being marked Deprecated / Inactive
 *
 * Important:
 * - This function is NOT part of the normal happy path
 * - It exists purely to unblock operational failures
 *
 * Classification:
 * - CORE (but isolated)
 * - Should eventually live in a cin7/remediation module
 **********************************************************************/

async function activateProductBySku(sku) {
  // Cin7 allows product reactivation via PUT
  // This toggles Status → Active and nothing else
  const payload = {
    SKU: sku,
    Status: "Active"
  };

  const resp = await cin7Fetch(PRODUCT_URL, {
    method: "PUT",
    headers: cin7Headers(),
    body: JSON.stringify(payload)
  });

  const text = await resp.text();

  if (!resp.ok) {
    const err = new Error(`Cin7 activate failed ${resp.status}: ${text}`);
    err.status = resp.status;
    err.body = text;
    throw err;
  }

  return {
    ok: true,
    status: resp.status,
    body: text
  };
}



/**********************************************************************
 * CIN7 RESPONSE CLASSIFIERS
 *
 * Purpose:
 * - Convert brittle Cin7 error text into deterministic logic
 *
 * These helpers prevent string-matching chaos
 * from leaking into route handlers.
 **********************************************************************/

function isNoChangesRequired(bodyText, statusCode) {
  const lower = String(bodyText || "").toLowerCase();
  return (
    statusCode === 400 &&
    lower.includes("no need to create stock adjustment")
  );
}

function isDeprecatedRejection(bodyText) {
  const lower = String(bodyText || "").toLowerCase();
  return lower.includes("deprecated");
}









/**********************************************************************
 * PRODUCT RESOLUTION HANDLER
 **********************************************************************/
function resolveHandler(req, res) {
  const code = norm(req.body?.code);

  if (!code) {
    return res.status(400).json({
      ok: false,
      error: "Missing code"
    });
  }

  const product = resolveFromMaster(code);

  if (!product) {
    return res.json({
      ok: false,
      error: "NOT_IN_PRODUCTS"
    });
  }

  return res.json({
    ok: true,
    sku: product.sku,
    upc: product.upc || "",
    averageCost: product.averageCost ?? null
  });
}



/**********************************************************************
 * TARGET BIN – NEXT IN QUEUE HANDLER
 **********************************************************************/
function targetBinHandler(_req, res) {
  try {
    if (!fs.existsSync(TARGET_BINS_FILE)) {
      return res.json({ ok: true, bin: null });
    }

    const data = JSON.parse(fs.readFileSync(TARGET_BINS_FILE, "utf8"));
    const bins = Array.isArray(data.bins) ? data.bins : [];
    if (!bins.length) return res.json({ ok: true, bin: null });

    const now = Date.now();

    // Find FIRST eligible bin, in order
    for (const entry of bins) {
      const eligibleAt = Date.parse(entry.eligibleAt || 0);
      if (eligibleAt && eligibleAt <= now) {
        return res.json({
          ok: true,
          bin: entry.bin,
          reason: entry.reason || "",
          eligibleAt: entry.eligibleAt
        });
      }

      // Stop at first ineligible head
      break;
    }

    // Head exists but is cooling down
    return res.json({ ok: true, bin: null });

  } catch (err) {
    console.error("Target bin read error:", err.message);
    return res.json({ ok: true, bin: null });
  }
}



/**********************************************************************
 * TARGET BIN – FULL LIST (GET)
 **********************************************************************/
function targetBinsGetHandler(_req, res) {
  try {
    if (!fs.existsSync(TARGET_BINS_FILE)) {
      return res.json({ ok: true, bins: [] });
    }

    const data = JSON.parse(
      fs.readFileSync(TARGET_BINS_FILE, "utf8")
    );

    return res.json({
      ok: true,
      bins: Array.isArray(data.bins) ? data.bins : []
    });

  } catch (err) {
    console.error("Failed to read target bins:", err.message);
    return res.json({ ok: true, bins: [] });
  }
}

/**********************************************************************
 * TARGET BIN – FULL LIST (POST)
 **********************************************************************/
function targetBinsPostHandler(req, res) {
  try {
    const bins = Array.isArray(req.body?.bins)
      ? req.body.bins
      : [];

    fs.writeFileSync(
      TARGET_BINS_FILE,
      JSON.stringify({ bins }, null, 2),
      "utf8"
    );

    res.json({ ok: true });

  } catch (err) {
    console.error("Failed to save target bins:", err.message);
    res.status(500).json({ ok: false });
  }
}



/**********************************************************************
 * BIN STATE INSPECTION HANDLER
 **********************************************************************/
async function binStateHandler(req, res) {
  const bin = normalizeBin(req.query.bin);

  if (!bin) {
    return res.status(400).json({
      ok: false,
      error: "bin required"
    });
  }

  if (!validBins.has(bin)) {
    return res.status(400).json({
      ok: false,
      error: "ERROR_INVALID_BIN"
    });
  }

  try {
    const expected = await fetchBinState(bin);

    const rows = expected.map(e => {
      const p = productBySku.get(e.sku);
      return {
        sku: e.sku,
        upc: p?.upc || "",
        onHand: e.onHand
      };
    });

    return res.json({
      ok: true,
      bin,
      warehouse: WAREHOUSE_NAME,
      expected: rows
    });

  } catch (err) {
  console.error("[BIN_STATE_ERROR]", {
    bin,
    message: err.message,
    stack: err.stack,
    status: err.status,
    body: err.body
  });

  return res.status(err.status || 500).json({
    ok: false,
    error: err.status ? "ERROR_CIN7_UNAVAILABLE" : "ERROR_INTERNAL_SYSTEM",
    detail: err.message
  });
  }
}




/**********************************************************************
 * BIN FLAGGING HANDLER
 **********************************************************************/
function binFlagHandler(req, res) {
  const operator = norm(req.body?.operator);
  const bin = normalizeBin(req.body?.bin);
  const note = norm(req.body?.note);

  if (!operator || !bin) {
    return res.status(400).json({
      ok: false,
      error: "operator and bin required"
    });
  }

  if (!validBins.has(bin)) {
    return res.status(400).json({
      ok: false,
      error: "ERROR_INVALID_BIN"
    });
  }

  try {
    logFlag({ operator, bin, note });
    return res.json({ ok: true });

  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: "ERROR_INTERNAL_SYSTEM"
    });
  }
}





/**********************************************************************
 * BIN COUNT SUBMISSION
 *
 * Endpoint:
 * - POST /api/bin-count
 *
 * Payload:
 * {
 *   operator: "Jason",
 *   bin: "SR-AF-22-A1",
 *   effectiveDateUtc: "2026-01-07T00:00:00Z",
 *   counts: [
 *     { sku, upc, quantity },
 *     ...
 *   ]
 * }
 *
 * Purpose:
 * - Accept authoritative bin truth from the warehouse
 * - Validate against master data
 * - Compare against Cin7 expected state
 * - Apply inventory adjustment if required
 * - Produce a complete forensic audit trail
 *
 * This is the CORE transactional endpoint.
 * Any change here must be treated as a breaking change.
 **********************************************************************/

async function binCountHandler(req, res) {
	
  /********************************************************************
   * ATTEMPT INITIALIZATION
   *
   * attemptId:
   * - Unique identifier for this submission
   * - Used to correlate logs across all CSVs
   ********************************************************************/

  const attemptId = crypto.randomUUID();



  /********************************************************************
   * PAYLOAD NORMALIZATION
   *
   * All incoming values are normalized immediately to:
   * - Prevent downstream ambiguity
   * - Ensure consistent logging
   ********************************************************************/

  const operator = norm(req.body?.operator);
  const bin = normalizeBin(req.body?.bin);
  const effectiveDateUtc = norm(req.body?.effectiveDateUtc) || nowUtcIso();
  const counts = Array.isArray(req.body?.counts) ? req.body.counts : null;



  /********************************************************************
   * BASIC PAYLOAD VALIDATION
   *
   * Rejects malformed requests before any system state is touched.
   ********************************************************************/

  if (!operator || !bin || !counts) {
    logAttempt({
      attemptId,
      operator: operator || "",
      bin: bin || "",
      status: "FAILED",
      stage: "VALIDATION",
      message: "Invalid payload"
    });

    return res.status(400).json({
      ok: false,
      attemptId,
      error: "ERROR_INTERNAL_SYSTEM"
    });
  }



  /********************************************************************
   * BIN VALIDATION
   *
   * Ensures the bin exists in the rack master.
   ********************************************************************/

  if (!validBins.has(bin)) {
    logAttempt({
      attemptId,
      operator,
      bin,
      status: "FAILED",
      stage: "VALIDATION",
      message: "Invalid bin"
    });

    return res.status(400).json({
      ok: false,
      attemptId,
      error: "ERROR_INVALID_BIN"
    });
  }



  /********************************************************************
   * MASTER PRODUCT ENFORCEMENT
   *
   * Every submitted line must:
   * - Have a valid SKU
   * - Exist in the master product catalog
   * - Match UPC (if provided)
   * - Have a valid quantity
   * - Have a valid average cost
   *
   * This section intentionally FAILS FAST.
   ********************************************************************/

  for (const row of counts) {
    const sku = normalizeSku(row?.sku);
    const upc = norm(row?.upc || "");
    const qty = Number(row?.quantity);

    if (!sku || !isValidSku(sku)) {
      logException({
        attemptId,
        operator,
        bin,
        code: row?.sku,
        reason: "INVALID_SKU",
        detail: ""
      });
      return res.status(400).json({ ok: false, attemptId, error: "ERROR_INTERNAL_SYSTEM" });
    }

    const master = productBySku.get(sku);
    if (!master) {
      logException({
        attemptId,
        operator,
        bin,
        code: sku,
        reason: "NOT_IN_PRODUCTS",
        detail: ""
      });
      return res.status(400).json({ ok: false, attemptId, error: "ERROR_INTERNAL_SYSTEM" });
    }

    if (upc && master.upc && upc !== master.upc) {
      logException({
        attemptId,
        operator,
        bin,
        code: sku,
        reason: "UPC_SKU_MISMATCH",
        detail: `ProvidedUPC=${upc} MasterUPC=${master.upc}`
      });
      return res.status(400).json({ ok: false, attemptId, error: "ERROR_INTERNAL_SYSTEM" });
    }

    if (!Number.isFinite(qty) || qty < 0) {
      logException({
        attemptId,
        operator,
        bin,
        code: sku,
        reason: "INVALID_QTY",
        detail: String(row?.quantity)
      });
      return res.status(400).json({ ok: false, attemptId, error: "ERROR_INTERNAL_SYSTEM" });
    }

    if (!master.averageCost || master.averageCost <= 0) {
      logException({
        attemptId,
        operator,
        bin,
        code: sku,
        reason: "MISSING_AVERAGE_COST",
        detail: ""
      });
      return res.status(400).json({ ok: false, attemptId, error: "ERROR_INTERNAL_SYSTEM" });
    }
  }



  /********************************************************************
   * FETCH EXPECTED BIN STATE
   *
   * Retrieves current Cin7 quantities for delta comparison
   * and audit visibility.
   ********************************************************************/

  let expected = [];

  try {
    expected = await fetchBinState(bin);
  } catch (err) {
    logAttempt({
      attemptId,
      operator,
      bin,
      status: "FAILED",
      stage: "CIN7_READ",
      message: err.message
    });

    return res.status(503).json({
      ok: false,
      attemptId,
      error: "ERROR_CIN7_UNAVAILABLE"
    });
  }

  const expectedBySku = new Map(
    expected.map(e => [e.sku, e.onHand])
  );




  /********************************************************************
   * BUILD CIN7 ADJUSTMENT LINES
   *
   * These lines represent FINAL BIN TRUTH.
   ********************************************************************/

  const lines = counts.map(r => {
    const sku = normalizeSku(r.sku);
    const product = productBySku.get(sku);

    return {
      SKU: sku,
      Location: `${WAREHOUSE_NAME}: ${bin}`,
      Quantity: Number(r.quantity) || 0,
      UnitCost: product.averageCost
    };
  });



  /********************************************************************
   * ZERO-CHANGE SHORT CIRCUIT
   *
   * If submitted quantities already match Cin7,
   * do NOT submit an adjustment.
   ********************************************************************/

  const hasAnyChange = lines.some(line => {
    const prev = expectedBySku.get(line.SKU) || 0;
    return prev !== line.Quantity;
  });

  if (!hasAnyChange) {
  logAttempt({
    attemptId,
    operator,
    bin,
    status: "SUCCESS",
    stage: "NO_CHANGES_REQUIRED",
    message: "Expected quantities already match submitted counts",
    linesSent: 0
  });

  // ✅ Target-bin completion still counts as work
  removeTargetBinIfEligible(bin);


  const postEval =
  evaluateTargetBinVariance({ bin, counts, expectedBySku });

console.log("[POST_TARGET_REEVAL]", postEval);

maybeAutoEnqueueTargetBin({
  bin,
  totalExpected: postEval.totalExpected,
  totalDeltaAbs: postEval.totalDeltaAbs,
  source: "POST_COUNT"
});

  return res.json({
    ok: true,
    attemptId,
    status: "SUCCESS_NO_CHANGES_REQUIRED"
  });
}


  /********************************************************************
   * CIN7 STOCK ADJUSTMENT PAYLOAD
   ********************************************************************/

  const payload = {
    Status: "COMPLETED",
    AdjustmentMode: "Final",
    EffectiveDate: effectiveDateUtc,
    Reference: `Bin count ${bin} by ${operator}`,
    Comment: "Authoritative bin truth via warehouse app",
    Lines: lines
  };



  /********************************************************************
   * CIN7 SUBMISSION WRAPPER
   *
   * Encapsulates POST + response body retrieval.
   ********************************************************************/

  async function postStockAdjust() {
    const resp = await cin7Fetch(STOCK_ADJUST_URL, {
      method: "POST",
      headers: cin7Headers(),
      body: JSON.stringify(payload)
    });

    const text = await resp.text();
    return { resp, text };
  }



  /********************************************************************
 * CIN7 SUBMISSION FLOW
 ********************************************************************/

try {

  logAttempt({
    attemptId,
    operator,
    bin,
    status: "ATTEMPT",
    stage: "SUBMIT",
    message: "Submitting stock adjustment"
  });

  let { resp, text } = await postStockAdjust();

  // ---------- NO-CHANGES REQUIRED (Cin7 rejection but logical success)
  if (!resp.ok && isNoChangesRequired(text, resp.status)) {
    logAttempt({
      attemptId,
      operator,
      bin,
      status: "SUCCESS",
      stage: "NO_CHANGES_REQUIRED",
      message: "No changes required",
      cin7Status: resp.status,
      cin7Body: text,
      linesSent: lines.length
    });

    for (const line of lines) {
      const prev = expectedBySku.has(line.SKU)
        ? expectedBySku.get(line.SKU)
        : 0;

      logChange({
        attemptId,
        operator,
        bin,
        sku: line.SKU,
        upc: productBySku.get(line.SKU)?.upc || "",
        previousQty: prev,
        finalQty: line.Quantity
      });
    }


    return res.json({
      ok: true,
      attemptId,
      status: "SUCCESS_NO_CHANGES_REQUIRED"
    });
  }

  // ---------- DEPRECATED PRODUCT REMEDIATION (retry once)
  if (!resp.ok && isDeprecatedRejection(text)) {

    for (const line of lines) {
      try {
        await activateProductBySku(line.SKU);
      } catch (e) {
        logException({
          attemptId,
          operator,
          bin,
          code: line.SKU,
          reason: "DEPRECATED_REACTIVATION_FAILED",
          detail: e.message
        });
      }
    }

    // Retry once after remediation
    const retry = await postStockAdjust();
    resp = retry.resp;
    text = retry.text;

    if (!resp.ok && isNoChangesRequired(text, resp.status)) {
      logAttempt({
        attemptId,
        operator,
        bin,
        status: "SUCCESS",
        stage: "DEPRECATED_REACTIVATED_NO_CHANGES",
        message: "Reactivated then no changes required",
        cin7Status: resp.status,
        cin7Body: text,
        linesSent: lines.length
      });

      for (const line of lines) {
        const prev = expectedBySku.has(line.SKU)
          ? expectedBySku.get(line.SKU)
          : 0;

        logChange({
          attemptId,
          operator,
          bin,
          sku: line.SKU,
          upc: productBySku.get(line.SKU)?.upc || "",
          previousQty: prev,
          finalQty: line.Quantity
        });
      }


      return res.json({
        ok: true,
        attemptId,
        status: "SUCCESS_DEPRECATED_REACTIVATED"
      });
    }

    if (!resp.ok) {
      logAttempt({
        attemptId,
        operator,
        bin,
        status: "FAILED",
        stage: "CIN7_REJECTED_AFTER_RETRY",
        message: "Cin7 rejected after deprecated remediation",
        cin7Status: resp.status,
        cin7Body: text,
        linesSent: 0
      });

      return res.status(500).json({
        ok: false,
        attemptId,
        error: "ERROR_CIN7_REJECTED"
      });
    }
  }

  // ---------- HARD FAILURE (unhandled Cin7 rejection)
  if (!resp.ok) {
    logAttempt({
      attemptId,
      operator,
      bin,
      status: "FAILED",
      stage: "CIN7_REJECTED",
      message: "Cin7 rejected stock adjustment",
      cin7Status: resp.status,
      cin7Body: text,
      linesSent: 0
    });

    return res.status(500).json({
      ok: false,
      attemptId,
      error: "ERROR_CIN7_REJECTED"
    });
  }

  // ---------- SUCCESS (normal happy path)
  logAttempt({
    attemptId,
    operator,
    bin,
    status: "SUCCESS",
    stage: "BIN_UPDATED",
    message: "Bin updated successfully",
    cin7Status: resp.status,
    cin7Body: text,
    linesSent: lines.length
  });

  for (const line of lines) {
    const prev = expectedBySku.has(line.SKU)
      ? expectedBySku.get(line.SKU)
      : 0;

    logChange({
      attemptId,
      operator,
      bin,
      sku: line.SKU,
      upc: productBySku.get(line.SKU)?.upc || "",
      previousQty: prev,
      finalQty: line.Quantity
    });
  }

  removeTargetBinIfEligible(bin);

  const postEval =
  evaluateTargetBinVariance({ bin, counts, expectedBySku });

console.log("[POST_TARGET_REEVAL]", postEval);

maybeAutoEnqueueTargetBin({
  bin,
  totalExpected: postEval.totalExpected,
  totalDeltaAbs: postEval.totalDeltaAbs,
  source: "POST_COUNT"
});

  return res.json({
    ok: true,
    attemptId,
    status: "SUCCESS_BIN_UPDATED"
  });

  } catch (e) {

    logAttempt({
     attemptId,
     operator,
     bin,
     status: "FAILED",
     stage: "INTERNAL",
     message: e.message
    });

    return res.status(500).json({
     ok: false,
     attemptId,
     error: "ERROR_INTERNAL_SYSTEM"
    });
  }
}

module.exports = function cycleCountModule(app) {
if (!app) throw new Error("app required");


loadProducts();
loadBins();


app.post("/api/resolve", resolveHandler);
app.get("/api/target-bin", targetBinHandler);
app.get("/api/target-bins", targetBinsGetHandler);
app.post("/api/target-bins", targetBinsPostHandler);
app.get("/api/bin-state", binStateHandler);
app.post("/api/bin-flag", binFlagHandler);
app.post("/api/bin-count", binCountHandler);
};