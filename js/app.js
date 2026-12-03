import { CONFIG } from './config.js';
import { createStore } from './store.js';
import { loadPhoto, renderStamped, canvasToJpeg, formatTime } from './photo.js';
import {
  buildMatrix, solveRoute, pathCost, fetchRouteGeometry, googleMapsLinks, toGpx,
} from './route.js';

/* global L */

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtKm = (m) => `${(m / 1000).toFixed(1)} km`;
const fmtDuration = (sec) => {
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
};
const STATUS_LABEL = { pending: 'Waiting', collected: 'Collected', not_found: 'Not found' };

let store;
let cleanup = [];

// ------------------------------------------------------------------ shell

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast'; }, isError ? 6000 : 3500);
}

function updateUserChip() {
  const name = store.getName();
  $('#user-chip').textContent = name ? `👤 ${name}` : 'Set your name';
}

function askName() {
  const dlg = $('#name-dialog');
  const input = $('#name-dialog-input');
  input.value = store.getName();
  dlg.showModal();
  dlg.onclose = () => {
    if (dlg.returnValue === 'ok' && input.value.trim()) {
      store.setName(input.value);
      updateUserChip();
      const field = $('#name');
      if (field) field.value = store.getName();
    }
  };
}

function makeMap(el, center = CONFIG.defaultCenter, zoom = CONFIG.defaultZoom) {
  const map = L.map(el, { zoomControl: true }).setView([center.lat, center.lng], zoom);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  cleanup.push(() => map.remove());
  return map;
}

const numberIcon = (n, cls = '') => L.divIcon({
  className: '', iconSize: [30, 30], iconAnchor: [15, 15],
  html: `<div class="num-pin ${cls}">${esc(n)}</div>`,
});

function reportPopup(r) {
  return `<div class="popup">
    <img src="${esc(store.photoUrl(r))}" alt="Photo of ${esc(r.category || 'appliance')}">
    <b>${esc(r.category || 'Appliance')}</b> <span class="badge ${r.status}">${STATUS_LABEL[r.status]}</span><br>
    ${r.notes ? `${esc(r.notes)}<br>` : ''}
    <small>${esc(r.username)} · ${esc(formatTime(new Date(r.created_at)))}</small></div>`;
}

/** Which day's route a report made at `date` belongs to. */
function pickupDay(date = new Date()) {
  const [h, m] = CONFIG.dayCutoff.split(':').map(Number);
  const cut = new Date(date); cut.setHours(h, m, 0, 0);
  return date > cut ? 'tomorrow' : 'today';
}

// ------------------------------------------------------------------ router

const routes = { report: viewReport, map: viewMap, route: viewRoute };

async function render() {
  cleanup.splice(0).reverse().forEach((fn) => { try { fn(); } catch (e) { console.warn(e); } });
  const name = (location.hash.match(/^#\/(\w+)/) || [])[1];
  const view = routes[name] ? name : 'report';
  document.querySelectorAll('.tabs a').forEach((a) =>
    a.classList.toggle('active', a.dataset.tab === view));
  const el = $('#view');
  el.innerHTML = '';
  try {
    await routes[view](el);
  } catch (err) {
    console.error(err);
    el.innerHTML = `<section class="card error-card"><h1>Something went wrong</h1><p>${esc(err.message)}</p></section>`;
  }
}

// ------------------------------------------------------------------ report

function viewReport(el) {
  el.innerHTML = `
    <section class="card" id="step1">
      <h1>Report an appliance</h1>
      <p class="muted">Left a fridge, washer or other appliance on the street for the municipality to collect?
        Take a photo of it where it stands. It is tagged with your name, the time and its location,
        and added to the truck's pickup route.</p>
      <label>Your name<input id="name" autocomplete="nickname" maxlength="60" placeholder="e.g. Maria K."></label>
      <div class="gps" id="gps"><span class="dot"></span><span id="gps-text">Finding your location…</span></div>
      <label class="btn btn-primary btn-big" id="take-photo" for="photo-input">📷 Take photo</label>
      <input id="photo-input" type="file" accept="image/*" capture="environment" hidden>
    </section>
    <section class="card" id="step2" hidden>
      <h2>Check and send</h2>
      <canvas id="preview" class="preview" aria-label="Tagged photo preview"></canvas>
      <div id="report-map" class="map map-small"></div>
      <p class="hint" id="map-hint">Drag the pin or tap the map if the location is off.</p>
      <label>What is it?<select id="category">
        ${CONFIG.categories.map((c) => `<option>${esc(c)}</option>`).join('')}</select></label>
      <label>Notes <span class="muted">(optional)</span>
        <textarea id="notes" maxlength="500" rows="2" placeholder="e.g. next to the green bins, by the entrance"></textarea></label>
      <div class="row">
        <button class="btn" id="retake" type="button">Retake</button>
        <button class="btn btn-primary grow" id="submit" type="button">Send report</button>
      </div>
    </section>`;

  const nameInput = $('#name', el);
  nameInput.value = store.getName();
  nameInput.addEventListener('change', () => { store.setName(nameInput.value); updateUserChip(); });

  // --- location: keep watching so the fix is fresh when the photo is taken
  let fix = null;
  let waiters = [];
  const gps = $('#gps', el), gpsText = $('#gps-text', el);
  const setGps = (cls, text) => { gps.className = `gps ${cls}`; gpsText.textContent = text; };
  if (!('geolocation' in navigator)) {
    setGps('bad', 'Location is not available on this device. You can place the pin by hand.');
  } else {
    const id = navigator.geolocation.watchPosition((p) => {
      const f = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, t: p.timestamp };
      if (!fix || f.accuracy <= fix.accuracy || f.t - fix.t > 20000) fix = f;
      setGps(fix.accuracy <= 30 ? 'good' : 'ok', `Location found (±${Math.round(fix.accuracy)} m)`);
      waiters.splice(0).forEach((w) => w(fix));
    }, (err) => {
      if (!fix) {
        setGps('bad', err.code === err.PERMISSION_DENIED
          ? 'Location permission denied. Allow it in your browser, or place the pin by hand.'
          : 'Still looking for GPS… stepping outside helps.');
      }
      if (err.code === err.PERMISSION_DENIED) waiters.splice(0).forEach((w) => w(null));
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    cleanup.push(() => navigator.geolocation.clearWatch(id));
  }
  const waitForFix = (ms) => (fix ? Promise.resolve(fix) : new Promise((resolve) => {
    waiters.push(resolve);
    setTimeout(() => resolve(fix), ms);
  }));

  // --- photo + review
  const state = { img: null, time: null, pos: null, accuracy: null, adjusted: false };
  const canvas = $('#preview', el);
  let map = null, marker = null;

  const restamp = () => renderStamped(canvas, state.img, {
    username: store.getName(), time: state.time,
    lat: state.pos?.lat, lng: state.pos?.lng, accuracy: state.accuracy, adjusted: state.adjusted,
  });

  function setPos(latlng, adjusted) {
    state.pos = { lat: latlng.lat, lng: latlng.lng };
    state.adjusted = adjusted;
    if (!marker) {
      marker = L.marker(latlng, { draggable: true, autoPan: true }).addTo(map);
      marker.on('dragend', () => setPos(marker.getLatLng(), true));
    } else {
      marker.setLatLng(latlng);
    }
    $('#map-hint', el).textContent = 'Drag the pin or tap the map if the location is off.';
    restamp();
  }

  $('#photo-input', el).addEventListener('change', async (ev) => {
    const file = ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    if (!nameInput.value.trim()) {
      toast('Please enter your name first.', true);
      nameInput.focus();
      return;
    }
    store.setName(nameInput.value);
    updateUserChip();
    state.time = new Date();
    const takeBtn = $('#take-photo', el);
    takeBtn.textContent = 'Processing…';
    try {
      state.img = await loadPhoto(file);
      if (!fix) takeBtn.textContent = 'Waiting for location…';
      const f = await waitForFix(15000);
      state.pos = null; state.accuracy = f?.accuracy ?? null; state.adjusted = false;

      $('#step1', el).hidden = true;
      $('#step2', el).hidden = false;
      if (!map) {
        map = makeMap($('#report-map', el), f || CONFIG.defaultCenter, f ? 18 : CONFIG.defaultZoom);
        map.on('click', (e) => setPos(e.latlng, true));
      }
      map.invalidateSize();
      if (f) {
        map.setView([f.lat, f.lng], 18);
        setPos({ lat: f.lat, lng: f.lng }, false);
      } else {
        restamp();
        $('#map-hint', el).textContent = 'We could not get your location. Tap the map where the appliance is.';
      }
      canvas.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      toast(err.message, true);
    } finally {
      takeBtn.textContent = '📷 Take photo';
    }
  });

  $('#retake', el).addEventListener('click', () => {
    $('#step2', el).hidden = true;
    $('#step1', el).hidden = false;
    $('#photo-input', el).click();
  });

  $('#submit', el).addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (!state.pos) { toast('Tap the map to mark where the appliance is.', true); return; }
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      restamp();
      const blob = await canvasToJpeg(canvas);
      await store.createReport({
        blob,
        username: store.getName(),
        lat: state.pos.lat,
        lng: state.pos.lng,
        accuracy_m: state.adjusted ? null : state.accuracy,
        location_adjusted: state.adjusted,
        category: $('#category', el).value,
        notes: $('#notes', el).value.trim() || null,
      });
      el.innerHTML = `
        <section class="card done">
          <div class="big-check">✓</div>
          <h1>Thank you!</h1>
          <p>Your report is on the pickup list. The truck route for <b>${pickupDay()}</b> will include it.</p>
          <div class="row">
            <a class="btn" href="#/map">See it on the map</a>
            <button class="btn btn-primary grow" id="again" type="button">Report another</button>
          </div>
        </section>`;
      $('#again', el).addEventListener('click', render);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = 'Send report';
    }
  });
}

// ------------------------------------------------------------------ map of reports

async function viewMap(el) {
  el.innerHTML = `
    <section class="card">
      <div class="row between">
        <h1>Reports</h1>
        <select id="filter" aria-label="Filter">
          <option value="pending">Waiting for pickup</option>
          <option value="today">Reported today</option>
          <option value="mine">My reports</option>
          <option value="all">All</option>
        </select>
      </div>
      <div id="map" class="map map-large"></div>
      <p id="count" class="muted"></p>
      <ul id="list" class="report-list"></ul>
    </section>`;
  const map = makeMap($('#map', el));
  const layer = L.featureGroup().addTo(map);
  const markers = new Map();

  async function load() {
    const f = $('#filter', el).value;
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    let reports = await store.listReports({
      status: f === 'pending' ? 'pending' : undefined,
      after: f === 'today' ? startOfDay : undefined,
    });
    if (f === 'mine') reports = reports.filter((r) => r.user_id === store.getUserId());

    layer.clearLayers();
    markers.clear();
    for (const r of reports) {
      const m = L.circleMarker([r.lat, r.lng], {
        radius: 9, weight: 2, color: '#fff', fillOpacity: 0.95,
        fillColor: r.status === 'pending' ? '#d9822b' : r.status === 'collected' ? '#2e8b57' : '#888',
      }).bindPopup(reportPopup(r), { maxWidth: 260 });
      m.addTo(layer);
      markers.set(r.id, m);
    }
    if (reports.length) map.fitBounds(layer.getBounds(), { padding: [30, 30], maxZoom: 17 });

    $('#count', el).textContent = reports.length
      ? `${reports.length} report${reports.length === 1 ? '' : 's'}`
      : 'No reports here yet.';
    $('#list', el).innerHTML = reports.map((r) => `
      <li data-id="${esc(r.id)}" tabindex="0">
        <img src="${esc(store.photoUrl(r))}" alt="" loading="lazy">
        <div>
          <b>${esc(r.category || 'Appliance')}</b> <span class="badge ${r.status}">${STATUS_LABEL[r.status]}</span>
          ${r.notes ? `<div class="notes">${esc(r.notes)}</div>` : ''}
          <small class="muted">${esc(r.username)} · ${esc(formatTime(new Date(r.created_at)))}</small>
        </div>
      </li>`).join('');
  }

  $('#list', el).addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    const m = li && markers.get(li.dataset.id);
    if (!m) return;
    map.setView(m.getLatLng(), 17);
    m.openPopup();
    $('#map', el).scrollIntoView({ behavior: 'smooth' });
  });
  $('#filter', el).addEventListener('change', () => load().catch((e) => toast(e.message, true)));
  await load();
}

// ------------------------------------------------------------------ route

const DEPOT_KEY = 'collector.depot', DROP_KEY = 'collector.dropoff';
const loadPoint = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};

async function viewRoute(el) {
  const ends = {
    start: loadPoint(DEPOT_KEY, CONFIG.depot),
    end: loadPoint(DROP_KEY, CONFIG.dropOff),
  };

  const operatorHtml = () => {
    if (store.mode !== 'supabase') return '';
    if (store.isOperator()) {
      return `<p class="op-status">✓ Signed in as operator · <button class="link" id="op-out" type="button">Sign out</button></p>`;
    }
    return `<details class="op-login"><summary>Operator sign-in (to mark pickups done)</summary>
      <form id="op-form" class="stack">
        <label>Email<input type="email" name="email" required autocomplete="username"></label>
        <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
        <div class="row">
          <button class="btn btn-primary grow" type="submit">Sign in</button>
          <button class="link" id="op-forgot" type="button">Forgot password?</button>
        </div>
      </form></details>`;
  };

  el.innerHTML = `
    <section class="card">
      <h1>Collection route</h1>
      <p class="muted">Plans the fastest drive for the truck through every appliance waiting for pickup.</p>
      ${operatorHtml()}
      <div class="grid2">
        <label>Day<input type="date" id="day" value="${ymd(new Date())}"></label>
        <label>Cut-off time<input type="time" id="cutoff" value="${esc(CONFIG.dayCutoff)}"></label>
      </div>
      <label class="check"><input type="checkbox" id="carry" checked> Include items still waiting from earlier days</label>
      <div class="endpoints">
        <div class="endpoint">
          <span class="num-pin start">S</span>
          <div class="grow"><b>Start</b><div class="muted" id="start-txt"></div></div>
          <button class="btn btn-sm" data-pick="start" type="button">Pick on map</button>
          <button class="btn btn-sm" data-gps="start" type="button">My location</button>
        </div>
        <div class="endpoint">
          <span class="num-pin end">E</span>
          <div class="grow"><b>Finish</b><div class="muted" id="end-txt"></div></div>
          <button class="btn btn-sm" data-pick="end" type="button">Pick on map</button>
          <button class="btn btn-sm" data-clear="end" type="button">Same as start</button>
        </div>
      </div>
      <p class="hint pick-hint" id="pick-hint" hidden></p>
      <div id="route-map" class="map map-large"></div>
      <label>Minutes per stop (loading)<input type="number" id="svc" min="0" max="60" value="${CONFIG.minutesPerStop}"></label>
      <button class="btn btn-primary btn-big" id="calc" type="button">Calculate best route</button>
    </section>
    <section class="card" id="result" hidden></section>`;

  // operator auth
  $('#op-form', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await store.signInOperator(fd.get('email'), fd.get('password'));
      toast('Signed in as operator');
      render();
    } catch (err) { toast(err.message, true); }
  });
  $('#op-forgot', el)?.addEventListener('click', async () => {
    const email = $('#op-form [name=email]', el).value.trim();
    if (!email) { toast('Enter your email first, then tap "Forgot password?".', true); return; }
    try {
      await store.sendPasswordReset(email);
      toast('If that account exists, a reset link is on its way. Open it on this device.');
    } catch (err) { toast(err.message, true); }
  });
  $('#op-out', el)?.addEventListener('click', async () => {
    await store.signOutOperator();
    render();
  });

  // map with start/end markers
  const map = makeMap($('#route-map', el), ends.start || CONFIG.defaultCenter);
  const routeLayer = L.featureGroup().addTo(map);
  const endMarkers = {};
  let picking = null;

  function drawEnds() {
    for (const k of ['start', 'end']) {
      endMarkers[k]?.remove();
      endMarkers[k] = null;
      if (ends[k]) {
        endMarkers[k] = L.marker([ends[k].lat, ends[k].lng], {
          icon: numberIcon(k === 'start' ? 'S' : 'E', k), zIndexOffset: 1000,
        }).addTo(map);
      }
    }
    const txt = (p) => `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
    $('#start-txt', el).textContent = ends.start ? (ends.start.name || txt(ends.start)) : 'Not set — pick the depot';
    $('#end-txt', el).textContent = ends.end ? (ends.end.name || txt(ends.end)) : 'Back to start';
  }
  function setEnd(k, p) {
    ends[k] = p;
    localStorage.setItem(k === 'start' ? DEPOT_KEY : DROP_KEY, JSON.stringify(p));
    drawEnds();
  }
  drawEnds();
  if (!ends.start && navigator.geolocation) {
    navigator.geolocation.getCurrentPosition((p) => map.setView([p.coords.latitude, p.coords.longitude], 13));
  }

  el.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
    picking = b.dataset.pick;
    const hint = $('#pick-hint', el);
    hint.hidden = false;
    hint.textContent = `Tap the map to set the ${picking === 'start' ? 'start (depot)' : 'finish (e.g. recycling facility)'}.`;
    $('#route-map', el).classList.add('picking');
  }));
  map.on('click', (e) => {
    if (!picking) return;
    setEnd(picking, { lat: e.latlng.lat, lng: e.latlng.lng });
    picking = null;
    $('#pick-hint', el).hidden = true;
    $('#route-map', el).classList.remove('picking');
  });
  el.querySelectorAll('[data-gps]').forEach((b) => b.addEventListener('click', () => {
    navigator.geolocation.getCurrentPosition(
      (p) => { setEnd(b.dataset.gps, { lat: p.coords.latitude, lng: p.coords.longitude }); map.setView([p.coords.latitude, p.coords.longitude], 14); },
      (err) => toast(`Could not get location: ${err.message}`, true),
      { enableHighAccuracy: true, timeout: 15000 });
  }));
  $('[data-clear="end"]', el).addEventListener('click', () => {
    ends.end = null;
    localStorage.removeItem(DROP_KEY);
    drawEnds();
  });

  $('#calc', el).addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (!ends.start) { toast('Set the truck start point first (Pick on map).', true); return; }
    btn.disabled = true;
    btn.textContent = 'Calculating…';
    try {
      const day = $('#day', el).value || ymd(new Date());
      const cutoff = $('#cutoff', el).value || CONFIG.dayCutoff;
      const before = new Date(`${day}T${cutoff}`);
      const prevCutoff = new Date(before); prevCutoff.setDate(prevCutoff.getDate() - 1);
      const reports = (await store.listReports({
        status: 'pending', before, after: $('#carry', el).checked ? undefined : prevCutoff,
      })).reverse(); // oldest first

      routeLayer.clearLayers();
      const result = $('#result', el);
      result.hidden = false;
      if (!reports.length) {
        result.innerHTML = '<h2>Nothing to collect</h2><p class="muted">No appliances are waiting for pickup for this day.</p>';
        return;
      }

      const nodes = [ends.start, ...reports, ...(ends.end ? [ends.end] : [])];
      const endIdx = ends.end ? nodes.length - 1 : 0;
      btn.textContent = 'Getting road distances…';
      const matrix = await buildMatrix(nodes, CONFIG.osrmUrl);
      btn.textContent = 'Optimising…';
      const order = solveRoute(matrix.durations, 0, endIdx);
      const ordered = order.map((i) => nodes[i]);
      btn.textContent = 'Drawing route…';
      const geo = await fetchRouteGeometry(ordered, CONFIG.osrmUrl);

      const stops = order.slice(1, -1).map((i) => nodes[i]);
      const svcMin = Math.max(0, Number($('#svc', el).value) || 0);
      renderRouteResult(result, {
        day, stops, ordered, geo, matrix,
        distance: pathCost(order, matrix.distances),
        drive: pathCost(order, matrix.durations),
        service: stops.length * svcMin * 60,
      }, map, routeLayer);
    } catch (err) {
      console.error(err);
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Calculate best route';
    }
  });
}

function renderRouteResult(el, r, map, layer) {
  const canMark = store.isOperator();
  const links = googleMapsLinks(r.ordered);
  el.innerHTML = `
    <h2>Route for ${esc(new Date(`${r.day}T12:00`).toLocaleDateString(undefined, { dateStyle: 'full' }))}</h2>
    <div class="stats">
      <div><span>${r.stops.length}</span>stops</div>
      <div><span>${fmtKm(r.distance)}</span>driving</div>
      <div><span>${fmtDuration(r.drive)}</span>drive time</div>
      <div><span>${fmtDuration(r.drive + r.service)}</span>incl. loading</div>
    </div>
    <p class="muted small">${r.matrix.source === 'osrm'
    ? 'Road distances and times from OpenStreetMap (OSRM).'
    : '⚠ Routing service unavailable — distances are straight-line estimates.'}</p>
    <div class="row wrap exports">
      ${links.map((l) => `<a class="btn btn-sm" target="_blank" rel="noopener" href="${esc(l.url)}">
        Google Maps ${links.length > 1 ? `(${l.from === 0 ? 'S' : l.from}–${l.to === r.ordered.length - 1 ? 'E' : l.to})` : ''}</a>`).join('')}
      <button class="btn btn-sm" id="gpx" type="button">Download GPX</button>
      <button class="btn btn-sm" id="print" type="button">Print</button>
    </div>
    <ol class="stops">
      ${r.stops.map((s, i) => `
        <li data-id="${esc(s.id)}" class="${s.status !== 'pending' ? 'done' : ''}">
          <span class="num-pin">${i + 1}</span>
          <img src="${esc(store.photoUrl(s))}" alt="" loading="lazy">
          <div class="grow">
            <b>${esc(s.category || 'Appliance')}</b>
            ${s.notes ? `<div class="notes">${esc(s.notes)}</div>` : ''}
            <small class="muted">${esc(s.username)} · ${esc(formatTime(new Date(s.created_at)))}</small>
            <div class="row wrap actions">
              <a class="btn btn-sm" target="_blank" rel="noopener"
                href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&travelmode=driving">Navigate</a>
              ${canMark ? `<button class="btn btn-sm btn-ok" data-status="collected" type="button">✓ Collected</button>
              <button class="btn btn-sm" data-status="not_found" type="button">Not found</button>` : ''}
            </div>
          </div>
        </li>`).join('')}
    </ol>`;

  // map
  L.polyline(r.geo.line, { color: '#1f6feb', weight: 5, opacity: 0.8 }).addTo(layer);
  const stopMarkers = r.stops.map((s, i) =>
    L.marker([s.lat, s.lng], { icon: numberIcon(i + 1) })
      .bindPopup(reportPopup(s), { maxWidth: 260 }).addTo(layer));
  map.fitBounds(L.latLngBounds(r.ordered.map((p) => [p.lat, p.lng])), { padding: [30, 30] });

  el.querySelector('#gpx').addEventListener('click', () => {
    const points = [
      { ...r.ordered[0], label: 'Start' },
      ...r.stops.map((s, i) => ({ lat: s.lat, lng: s.lng, label: `${i + 1}. ${s.category || 'Appliance'}`, desc: s.notes })),
      { ...r.ordered.at(-1), label: 'Finish' },
    ];
    const blob = new Blob([toGpx(`Pickup route ${r.day}`, points, r.geo.line)], { type: 'application/gpx+xml' });
    const a = Object.assign(document.createElement('a'),
      { href: URL.createObjectURL(blob), download: `pickup-route-${r.day}.gpx` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  el.querySelector('#print').addEventListener('click', () => window.print());

  el.querySelector('.stops').addEventListener('click', async (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const idx = [...li.parentNode.children].indexOf(li);
    const btn = e.target.closest('button[data-status]');
    if (!btn) {
      if (!e.target.closest('a')) { map.setView(stopMarkers[idx].getLatLng(), 17); stopMarkers[idx].openPopup(); }
      return;
    }
    btn.disabled = true;
    try {
      await store.updateStatus(li.dataset.id, btn.dataset.status);
      li.classList.add('done');
      stopMarkers[idx].setIcon(numberIcon(idx + 1, 'done'));
      toast(btn.dataset.status === 'collected' ? `Stop ${idx + 1} collected` : `Stop ${idx + 1} marked not found`);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  });
}

function askNewPassword() {
  const dlg = $('#pw-dialog');
  const form = $('#pw-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const pw = $('#pw-new').value;
    if (pw !== $('#pw-confirm').value) { toast('The two passwords do not match.', true); return; }
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      await store.setPassword(pw);
      dlg.close();
      toast(store.isOperator() ? 'Password saved. You are signed in as operator.'
        : 'Password saved, but this account is not on the operators list yet.');
      render();
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
  dlg.showModal();
}

// ------------------------------------------------------------------ boot

async function main() {
  try {
    store = await createStore(CONFIG);
  } catch (err) {
    console.error(err);
    $('#view').innerHTML = `<section class="card error-card"><h1>Could not connect</h1><p>${esc(err.message)}</p></section>`;
    return;
  }
  if (store.mode === 'demo') {
    const b = $('#mode-banner');
    b.hidden = false;
    b.textContent = 'Demo mode: reports are saved only in this browser. Connect Supabase in js/config.js to share them.';
  }
  updateUserChip();
  $('#user-chip').addEventListener('click', askName);
  if (store.isPasswordRecovery()) {
    history.replaceState(null, '', `${location.pathname}#/route`);
    askNewPassword();
  }
  window.addEventListener('hashchange', render);
  render();
}

main();
