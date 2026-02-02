/*********
* CORE CONFIG & STATE
*********/
const MODULE_API = '/modules/returns-portal';
const state = {
    selectedSaleId: null,
    currentOperator: "Warehouse Operator",
    currentStream: null,
    activeItemId: null, // Tracks which card the camera is open for
    isSubmitting: false
};

/*********
* INITIALIZATION
*********/
window.addEventListener('DOMContentLoaded', async () => {
    console.log("[DEV] DOMContentLoaded: Initializing portal...");
    
    // 1. Operator Identity
    const whoRes = await fetch('/api/whoami');
    const whoData = await whoRes.json();
    if (whoData.ok) {
        state.currentOperator = whoData.operator;
        document.getElementById('accessionerDisplay').textContent = state.currentOperator;
        console.log("[DEV] Operator identified:", state.currentOperator);
    }

    // 2. Button Wiring
    document.getElementById('searchOrderBtn').onclick = executeSearch;
    
    

    document.getElementById('clearFormBtn').onclick = () => { 
        console.log("[DEV] Clear Form clicked");
        location.reload(); 
    };
    
    document.getElementById('submitBtn').onclick = submitReturn;

    // 3. Camera Controls
    document.getElementById('take-photo-btn').onclick = capturePhoto;
    document.getElementById('close-camera-btn').onclick = closeCamera;

    // 4. Search Watcher
    document.getElementById('orderNumberInput').onkeydown = (e) => { 
        if (e.key === 'Enter') {
            console.log("[DEV] Enter key detected in search field");
            executeSearch(); 
        }
    };
    // FIND YOUR DOMContentLoaded AND ADD THIS AT THE BOTTOM OF THE BLOCK:

const zoomModal = document.getElementById('image-zoom-modal');
if (zoomModal) {
    console.log("[DEV] 🔍 Wiring up Zoom Modal click-to-close...");
    
    zoomModal.onclick = () => {
        console.log("[DEV] 🔘 Zoom Modal background clicked. Closing...");
        
        // Hide the modal
        zoomModal.style.display = 'none';
        zoomModal.classList.add('hidden');
        
        // Clear the image source to save memory
        const zoomedImg = document.getElementById('zoomed-image');
        if (zoomedImg) zoomedImg.src = '';
    };
} else {
    console.error("[DEV] ❌ CRITICAL: #image-zoom-modal NOT found during wiring!");
}
});

/**
 * Ported directly from legacy items.js
 * Integrated with Cin7 auto-population logic
 */
function createItemCard(id, cin7Data = null) {
    console.log(`[DEV] createItemCard called for ID: ${id}`, { cin7Data });
    const wrapper = document.createElement("div");
    wrapper.className = "item-wrapper";
    wrapper.id = `item-wrapper-${id}`;

    wrapper.innerHTML = `
      <button type="button" class="remove-item">×</button>
      <div class="item-section" id="item-${id}">
        <div class="item-inputs">
          <div class="left-column">
            <label>SKU <span style="color:red;">*</span>:</label>
            <input type="text" class="item-sku" value="${cin7Data ? cin7Data.sku : ''}" readonly 
                   style="background-color: #f1f5f9; cursor: not-allowed; border: 1px solid #cbd5e1;" required>

            <label>Cleanliness <span style="color:red;">*</span>:</label>
            <select class="cleanliness" required onchange="updateSubmitState()">
              <option value="" disabled selected>--Select--</option>
              <option>Like New</option>
              <option>Lightly Soiled</option>
              <option>Moderately Soiled</option>
              <option>Heavily Soiled</option>
              <option>Beyond cleaning /Unsanitary</option>
            </select>

            <label>Wear <span style="color:red;">*</span>:</label>
            <select class="wear" required onchange="updateSubmitState()">
              <option value="" disabled selected>--Select--</option>
              <option>Like New</option>
              <option>Light Wear</option>
              <option>Moderate Wear</option>
              <option>Heavy</option>
            </select>
            <br>

            <label>Accessories (check all that are PRESENT):</label><br>
            <div class="accessories-checkboxes">
              <label><input type="checkbox" class="acc-box">  Box - Must be original box!</label> <br>
              <label><input type="checkbox" class="acc-perfectfit">  Perfect Fit - Yellow inserts, check under the insoles!</label><br>
              <label><input type="checkbox" class="acc-correctivefit">  Corrective Fit - These should be packed seperately.</label><br>
              <label><input type="checkbox" class="acc-comfortfit">  Comfort Fit - These are the default insoles. These should be in the shoe.</label>
            </div>
          </div>

          <div class="right-column">
            <label>Warranty / Exchange:</label>
            <input type="checkbox" class="warranty">

            <label>Notes:</label>
            <textarea class="notes" rows="4"></textarea>

            <button type="button" class="camera-btn" data-item="${id}" onclick="openCamera(${id})">Open Camera</button>
            <div class="photo-previews" id="photo-previews-${id}"></div>
          </div>
        </div>
      </div>
    `;

    wrapper.querySelector(".remove-item").onclick = () => {
        console.log(`[DEV] Removing card ID: ${id}`);
        wrapper.remove();
        updateSubmitState();
    };

    return wrapper;
}

/*********
* PHASE 1: SEARCH & SELECTION
*********/
async function executeSearch() {
    const query = document.getElementById('orderNumberInput').value.trim();
    const searchBtn = document.getElementById('searchOrderBtn');
    
    if (!query) return;

    // 1. Loading UI for Search Button
    if (searchBtn) {
        searchBtn.disabled = true;
        searchBtn.innerHTML = "🔍 Searching...";
        searchBtn.style.backgroundColor = "#94a3b8";
    }

    // 2. Forced Pause for the main search
    await new Promise(resolve => setTimeout(resolve, 300));

    try {
        const res = await fetch(`${MODULE_API}/lookup/${query}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Search failed");
        
        showSelectionPopup(data.sort((a, b) => new Date(b.Updated) - new Date(a.Updated)));

    } catch (err) { 
        alert(err.message); 
    } finally {
        // 3. Reset Button
        if (searchBtn) {
            searchBtn.disabled = false;
            searchBtn.innerHTML = "Search Order";
            searchBtn.style.backgroundColor = "";
        }
    }
}

function showSelectionPopup(orders) {
    console.log("[DEV] Rendering selection modal...");
    let modal = document.getElementById('search-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'search-modal';
        modal.className = 'custom-modal-overlay';
        document.body.appendChild(modal);
    }
    
    modal.style.display = 'flex';
    modal.innerHTML = `
        <div class="modal-content" style="max-width: 800px; width: 90%;">
            <div class="modal-header">
                <strong>Select Order</strong>
                <button onclick="this.closest('#search-modal').style.display='none'">&times;</button>
            </div>
            
            <div class="table-scroll-container" style="max-height: 400px; overflow-y: auto; border: 1px solid #eee; margin-top: 10px;">
                <table class="results-table" style="width: 100%; border-collapse: collapse;">
                    <thead style="position: sticky; top: 0; background: #f8fafc; z-index: 10; border-bottom: 2px solid #e2e8f0;">
                        <tr style="text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b;">
                            <th style="padding: 12px;">Ship Date</th>
                            <th style="padding: 12px;">Customer / Order Number</th>
                            <th style="padding: 12px;"></th> </tr>
                    </thead>
                    <tbody>
                        ${orders.map(o => `
                            <tr style="border-bottom: 1px solid #f1f5f9;">
                                <td style="padding: 12px; font-size: 13px; white-space: nowrap;">
                                    ${new Date(o.Updated).toLocaleDateString()}
                                </td>
                                <td style="padding: 12px;">
                                    <div style="font-weight: 700; color: #1e293b;">${o.Customer}</div>
                                    <div style="font-size: 11px; color: #64748b; font-family: monospace;">
                                        ${o.CustomerReference || o.OrderNumber}
                                    </div>
                                </td>
                                <td style="padding: 12px; text-align: right;">
                                    <button class="btn-primary selection-btn" 
                                            style="padding: 6px 16px; font-size: 11px;" 
                                            onclick="processSelection('${o.SaleID}', this)">
                                        Select
                                    </button>
                                </td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>
    `;
}

function getNextGlobalItemId() {
    let id = Number(localStorage.getItem("globalItemCounter") || 1);
    localStorage.setItem("globalItemCounter", id + 1);
    return id;
}

window.processSelection = async (saleId, btnElement) => {
    console.log(`[DEV] processSelection triggered for SaleID: ${saleId}`);
    
    if (btnElement) {
        // 1. ADD A LOADING STATE ATTRIBUTE
        btnElement.setAttribute('data-loading', 'true');
        btnElement.textContent = "Loading...";
        btnElement.disabled = true;
        console.log("[DEV] ⏳ Button UI updated to loading state.");
    }

    // --- NEW: FORCED PAUSE ---
    // This gives the browser 50ms to actually RENDER the "Loading..." text 
    // before the fetch blocks the main thread.
    await new Promise(resolve => setTimeout(resolve, 500));

    try {
        const res = await fetch(`${MODULE_API}/details/${saleId}`);
        const data = await res.json();
        
        console.log("[DEV] ✅ Order details received, closing modal.");
        
        const modal = document.getElementById('search-modal');
        if (modal) modal.style.display = 'none';

        document.getElementById('orderNumber').value = data.orderNumber;
        document.getElementById('customerName').value = data.customerName;
        
        const container = document.getElementById('items-container');
        container.innerHTML = ""; 
        
        data.items.forEach((item, index) => {
            const id = getNextGlobalItemId(); 
            console.log(`[DEV] Building card ${index + 1} for SKU: ${item.sku}`);
            const card = createItemCard(id, item); 
            container.appendChild(card); 
        });
        
        updateSubmitState();
        console.log("[DEV] Selection processing complete.");

    } catch (err) { 
        console.error("[DEV] ❌ processSelection Error:", err);
        alert("Load failed: " + err.message); 
        
        if (btnElement) {
            btnElement.textContent = originalText;
            btnElement.disabled = false;
            btnElement.style.opacity = "1";
            btnElement.style.backgroundColor = ""; // Reset color
            btnElement.style.cursor = "pointer";
        }
    }
};

/*********
* PHASE 2: CAMERA & PHOTOS
*********/
async function openCamera(id) {
    console.log(`[DEV] 📸 openCamera EXECUTING for ID: ${id}`);
    state.activeItemId = id;
    
    const modal = document.getElementById('camera-modal');
    const video = document.getElementById('camera-video');
    const takeBtn = document.getElementById('take-photo-btn');
    const closeBtn = document.getElementById('close-camera-btn');

    // 1. Check if elements exist
    if (!modal || !video || !takeBtn || !closeBtn) {
        console.error("[DEV] ❌ UI ERROR: One or more camera elements missing!", {
            modal: !!modal, video: !!video, takeBtn: !!takeBtn, closeBtn: !!closeBtn
        });
        return;
    }

    // 2. FORCE WIRE-UP (Ensure listeners are active)
    console.log("[DEV] Wiring up Take/Close buttons...");
    takeBtn.onclick = () => {
        console.log("[DEV] 🔘 Take Photo Clicked");
        capturePhoto();
    };
    
    closeBtn.onclick = () => {
        console.log("[DEV] 🔘 Close Camera Clicked");
        closeCamera();
    };

    try {
        console.log("[DEV] Requesting Media Stream...");
        state.currentStream = await navigator.mediaDevices.getUserMedia({ 
            video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: "environment" } 
        });
        
        video.srcObject = state.currentStream;
        
        // 3. Show the UI
        modal.style.display = 'flex';
        modal.classList.remove('hidden');
        
        console.log("[DEV] ✅ Camera UI is now active and buttons are wired.");
    } catch (err) { 
        console.error("[DEV] ❌ Camera stream failed:", err);
        alert("Camera error: " + err.message); 
    }
}

function capturePhoto() {
    console.log(`[DEV] 📸 capturePhoto triggered for Item: ${state.activeItemId}`);
    
    const video = document.getElementById('camera-video');
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
    const strip = document.getElementById(`photo-previews-${state.activeItemId}`);

    if (!strip) {
        console.error(`[DEV] ❌ ERROR: Could not find preview strip #photo-previews-${state.activeItemId}`);
        return;
    }

    // 1. Create the Wrapper (to hold img + x button)
    const wrapper = document.createElement('div');
    wrapper.className = 'photo-wrapper';
    wrapper.style.cssText = `
        position: relative;
        display: inline-block;
        margin-right: 15px;
        margin-top: 5px;
    `;

    // 2. Create the Image Preview
    const img = document.createElement('img');
    img.src = dataUrl;
    img.style.cssText = "width:120px; height:120px; object-fit:cover; border-radius:6px; cursor:pointer; border: 1px solid #cbd5e1;";
    
    // Zoom listener
    img.onclick = () => {
        console.log("[DEV] 🔍 Zooming into photo...");
        const zoomModal = document.getElementById('image-zoom-modal');
        document.getElementById('zoomed-image').src = dataUrl;
        zoomModal.style.display = 'flex';
        zoomModal.classList.remove('hidden');
    };

    // 3. Create the Delete Button (The Legacy "X")
    // 3. Create the Delete Button (The Legacy "X")
    const delBtn = document.createElement('button');
    delBtn.innerHTML = '×';
    delBtn.type = 'button'; 
    delBtn.style.cssText = `
        /* Position */
        position: absolute;
        top: -10px;    /* Pull it UP half its height */
        right: -10px;  /* Pull it RIGHT half its width */
        
        /* Size & Shape */
        width: 28px;
        height: 28px;
        border-radius: 50%;
        
        /* Colors & Border */
        background-color: #ef4444; /* Bright Red */
        color: white;
        border: 2px solid #ffffff; /* White border makes it pop */
        
        /* Text Alignment */
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 20px;
        font-weight: bold;
        line-height: 1;
        
        /* Behavior */
        cursor: pointer;
        z-index: 100; /* Ensure it stays above the image */
        box-shadow: 0 2px 6px rgba(0,0,0,0.4);
        padding: 0;
        margin: 0;
    `;

    delBtn.onclick = (e) => {
        e.stopPropagation(); 
        console.log("[DEV] 🗑️ Deleting photo...");
        wrapper.remove();
        updateSubmitState();
    };

    // 4. Assemble and Append
    wrapper.appendChild(img);
    wrapper.appendChild(delBtn);
    strip.appendChild(wrapper);

    updateSubmitState();
    console.log(`[DEV] ✅ Photo captured and appended with delete button.`);
}

function closeCamera() {
    console.log("[DEV] 🔘 closeCamera triggered");

    // 1. Target the UI elements
    const modal = document.getElementById('camera-modal');
    const video = document.getElementById('camera-video');

    // 2. Hide the Modal immediately
    if (modal) {
        console.log("[DEV] 🙈 Hiding #camera-modal UI...");
        modal.style.display = 'none';
        modal.classList.add('hidden');
    } else {
        console.error("[DEV] ❌ ERROR: Could not find #camera-modal to hide it!");
    }

    // 3. Kill the hardware stream
    if (state.currentStream) {
        console.log(`[DEV] 🛑 Stopping ${state.currentStream.getTracks().length} camera track(s)...`);
        state.currentStream.getTracks().forEach(track => {
            track.stop();
            console.log(`[DEV] Track [${track.kind}] stopped.`);
        });
        state.currentStream = null;
    } else {
        console.warn("[DEV] ⚠️ No active stream found to stop.");
    }

    // 4. Clear the video source to prevent a "frozen" frame
    if (video) {
        video.srcObject = null;
        console.log("[DEV] Video element source cleared.");
    }

    console.log("[DEV] ✅ Camera module is now FULLY CLOSED.");
}

/*********
* PHASE 3: SUBMISSION
*********/
function updateSubmitState() {
    // 1. Find all legacy item wrappers
    const cards = document.querySelectorAll('.item-wrapper');
    
    // 2. Check if the order info is filled out
    const hasOrder = document.getElementById('orderNumber').value.length > 0;
    
    // 3. Check if every card has Cleanliness and Wear selected
    const allEvaluated = Array.from(cards).every(c => {
        const cleanVal = c.querySelector('.cleanliness').value;
        const wearVal = c.querySelector('.wear').value;
        return cleanVal !== "" && wearVal !== "";
    });
    
    const btn = document.getElementById('submitBtn');
    btn.disabled = !(hasOrder && cards.length > 0 && allEvaluated);
    
    console.log(`[DEV] Validation: Order? ${hasOrder}, Items? ${cards.length}, All Evaluated? ${allEvaluated}`);
    console.log(`[DEV] submitBtn.disabled is now: ${btn.disabled}`);
}

async function submitReturn() {
    console.log("[DEV] submitReturn initiated");
    if (state.isSubmitting) return;

    const btn = document.getElementById('submitBtn');
    
    // 1. Lock the UI and show loading
    state.isSubmitting = true;
    btn.disabled = true;
    btn.innerHTML = "⏳ Submitting Return...";
    btn.style.backgroundColor = "#94a3b8"; // Gray out
    btn.style.cursor = "wait";

    // 2. Forced pause so the UI actually paints the "Submitting" state
    await new Promise(resolve => setTimeout(resolve, 300));

    const payload = {
        orderNumber: document.getElementById('orderNumber').value,
        customerName: document.getElementById('customerName').value,
        accessioner: state.currentOperator,
        // Safety check for the checkbox that was removed
        nonShoe: document.getElementById('nonShoeCheckbox')?.checked || false,
        items: Array.from(document.querySelectorAll('.item-wrapper')).map((card, idx) => {
            console.log(`[DEV] Scraping card index: ${idx}`);
            return {
                sku: card.querySelector('.item-sku').value,
                cleanliness: card.querySelector('.cleanliness').value,
                wear: card.querySelector('.wear').value,
                warranty: card.querySelector('.warranty').checked,
                notes: card.querySelector('.notes').value,
                accessories: {
                    box: card.querySelector('.acc-box').checked,
                    perfectFit: card.querySelector('.acc-perfectfit').checked,
                    correctiveFit: card.querySelector('.acc-correctivefit').checked,
                    comfortFit: card.querySelector('.acc-comfortfit').checked
                },
                photos: Array.from(card.querySelectorAll('.photo-previews img')).map(img => img.src) 
            };
        })
    };

    console.log("[DEV] Final Payload:", payload);

    try {
        const res = await fetch(`${MODULE_API}/submit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (res.ok) {
            console.log("[DEV] Submission success");
            
            // Show success banner
            const banner = document.getElementById('successBanner');
            if (banner) {
                banner.style.display = 'block';
                banner.classList.add('active');
            }

            // Reload after 2 seconds to clear for next order
            setTimeout(() => location.reload(), 2000);
        } else {
            throw new Error("Server rejected submission");
        }
    } catch (err) { 
        console.error("[DEV] Submission failed:", err);
        alert("Submission failed: " + err.message); 
        
        // Reset button if it fails
        state.isSubmitting = false;
        btn.disabled = false;
        btn.innerHTML = "Submit Return";
        btn.style.backgroundColor = ""; 
        btn.style.cursor = "pointer";
    }
}

// Add this at the bottom of returns-portal-client.js
// Bottom of returns-portal-client.js
window.openCamera = openCamera;
window.capturePhoto = capturePhoto;
window.closeCamera = closeCamera;
window.updateSubmitState = updateSubmitState;
window.processSelection = processSelection; 

console.log("[DEV] Functions exposed to Global Window: openCamera, updateSubmitState, processSelection");