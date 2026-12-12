/* Help Us — citizen app (PWA).
   No secrets here: everything sensitive goes through the server. */
(() => {
  const C = window.FW_CONFIG, I = window.FW_I18N;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get: (k, d) => { try { return JSON.parse(localStorage.getItem("fw_" + k)) ?? d; } catch { return d; } },
    set: (k, v) => localStorage.setItem("fw_" + k, JSON.stringify(v))
  };
  let lang = store.get("lang", navigator.language?.startsWith("fr") ? "fr" : "ar");
  let T = I[lang];
  const deviceId = store.get("device", null) || (() => {
    const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
    store.set("device", id); return id;
  })();

  // ------------------------------------------------------------ state
  let kind = "smoke", photoBlob = null, ai = null;
  // pos.src = "gps" (automatic) or "manual" (tapped on a map). A manual point is never overwritten by GPS.
  let pos = null;

  // ------------------------------------------------------------ i18n
  function applyLang() {
    T = I[lang];
    document.documentElement.lang = lang; document.documentElement.dir = T.dir;
    $$("[data-t]").forEach((el) => { const v = T[el.dataset.t]; if (typeof v === "string") el.textContent = v; });
    $("#desc").placeholder = T.desc_ph;
    $("#langBtn").textContent = T.lang;
    renderKinds(); renderCmp(); renderSos(); renderTips(); renderOffboxes(); renderRisk(store.get("risk", null)); refreshResult(); updateGpsText(); drawTowers(); renderRadar(); if (ctrl) buildControl();
    renderLegend(); setTimeout(() => moveInd(true), 0);
    langListeners.forEach((f) => f(lang));
  }
  const langListeners = [];
  $("#langBtn").onclick = () => {   // smooth switch, no reload
    document.body.classList.add("switching");
    setTimeout(() => { lang = lang === "ar" ? "fr" : "ar"; store.set("lang", lang); applyLang(); document.body.classList.remove("switching"); }, 120);
  };

  function toast(msg, ms = 3500) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), ms); }

  // ------------------------------------------------------------ navigation
  function go(id) {
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === id));
    $$(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.go === id));
    if (id === "v-map") setTimeout(() => map.invalidateSize(), 50);
    if (id === "v-report") { setTimeout(() => mini.invalidateSize(), 50); startGps(); }
    if (id === "v-sos") startGps();
    if (id === "v-radar") { startGps(); renderRadar(); }
    history.replaceState(null, "", "#" + id.slice(2));
    moveInd();
  }
  $$("[data-go]").forEach((b) => b.addEventListener("click", () => go(b.dataset.go)));
  // v7: floating glass bar. The light slides under the active tab; its position is read from the
  // button itself, so it is right in Arabic (RTL) and French (LTR) and after a rotation.
  function moveInd(instant) {
    const ind = $("#tabInd"), on = $(".tabs button.on");
    if (!ind || !on) return;
    const nav = on.parentElement.getBoundingClientRect(), r = on.getBoundingClientRect();
    const w = Math.max(40, Math.min(r.width - 6, 78));
    if (instant) ind.classList.add("noanim");
    ind.style.width = w + "px";
    ind.style.transform = `translateX(${r.left - nav.left + (r.width - w) / 2}px)`;
    ind.classList.toggle("red", on.classList.contains("report"));
    if (instant) requestAnimationFrame(() => requestAnimationFrame(() => ind.classList.toggle("noanim", false)));
  }
  window.addEventListener("resize", () => moveInd(true));

  // ------------------------------------------------------------ main map
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" });
  const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 18, attribution: "Imagery © Esri" });
  const topo = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", { maxZoom: 17, subdomains: "abc", attribution: "© OpenStreetMap, SRTM — © OpenTopoMap (CC-BY-SA)" });
  // v8: offline base = a map DRAWN on the phone (grid, wilaya, forests, roads, towns, water), no tiles needed.
  const offBases = [];
  const offBase = window.HUOffline ? HUOffline.make({ theme: "light", lang: () => lang }) : L.layerGroup();
  offBases.push(offBase);
  const map = L.map("map", { layers: [osm], zoomControl: false }).setView(C.center, C.zoom);
  L.control.zoom({ position: "bottomleft" }).addTo(map);
  const riskLayer = L.imageOverlay(C.riskOverlay.url, C.riskOverlay.bounds, { opacity: 0.6 });
  const burnLayer = C.burnOverlay.bounds ? L.imageOverlay(C.burnOverlay.url, C.burnOverlay.bounds, { opacity: 0.8 }) : null;
  const localLayer = L.layerGroup().addTo(map);
  const firmsLayer = L.layerGroup().addTo(map), incLayer = L.layerGroup().addTo(map), towerLayer = L.layerGroup().addTo(map);
  let riskAvailable = false, ctrl, localGeo = null;
  // Local Tlemcen layer (cached by the service worker → works with no network). Demo positions, not official.
  function drawLocal() {
    offBases.forEach((b) => { try { if (b.redraw && b._map) b.redraw(); } catch {} });   // labels follow the language
    if (!localGeo) return;
    localLayer.clearLayers();
    const ar = lang === "ar";
    L.geoJSON(localGeo, {
      filter: (f) => f.geometry && f.properties?.kind,
      style: (f) => f.properties.kind === "road" ? { color: "#64748b", weight: 2, opacity: 0.6, dashArray: "6 4" }
        : { color: "#15803d", weight: 1, fillColor: "#22c55e", fillOpacity: 0.2 },
      pointToLayer: (f, ll) => f.properties.kind === "fire_station"
        ? L.marker(ll, { icon: L.divIcon({ className: "", html: '<div style="font-size:16px">🚒</div>', iconSize: [18, 18] }) })
        : f.properties.kind === "water" ? L.circleMarker(ll, { radius: 5, color: "#1d4ed8", fillOpacity: 0.9 })
        : L.circleMarker(ll, { radius: 3, color: "#475569", fillOpacity: 0.8 }),
      onEachFeature: (f, l) => {
        const p = f.properties;
        const kind = T["local_" + p.kind] || p.kind;
        l.bindPopup(`<b>${esc(kind)}</b><br>${esc(ar ? p.name_ar : p.name_fr)}<br><small>${esc(T.local_demo)}</small>`);
      },
    }).addTo(localLayer);
  }
  fetch("data/tlemcen_layers.geojson").then((r) => r.json()).then((g) => {
    localGeo = g; drawLocal(); offBases.forEach((b) => b.setData && b.setData(g));
  }).catch(() => {});
  // If the tile server is unreachable (offline, blocked) or the network drops, switch to the local base:
  // clicks and drags (my position, fire position, zone) keep working on it.
  if (window.HUOffline) HUOffline.attach(map, { osm, sat, topo, off: offBase }, offBase, {
    onSwitch: (why, off) => {
      if (off && !map.hasLayer(localLayer)) localLayer.addTo(map);
      toast(off ? T.map_fallback : T.map_back, 5000);
      if (off && map.getZoom() > 14) map.setZoom(14);
      document.body.classList.toggle("map-off", off);
    },
  });
  function buildControl() {
    if (ctrl) ctrl.remove();
    const o = {};
    if (riskAvailable) o[T.layers_risk] = riskLayer;
    o[T.layers_risk_est] = gridLayer;
    if (burnLayer) o[T.layers_burn] = burnLayer;
    o[T.layers_firms] = firmsLayer; o[T.layers_inc] = incLayer; o[T.layers_towers] = towerLayer; o[T.layers_local] = localLayer;
    const b = { OSM: osm, Satellite: sat };
    b[T.layers_topo] = topo; b[T.layers_offline] = offBase;
    ctrl = L.control.layers(b, o, { position: "bottomright" }).addTo(map);
    drawLocal();
  }
  fetch(C.riskOverlay.url, { method: "HEAD" }).then((r) => { if (r.ok) { riskAvailable = true; riskLayer.addTo(map); buildControl(); } }).catch(() => {});

  // v7: the risk map is NEVER empty. Without the satellite image (GEE) the map shows a grid of cells:
  // server /api/risk/grid (GIS index in the 4 wilayas, local estimate elsewhere), cached on the phone;
  // with no network at all it is computed on the phone from the local layer (forests, roads) and the
  // monthly fire-weather climatology. The source is always written in the legend.
  const gridLayer = L.layerGroup();
  const RISK_COL = ["#1a9850", "#fee08b", "#fc8d59", "#d73027"];
  const CLIMATO = [0.15, 0.15, 0.2, 0.25, 0.4, 0.6, 0.85, 0.85, 0.6, 0.4, 0.2, 0.15];
  const lvlOf = (sc) => sc >= 75 ? 3 : sc >= 50 ? 2 : sc >= 25 ? 1 : 0;
  let gridSrc = null, gridTimer = null;
  function inRing(lat, lon, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi) inside = !inside;
    }
    return inside;
  }
  const kmBetween = (a, b, c, d) => { const R = 6371, x = (d - b) * Math.PI / 180 * Math.cos((a + c) / 2 * Math.PI / 180), y = (c - a) * Math.PI / 180; return R * Math.hypot(x, y); };
  function segKm(lat, lon, a, b) {
    const k = Math.cos(lat * Math.PI / 180) * 111.32, ax = (a[0] - lon) * k, ay = (a[1] - lat) * 110.57, bx = (b[0] - lon) * k, by = (b[1] - lat) * 110.57;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy, t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  }
  function localCell(lat, lon, meteo) {   // same formula as server/risk_grid.py local_cell()
    let fk = 99, rk = null;
    for (const f of (localGeo && localGeo.features) || []) {
      const g = f.geometry, k = f.properties && f.properties.kind;
      if (!g) continue;
      if (g.type === "Polygon" && k === "forest") {
        const ring = g.coordinates[0];
        if (inRing(lat, lon, ring)) fk = 0;
        else for (const [x, y] of ring) fk = Math.min(fk, kmBetween(lat, lon, y, x));
      } else if (g.type === "LineString" && k === "road") {
        const c = g.coordinates;
        for (let i = 1; i < c.length; i++) { const d = segKm(lat, lon, c[i - 1], c[i]); rk = rk == null ? d : Math.min(rk, d); }
      }
    }
    const fuel = fk === 0 ? 1 : Math.max(0.12, 0.85 * Math.exp(-fk / 1.5));
    const ign = rk == null ? 0.25 : Math.max(0.1, Math.exp(-rk / 2.5));
    return Math.round(100 * (0.35 * meteo + 0.40 * fuel + 0.25 * ign));
  }
  function viewBox() {
    const b = map.getBounds(), c = map.getCenter();
    const hw = Math.min(1.4, (b.getEast() - b.getWest()) / 2), hh = Math.min(1.4, (b.getNorth() - b.getSouth()) / 2);
    return [c.lng - hw, c.lat - hh, c.lng + hw, c.lat + hh].map((v) => +v.toFixed(4));
  }
  function localGrid(bb, n = 10) {
    const w = store.get("risk", null), meteo = w && w.score != null ? Math.min(1, w.score / 11) : CLIMATO[new Date().getMonth()];
    const cells = [], dx = (bb[2] - bb[0]) / n, dy = (bb[3] - bb[1]) / n;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const la = bb[1] + (j + 0.5) * dy, lo = bb[0] + (i + 0.5) * dx, sc = localCell(la, lo, meteo);
      cells.push({ lat: la, lon: lo, score: sc, level: lvlOf(sc), source: "local" });
    }
    return { bbox: bb, n, dlat: dy, dlon: dx, cells, sources: ["offline"] };
  }
  function drawGrid(g, src) {
    gridLayer.clearLayers(); gridSrc = src;
    for (const c of g.cells) {
      L.rectangle([[c.lat - g.dlat / 2, c.lon - g.dlon / 2], [c.lat + g.dlat / 2, c.lon + g.dlon / 2]],
        { color: "#ffffff", weight: 0.6, opacity: 0.5, fillColor: RISK_COL[c.level], fillOpacity: 0.45, interactive: true, bubblingMouseEvents: true })
        .bindTooltip(`${T.risk_title} : ${c.score}/100 — ${T.risk_lv[c.level]}${c.std != null ? " ± " + c.std : ""}`, { sticky: true })
        .addTo(gridLayer);
    }
    renderLegend();
  }
  function renderLegend() {
    const el = $("#riskLegend"); if (!el) return;
    const on = map.hasLayer(gridLayer) || map.hasLayer(riskLayer);
    el.classList.toggle("hidden", !on);
    if (!on) return;
    const src = map.hasLayer(riskLayer) && !map.hasLayer(gridLayer) ? T.layers_risk : (gridSrc || []).map((x) => T.risk_src[x] || x).join(" + ");
    el.innerHTML = `<b>${T.risk_title}</b><div class="lg">${RISK_COL.map((c, i) => `<span><i style="background:${c}"></i>${T.risk_lv[i]}</span>`).join("")}</div><small>${esc(src)}</small>`;
  }
  async function loadGrid() {
    if (!map.hasLayer(gridLayer)) return;
    const bb = viewBox();
    if (navigator.onLine) {
      try {
        const r = await fetch(`/api/risk/grid?bbox=${bb.join(",")}&n=12`);
        const g = await r.json();
        if (!r.ok || !g.cells) throw 0;
        store.set("riskgrid", g); drawGrid(g, g.sources); return;
      } catch {}
    }
    const cached = store.get("riskgrid", null);
    const cc = cached && map.getBounds().intersects([[cached.bbox[1], cached.bbox[0]], [cached.bbox[3], cached.bbox[2]]]);
    if (cc && navigator.onLine) { drawGrid(cached, ["cache"]); return; }
    drawGrid(localGrid(bb), ["offline"]);       // never empty: computed on the phone
  }
  map.on("overlayadd overlayremove", (e) => { if (e.layer === gridLayer && e.type === "overlayadd") loadGrid(); renderLegend(); });
  map.on("moveend", () => { clearTimeout(gridTimer); gridTimer = setTimeout(loadGrid, 600); });
  // shown by default when the satellite image is not there (decided after the HEAD check)
  setTimeout(() => { if (!riskAvailable && !map.hasLayer(gridLayer)) { gridLayer.addTo(map); loadGrid(); } buildControl(); }, 1500);

  // v7: manual zone → risk prediction (two taps = rectangle). Online: server /api/risk/zone; offline: same
  // statistics computed on the phone from the local grid.
  let zoneMode = 0, zoneA = null, zoneRect = null;
  // while placing a point or drawing a zone, markers and shapes let the tap through to the map
  const setPickCls = () => $("#map").classList.toggle("picking", !!(zoneMode || picking));
  function zoneStats(g, bb) {
    const sc = g.cells.map((c) => c.score), k = sc.length, m = sc.reduce((a, b) => a + b, 0) / k;
    const sd = k > 1 ? Math.sqrt(sc.reduce((a, b) => a + (b - m) ** 2, 0) / (k - 1)) : 0;
    const area = kmBetween(bb[1], bb[0], bb[1], bb[2]) * kmBetween(bb[1], bb[0], bb[3], bb[0]);
    return { score_mean: +m.toFixed(1), std_spatial: +sd.toFixed(1), n_cells: k, score_max: Math.max(...sc),
             prob_high_pct: Math.round(100 * sc.filter((v) => v >= 50).length / k), area_km2: +area.toFixed(1),
             confidence_pct: 20, confidence_status: "préliminaire", level: lvlOf(m), sources: ["offline"] };
  }
  async function zoneDone(a, b) {
    const bb = [Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)].map((v) => +v.toFixed(5));
    if (bb[2] - bb[0] > 1 || bb[3] - bb[1] > 1) { toast(T.zone_fail + " (max 1°)"); return; }
    let z = null;
    if (navigator.onLine) {
      try { const r = await fetch("/api/risk/zone", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bbox: bb }) }); z = await r.json(); if (!r.ok) z = null; } catch {}
    }
    if (!z) z = zoneStats(localGrid(bb, 8), bb);
    zoneRect.setStyle({ color: RISK_COL[z.level], fillColor: RISK_COL[z.level], fillOpacity: 0.25, dashArray: null });
    zoneRect.bindPopup(`<b>${T.zone_title}</b><br>${T.zone_res(z)}<br><small>${esc((z.sources || []).map((x) => T.risk_src[x] || x).join(" + "))}</small>`).openPopup();
  }
  $("#zoneBtn").onclick = (e) => {
    e.stopPropagation();
    zoneMode = zoneMode ? 0 : 1; zoneA = null;
    $("#zoneBtn").classList.toggle("on", !!zoneMode); setPickCls();
    if (zoneMode) toast(T.zone_hint, 4000);
  };

  // tap on the main map → "report a fire here"
  map.on("click", (e) => {
    if (zoneMode) {                                 // drawing a zone: 1st tap = corner A, 2nd tap = corner B
      if (!zoneA) {
        zoneA = e.latlng; if (zoneRect) map.removeLayer(zoneRect);
        zoneRect = L.rectangle([zoneA, zoneA], { color: "#1d3557", weight: 2, dashArray: "6 4", fillOpacity: 0.08 }).addTo(map);
        toast(T.zone_hint2, 3000);
      } else {
        zoneRect.setBounds([zoneA, e.latlng]); const a = zoneA; zoneA = null; zoneMode = 0; $("#zoneBtn").classList.toggle("on", false); setPickCls();
        zoneDone(a, e.latlng);
      }
      return;
    }
    if (picking) { picking = false; setPickCls(); setManual(e.latlng.lat, e.latlng.lng, "manual", true); toast(T.pos_set, 3500); return; }
    const box = document.createElement("div"); box.className = "pop-actions";
    const b1 = document.createElement("button"); b1.className = "btn"; b1.textContent = T.pos_here;
    b1.onclick = () => { setManual(e.latlng.lat, e.latlng.lng, "manual", true); map.closePopup(); toast(T.pos_set, 3500); };
    const b = document.createElement("button");
    b.className = "btn danger"; b.textContent = T.report_here;
    b.onclick = () => { setManual(e.latlng.lat, e.latlng.lng); map.closePopup(); go("v-report"); };
    box.append(b1, b);
    L.popup().setLatLng(e.latlng).setContent(box).openOn(map);
  });

  // watchtowers: cached on the phone so the radar works with no network
  const towerIcon = L.divIcon({ className: "", html: '<div style="font-size:22px;filter:drop-shadow(0 1px 2px #000a)">🗼</div>', iconSize: [24, 24], iconAnchor: [12, 12] });
  function drawTowers() {
    const d = store.get("towers", null); if (!d) return;
    towerLayer.clearLayers();
    d.towers.forEach((t) => L.marker([t.lat, t.lon], { icon: towerIcon }).bindPopup(T.tower_popup(t)).addTo(towerLayer));
  }
  async function loadTowers() {
    try { const d = await (await fetch("/api/towers")).json(); if (d.towers) store.set("towers", d); } catch {}
    drawTowers();
  }

  const fireIcon = (sim) => L.divIcon({ className: "", html: `<div style="font-size:28px;filter:drop-shadow(0 1px 2px #000a)">${sim ? "🧪" : "🔥"}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });

  async function loadLayers() {
    try {
      const inc = await (await fetch("/api/incidents")).json();
      incLayer.clearLayers();
      inc.filter((i) => i.category !== "non_urgent").forEach((i) => L.marker([i.lat, i.lon], { icon: fireIcon(i.simulated) })
        .bindPopup(`<b>#${i.id}${i.simulated ? " " + T.sim : ""}</b><br>${esc(T.status[i.status] || i.status)}${i.satellite_confirmed ? "<br>" + T.sat_ok : ""}`).addTo(incLayer));
    } catch {}
    try {
      const f = await (await fetch("/api/firms")).json();
      firmsLayer.clearLayers();
      f.points.forEach((p) => L.circleMarker([p.lat, p.lon], { radius: 5, color: "#7f1d1d", fillColor: "#f97316", fillOpacity: 0.9, weight: 1 })
        .bindPopup(`NASA ${esc(p.source)}<br>${esc(p.date)} ${esc(p.time)} UTC<br>FRP ${p.frp} MW`).addTo(firmsLayer));
    } catch {}
  }

  // ------------------------------------------------------------ risk of the day (weather + HELP US model)
  function renderRisk(w) {
    if (!w) return;
    $("#riskBanner").className = "risk l" + w.level;
    $("#riskLevel").textContent = T.risk_levels[w.level];
    $("#riskDetail").textContent = T.risk_detail(w);
    const ml = w.ml;
    if (ml && ml.available) { $("#mlLine").textContent = T.ml_line(ml); $("#mlLine").classList.remove("hidden"); }
    else $("#mlLine").classList.add("hidden");
  }
  async function loadRisk() {
    const [lat, lon] = pos ? [pos.lat, pos.lon] : C.center;
    try {
      const w = await (await fetch(`/api/risk?lat=${lat}&lon=${lon}`)).json();
      if (w.error) throw 0;
      store.set("risk", w); renderRisk(w);
    } catch { renderRisk(store.get("risk", null)); }
  }

  // ------------------------------------------------------------ position (GPS works without internet)
  const mini = L.map("miniMap", { zoomControl: false, attributionControl: false }).setView(C.center, 9);
  const miniOsm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png").addTo(mini);
  if (window.HUOffline) {   // v8: the small map is drawn locally too when there is no network
    const miniOff = HUOffline.make({ theme: "light", lang: () => lang });
    offBases.push(miniOff); if (localGeo) miniOff.setData(localGeo);
    HUOffline.attach(mini, { miniOsm, miniOff }, miniOff, { threshold: 2, onSwitch: (why, off) => { $("#miniMap").classList.toggle("off", off); if (off && mini.getZoom() > 13) mini.setZoom(13); } });
  }
  const pinIcon = L.divIcon({ className: "", html: '<div class="me-pin"><div class="me-dot"></div><b>📍</b></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
  const pin = L.marker(C.center, { draggable: true, icon: pinIcon, zIndexOffset: 900 });
  pin.on("dragend", () => { const p = pin.getLatLng(); setManual(p.lat, p.lng); });
  mini.on("click", (e) => setManual(e.latlng.lat, e.latlng.lng));
  // v7: "my position" is ONE value used everywhere (report, big map, SMS, offline boxes, radar, risk).
  // Sources: GPS, a tap / drag on either map, or coordinates typed by hand. A hand-placed position
  // stays (saved on the phone for 6 h) until the citizen asks for the GPS again.
  const meIcon = L.divIcon({ className: "", html: '<div class="me-dot"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
  const me = L.marker(C.center, { icon: meIcon, draggable: true, zIndexOffset: 900, title: "" });
  const meAcc = L.circle(C.center, { radius: 1, color: "#2563eb", weight: 1, fillOpacity: 0.08, interactive: false });
  me.on("dragend", () => { const p = me.getLatLng(); setManual(p.lat, p.lng, "manual", true); toast(T.pos_set, 3000); });
  let picking = false, riskTimer = null;
  function posChanged(flyMain) {
    pin.setLatLng([pos.lat, pos.lon]).addTo(mini);
    me.setLatLng([pos.lat, pos.lon]).addTo(map).bindTooltip(T.pos_drag);
    if (pos.acc) meAcc.setLatLng([pos.lat, pos.lon]).setRadius(pos.acc).addTo(map); else map.removeLayer(meAcc);
    if (flyMain) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 13));
    if (document.activeElement !== $("#latIn") && document.activeElement !== $("#lonIn")) {
      $("#latIn").value = pos.lat.toFixed(5); $("#lonIn").value = pos.lon.toFixed(5);
    }
    if (pos.src !== "gps") store.set("pos", { ...pos, t: Date.now() });
    updateGpsText(); renderOffboxes();
    if (typeof renderRadar === "function") try { renderRadar(); } catch {}
    clearTimeout(riskTimer); riskTimer = setTimeout(loadRisk, 1500);   // risk banner of the new place
  }
  function setManual(lat, lon, src = "manual", keepMini) {
    pos = { lat: +lat, lon: +lon, acc: null, src };
    if (!keepMini || $("#v-report").classList.contains("active")) mini.setView([pos.lat, pos.lon], Math.max(mini.getZoom(), 14));
    else mini.setView([pos.lat, pos.lon], Math.max(mini.getZoom(), 14), { animate: false });
    posChanged(false);
  }
  function setGps(p, force) {
    if (!force && pos && pos.src !== "gps") return;   // keep the point the citizen placed by hand
    pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), src: "gps" };
    if (force || !mini._fwCentered) { mini.setView([pos.lat, pos.lon], 15); mini._fwCentered = true; }
    posChanged(!!force);
  }
  function updateGpsText() {
    if (!pos) { $("#gpsOut").textContent = gpsWatch != null ? T.gps_wait : T.gps_fail; const ms = $("#meSrc"); if (ms) ms.textContent = T.me_src_lbl(null); return; }
    const ll = ` \u2066(${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)})\u2069`;   // isolate LTR numbers in Arabic text
    $("#gpsOut").textContent = (pos.src === "manual" ? T.pos_manual : pos.src === "typed" ? T.pos_typed : T.gps_ok(pos.acc)) + ll;
    const ms = $("#meSrc"); if (ms) { ms.textContent = T.me_src_lbl(pos.src); ms.dataset.src = pos.src; }
    const mb = $("#meBox"); if (mb) { mb.classList.remove("flash"); void mb.offsetWidth; mb.classList.add("flash"); }
    drawBearing();
  }
  function parseCoord(v) { const x = parseFloat(String(v).replace(",", ".").replace(/[^\d.\-]/g, "")); return isFinite(x) ? x : NaN; }
  $("#posApply").onclick = () => {
    let a = $("#latIn").value.trim(), b = $("#lonIn").value.trim();
    const both = a.match(/^\s*(-?\d+(?:[.,]\d+)?)\s*[;, ]\s*(-?\d+(?:[.,]\d+)?)\s*$/);   // "34.85, -1.35" pasted in one box
    if (both && !b) { a = both[1]; b = both[2]; }
    const lat = parseCoord(a), lon = parseCoord(b);
    if (!(lat >= 18 && lat <= 38 && lon >= -9 && lon <= 12.5)) { toast(T.pos_bad, 4000); return; }
    $("#latIn").blur(); $("#lonIn").blur();
    setManual(lat, lon, "typed"); toast(T.pos_set, 3500);
  };
  $("#gpsRetake").onclick = async () => {
    toast(T.pos_gps_again, 2500); store.set("pos", null);
    if (pos && pos.src !== "gps") pos = null;
    mini._fwCentered = false;
    try { setGps(await oneFix(), true); toast(T.pos_set, 3000); } catch { updateGpsText(); toast(T.gps_fail, 4000); }
    if (gpsWatch == null) startGps();
  };
  $("#posPick").onclick = () => { picking = true; setPickCls(); go("v-map"); if (pos) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 13)); toast(T.pos_pick_toast, 5000); };
  { const sp = store.get("pos", null); if (sp && sp.lat && Date.now() - (sp.t || 0) < 6 * 3600e3) setTimeout(() => setManual(sp.lat, sp.lon, sp.src || "manual", true), 0); }
  let gpsWatch = null;
  function startGps() {
    if (gpsWatch != null || !navigator.geolocation) { updateGpsText(); return; }
    gpsWatch = navigator.geolocation.watchPosition(setGps, () => { gpsWatch = null; updateGpsText(); },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 15000 });
    updateGpsText();
  }
  const oneFix = () => new Promise((ok, ko) => navigator.geolocation
    ? navigator.geolocation.getCurrentPosition(ok, ko, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 })
    : ko(new Error("no geolocation")));

  // ------------------------------------------------------------ offline box: call 14 / 1070, SMS with GPS
  function smsText() {
    const lat = pos.lat.toFixed(5), lon = pos.lon.toFixed(5);
    // human-readable part in the citizen's language + one machine line parsed by the server (/api/sms/inbound)
    return T.sms_body(T.kinds[kind], lat, lon, pos.acc, pos.src) + `\n#FW ${kind} ${lat},${lon}`;
  }
  function smsHref() {
    const n = C.smsGatewayNumber || "";
    // "?body=" works on Android and on current iOS
    return `sms:${n}?body=${encodeURIComponent(smsText())}`;
  }
  function renderOffboxes() {
    const e = C.emergency;
    $$("[data-offbox]").forEach((box) => {
      box.innerHTML = `
        <h3>${T.off_title}</h3><p>${T.off_help}</p>
        <div class="row">
          <a class="call pc" href="tel:${e.civilProtection}"><b>${e.civilProtection}</b>${T.off_call_pc}</a>
          <a class="call forest" href="tel:${e.forests}"><b>${e.forests}</b>${T.off_call_forest}</a>
        </div>
        <a class="btn big sms" data-sms href="${pos ? smsHref() : "#"}">${T.off_sms}</a>
        <p class="pos">${pos ? T.off_pos(pos.src, pos.lat.toFixed(5), pos.lon.toFixed(5), pos.acc) : T.off_pos_none}</p>`;
      box.querySelector("[data-sms]").addEventListener("click", async (ev) => {
        if (pos) return;               // href already holds the message
        ev.preventDefault();
        try { setGps(await oneFix()); location.href = smsHref(); }
        catch { toast(T.gps_fail); go("v-report"); }
      });
    });
  }

  // in the report screen the offline box sits on top when offline, under the send button when online
  function placeReportOffbox() {
    const box = $("#reportOffbox"), view = $("#v-report");
    if (!navigator.onLine) view.insertBefore(box, view.firstElementChild);
    else $("#sendBtn").after(box);
  }

  // automatic prompt when internet drops
  function showOffSheet() { $("#offSheet").classList.remove("hidden"); startGps(); }
  $("#offSheetClose").onclick = () => $("#offSheet").classList.add("hidden");
  $("#offSheetRadar").onclick = () => { $("#offSheet").classList.add("hidden"); go("v-radar"); };
  $("#offSheet").addEventListener("click", (e) => { if (e.target.id === "offSheet") $("#offSheet").classList.add("hidden"); });
  window.addEventListener("offline", () => { $("#offline").classList.remove("hidden"); placeReportOffbox(); showOffSheet(); renderRadar(); if (navigator.vibrate) navigator.vibrate(200); });
  window.addEventListener("online", () => { $("#offline").classList.add("hidden"); placeReportOffbox(); $("#offSheet").classList.add("hidden"); flushQueue(); loadRisk(); loadLayers(); });

  // ------------------------------------------------------------ report form
  function renderKinds() {
    $("#kinds").innerHTML = "";
    Object.entries(T.kinds).forEach(([k, label]) => {
      const b = document.createElement("button"); b.textContent = label; b.className = (k === kind ? "on" : "") + (k === "suspect" ? " suspect" : "");
      b.onclick = () => { kind = k; renderKinds(); renderOffboxes(); }; $("#kinds").appendChild(b);
    });
    $("#suspectNote").textContent = T.suspect_note;
    $("#suspectNote").classList.toggle("hidden", kind !== "suspect");
    $("#compassCard").classList.toggle("hidden", kind === "suspect");
  }

  // ------------------------------------------------------------ digital compass (DeviceOrientation + manual fallback)
  // heading = where the top of the phone points (0 = North, clockwise). Sent as azimuth_deg with a
  // "far" report so the server can cross several bearings (triangulation) and locate distant smoke.
  let heading = null, headingSrc = null, hx = 0, hy = 0, compassOn = false;
  const dir8 = (d) => DIRS[lang][Math.round(((d % 360) + 360) % 360 / 45) % 8];
  const dir8s = (d) => ["N", "NE", "E", "SE", "S", "SO", "O", "NO"][Math.round(((d % 360) + 360) % 360 / 45) % 8];
  function drawRose() {
    let g = "";
    for (let d = 0; d < 360; d += 10) {
      const big = d % 30 === 0, r1 = big ? 70 : 76, a = d * Math.PI / 180;
      g += `<line x1="${100 + r1 * Math.sin(a)}" y1="${100 - r1 * Math.cos(a)}" x2="${100 + 84 * Math.sin(a)}" y2="${100 - 84 * Math.cos(a)}" stroke="#1d3557" stroke-width="${big ? 2 : 1}"/>`;
    }
    [["N", 0, "#d62828"], ["E", 90, "#1d3557"], ["S", 180, "#1d3557"], [lang === "ar" ? "O" : "O", 270, "#1d3557"]].forEach(([t, d, c]) => {
      const a = d * Math.PI / 180;
      g += `<text x="${100 + 56 * Math.sin(a)}" y="${106 - 56 * Math.cos(a)}" font-size="18" font-weight="800" text-anchor="middle" fill="${c}">${t}</text>`;
    });
    $("#dialRose").innerHTML = `<circle cx="100" cy="100" r="88" fill="#f8fafc" stroke="#1d3557" stroke-width="3"/>${g}`;
  }
  // v7: the compass measures what the citizen chooses: smoke, fire, flame spread or wind (coming from).
  // Each mode keeps its own value; smoke / fire are bearings for triangulation, spread and wind help
  // the dashboard predict where the fire goes.
  const CMP_ICON = { smoke: "💨", fire: "🔥", spread: "➡️", wind: "🌬️" };
  const CMP_COL = { smoke: "#64748b", fire: "#d62828", spread: "#f77f00", wind: "#2563eb" };
  let cmode = store.get("cmode", "smoke");
  const cvals = {};
  function renderCmp() {
    const box = $("#cmpModes"); if (!box) return;
    box.innerHTML = "";
    Object.entries(T.cmp_modes).forEach(([k, label]) => {
      const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.setAttribute("role", "radio");
      b.className = k === cmode ? "on" : ""; b.setAttribute("aria-checked", k === cmode);
      b.style.setProperty("--mc", CMP_COL[k]);
      b.onclick = () => { cmode = k; store.set("cmode", k); if (cvals[k] != null && headingSrc !== "sensor") { heading = cvals[k]; $("#azSlider").value = Math.round(heading); } renderCmp(); };
      box.appendChild(b);
    });
    $("#cmpHelp").textContent = T.cmp_help_mode[cmode];
    $("#farWrap").classList.toggle("hidden", !(cmode === "smoke" || cmode === "fire"));
    $("#windMeteoBtn").classList.toggle("hidden", cmode !== "wind");
    showHeading();
  }
  function renderSaved() {
    const parts = Object.keys(CMP_ICON).filter((k) => cvals[k] != null).map((k) => `${CMP_ICON[k]} ${T.cmp_long[k]} ${Math.round(cvals[k])}° ${dir8s(cvals[k])}`);
    $("#cmpSaved").innerHTML = `<b>${T.cmp_saved}</b> ${parts.length ? esc(parts.join(" • ")) : T.cmp_none}` +
      (parts.length ? ` <button type="button" class="linkbtn" id="cmpReset">${T.cmp_reset}</button>` : "");
    const r = $("#cmpReset"); if (r) r.onclick = () => { Object.keys(cvals).forEach((k) => delete cvals[k]); renderSaved(); };
  }
  function showHeading() {
    const ok = heading != null;
    const h = ok ? Math.round(heading) % 360 : 0;
    if (ok) cvals[cmode] = h;
    const icon = CMP_ICON[cmode], lbl = T.cmp_long[cmode];
    $("#dialRose").style.transform = `rotate(${-h}deg)`;
    $("#hdgMode").textContent = `${icon} ${lbl}`;
    $("#hdgMode").style.color = CMP_COL[cmode];
    $("#hdgDeg").textContent = ok ? `${h}°` : "--°";
    $("#hdgDir").textContent = ok ? `${dir8s(h)} · ${dir8(h)}` : "—";
    $("#hdgSrc").textContent = ok ? (headingSrc === "sensor" ? T.compass_sensor : headingSrc === "meteo" ? "météo / الأرصاد" : T.compass_manual_src) : "";
    $("#mapCompassNeedle").setAttribute("transform", `rotate(${-h} 32 32)`);
    $("#mapCompassDeg").textContent = ok ? `${icon} ${h}° ${dir8s(h)}` : "--°";
    $("#camHud").textContent = ok ? `${icon} ${lbl} ${h}° ${dir8s(h)}` : "🧭 --°";
    $("#compassCard").style.setProperty("--mc", CMP_COL[cmode]);
    const di = $("#dialIcon"); if (di) di.textContent = icon;
    renderSaved(); drawBearing();
  }
  // v8: "where is the fire?" — here (same as my position) or far (bearing from my position, drawn on both maps)
  const bearingMain = L.layerGroup().addTo(map), bearingMini = L.layerGroup();
  function destPoint(lat, lon, brg, km) {
    const R = 6371, d = km / R, b = brg * Math.PI / 180, p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
  }
  let bearingReady = false;
  function drawBearing() {
    if (!bearingReady) return;   // called early by the GPS code, before the maps below exist
    if (!bearingMini._map) bearingMini.addTo(mini);
    bearingMain.clearLayers(); bearingMini.clearLayers();
    const far = $("#farChk").checked;
    const b = cvals.fire ?? cvals.smoke;
    const note = $("#fireFarNote");
    if (note) { note.classList.toggle("hidden", !far); note.textContent = T.fire_far_note(b == null ? null : `${Math.round(b)}° ${dir8s(b)}`); }
    if (!far || b == null || !pos) return;
    const end = destPoint(pos.lat, pos.lon, b, 6);
    for (const g of [bearingMain, bearingMini]) {
      L.polyline([[pos.lat, pos.lon], end], { color: "#d62828", weight: 3, dashArray: "8 6", interactive: false }).addTo(g);
      L.marker(end, { interactive: false, icon: L.divIcon({ className: "", html: '<div class="far-end">🔥?</div>', iconSize: [30, 20], iconAnchor: [15, 10] }) }).addTo(g);
    }
  }
  function syncFire() {
    const far = $("#farChk").checked;
    $("#fireHere").classList.toggle("on", !far); $("#fireFar").classList.toggle("on", far);
    $("#fireHere").setAttribute("aria-checked", !far); $("#fireFar").setAttribute("aria-checked", far);
    drawBearing();
  }
  $("#fireHere").onclick = () => { $("#farChk").checked = false; syncFire(); };
  $("#fireFar").onclick = () => {
    $("#farChk").checked = true;
    if (!(cmode === "smoke" || cmode === "fire")) { cmode = "smoke"; store.set("cmode", cmode); renderCmp(); }
    syncFire();
    if (heading == null) { $("#compassCard").scrollIntoView({ behavior: "smooth", block: "center" }); toast(T.fire_far_note(null), 4000); }
  };
  $("#farChk").addEventListener("change", syncFire);
  bearingReady = true;
  $("#windMeteoBtn").onclick = () => {
    const w = store.get("risk", null), d = w && w.now && w.now.wind_from_deg;
    if (d == null) { toast(T.cmp_wind_none, 3500); return; }
    heading = d; headingSrc = "meteo"; $("#azSlider").value = Math.round(d); showHeading();
  };
  function onOrient(e) {
    let h = null;
    if (e.webkitCompassHeading != null) h = e.webkitCompassHeading;                 // iOS: true heading
    else if (e.absolute && e.alpha != null) h = 360 - e.alpha;                       // Android absolute
    if (h == null) return;
    h = (h + ((screen.orientation && screen.orientation.angle) || 0)) % 360;
    // circular smoothing
    const a = h * Math.PI / 180;
    hx = hx * 0.8 + Math.sin(a) * 0.2; hy = hy * 0.8 + Math.cos(a) * 0.2;
    heading = (Math.atan2(hx, hy) * 180 / Math.PI + 360) % 360; headingSrc = "sensor";
    $("#azSlider").value = Math.round(heading);
    showHeading();
  }
  async function startCompass() {
    if (compassOn) return;
    try {
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== "granted") throw new Error("denied");
      }
    } catch { toast(T.compass_denied, 5000); return; }
    compassOn = true;
    window.addEventListener("ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation", onOrient);
    setTimeout(() => { if (headingSrc !== "sensor") toast(T.compass_none, 5000); }, 2500);
  }
  $("#compassBtn").onclick = startCompass;
  $("#mapCompass").onclick = () => { startCompass(); };
  $("#azSlider").oninput = (e) => { heading = +e.target.value; headingSrc = "manual"; showHeading(); };
  drawRose(); renderCmp();

  async function shrink(file, max = 1280) {   // compress before upload (slow networks)
    const img = await createImageBitmap(file);
    const s = Math.min(1, max / Math.max(img.width, img.height));
    const cv = document.createElement("canvas"); cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
    cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
    return new Promise((r) => cv.toBlob(r, "image/jpeg", 0.8));
  }

  $("#photo").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    photoBlob = await shrink(f);
    const url = URL.createObjectURL(photoBlob);
    $("#preview").src = url; $("#preview").classList.remove("hidden");
    ai = null;
    if (C.modelUrl) {
      $("#aiOut").classList.remove("hidden"); $("#aiOut").textContent = T.ai_checking;
      try {
        const img = new Image(); img.src = url; await img.decode();
        ai = await classify(img);
        $("#aiOut").textContent = T.ai_result(T.ai_labels[ai.label] || ai.label, Math.round(ai.score * 100));
        if (ai.label === "feu") kind = "flames"; renderKinds();
      } catch { $("#aiOut").classList.add("hidden"); }
    }
  };

  // ------------------------------------------------------------ AI on the phone (Teachable Machine)
  let model = null;
  const loadScript = (src) => new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = ko; document.head.appendChild(s); });
  async function getModel() {
    if (model) return model;
    if (!window.tmImage) {
      await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@1.3.1/dist/tf.min.js");
      await loadScript("https://cdn.jsdelivr.net/npm/@teachablemachine/image@0.8/dist/teachablemachine-image.min.js");
    }
    model = await tmImage.load(C.modelUrl + "model.json", C.modelUrl + "metadata.json");
    return model;
  }
  async function classify(el) {
    const m = await getModel();
    const preds = await m.predict(el);
    preds.sort((a, b) => b.probability - a.probability);
    return { label: preds[0].className.toLowerCase(), score: preds[0].probability };
  }

  // ------------------------------------------------------------ send (with offline queue)
  async function postReport(r) {
    const fd = new FormData();
    ["lat", "lon", "kind", "description", "device"].forEach((k) => fd.append(k, r[k]));
    if (r.msg_id) fd.append("msg_id", r.msg_id);
    if (r.acc != null) fd.append("accuracy", r.acc);
    if (r.ai) { fd.append("ai_label", r.ai.label); fd.append("ai_score", r.ai.score); }
    if (r.az != null) {
      fd.append("azimuth_deg", r.az); fd.append("azimuth_src", r.az_src || ""); fd.append("far", r.far ? "true" : "false");
      fd.append("obs_lat", r.lat); fd.append("obs_lon", r.lon);
    }
    if (r.cmode) fd.append("compass_mode", r.cmode);
    if (r.spread != null) fd.append("spread_deg", r.spread);
    if (r.wind != null) fd.append("wind_from_deg", r.wind);
    if (r.photo) fd.append("photo", await (await fetch(r.photo)).blob(), "photo.jpg");
    const res = await fetch("/api/reports", { method: "POST", body: fd });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || res.status);
    return j;
  }
  const toDataUrl = (blob) => new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.readAsDataURL(blob); });

  async function send() {
    if (!pos) { toast(T.gps_fail); return; }
    const bearingMode = cmode === "smoke" || cmode === "fire";
    const far = kind !== "suspect" && bearingMode && $("#farChk").checked;
    if (far && heading == null) { toast(T.compass_need, 5000); return; }
    const r = { lat: pos.lat, lon: pos.lon, acc: pos.acc, kind, description: $("#desc").value.trim(), device: deviceId, ai,
                photo: photoBlob ? await toDataUrl(photoBlob) : null, t: Date.now(), msg_id: newMsgId(),
                az: far ? Math.round(heading) % 360 : null, az_src: headingSrc, far,
                cmode: kind === "suspect" ? null : cmode, spread: kind === "suspect" ? null : (cvals.spread ?? null),
                wind: kind === "suspect" ? null : (cvals.wind ?? null) };
    $("#sendBtn").disabled = true; $("#sendBtn").textContent = T.sending;
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      const j = await postReport(r);
      store.set("mine", [...store.get("mine", []), j.incident_id]);
      lastSend = j;
      [2500, 6000, 12000].forEach((ms) => setTimeout(refreshResult, ms));   // classification arrives after enrichment
      if (j.preliminary && j.preliminary.category === "non_urgent") toast(T.nu_title, 6000);
      else if (j.preliminary && j.preliminary.category === "preventive") toast(T.preventive_title, 6000);
      else if (j.triangulation && !j.triangulation.provisional) toast(T.tri_ok(j.triangulation.n, j.triangulation.spread_m), 7000);
      else if (r.far) toast(T.tri_one, 6000);
      else toast(j.merged ? T.merged : T.sent, 5000);
      resetForm(); refreshResult(); loadLayers();
    } catch (e) {
      if (!navigator.onLine || e instanceof TypeError) {
        store.set("queue", [...store.get("queue", []), r]); toast(T.queued, 7000); showOffSheet(); resetForm(); renderRadar();
      } else toast(T.failed + " : " + e.message);
    } finally { $("#sendBtn").disabled = false; $("#sendBtn").textContent = T.send; }
  }
  $("#sendBtn").onclick = () => send();

  async function flushQueue() {
    if (!navigator.onLine) return;
    const q = store.get("queue", []);
    const left = [];
    for (const r of q) { try { const j = await postReport(r); store.set("mine", [...store.get("mine", []), j.incident_id]); toast(T.sent); } catch { left.push(r); } }
    store.set("queue", left); refreshResult();
    await flushCarry();
    renderRadar();
  }
  function resetForm() {
    photoBlob = null; ai = null; $("#preview").classList.add("hidden"); $("#aiOut").classList.add("hidden");
    $("#desc").value = ""; $("#photo").value = ""; $("#farChk").checked = false; syncFire();
    // v7: a position chosen by hand stays (it is "my position") until "re-take GPS"
    updateGpsText(); renderOffboxes();
  }

  // ------------------------------------------------------------ follow my report
  async function refreshResult() {
    const mine = store.get("mine", []); const box = $("#result");
    if (!mine.length) { box.classList.add("hidden"); return; }
    const id = mine[mine.length - 1];
    try {
      const i = await (await fetch(`/api/incidents/${id}`)).json();
      if (i.error) throw 0;
      lastStatusText = T.status[i.status] || i.status;
      const mineSend = lastSend && lastSend.incident_id === i.id ? lastSend : null;
      const pre = mineSend && mineSend.preliminary;
      const cl = i.classification || (pre ? { ...pre, label_fr: pre.label_fr, label_ar: pre.label_ar } : {});
      const nu = i.category === "non_urgent" || (!i.classification && pre && pre.category === "non_urgent");
      const pv = i.category === "preventive" || (!i.classification && pre && pre.category === "preventive");
      const v = mineSend ? mineSend.vision : null;
      box.className = "card" + (nu ? " nu" : "");
      box.innerHTML = `<p>${T.track} ${i.id}</p>
        <p class="status">${esc(pv ? T.preventive_title : nu ? T.status_nu : (T.status[i.status] || i.status))}</p>
        ${i.triangulation && !i.triangulation.provisional ? `<p class="muted">${esc(T.tri_ok(i.triangulation.n, i.triangulation.spread_m))}</p>` : ""}
        ${v ? `<p class="muted">${esc(T.srv_ai(lang === "ar" ? v.label_ar : v.label_fr, v.engine))}</p>` : ""}
        ${nu && cl.awareness_ar ? `<p class="aware">${esc(lang === "ar" ? cl.awareness_ar : cl.awareness_fr)}</p>` : ""}
        ${!nu && cl.label_ar ? `<p class="muted">${esc(lang === "ar" ? cl.label_ar : cl.label_fr)}</p>` : ""}
        ${i.relay ? `<p class="muted">🗼 ${esc(lang === "ar" ? i.relay.tower.name_ar : i.relay.tower.name_fr)} • ${esc(i.relay.cert_id)}</p>` : ""}
        ${i.satellite_confirmed ? `<p>${T.sat_ok}</p>` : ""}<a class="btn danger" href="tel:${C.emergency.civilProtection}">${T.call_now}</a>`;
      box.classList.remove("hidden");
    } catch {}
  }

  // ------------------------------------------------------------ OFF-GRID RADAR & MESH RELAY (Store-Carry-Forward)
  // A report that cannot leave the phone is kept in "queue" (mine) and can be handed to another
  // phone as a QR code (works with zero network), to a tower relay box over Web Bluetooth, or
  // demonstrated with the jury simulation. A phone that carries someone else's report keeps it in
  // "carry" and forwards it to /api/mesh/relay as soon as it has internet. msg_id removes duplicates.
  let lastSend = null;
  function newMsgId() {
    const a = new Uint8Array(9); (crypto.getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => (a[i] = Math.random() * 256)));
    return "m" + Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const shortDev = () => "tel-" + String(deviceId).replace(/[^a-z0-9]/gi, "").slice(0, 6);
  const DIRS = { ar: ["الشمال", "الشمال الشرقي", "الشرق", "الجنوب الشرقي", "الجنوب", "الجنوب الغربي", "الغرب", "الشمال الغربي"],
                 fr: ["Nord", "Nord-Est", "Est", "Sud-Est", "Sud", "Sud-Ouest", "Ouest", "Nord-Ouest"] };
  const rad = (d) => d * Math.PI / 180;
  function distKm(a, b, c, d) {
    const p = rad(c - a), l = rad(d - b);
    const h = Math.sin(p / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(l / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b, c, d) {
    const y = Math.sin(rad(d - b)) * Math.cos(rad(c));
    const x = Math.cos(rad(a)) * Math.sin(rad(c)) - Math.sin(rad(a)) * Math.cos(rad(c)) * Math.cos(rad(d - b));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function nearestTower() {
    const d = store.get("towers", null);
    if (!d || !d.towers.length) return null;
    const [la, lo] = pos ? [pos.lat, pos.lon] : C.center;
    const list = d.towers.map((t) => {
      const km = distKm(la, lo, t.lat, t.lon), br = bearing(la, lo, t.lat, t.lon);
      return { ...t, dist_km: Math.round(km * 10) / 10, bearing: br, dir: `${DIRS[lang][Math.round(br / 45) % 8]} ${Math.round(br)}°`, in_reach: km <= 15 };
    });
    list.sort((a, b) => a.dist_km - b.dist_km);
    return list[0];
  }
  const packet = (r, hops) => ({ v: 1, id: r.msg_id, lat: +(+r.lat).toFixed(5), lon: +(+r.lon).toFixed(5), k: r.kind,
    d: String(r.description || "").slice(0, 140), t: Math.round((r.t || Date.now()) / 1000), h: hops || [] });
  const b64 = (str) => { const by = new TextEncoder().encode(str); let bin = ""; by.forEach((x) => (bin += String.fromCharCode(x))); return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64 = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(s + "===".slice((s.length + 3) % 4)); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); };
  const encodePacket = (p) => "HU1:" + b64(JSON.stringify(p));
  function decodePacket(txt) {
    const m = String(txt || "").trim().match(/HU1:([A-Za-z0-9_-]+)/);
    if (!m) return null;
    try {
      const p = JSON.parse(unb64(m[1]));
      if (p.v !== 1 || !p.id || typeof p.lat !== "number" || typeof p.lon !== "number") return null;
      return p;
    } catch { return null; }
  }
  function outboxItems() {
    const mine = store.get("queue", []).map((r) => ({ who: "mine", p: packet(r, [{ device: shortDev(), via: "origin", t: Math.round(r.t / 1000) }]) }));
    const carry = store.get("carry", []).map((p) => ({ who: "carry", p }));
    return [...mine, ...carry];
  }

  function renderRadar() {
    if (!$("#v-radar")) return;
    $("#netbar").innerHTML = `<span class="${navigator.onLine ? "ok" : "ko"}">${T.net_internet(navigator.onLine)}</span><span>${T.net_gsm}</span>`;
    const items = outboxItems();
    const t = nearestTower();
    $("#towerCard").innerHTML = t ? T.tower_card({ ...t, name_ar: t.name_ar, name_fr: t.name_fr }) : T.tower_none;
    $("#outbox").innerHTML = items.length ? items.map(({ who, p }) => `<div class="obx"><b>${who === "mine" ? T.mesh_mine : T.mesh_carry}</b>
        <span>${esc(T.kinds[p.k] || p.k)} • ${p.lat}, ${p.lon}</span><small>${new Date(p.t * 1000).toLocaleTimeString()} • ${p.h.length} ↪</small></div>`).join("")
      : `<p class="muted">${T.mesh_empty}</p>`;
    $("#radar").classList.toggle("active", items.length > 0 || !navigator.onLine);
    $("#radarText").textContent = items.length ? T.radar_search + (t ? " " + T.radar_found_tower(lang === "ar" ? t.name_ar : t.name_fr, t.dist_km) : "") : T.radar_idle;
    // blips: nearest towers at their real bearing (scale 0-20 km), plus "phones" when searching
    const d = store.get("towers", null);
    const blips = [];
    if (d) {
      const [la, lo] = pos ? [pos.lat, pos.lon] : C.center;
      d.towers.forEach((tw) => {
        const km = distKm(la, lo, tw.lat, tw.lon); if (km > 20) return;
        const br = bearing(la, lo, tw.lat, tw.lon), r = 46 * km / 20;
        blips.push(`<i class="blip tower" style="left:${50 + r * Math.sin(rad(br))}%;top:${50 - r * Math.cos(rad(br))}%" title="${esc(tw.name_fr)}">🗼</i>`);
      });
    }
    if (items.length) [[30, 0.35], [140, 0.6], [250, 0.8]].forEach(([br, r], i) =>
      blips.push(`<i class="blip phone" style="animation-delay:${i * 0.9}s;left:${50 + 46 * r * Math.sin(rad(br))}%;top:${50 - 46 * r * Math.cos(rad(br))}%">📱</i>`));
    $("#blips").innerHTML = blips.join("");
  }

  async function sendPacket(p) {
    const res = await fetch("/api/mesh/relay", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ msg_id: p.id, lat: p.lat, lon: p.lon, kind: p.k, description: p.d, created_at: p.t,
        hops: p.h.map((h) => ({ device: String(h.device || "").slice(0, 40), via: String(h.via || "").slice(0, 12), t: h.t })),
        tower_id: p.tower || null, simulated: !!p.sim }) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || res.status);
    return j;
  }
  async function flushCarry() {
    const carry = store.get("carry", []);
    if (!carry.length || !navigator.onLine) return;
    const left = []; let n = 0;
    for (const p of carry) {
      try { await sendPacket({ ...p, h: [...p.h, { device: shortDev(), via: "internet", t: Math.round(Date.now() / 1000) }] }); n++; }
      catch { left.push(p); }
    }
    store.set("carry", left);
    if (n) toast(T.mesh_sent(n), 5000);
  }
  function receivePacket(p) {
    const carry = store.get("carry", []);
    const mineIds = store.get("queue", []).map((r) => r.msg_id);
    if (carry.some((x) => x.id === p.id) || mineIds.includes(p.id)) { toast(T.mesh_dup); return false; }
    p.h = [...(p.h || []), { device: shortDev(), via: "qr", t: Math.round(Date.now() / 1000) }];
    store.set("carry", [...carry, p]);
    toast(T.mesh_got, 6000);
    if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
    renderRadar();
    flushCarry().then(renderRadar);
    return true;
  }

  // 1) hand over by QR (real, zero network)
  $("#qrShowBtn").onclick = () => {
    const items = outboxItems();
    if (!items.length) { toast(T.mesh_nothing, 5000); go("v-report"); return; }
    const txt = encodePacket(items[0].p);
    const qr = qrcode(0, "M"); qr.addData(txt); qr.make();
    $("#qrImg").innerHTML = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
    $("#qrImg").dataset.code = txt;
    $("#qrBox").classList.remove("hidden"); $("#scanBox").classList.add("hidden");
    $("#qrBox").scrollIntoView({ behavior: "smooth" });
  };
  // 2) receive by camera (BarcodeDetector) or paste
  let scanTimer = null;
  $("#qrScanBtn").onclick = async () => {
    $("#scanBox").classList.remove("hidden"); $("#qrBox").classList.add("hidden");
    $("#scanPaste").placeholder = T.mesh_scan_ph;
    const video = $("#scanCam");
    if (!("BarcodeDetector" in window)) { video.classList.add("hidden"); toast(T.mesh_no_scan, 5000); return; }
    try {
      video.classList.remove("hidden");
      video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      await video.play();
      const det = new BarcodeDetector({ formats: ["qr_code"] });
      scanTimer = setInterval(async () => {
        try {
          const codes = await det.detect(video);
          for (const c of codes) { const p = decodePacket(c.rawValue); if (p) { stopScan(); receivePacket(p); return; } }
        } catch {}
      }, 400);
    } catch { video.classList.add("hidden"); toast(T.mesh_no_scan, 5000); }
  };
  function stopScan() {
    clearInterval(scanTimer); scanTimer = null;
    const v = $("#scanCam"); v.srcObject?.getTracks().forEach((t) => t.stop()); v.srcObject = null;
    $("#scanBox").classList.add("hidden");
  }
  $("#scanStop").onclick = stopScan;
  $("#scanPasteBtn").onclick = () => {
    const p = decodePacket($("#scanPaste").value);
    if (!p) { toast(T.mesh_bad); return; }
    if (receivePacket(p)) { $("#scanPaste").value = ""; stopScan(); }
  };
  // 3) Web Bluetooth to a tower relay box (ESP32 + LoRa, GATT service below). Needs the hardware.
  const RELAY_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";   // Nordic UART service, standard on ESP32 firmwares
  const RELAY_RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
  $("#btBtn").onclick = async () => {
    if (!navigator.bluetooth) { toast(T.bt_unsupported, 5000); return; }
    const items = outboxItems();
    if (!items.length) { toast(T.mesh_nothing, 5000); return; }
    try {
      const dev = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "HelpUs" }], optionalServices: [RELAY_SERVICE] });
      const gatt = await dev.gatt.connect();
      const ch = await (await gatt.getPrimaryService(RELAY_SERVICE)).getCharacteristic(RELAY_RX);
      const data = new TextEncoder().encode(encodePacket(items[0].p) + "\n");
      for (let i = 0; i < data.length; i += 180) await ch.writeValue(data.slice(i, i + 180));
      gatt.disconnect();
      toast(T.bt_ok, 5000);
    } catch { toast(T.bt_fail, 5000); }
  };
  // 4) jury simulation: phone A -> phone B -> tower -> command center
  $("#meshSimBtn").onclick = async () => {
    const btn = $("#meshSimBtn"); btn.disabled = true;
    const stage = $("#simStage"); stage.classList.remove("hidden"); stage.scrollIntoView({ behavior: "smooth" });
    const nodes = ["#nA", "#nB", "#nT", "#nC"], links = ["#l1", "#l2", "#l3"];
    nodes.concat(links).forEach((s) => $(s).classList.remove("on"));
    const t = nearestTower() || { id: "T-HAFIR", name_fr: "Tour de guet de Hafir", name_ar: "برج مراقبة حفير", lat: 34.795, lon: -1.415 };
    const base = pos || { lat: t.lat - 0.012, lon: t.lon + 0.01 };
    const p = { v: 1, id: newMsgId(), lat: +(base.lat + (Math.random() - 0.5) / 200).toFixed(5), lon: +(base.lon + (Math.random() - 0.5) / 200).toFixed(5),
                k: "flames", d: T.mesh_sim_desc, t: Math.round(Date.now() / 1000) - 180, h: [], sim: true, tower: t.id };
    const steps = T.sim_steps, log = $("#simLog");
    log.innerHTML = "";
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const say = (i) => { const li = document.createElement("div"); li.textContent = steps[i]; log.appendChild(li); };
    $("#nA").classList.add("on"); say(0); p.h.push({ device: "téléphone-A", via: "origin", t: p.t }); await wait(1200);
    $("#l1").classList.add("on"); await wait(700); $("#nB").classList.add("on"); say(1);
    p.h.push({ device: "téléphone-B", via: "bluetooth", t: p.t + 60 }); await wait(1200); say(2); await wait(900);
    $("#l2").classList.add("on"); await wait(700); $("#nT").classList.add("on"); say(3);
    p.h.push({ device: t.id, via: "lora", t: p.t + 170 }); await wait(1100); say(4);
    $("#l3").classList.add("on"); await wait(800);
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      const j = await sendPacket(p);
      $("#nC").classList.add("on"); say(5);
      const ok = document.createElement("b"); ok.textContent = T.sim_done(j.incident_id); log.appendChild(ok);
      if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
      loadLayers();
    } catch {
      store.set("carry", [...store.get("carry", []), p]);
      const ok = document.createElement("b"); ok.textContent = T.sim_offline; log.appendChild(ok);
      renderRadar();
    } finally { btn.disabled = false; }
  };

  // ------------------------------------------------------------ watchtower mode
  let watching = null;
  $("#watchBtn").onclick = async () => {
    if (watching) { stopWatch(); return; }
    if (!C.modelUrl) { toast(T.watch_need_model); return; }
    const video = $("#cam");
    try { video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }); await video.play(); }
    catch { toast("Camera ✗"); return; }
    $("#watchBox").classList.remove("hidden"); $("#watchBtn").textContent = T.watch_stop;
    startGps();
    let streak = 0;
    watching = setInterval(async () => {
      try {
        const r = await classify(video);
        $("#watchOut").textContent = T.ai_result(T.ai_labels[r.label] || r.label, Math.round(r.score * 100));
        streak = (r.label !== "normal" && r.score >= C.watchThreshold) ? streak + 1 : 0;
        if (streak >= C.watchFrames) {
          const cv = document.createElement("canvas"); cv.width = video.videoWidth; cv.height = video.videoHeight;
          cv.getContext("2d").drawImage(video, 0, 0);
          photoBlob = await new Promise((ok) => cv.toBlob(ok, "image/jpeg", 0.8));
          ai = r; kind = r.label === "feu" ? "flames" : "smoke";
          $("#desc").value = "Détection automatique — mode tour de guet";
          stopWatch(); await send(); toast(T.watch_alert, 6000);
        }
      } catch {}
    }, C.watchIntervalMs);
  };
  function stopWatch() {
    clearInterval(watching); watching = null;
    const v = $("#cam"); v.srcObject?.getTracks().forEach((t) => t.stop()); v.srcObject = null;
    $("#watchBox").classList.add("hidden"); $("#watchBtn").textContent = T.watch;
  }

  // ------------------------------------------------------------ emergency numbers + tips
  function renderSos() {
    $("#sosList").innerHTML = T.sos.map(([n, label]) => `<a href="tel:${n}"><span>${label}</span><b>${n}</b></a>`).join("");
  }
  function renderTips() {
    const ids = ["before", "during", "after", "burns"];
    $("#tipsList").innerHTML = T.tips.map(([title, items], i) => `<details id="tip-${ids[i]}" ${i === 1 ? "open" : ""}><summary>${title}</summary><ul>${items.map((x) => `<li>${x}</li>`).join("")}</ul></details>`).join("");
  }

  // ------------------------------------------------------------ install as an app
  let installEvt = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; $("#installBtn").classList.remove("hidden"); });
  $("#installBtn").onclick = async () => {
    if (installEvt) { installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("#installBtn").classList.add("hidden"); }
    else toast(T.ios_install, 6000);
  };
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos && !standalone) $("#installBtn").classList.remove("hidden");
  window.addEventListener("appinstalled", () => $("#installBtn").classList.add("hidden"));

  // ------------------------------------------------------------ API used by the Ibo assistant (chatbot.js)
  let lastStatusText = null;
  window.FW = {
    lang: () => lang,
    onLang: (f) => langListeners.push(f),
    go: (id) => go(id === "v-radar" || id === "radar" ? "v-radar" : id),
    risk: () => { const w = store.get("risk", null); return w ? T.risk_levels[w.level] : null; },
    lastStatus: () => lastStatusText,
    locate: () => { startGps(); if (pos) map.flyTo([pos.lat, pos.lon], 14); else oneFix().then((p) => { setGps(p); map.flyTo([p.coords.latitude, p.coords.longitude], 14); }).catch(() => toast(T.gps_fail)); },
    showLayer: (name) => {
      if (name === "satellite") { map.removeLayer(osm); sat.addTo(map); }
      else if (name === "risk" && riskAvailable) riskLayer.addTo(map);
      else if (name === "firms") firmsLayer.addTo(map);
      else if (name === "incidents") incLayer.addTo(map);
    },
    openTip: (sec) => {
      go("v-tips");
      setTimeout(() => { const d = document.getElementById("tip-" + sec); if (d) { d.open = true; d.scrollIntoView({ behavior: "smooth", block: "start" }); } }, 60);
    },
    smsHref: async () => {
      if (!pos) { try { setGps(await oneFix()); } catch { toast(T.gps_fail); go("v-report"); return null; } }
      return smsHref();
    },
    state: () => ({
      online: navigator.onLine, view: (document.querySelector(".view.active") || {}).id,
      has_position: !!pos, position_source: pos ? pos.src : null,
      risk_today: (store.get("risk", null) || {}).level != null ? T.risk_levels[store.get("risk").level] : null,
      my_last_report_status: lastStatusText
    })
  };

  // ------------------------------------------------------------ start
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  buildControl();
  applyLang();
  placeReportOffbox();
  if (!navigator.onLine) { $("#offline").classList.remove("hidden"); showOffSheet(); }
  drawTowers(); loadTowers();
  loadRisk(); loadLayers(); flushQueue(); renderRadar();
  const start = (location.hash || "").slice(1);
  if (["report", "radar", "sos", "tips"].includes(start)) go("v-" + start);
  setTimeout(() => $("#splash").classList.add("gone"), 700);
  setInterval(() => { if (navigator.onLine) { loadLayers(); refreshResult(); } }, 30000);
})();
