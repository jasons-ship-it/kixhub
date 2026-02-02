/*********
* FILE PURPOSE
* * What this file is for:
* - Orchestrates the Returns Portal with live Cin7 system-of-record integration.
* - Validates incoming return requests against real Sales Orders and Master Product Data.
* - Enforces order number formatting (Amazon/Shopify) and SKU integrity.
* - Relays formatted payloads to legacy Google Sheets while maintaining local auditability.
* * What this file is NOT for:
* - Direct UI management or camera stream handling.
* * Failure philosophy:
* - Fatal: Missing Cin7 API credentials or missing Master Product CSV.
* - Recoverable: Cin7 API throttling (handled via retry logic).
************/

/**********
* ENVIRONMENT & RUNTIME SETUP
* * Purpose: Validate dependencies and prepare the operational environment.
*******/
const path = require('path');
require('dotenv').config({ 
    path: path.join(__dirname, '../../.env'), 
    quiet: true 
});
const fs = require('fs');
const axios = require('axios');

/***********
* IMPORTS & DEPENDENCIES
*******/
const express = require('express');
const router = express.Router();

/****
* CONSTANTS & CONFIGURATION (POLICY LAYER)
* * Purpose: Define system boundaries and persistent storage paths.
****/
const MODULE_ID = 'returns-portal';
const ACCOUNT_ID = process.env.CIN7_ACCOUNT_ID; 
const APPLICATION_KEY = process.env.CIN7_APP_KEY;

// Persistence Paths (C:\kixhub\shared\...)
const DATA_DIR = path.join(__dirname, '../../shared/data/returns');
const AUDIT_LOG_PATH = path.join(DATA_DIR, 'returns_audit.csv');
const JSON_BACKUP_DIR = path.join(DATA_DIR, 'json_backups');
const PRODUCT_MASTER_PATH = path.join(__dirname, '../../shared/infrastructure/Products_1-09-26.csv');

// Legacy Integration
const LEGACY_SHEET_URL = "https://script.google.com/macros/s/AKfycbzv0rXvrRWvPlRYYVp1FNNt3z5bJ4PHAR9kc11-gNTknDrmVfGQrUNjuHnndzfYAdkVRw/exec";

// Validation Regex (Legacy rules)
const REGEX_AMAZON = /^(111|112|113|114|115)-\d{7}-\d{7}$/;
const REGEX_SHOPIFY = /^GD-\d{6}$/;

// Runtime State
let validSkus = new Set();

// Infrastructure initialization
[DATA_DIR, JSON_BACKUP_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const requireAuth = (req, res, next) => {
    if (req.operator) {
        return next();
    }
    console.warn(`[${MODULE_ID}] Unauthorized access attempt blocked.`);
    res.status(401).json({ error: "Authentication required. Please log in." });
};

/*********
* HELPERS & UTILITIES
* * Purpose: Reusable mechanical tasks and data parsers.
*********/

/**
 * Loads Product Master CSV into memory for authoritative validation.
 */
const loadMasterData = () => {
    if (!fs.existsSync(PRODUCT_MASTER_PATH)) {
        console.error(`[${MODULE_ID}] FATAL: Master Product File missing at ${PRODUCT_MASTER_PATH}`);
        process.exit(1);
    }
    
    const content = fs.readFileSync(PRODUCT_MASTER_PATH, 'utf-8');
    const lines = content.split(/\r?\n/);
    
    // Skip header, grab first column (ProductCode)
    for (let i = 1; i < lines.length; i++) {
        const columns = lines[i].split(',');
        if (columns[0]) validSkus.add(columns[0].trim().toUpperCase());
    }
};

/**
 * Throttled Cin7 API Request Helper (Cin7 Core / DEAR Version)
 */
const callCin7 = async (endpoint, attempt = 1) => {
    if (!ACCOUNT_ID || !APPLICATION_KEY) {
        console.error(`[${MODULE_ID}] CRITICAL ERROR: Cin7 API Credentials missing`);
        throw new Error("API Configuration Error on Server");
    }

    // Cin7 Core uses the inventory.cin7.com/api/v2 endpoint
    const apiUrl = `https://inventory.dearsystems.com/ExternalApi/v2/${endpoint}`;
    console.log(`[${MODULE_ID}] [Cin7 Request] ${apiUrl} (Attempt ${attempt})`);
    
    try {
        const response = await axios.get(apiUrl, {
            headers: { 
                'api-auth-accountid': ACCOUNT_ID,
                'api-auth-applicationkey': APPLICATION_KEY,
                'Content-Type': 'application/json'
            }
        });
        console.log(`[${MODULE_ID}] [Cin7 Response] Status: ${response.status} - OK`);
        return response.data;
    } catch (error) {
        if (error.response) {
            console.error(`[${MODULE_ID}] [Cin7 Error] Status: ${error.response.status}`);
            console.error(`[${MODULE_ID}] [Cin7 Error Data]`, error.response.data);
        } else {
            console.error(`[${MODULE_ID}] [Cin7 Network Error]`, error.message);
        }

        // Handle Rate Limiting (429)
        if (error.response?.status === 429 && attempt <= 5) {
            const delay = Math.pow(2, attempt - 1) * 1000;
            console.log(`[${MODULE_ID}] Rate limited. Retrying in ${delay}ms...`);
            await new Promise(r => setTimeout(r, delay));
            return callCin7(endpoint, attempt + 1);
        }
        throw error;
    }
};

/**
 * Relay to Legacy Google Sheet with persistence retry
 */
const relayToLegacySheet = async (payload, attempt = 1) => {
    console.log(`[${MODULE_ID}] [Relay] Initiating Google Sheet relay (Attempt ${attempt})`);
    try {
        const formData = new URLSearchParams();
        formData.append('data', JSON.stringify(payload));
        const response = await axios.post(LEGACY_SHEET_URL, formData.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 30000 
        });
        console.log(`[${MODULE_ID}] [Relay Success] Legacy endpoint responded:`, response.data);
        return response.data;
    } catch (error) {
        console.error(`[${MODULE_ID}] [Relay Error]`, error.message);
        if (attempt <= 5) {
            const delay = Math.pow(2, attempt - 1) * 1000;
            await new Promise(r => setTimeout(r, delay));
            return relayToLegacySheet(payload, attempt + 1);
        }
        throw new Error(`Legacy Relay Failed: ${error.message}`);
    }
};

/**
 * Local file-based audit persistence
 */
const persistLocalAudit = (payload) => {
    const timestamp = new Date().toISOString();
    const safeTime = timestamp.replace(/[:.]/g, '-');
    
    console.log(`[${MODULE_ID}] Persisting local audit logs for Order: ${payload.orderNumber}`);

    // CSV Summary for fast audit
    fs.appendFileSync(AUDIT_LOG_PATH, `${timestamp},${payload.orderNumber},${payload.accessioner},${payload.items.length}\n`);
    
    // Full JSON detail (Audit trail/Recovery)
    fs.writeFileSync(path.join(JSON_BACKUP_DIR, `return_${payload.orderNumber}_${safeTime}.json`), JSON.stringify(payload, null, 2));
};

/*********
* CORE LOGIC / DOMAIN BEHAVIOR
* * Purpose: Enforce business rules and manage system-of-record reconciliation.
*********/

/**
 * Orchestrates a two-step lookup: 
 * 1. Find the SaleID via SaleList search
 * 2. Fetch full order details via Sale ID
 */
/**
 * PHASE 1: SEARCH
 * Queries Cin7 SaleList for any matches (Order #, Name, etc.)
 */
const lookupOrderInCin7 = async (orderNumber) => {
    console.log(`[${MODULE_ID}] Searching SaleList for: ${orderNumber}`);
    
    const searchRes = await callCin7(`saleList?Search=${orderNumber}`);
    
    if (!searchRes.SaleList || searchRes.SaleList.length === 0) {
        throw new Error(`No orders found matching "${orderNumber}".`);
    }

    // Return the full list so the UI can build the selection popup
    return searchRes.SaleList; 
};

    /**
 * PHASE 2: FETCH DETAILS
 * Pulls the full JSON for a specific SaleID and extracts line items.
 */
const getOrderDetail = async (saleId) => {
    console.log(`[${MODULE_ID}] Fetching full details for SaleID: ${saleId}`);

    const fullOrder = await callCin7(`sale?ID=${saleId}`);

    // Standardize the data for the frontend form and item cards
    return {
        id: fullOrder.ID,
        orderNumber: fullOrder.CustomerReference || fullOrder.Order?.SaleOrderNumber,
        customerName: fullOrder.Customer,
        items: fullOrder.Order.Lines.map(line => ({
            sku: line.SKU,
            name: line.Name,
            qtyOrdered: line.Quantity
        }))
    };
};

/**
 * Authoritative backend validation before persistence or relay.
 */
const validateSubmission = (payload) => {
    console.log(`[${MODULE_ID}] Validating submission for Order: ${payload.orderNumber}`);

    if (!REGEX_AMAZON.test(payload.orderNumber) && !REGEX_SHOPIFY.test(payload.orderNumber)) {
        throw new Error(`Invalid Order Number format: ${payload.orderNumber}`);
    }

    if (!payload.accessioner) throw new Error("Accessioner name is required.");
    if (!payload.items || payload.items.length === 0) throw new Error("Return must contain items.");

    payload.items.forEach((item, index) => {
        const sku = item.sku.trim().toUpperCase();
        // Skip CSV validation only if Non-Shoe is explicitly checked
        if (!payload.nonShoe && !validSkus.has(sku)) {
            console.warn(`[${MODULE_ID}] SKU Validation Failed: ${sku} is not in Master CSV`);
            throw new Error(`Item ${index + 1}: SKU "${sku}" is not a recognized product code.`);
        }
    });

    console.log(`[${MODULE_ID}] Validation Success.`);
    return true;
};


/****
* Routing
* * Purpose: Mount logic to the service interface.
*******/


// Fetch full order details ONLY after the operator selects the order
// Fetch full order details ONLY after the operator selects the order from the popup
router.get('/details/:saleId', requireAuth, async (req, res) => {
    try {
        // Use the helper function you already wrote!
        const details = await getOrderDetail(req.params.saleId);
        res.json(details);
    } catch (error) {
        console.error(`[${MODULE_ID}] Details Fetch Error:`, error.message);
        res.status(500).json({ error: "Failed to fetch extended order details." });
    }
});











/****
* INTEGRATION & WIRING
* * Purpose: Mount logic to the service interface.
*******/

/**
 * TOP-LEVEL GUARD: Verify operator identity from server.js middleware
 * Purpose: Prevent unauthenticated lookup or submission.
 */


// Lookup: Fetch order from Cin7 system-of-record
router.get('/lookup/:orderNumber', requireAuth, async (req, res) => {
    
    const orderNum = req.params.orderNumber;
    console.log(`[${MODULE_ID}] GET /lookup/${orderNum} requested by UI`);
    
    try {
        const data = await lookupOrderInCin7(orderNum);
        res.status(200).json(data);
    } catch (error) {
        console.error(`[${MODULE_ID}] External Lookup Error:`, error.message);
        res.status(404).json({ error: error.message });
    }
});

// Submit: Finalize return session
router.post('/submit', requireAuth, async (req, res) => {
    console.log(`[${MODULE_ID}] POST /submit received`);
    try {
        const payload = req.body;

        // Authoritative validation
        validateSubmission(payload);

        // Truth is the constraint: Log locally first
        persistLocalAudit(payload);

        // Relay to legacy (maintain downstream operations)
        const relayResult = await relayToLegacySheet(payload);
        
        res.status(200).json({ success: true, legacyResponse: relayResult });
    } catch (error) {
        console.error(`[${MODULE_ID}] Submission Failure:`, error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
* EXECUTION / STARTUP
*******/
// Synchronize master product data on boot
loadMasterData();

module.exports = router;