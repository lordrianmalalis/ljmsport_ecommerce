// ════════════════════════════════════════════════════════
//  LJMSPORT RIDER  — Supabase Edition  v2.0
//  Changes:
//    • Sign-in / Register with PIN authentication
//    • Multi-order: rider can carry many orders at once
//    • Completed deliveries loaded from Supabase on boot
//  Requires: ljmsport-supabase.js loaded first
// ════════════════════════════════════════════════════════

// ── RIDER STATE ──
const LS_RIDER_SESSION = 'ljmRiderSession';
let rider               = JSON.parse(localStorage.getItem(LS_RIDER_SESSION) || 'null');
let isOnline            = true;

// Multi-order: map of orderId → { order, step }
let activeOrders        = {};   // { [orderId]: { order: {...}, step: 0 } }
let completedDeliveries = [];
let currentSheetOrder   = null;
let _unsubOrders        = null;

// ══════════════════════════════════════════════════════════
//  SIGN IN (returning rider)
// ══════════════════════════════════════════════════════════
async function riderSignIn() {
  const phone = document.getElementById('si-phone').value.trim();
  const pin   = document.getElementById('si-pin').value.trim();

  if (!phone) { showToast('Enter your phone number', 'error'); return; }
  if (!pin)   { showToast('Enter your PIN', 'error'); return; }

  const btn = document.getElementById('signin-btn');
  btn.disabled = true; btn.textContent = 'Signing in…';

  const riderRow = await db_authenticateRider(phone, pin);
  if (!riderRow) {
    showToast('Phone or PIN is incorrect', 'error');
    btn.disabled = false; btn.textContent = 'START SHIFT →';
    return;
  }

  rider = {
    id   : riderRow.id,
    name : riderRow.name,
    phone: riderRow.phone,
    plate: riderRow.plate || '—',
    since: riderRow.last_seen || new Date().toISOString(),
  };
  localStorage.setItem(LS_RIDER_SESSION, JSON.stringify(rider));
  btn.disabled = false; btn.textContent = 'START SHIFT →';
  bootApp();
}

// ══════════════════════════════════════════════════════════
//  SIGN OUT
// ══════════════════════════════════════════════════════════
async function riderLogout() {
  if (!confirm('Sign out and end your shift?')) return;
  if (rider) await db_setRiderOnline(rider.id, false);
  if (_unsubOrders) _unsubOrders();
  rider = null;
  activeOrders = {};
  completedDeliveries = [];
  localStorage.removeItem(LS_RIDER_SESSION);
  document.getElementById('app-screen').classList.remove('active');
  document.getElementById('login-screen').classList.add('active');
  document.getElementById('si-phone').value = '';
  document.getElementById('si-pin').value   = '';
}

// ══════════════════════════════════════════════════════════
//  BOOT  (after auth)
// ══════════════════════════════════════════════════════════
async function bootApp() {
  document.getElementById('login-screen').classList.remove('active');
  document.getElementById('app-screen').classList.add('active');

  const initials = rider.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  document.getElementById('rider-avatar').textContent       = initials;
  document.getElementById('rider-name-display').textContent = rider.name;

  // Mark rider online in Supabase
  await db_upsertRider({
    id    : rider.id,
    name  : rider.name,
    phone : rider.phone,
    plate : rider.plate,
    online: true,
    currentOrderId: null,
  });

  // Restore any in-progress active orders from Supabase
  await restoreActiveOrders();

  // Load completed deliveries from Supabase
  await loadCompletedDeliveries();

  startRealtimeSync();
  refreshQueue();
  renderActive();
  renderHistory();
  renderEarnings();
  startHeartbeat();
}

// ══════════════════════════════════════════════════════════
//  RESTORE active orders on login (orders this rider owns)
// ══════════════════════════════════════════════════════════
async function restoreActiveOrders() {
  const orders = await db_getOrders();
  const mine = orders.filter(o =>
    o.riderId === rider?.id &&
    (o.status === 'out_for_delivery' || o.status === 'processing')
  );
  activeOrders = {};
  for (const o of mine) {
    activeOrders[o.id] = { order: o, step: 0 };
  }
}

// Load delivered orders for this rider from Supabase
async function loadCompletedDeliveries() {
  const orders = await db_getOrders();
  completedDeliveries = orders
    .filter(o => o.riderId === rider?.id && o.status === 'delivered')
    .map(o => ({
      ...o,
      fee        : Math.round((o.total || 0) * 0.08),
      completedAt: o.date,
    }));
}

// ══════════════════════════════════════════════════════════
//  RIDER REGISTRY  (Supabase)
// ══════════════════════════════════════════════════════════
async function registerRider() {
  if (!rider) return;
  await db_upsertRider({
    id            : rider.id,
    name          : rider.name,
    phone         : rider.phone,
    plate         : rider.plate,
    online        : isOnline,
    currentOrderId: Object.keys(activeOrders)[0] || null, // first active order for legacy compat
  });
}

async function setOnlineInRegistry(online) {
  if (!rider) return;
  await db_setRiderOnline(rider.id, online);
}

// ══════════════════════════════════════════════════════════
//  ORDER HELPERS
// ══════════════════════════════════════════════════════════
let _cachedOrders = [];

async function fetchOrders() {
  _cachedOrders = await db_getOrders();
  return _cachedOrders;
}

function getCachedOrders() { return _cachedOrders; }

function getCustomerName(o) {
  const s = o.shipping || {};
  return [s.fname, s.lname].filter(Boolean).join(' ') || o.userEmail || 'Customer';
}
function getAddress(o) {
  const s = o.shipping || {};
  return [s.address, s.city].filter(Boolean).join(', ') || '—';
}

// ══════════════════════════════════════════════════════════
//  REAL-TIME SYNC
// ══════════════════════════════════════════════════════════
function startRealtimeSync() {
  if (_unsubOrders) _unsubOrders();
  _unsubOrders = db_subscribe('orders', async (payload) => {
    await onOrdersChange(payload);
  });
  db_subscribe('riders', async () => {
    await registerRider();
  });

  // Update sync dot
  const dot = document.getElementById('sync-dot');
  if (dot) dot.classList.remove('offline');
}

async function onOrdersChange(payload) {
  await fetchOrders();
  if (isOnline) refreshQueue();

  const orders = getCachedOrders();

  // Check for newly admin-assigned orders for this rider
  for (const o of orders) {
    if (
      o.riderId === rider?.id &&
      (o.status === 'out_for_delivery' || o.status === 'processing') &&
      !activeOrders[o.id]
    ) {
      activeOrders[o.id] = { order: { ...o, status: 'out_for_delivery' }, step: 0 };
      showToast('📦 New order assigned: ' + o.id, 'success');
      renderActive();
      const tabEl = document.getElementById('tab-active');
      if (tabEl) {
        tabEl.classList.add('pulse');
        setTimeout(() => tabEl.classList.remove('pulse'), 2000);
      }
    }
  }

  // Check if any active order was marked delivered remotely
  for (const orderId of Object.keys(activeOrders)) {
    const live = orders.find(o => o.id === orderId);
    if (live && live.status === 'delivered') {
      const entry = activeOrders[orderId];
      const fee = Math.round((entry.order.total || 0) * 0.08);
      completedDeliveries.push({ ...entry.order, fee, completedAt: new Date().toISOString() });
      delete activeOrders[orderId];
      renderActive();
      renderHistory();
      renderEarnings();
      refreshQueue();
      updateEarningsChip();
    }
  }
}

function startHeartbeat() {
  setInterval(() => registerRider(), 30_000);
}

// ══════════════════════════════════════════════════════════
//  STATUS + TAB
// ══════════════════════════════════════════════════════════
async function toggleStatus() {
  isOnline = !isOnline;
  await setOnlineInRegistry(isOnline);
  const lbl        = document.getElementById('rider-status-label');
  const btn        = document.getElementById('toggle-btn');
  const notice     = document.getElementById('offline-notice');
  const queueList  = document.getElementById('queue-list');
  const queueEmpty = document.getElementById('queue-empty');
  const dot        = document.getElementById('sync-dot');
  if (isOnline) {
    lbl.textContent = '● ONLINE'; lbl.classList.remove('offline');
    btn.textContent = 'Go Offline';
    notice.classList.add('hidden');
    if (dot) dot.classList.remove('offline');
    await refreshQueue();
  } else {
    lbl.textContent = '● OFFLINE'; lbl.classList.add('offline');
    btn.textContent = 'Go Online';
    notice.classList.remove('hidden');
    queueList.innerHTML = '';
    queueEmpty.classList.add('hidden');
    document.getElementById('queue-badge').textContent = '0';
    if (dot) dot.classList.add('offline');
  }
}

function switchTab(tab) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('panel-' + tab).classList.add('active');
  document.getElementById('tab-' + tab).classList.add('active');
  if (tab === 'queue')    refreshQueue();
  if (tab === 'active')   renderActive();
  if (tab === 'history')  renderHistory();
  if (tab === 'earnings') renderEarnings();
  if (tab === 'map')      renderMapTab();
}

// ══════════════════════════════════════════════════════════
//  QUEUE
//  Shows orders NOT yet taken by this rider, plus admin-assigned ones.
//  Does NOT hide queue when rider has active orders (multi-order support).
// ══════════════════════════════════════════════════════════
async function refreshQueue() {
  if (!isOnline) return;
  const orders = await fetchOrders();

  const myActiveIds = Object.keys(activeOrders);

  // Open orders not assigned to anyone (or assigned to this rider but not yet accepted)
  const open = orders.filter(o =>
    (o.status === 'pending' || o.status === 'processing') &&
    !o.riderId &&
    !myActiveIds.includes(o.id)
  );
  // Orders assigned to this rider by admin that are not yet in activeOrders
  const adminAssigned = orders.filter(o =>
    o.riderId === rider?.id &&
    o.status === 'out_for_delivery' &&
    !myActiveIds.includes(o.id)
  );

  const all = [...adminAssigned, ...open];

  const queueList  = document.getElementById('queue-list');
  const queueEmpty = document.getElementById('queue-empty');
  const badge      = document.getElementById('queue-badge');
  badge.textContent = all.length;

  if (!all.length) {
    queueList.innerHTML = '';
    queueEmpty.classList.remove('hidden');
    return;
  }
  queueEmpty.classList.add('hidden');
  queueList.innerHTML = all.map(o => {
    const name  = getCustomerName(o);
    const addr  = getAddress(o);
    const time  = o.date ? new Date(o.date).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' }) : '—';
    const isMine = o.riderId === rider?.id;
    const statusColor = isMine ? 'var(--warn)' : 'var(--accent)';
    const statusLabel = isMine ? 'ASSIGNED TO YOU' : o.status === 'pending' ? 'PENDING' : 'PROCESSING';
    return `
      <div class="order-card" onclick="openSheet('${o.id}')" style="border-left-color:${statusColor}">
        <div class="order-card-header">
          <div class="order-card-id">${o.id}</div>
          <div style="font-family:var(--mono);font-size:10px;color:${statusColor}">${statusLabel}</div>
          <div class="order-card-time">${time}</div>
        </div>
        <div class="order-card-customer">${name}</div>
        <div class="order-card-address">📍 ${addr}</div>
        <div class="order-card-footer">
          <div class="order-card-total">₱${(o.total || 0).toLocaleString()}</div>
          <div class="order-card-items">${(o.items || []).length} item(s) · ${(o.payment || '').toUpperCase()}</div>
        </div>
      </div>`;
  }).join('');
}

// ══════════════════════════════════════════════════════════
//  BOTTOM SHEET
// ══════════════════════════════════════════════════════════
async function openSheet(orderId) {
  const orders = await fetchOrders();
  const o = orders.find(x => x.id === orderId);
  if (!o) return;
  currentSheetOrder = o;
  document.getElementById('sheet-order-id').textContent  = o.id;
  const time = o.date ? new Date(o.date).toLocaleString('en-PH', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  document.getElementById('sheet-order-time').textContent = time;

  const name  = getCustomerName(o);
  const addr  = getAddress(o);
  const phone = (o.shipping && o.shipping.phone) || '—';

  document.getElementById('sheet-body').innerHTML = `
    <div class="sheet-section">
      <div class="sheet-label">Customer</div>
      <div class="sheet-value">${name}</div>
      <div style="font-size:12px;color:var(--text2);margin-top:2px">${phone}</div>
    </div>
    <div class="sheet-section">
      <div class="sheet-label">Delivery Address</div>
      <div class="sheet-value">📍 ${addr}</div>
      <div id="sheet-map-container" style="width:100%;height:180px;border-radius:4px;overflow:hidden;margin-top:8px;background:var(--surface2);border:1px solid var(--border)"></div>
    </div>
    <div class="sheet-section">
      <div class="sheet-label">Items</div>
      ${(o.items || []).map(it => `
        <div class="sheet-item-row">
          <span>${it.name} × ${it.qty || 1}</span>
          <span style="font-family:var(--mono);color:var(--accent)">₱${((it.price || 0) * (it.qty || 1)).toLocaleString()}</span>
        </div>
      `).join('')}
      <div class="sheet-total">
        <span>TOTAL</span>
        <span>₱${(o.total || 0).toLocaleString()}</span>
      </div>
    </div>
    <div class="sheet-section">
      <div class="sheet-label">Payment</div>
      <div class="sheet-value">${(o.payment || '').toUpperCase()}</div>
    </div>
  `;

  // Render mini map after DOM settles
  setTimeout(() => renderSheetMap(addr, 'sheet-map-container'), 80);

  const alreadyMine = !!activeOrders[o.id];
  document.getElementById('sheet-actions').innerHTML = alreadyMine
    ? `<button class="btn btn-primary" style="flex:1" onclick="closeSheet();switchTab('active')">View Active →</button>`
    : `<button class="btn btn-primary" style="flex:1" onclick="acceptOrder('${o.id}')">ACCEPT DELIVERY →</button>
       <button class="btn btn-ghost" onclick="closeSheet()">Skip</button>`;

  document.getElementById('sheet-overlay').classList.remove('hidden');
  document.getElementById('order-sheet').classList.add('open');
}

function closeSheet() {
  document.getElementById('sheet-overlay').classList.add('hidden');
  document.getElementById('order-sheet').classList.remove('open');
  currentSheetOrder = null;
  if (_sheetMap) { _sheetMap.remove(); _sheetMap = null; }
}

// ══════════════════════════════════════════════════════════
//  ACCEPT ORDER  (multi-order: no restriction on count)
// ══════════════════════════════════════════════════════════
async function acceptOrder(orderId) {
  // Re-fetch to guard against race
  const orders = await fetchOrders();
  const o = orders.find(x => x.id === orderId);
  if (!o) { showToast('Order not found', 'error'); closeSheet(); return; }
  if (o.riderId && o.riderId !== rider.id) {
    showToast('Order already taken by another rider', 'error');
    closeSheet(); await refreshQueue(); return;
  }

  const changes = {
    status    : 'out_for_delivery',
    riderId   : rider.id,
    riderName : rider.name,
    riderPhone: rider.phone,
    riderPlate: rider.plate,
  };
  await db_updateOrder(orderId, changes);

  // Add to local multi-order map
  activeOrders[orderId] = { order: { ...o, ...changes }, step: 0 };

  // Keep Supabase rider record up to date (store first active order id for admin visibility)
  await db_setRiderOrder(rider.id, Object.keys(activeOrders)[0]);

  closeSheet();
  showToast('✅ Order ' + orderId + ' accepted!', 'success');
  renderActive();
  refreshQueue();
  switchTab('active');
}

// ══════════════════════════════════════════════════════════
//  ACTIVE DELIVERIES  (multi-card render)
// ══════════════════════════════════════════════════════════
const STEPS       = ['Pickup', 'On Way', 'Arrived', 'Done'];
const STEP_LABELS = ['Pickup', 'On Way', 'Arrived', 'Delivered'];

async function renderActive() {
  const wrap   = document.getElementById('active-delivery-wrap');
  const noact  = document.getElementById('no-active');
  const count  = document.getElementById('active-count');
  const badge  = document.getElementById('active-badge');

  // Sync from Supabase if map is empty (e.g. after page reload without re-auth)
  if (!rider) { wrap.innerHTML = ''; noact.classList.remove('hidden'); return; }
  if (Object.keys(activeOrders).length === 0) {
    await restoreActiveOrders();
  }

  const entries = Object.entries(activeOrders);
  const n = entries.length;
  count.textContent = n + ' active';

  if (badge) {
    if (n > 0) { badge.textContent = n; badge.classList.remove('hidden'); }
    else        badge.classList.add('hidden');
  }

  if (!n) {
    wrap.innerHTML = '';
    noact.classList.remove('hidden');
    return;
  }
  noact.classList.add('hidden');

  wrap.innerHTML = entries.map(([orderId, entry]) => {
    const o    = entry.order;
    const step = entry.step;
    const name  = getCustomerName(o);
    const addr  = getAddress(o);
    const phone = (o.shipping && o.shipping.phone) || '—';

    const nextBtn = step < STEPS.length - 1
      ? `<button class="btn btn-primary" style="flex:1" onclick="advanceStep('${orderId}')">${step === STEPS.length - 2 ? '📸 Upload Proof & Deliver' : '→ ' + STEPS[step + 1]}</button>`
      : `<div style="color:var(--success);font-family:var(--mono);font-size:12px">✓ DELIVERED</div>`;

    return `
      <div class="active-card" id="active-card-${orderId}">
        <div class="active-card-header">
          <div class="active-card-title">ACTIVE DELIVERY</div>
          <div class="active-card-id">${orderId}</div>
        </div>
        <div class="active-card-body">
          <div class="step-bar">
            ${STEPS.map((s, i) => `
              <div class="step-item">
                <div class="step-dot ${i < step ? 'done' : i === step ? 'current' : ''}">${i < step ? '✓' : i + 1}</div>
                <div class="step-label ${i === step ? 'active' : ''}">${STEP_LABELS[i]}</div>
              </div>
              ${i < STEPS.length - 1 ? `<div class="step-line ${i < step ? 'done' : ''}"></div>` : ''}
            `).join('')}
          </div>
          <div class="delivery-field"><label>Customer</label><span>${name}</span></div>
          <div class="delivery-field"><label>Phone</label><span>${phone}</span></div>
          <div class="delivery-field"><label>Address</label><span>📍 ${addr}</span></div>
          <div class="delivery-field"><label>Total to Collect</label><span style="color:var(--accent);font-family:var(--mono);font-size:16px">₱${(o.total || 0).toLocaleString()} · ${(o.payment || '').toUpperCase()}</span></div>
          <!-- Mini map -->
          <div class="delivery-field">
            <label>Map</label>
            <div id="card-map-${orderId}" style="width:100%;height:150px;border-radius:4px;overflow:hidden;background:var(--surface2);border:1px solid var(--border);cursor:pointer" onclick="openOrderMapModal('${orderId}')"></div>
            <div style="display:flex;justify-content:flex-end;margin-top:4px">
              <button class="btn btn-xs btn-ghost" onclick="openOrderMapModal('${orderId}')">🗺 Full Map →</button>
            </div>
          </div>
        </div>
        <div class="active-card-actions">
          ${nextBtn}
          ${step > 0 && step < STEPS.length - 1
            ? `<button class="btn btn-danger btn-sm" onclick="cancelDelivery('${orderId}')">Cancel</button>`
            : ''}
        </div>
      </div>`;
  }).join('');

  // Render mini maps for each active card after DOM update
  setTimeout(() => {
    for (const [orderId, entry] of entries) {
      renderCardMap(orderId, getAddress(entry.order));
    }
  }, 80);
}

function advanceStep(orderId) {
  const entry = activeOrders[orderId];
  if (!entry) return;
  if (entry.step < STEPS.length - 2) {
    entry.step++;
    renderActive();
  } else {
    openProofModal(orderId);
  }
}

// ══════════════════════════════════════════════════════════
//  OPENSTREETMAP / LEAFLET  helpers
// ══════════════════════════════════════════════════════════
const _geocodeCache = {};

async function geocodeAddress(addr) {
  if (!addr || addr === '—') return null;
  if (_geocodeCache[addr]) return _geocodeCache[addr];
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ph&q=${encodeURIComponent(addr)}`;
    const res  = await fetch(url, { headers: { 'Accept-Language': 'en' } });
    const data = await res.json();
    if (data && data[0]) {
      const result = { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon), display: data[0].display_name };
      _geocodeCache[addr] = result;
      return result;
    }
  } catch (e) { /* silent fail */ }
  return null;
}

// Dark tile layer for OSM (matches app theme)
function createDarkTileLayer() {
  return L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '© <a href="https://openstreetmap.org">OSM</a> © <a href="https://carto.com">CARTO</a>',
    subdomains: 'abcd', maxZoom: 19
  });
}

// Accent-colored pin icon
function accentIcon(color = '#00c2ff') {
  return L.divIcon({
    className: '',
    html: `<div style="width:14px;height:14px;border-radius:50%;background:${color};border:3px solid #fff;box-shadow:0 0 0 2px ${color}40,0 2px 8px rgba(0,0,0,.5)"></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

// ── MAIN MAP TAB ──────────────────────────────────────────
let _mainMap        = null;
let _mainMapMarkers = {};

async function renderMapTab() {
  const noActive = document.getElementById('map-no-active');
  const mapWrap  = document.getElementById('map-tab-inner');
  const entries  = Object.entries(activeOrders);

  if (!entries.length) {
    mapWrap.style.display = 'none';
    noActive.classList.remove('hidden');
    return;
  }
  noActive.classList.add('hidden');
  mapWrap.style.display = 'block';

  // Init map once
  if (!_mainMap) {
    _mainMap = L.map('main-map', { zoomControl: true }).setView([7.1907, 125.4553], 13); // Davao default
    createDarkTileLayer().addTo(_mainMap);
  }

  // Clear old markers
  Object.values(_mainMapMarkers).forEach(m => _mainMap.removeLayer(m));
  _mainMapMarkers = {};

  const bounds = [];

  for (const [orderId, entry] of entries) {
    const addr = getAddress(entry.order);
    const name = getCustomerName(entry.order);
    const geo  = await geocodeAddress(addr);
    if (geo) {
      const marker = L.marker([geo.lat, geo.lng], { icon: accentIcon('#00c2ff') })
        .addTo(_mainMap)
        .bindPopup(`<div style="font-family:monospace;font-size:12px;color:#000"><b>${orderId}</b><br>${name}<br>${addr}</div>`);
      _mainMapMarkers[orderId] = marker;
      bounds.push([geo.lat, geo.lng]);
    }
  }

  if (bounds.length === 1) {
    _mainMap.setView(bounds[0], 15);
  } else if (bounds.length > 1) {
    _mainMap.fitBounds(bounds, { padding: [40, 40] });
  }

  // Force re-render (Leaflet quirk when tab was hidden)
  setTimeout(() => _mainMap && _mainMap.invalidateSize(), 120);
}

function refreshMapTab() {
  if (_mainMap) {
    Object.values(_mainMapMarkers).forEach(m => _mainMap.removeLayer(m));
    _mainMapMarkers = {};
  }
  renderMapTab();
}

// ── MINI MAP in bottom sheet ──────────────────────────────
let _sheetMap = null;

async function renderSheetMap(addr, containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;

  // Destroy previous instance if any
  if (_sheetMap) { _sheetMap.remove(); _sheetMap = null; }

  const geo = await geocodeAddress(addr);
  if (!geo) {
    container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text3);font-size:12px;font-family:var(--mono)">📍 Map unavailable for this address</div>`;
    return;
  }

  _sheetMap = L.map(containerId, { zoomControl: false, attributionControl: true, dragging: true, scrollWheelZoom: false })
    .setView([geo.lat, geo.lng], 15);
  createDarkTileLayer().addTo(_sheetMap);
  L.marker([geo.lat, geo.lng], { icon: accentIcon('#00c2ff') })
    .addTo(_sheetMap)
    .bindPopup(`<span style="font-size:12px;color:#000">${addr}</span>`)
    .openPopup();
  setTimeout(() => _sheetMap && _sheetMap.invalidateSize(), 100);
}

// ── MINI MAP in active delivery card ─────────────────────
const _cardMaps = {};  // orderId → leaflet map instance

async function renderCardMap(orderId, addr) {
  const containerId = `card-map-${orderId}`;
  const container   = document.getElementById(containerId);
  if (!container) return;

  // Destroy previous instance for same orderId if re-rendering
  if (_cardMaps[orderId]) { _cardMaps[orderId].remove(); delete _cardMaps[orderId]; }

  const geo = await geocodeAddress(addr);
  if (!geo) {
    container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text3);font-size:11px;font-family:var(--mono)">📍 Location not found</div>`;
    return;
  }

  const map = L.map(containerId, { zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false })
    .setView([geo.lat, geo.lng], 15);
  createDarkTileLayer().addTo(map);
  L.marker([geo.lat, geo.lng], { icon: accentIcon('#ff6b35') }).addTo(map);
  _cardMaps[orderId] = map;
  setTimeout(() => map.invalidateSize(), 100);
}

// Open full-screen map modal for a single active order
async function openOrderMapModal(orderId) {
  const entry = activeOrders[orderId];
  if (!entry) return;
  const addr = getAddress(entry.order);
  const name = getCustomerName(entry.order);

  const existing = document.getElementById('map-modal-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'map-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:8000;background:#0a0a0a;display:flex;flex-direction:column';
  overlay.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;background:var(--surface);border-bottom:1px solid var(--border);flex-shrink:0">
      <div>
        <div style="font-family:var(--display);font-size:18px;letter-spacing:1px;color:var(--accent)">📍 ${orderId}</div>
        <div style="font-size:12px;color:var(--text2);margin-top:2px">${name} · ${addr}</div>
      </div>
      <button onclick="closeOrderMapModal()" style="background:none;border:1px solid var(--border2);color:var(--text2);padding:6px 12px;border-radius:4px;cursor:pointer;font-size:12px">✕ Close</button>
    </div>
    <div id="full-order-map" style="flex:1;width:100%"></div>
    <div style="padding:12px 16px;background:var(--surface);border-top:1px solid var(--border)">
      <a href="https://www.openstreetmap.org/directions?to=${encodeURIComponent(addr)}" target="_blank"
         style="display:block;text-align:center;padding:11px;background:var(--accent);color:#000;border-radius:4px;font-size:13px;font-weight:700;text-decoration:none">
        🗺 Open Directions in OSM
      </a>
    </div>`;
  document.body.appendChild(overlay);

  const geo = await geocodeAddress(addr);
  const center = geo ? [geo.lat, geo.lng] : [7.1907, 125.4553];
  const fullMap = L.map('full-order-map', { zoomControl: true })
    .setView(center, geo ? 16 : 12);
  createDarkTileLayer().addTo(fullMap);
  if (geo) {
    L.marker([geo.lat, geo.lng], { icon: accentIcon('#ff6b35') })
      .addTo(fullMap)
      .bindPopup(`<b style="font-size:12px;color:#000">${name}</b><br><span style="font-size:11px;color:#333">${addr}</span>`)
      .openPopup();
  }
  overlay._leafletMap = fullMap;
  setTimeout(() => fullMap.invalidateSize(), 150);
}

function closeOrderMapModal() {
  const el = document.getElementById('map-modal-overlay');
  if (el) {
    if (el._leafletMap) el._leafletMap.remove();
    el.remove();
  }
}

// ══════════════════════════════════════════════════════════
//  PROOF OF DELIVERY
// ══════════════════════════════════════════════════════════
let proofPhotoData = null;
let proofOrderId   = null;

function openProofModal(orderId) {
  proofPhotoData = null;
  proofOrderId   = orderId;
  const existing = document.getElementById('proof-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'proof-overlay';
  overlay.style.cssText = `position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:9500;display:flex;align-items:flex-end;justify-content:center`;
  overlay.innerHTML = `
    <div style="background:var(--surface,#111);border-radius:12px 12px 0 0;width:100%;max-width:480px;padding:24px 20px 36px;border-top:1px solid var(--border,#2a2a2a)">
      <div style="width:36px;height:4px;background:var(--border2,#333);border-radius:2px;margin:0 auto 18px"></div>
      <div style="font-family:var(--display,'Bebas Neue'),sans-serif;font-size:20px;letter-spacing:1px;color:var(--accent,#00c2ff);margin-bottom:4px">📸 Proof of Delivery</div>
      <div style="font-family:var(--mono);font-size:11px;color:var(--text3);margin-bottom:4px">Order: ${orderId}</div>
      <div style="font-size:12px;color:var(--text3,#555);margin-bottom:18px">A photo is required to confirm delivery.</div>
      <div id="proof-preview" style="border-radius:8px;overflow:hidden;background:var(--surface2,#1a1a1a);border:2px dashed var(--border2,#333);min-height:150px;display:flex;align-items:center;justify-content:center;margin-bottom:16px;cursor:pointer;position:relative" onclick="document.getElementById('proof-file-input').click()">
        <div id="proof-placeholder" style="text-align:center;padding:20px">
          <div style="font-size:36px;margin-bottom:8px">📷</div>
          <div style="font-size:13px;color:var(--text2,#999)">Tap to take or upload a photo</div>
        </div>
        <img id="proof-img-preview" style="display:none;width:100%;max-height:200px;object-fit:cover">
      </div>
      <input type="file" id="proof-file-input" accept="image/*" capture="environment" style="display:none" onchange="handleProofPhoto(this)">
      <div style="display:flex;gap:10px">
        <button onclick="document.getElementById('proof-file-input').click()" style="flex:1;padding:12px;background:var(--surface2,#1a1a1a);border:1px solid var(--border2,#333);color:var(--text,#f0ede8);border-radius:4px;cursor:pointer;font-size:13px;font-weight:600">📷 Choose Photo</button>
        <button id="proof-submit-btn" onclick="submitProofAndComplete()" disabled style="flex:2;padding:12px;background:var(--success,#00c96b);color:#000;border:none;border-radius:4px;cursor:not-allowed;font-size:13px;font-weight:700;opacity:.5">✓ Confirm Delivery</button>
      </div>
      <button onclick="closeProofModal()" style="width:100%;margin-top:10px;padding:10px;background:none;border:1px solid var(--border,#2a2a2a);color:var(--text2,#999);border-radius:4px;cursor:pointer;font-size:12px">Cancel</button>
    </div>`;
  document.body.appendChild(overlay);
}

function handleProofPhoto(input) {
  const file = input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    proofPhotoData = e.target.result;
    document.getElementById('proof-placeholder').style.display = 'none';
    const img = document.getElementById('proof-img-preview');
    img.src = proofPhotoData; img.style.display = 'block';
    const btn = document.getElementById('proof-submit-btn');
    btn.disabled = false; btn.style.opacity = '1'; btn.style.cursor = 'pointer';
  };
  reader.readAsDataURL(file);
}

function closeProofModal() {
  const el = document.getElementById('proof-overlay');
  if (el) el.remove();
  proofPhotoData = null;
  proofOrderId   = null;
}

async function submitProofAndComplete() {
  if (!proofPhotoData) { showToast('Please attach a delivery photo', 'error'); return; }
  if (!proofOrderId || !activeOrders[proofOrderId]) { closeProofModal(); return; }

  const entry = activeOrders[proofOrderId];
  const fee   = Math.round((entry.order.total || 0) * 0.08);

  // Push to Supabase
  await db_updateOrder(proofOrderId, {
    status       : 'delivered',
    deliveryPhoto: proofPhotoData,
  });

  completedDeliveries.push({
    ...entry.order,
    fee,
    completedAt  : new Date().toISOString(),
    deliveryPhoto: proofPhotoData,
  });

  delete activeOrders[proofOrderId];

  // Update rider record — point to next active order if any
  const nextId = Object.keys(activeOrders)[0] || null;
  await db_setRiderOrder(rider.id, nextId);

  closeProofModal();
  renderActive();
  renderHistory();
  renderEarnings();
  refreshQueue();
  showToast('Delivery completed! ✓', 'success');
  updateEarningsChip();
}

async function cancelDelivery(orderId) {
  const entry = activeOrders[orderId];
  if (!entry) return;
  await db_updateOrder(orderId, {
    status    : 'processing',
    riderId   : null,
    riderName : '',
    riderPhone: '',
    riderPlate: '',
  });
  delete activeOrders[orderId];
  const nextId = Object.keys(activeOrders)[0] || null;
  await db_setRiderOrder(rider.id, nextId);
  renderActive();
  refreshQueue();
  showToast('Delivery cancelled', 'error');
}

// ══════════════════════════════════════════════════════════
//  HISTORY
// ══════════════════════════════════════════════════════════
function renderHistory() {
  const list  = document.getElementById('history-list');
  const empty = document.getElementById('history-empty');
  const count = document.getElementById('history-count');
  count.textContent = completedDeliveries.length + ' deliveries';
  if (!completedDeliveries.length) { list.innerHTML = ''; empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');
  list.innerHTML = [...completedDeliveries].reverse().map(d => {
    const time = d.completedAt ? new Date(d.completedAt).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' }) : '—';
    const name = getCustomerName(d);
    const fee  = d.fee || 0;
    return `
      <div class="history-card">
        <div class="history-icon">✅</div>
        <div>
          <div class="history-id">${d.id}</div>
          <div class="history-customer">${name}</div>
          <div class="history-time">${time}</div>
        </div>
        <div class="history-earn">+₱${fee.toLocaleString()}</div>
      </div>`;
  }).join('');
}

// ══════════════════════════════════════════════════════════
//  EARNINGS
// ══════════════════════════════════════════════════════════
function renderEarnings() {
  const todayStr  = new Date().toLocaleDateString('en-PH');
  const today     = completedDeliveries.filter(d => new Date(d.completedAt || 0).toLocaleDateString('en-PH') === todayStr);
  const todayEarn = today.reduce((s, d) => s + (d.fee || 0), 0);
  const totalEarn = completedDeliveries.reduce((s, d) => s + (d.fee || 0), 0);
  const weekStart = new Date(); weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  const week      = completedDeliveries.filter(d => new Date(d.completedAt || 0) >= weekStart);
  const weekEarn  = week.reduce((s, d) => s + (d.fee || 0), 0);
  const avgEarn   = completedDeliveries.length ? Math.round(totalEarn / completedDeliveries.length) : 0;

  document.getElementById('earn-today').textContent = '₱' + todayEarn.toLocaleString();
  document.getElementById('earn-week').textContent  = '₱' + weekEarn.toLocaleString();
  document.getElementById('earn-trips').textContent = completedDeliveries.length;
  document.getElementById('earn-avg').textContent   = '₱' + avgEarn.toLocaleString();

  const breakEl   = document.getElementById('earnings-breakdown');
  const earnEmpty = document.getElementById('earnings-empty');
  if (!completedDeliveries.length) { breakEl.innerHTML = ''; earnEmpty.classList.remove('hidden'); return; }
  earnEmpty.classList.add('hidden');
  breakEl.innerHTML = [...completedDeliveries].reverse().map(d => `
    <div class="earn-row">
      <div>
        <div class="earn-row-id">${d.id}</div>
        <div class="earn-row-addr">📍 ${getAddress(d)}</div>
      </div>
      <div class="earn-row-val">+₱${(d.fee || 0).toLocaleString()}</div>
    </div>
  `).join('');
}

function updateEarningsChip() {
  const todayStr = new Date().toLocaleDateString('en-PH');
  const today    = completedDeliveries.filter(d => new Date(d.completedAt || 0).toLocaleDateString('en-PH') === todayStr);
  const earn     = today.reduce((s, d) => s + (d.fee || 0), 0);
  document.getElementById('earnings-chip').textContent = '₱' + earn.toLocaleString() + ' today';
}

// ══════════════════════════════════════════════════════════
//  TOAST
// ══════════════════════════════════════════════════════════
function showToast(msg, type) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className   = type ? type : '';
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 3000);
}

// ── AUTO LOGIN IF SESSION EXISTS ──
if (rider) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(bootApp, 400));
  } else {
    setTimeout(bootApp, 400);
  }
}