/**********************************************************************
 * server.js
 *
 * PURPOSE
 * -------
 * Main entry point for the KixHub operations platform.
 *
 * RESPONSIBILITIES
 * ----------------
 * - Boot shared infrastructure state (products, bins)
 * - Start background services (email scheduler)
 * - Start Express server (LAN accessible)
 * - Serve dashboard UI
 * - Expose module registry for frontend
 * - Mount module routes (stubs for now)
 *
 * NON-RESPONSIBILITIES
 * --------------------
 * - No business logic
 * - No CSV parsing
 * - No reporting
 * - No module internals
 *********************************************************************/


/**********************************************************************
 * 1. IMPORTS
 *********************************************************************/

// Core / external
const https = require("https"); // Added for Secure Camera context
const fs = require("fs");       // Already there, but ensure it's available
const express = require("express");
const path = require("path");
const os = require("os");
const cookieParser = require("cookie-parser");
const cycleCountModule = require("./modules/cycle-count/cycle-count");
// --- NEW MODULE IMPORT ---
const returnsPortal = require("./modules/returns-portal/returns-portal");
const SUPPLIES_ORDERS_FILE = path.join(__dirname, "shared", "data", "supplies-orders.csv");


// Environment variables
require("dotenv").config({ quiet: true });


// ---- SHARED BACKGROUND SERVICES ----
const { startEmailScheduler } = require("./shared/email/scheduler");

// ---- SETTINGS SYSTEM ----
const {
  loadSettings,
  saveSettings,
  loadTargetBins,
  saveTargetBins
} = require("./modules/settings/settings");


/**********************************************************************
 * 2. NETWORK HELPERS
 * - Determines LAN-accessible IPv4 address
 *********************************************************************/

function getLanIp() {
  const interfaces = os.networkInterfaces();

  for (const iface of Object.values(interfaces)) {
    for (const addr of iface) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }

  return "localhost";
}


/**********************************************************************
 * 3. APP INITIALIZATION
 *********************************************************************/

const app = express();
const PORT = process.env.PORT || 3030;


/**********************************************************************
 * 4. GLOBAL MIDDLEWARE
 *********************************************************************/

// --- UPDATED FOR RETURNS PHOTOS ---
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Serve dashboard shell (index.html lives here)
app.use(express.static(path.join(__dirname, "public")));
app.use("/modules", express.static(path.join(__dirname, "modules")));
app.use(cookieParser());



/**********************************************************************
 * OPERATOR CONTEXT (platform-wide)
 *
 * Purpose:
 * - Read operator from cookie
 * - Attach it to every request
 * - This is what modules will consume (req.operator)
 **********************************************************************/
app.use((req, _res, next) => {
  req.operator = String(req.cookies?.operator || "").trim() || null;
  next();
});


/**********************************************************************
* WHO AM I
*
* Purpose:
* - Let UIs confirm who the server thinks is logged in
* - Single source of truth for operator identity
**********************************************************************/
app.get("/api/whoami", (req, res) => {
if (!req.operator) {
return res.status(401).json({ ok: false });
}


res.json({
ok: true,
operator: req.operator
});
});


/**********************************************************************
 * CYCLE COUNT MODULE INIT
 *
 * Purpose:
 * - Register all cycle-count API routes
 * - Load products + bins for this module
 **********************************************************************/
cycleCountModule(app);

// --- RETURNS PORTAL MODULE INIT ---
app.use("/modules/returns-portal", returnsPortal);
app.get("/returns-portal", (req, res) => {
  res.sendFile(path.join(__dirname, "modules", "returns-portal", "returns-portal.html"));
});

/**********************************************************************
 * 5. MODULE REGISTRY
 *
 * - Single source of truth for dashboard tiles
 * - Controls visibility only
 * - Does NOT implement logic
 *********************************************************************/

const MODULE_REGISTRY = [
  { id: "cycle-count",        name: "Cycle Count",        route: "/cycle-count",        enabled: true },
  { id: "returns-portal",     name: "Returns Portal",     route: "/returns-portal",     enabled: true },
  { id: "returns-putaway",    name: "Returns Putaway",    route: "/returns-putaway",    enabled: true },
  { id: "inbound-receiving",  name: "Inbound Receiving",  route: "/inbound-receiving",  enabled: true },
  { id: "supplies-ordering",  name: "Supplies Ordering",  route: "/supplies-ordering",  enabled: true },
  { id: "work-instructions",  name: "Work Instructions",  route: "/work-instructions",  enabled: true },
  { id: "settings",           name: "Settings",           route: "/settings",           enabled: false }
];

// Frontend uses this to build the dashboard
app.get("/api/modules", (req, res) => {
  res.json(MODULE_REGISTRY.filter(m => m.enabled));
});



// ---------------- SUPPLIES ORDERING ----------------

const SUPPLIES_DIR = path.join(__dirname, "modules", "supplies-ordering");
const SUPPLIES_CATALOG_FILE = path.join(SUPPLIES_DIR, "supplies-catalog.json");




// API: catalog
app.get("/api/supplies/catalog", (req, res) => {

  try {
    if (!fs.existsSync(SUPPLIES_CATALOG_FILE)) {
      return res.status(404).json({ ok: false, error: "Supplies catalog missing" });
    }

    const raw = fs.readFileSync(SUPPLIES_CATALOG_FILE, "utf8");

    const json = JSON.parse(raw);

    return res.json(json);
  } catch (err) {
    console.log("[SUPPLIES] ERROR reading catalog", { message: err.message, stack: err.stack });
    return res.status(500).json({ ok: false, error: "Failed to load catalog" });
  }
});




// =====================================================
// SUPPLIES CATALOG ADMIN API (read/write the JSON file)
// =====================================================

// Helper: read catalog from disk (source of truth)
function readSuppliesCatalog() {
  if (!fs.existsSync(SUPPLIES_CATALOG_FILE)) {
    return { version: new Date().toISOString().slice(0, 10), currency: "USD", items: [] };
  }

  const raw = fs.readFileSync(SUPPLIES_CATALOG_FILE, "utf8");
  return JSON.parse(raw);
}

// Helper: write catalog to disk (pretty + safe-ish)
function writeSuppliesCatalog(catalogObj) {
  // enforce shape
  const out = {
    version: catalogObj?.version || new Date().toISOString().slice(0, 10),
    currency: catalogObj?.currency || "USD",
    items: Array.isArray(catalogObj?.items) ? catalogObj.items : []
  };

  // basic cleanup + validation
  out.items = out.items.map(i => ({
    id: String(i.id || "").trim(),
    category: String(i.category || "").trim(),
    displayName: String(i.displayName || "").trim(),
    approvedUrl: String(i.approvedUrl || "").trim(),
    defaultQty: Number.isFinite(Number(i.defaultQty)) ? Number(i.defaultQty) : 0,
    unit: String(i.unit || "").trim(),
    unitPrice: Number.isFinite(Number(i.unitPrice)) ? Number(i.unitPrice) : 0,
    notes: String(i.notes || "").trim()
  }));

  // validate required fields
  for (const it of out.items) {
    if (!it.id) throw new Error("Catalog item missing id");
    if (!it.displayName) throw new Error(`Catalog item "${it.id}" missing displayName`);
    if (it.unitPrice < 0) throw new Error(`Catalog item "${it.id}" has negative price`);
    if (it.defaultQty < 0) throw new Error(`Catalog item "${it.id}" has negative defaultQty`);
  }

  fs.writeFileSync(SUPPLIES_CATALOG_FILE, JSON.stringify(out, null, 2) + "\n", "utf8");
  return out;
}

// ADMIN: Get full catalog
app.get("/api/supplies/catalog-admin", (req, res) => {
  if (!req.operator) {
    return res.status(401).json({ ok: false, error: "Not authorized" });
  }

  try {
    const catalog = readSuppliesCatalog();
    return res.json({ ok: true, ...catalog });
  } catch (err) {
    console.error("[SUPPLIES] catalog-admin GET failed", err);
    return res.status(500).json({ ok: false, error: "Failed to load catalog" });
  }
});

// ADMIN: Save full catalog
app.post("/api/supplies/catalog-admin", (req, res) => {
  if (!req.operator) {
    return res.status(401).json({ ok: false, error: "Not authorized" });
  }

  try {
    const saved = writeSuppliesCatalog(req.body);
    return res.json({ ok: true, items: saved.items.length });
  } catch (err) {
    console.error("[SUPPLIES] catalog-admin POST failed", err);
    return res.status(400).json({ ok: false, error: err.message || "Save failed" });
  }
});



// SUPPLIES CATALOG ADMIN UI (hidden, admin-only)
app.get("/supplies-catalog-admin", (req, res) => {
  if (!req.operator) {
    return res.status(401).send("Not authorized");
  }

  res.sendFile(
    path.join(__dirname, "modules", "supplies-ordering", "catalog-admin.html")
  );
});




// ---------------- SUPPLIES ORDER EMAIL ----------------
const { handleEmailDescriptor } = require("./shared/email/email-engine");

app.post("/api/supplies/request", async (req, res) => {
  console.log("🚨🚨🚨 SUPPLIES REQUEST ACTUALLY RECEIVED", {
    pid: process.pid,
    body: req.body,
    time: new Date().toISOString()
  });

  const operator = req.operator;
  const items = req.body?.items;

  // ---- guards ----
  if (!operator) {
    return res.status(401).json({ ok: false, error: "Not logged in" });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ ok: false, error: "No items submitted" });
  }

  // ---- load supplies settings ----
  let recipients;
  let suppliesEnabled = true;

  try {
    const settingsPath = path.join(__dirname, "modules", "settings", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));

    const suppliesCfg = settings?.supplies || {};
    suppliesEnabled = suppliesCfg.enabled !== false;
    recipients = suppliesCfg.notifyEmails;
  } catch {
    return res.status(500).json({
      ok: false,
      error: "Failed to load supplies settings"
    });
  }

  if (!suppliesEnabled) {
    return res.json({ ok: true, skipped: true, reason: "supplies-disabled" });
  }

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.status(500).json({
      ok: false,
      error: "No supplies notification email configured"
    });
  }

  // ---------------- ORDER METADATA ----------------
  const orderId = `SO-${Date.now()}`;
  const submittedAt = new Date();
  const submittedDate = submittedAt.toLocaleDateString();

  // ---- load supplies catalog (for email display + links) ----
let CATALOG = { items: [] };

try {
  if (fs.existsSync(SUPPLIES_CATALOG_FILE)) {
    CATALOG = JSON.parse(fs.readFileSync(SUPPLIES_CATALOG_FILE, "utf8"));
  }
} catch (err) {
  console.error("[SUPPLIES] Failed to load catalog for email", err);
}


  // ---------------- ITEM LINES ----------------
  const itemLines = items.map(i => {
    const catalogItem = CATALOG?.items?.find(c => c.id === i.id);
    const name = catalogItem?.displayName || i.id;
    const link = catalogItem?.approvedUrl
      ? `\n  Link: ${catalogItem.approvedUrl}`
      : "";

    return `• ${name}
  Qty: ${i.qty}
  Unit Price: $${Number(i.unitPrice).toFixed(2)}${link}`;
  }).join("\n\n");

  // ---------------- OPEN ORDERS SNAPSHOT ----------------
let openOrdersSnapshot =
"\n==============================\n" +
" OPEN SUPPLIES ORDERS\n" +
"==============================\n\nNone 🎉";

try {
  if (fs.existsSync(SUPPLIES_ORDERS_FILE)) {
    const raw = fs.readFileSync(SUPPLIES_ORDERS_FILE, "utf8").trim();
    const rows = raw.split("\n").slice(1); // skip header

    const open = rows
      .map(r => r.split(","))
      .filter(r => r[8] === "open" && r[0] !== orderId);

    if (open.length) {
      openOrdersSnapshot =
        "\n==============================\n" +
        " OPEN SUPPLIES ORDERS\n" +
        "==============================\n\n" +
        open.map(r =>
          `• ${r[0]} | ${r[3]} | Qty: ${r[4]}`
        ).join("\n");
    }
  }
} catch {
  openOrdersSnapshot =
    "\n==============================\n" +
    " OPEN SUPPLIES ORDERS\n" +
    "==============================\n\n(Failed to load open orders)";
}


  // ---------------- EMAIL DESCRIPTOR ----------------
  const descriptor = {
    key: `supplies-request-${Date.now()}`,
    enabled: true,
    to: recipients,
    subject: `Supplies Order ${orderId}`,
    text:


    
`==============================
 SUPPLIES ORDER SUBMITTED
==============================

Order ID: ${orderId}
Date: ${submittedDate}
Operator: ${operator}

--------------------------------
 REQUESTED ITEMS
--------------------------------

${itemLines}
${openOrdersSnapshot}


`,





    bypassSchedule: true
  };

  // ---- send email + persist CSV ----
  try {
    await handleEmailDescriptor(descriptor);

    // ---- ensure CSV exists ----
    if (!fs.existsSync(SUPPLIES_ORDERS_FILE)) {
      fs.writeFileSync(
        SUPPLIES_ORDERS_FILE,
        "orderId,submittedAt,operator,itemId,qtyOrdered,remainingStock,unitPrice,lineCost,status\n",
        "utf8"
      );
    }

    const rows = items.map(i => {
      const unitPrice = Number(i.unitPrice);
      const lineCost = unitPrice * Number(i.qty);

      return [
        orderId,
        submittedAt.toISOString(),
        operator,
        i.id,
        i.qty,
        i.remaining,
        unitPrice.toFixed(2),
        lineCost.toFixed(2),
        "open"
      ].join(",");
    }).join("\n") + "\n";

    const existing = fs.readFileSync(SUPPLIES_ORDERS_FILE, "utf8");
    if (!existing.endsWith("\n")) {
      fs.appendFileSync(SUPPLIES_ORDERS_FILE, "\n", "utf8");
    }

    fs.appendFileSync(SUPPLIES_ORDERS_FILE, rows, "utf8");

    return res.json({ ok: true, orderId });

  } catch (err) {
    console.error("[SUPPLIES] EMAIL FAILED", err);
    return res.status(500).json({ ok: false, error: "Email send failed" });
  }
});





// ---------------- SUPPLIES OPEN ORDERS API ----------------
app.get("/api/supplies/open-orders", (req, res) => {
  try {
    if (!fs.existsSync(SUPPLIES_ORDERS_FILE)) {
      return res.json({ ok: true, orders: [] });
    }

    const raw = fs.readFileSync(SUPPLIES_ORDERS_FILE, "utf8").trim();
    if (!raw) {
      return res.json({ ok: true, orders: [] });
    }

    const lines = raw.split("\n");
    const openOrders = {};

    for (const line of lines) {
      const [
        orderId,
        submittedAt,
        operator,
        itemId,
        qtyOrdered,
        remainingStock,
        unitPrice,
        lineCost,
        status
      ] = line.split(",");

      if (status !== "open") continue;

      if (!openOrders[orderId]) {
        openOrders[orderId] = {
          orderId,
          submittedAt,
          operator,
          lines: []
        };
      }

      openOrders[orderId].lines.push({
        itemId,
        qtyOrdered: Number(qtyOrdered),
        remainingStock: Number(remainingStock),
        unitPrice: Number(unitPrice),
        lineCost: Number(lineCost)
      });
    }

    res.json({
      ok: true,
      orders: Object.values(openOrders)
    });

  } catch (err) {
    console.error("[SUPPLIES] Failed to load open orders", err);
    res.status(500).json({ ok: false, error: "Failed to load open orders" });
  }
});



// ---------------- SUPPLIES RECEIVE LINE ----------------
app.post("/api/supplies/receive-line", (req, res) => {
  try {
    const { orderId, itemId } = req.body;

    if (!orderId || !itemId) {
      return res.status(400).json({
        ok: false,
        error: "Missing orderId or itemId"
      });
    }

    if (!fs.existsSync(SUPPLIES_ORDERS_FILE)) {
      return res.status(404).json({
        ok: false,
        error: "Supplies orders file not found"
      });
    }

    const lines = fs
      .readFileSync(SUPPLIES_ORDERS_FILE, "utf8")
      .trim()
      .split("\n");

    const updated = lines.map(line => {
      const cols = line.split(",");
      const [
        oId,
        submittedAt,
        operator,
        iId,
        qtyOrdered,
        remainingStock,
        unitPrice,
        lineCost,
        status
      ] = cols;

      if (oId === orderId && iId === itemId && status === "open") {
        return [
          oId,
          submittedAt,
          operator,
          iId,
          qtyOrdered,
          remainingStock,
          unitPrice,
          lineCost,
          "received"
        ].join(",");
      }

      return line;
    });

    fs.writeFileSync(SUPPLIES_ORDERS_FILE, updated.join("\n"));

    res.json({ ok: true });

  } catch (err) {
    console.error("[SUPPLIES] receive-line failed", err);
    res.status(500).json({
      ok: false,
      error: "Receive line failed"
    });
  }
});





/**********************************************************************
 * 6. SETTINGS MODULE ROUTES
 *
 * Real module, NOT a stub
 *********************************************************************/

// Settings UI
app.get("/settings", (req, res) => {
  res.sendFile(
    path.join(__dirname, "modules", "settings", "settings.html")
  );
});

// Settings API
app.get("/api/settings", (req, res) => {
  try {
    res.json(loadSettings());
  } catch (err) {
    console.error("Failed to load settings:", err);
    res.status(500).json({ error: "Failed to load settings" });
  }
});

app.post("/api/settings", (req, res) => {
  try {
    if (typeof req.body !== "object" || req.body === null) {
      return res.status(400).json({ error: "Invalid settings payload" });
    }

    saveSettings(req.body);
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to save settings:", err);
    res.status(500).json({ error: "Failed to save settings" });
  }
});

// Target bin queue
app.get("/api/target-bins", (req, res) => {
  res.json({ bins: loadTargetBins() });
});

app.post("/api/target-bins", (req, res) => {
  saveTargetBins(req.body.bins || []);
  res.json({ ok: true });
});

/**********************************************************************
 * CYCLE COUNT UI ROUTE
 *
 * Purpose:
 * - Serve the Cycle Count frontend entry point
 **********************************************************************/
app.get("/cycle-count", (req, res) => {
  res.sendFile(
    path.join(__dirname, "modules", "cycle-count", "cycle-count.html")
  );
});


// SUPPLIES ORDERING UI ROUTE
app.get("/supplies-ordering", (req, res) => {
  console.log("[SUPPLIES] UI redirect hit", { ip: req.ip, operator: req.operator });
  res.redirect("/modules/supplies-ordering/supplies.html");
});



/**********************************************************************
 * 7. MODULE ROUTE STUBS
 *
 * - Settings is excluded (real module)
 * - Others are placeholders for now
 *********************************************************************/

MODULE_REGISTRY.forEach(mod => {
  if (!mod.enabled) return;
  if (mod.id === "settings") return; // IMPORTANT
  if (mod.id === "cycle-count") return;
  if (mod.id === "supplies-ordering") return;
  // --- EXCLUDE RETURNS PORTAL FROM STUB ---
  if (mod.id === "returns-portal") return;


  app.get(mod.route, (req, res) => {
    res.send(`
      <h2>${mod.name}</h2>
      <p>Module not wired yet.</p>
      <a href="/">Back to Dashboard</a>
    `);
  });
});

app.post("/api/login", (req, res) => {
const operator = String(req.body?.operator || "").trim();


if (!operator) {
return res.status(400).json({ ok: false });
}


res.cookie("operator", operator, {
httpOnly: true,
sameSite: "lax"
});


res.json({ ok: true });
});


// logout endpoint
app.post("/api/logout", (_req, res) => {
res.clearCookie("operator");
res.json({ ok: true });
});




/**********************************************************************
 * 9. BACKGROUND SERVICES
 *********************************************************************/

function startBackgroundServices() {
  startEmailScheduler(__dirname);
}


/**********************************************************************
 * 10. SERVER START (LAN ACCESSIBLE)
 *********************************************************************/

/**********************************************************************
 * 10. SERVER START (SECURE HTTPS FOR CAMERA)
 *********************************************************************/

// ---- BOOT ----
startBackgroundServices();

try {
    console.log("[DEV] 📂 Looking for SSL files in:", __dirname);
    
    const certPath = path.join(__dirname, 'server.cert');
    const keyPath = path.join(__dirname, 'server.key');

    // Verify files exist before trying to start
    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
        throw new Error("SSL Files (server.cert/server.key) not found in root!");
    }

    const sslOptions = {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath)
    };
    
    console.log("[DEV] ✅ SSL Certificates loaded into memory.");

    // Create the HTTPS server
    https.createServer(sslOptions, app).listen(PORT, "0.0.0.0", () => {
        const ip = getLanIp();
        console.log("==================================================");
        console.log(`[DEV] 🚀 SECURE SERVER RUNNING`);
        console.log(`[DEV] LAN URL: https://${ip}:${PORT}`);
        console.log(`[DEV] LOCAL URL: https://localhost:${PORT}`);
        console.log(`[DEV] 🔐 Camera 'mediaDevices' API is now ACTIVE.`);
        console.log("==================================================");
    });

} catch (err) {
    console.error("==================================================");
    console.error("[DEV] ❌ SSL BOOT FAILED:", err.message);
    console.log("[DEV] REASON: Camera requires HTTPS to function.");
    console.log("[DEV] FALLING BACK TO STANDARD HTTP...");
    console.log("==================================================");
    
    // Fallback so the rest of the platform still works if SSL fails
    app.listen(PORT, "0.0.0.0", () => {
        const ip = getLanIp();
        console.log(`[DEV] ⚠️ Server running on HTTP://${ip}:${PORT}`);
        console.log(`[DEV] ❌ CAMERA WILL NOT WORK ON THIS LINK.`);
    });
}