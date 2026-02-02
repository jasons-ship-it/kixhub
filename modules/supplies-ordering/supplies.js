// supplies.js
// Supplies Ordering UI logic
// - Build draft requests
// - Submit supply orders
// - Display OPEN orders grouped by orderId
// - Receive individual line items

// ---------- tiny logger ----------
function log(msg, obj) {
  // const el = document.getElementById("log");
 // const ts = new Date().toISOString();
 // const line = obj
 //   ? `${ts} | ${msg}\n${JSON.stringify(obj, null, 2)}\n`
 //   : `${ts} | ${msg}\n`;
//  console.log(`[SUPPLIES-UI] ${msg}`, obj || "");
//  if (el) el.textContent = line + el.textContent;
}

// ---------- state ----------
let CATALOG = null;
let DRAFT = [];

// ---------- DOM ----------
const itemSelect = document.getElementById("itemSelect");
const qtyInput = document.getElementById("qtyInput");
const addBtn = document.getElementById("addBtn");
const submitBtn = document.getElementById("submitBtn");
const draftTableBody = document.querySelector("#draftTable tbody");
const openOrdersTableBody = document.querySelector("#openOrdersTable tbody");

// ---------- helpers ----------
function money(n) {
  return `$${Number(n).toFixed(2)}`;
}

function getCatalogItem(id) {
  return CATALOG?.items?.find(i => i.id === id);
}


function formatOrderDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}




// ======================================================
// RECEIVE SUPPLY LINE (API CALL)
// ======================================================
async function receiveSupplyLine(orderId, itemId) {
  log("Receiving supply line", { orderId, itemId });

  try {
    const res = await fetch("/api/supplies/receive-line", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId, itemId })
    });

    const result = await res.json();
    log("Receive response", result);

    if (!result.ok) return;

    // Reload open orders after successful receive
    loadOpenOrders();

  } catch (err) {
    log("Receive failed", { message: err.message });
  }
}

// ======================================================
// OPEN ORDERS (GROUPED BY ORDER)
// ======================================================
async function loadOpenOrders() {
  log("Loading open supplies orders");

  try {
    const res = await fetch("/api/supplies/open-orders", { cache: "no-store" });
    const data = await res.json();

    if (!data.ok || !data.orders.length) {
      openOrdersTableBody.innerHTML = `
        <tr>
          <td colspan="5" class="muted">No open orders</td>
        </tr>
      `;
      return;
    }

    openOrdersTableBody.innerHTML = data.orders.map(order => {
      const totalCost = order.lines.reduce(
        (sum, l) => sum + (l.lineCost || 0),
        0
      );

      const lineRows = order.lines.map(line => `
        <tr>
          <td>${line.itemId}</td>
          <td>${line.qtyOrdered}</td>
          <td>${line.remainingStock}</td>
          <td>open</td>
          <td>
            <button
              class="receiveBtn"
              data-order-id="${order.orderId}"
              data-item-id="${line.itemId}"
            >
              Receive
            </button>
          </td>
        </tr>
      `).join("");

      return `
        <tr class="orderHeader">
          <td colspan="5">
            <b>Order:</b> ${order.orderId}
            &nbsp;|&nbsp;
            <b>Date:</b> ${formatOrderDate(order.submittedAt)}
            &nbsp;|&nbsp;
            <b>By:</b> ${order.operator}
            &nbsp;|&nbsp;
            <b>Total:</b> ${money(totalCost)}
          </td>
        </tr>

        ${lineRows}

        <tr class="orderSpacer">
          <td colspan="5"></td>
        </tr>
      `;
    }).join("");

    wireReceiveButtons();

  } catch (err) {
    log("Failed loading open orders", { message: err.message });
    openOrdersTableBody.innerHTML = `
      <tr>
        <td colspan="5" class="danger">Failed to load open orders</td>
      </tr>
    `;
  }
}

function wireReceiveButtons() {
  document.querySelectorAll(".receiveBtn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const orderId = btn.dataset.orderId;
      const itemId = btn.dataset.itemId;

      // Disable button to prevent double-click spam
      btn.disabled = true;
      btn.textContent = "Receiving...";

      try {
        // This is the actual call that marks the CSV line "received"
        await receiveSupplyLine(orderId, itemId);
      } finally {
        // Re-enable no matter what (success or fail)
        btn.disabled = false;
        btn.textContent = "Receive";
      }
    });
  });
}


// ======================================================
// DRAFT TABLE
// ======================================================
function renderDraftTable() {
  log("Rendering draft table", { count: DRAFT.length });

  if (!DRAFT.length) {
    draftTableBody.innerHTML = `
      <tr>
        <td colspan="6" class="muted">No items added</td>
      </tr>
    `;
    return;
  }

  draftTableBody.innerHTML = DRAFT.map((line, idx) => {
    const cost = money(line.qty * line.priceAmount);

  return `
    <tr data-index="${idx}">
      <td><b>${line.displayName}</b></td>
      <td>${line.qty}</td>
      <td class="muted">${line.unit || "—"}</td>
      <td>
        <input
          type="number"
          min="0"
          step="1"
          value="${line.remaining ?? ""}"
          data-index="${idx}"
          class="remainingInput"
        />
      </td>
      <td class="right">${cost}</td>
      <td>
        <button class="removeBtn" data-index="${idx}">Remove</button>
      </td>
    </tr>
  `;
  
  }).join("");

  wireDraftEvents();
}

function wireDraftEvents() {
  document.querySelectorAll(".remainingInput").forEach(input => {
    input.addEventListener("input", e => {
      const idx = Number(e.target.dataset.index);
      const val = Number(e.target.value);
      DRAFT[idx].remaining = Number.isInteger(val) && val >= 0 ? val : null;
    });
  });

  document.querySelectorAll(".removeBtn").forEach(btn => {
    btn.addEventListener("click", e => {
      const idx = Number(e.target.dataset.index);
      DRAFT.splice(idx, 1);
      renderDraftTable();
    });
  });
}

// ======================================================
// ITEM SELECTION
// ======================================================


// ======================================================
// ADD TO DRAFT
// ======================================================
addBtn.addEventListener("click", () => {
  const id = itemSelect.value;
  const qty = Number(qtyInput.value);
  const item = getCatalogItem(id);

  if (!item || !Number.isInteger(qty) || qty <= 0) return;

  DRAFT.push({
  id: item.id,
  displayName: item.displayName,
  unit: item.unit || "",   // ← ADD THIS
  qty,
  priceAmount: Number(item.unitPrice),
  remaining: null
  });

  renderDraftTable();
});

// ======================================================
// SUBMIT REQUEST
// ======================================================
submitBtn.addEventListener("click", async () => {
  if (!DRAFT.length) return;

  for (const line of DRAFT) {
    if (!Number.isInteger(line.remaining)) return;
  }

  const payload = {
    items: DRAFT.map(l => ({
      id: l.id,
      qty: l.qty,
      remaining: l.remaining,
      unitPrice: l.priceAmount
    }))
  };

  log("Submitting payload", payload);

  const res = await fetch("/api/supplies/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const result = await res.json();
  log("Server response", result);

  if (!result.ok) return;

  DRAFT = [];
  renderDraftTable();
  loadOpenOrders();
});

// ======================================================
// CATALOG
// ======================================================
async function loadCatalog() {
  log("Loading catalog");

  const res = await fetch("/api/supplies/catalog", { cache: "no-store" });
  const data = await res.json();
  CATALOG = data;

  itemSelect.innerHTML =
    `<option value="">-- Select an approved item --</option>` +
    data.items.map(i =>
      `<option value="${i.id}">${i.category} | ${i.displayName}</option>`
    ).join("");

}

// ======================================================
// BOOT
// ======================================================
log("Supplies UI booting");
renderDraftTable();
loadCatalog();
loadOpenOrders();
