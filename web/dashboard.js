// Help Us — multi-agency command center (Protection Civile, Forêts, Gendarmerie, Croissant-Rouge).
// The session token is kept in sessionStorage (closed with the tab). No password is stored.
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const CFG = window.FW_CONFIG || { center: [34.88, -1.32], zoom: 10 };

  const STATUS = { new: "Nouveau", en_route: "Équipe en route", controlled: "Maîtrisé", out: "Éteint",
                   false_alarm: "Fausse alerte", non_urgent: "Non urgent" };
  const SOURCE = { citizen: "📱 citoyen", sms: "✉️ SMS", mesh: "📡 hors réseau", satellite: "🛰️ satellite", tower: "🗼 tour" };
  const PERM = { view_all: "Vue globale", set_status: "Statuts", set_status_limited: "Statuts (forêt)", dispatch: "Engagement des moyens",
                 simulate: "Simulation", view_photos: "Photos", tower_ops: "Tours de guet", road_control: "Contrôle routier",
                 investigation: "Enquête", evacuation: "Évacuation", first_aid: "Premiers secours",
                 drone_ops: "Drones", suppression: "Extinction auto", misting: "Brumisation", iot: "Maintenance IoT", iot_view: "IoT (lecture)" };
  const LEVEL = ["faible", "moyen", "élevé", "très élevé"];
  const COMPASS = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"];
  const compass = (d) => COMPASS[Math.round(((d % 360) + 360) % 360 / 45) % 8];
  const f1 = (v) => (v == null ? "-" : (+v).toFixed(1)), f0 = (v) => (v == null ? "-" : Math.round(v));

  let token = sessionStorage.getItem("hu_token") || "";
  let me = null;
  let incidents = [];
  let selected = null;
  let filter = "all";
  let sound = localStorage.getItem("hu_sound") !== "0";
  let es = null;
  let map, incLayer, ctxLayer, towerLayer, localLayer, offlineBase, layersCtl;
  const markers = new Map();
  const towerMarkers = new Map();
  let towersData = null;
  let towerLinks = [];
  let sensors = {};          // tower id -> latest readings (simulated unless real boxes post values)
  let coordReqs = [];        // shared inter-agency requests
  let kAlerts = 0;
  let geo = null;            // local Tlemcen GeoJSON (demo positions)
  let droneLayer, triLayer, rose = null;
  let gridLayer = null;
  let droneData = { bases: [], missions: [] };
  const droneMarkers = new Map();

  // ------------------------------------------------------------ API
  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (token) headers.authorization = "Bearer " + token;
    if (opts.json !== undefined) { headers["content-type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
    const r = await fetch(path, { ...opts, headers });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && path !== "/api/auth/login") { logout(true); throw new Error(data.error || "session expirée"); }
    if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
    return data;
  }

  function toast(msg, ms = 3500) {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
  }

  // ------------------------------------------------------------ login
  let chosen = null;
  async function showLogin(msg) {
    $("#app").hidden = true; $("#login").hidden = false;
    $("#loginErr").textContent = msg || "";
    let roles = [];
    try { roles = await (await fetch("/api/auth/agencies")).json(); } catch { $("#loginErr").textContent = "Serveur injoignable."; }
    $("#tiles").innerHTML = roles.map((r) => `
      <button class="tile" style="--c:${esc(r.color)}" data-role="${esc(r.role)}">
        <span class="em">${esc(r.emoji)}</span>
        <b>${esc(r.name_fr)}</b><span class="ar">${esc(r.name_ar)}</span>
        <small>${esc(r.mission_fr)}</small>
        ${r.configured ? "" : '<span class="off">⚠ compte non configuré dans .env</span>'}
      </button>`).join("");
    $("#tiles").querySelectorAll(".tile").forEach((b) => b.addEventListener("click", () => {
      $("#tiles").querySelectorAll(".tile").forEach((x) => x.classList.toggle("sel", x === b));
      chosen = roles.find((r) => r.role === b.dataset.role);
      $("#lgAgency").value = chosen.name_fr;
      document.documentElement.style.setProperty("--agency", chosen.color);
      $("#lgUser").focus();
    }));
  }

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#loginErr").textContent = "";
    $("#lgBtn").disabled = true;
    try {
      const r = await api("/api/auth/login", { method: "POST", json: { username: $("#lgUser").value, password: $("#lgPass").value } });
      if (chosen && chosen.role !== r.profile.role) toast(`Connecté en tant que ${r.profile.name_fr} (compte de cette agence).`);
      token = r.token; sessionStorage.setItem("hu_token", token);
      $("#lgPass").value = "";
      start(r.profile);
    } catch (err) {
      $("#loginErr").textContent = err.message;
    } finally { $("#lgBtn").disabled = false; }
  });

  function logout(expired) {
    token = ""; sessionStorage.removeItem("hu_token");
    if (es) { es.close(); es = null; }
    showLogin(expired ? "Session expirée : reconnectez-vous." : "");
  }
  $("#logout").addEventListener("click", () => logout(false));

  // ------------------------------------------------------------ start
  async function start(profile) {
    me = profile;
    document.documentElement.style.setProperty("--agency", me.color);
    $("#login").hidden = true; $("#app").hidden = false;
    $("#agency").innerHTML = `<span class="em">${esc(me.emoji)}</span><div><b>${esc(me.name_fr)}</b><span class="ar">${esc(me.name_ar)}</span> · <span>${esc(me.mission_fr)}</span></div>`;
    $("#perms").innerHTML = me.permissions.map((p) => `<span class="chip on">✓ ${esc(PERM[p] || p)}</span>`).join("");
    $("#simMenu").hidden = !me.permissions.includes("simulate");
    updSoundBtn();
    document.title = `Help Us — ${me.short} — Centre de commandement`;
    initMap();
    gisOnLogin();
    await Promise.all([loadIncidents(), loadTowers(), loadRequests(), loadDrones()]);
    connectEvents();
    const m = location.hash.match(/incident-(\d+)/);
    if (m) select(+m[1]);
  }

  setInterval(() => { $("#clock").textContent = new Date().toLocaleTimeString("fr-FR"); }, 1000);
  // v7: sound menu (on/off, volume, which events ring, test buttons)
  function renderSoundPop() {
    const lab = { fire: "🔥 Feu urgent (sirène)", preventive: "🟠 Alerte préventive", lora: "📡 Saut LoRa (ping + ACK)", sim: "🧪 Début de simulation", health: "📟 Défaut système" };
    $("#soundPop").innerHTML = `<div class="sp-row"><b>🔊 Alerte sonore</b><label class="sw"><input type="checkbox" id="sndAll" ${sound ? "checked" : ""}><i></i></label></div>
      <div class="sp-row"><span>Volume</span><input type="range" id="sndVol" min="0" max="1" step="0.05" value="${volume}"><span class="mono" id="sndVolV">${Math.round(volume * 100)} %</span></div>
      ${Object.entries(lab).map(([k, v]) => `<div class="sp-row"><label><input type="checkbox" data-snd="${k}" ${SND_ON[k] ? "checked" : ""}> ${v}</label><button class="btn small" data-test="${k}">▶</button></div>`).join("")}
      <div class="muted" style="font-size:11px">Le navigateur n'autorise le son qu'après un premier clic sur la page.</div>`;
  }
  function updSoundBtn() { $("#soundBtn").textContent = !sound || volume === 0 ? "🔕" : volume < 0.4 ? "🔈" : "🔊"; }
  $("#soundBtn").addEventListener("click", (e) => { e.stopPropagation(); const p = $("#soundPop"); p.hidden = !p.hidden; if (!p.hidden) renderSoundPop(); });
  $("#soundPop").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if ($("#soundPop")) $("#soundPop").hidden = true; });
  $("#soundPop").addEventListener("input", (e) => {
    if (e.target.id === "sndVol") { volume = +e.target.value; localStorage.setItem("hu_vol", volume); $("#sndVolV").textContent = Math.round(volume * 100) + " %"; if (master) master.gain.value = volume; }
    if (e.target.id === "sndAll") { sound = e.target.checked; localStorage.setItem("hu_sound", sound ? "1" : "0"); }
    if (e.target.dataset.snd) { SND_ON[e.target.dataset.snd] = e.target.checked; localStorage.setItem("hu_snd", JSON.stringify(SND_ON)); }
    updSoundBtn();
  });
  $("#soundPop").addEventListener("change", (e) => { if (e.target.id === "sndVol") play("lora"); });
  $("#soundPop").addEventListener("click", (e) => { const b = e.target.closest("[data-test]"); if (b) { const was = sound; sound = true; play(b.dataset.test); sound = was; } });
  $("#simBtn").addEventListener("click", (e) => { e.stopPropagation(); $("#simList").hidden = !$("#simList").hidden; });
  document.addEventListener("click", () => ($("#simList").hidden = true));
  $("#simList").querySelectorAll("button").forEach((b) => b.addEventListener("click", async () => {
    $("#simList").hidden = true;
    try {
      STAGE.start(b.dataset.sc, b.firstChild.textContent.trim());
      play("sim");
      const r = await api("/api/admin/simulate", { method: "POST", json: { scenario: b.dataset.sc } });
      STAGE.incident(r.incident_id);
      toast(r.incident_id ? `Simulation lancée → incident #${r.incident_id}` : "Simulation lancée");
      setTimeout(() => select(r.incident_id), 600);
    } catch (err) { toast("Simulation : " + err.message); }
  }));
  $("#lefttabs").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    $("#lefttabs").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    $("#feedPane").hidden = b.dataset.tab !== "feed";
    $("#towerCards").hidden = b.dataset.tab !== "towers";
    if (b.dataset.tab === "towers") loadSensors();
  }));
  $("#filters").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    filter = b.dataset.f;
    $("#filters").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    renderFeed();
  }));

  // ------------------------------------------------------------ sound + flash
  // v7 sound engine: one master volume, distinct tones (fire siren, preventive chime, LoRa ping,
  // simulation start, system fault). Web Audio only: no sound file to download, works offline.
  let actx = null, master = null;
  let volume = +(localStorage.getItem("hu_vol") ?? 0.6);
  const SND_ON = { fire: true, preventive: true, lora: true, sim: true, health: true, ...JSON.parse(localStorage.getItem("hu_snd") || "{}") };
  function audio() {
    if (!actx) { actx = new (window.AudioContext || window.webkitAudioContext)(); master = actx.createGain(); master.connect(actx.destination); }
    if (actx.state === "suspended") actx.resume();
    master.gain.value = volume;
    return actx;
  }
  document.addEventListener("pointerdown", () => { try { if (sound) audio(); } catch {} }, { once: true });
  function tone(f, t0, dur, type = "sine", g0 = 0.12, f1 = null) {
    const a = audio(), o = a.createOscillator(), g = a.createGain();
    o.type = type; o.frequency.setValueAtTime(f, a.currentTime + t0);
    if (f1) o.frequency.linearRampToValueAtTime(f1, a.currentTime + t0 + dur);
    g.gain.setValueAtTime(0.0001, a.currentTime + t0);
    g.gain.exponentialRampToValueAtTime(g0, a.currentTime + t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + t0 + dur);
    o.connect(g); g.connect(master); o.start(a.currentTime + t0); o.stop(a.currentTime + t0 + dur + 0.05);
  }
  const SND = {
    fire(n = 2) { for (let i = 0; i < n; i++) { tone(620, i * 0.9, 0.42, "sawtooth", 0.09, 1040); tone(1040, i * 0.9 + 0.44, 0.42, "sawtooth", 0.09, 620); } },
    preventive() { tone(523, 0, 0.25, "sine", 0.12); tone(659, 0.25, 0.3, "sine", 0.12); },
    lora() { tone(1480, 0, 0.07, "sine", 0.07); tone(1980, 0.08, 0.06, "sine", 0.05); },
    ack() { tone(2350, 0, 0.05, "triangle", 0.04); },
    sim() { [392, 523, 659, 784].forEach((f, i) => tone(f, i * 0.12, 0.18, "triangle", 0.1)); },
    health() { tone(220, 0, 0.35, "square", 0.05); tone(180, 0.38, 0.35, "square", 0.05); },
  };
  function play(kind, ...args) {
    if (!sound || !SND_ON[kind]) return;
    try { SND[kind](...args); } catch { /* audio blocked until the first click */ }
  }
  function beep(n = 3) { play("fire", Math.max(1, Math.round(n / 2))); }   // kept for the existing calls
  function flash() { $("#flash").classList.add("on"); setTimeout(() => $("#flash").classList.remove("on"), 1600); }

  // ------------------------------------------------------------ map
  function initMap() {
    if (map) return;
    map = L.map("map", { zoomControl: true }).setView(CFG.center, CFG.zoom);
    // Keyless basemaps only (no API key anywhere). The local GeoJSON layer keeps the map useful offline.
    const tactical = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 16, attribution: "Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap" });
    const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 18, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" });
    const topo = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
      { maxZoom: 17, subdomains: "abc", attribution: "© OpenStreetMap, SRTM — © OpenTopoMap (CC-BY-SA)" });
    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" });
    // v8: offline base drawn locally (grid, wilaya, forests, roads, towns, water): works with no network at all
    offlineBase = window.HUOffline ? HUOffline.make({ theme: "dark", lang: "fr" }) : L.layerGroup();
    tactical.addTo(map);
    const overlays = {};
    if (CFG.riskOverlay?.url && CFG.riskOverlay?.bounds) overlays["Carte de risque (GEE)"] = L.imageOverlay(CFG.riskOverlay.url, CFG.riskOverlay.bounds, { opacity: 0.55 });
    if (CFG.burnOverlay?.url && CFG.burnOverlay?.bounds) overlays["Zones brûlées dNBR (GEE)"] = L.imageOverlay(CFG.burnOverlay.url, CFG.burnOverlay.bounds, { opacity: 0.7 });
    localLayer = L.layerGroup().addTo(map);
    towerLayer = L.layerGroup().addTo(map);
    droneLayer = L.layerGroup().addTo(map);
    triLayer = L.layerGroup().addTo(map);
    incLayer = L.layerGroup().addTo(map);
    ctxLayer = L.layerGroup().addTo(map);
    gridLayer = L.layerGroup();
    overlays["Carte de risque (grille, jamais vide)"] = gridLayer;
    overlays["Couche locale Tlemcen (démo, hors ligne)"] = localLayer;
    overlays["Réseau de tours de guet"] = towerLayer;
    overlays["Incidents"] = incLayer;
    overlays["Drones (Drone-in-a-Box)"] = droneLayer;
    overlays["Relèvements boussole"] = triLayer;
    const bases = { "Tactique (Esri gris foncé)": tactical, "Satellite (Esri)": sat, "Topographique (OpenTopoMap)": topo,
                    "OpenStreetMap": osm, "Hors ligne (fond local)": offlineBase };
    layersCtl = L.control.layers(bases, overlays, { collapsed: true }).addTo(map);
    L.control.scale({ imperial: false }).addTo(map);
    rose = L.control({ position: "topright" });
    rose.onAdd = () => { const d = L.DomUtil.create("div", "rose-ctl"); d.id = "roseCtl"; return d; };
    rose.addTo(map);
    drawRose(null);
    // Fallback: no internet, network lost or tile host blocked → local drawn base (auto), back when online.
    if (window.HUOffline) HUOffline.attach(map, bases, offlineBase, {
      onSwitch: (why, off) => {
        if (off && !map.hasLayer(localLayer)) localLayer.addTo(map);
        toast(off ? "📴 Pas d'internet : fond local hors ligne dessiné (quadrillage, wilaya, forêts, routes, localités, points d'eau). Données démo approximatives."
                  : "🌐 Internet revenu : fond de carte en ligne rétabli.", 6000);
      },
    });
    loadLocalLayer();
  }

  async function loadLocalLayer() {
    try {
      geo = await (await fetch("data/tlemcen_layers.geojson")).json();
    } catch { console.warn("couche locale indisponible"); return; }
    if (offlineBase && offlineBase.setData) offlineBase.setData(geo);
    const style = { forest: { color: "#16a34a", weight: 1, fillColor: "#22c55e", fillOpacity: 0.22 },
                    road: { color: "#cbd5e1", weight: 2, opacity: 0.55, dashArray: "6 4" } };
    L.geoJSON(geo, {
      filter: (f) => f.geometry && f.properties?.kind,
      style: (f) => style[f.properties.kind] || {},
      pointToLayer: (f, ll) => {
        const k = f.properties.kind;
        if (k === "fire_station") return L.marker(ll, { icon: L.divIcon({ className: "", html: '<div class="loc-ic">🚒</div>', iconSize: [20, 20] }) });
        if (k === "water") return L.circleMarker(ll, { radius: 5, color: "#60a5fa", weight: 2, fillColor: "#1d4ed8", fillOpacity: 0.9 });
        return L.circleMarker(ll, { radius: 3, color: "#cbd5e1", weight: 1, fillOpacity: 0.8 });
      },
      onEachFeature: (f, layer) => {
        const p = f.properties;
        const kind = { forest: "🌲 Forêt", fire_station: "🚒 Protection Civile", water: "💧 Point d'eau", place: "🏘️ Localité", road: "🛣️ Route (schématique)" }[p.kind] || p.kind;
        layer.bindTooltip(`${kind} : ${p.name_fr || ""}`);
        layer.bindPopup(`<b>${esc(kind)} — ${esc(p.name_fr || "")}</b><br><span class="ar">${esc(p.name_ar || "")}</span>
          ${p.detail ? `<br>${esc(p.detail)}` : ""}<br><small style="color:#fbbf24">Donnée de démonstration : position approximative, non officielle.</small>`);
      },
    }).addTo(localLayer);
  }

  async function loadTowers() {
    try {
      towersData = await api("/api/towers");
      try { towerLinks = await api("/api/admin/towers/links"); } catch { towerLinks = []; }
      towerLayer.clearLayers(); towerMarkers.clear();
      const g = towersData.gateway;
      L.marker([g.lat, g.lon], { icon: L.divIcon({ className: "", html: '<div class="tower-ic">📡</div>', iconSize: [24, 24] }) })
        .bindPopup(`<b>${esc(g.name_fr)}</b><br><span class="ar">${esc(g.name_ar)}</span>`).addTo(towerLayer);
      let online = 0;
      for (const t of towersData.towers) {
        const lk = towerLinks.find((l) => l.tower === t.id);
        if (lk) online++;
        L.circle([t.lat, t.lon], { radius: 15000, color: "#22d3ee", weight: 1, opacity: 0.35, fillOpacity: 0.03, dashArray: "4 6" }).addTo(towerLayer);
        const m = L.marker([t.lat, t.lon], { icon: towerIcon(t.id) }).bindPopup(() => towerPopup(t), { minWidth: 260 }).addTo(towerLayer);
        towerMarkers.set(t.id, m);
        if (lk) {
          const pts = [[t.lat, t.lon]];
          if (lk.medium === "lora") {
            for (const h of lk.hops) {
              const to = h.to === g.id ? g : towersData.towers.find((x) => x.id === h.to);
              if (to) pts.push([to.lat, to.lon]);
            }
            L.polyline(pts, { color: "#22d3ee", weight: 1.5, opacity: 0.6, dashArray: "2 6" }).addTo(towerLayer);
          } else {
            L.polyline([[t.lat, t.lon], [t.lat + 0.12, t.lon]], { color: "#facc15", weight: 1.5, opacity: 0.7, dashArray: "1 5" })
              .bindTooltip("liaison satellite").addTo(towerLayer);
          }
        }
      }
      $("#kTow").textContent = `${online}/${towersData.towers.length}`;
      await loadSensors();
    } catch (err) { console.warn(err); }
  }

  // ------------------------------------------------------------ tower multi-sensor fusion
  const VERDICT = { confirmed: ["🔥 FEU CONFIRMÉ", "v-conf"], partial: ["⚠ à vérifier", "v-part"], normal: ["✓ normal", "v-norm"],
                    glare: ["🔆 REFLET (pas de feu)", "v-glare"] };
  const VORDER = { confirmed: 0, glare: 1, partial: 2, normal: 3 };
  function towerIcon(id) {
    const v = sensors[id]?.fusion?.verdict || "normal";
    return L.divIcon({ className: "", html: `<div class="tower-ic ${v === "confirmed" ? "hot" : (v === "partial" || v === "glare") ? "warm" : ""}">🗼</div>`, iconSize: [24, 24] });
  }
  function sensorRows(r) {
    if (!r) return '<div class="muted">lecture des capteurs…</div>';
    const lo = r.lora;
    return `<div class="sens">
      <div><small>📶 LoRa ${esc(lo.freq_mhz)} MHz</small><b>${lo.medium === "lora" ? `${lo.rssi_dbm} dBm` : "satellite"}</b><small>${lo.ack ? "ACK ✓" : "pas d'ACK ✗"}${lo.sf ? ` · SF${lo.sf}` : ""}</small></div>
      <div><small>🌡️ BME280 air</small><b>${r.bme280.air_c} °C</b><small>HR ${r.bme280.humidity_pct} %</small></div>
      <div class="${r.mlx90614.alarm ? "al" : ""}"><small>🔴 MLX90614 IR</small><b>${r.mlx90614.ir_c} °C</b><small>${r.mlx90614.alarm ? "point chaud" : "normal"}</small></div>
      <div class="${r.mhz19b.alarm ? "al" : ""}"><small>🫧 MH-Z19B CO2</small><b>${r.mhz19b.co2_ppm} ppm</b><small>${r.mhz19b.alarm ? "> 1000 : combustion" : "air normal"}</small></div>
      ${r.hb100 ? `<div class="${r.hb100.alarm ? "al" : ""}"><small>📡 Radar HB100 ${r.hb100.freq_ghz} GHz</small><b>${r.hb100.turbulence}</b><small>Doppler ${r.hb100.doppler_hz} Hz · ${r.hb100.alarm ? "turbulence de flamme" : "calme"}</small></div>` : ""}
      ${r.water_level_pct != null ? `<div><small>💧 Réservoir</small><b>${r.water_level_pct} %</b><small>${r.water_l} L${r.misting?.on ? " · brumisation" : ""}${r.suppression?.active ? " · extinction" : ""}</small>
        <div class="tank ${r.water_level_pct < 15 ? "crit" : r.water_level_pct < 35 ? "low" : ""}"><i style="width:${r.water_level_pct}%"></i></div></div>` : ""}
    </div>
    ${r.misting?.on ? `<div class="verdict" style="background:#0e3a5c;color:#7dd3fc">💧 Brumisation préventive ${r.misting.mode === "auto" ? "AUTOMATIQUE" : "manuelle"} <small>${esc(r.misting.rule)}</small></div>` : ""}
    ${r.suppression?.active ? `<div class="verdict v-conf">💦 EXTINCTION ${r.suppression.mode === "auto" ? `AUTO en ${r.suppression.response_ms} ms` : "manuelle"} <small>${r.suppression.in_range === false ? "foyer hors du rayon des buses : rideau d'eau de protection" : `rayon ${r.suppression.radius_km * 1000} m`} · ${esc(r.suppression.rule)}</small></div>` : ""}
    <div class="verdict ${VERDICT[r.fusion.verdict][1]}">${VERDICT[r.fusion.verdict][0]} <small>${esc(r.fusion.rule)}</small></div>
    ${r.simulated ? '<div class="muted" style="font-size:11px">valeurs simulées (aucun boîtier réel branché)</div>' : ""}`;
  }
  function towerPopup(t) {
    const lk = towerLinks.find((l) => l.tower === t.id);
    return `<b>🗼 ${esc(t.name_fr)}</b><br><span class="ar">${esc(t.name_ar)}</span><br>
      <small>${esc(sensors[t.id]?.lora?.module || "LoRa")} · ${lk ? (lk.medium === "lora" ? `${lk.hops.length} saut(s) : ${lk.hops.map((h) => `${h.km} km SF${h.sf}`).join(" → ")}` : "satellite (hors portée LoRa)") : "?"}</small>
      ${sensorRows(sensors[t.id])}
      <div class="btns">${towerButtons(t.id)}</div>`;
  }
  function renderTowerCards() {
    if (!towersData) return;
    const list = towersData.towers.map((t) => ({ t, r: sensors[t.id] }))
      .sort((a, b) => VORDER[a.r?.fusion?.verdict || "normal"] - VORDER[b.r?.fusion?.verdict || "normal"]);
    $("#towerCards").innerHTML = list.map(({ t, r }) => `<div class="tcard ${r ? VERDICT[r.fusion.verdict][1] : ""}" data-tower="${esc(t.id)}">
        <div class="row"><b>🗼 ${esc(t.name_fr.replace(/^Tour de guet (de |du |d')?/, ""))}</b><button class="btn small lora-test" data-chain="${esc(t.id)}" title="Tester la chaîne LoRa tour → centre">📡</button>${r ? `<span class="verdict-chip ${VERDICT[r.fusion.verdict][1]}">${VERDICT[r.fusion.verdict][0]}</span>` : ""}</div>
        ${r ? `<div class="tline mono">📶 ${r.lora.medium === "lora" ? `${r.lora.rssi_dbm} dBm` : "sat."} ${r.lora.ack ? "ACK" : "✗"} · 🌡️ ${r.bme280.air_c}° · <span class="${r.mlx90614.alarm ? "hotv" : ""}">IR ${r.mlx90614.ir_c}°</span> · <span class="${r.mhz19b.alarm ? "hotv" : ""}">CO2 ${r.mhz19b.co2_ppm}</span> · <span class="${r.hb100?.alarm ? "hotv" : ""}">📡 ${r.hb100?.turbulence ?? "-"}</span></div>
          ${r.stats?.n > 1 ? `<div class="tline mono sd" title="écart-type d'échantillon (n-1) des ${r.stats.n} dernières lectures">σ IR ±${f1(r.stats.ir_c?.std)}° · CO2 ±${f0(r.stats.co2_ppm?.std)} ppm · air ±${f1(r.stats.air_c?.std)}° <small>(n=${r.stats.n})</small></div>` : ""}
          <div class="tline">💧 ${r.water_level_pct} % ${r.misting?.on ? '<span class="act-chip mist">brumisation</span>' : ""}${r.suppression?.active ? '<span class="act-chip supp">extinction</span>' : ""}
            <div class="tank ${r.water_level_pct < 15 ? "crit" : r.water_level_pct < 35 ? "low" : ""}"><i style="width:${r.water_level_pct}%"></i></div></div>
          <div class="btns" style="margin-top:4px">${towerButtons(t.id, true)}</div>` : '<div class="tline muted">…</div>'}
      </div>`).join("") + '<div class="muted" style="font-size:11px;padding:4px 10px">Capteurs et actionneurs simulés · LoRa 433 MHz SX1278 · BME280 · MLX90614 · MH-Z19B · radar HB100 · buses</div>';
    $("#towerCards").querySelectorAll(".tcard").forEach((el) => el.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      const m = towerMarkers.get(el.dataset.tower);
      if (m) { map.flyTo(m.getLatLng(), 12, { duration: 0.6 }); setTimeout(() => m.openPopup(), 650); }
    }));
  }
  async function loadSensors() {
    try {
      const all = await api("/api/admin/towers/status");
      const before = { ...sensors };
      sensors = Object.fromEntries(all.map((r) => [r.tower, r]));
      for (const [id, m] of towerMarkers) {
        m.setIcon(towerIcon(id));
        if (m.isPopupOpen()) m.setPopupContent(towerPopup(towersData.towers.find((x) => x.id === id)));
        if (sensors[id]?.fusion?.verdict === "confirmed" && before[id]?.fusion?.verdict !== "confirmed") {
          const t = towersData.towers.find((x) => x.id === id);
          tick(`🗼 ${t.name_fr} : double vérification IR ${sensors[id].mlx90614.ir_c} °C + CO2 ${sensors[id].mhz19b.co2_ppm} ppm (simulé)`, "tower");
        }
      }
      renderTowerCards();
    } catch (err) { console.warn(err); }
  }
  setInterval(() => { if (me && towersData) loadSensors(); }, 8000);

  // "Simuler une détection capteur" button inside a tower popup
  {
    document.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-detect]");
      if (!b) return;
      try {
        const r = await api(`/api/admin/towers/${b.dataset.detect}/detect`, { method: "POST" });
        toast(`Détection de la tour → incident #${r.incident_id}`);
        map.closePopup();
        setTimeout(() => select(r.incident_id), 600);
      } catch (err) { toast(err.message); }
    });
  }

  function markerClass(i) {
    if (i.category === "preventive") return "prev";
    if (i.category === "non_urgent" || i.status === "non_urgent") return "nu";
    if (i.status === "out" || i.status === "false_alarm") return "done";
    if (i.source === "satellite") return "sat";
    return "";
  }

  function drawIncidents() {
    for (const [id, m] of markers) if (!incidents.find((i) => i.id === id)) { incLayer.removeLayer(m); markers.delete(id); }
    for (const i of incidents) {
      const prevIc = i.category === "preventive" ? (i.classification?.label === "sabotage" ? "🛞" : "🔆") : "";
      const icon = prevIc ? L.divIcon({ className: "", html: `<div class="pulse prev" style="display:grid;place-items:center;width:24px;height:24px;font-size:14px">${prevIc}</div>`, iconSize: [24, 24] })
        : L.divIcon({ className: "", html: `<div class="pulse ${markerClass(i)}"></div>`, iconSize: [18, 18] });
      let m = markers.get(i.id);
      if (!m) {
        m = L.marker([i.lat, i.lon], { icon }).addTo(incLayer).on("click", () => select(i.id));
        markers.set(i.id, m);
      } else { m.setIcon(icon); m.setLatLng([i.lat, i.lon]); }
      m.bindTooltip(`#${i.id} ${STATUS[i.status] || i.status}`);
    }
  }

  // ------------------------------------------------------------ data
  async function loadIncidents() {
    incidents = await api("/api/admin/incidents");
    renderAll();
  }

  function upsert(inc) {
    STAGE.onIncident(inc);
    const k = incidents.findIndex((x) => x.id === inc.id);
    const isNew = k < 0;
    const before = isNew ? null : incidents[k];
    if (isNew) incidents.unshift(inc); else incidents[k] = inc;
    const nowUrgent = inc.category === "urgent" && ["new"].includes(inc.status);
    if (inc.category === "preventive" && inc.classification && (isNew || before?.category !== "preventive")) chime();
    if (nowUrgent && (isNew || (before && before.category === "non_urgent") || (inc.reports_count > (before?.reports_count || 0)))) {
      if (inc.classification) { beep(inc.source === "satellite" ? 4 : 3); flash(); }
    }
    renderAll();
  }

  function renderAll() {
    renderFeed();
    drawIncidents();
    renderKpis();
    if (selected) renderDetail(incidents.find((i) => i.id === selected));
  }

  function renderKpis() {
    const act = incidents.filter((i) => ["new", "en_route", "controlled"].includes(i.status));
    $("#kUrg").textContent = act.filter((i) => i.category === "urgent").length;
    $("#kNon").textContent = incidents.filter((i) => i.category === "non_urgent").length;
    $("#kSat").textContent = incidents.filter((i) => i.satellite_confirmed || i.source === "satellite").length;
    kAlerts = incidents.reduce((n, i) => n + (i.alerts || []).filter((a) => a.ok && a.channel !== "dashboard").length, 0);
    $("#kAl").textContent = kAlerts;
    $("#kMesh").textContent = incidents.reduce((n, i) => n + (i.reports || []).filter((r) => r.channel === "mesh").length, 0);
  }

  function passes(i) {
    if (filter === "all") return true;
    if (filter === "urgent") return i.category !== "non_urgent" && !["out", "false_alarm"].includes(i.status);
    if (filter === "non_urgent") return i.category === "non_urgent";
    if (filter === "satellite") return i.source === "satellite" || i.satellite_confirmed;
    if (filter === "tower") return i.source === "tower" || !!i.relay;
    if (filter === "mesh") return i.source === "mesh" || (i.reports || []).some((r) => r.channel === "mesh");
    if (filter === "preventive") return i.category === "preventive";
    return true;
  }

  const ago = (t) => {
    const m = Math.round((Date.now() / 1000 - t) / 60);
    return m < 1 ? "à l'instant" : m < 60 ? `il y a ${m} min` : `il y a ${Math.round(m / 60)} h`;
  };

  function renderFeed() {
    const list = incidents.filter(passes);
    $("#count").textContent = `${list.length}/${incidents.length}`;
    if (!list.length) { $("#feed").innerHTML = '<div class="empty">Aucun incident. Utilisez « Simulation » pour la démonstration.</div>'; return; }
    $("#feed").innerHTML = list.map((i) => {
      const nu = i.category === "non_urgent";
      const s = i.sat;
      return `<div class="inc ${i.category === "preventive" ? "preventive" : nu ? "nonurg" : "urgent"} ${i.id === selected ? "sel" : ""}" data-id="${i.id}">
        <div class="row"><span class="id">#${i.id} ${i.simulated ? '<span class="sim-tag">SIM</span>' : ""}</span>
          <span class="badge s-${i.category === "preventive" ? "preventive" : esc(i.status)}">${i.category === "preventive" ? "Préventif" : esc(STATUS[i.status] || i.status)}</span></div>
        <div class="meta">${i.triangulation && !i.triangulation.provisional ? "🧭 " : ""}${(i.drones || []).length ? "🚁 " : ""}${esc(SOURCE[i.source] || i.source)} · ${i.reports_count} signal(s) · ${ago(i.created_at)}</div>
        <div class="meta">${esc(i.classification?.label_fr || "classification en cours…")}</div>
        <div class="meta">${i.relay ? `<span class="tag">🗼 ${esc(i.relay.cert_id)}</span>` : ""}${s ? `<span class="tag">${s.area_ha} ha</span><span class="tag lvl-${esc(s.intensity.level)}">${esc(s.intensity.fr)}</span>${s.direction ? `<span class="tag">→ ${esc(s.direction.fr)}</span>` : ""}` : ""}</div>
      </div>`;
    }).join("");
    $("#feed").querySelectorAll(".inc").forEach((el) => el.addEventListener("click", () => select(+el.dataset.id)));
  }

  // ------------------------------------------------------------ detail
  function select(id) {
    selected = id;
    history.replaceState(null, "", "#incident-" + id);
    const inc = incidents.find((i) => i.id === id);
    renderFeed();
    if (!inc) { loadIncidents().then(() => { const x = incidents.find((i) => i.id === id); if (x) { renderDetail(x); focus(x); } }); return; }
    renderDetail(inc);
    focus(inc);
  }

  function focus(inc) {
    const z = Math.max(map.getZoom(), 12);
    map.flyTo([inc.lat, inc.lon], z, { duration: 0.8 });
  }

  function arrowEnd(lat, lon, deg, km) {
    const r = 6371, br = deg * Math.PI / 180, p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180, d = km / r;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
    const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
  }

  function drawContext(inc) {
    ctxLayer.clearLayers();
    drawBearings(inc);
    drawRose(inc);
    const e = inc.enrichment || {};
    const role = me.role;
    const wind = e.weather?.now;
    if (e.route?.geometry && (role === "protection_civile" || role === "gendarmerie")) {
      L.polyline(e.route.geometry.map(([x, y]) => [y, x]), { color: role === "gendarmerie" ? "#60a5fa" : "#ff4d4f", weight: 4, opacity: 0.85 })
        .bindTooltip(role === "gendarmerie" ? "Axe des secours à garder libre" : `Itinéraire ${e.route.km} km, ~${e.route.minutes} min`).addTo(ctxLayer);
    }
    for (const s of e.stations || []) L.circleMarker([s.lat, s.lon], { radius: 7, color: "#ff4d4f", fillOpacity: 0.9 }).bindTooltip("🚒 " + (s.name || "Caserne")).addTo(ctxLayer);
    if (role === "protection_civile" || role === "forets")
      for (const w of e.water || []) L.circleMarker([w.lat, w.lon], { radius: 6, color: "#3b82f6", fillOpacity: 0.9 }).bindTooltip("💧 " + (w.name || w.type)).addTo(ctxLayer);
    for (const p of e.downwind || []) L.circleMarker([p.lat, p.lon], { radius: 6, color: "#f59e0b", fillOpacity: 0.9 }).bindTooltip("⚠️ " + (p.name || p.type)).addTo(ctxLayer);
    if (role === "gendarmerie") {
      L.circle([inc.lat, inc.lon], { radius: 3000, color: "#60a5fa", weight: 2, dashArray: "8 6", fillOpacity: 0.04 }).bindTooltip("Périmètre de sécurité 3 km").addTo(ctxLayer);
      for (const cp of checkpoints(inc)) L.marker(cp.ll, { icon: L.divIcon({ className: "", html: "🚧", iconSize: [18, 18] }) }).bindTooltip(cp.label).addTo(ctxLayer);
    }
    if (role === "croissant_rouge" && wind?.wind_from_deg != null) {
      const gp = arrowEnd(inc.lat, inc.lon, wind.wind_from_deg, 4);
      L.marker(gp, { icon: L.divIcon({ className: "", html: "⛑️", iconSize: [20, 20] }) }).bindTooltip("Point de rassemblement suggéré (au vent, 4 km)").addTo(ctxLayer);
      const a = (wind.wind_from_deg + 180) % 360;
      const sector = [[inc.lat, inc.lon]];
      for (let d = a - 45; d <= a + 45; d += 9) sector.push(arrowEnd(inc.lat, inc.lon, d, 8));
      L.polygon(sector, { color: "#f59e0b", weight: 1, fillOpacity: 0.08 }).bindTooltip("Secteur menacé (sous le vent, 8 km)").addTo(ctxLayer);
    }
    const dir = inc.sat?.direction;
    if (dir) {
      const end = arrowEnd(inc.lat, inc.lon, dir.deg, 3);
      L.polyline([[inc.lat, inc.lon], end], { color: "#fb923c", weight: 5 }).bindTooltip(`Propagation ${dir.fr}`).addTo(ctxLayer);
      L.marker(end, { icon: L.divIcon({ className: "", html: `<div style="transform:rotate(${dir.deg}deg);font-size:22px;color:#fb923c">▲</div>`, iconSize: [22, 22] }) }).addTo(ctxLayer);
    }
    if (inc.relay?.tower) {
      L.polyline([[inc.lat, inc.lon], [inc.relay.tower.lat, inc.relay.tower.lon]], { color: "#22d3ee", weight: 2, dashArray: "6 6" })
        .bindTooltip("Relais certifié " + inc.relay.cert_id).addTo(ctxLayer);
    }
  }

  function checkpoints(inc) {
    const wind = inc.enrichment?.weather?.now;
    const base = wind?.wind_from_deg != null ? (wind.wind_from_deg + 180) % 360 : 0;
    return [-60, 0, 60].map((off) => {
      const d = (base + off + 360) % 360;
      return { ll: arrowEnd(inc.lat, inc.lon, d, 3), label: `Point de contrôle ${compass(d)} (bord du périmètre)` };
    });
  }

  function missionHtml(inc) {
    const e = inc.enrichment || {};
    const w = e.weather;
    const now = w?.now || {};
    const st = (e.stations || [])[0];
    const rt = e.route;
    const dw = e.downwind || [];
    const places = (e.places || []).filter((p) => p.dist_km <= 3);
    const tw = e.towers || [];
    const windTxt = now.wind_kmh != null ? `${now.wind_kmh} km/h de ${compass(now.wind_from_deg)} (${now.wind_from_deg}°)` : "inconnu (météo indisponible)";
    const L1 = (k, v) => `<span>${k}</span><span>${v}</span>`;
    let body = "";
    if (me.role === "protection_civile") {
      body = `<div class="kv">
        ${L1("Caserne", st ? `${esc(st.name || "Protection Civile")} — ${st.dist_km} km${st.source === "local" ? " <small>(couche locale démo)</small>" : ""}` : "non trouvée")}
        ${L1("Itinéraire", rt ? `${rt.km} km, <b>ETA ~${rt.minutes} min</b> ${rt.estimated ? "(<i>estimation hors ligne</i>, ligne droite × 1,4)" : "(tracé rouge)"}` : "indisponible")}
        ${L1("Point d'eau", (e.water || []).length ? e.water.slice(0, 3).map((x) => `${esc(x.name || x.type)} ${x.dist_km} km`).join(" · ") : "aucun à 8 km")}
        ${L1("Vent", esc(windTxt))}
        ${L1("Propagation", inc.sat?.direction ? esc(inc.sat.direction.fr) : "—")}</div>`;
    } else if (me.role === "forets") {
      body = `<div class="kv">
        ${L1("Couvert forestier", e.forest_near === true ? "<b>forêt à moins de 500 m</b>" : e.forest_near === false ? "pas de forêt dense (OSM)" : "inconnu")}
        ${L1("Risque météo", w ? `${LEVEL[w.level]} (indice ${w.score}/11, ${w.dry_days} j sans pluie)` : "indisponible")}
        ${L1("Modèle HELP US", e.ml?.available ? `${esc(e.ml.class)} — 2ᵉ avis, fiabilité faible` : "—")}
        ${L1("Tours proches", tw.map((t) => `${esc(t.name_fr.replace(/^Tour de guet (de |du |d')?/, ""))} ${t.dist_km} km`).join(" · ") || "—")}
        ${L1("Après le feu", "lancer gee/2_zones_brulees_dnbr.js (Sentinel-2) pour la surface brûlée réelle et le plan de reboisement")}</div>`;
    } else if (me.role === "gendarmerie") {
      const cps = checkpoints(inc);
      body = `<div class="kv">
        ${L1("Périmètre", "3 km autour du foyer (cercle bleu)")}
        ${L1("Points de contrôle", cps.map((c) => c.label.replace("Point de contrôle ", "")).join(" · "))}
        ${L1("Axe des secours", rt ? `itinéraire caserne → feu (${rt.km} km) à garder libre` : "à définir")}
        ${L1("Localités < 3 km", places.length ? places.map((p) => esc(p.name || p.type)).join(", ") : "aucune connue")}
        ${L1("Enquête", inc.category === "non_urgent" ? "feu domestique : rappel à la loi" : "origine du feu à établir (témoins, heure, position)")}</div>`;
    } else if (me.role === "croissant_rouge") {
      body = `<div class="kv">
        ${L1("Villages sous le vent", dw.length ? dw.map((p) => `<b>${esc(p.name || p.type)}</b> ${p.dist_km} km`).join(" · ") : "aucun connu")}
        ${L1("Évacuation", now.wind_from_deg != null ? `vers le ${compass(now.wind_from_deg)} (contre le vent), point ⛑️ à 4 km` : "direction inconnue : s'éloigner perpendiculairement au vent")}
        ${L1("Établissements", (e.places || []).filter((p) => ["school", "hospital", "clinic"].includes(p.type)).map((p) => `${esc(p.name || p.type)} ${p.dist_km} km`).join(" · ") || "—")}
        ${L1("Premiers secours", "brûlures : eau tiède 20 min ; fumées : air frais, position assise, 14")}</div>`;
    }
    body += roleExtras(inc);
    const acts = me.actions.map((a) => `<button class="btn small" data-act="${esc(a)}">${esc(me.action_labels[a][0])}</button>`).join("");
    return `<div class="sec mission"><h3>${esc(me.emoji)} Votre mission — ${esc(me.name_fr)}</h3>${body}<div class="btns">${acts}</div></div>`;
  }

  function renderDetail(inc) {
    if (!inc) { $("#detail").innerHTML = '<div class="empty">Incident introuvable.</div>'; return; }
    const e = inc.enrichment || {};
    const w = e.weather;
    const cl = inc.classification;
    const s = inc.sat;
    const rl = inc.relay;
    const statusBtns = me.statuses.map((st) => `<button class="btn small ${inc.status === st ? "cur" : ""}" data-st="${st}">${esc(STATUS[st])}</button>`).join("");
    const photos = me.permissions.includes("view_photos");
    const reports = (inc.reports || []).map((r) => `<div class="rep">
        <b>${new Date(r.created_at * 1000).toLocaleTimeString("fr-FR")}</b> · ${esc(r.channel || "online")} · ${esc(r.kind || "")}
        ${r.vision ? ` · IA serveur : <b>${esc(r.vision.label_fr)}</b> (${esc(r.vision.engine)})` : ""}
        ${r.ai_label ? ` · IA téléphone : ${esc(r.ai_label)} ${Math.round((r.ai_score || 0) * 100)} %` : ""}
        ${r.spread_deg != null ? ` · ➡️ flammes vers <b>${Math.round(r.spread_deg)}° ${compass(r.spread_deg)}</b>` : ""}
        ${r.wind_from_deg != null ? ` · 🌬️ vent du <b>${Math.round(r.wind_from_deg)}° ${compass(r.wind_from_deg)}</b> (témoin)` : ""}
        ${r.azimuth_deg != null && r.compass_mode ? ` · 🧭 ${r.compass_mode === "fire" ? "visée du feu" : "visée de la fumée"} ${Math.round(r.azimuth_deg)}°` : ""}
        <div class="muted">${esc(r.description || "")}</div>
        ${r.photo && photos ? `<img loading="lazy" alt="photo" src="/api/admin/photo/${encodeURIComponent(r.photo)}?token=${encodeURIComponent(token)}">` : ""}
      </div>`).join("");
    const alerts = (inc.alerts || []).map((a) => `<li><span class="${a.ok ? "ok" : "ko"}">${a.ok ? "✓" : "✗"}</span> ${esc(a.channel)} — <span class="muted">${esc(a.detail || "")}</span></li>`).join("");
    const actions = (inc.actions || []).map((a) => `<li>${new Date(a.created_at * 1000).toLocaleTimeString("fr-FR")} · <b>${esc(a.role)}</b> · ${esc(a.action)}</li>`).join("");
    $("#detail").innerHTML = `
      <div class="hdr"><h2>Incident #${inc.id} ${inc.simulated ? '<span class="sim-tag">SIMULATION</span>' : ""}</h2>
        <span class="badge s-${esc(inc.status)}">${esc(STATUS[inc.status] || inc.status)}</span></div>
      <div class="btns" style="margin:0 0 8px"><button class="btn report-btn" id="reportBtn" style="flex:1;margin:0">📄 Rapport Officiel</button>
        <button class="btn report-btn" id="postBtn" style="flex:1;margin:0;filter:saturate(.6)">📑 Rapport Post-Incendie</button></div>
      <div class="muted mono">${inc.lat.toFixed(5)}, ${inc.lon.toFixed(5)} · ${esc(SOURCE[inc.source] || inc.source)} · ${inc.reports_count} signal(s) ·
        <a style="color:var(--cyan)" target="_blank" rel="noopener" href="https://maps.google.com/?q=${inc.lat},${inc.lon}">Maps</a></div>
      ${statusBtns ? `<div class="btns">${statusBtns}</div>` : '<div class="muted" style="margin-top:6px">Les statuts sont gérés par la Protection Civile et les Forêts.</div>'}
      <div style="height:10px"></div>
      ${mission(inc)}
      ${droneHtml(inc)}
      ${coordHtml(inc)}
      ${triHtml(inc)}
      <div class="sec ${cl?.category === "non_urgent" ? "cls-non" : cl?.category === "preventive" ? "cls-prev" : "cls-urgent"}"><h3>Classification contextuelle</h3>
        ${cl?.advice_fr ? `<div class="awareness">➡️ ${esc(cl.advice_fr)}</div>` : ""}
        ${cl ? `<b>${esc(cl.label_fr)}</b><div class="ar">${esc(cl.label_ar)}</div>
          ${cl.escalations?.length ? `<ul class="plain">${cl.escalations.map((x) => `<li>⬆ ${esc(x)}</li>`).join("")}</ul>` : ""}
          ${cl.reasons?.length ? `<ul class="plain muted">${cl.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
          ${cl.awareness_fr ? `<div class="awareness">💬 Message de sensibilisation envoyé au citoyen : ${esc(cl.awareness_fr)}</div>` : ""}`
        : '<span class="muted">Analyse en cours…</span>'}</div>
      ${s ? `<div class="sec"><h3>🛰️ Analyse satellite</h3>
        <div class="big3">
          <div><small>Surface estimée</small><b>${s.area_ha} ha${s.area_std?.std_ha != null ? ` <span class="sdv">± ${s.area_std.std_ha}</span>` : ""}</b><small class="ar">${s.area_ha} هكتار</small>${s.area_std?.std_ha != null ? `<small class="mono">σ bootstrap (${s.area_std.b}×, ${s.area_std.n} pixels) · IC90 ${s.area_std.ci90_ha[0]}–${s.area_std.ci90_ha[1]} ha</small>` : s.area_std ? `<small>σ : ${esc(s.area_std.method)}</small>` : ""}</div>
          <div><small>Direction</small><b>${s.direction ? esc(s.direction.fr) : "—"}</b><small class="ar">${s.direction ? esc(s.direction.ar) : ""}</small></div>
          <div><small>Intensité</small><b class="lvl-${esc(s.intensity.level)}">${esc(s.intensity.fr)}</b><small class="ar">${esc(s.intensity.ar)}</small></div>
        </div>
        <div class="muted" style="font-size:12px;margin-top:6px">${s.pixels} pixel(s) ${esc(s.sensors.join("/"))} · FRP max ${s.intensity.max_frp_mw} MW, total ${s.intensity.sum_frp_mw} MW
          ${s.direction ? ` · ${esc(s.direction.basis)}` : " · direction : vent et pente indisponibles"} · surface = ${esc(s.area_note)}
          ${s.non_urgent_reason ? `<br>${esc(s.non_urgent_reason)}` : ""}</div></div>` : ""}
      ${rl ? `<div class="sec"><h3>🗼 Certificat de la tour de guet</h3>
        <div class="kv"><span>Tour</span><span>${esc(rl.tower.name_fr)} (${rl.dist_km} km)</span>
        <span>Certificat</span><span class="mono">${esc(rl.cert_id)}</span>
        <span>Liaison</span><span>${rl.uplink.medium === "lora" ? `LoRa ${esc(rl.sensors?.lora?.freq_mhz || 433)} MHz, ${rl.uplink.hops.length} saut(s) : ${rl.uplink.hops.map((h) => `${esc(h.from)}→${esc(h.to)} ${h.km} km, ${h.rssi_dbm} dBm, SF${h.sf}, ${h.airtime_ms} ms`).join(" ; ")}` : "Satellite (message court), ~" + rl.uplink.latency_s + " s"}</span>
        ${rl.phone_leg ? `<span>Téléphone → tour</span><span>${rl.phone_leg.km} km, ${rl.phone_leg.ok ? `RSSI ${rl.phone_leg.rssi_dbm} dBm` : "hors portée directe (relais par téléphones)"}</span>` : ""}
        ${rl.chain?.ok ? `<span>Chaîne LoRa</span><span>${rl.chain.hops.map((h) => `${esc(h.from)}→${esc(h.to)} ${h.km} km · RSSI ${h.rssi_dbm} dBm · SNR ${h.snr_db} dB · SF${h.sf} · ACK ✓ ${Math.round(h.ack_ms)} ms${h.retries ? " (1 retransmission)" : ""}`).join("<br>")}<br><small class="muted">total ${rl.chain.total_ms} ms · marge la plus faible ${rl.chain.weakest_margin_db} dB · chemin le plus robuste (simulé)</small> <button class="btn small" data-replay="${esc(rl.tower.id)}">▶ rejouer</button></span>` : ""}
        <span>Signature</span><span class="mono cert">${esc(rl.algo)} ${esc(rl.signature.slice(0, 32))}…</span></div>
        ${rl.sensors ? `<div style="margin-top:8px"><b style="font-size:12px">Double vérification physique (fusion multi-capteurs)</b>${sensorRows(rl.sensors)}</div>` : ""}
        <div class="muted" style="font-size:12px">Radio simulée (bilan de liaison réel : FSPL ${esc(rl.sensors?.lora?.freq_mhz || 433)} MHz, sensibilité SX127x, temps d'antenne LoRa).</div></div>` : ""}
      <div class="sec"><h3>Contexte</h3><div class="kv">
        <span>Météo</span><span>${w ? `${w.now?.temp ?? "?"}°C, HR ${w.now?.rh ?? "?"} %, vent ${w.now?.wind_kmh ?? "?"} km/h — risque ${LEVEL[w.level]}` : "indisponible"}</span>
        <span>Pente</span><span>${e.slope ? `${e.slope.slope_pct} % vers ${e.slope.upslope_deg ?? "—"}°, alt. ${e.slope.elevation_m} m` : "—"}</span>
        <span>Satellite</span><span>${inc.satellite_confirmed ? "✓ confirmé (NASA FIRMS)" : "non confirmé"}</span>
        <span>Données terrain</span><span>${e.context_source === "local" ? "couche locale Tlemcen (hors ligne, positions de démonstration)" : e.context_source === "osm" ? "OpenStreetMap (en ligne)" : "—"}</span>
        ${e.route ? `<span>Itinéraire</span><span>${e.route.km} km, ~${e.route.minutes} min${e.route.estimated ? " — estimation hors ligne" : " (OSRM)"}</span>` : ""}</div></div>
      <div class="sec"><h3>Signalements</h3>${reports || '<span class="muted">—</span>'}</div>
      <div class="sec"><h3>Alertes émises</h3><ul class="plain">${alerts || "<li class='muted'>—</li>"}</ul></div>
      <div class="sec"><h3>Actions des agences</h3><ul class="plain">${actions || "<li class='muted'>aucune</li>"}</ul></div>`;
    $("#detail").querySelectorAll("[data-st]").forEach((b) => b.addEventListener("click", () => setStatus(inc.id, b.dataset.st)));
    $("#detail").querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => doAction(inc.id, b.dataset.act)));
    $("#detail").querySelectorAll("[data-req]").forEach((b) => b.addEventListener("click", () => sendRequest(inc.id, b.dataset.req)));
    $("#detail").querySelectorAll("[data-rq]").forEach((b) => b.addEventListener("click", () => answerRequest(+b.dataset.rq, b.dataset.to)));
    $("#reportBtn").addEventListener("click", () => openReport(inc));
    $("#postBtn").addEventListener("click", () => openPostFire(inc.id));
    bindDetailOps(inc);
    drawContext(inc);
  }
  const mission = (inc) => missionHtml(inc);

  async function setStatus(id, st) {
    try { upsert(await api(`/api/admin/incidents/${id}`, { method: "PATCH", json: { status: st } })); }
    catch (err) { toast(err.message); }
  }
  async function doAction(id, action) {
    try { upsert(await api(`/api/admin/incidents/${id}/actions`, { method: "POST", json: { action } })); toast("✓ " + me.action_labels[action][0]); }
    catch (err) { toast(err.message); }
  }

  // ------------------------------------------------------------ inter-agency coordination
  const RQ_STATUS = { open: ["en attente", "rq-open"], ack: ["acceptée", "rq-ack"], done: ["terminée", "rq-done"], declined: ["refusée", "rq-dec"] };
  const ag = (role) => me.agencies?.[role] || { short: role, emoji: "", name_fr: role, color: "#64748b" };
  const rqLabel = (k) => me.all_requests?.[k] || { fr: k, ar: "", emoji: "📣" };

  function reqItem(r, withIncident) {
    const k = rqLabel(r.kind), from = ag(r.from_role), to = ag(r.to_role), st = RQ_STATUS[r.status] || [r.status, ""];
    const mine = r.to_role === me.role && ["open", "ack"].includes(r.status);
    const btns = !mine ? "" : (r.status === "open"
      ? `<button class="btn small ok-b" data-rq="${r.id}" data-to="ack">Accepter</button><button class="btn small" data-rq="${r.id}" data-to="declined">Refuser</button>`
      : `<button class="btn small ok-b" data-rq="${r.id}" data-to="done">Terminée</button>`);
    return `<div class="rq ${st[1]} ${mine ? "mine" : ""}">
      <span>${k.emoji} <b>${esc(k.fr)}</b> ${withIncident ? `<a href="#incident-${r.incident_id}" data-goto="${r.incident_id}">#${r.incident_id}</a>` : ""}</span>
      <span class="muted">${esc(from.emoji)} ${esc(from.short)} → ${esc(to.emoji)} ${esc(to.short)} · ${new Date(r.updated_at * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</span>
      <span class="rq-st ${st[1]}">${esc(st[0])}</span>${btns}</div>`;
  }

  function coordHtml(inc) {
    const can = me.can_request || {};
    const byAgency = {};
    for (const [k, v] of Object.entries(can)) (byAgency[v.to] = byAgency[v.to] || []).push([k, v]);
    const groups = Object.entries(byAgency).map(([role, items]) => `<div class="rq-group"><small style="color:${esc(ag(role).color)}">${esc(ag(role).emoji)} ${esc(ag(role).short)}</small>
      ${items.map(([k, v]) => `<button class="btn small" data-req="${esc(k)}" title="${esc(v.ar)}">${v.emoji} ${esc(v.fr)}</button>`).join("")}</div>`).join("");
    const list = (inc.requests || []).map((r) => reqItem(r, false)).join("");
    return `<div class="sec coord"><h3>📣 Coordination inter-agences</h3>
      <div class="muted" style="font-size:12px">Demander un appui immédiat à une autre agence (visible par toutes les agences connectées) :</div>
      <input id="reqNote" class="rq-note" maxlength="200" placeholder="Précision facultative (ex. RN22 entre Hafir et Terny)">
      ${groups}
      ${list ? `<div class="rq-list">${list}</div>` : ""}</div>`;
  }

  async function loadRequests() {
    try { coordReqs = await api("/api/admin/requests"); } catch { coordReqs = []; }
    renderCoordBar();
  }

  function renderCoordBar() {
    const active = coordReqs.filter((r) => ["open", "ack"].includes(r.status));
    const forMe = active.filter((r) => r.to_role === me.role && r.status === "open").length;
    const was = $("#coordBar").hidden;
    $("#coordBar").hidden = !active.length;
    if (map && was !== $("#coordBar").hidden) setTimeout(() => map.invalidateSize(), 50);
    $("#coordBar").innerHTML = `<b class="cb-title">📣 COORDINATION ${forMe ? `<span class="cb-me">${forMe} pour vous</span>` : ""}</b>
      <div class="cb-list">${active.map((r) => reqItem(r, true)).join("")}</div>`;
    $("#coordBar").querySelectorAll("[data-rq]").forEach((b) => b.addEventListener("click", () => answerRequest(+b.dataset.rq, b.dataset.to)));
    $("#coordBar").querySelectorAll("[data-goto]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); select(+a.dataset.goto); }));
  }

  function onRequestEvent(r) {
    const k = coordReqs.findIndex((x) => x.id === r.id);
    if (k < 0) coordReqs.unshift(r); else coordReqs[k] = r;
    renderCoordBar();
    if (r.to_role === me.role && r.status === "open") {
      beep(2); flash();
      toast(`📣 ${ag(r.from_role).short} demande : ${rqLabel(r.kind).fr} (incident #${r.incident_id})`, 7000);
    } else if (r.from_role === me.role && r.status !== "open") {
      toast(`${ag(r.to_role).short} : « ${rqLabel(r.kind).fr} » ${RQ_STATUS[r.status]?.[0] || r.status}`, 5000);
    }
  }

  async function sendRequest(id, kind) {
    const note = ($("#reqNote")?.value || "").trim();
    try {
      upsert(await api(`/api/admin/incidents/${id}/requests`, { method: "POST", json: { kind, note } }));
      toast(`✓ Demande envoyée : ${rqLabel(kind).fr}`);
    } catch (err) { toast(err.message); }
  }
  async function answerRequest(rid, status) {
    try { onRequestEvent(await api(`/api/admin/requests/${rid}`, { method: "PATCH", json: { status } })); }
    catch (err) { toast(err.message); }
  }

  // ------------------------------------------------------------ official report (printable / PDF)
  function routeSvg(inc) {
    // v8: offline sketch of the intervention (no tiles, prints cleanly). Labels are placed so they never
    // cover a point or another label (8 candidate positions, else a numbered callout listed under the
    // sketch); margins keep every label inside the frame; a legend box explains every symbol.
    const e = inc.enrichment || {};
    const geom = (e.route?.geometry || []).map(([x, y]) => ({ lat: y, lon: x }));
    const st = (e.stations || [])[0];
    const water = (e.water || []).slice(0, 3), down = (e.downwind || []).slice(0, 3);
    const dir = inc.sat?.direction || (e.weather?.now?.wind_from_deg != null ? { deg: (e.weather.now.wind_from_deg + 180) % 360, wind: true } : null);
    const pts = [{ lat: inc.lat, lon: inc.lon }, ...geom, ...(st ? [st] : []), ...water, ...down];
    if (inc.relay?.tower) pts.push(inc.relay.tower);
    if (dir) { const en = arrowEnd(inc.lat, inc.lon, dir.deg, 2.5); pts.push({ lat: en[0], lon: en[1] }); }
    const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
    let [a, b, c, d] = [Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons)];
    const pad = Math.max(b - a, d - c, 0.02) * 0.12; a -= pad; b += pad; c -= pad; d += pad;
    const W = 640, H = 400, M = { t: 40, r: 26, b: 34, l: 26 };          // inner frame margins (labels stay inside)
    const IW = W - M.l - M.r, IH = H - M.t - M.b, kx = Math.cos(inc.lat * Math.PI / 180);
    const sc = Math.min(IW / ((d - c) * kx), IH / (b - a));
    const X = (lon) => +(M.l + (lon - c) * kx * sc + (IW - (d - c) * kx * sc) / 2).toFixed(1);
    const Y = (lat) => +(M.t + (b - lat) * sc + (IH - (b - a) * sc) / 2).toFixed(1);
    // localités (towns of the local layer inside the frame) for context
    const towns = [];
    if (geo) for (const f of geo.features) if (f.properties.kind === "place" && f.geometry.type === "Point") {
      const [lo, la] = f.geometry.coordinates;
      if (la > a && la < b && lo > c && lo < d && !down.some((p) => Math.abs(p.lat - la) < 0.003 && Math.abs(p.lon - lo) < 0.003)) towns.push({ lat: la, lon: lo, name: f.properties.name_fr });
    }
    // ---- label placement
    const boxes = [];                     // occupied rectangles [x1,y1,x2,y2]
    const hit = (r) => r[0] < M.l - 20 || r[2] > W - 4 || r[1] < 22 || r[3] > H - 4 || boxes.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]);
    const occupy = (x, y, rad) => boxes.push([x - rad, y - rad, x + rad, y + rad]);
    const callouts = [];
    const tw = (t, size) => [...t].length * size * 0.56 + 4;
    function label(x, y, txt, opt = {}) {
      const size = opt.size || 10.5, w = tw(txt, size), h = size + 4, g = opt.gap || 9;
      const cands = [[g, -h / 2], [-g - w, -h / 2], [-w / 2, -g - h], [-w / 2, g], [g, -h - 2], [g, 2], [-g - w, -h - 2], [-g - w, 2],
                     [2 * g, -h / 2], [-2 * g - w, -h / 2], [-w / 2, -2 * g - h], [-w / 2, 2 * g]];
      for (const [dx, dy] of cands) {
        const r = [x + dx, y + dy, x + dx + w, y + dy + h];
        if (!hit(r)) {
          boxes.push(r);
          const lead = Math.abs(dx) > g + w || Math.abs(dy) > g + h ? `<line x1="${x}" y1="${y}" x2="${r[0] + w / 2}" y2="${r[1] + h / 2}" stroke="#94a3b8" stroke-width=".7"/>` : "";
          return `${lead}<text x="${r[0] + 2}" y="${r[1] + h - 4}" font-size="${size}" ${opt.bold ? 'font-weight="700"' : ""} fill="${opt.color || "#0f172a"}" paint-order="stroke" stroke="#fff" stroke-width="3.2" stroke-linejoin="round">${esc(txt)}</text>`;
        }
      }
      callouts.push(txt);                // no free place: numbered callout, listed under the sketch
      const n = callouts.length;
      return `<circle cx="${x + 9}" cy="${y - 9}" r="7" fill="#0f172a"/><text x="${x + 9}" y="${y - 5.5}" font-size="9" fill="#fff" text-anchor="middle" font-weight="700">${n}</text>`;
    }
    // ---- drawing (shapes first, then points, then labels)
    let shapes = "", marks = "", labels = "";
    if (geo) for (const f of geo.features) if (f.properties.kind === "forest" && f.geometry.type === "Polygon")
      shapes += `<polygon points="${f.geometry.coordinates[0].map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}" fill="#22c55e30" stroke="#16a34a" stroke-width=".9"/>`;
    if (geo) for (const f of geo.features) if (f.properties.kind === "road" && f.geometry.type === "LineString")
      shapes += `<polyline points="${f.geometry.coordinates.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}" fill="none" stroke="#cbd5e1" stroke-width="2.2"/>`;
    if (geom.length > 1) shapes += `<polyline points="${geom.map((p) => `${X(p.lon)},${Y(p.lat)}`).join(" ")}" fill="none" stroke="#dc2626" stroke-width="3.4" stroke-linejoin="round" ${e.route.estimated ? 'stroke-dasharray="9 5"' : ""}/>`;
    const fx = X(inc.lon), fy = Y(inc.lat);
    if (dir) { const en = arrowEnd(inc.lat, inc.lon, dir.deg, 2.5); shapes += `<line x1="${fx}" y1="${fy}" x2="${X(en[1])}" y2="${Y(en[0])}" stroke="#ea580c" stroke-width="4.5" marker-end="url(#ah)"/>`;
      const mx = (fx + X(en[1])) / 2, my = (fy + Y(en[0])) / 2; occupy(mx, my, 6); occupy(X(en[1]), Y(en[0]), 8); }
    // points occupy their place before any label is placed
    occupy(fx, fy, 13);
    for (const w of water) occupy(X(w.lon), Y(w.lat), 6);
    for (const p of down) occupy(X(p.lon), Y(p.lat), 6);
    for (const t of towns) occupy(X(t.lon), Y(t.lat), 4);
    if (st) occupy(X(st.lon), Y(st.lat), 8);
    if (inc.relay?.tower) occupy(X(inc.relay.tower.lon), Y(inc.relay.tower.lat), 9);
    for (const t of towns) marks += `<circle cx="${X(t.lon)}" cy="${Y(t.lat)}" r="3.2" fill="#64748b" stroke="#fff"/>`;
    for (const w of water) marks += `<circle cx="${X(w.lon)}" cy="${Y(w.lat)}" r="5.5" fill="#2563eb" stroke="#fff" stroke-width="1.5"/>`;
    for (const p of down) marks += `<circle cx="${X(p.lon)}" cy="${Y(p.lat)}" r="5" fill="#f59e0b" stroke="#7c2d12" stroke-width="1"/>`;
    if (st) marks += `<rect x="${X(st.lon) - 7}" y="${Y(st.lat) - 7}" width="14" height="14" rx="2" fill="#dc2626" stroke="#fff" stroke-width="1.5"/><text x="${X(st.lon)}" y="${Y(st.lat) + 3}" font-size="7.5" font-weight="700" fill="#fff" text-anchor="middle">PC</text>`;
    if (inc.relay?.tower) marks += `<text x="${X(inc.relay.tower.lon)}" y="${Y(inc.relay.tower.lat) + 5}" font-size="15" text-anchor="middle">🗼</text>`;
    marks += `<circle cx="${fx}" cy="${fy}" r="10" fill="#dc2626" stroke="#fff" stroke-width="2.5"/><circle cx="${fx}" cy="${fy}" r="16" fill="none" stroke="#dc2626" stroke-width="1.2" stroke-dasharray="3 3"/>`;
    labels += label(fx, fy, `Foyer #${inc.id}`, { size: 12.5, bold: true, color: "#991b1b", gap: 16 });
    if (st) labels += label(X(st.lon), Y(st.lat), st.name || "Caserne PC", { size: 11, bold: true, gap: 10 });
    for (const p of down) labels += label(X(p.lon), Y(p.lat), `⚠ ${p.name || p.type} (${p.dist_km} km)`, { color: "#9a3412" });
    for (const w of water) labels += label(X(w.lon), Y(w.lat), w.name || w.type, { color: "#1e3a8a" });
    for (const t of towns) labels += label(X(t.lon), Y(t.lat), t.name, { size: 9.5, color: "#475569" });
    if (inc.relay?.tower) labels += label(X(inc.relay.tower.lon), Y(inc.relay.tower.lat), inc.relay.tower.name_fr || "Tour", { size: 9.5, color: "#0e7490", gap: 11 });
    // scale bar (1, 2 or 5 km) + north arrow, in the bottom margin / top margin (never over the map)
    const kmPx = sc / 111.32, sk = [1, 2, 5, 10].find((k) => k * kmPx >= 50) || 10, sbw = sk * kmPx;
    const furn = `<g font-size="10" fill="#334155"><rect x="${M.l}" y="${H - 20}" width="${sbw.toFixed(1)}" height="5" fill="#334155"/><rect x="${M.l + sbw / 2}" y="${H - 20}" width="${(sbw / 2).toFixed(1)}" height="5" fill="#fff" stroke="#334155" stroke-width=".8"/>
      <text x="${M.l}" y="${H - 24}">0</text><text x="${(M.l + sbw).toFixed(1)}" y="${H - 24}" text-anchor="middle">${sk} km</text></g>
      <g transform="translate(${W - 22},32)"><path d="M0,-12 L7,8 L0,3 L-7,8 Z" fill="#0f172a"/><text y="-15" font-size="11" font-weight="800" text-anchor="middle">N</text></g>
      <text x="${M.l}" y="18" font-size="11" font-weight="700" fill="#334155">Croquis d'intervention — incident #${inc.id}</text>`;
    const callTxt = callouts.length ? `<div class="callouts">${callouts.map((t, k) => `<span><b>${k + 1}</b> ${esc(t)}</span>`).join("")}</div>` : "";
    return `<figure class="sketch"><svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block">
      <defs><marker id="ah" markerWidth="8" markerHeight="8" refX="4" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#ea580c"/></marker>
      <clipPath id="frame"><rect x="${M.l - 10}" y="${M.t - 10}" width="${IW + 20}" height="${IH + 20}"/></clipPath></defs>
      <rect x="0" y="0" width="${W}" height="${H}" fill="#f8fafc"/>
      <rect x="${M.l - 10}" y="${M.t - 10}" width="${IW + 20}" height="${IH + 20}" fill="#fff" stroke="#e2e8f0"/>
      <g clip-path="url(#frame)">${shapes}</g>${marks}${labels}${furn}</svg>${callTxt}
      ${sketchLegend(!!geom.length, e.route?.estimated, !!dir, dir?.wind, !!inc.relay?.tower)}</figure>`;
  }

  function sketchLegend(route, est, prop, fromWind, tower) {
    const it = (svg, txt) => `<div class="lg-it"><svg width="34" height="16" viewBox="0 0 34 16">${svg}</svg><span>${txt}</span></div>`;
    return `<div class="legend"><b>Légende</b><div class="lg-grid">
      ${it('<circle cx="17" cy="8" r="6" fill="#dc2626" stroke="#fff" stroke-width="1.5"/><circle cx="17" cy="8" r="7.5" fill="none" stroke="#dc2626" stroke-dasharray="2 2"/>', "Foyer de l'incendie")}
      ${it(`<line x1="2" y1="8" x2="32" y2="8" stroke="#dc2626" stroke-width="3.4" ${est ? 'stroke-dasharray="6 3"' : ""}/>`, `Itinéraire d'intervention${est ? " (pointillé = estimation hors ligne)" : route ? " (OSRM)" : " (indisponible)"}`)}
      ${it('<defs><marker id="lgah" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#ea580c"/></marker></defs><line x1="3" y1="8" x2="26" y2="8" stroke="#ea580c" stroke-width="3.5" marker-end="url(#lgah)"/>', `Direction de propagation${prop ? (fromWind ? " (déduite du vent)" : " (satellite)") : " (inconnue)"}`)}
      ${it('<rect x="10" y="1" width="14" height="14" rx="2" fill="#dc2626"/><text x="17" y="11" font-size="7" font-weight="700" fill="#fff" text-anchor="middle">PC</text>', "Caserne / unité de la Protection Civile")}
      ${it('<circle cx="17" cy="8" r="5.5" fill="#2563eb" stroke="#fff" stroke-width="1.5"/>', "Point d'eau (barrage, retenue, citerne)")}
      ${it('<rect x="3" y="2" width="28" height="12" fill="#22c55e30" stroke="#16a34a"/>', "Zone forestière (couche locale démo)")}
      ${it('<circle cx="17" cy="8" r="5" fill="#f59e0b" stroke="#7c2d12"/>', "Localité sous le vent (à prévenir)")}
      ${it('<circle cx="17" cy="8" r="3.5" fill="#64748b" stroke="#fff"/>', "Autre agglomération")}
      ${it('<line x1="2" y1="8" x2="32" y2="8" stroke="#cbd5e1" stroke-width="2.2"/>', "Route principale (tracé schématique)")}
      ${tower ? it('<text x="17" y="13" font-size="13" text-anchor="middle">🗼</text>', "Tour de guet ayant certifié l'alerte") : ""}
    </div><small>Positions des couches locales approximatives (démonstration, non officielles). Échelle et nord indiqués sur le croquis.</small></div>`;
  }

  function compassSvg(deg) {
    if (deg == null) return "";
    return `<svg viewBox="0 0 80 80" width="80" height="80"><circle cx="40" cy="40" r="36" fill="#fff" stroke="#94a3b8"/>
      ${["N", "E", "S", "O"].map((t, i) => `<text x="${40 + 28 * Math.sin(i * Math.PI / 2)}" y="${44 - 28 * Math.cos(i * Math.PI / 2)}" font-size="10" text-anchor="middle" fill="#64748b">${t}</text>`).join("")}
      <g transform="rotate(${deg} 40 40)"><path d="M40 10 L48 44 L40 38 L32 44 Z" fill="#ea580c"/></g></svg>`;
  }

  function openReport(inc) {
    const w = window.open("", "_blank");
    if (!w) { toast("Autorisez les fenêtres pop-up pour générer le rapport."); return; }
    const e = inc.enrichment || {}, s = inc.sat, rl = inc.relay, cl = inc.classification, rt = e.route, now = e.weather?.now || {};
    const st = (e.stations || [])[0];
    const base = location.origin + location.pathname.replace(/[^/]*$/, "");
    const dt = new Date();
    const ref = `HU-${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}-${inc.id}-${me.short.replace(/\W/g, "").toUpperCase()}`;
    const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
    const dirTxt = s?.direction ? `${esc(s.direction.fr)} <span class="ar">${esc(s.direction.ar)}</span>` : (now.wind_from_deg != null ? `vers le ${compass((now.wind_from_deg + 180) % 360)} (déduit du vent)` : "—");
    const dirDeg = s?.direction?.deg ?? (now.wind_from_deg != null ? (now.wind_from_deg + 180) % 360 : null);
    const reqs = (inc.requests || []).map((r) => `<tr><td>${new Date(r.created_at * 1000).toLocaleTimeString("fr-FR")}</td><td>${esc(ag(r.from_role).short)} → ${esc(ag(r.to_role).short)}</td><td>${esc(rqLabel(r.kind).fr)}${r.note ? ` — ${esc(r.note)}` : ""}</td><td>${esc(RQ_STATUS[r.status]?.[0] || r.status)}</td></tr>`).join("");
    const acts = (inc.actions || []).map((a) => `<tr><td>${new Date(a.created_at * 1000).toLocaleTimeString("fr-FR")}</td><td>${esc(ag(a.role).short)}</td><td colspan="2">${esc(a.action)}</td></tr>`).join("");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Rapport officiel ${ref}</title>
<style>
  @page { size: A4; margin: 18mm 14mm 14mm; }
  .sketch { margin: 8px 0 0; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }
  .legend { border-top: 1px solid #cbd5e1; background: #fff; padding: 8px 10px; font-size: 11px; }
  .legend > b { display: block; font-size: 11.5px; text-transform: uppercase; letter-spacing: .8px; margin-bottom: 4px; }
  .lg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 3px 14px; }
  .lg-it { display: flex; align-items: center; gap: 6px; } .lg-it svg { flex: none; }
  .legend small { display: block; margin-top: 5px; color: #64748b; font-size: 10px; }
  .callouts { display: flex; flex-wrap: wrap; gap: 4px 12px; padding: 6px 10px; font-size: 10.5px; border-top: 1px dashed #cbd5e1; }
  .callouts b { display: inline-grid; place-items: center; width: 15px; height: 15px; border-radius: 50%; background: #0f172a; color: #fff; font-size: 9px; }
  tr { break-inside: avoid; page-break-inside: avoid; } h2 { break-after: avoid; page-break-after: avoid; }
  td { overflow-wrap: anywhere; }
  body { font: 12.5px/1.45 "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; max-width: 820px; margin: 0 auto; padding: 18px; }
  header { display: flex; align-items: center; gap: 14px; border-bottom: 3px solid ${me.color}; padding-bottom: 10px; }
  header img { width: 64px; height: 64px; }
  header h1 { margin: 0; font-size: 20px; letter-spacing: .5px; } header p { margin: 2px 0; color: #475569; }
  .ref { margin-inline-start: auto; text-align: end; font-size: 11px; color: #475569; }
  .ref b { display: block; font-size: 13px; color: #0f172a; font-family: Consolas, monospace; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 1px; color: ${me.color}; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px; margin: 16px 0 6px; }
  table { width: 100%; border-collapse: collapse; } th, td { text-align: start; padding: 4px 6px; border-bottom: 1px solid #eef2f7; vertical-align: top; }
  th { width: 34%; color: #475569; font-weight: 600; }
  .grid { display: grid; grid-template-columns: 1fr 1fr 1fr 90px; gap: 8px; }
  .box { border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px; text-align: center; } .box b { display: block; font-size: 17px; } .box small { color: #64748b; }
  .ar { font-family: "Noto Kufi Arabic", Tahoma, sans-serif; direction: rtl; unicode-bidi: isolate; }
  .warn { background: #fff7ed; border: 1px solid #fdba74; padding: 6px 8px; border-radius: 6px; font-size: 11.5px; }
  .sig { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin-top: 26px; } .sig div { border-top: 1px solid #94a3b8; padding-top: 4px; color: #475569; height: 70px; }
  .tools { background: #fff; padding: 8px 0 12px; text-align: end; }
  .tools button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid ${me.color}; background: ${me.color}; color: #fff; cursor: pointer; }
  footer { margin-top: 20px; font-size: 10.5px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 6px; }
  @media print { .tools { display: none; } body { padding: 0; } }
</style></head><body>
<div class="tools"><button onclick="window.print()">🖨️ Imprimer / Enregistrer en PDF</button></div>
<header><img src="${base}img/logo.png" alt="Help Us">
  <div><h1>HELP US — Rapport officiel d'intervention</h1>
  <p>${esc(me.emoji)} <b>${esc(me.name_fr)}</b> · <span class="ar">${esc(me.name_ar)}</span></p>
  <p>Wilaya de Tlemcen · Système d'alerte précoce aux feux de forêt</p></div>
  <div class="ref">Référence<b>${ref}</b>${dt.toLocaleDateString("fr-FR")} ${dt.toLocaleTimeString("fr-FR")}</div></header>
${inc.simulated ? '<p class="warn">⚠ Incident de SIMULATION (démonstration ECO-AWARE 2026) : les données ne décrivent pas un feu réel.</p>' : ""}
<h2>1. Identification du feu</h2>
<table>
${row("Incident", `#${inc.id} — ${esc(STATUS[inc.status] || inc.status)} — ${esc(SOURCE[inc.source] || inc.source)}`)}
${row("Première détection", new Date(inc.created_at * 1000).toLocaleString("fr-FR"))}
${row("Coordonnées (WGS84)", `<b>${inc.lat.toFixed(5)}° N, ${Math.abs(inc.lon).toFixed(5)}° ${inc.lon < 0 ? "O" : "E"}</b> (${inc.lat.toFixed(5)}, ${inc.lon.toFixed(5)})`)}
${row("Classification", cl ? `${esc(cl.label_fr)} <span class="ar">${esc(cl.label_ar)}</span>` : "—")}
${row("Signalements", `${inc.reports_count} · satellite : ${inc.satellite_confirmed || inc.source === "satellite" ? "confirmé (NASA FIRMS)" : "non confirmé"}`)}
</table>
<div class="grid" style="margin-top:8px">
  <div class="box"><small>Surface estimée</small><b>${s ? `${s.area_ha} ha${s.area_std?.std_ha != null ? ` ± ${s.area_std.std_ha}` : ""}` : "—"}</b><small>${s ? esc(s.area_note) + (s.area_std?.std_ha != null ? ` · écart-type par bootstrap sur ${s.area_std.n} pixels (${s.area_std.b} tirages), IC90 ${s.area_std.ci90_ha[0]}–${s.area_std.ci90_ha[1]} ha` : "") : "pas de mesure satellite"}</small></div>
  <div class="box"><small>Direction de propagation</small><b>${dirTxt}</b><small>${s?.direction ? esc(s.direction.basis) : ""}</small></div>
  <div class="box"><small>Intensité</small><b>${s ? esc(s.intensity.fr) : "—"}</b><small>${s ? `FRP max ${s.intensity.max_frp_mw} MW` : ""}</small></div>
  <div class="box" style="padding:2px">${compassSvg(dirDeg)}</div>
</div>
<h2>2. Itinéraire d'intervention</h2>
<table>
${row("Unité la plus proche", st ? `${esc(st.name || "Protection Civile")} — ${st.dist_km} km${st.source === "local" ? " (couche locale, position de démonstration)" : ""}` : "—")}
${row("Itinéraire", rt ? `<b>${rt.km} km, ETA ~${rt.minutes} min</b> ${rt.estimated ? "— estimation hors ligne (distance directe × 1,4, 45 km/h)" : "— calculé par OSRM sur le réseau routier"}` : "indisponible")}
${row("Points d'eau", (e.water || []).slice(0, 4).map((x) => `${esc(x.name || x.type)} (${x.dist_km} km)`).join(" · ") || "—")}
${row("Localités sous le vent", (e.downwind || []).map((p) => `${esc(p.name || p.type)} (${p.dist_km} km)`).join(" · ") || "aucune connue")}
${row("Météo", now.temp != null ? `${now.temp} °C, HR ${now.rh} %, vent ${now.wind_kmh} km/h de ${compass(now.wind_from_deg)}` : "indisponible")}
</table>
${routeSvg(inc)}
${rl ? `<h2>3. Certification par tour de guet</h2><table>
${row("Tour", `${esc(rl.tower.name_fr)} (${rl.dist_km} km)`)}
${row("Certificat", `<code>${esc(rl.cert_id)}</code> · ${esc(rl.algo)}`)}
${row("Liaison", rl.uplink.medium === "lora" ? `LoRa ${esc(rl.sensors?.lora?.freq_mhz || 433)} MHz, ${rl.uplink.hops.length} saut(s)` : "satellite (message court)")}
${rl.sensors ? row("Capteurs (simulés)", `IR MLX90614 ${rl.sensors.mlx90614.ir_c} °C · air BME280 ${rl.sensors.bme280.air_c} °C · CO2 MH-Z19B ${rl.sensors.mhz19b.co2_ppm} ppm → <b>${esc(VERDICT[rl.sensors.fusion.verdict][0])}</b>`) : ""}
</table>` : ""}
<h2>${rl ? 4 : 3}. Coordination et actions</h2>
<table><tr><th>Heure</th><th>Agences</th><th>Objet</th><th>Statut</th></tr>${reqs}${acts || ""}${!reqs && !acts ? '<tr><td colspan="4">aucune</td></tr>' : ""}</table>
<div class="sig"><div>Le chef d'intervention — ${esc(me.short)}</div><div>Visa / cachet</div></div>
<footer>Document généré par la plateforme Help Us (équipe HELP US, ECO-AWARE 2026) à partir des données disponibles au ${dt.toLocaleString("fr-FR")}. Surface et direction issues des détections satellite et de la météo : à confirmer sur le terrain. Capteurs des tours et liaisons radio simulés dans la version de démonstration.</footer>
</body></html>`;
    w.document.open(); w.document.write(html); w.document.close();
  }

  // ============================================================ v5: tower actuators, drones, compass rose, bearings, IoT, post-fire
  const can = (p) => me.permissions.includes(p);
  function towerButtons(id, compact) {
    const r = sensors[id] || {};
    let b = "";
    if (can("misting")) b += `<button class="btn small" data-mist="${esc(id)}" data-on="${r.misting?.on ? 0 : 1}">${r.misting?.on ? "⏹ Arrêter brumisation" : "💧 Brumisation"}</button>`;
    if (can("suppression")) b += `<button class="btn small" data-supp="${esc(id)}">💦 Extinction</button>`;
    if (can("misting") && (r.water_level_pct ?? 100) < 60) b += `<button class="btn small" data-refill="${esc(id)}">🚛 Remplir</button>`;
    if (!compact && can("tower_ops")) b += `<button class="btn small" data-detect="${esc(id)}">Simuler une détection capteur</button>`;
    return b;
  }
  document.addEventListener("click", async (e) => {
    const m = e.target.closest("[data-mist]"), sp = e.target.closest("[data-supp]"), rf = e.target.closest("[data-refill]");
    try {
      if (m) { await api(`/api/admin/towers/${m.dataset.mist}/misting`, { method: "POST", json: { on: m.dataset.on === "1" } }); loadSensors(); }
      if (sp) { await api(`/api/admin/towers/${sp.dataset.supp}/suppression`, { method: "POST" }); loadSensors(); }
      if (rf) { await api(`/api/admin/towers/${rf.dataset.refill}/refill`, { method: "POST" }); loadSensors(); }
    } catch (err) { toast(err.message); }
  });

  function chime() { play("preventive"); }   // preventive alert: soft two-tone, not the fire siren

  // ---------- per-agency extra panels
  function predHtml(p) {
    if (!p?.available) return "";
    const names = { weather: "Météo", vegetation: "Végétation", satellite: "Satellite FIRMS", topography: "Pente / exposition", human: "Routes (humain)", model: "Modèle ML" };
    return `<div style="margin-top:8px"><b style="font-size:12px">🔮 Prédiction multi-sources : danger ${p.score_pct} %${p.std_pct != null ? ` ± ${p.std_pct}` : ""} (${esc(p.level_fr)}) · précision ${p.precision_pct ?? p.confidence_pct} % ${p.precision_status ? `(${esc(p.precision_status)})` : ""}</b>
      <div class="bars">${Object.entries(p.sources).map(([k, v]) => `<div class="bar"><span>${names[k] || k} ×${v.weight}</span><i style="width:${Math.max(3, v.score_pct)}%" title="${esc(v.detail)}"></i><span>${v.score_pct} %</span></div>`).join("")}</div>
      <div class="muted" style="font-size:11px;margin-top:4px">${p.missing.length ? `Sources absentes : ${p.missing.map((k) => names[k] || k).join(", ")}. ` : ""}${esc(p.honesty_fr)}</div></div>`;
  }
  function roleExtras(inc) {
    const e = inc.enrichment || {};
    const now = e.weather?.now || {};
    const cl = inc.classification || {};
    let h = gisHtml(e.gis);
    if (me.role === "forets") {
      h += predHtml(e.prediction);
      if (inc.category === "preventive") h += `<div class="awareness" style="margin-top:6px">${cl.label === "sabotage" ? "🛞 Retirer le pneu / l'objet, nettoyer le site, prévenir la Gendarmerie." : "🔆 Reflet solaire : envoyer le drone d'inspection ou une patrouille pour retirer le verre / miroir."}</div>`;
      h += `<div class="muted" style="font-size:12px;margin-top:6px">Couches utiles : « Carte de risque (GEE) » et « Zones brûlées dNBR » dans le sélecteur de la carte (sécheresse et couvert végétal).</div>`;
    } else if (me.role === "gendarmerie") {
      const reps = (inc.reports || []).slice().sort((a, b) => a.created_at - b.created_at);
      const first = reps[0];
      const tri = inc.triangulation;
      const back = now.wind_from_deg != null ? `${Math.round(now.wind_from_deg)}° (${compass(now.wind_from_deg)}) : le feu est parti du côté d'où vient le vent` : "vent inconnu";
      h += `<div style="margin-top:8px"><b style="font-size:12px">🔎 Analyse du point de départ (enquête)</b><div class="kv">
        <span>1er signal</span><span>${first ? `${new Date(first.created_at * 1000).toLocaleTimeString("fr-FR")} · ${esc(first.channel || "")} ${first.kind === "suspect" ? "· objet suspect" : ""}` : "—"}</span>
        <span>Position d'origine</span><span>${tri && !tri.provisional ? `triangulée (${tri.n} relèvements, ± ${tri.spread_m} m)` : `${inc.lat.toFixed(5)}, ${inc.lon.toFixed(5)}`}</span>
        <span>Côté amont</span><span>${esc(back)}</span>
        <span>Accès</span><span>${e.road ? `${esc(e.road.name)} à ${e.road.km} km` : "—"}</span>
        <span>Témoins</span><span>${reps.length} signalement(s), ${reps.filter((r) => r.azimuth_deg != null).length} avec boussole</span></div>
        ${inc.category === "preventive" && cl.label === "sabotage" ? '<div class="awareness">🚔 Suspicion d\'acte criminel : sécuriser l\'axe, surveiller la zone, relever les indices.</div>' : ""}</div>`;
    } else if (me.role === "croissant_rouge") {
      const pl = (e.places || []).filter((p) => ["school", "hospital", "clinic", "village", "town", "hamlet"].includes(p.type));
      const dw = new Set((e.downwind || []).map((p) => p.name));
      h += `<div style="margin-top:8px"><b style="font-size:12px">🧭 Exposition selon le vent (${now.wind_from_deg != null ? `vent de ${compass(now.wind_from_deg)} ${Math.round(now.wind_from_deg)}°` : "vent inconnu"})</b>
        <div class="kv">${pl.slice(0, 8).map((p) => `<span>${dw.has(p.name) ? "⚠️" : "·"} ${esc(p.name || p.type)}</span><span>${p.dist_km} km au ${compass(p.bearing)} (${p.bearing}°) ${dw.has(p.name) ? "<b>— sous le vent, évacuer</b>" : ""}</span>`).join("") || "<span>—</span><span>aucune localité connue</span>"}</div>
        <div class="muted" style="font-size:12px">Itinéraires d'évacuation indicatifs (traits verts) : des villages menacés vers le point ⛑️ au vent.</div></div>`;
    } else if (me.role === "protection_civile") {
      const d = (inc.drones || [])[0];
      h += `<div class="muted" style="font-size:12px;margin-top:6px">${d ? "🚁 Drone engagé : suivez la vidéo dans la section Drone." : can("drone_ops") ? "🚁 Aucun drone : bouton « Envoyer le drone » ci-dessous." : ""}</div>`;
    }
    return h;
  }

  // ---------- triangulation (compass bearings)
  function triHtml(inc) {
    const obs = (inc.reports || []).filter((r) => r.azimuth_deg != null && r.obs_lat != null);
    const tri = inc.triangulation;
    if (!obs.length && !tri) return "";
    return `<div class="sec"><h3>🧭 Boussole et triangulation</h3><div class="kv">
      ${obs.map((r) => `<span>${r.channel === "tower" ? "🗼 " + esc(r.reporter) : "📱 témoin"}</span><span>${Math.round(r.azimuth_deg)}° (${compass(r.azimuth_deg)}) · ${esc(r.azimuth_src || "")}</span>`).join("")}
      <span>Résultat</span><span>${tri ? (tri.provisional ? esc(tri.note || "position provisoire") : `<b>croisement de ${tri.n} relèvements</b> : ${tri.lat}, ${tri.lon} · dispersion ${tri.spread_m} m · angle ${tri.angle_deg}°`) : "position GPS / capteurs (relèvements en confirmation)"}</span></div></div>`;
  }
  function drawBearings(inc) {
    triLayer.clearLayers();
    for (const r of (inc.reports || []).filter((x) => x.azimuth_deg != null && x.obs_lat != null)) {
      const end = arrowEnd(r.obs_lat, r.obs_lon, r.azimuth_deg, Math.max(2, geoKm(r.obs_lat, r.obs_lon, inc.lat, inc.lon) * 1.35));
      L.polyline([[r.obs_lat, r.obs_lon], end], { color: "#a78bfa", weight: 2, dashArray: "6 5" })
        .bindTooltip(`${r.channel === "tower" ? "Tour" : "Témoin"} : ${Math.round(r.azimuth_deg)}°`).addTo(triLayer);
      L.circleMarker([r.obs_lat, r.obs_lon], { radius: 5, color: "#a78bfa", fillOpacity: 1 }).addTo(triLayer);
    }
    const tri = inc.triangulation;
    if (tri && !tri.provisional) L.circle([tri.lat, tri.lon], { radius: Math.max(60, tri.spread_m), color: "#a78bfa", weight: 2, fillOpacity: 0.12 })
      .bindTooltip(`Point triangulé (± ${tri.spread_m} m)`).addTo(triLayer);
  }
  function geoKm(a, b, c, d) {
    const r = Math.PI / 180, p = (c - a) * r, l = (d - b) * r;
    const h = Math.sin(p / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(l / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  }

  // ---------- compass rose on the map: North, wind, spread direction
  function drawRose(inc) {
    const el = document.getElementById("roseCtl");
    if (!el) return;
    const now = inc?.enrichment?.weather?.now || {};
    const windTo = now.wind_from_deg != null ? (now.wind_from_deg + 180) % 360 : null;
    const spread = inc?.sat?.direction?.deg ?? windTo;
    const arrow = (deg, color, len, w) => deg == null ? "" : `<g transform="rotate(${deg} 66 66)"><line x1="66" y1="66" x2="66" y2="${66 - len}" stroke="${color}" stroke-width="${w}" stroke-linecap="round"/><path d="M${66 - 7} ${66 - len + 9} L66 ${66 - len - 3} L${66 + 7} ${66 - len + 9} Z" fill="${color}"/></g>`;
    let ticks = "";
    for (let d = 0; d < 360; d += 30) ticks += `<line x1="66" y1="8" x2="66" y2="${d % 90 ? 13 : 17}" stroke="#64748b" stroke-width="${d % 90 ? 1 : 2}" transform="rotate(${d} 66 66)"/>`;
    el.innerHTML = `<div class="rose"><svg viewBox="0 0 132 132" width="128" height="128">
      <circle cx="66" cy="66" r="60" fill="none" stroke="#334155" stroke-width="2"/>${ticks}
      <text x="66" y="30" text-anchor="middle" font-size="15" font-weight="800" fill="#ff4d4f">N</text>
      <text x="104" y="71" text-anchor="middle" font-size="11" fill="#94a3b8">E</text><text x="66" y="112" text-anchor="middle" font-size="11" fill="#94a3b8">S</text><text x="28" y="71" text-anchor="middle" font-size="11" fill="#94a3b8">O</text>
      ${arrow(windTo, "#60a5fa", 40, 3)}${arrow(inc?.sat?.direction?.deg ?? null, "#fb923c", 50, 5)}
      <circle cx="66" cy="66" r="4" fill="#e6edf7"/></svg>
      <div class="rose-txt">${now.wind_from_deg != null ? `<span style="color:#60a5fa">vent → ${Math.round(windTo)}° ${compass(windTo)} · ${now.wind_kmh} km/h</span><br>` : "vent : —<br>"}
        <span style="color:#fb923c">propagation ${spread != null ? `${Math.round(spread)}° ${compass(spread)}${inc?.sat?.direction ? "" : " (vent)"}` : "—"}</span></div></div>`;
  }

  // ---------- Drone-in-a-Box
  async function loadDrones() {
    try { droneData = await api("/api/admin/drones"); } catch { return; }
    droneLayer.clearLayers(); droneMarkers.clear();
    for (const b of droneData.bases) L.marker([b.lat, b.lon], { icon: L.divIcon({ className: "", html: '<div class="box-ic">📦</div>', iconSize: [16, 16], iconAnchor: [-4, 18] }) })
      .bindTooltip(`${b.name_fr} (simulé)`).addTo(droneLayer);
    for (const m of droneData.missions) onDrone(m, true);
  }
  function onDrone(st, silent) {
    const k = droneData.missions.findIndex((x) => x.id === st.id);
    const prev = k >= 0 ? droneData.missions[k] : null;
    if (k < 0) droneData.missions.unshift(st); else droneData.missions[k] = st;
    let mk = droneMarkers.get(st.id);
    if (st.phase === "done") { if (mk) { droneLayer.removeLayer(mk.m); droneLayer.removeLayer(mk.l); droneMarkers.delete(st.id); } }
    else {
      if (!mk) {
        const l = L.polyline([[st.base.lat, st.base.lon], [st.target.lat, st.target.lon]], { color: "#a78bfa", weight: 2, dashArray: "3 6" }).addTo(droneLayer);
        const m = L.marker([st.pos.lat, st.pos.lon], { icon: L.divIcon({ className: "", html: '<div class="drone-ic">🚁</div>', iconSize: [24, 24] }), zIndexOffset: 900 }).addTo(droneLayer);
        mk = { m, l }; droneMarkers.set(st.id, mk);
      }
      mk.m.setLatLng([st.pos.lat, st.pos.lon]);
      mk.m.bindTooltip(`Drone #${st.id} · ${st.phase_fr}${st.eta_left_s ? ` · arrivée ${fmtS(st.eta_left_s)}` : ""}`);
    }
    if (!silent && prev && prev.phase !== st.phase && st.phase === "drop") beep(1);
    const inc = incidents.find((i) => i.id === st.incident_id);
    if (inc) {
      const j = (inc.drones || []).findIndex((d) => d.id === st.id);
      inc.drones = inc.drones || [];
      if (j < 0) inc.drones.push(st); else inc.drones[j] = st;
      if (selected === inc.id) updateDroneSection(inc);
    }
  }
  const fmtS = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  const PH = ["detection", "transit", "drop", "stream"];
  function droneBody(d) {
    const st = droneData.missions.find((x) => x.id === d.id) || d;
    const idx = PH.indexOf(st.phase);
    return `<div class="steps">${["① Détection / triangulation", "② Décollage + vol 70 km/h", "③ Largage capsules", "④ Vidéo en direct"].map((t, i) =>
        `<div class="${st.phase === "done" || i < idx ? "done" : i === idx ? "now" : ""}">${t}</div>`).join("")}</div>
      <div class="kv"><span>Base</span><span>${esc(st.base.name_fr)} · ${st.dist_km} km</span>
      <span>Phase</span><span><b>${esc(st.phase_fr || st.phase)}</b></span>
      ${st.eta_left_s ? `<span>Arrivée dans</span><span class="countdown">${fmtS(st.eta_left_s)}</span>` : `<span>Temps de vol</span><span>${fmtS(st.eta_s)} ${st.under_5_min ? "(< 5 min ✓)" : "(> 5 min)"}</span>`}
      <span>Capsules</span><span>${st.capsules ? `${st.capsules_dropped ?? 0}/${st.capsules} larguées (${st.capsule_kg} kg, s'ouvrent au contact des flammes)` : "mission d'inspection (sans capsule)"}</span>
      <span>Batterie / altitude</span><span>${st.battery_pct ?? 100} % · ${st.alt_m ?? 0} m</span></div>
      <div class="muted" style="font-size:11px">Drone simulé${st.speedup > 1 ? ` · horloge accélérée ×${st.speedup} pour la démo` : ""} · origine : ${esc(st.origin || "")}</div>
      ${["stream", "drop"].includes(st.phase) && (me.role === "protection_civile" || me.role === "forets") ? `<div class="feed-wrap"><canvas id="droneFeed" width="480" height="270"></canvas><span class="feed-tag">● LIVE · FLUX SIMULÉ</span></div>` : ""}
      ${can("drone_ops") && st.phase !== "done" ? `<div class="btns"><button class="btn small" data-recall="${st.id}">↩ Rappeler le drone</button></div>` : ""}`;
  }
  function droneHtml(inc) {
    const ds = inc.drones || [];
    const send = can("drone_ops") && !ds.some((d) => (droneData.missions.find((x) => x.id === d.id) || d).phase !== "done")
      ? `<button class="btn small" id="droneGo">🚁 Envoyer le drone ${inc.category === "preventive" ? "(inspection)" : "(capsules)"}</button>` : "";
    if (!ds.length && !send) return "";
    return `<div class="sec" style="border-color:#7c3aed"><h3>🚁 Drone-in-a-Box</h3><div id="droneSec">${ds.length ? droneBody(ds[ds.length - 1]) : '<span class="muted">aucun drone engagé</span>'}</div>${send}</div>`;
  }
  function updateDroneSection(inc) {
    const el = document.getElementById("droneSec");
    const ds = inc.drones || [];
    if (!el || !ds.length) { if (!el && ds.length) renderDetail(inc); return; }
    const hadFeed = !!document.getElementById("droneFeed");
    el.innerHTML = droneBody(ds[ds.length - 1]);
    if (document.getElementById("droneFeed")) startFeed(ds[ds.length - 1], hadFeed);
  }
  // simulated live video: synthetic aerial view, fire size shrinking after the capsules
  let feedT = null;
  function startFeed(d) {
    if (feedT) cancelAnimationFrame(feedT);
    const cv = document.getElementById("droneFeed");
    if (!cv) return;
    const g = cv.getContext("2d");
    const trees = Array.from({ length: 70 }, (_, i) => [((i * 97) % 480), ((i * 53) % 270), 6 + (i % 5)]);
    const t0 = performance.now();
    const loop = (t) => {
      if (!document.body.contains(cv)) return;
      const st = droneData.missions.find((x) => x.id === d.id) || d;
      const k = (t - t0) / 1000;
      g.fillStyle = "#2f3d24"; g.fillRect(0, 0, 480, 270);
      for (const [x, y, r] of trees) { g.fillStyle = "#1f3a1a"; g.beginPath(); g.arc((x + k * 4) % 500 - 10, y, r, 0, 7); g.fill(); }
      const done = st.capsules ? (st.capsules_dropped || 0) / st.capsules : 0;
      const size = (st.phase === "stream" ? 26 : 46) * (1 - 0.55 * done);
      for (let i = 0; i < 26; i++) {
        const a = i * 2.4 + k * 3, rr = size * (0.4 + ((i * 37) % 10) / 14);
        g.fillStyle = `rgba(${230 + (i % 3) * 8},${90 + (i * 13) % 110},20,${0.25 + 0.2 * Math.sin(k * 7 + i)})`;
        g.beginPath(); g.arc(240 + Math.cos(a) * rr * 0.6, 140 + Math.sin(a) * rr * 0.4, rr * 0.5, 0, 7); g.fill();
      }
      g.fillStyle = "rgba(200,200,200,.18)"; g.beginPath(); g.ellipse(270 + k * 3 % 60, 100, 90, 40, -0.4, 0, 7); g.fill();
      if (done > 0) { g.fillStyle = "rgba(240,240,255,.35)"; g.beginPath(); g.arc(240, 140, size * 1.4, 0, 7); g.fill(); }
      g.strokeStyle = "#fff"; g.lineWidth = 1; g.strokeRect(200, 100, 80, 80);
      g.fillStyle = "#fff"; g.font = "12px monospace";
      g.fillText(`DRONE #${st.id}  ALT ${st.alt_m ?? 120} m  BATT ${st.battery_pct ?? 100}%`, 8, 18);
      g.fillText(`${(st.pos?.lat ?? 0).toFixed(5)} ${(st.pos?.lon ?? 0).toFixed(5)}  ${new Date().toLocaleTimeString("fr-FR")}`, 8, 34);
      g.fillText(`CAPSULES ${st.capsules_dropped ?? 0}/${st.capsules}  ·  FOYER ~${Math.round(size * 0.9)} m`, 8, 262);
      feedT = requestAnimationFrame(loop);
    };
    feedT = requestAnimationFrame(loop);
  }

  function bindDetailOps(inc) {
    const go = document.getElementById("droneGo");
    if (go) go.onclick = async () => {
      try { const st = await api(`/api/admin/incidents/${inc.id}/drone`, { method: "POST", json: {} }); onDrone(st); renderDetail(incidents.find((i) => i.id === inc.id)); }
      catch (err) { toast(err.message); }
    };
    $("#detail").querySelectorAll("[data-recall]").forEach((b) => b.addEventListener("click", async () => {
      try { onDrone(await api(`/api/admin/drones/${b.dataset.recall}/recall`, { method: "POST" })); } catch (err) { toast(err.message); }
    }));
    const ds = inc.drones || [];
    if (ds.length && document.getElementById("droneFeed")) startFeed(ds[ds.length - 1]);
    // Croissant-Rouge: indicative evacuation routes from threatened villages to the upwind gathering point
    const now = inc.enrichment?.weather?.now;
    if (me.role === "croissant_rouge" && now?.wind_from_deg != null) {
      const gp = arrowEnd(inc.lat, inc.lon, now.wind_from_deg, 4);
      for (const p of inc.enrichment?.downwind || []) L.polyline([[p.lat, p.lon], gp], { color: "#22c55e", weight: 2, dashArray: "8 6" })
        .bindTooltip(`Évacuation indicative : ${p.name || p.type} → point ⛑️`).addTo(ctxLayer);
    }
  }
  document.addEventListener("click", async (e) => {
    const r = e.target.closest("#detail [data-recall]");
    if (r && !r._bound) { /* handled in bindDetailOps; drone section re-render rebinds below */ }
  });
  // re-bind recall buttons after drone section updates
  new MutationObserver(() => {
    document.querySelectorAll("#droneSec [data-recall]").forEach((b) => {
      if (b._b) return; b._b = true;
      b.addEventListener("click", async () => { try { onDrone(await api(`/api/admin/drones/${b.dataset.recall}/recall`, { method: "POST" })); } catch (err) { toast(err.message); } });
    });
  }).observe(document.getElementById("detail"), { childList: true, subtree: true });

  // ---------- views: map / IoT & maintenance / 3D
  let iotTimer = null;
  $("#viewtabs").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    $("#viewtabs").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    const v = b.dataset.view;
    $("#iotView").hidden = v !== "iot"; $("#view3d").hidden = v !== "3d";
    clearInterval(iotTimer);
    if (v === "iot") { loadIot(); iotTimer = setInterval(loadIot, 10000); }
    if (v === "3d") window.HU3D ? window.HU3D.start(document.getElementById("v3d")) : toast("Module 3D en chargement…");
    else if (window.HU3D) window.HU3D.stop();
    if (v === "map") setTimeout(() => map.invalidateSize(), 50);
  }));
  $("#v3dPlay").addEventListener("click", () => window.HU3D && window.HU3D.play((t) => ($("#v3dStep").textContent = t)));
  $("#v3dReset").addEventListener("click", () => window.HU3D && window.HU3D.reset());

  async function loadIot() {
    let d;
    try { d = await api("/api/admin/iot"); } catch (err) { $("#iotView").innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
    const k = d.kpi;
    const hc = (h) => (h >= 85 ? "" : h >= 60 ? "mid" : "bad");
    $("#iotView").innerHTML = `<h2 style="margin:0 0 10px;font-size:16px">📡 IoT &amp; Maintenance — Fiabilité et durabilité <span class="ar muted" style="font-size:13px">الموثوقية والاستدامة</span></h2>
      <div class="iot-kpis">
        <div><b>${k.online}/${k.nodes}</b><span>nœuds en ligne</span></div>
        <div><b>${k.solar_share_pct} %</b><span>énergie solaire (autonomie moy. ${k.mean_autonomy_days} j sans soleil)</span></div>
        <div><b>${k.delivery_pct} %</b><span>livraison estimée (mesh ${k.mesh_multi_hop_nodes} nœud(s) en multi-sauts)</span></div>
        <div><b>${k.rating} · ${k.component_max_c} °C</b><span>boîtier étanche, composants -40…+85 °C</span></div>
      </div>
      <div class="iot-grid">${d.nodes.map((n) => `<div class="node">
        <h4><span>🗼 ${esc(n.name_fr.replace(/^Tour de guet (de |du |d')?/, ""))}</span><span class="health ${hc(n.health_pct)}">santé ${n.health_pct} %</span></h4>
        <div class="kv">
          <span>☀️ Solaire</span><span>${n.solar.production_w} / ${n.solar.expected_w} W attendus${n.solar.efficiency_pct != null ? ` (rendement ${n.solar.efficiency_pct} %)` : " (nuit)"}</span>
          <span>🔋 Batterie</span><span>${n.battery.soc_pct} % · ${n.battery.autonomy_days} j d'autonomie · ${n.battery.cycles} cycles</span>
          <span>📶 LoRa SX1278</span><span>${n.lora.medium === "lora" ? `${n.lora.rssi_dbm} dBm · SNR ${n.lora.snr_db} dB · marge ${n.lora.margin_db} dB · ${n.lora.hops} saut(s)` : "satellite"} · PDR ${Math.round(n.lora.pdr * 100)} %</span>
          <span>📦 Boîtier ${n.box.rating}</span><span>${n.box.temp_c} °C (max ${n.box.max_c} °C)</span>
          <span>🫧 MH-Z19B</span><span>calibré il y a ${n.co2_sensor.days_since_calibration} j</span>
          <span>💧 Réservoir</span><span>${n.water_level_pct} %<div class="tank ${n.water_level_pct < 15 ? "crit" : n.water_level_pct < 35 ? "low" : ""}"><i style="width:${n.water_level_pct}%"></i></div></span>
        </div>
        ${n.alerts.map((a) => `<div class="nalert ${a.level}">🛠️ ${esc(a.fr)}${can("iot") && a.level !== "info" ? ` <button class="btn small" data-maint="${esc(n.node)}" data-task="${esc(a.fr)}">Planifier</button>` : ""}</div>`).join("") || '<div class="nalert info">✓ aucune maintenance prévue</div>'}
      </div>`).join("")}</div>
      <div class="maint"><b>🗓️ Tâches de maintenance</b>
        <table><tr><th>Nœud</th><th>Tâche</th><th>Échéance</th><th>Par</th><th>Statut</th></tr>
        ${d.maintenance.map((m) => `<tr><td>${esc(m.node)}</td><td>${esc(m.task)}</td><td>${esc(m.due || "dès que possible")}</td><td>${esc(ag(m.role).short)}</td>
          <td>${m.status === "done" ? "✓ faite" : can("iot") ? `<button class="btn small" data-mdone="${m.id}">Marquer faite</button>` : "planifiée"}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">aucune</td></tr>'}</table></div>
      <p class="muted" style="font-size:12px">${d.notes_fr.map(esc).join("<br>")}</p>
      <div id="healthBox" class="health-box">${healthHtml(HEALTH.full)}</div>`;
    loadHealth(false);
    $("#iotView").querySelectorAll("[data-maint]").forEach((b) => b.addEventListener("click", async () => {
      const due = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
      try { await api("/api/admin/iot/maintenance", { method: "POST", json: { node: b.dataset.maint, task: b.dataset.task, due } }); toast("🛠️ Maintenance planifiée"); loadIot(); }
      catch (err) { toast(err.message); }
    }));
    $("#iotView").querySelectorAll("[data-mdone]").forEach((b) => b.addEventListener("click", async () => {
      try { await api(`/api/admin/iot/maintenance/${b.dataset.mdone}`, { method: "PATCH", json: { status: "done" } }); loadIot(); } catch (err) { toast(err.message); }
    }));
  }

  // ---------- post-fire report (printable / PDF)
  async function openPostFire(id) {
    const w = window.open("", "_blank");
    if (!w) { toast("Autorisez les fenêtres pop-up pour générer le rapport."); return; }
    w.document.write("<p style='font-family:sans-serif'>Préparation du rapport…</p>");
    let d;
    try { d = await api(`/api/admin/incidents/${id}/postfire`); } catch (err) { w.document.body.textContent = err.message; return; }
    const inc = d.incident, e = inc.enrichment || {}, s = inc.sat, rl = inc.relay, sens = rl?.sensors;
    const base = location.origin + location.pathname.replace(/[^/]*$/, "");
    const dt = new Date();
    const t = (x) => new Date(x * 1000).toLocaleString("fr-FR");
    const dur = Math.round(((inc.updated_at || inc.created_at) - inc.created_at) / 60);
    const ev = [
      ...(inc.reports || []).map((r) => [r.created_at, `Signal ${r.channel || "online"} : ${r.description || r.kind}`]),
      ...(inc.alerts || []).map((a) => [a.created_at, `Alerte ${a.channel} ${a.ok ? "✓" : "✗"} ${a.detail || ""}`]),
      ...(inc.actions || []).map((a) => [a.created_at, `${ag(a.role).short} : ${me.action_labels?.[a.action]?.[0] || a.action}`]),
      ...(inc.requests || []).map((r) => [r.created_at, `Coordination ${ag(r.from_role).short} → ${ag(r.to_role).short} : ${rqLabel(r.kind).fr} (${RQ_STATUS[r.status]?.[0] || r.status})`]),
      ...d.timeline.map((x) => [x.created_at, x.text]),
    ].sort((a, b) => a[0] - b[0]);
    const seen = new Set();
    const rows = ev.filter(([, x]) => (seen.has(x) ? false : seen.add(x))).map(([ts, x]) => `<tr><td>${new Date(ts * 1000).toLocaleTimeString("fr-FR")}</td><td>${esc(x)}</td></tr>`).join("");
    const caps = d.drones.reduce((n, m) => n + (m.capsules_dropped || 0), 0);
    const trucks = (inc.actions || []).filter((a) => a.action === "dispatch_team").length;
    const water = Object.entries(d.towers).map(([k, v]) => v.water_used_l > 0 ? `${k} : ${v.water_used_l} L` : null).filter(Boolean);
    const mist = Object.entries(d.towers).filter(([, v]) => v.misting?.since).map(([k]) => k);
    const supp = Object.entries(d.towers).filter(([, v]) => v.suppression?.since).map(([k, v]) => `${k} (${v.suppression.mode === "auto" ? `auto, ${v.suppression.response_ms} ms` : "manuelle"})`);
    const recos = [];
    if (e.forest_near) recos.push("Reboisement après expertise de la Conservation des Forêts (essences locales adaptées) et mise en défens de la zone brûlée.");
    if ((e.slope?.slope_pct || 0) > 15) recos.push(`Pente de ${e.slope.slope_pct} % : fascines / banquettes contre l'érosion avant les pluies d'automne.`);
    if (inc.classification?.label === "sabotage" || (inc.reports || []).some((r) => r.kind === "suspect")) recos.push("Objets suspects signalés : patrouilles conjointes Forêts / Gendarmerie et nettoyage des dépôts sauvages (pneus).");
    if (inc.classification?.label === "glare") recos.push("Reflets solaires : campagne de ramassage du verre et des déchets en lisière de forêt.");
    if (e.road && e.road.km < 2) recos.push(`Axe routier à ${e.road.km} km : débroussaillement des bords de route (bande de sécurité).`);
    recos.push("Vérifier les tranchées pare-feu et les points d'eau du massif ; remplir les réservoirs des tours utilisées.");
    recos.push("Mesurer la surface brûlée réelle avec gee/2_zones_brulees_dnbr.js (Sentinel-2) et l'ajouter au dossier.");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Rapport post-incendie #${inc.id}</title>
<style>@page{size:A4;margin:14mm}body{font:12px/1.45 "Segoe UI",Roboto,Arial,sans-serif;color:#0f172a;max-width:820px;margin:0 auto;padding:18px}
header{display:flex;gap:14px;align-items:center;border-bottom:3px solid ${me.color};padding-bottom:10px}header img{width:60px}h1{margin:0;font-size:19px}
h2{font-size:12.5px;text-transform:uppercase;letter-spacing:1px;color:${me.color};border-bottom:1px solid #e2e8f0;padding-bottom:3px;margin:16px 0 6px}
table{width:100%;border-collapse:collapse}th,td{text-align:start;padding:3px 6px;border-bottom:1px solid #eef2f7;vertical-align:top}th{width:32%;color:#475569}
.g{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.b{border:1px solid #e2e8f0;border-radius:8px;padding:8px;text-align:center}.b b{display:block;font-size:17px}.b small{color:#64748b}
.warn{background:#fff7ed;border:1px solid #fdba74;padding:6px 8px;border-radius:6px}.tools{text-align:end}.tools button{padding:8px 14px;border-radius:8px;border:0;background:${me.color};color:#fff;cursor:pointer}
footer{margin-top:18px;font-size:10.5px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:6px}@media print{.tools{display:none}}</style></head><body>
<div class="tools"><button onclick="window.print()">🖨️ Imprimer / Enregistrer en PDF</button></div>
<header><img src="${base}img/logo.png" alt=""><div><h1>HELP US — Rapport post-incendie</h1><div>${esc(me.emoji)} ${esc(me.name_fr)} · <span dir="rtl">${esc(me.name_ar)}</span></div>
<div style="color:#475569">Incident #${inc.id} · ${esc(STATUS[inc.status] || inc.status)} · généré le ${dt.toLocaleString("fr-FR")}</div></div></header>
${inc.simulated ? '<p class="warn">⚠ Incident de SIMULATION (démonstration ECO-AWARE 2026).</p>' : ""}
<h2>1. Synthèse</h2>
<div class="g"><div class="b"><small>Durée suivie</small><b>${dur} min</b></div><div class="b"><small>Surface (satellite)</small><b>${s ? s.area_ha + " ha" : "—"}</b><small>${s ? "majorant FIRMS" : "dNBR à mesurer"}</small></div>
<div class="b"><small>Intensité</small><b>${s ? esc(s.intensity.fr) : "—"}</b></div><div class="b"><small>Direction</small><b>${s?.direction ? esc(s.direction.fr) : "—"}</b></div></div>
<table style="margin-top:8px"><tr><th>Position</th><td>${inc.lat.toFixed(5)}, ${inc.lon.toFixed(5)}${inc.triangulation && !inc.triangulation.provisional ? ` (triangulée : ${inc.triangulation.n} relèvements, ± ${inc.triangulation.spread_m} m)` : ""}</td></tr>
<tr><th>Détection</th><td>${t(inc.created_at)} · ${esc(SOURCE[inc.source] || inc.source)} · ${inc.reports_count} signal(s)</td></tr>
<tr><th>Classification</th><td>${esc(inc.classification?.label_fr || "—")}</td></tr>
<tr><th>Météo</th><td>${e.weather ? `${e.weather.now?.temp} °C, HR ${e.weather.now?.rh} %, vent ${e.weather.now?.wind_kmh} km/h ; indice ${e.weather.score}/11, ${e.weather.dry_days} j sans pluie` : "—"}</td></tr>
<tr><th>Prédiction multi-sources</th><td>${e.prediction?.available ? `danger ${e.prediction.score_pct} % (${esc(e.prediction.level_fr)}), confiance ${e.prediction.confidence_pct} %` : "—"}</td></tr></table>
<h2>2. Capteurs et satellites</h2><table>
<tr><th>Tour certifiante</th><td>${rl ? `${esc(rl.tower.name_fr)} · ${esc(rl.cert_id)}` : "—"}</td></tr>
<tr><th>Capteurs (simulés)</th><td>${sens ? `IR ${sens.mlx90614.ir_c} °C · air ${sens.bme280.air_c} °C / HR ${sens.bme280.humidity_pct} % · CO2 ${sens.mhz19b.co2_ppm} ppm${sens.hb100 ? ` · radar HB100 ${sens.hb100.turbulence}` : ""} → ${esc(VERDICT[sens.fusion.verdict][0])} (${sens.fusion.score ?? "?"}/3)` : "—"}</td></tr>
<tr><th>Satellite</th><td>${s ? `${s.pixels} pixel(s) ${esc(s.sensors.join("/"))}, FRP max ${s.intensity.max_frp_mw} MW` : inc.satellite_confirmed ? "confirmé (FIRMS)" : "aucune détection"}</td></tr></table>
<h2>3. Moyens engagés</h2><table>
<tr><th>Drones</th><td>${d.drones.length ? d.drones.map((m) => `#${m.id} ${esc(m.base.name_fr)} : ${m.dist_km} km, ${fmtS(m.eta_s)} de vol, ${m.capsules_dropped || 0} capsule(s)`).join("<br>") : "aucun"} ${d.drones.length ? "(drones simulés)" : ""}</td></tr>
<tr><th>Capsules extinctrices</th><td>${caps}</td></tr>
<tr><th>Brumisation préventive</th><td>${mist.join(", ") || "non utilisée"}</td></tr>
<tr><th>Extinction automatique</th><td>${supp.join(", ") || "non déclenchée"}</td></tr>
<tr><th>Eau des réservoirs</th><td>${water.join(" · ") || "—"}</td></tr>
<tr><th>Équipes / camions</th><td>${trucks} engagement(s) d'équipe${e.route ? ` · trajet ${e.route.km} km, ~${e.route.minutes} min${e.route.estimated ? " (estimation)" : ""}` : ""}</td></tr>
<tr><th>Coordination</th><td>${(inc.requests || []).length} demande(s) entre agences</td></tr></table>
<h2>4. Chronologie complète</h2><table>${rows || "<tr><td>—</td></tr>"}</table>
${d.erosion?.available ? `<h2>4 bis. Érosion et crues après incendie (pluies 2025)</h2><table>
<tr><td>Indice d'érosion</td><td><b>${d.erosion.index}/100 ± ${d.erosion.std}</b> (${esc(d.erosion.level_fr)})${d.erosion.flash_flood_risk ? " — risque de crue éclair" : ""}</td></tr>
<tr><td>Pluies 2025</td><td>avant (janv.-mai) ${d.erosion.rain_mm.avant_jan_mai} mm · été ${d.erosion.rain_mm.ete_juin_aout} mm · après (sept.-déc.) ${d.erosion.rain_mm.apres_sept_dec} mm ± ${d.erosion.rain_mm.apres_std}</td></tr>
<tr><td>Pente</td><td>${d.erosion.slope_deg}° ± ${d.erosion.slope_std_deg}° (régionale)</td></tr>
<tr><td>Méthode</td><td>${esc(d.erosion.method_fr)}</td></tr></table>` : ""}
<h2>5. Recommandations prévention et réhabilitation</h2><ol>${recos.concat(d.erosion?.available ? d.erosion.recommendations_fr : []).map((r) => `<li>${esc(r)}</li>`).join("")}</ol>
<footer>Rapport généré par Help Us. Les tours, capteurs, actionneurs, drones et liaisons radio sont simulés dans la version de démonstration ; surface et direction à confirmer sur le terrain (dNBR Sentinel-2).</footer></body></html>`;
    w.document.open(); w.document.write(html); w.document.close();
  }

  // ------------------------------------------------------------ v6 : couches SIG 4 wilayas + diagnostic au clic
  const GIS = { cat: null, on: new Set(), groups: {}, req: {}, diag: true, mark: null, ring: null, t: null };
  const THEME_ICON = { intervention: "🚒", prevention: "🔥", eau: "💧", climat: "📡" };
  const COMP_FR = { meteo: "Météo", secheresse: "Sécheresse", combustible: "Combustibilité", ignition: "Sources d'ignition", relief: "Relief",
                    weather: "Météo", vegetation: "Végétation", satellite: "Satellite FIRMS", topography: "Pente / exposition", human: "Routes (humain)", model: "Modèle ML" };
  function gisCanvas() { return GIS.renderer || (GIS.renderer = L.canvas({ padding: 0.3 })); }
  async function gisOnLogin() {
    if (!map) return;
    if (!GIS.ctl) {
      GIS.ctl = L.control({ position: "topleft" });
      GIS.ctl.onAdd = () => {
        const d = L.DomUtil.create("div", "gis-ctl");
        d.innerHTML = `<button class="gis-btn" id="gisBtn" title="Couches SIG">🗂️ Couches</button><button class="gis-btn on" id="diagBtn" title="Diagnostic au clic">🎯</button><button class="gis-btn" id="zoneBtn" title="Dessiner une zone et prédire son risque">📐 Zone</button><button class="gis-btn" id="gridBtn" title="Carte de risque (jamais vide)">🟧 Risque</button>`;
        L.DomEvent.disableClickPropagation(d);
        return d;
      };
      GIS.ctl.addTo(map);
      $("#gisBtn").addEventListener("click", () => { $("#gisPanel").hidden = !$("#gisPanel").hidden; });
      $("#diagBtn").addEventListener("click", () => {
        GIS.diag = !GIS.diag; $("#diagBtn").classList.toggle("on", GIS.diag);
        toast(GIS.diag ? "🎯 Diagnostic au clic activé : cliquez un point de la carte" : "Diagnostic au clic désactivé");
      });
      map.on("click", (ev) => { if (ZONE.mode) return zoneClick(ev.latlng); if (GIS.diag) diagnose(ev.latlng.lat, ev.latlng.lng); });
      map.on("moveend", () => { clearTimeout(GIS.t); GIS.t = setTimeout(refreshGis, 250); });
      $("#gisPanel").addEventListener("change", (ev) => {
        const id = ev.target.dataset.layer; if (!id) return;
        if (ev.target.checked) GIS.on.add(id); else { GIS.on.delete(id); GIS.groups[id]?.clearLayers(); }
        refreshGis();
      });
      $("#gisPanel").addEventListener("click", (ev) => {
        const go = ev.target.closest("[data-go]"); if (!go) return;
        if (go.dataset.go === "kab" && GIS.cat?.bbox) { const b = GIS.cat.bbox; map.fitBounds([[b[1], b[0]], [b[3], b[2]]]); }
        if (go.dataset.go === "tlm") map.setView(CFG.center, CFG.zoom);
        if (go.dataset.go === "close") $("#gisPanel").hidden = true;
      });
      $("#diagClose").addEventListener("click", closeDiag);
      $("#zoneBtn").addEventListener("click", () => zoneToggle());
      $("#gridBtn").addEventListener("click", () => { if (map.hasLayer(gridLayer)) map.removeLayer(gridLayer); else { gridLayer.addTo(map); loadGrid(); } $("#gridBtn").classList.toggle("on", map.hasLayer(gridLayer)); });
    }
    try { GIS.cat = await api("/api/layers"); } catch (e) { GIS.cat = null; }
    GIS.on.forEach((id) => GIS.groups[id]?.clearLayers()); GIS.on.clear();
    renderGisPanel();
  }
  function renderGisPanel() {
    const p = $("#gisPanel");
    if (!GIS.cat?.available) { p.innerHTML = `<div class="gis-head"><b>🗂️ Couches SIG</b><button class="btn small" data-go="close">✕</button></div><div class="muted">Couches 4 wilayas absentes sur ce serveur (python tools/import_osm.py).</div>`; return; }
    const mine = GIS.cat.layers.filter((l) => l.for_role);
    const others = GIS.cat.layers.filter((l) => !l.for_role);
    const row = (l) => `<label class="gis-row"><input type="checkbox" data-layer="${l.id}" ${GIS.on.has(l.id) ? "checked" : ""}><i style="background:${l.color}"></i><span>${esc(l.title_fr)}<small> ${l.count.toLocaleString("fr-FR")}</small></span></label>`;
    const byTheme = (list) => Object.keys(GIS.cat.themes).map((t) => {
      const ls = list.filter((l) => l.theme === t);
      return ls.length ? `<div class="gis-theme">${THEME_ICON[t] || ""} ${esc(GIS.cat.themes[t])} <span class="ar">${esc(GIS.cat.themes_ar?.[t] || "")}</span></div>${ls.map(row).join("")}` : "";
    }).join("");
    p.innerHTML = `<div class="gis-head"><b>🗂️ Couches SIG — ${esc((GIS.cat.wilayas || []).join(", "))}</b><button class="btn small" data-go="close">✕</button></div>
      <div class="btns" style="margin:4px 0 8px"><button class="btn small" data-go="kab">📍 Zone 4 wilayas</button><button class="btn small" data-go="tlm">📍 Tlemcen</button></div>
      <div class="muted" style="font-size:11px;margin-bottom:6px">Couches de votre agence (${esc(me.short || me.name_fr)}) :</div>
      ${byTheme(mine) || '<div class="muted">—</div>'}
      ${others.length ? `<details><summary class="muted" style="font-size:12px;cursor:pointer">Autres couches (${others.length})</summary>${byTheme(others)}</details>` : ""}
      <div class="muted" style="font-size:10.5px;margin-top:8px">${esc(GIS.cat.note_fr || "")} Les entités se chargent pour la zone visible (simplifiées selon le zoom).</div>`;
  }
  async function refreshGis() {
    if (!GIS.on.size) return;
    const b = map.getBounds(), z = map.getZoom();
    const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => x.toFixed(4)).join(",");
    for (const id of GIS.on) {
      const meta = GIS.cat.layers.find((l) => l.id === id); if (!meta) continue;
      const key = bbox + "|" + z;
      if (GIS.req[id] === key) continue;
      GIS.req[id] = key;
      try {
        const fc = await api(`/api/layers/${id}?bbox=${bbox}&zoom=${z}`);
        if (!GIS.on.has(id) || GIS.req[id] !== key) continue;
        const g = GIS.groups[id] || (GIS.groups[id] = L.layerGroup().addTo(map));
        if (!map.hasLayer(g)) g.addTo(map);
        g.clearLayers();
        L.geoJSON(fc, {
          renderer: gisCanvas(),
          pointToLayer: (f, ll) => L.circleMarker(ll, { renderer: gisCanvas(), radius: id === "agglomerations" ? 2.5 + Math.min(6, Math.log10((f.properties.population || 10))) : 4, color: "#0b1320", weight: 1, fillColor: meta.color, fillOpacity: 0.9 }),
          style: (f) => {
            const fc0 = f.properties.fclass;
            if (meta.geometry.some((t) => t.includes("Line"))) return { color: meta.color, weight: ["motorway", "trunk", "primary"].includes(fc0) ? 2.6 : fc0 === "track" ? 1 : 1.5, opacity: 0.85, dashArray: fc0 === "track" ? "3 3" : null };
            const fl = f.properties.flammability_score;
            return { color: meta.color, weight: 1, fillColor: fl ? (fl >= 0.9 ? "#dc2626" : "#f97316") : meta.color, fillOpacity: 0.28 };
          },
          onEachFeature: (f, lyr) => {
            lyr.options.bubblingMouseEvents = false;
            lyr.bindPopup(gisPopup(meta, f.properties));
            lyr.on("click", (ev) => { if (ZONE.mode) return zoneClick(ev.latlng); if (GIS.diag) diagnose(ev.latlng.lat, ev.latlng.lng); });
          },
        }).addTo(g);
        if (fc.truncated) toast(`${meta.title_fr} : ${fc.returned} / ${fc.total} entités affichées, zoomez pour voir le reste`);
      } catch (e) { GIS.req[id] = null; }
    }
  }
  function gisPopup(meta, p) {
    const rows = Object.entries(p).filter(([k]) => k !== "name").slice(0, 10).map(([k, v]) => `<tr><td class="muted">${esc(k)}</td><td>${esc(typeof v === "number" ? +v.toFixed(3) : v)}</td></tr>`).join("");
    return `<b>${esc(p.name || meta.title_fr)}</b><br><small>${esc(meta.title_fr)} · ${esc(meta.actor)}</small><table style="font-size:11px;margin-top:4px">${rows}</table>`;
  }
  function pctBar(v, std, color) {
    const lo = Math.max(0, v - (std || 0)), hi = Math.min(100, v + (std || 0));
    return `<div class="gbar"><i style="width:${Math.max(2, v)}%;background:${color || "var(--agency)"}"></i>${std ? `<b style="left:${lo}%;width:${Math.max(1, hi - lo)}%"></b>` : ""}</div>`;
  }
  function riskColor(s) { return s >= 70 ? "#dc2626" : s >= 50 ? "#f97316" : s >= 30 ? "#eab308" : "#22c55e"; }
  function closeDiag() { $("#diagPanel").hidden = true; if (GIS.mark) { map.removeLayer(GIS.mark); GIS.mark = null; } if (GIS.ring) { map.removeLayer(GIS.ring); GIS.ring = null; } }
  async function diagnose(lat, lon) {
    const p = $("#diagPanel");
    p.hidden = false;
    $("#diagBody").innerHTML = `<div class="muted">Analyse de ${lat.toFixed(4)}, ${lon.toFixed(4)}…</div>`;
    if (GIS.mark) map.removeLayer(GIS.mark);
    if (GIS.ring) map.removeLayer(GIS.ring);
    GIS.mark = L.circleMarker([lat, lon], { radius: 7, color: "#fff", weight: 2, fillColor: "#a78bfa", fillOpacity: 1 }).addTo(map);
    try {
      const [r, d] = await Promise.all([api(`/api/risk/evaluate?lat=${lat}&lon=${lon}`), api(`/api/dispatch/nearest?lat=${lat}&lon=${lon}`)]);
      const ero = r.covered ? await api(`/api/postfire/erosion?lat=${lat}&lon=${lon}`).catch(() => null) : null;
      if (r.covered && d.radius_km) GIS.ring = L.circle([lat, lon], { radius: d.radius_km * 1000, color: "#a78bfa", weight: 1, dashArray: "5 5", fill: false, interactive: false }).addTo(map);
      $("#diagBody").innerHTML = diagHtml(r, d, ero);
    } catch (e) { $("#diagBody").innerHTML = `<div class="muted">Erreur : ${esc(e.message)}</div>`; }
  }
  function diagHtml(r, d, ero) {
    if (r.available === false) return `<div class="muted">Pas assez de données pour ce point.</div>`;
    const st = r.precision_status || "préliminaire";
    const stCls = st.startsWith("confirmé") ? "ok" : st === "renforcé" ? "mid" : "pre";
    const comps = Object.entries(r.components || {}).map(([k, c]) => `<div class="gcomp"><span>${COMP_FR[k] || k} <small>×${c.weight}</small></span>${pctBar(c.score, c.std, riskColor(c.score))}<span class="mono">${c.score}${c.std != null ? ` ±${c.std}` : ""}</span></div><div class="muted gdet">${esc(c.detail || "")}</div>`).join("");
    const lora = r.lora || {};
    const cv = r.model_cv;
    let h = `<div class="diag-score" style="--rc:${riskColor(r.score)}"><div><b>${r.score}</b><small>/100</small></div><div>
        <div>Risque composite <b>${esc(r.level_fr || "")}</b></div>
        <div class="mono">écart-type σ = ${r.std} · intervalle 68 % : ${r.interval_68?.[0]}–${r.interval_68?.[1]}</div></div></div>
      ${pctBar(r.score, r.std, riskColor(r.score))}
      <div class="diag-prec ${stCls}"><b>Précision (indice) : ${r.precision_pct} %</b> · <span>${esc(st)}</span>
        <div class="muted" style="font-size:11px">${st === "préliminaire" ? "Estimation <b>préliminaire</b> à partir des seules couches (météo, relief, végétation). Elle monte quand une tour (chaleur + CO₂ + radar), le satellite FIRMS ou plusieurs citoyens confirment au même endroit." : "Renforcée par : " + esc((r.precision_basis?.confirmations || []).join(", "))}</div></div>
      <div class="gtitle">Composantes (score ± σ)</div>${comps}
      <div class="gtitle">📡 Liaison d'alerte</div>
      <div class="kv"><span>Couverture GSM</span><span>${lora.gsm_blind === true ? "<b style='color:#c084fc'>zone blanche</b> → alerte via <b>LoRa 433 MHz</b>" : lora.gsm_blind === false ? "réseau GSM / 4G présent" : esc(lora.route || "—")}</span>
        <span>Relais le plus proche</span><span>${lora.nearest_relay ? `${esc(lora.nearest_relay.name || lora.nearest_relay.name_fr || "")} ${lora.nearest_relay.dist_km != null ? `à ${lora.nearest_relay.dist_km} km` : ""}` : "—"}</span></div>`;
    if (r.slope?.slope_deg != null) h += `<div class="muted" style="font-size:11px;margin-top:4px">Relief : pente régionale ${r.slope.slope_deg}° ± ${r.slope.slope_std_deg}°, rugosité ±${r.slope.rmse_m} m, altitude ~${r.slope.elevation_m} m (${r.slope.points} points de grille).</div>`;
    if (cv) h += `<div class="muted" style="font-size:11px;margin-top:4px">Modèle HELP US (validation croisée ${cv.folds} plis) : exactitude ${cv.accuracy} ± ${cv.accuracy_std}, précision macro ${cv.precision_macro} ± ${cv.precision_macro_std} (référence ${cv.baseline_accuracy}) : ${esc(cv.verdict_fr)}.</div>`;
    h += dispatchHtml(d);
    if (ero?.available) h += `<div class="gtitle">🌧️ Après incendie : érosion / crues</div>
      <div class="gcomp"><span>Indice d'érosion</span>${pctBar(ero.index, ero.std, riskColor(ero.index))}<span class="mono">${ero.index} ±${ero.std}</span></div>
      <div class="muted gdet">${esc(ero.level_fr)} · pluies 2025 : avant ${ero.rain_mm.avant_jan_mai} mm, été ${ero.rain_mm.ete_juin_aout} mm, après ${ero.rain_mm.apres_sept_dec} mm (±${ero.rain_mm.apres_std}) · pente ${ero.slope_deg}°${ero.flash_flood_risk ? " · <b>risque de crue éclair</b>" : ""}</div>`;
    h += `<div class="muted" style="font-size:10.5px;margin-top:8px">${esc(r.method_fr || "")} ${esc(r.honesty_fr || "")} ${esc(r.note_fr || "")}</div>`;
    return h;
  }
  function resList(list, f) { return (list || []).map((x) => `<li>${esc(x.name)} <span class="muted">${f ? f(x) : `${x.dist_km} km ${x.dir || ""}`}</span></li>`).join(""); }
  function dispatchHtml(d) {
    if (!d) return "";
    if (!d.covered) {
      const c = d.context || {};
      return `<div class="gtitle">🚒 Ressources (couche démo Tlemcen)</div><ul class="glist">${resList(c.stations)}${resList(c.water)}</ul>`;
    }
    const order = ["protection_civile", "forets", "gendarmerie", "croissant_rouge"].sort((a, b) => (b === me.role) - (a === me.role));
    const T = { protection_civile: "🚒 Protection Civile", forets: "🌲 Forêts / APC", gendarmerie: "🛡️ Gendarmerie", croissant_rouge: "⛑️ Croissant-Rouge / santé" };
    return `<div class="gtitle">🧭 Plan d'intervention (rayon ${d.radius_km} km, vent de ${d.wind?.from_dir || "?"} ${d.wind?.speed_kmh ?? ""} km/h)</div>` + order.map((a) => {
      const x = d[a];
      let extra = "";
      if (a === "protection_civile") extra = `<ul class="glist">${resList(x.units, (u) => `${u.dist_km} km · ~${u.eta_min} min`)}${resList(x.water_points, (w) => `${w.type || w.fclass} · ${w.dist_km} km`)}${resList(x.dams)}</ul>`;
      if (a === "forets") extra = `<ul class="glist">${resList(x.units)}${resList(x.communes)}${resList(x.tracks, (t) => `piste · ${t.dist_km} km`)}</ul>`;
      if (a === "gendarmerie") extra = `<ul class="glist">${resList(x.units)}${resList(x.roads_to_close, (r) => `${r.fclass} · ${r.dist_km} km`)}${(x.checkpoints || []).map((c) => `<li>🚧 Contrôle ${esc(c.road)} <span class="muted">${c.dir} (${c.bearing}°)</span></li>`).join("")}</ul>`;
      if (a === "croissant_rouge") extra = `<ul class="glist">${(x.sites || []).slice(0, 8).map((s) => `<li>${s.priorite_evacuation === "CRITIQUE" ? "🔴" : "🟠"} ${esc(s.name)} <span class="muted">${esc(s.type || s.fclass)} · ${s.dist_km} km ${s.downwind ? "· <b>sous le vent</b>" : ""}</span></li>`).join("")}${resList(x.hospitals, (h) => `hôpital · ${h.dist_km} km`)}</ul>`;
      return `<details class="gagency" ${a === me.role ? "open" : ""}><summary>${T[a]}${a === me.role ? " <small>(vous)</small>" : ""}</summary><ol class="gact">${x.actions.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${extra}</details>`;
    }).join("");
  }
  function gisHtml(g) {
    if (!g) return "";
    const st = g.precision_status || "préliminaire";
    return `<div style="margin-top:8px"><b style="font-size:12px">🗺️ Risque composite SIG (4 wilayas) : ${g.score}/100 ± ${g.std} (${esc(g.level_fr)})</b>
      ${pctBar(g.score, g.std, riskColor(g.score))}
      <div class="muted" style="font-size:11px">Précision (indice) ${g.precision_pct} % · ${esc(st)} · ${g.lora?.gsm_blind ? "zone blanche GSM → LoRa" : "GSM disponible"} · cliquez la carte pour le diagnostic complet.</div></div>`;
  }

  // ------------------------------------------------------------ live events
  function tick(text, level) {
    const el = document.createElement("span");
    el.className = level || "";
    el.textContent = `${new Date().toLocaleTimeString("fr-FR")} ${text}`;
    $("#tick").prepend(el);
    while ($("#tick").children.length > 12) $("#tick").lastChild.remove();
  }

  function connectEvents() {
    if (es) es.close();
    es = new EventSource("/api/admin/events?token=" + encodeURIComponent(token));
    es.addEventListener("hello", () => { $("#live").textContent = "EN DIRECT"; $("#live").classList.add("on"); });
    es.addEventListener("incident", (ev) => upsert(JSON.parse(ev.data)));
    es.addEventListener("log", (ev) => { const d = JSON.parse(ev.data); tick(d.text, d.level); });
    es.addEventListener("relay", (ev) => { animateRelay(JSON.parse(ev.data)); STAGE.step(1, "relais hors réseau"); });
    es.addEventListener("lora", (ev) => onLora(JSON.parse(ev.data)));
    es.addEventListener("health", (ev) => onHealth(JSON.parse(ev.data)));
    es.addEventListener("towers", () => { loadSensors(); setTimeout(loadSensors, 2500); });
    es.addEventListener("drone", (ev) => { const d = JSON.parse(ev.data); onDrone(d); STAGE.step(4, "🚁 drone en mission"); });
    es.addEventListener("request", (ev) => onRequestEvent(JSON.parse(ev.data)));
    es.onerror = () => {
      $("#live").textContent = "reconnexion…"; $("#live").classList.remove("on");
      fetch("/api/auth/me", { headers: { authorization: "Bearer " + token } }).then((r) => { if (r.status === 401) logout(true); });
    };
  }

  function animateRelay(d) {
    if (!towersData) return;
    const t = towersData.towers.find((x) => x.id === d.tower_id);
    const pts = [[d.lat, d.lon]];
    if (t) pts.push([t.lat, t.lon], [towersData.gateway.lat, towersData.gateway.lon]);
    const line = L.polyline(pts, { color: "#c4b5fd", weight: 3, dashArray: "4 8" }).addTo(map);
    let off = 0;
    const iv = setInterval(() => { off = (off + 2) % 24; line.setStyle({ dashOffset: String(-off) }); }, 60);
    setTimeout(() => { clearInterval(iv); map.removeLayer(line); }, 9000);
  }

  // ============================================================ v7
  // ---------- simulation stage: clear phases that advance with the live events
  const STAGE = (() => {
    const PH = [["📥", "Détection"], ["🔎", "Vérification"], ["📡", "Certification LoRa"], ["📣", "Alerte des agences"], ["🚒", "Intervention"]];
    let cur = -1, iid = null, timer = null, active = false, notes = [];
    function render() {
      const el = $("#simStage"); if (!el) return;
      el.hidden = !active;
      if (!active) return;
      el.querySelector(".ss-steps").innerHTML = PH.map(([ic, t], i) => `<div class="ss-step ${i < cur ? "done" : i === cur ? "now" : ""}"><i>${i < cur ? "✓" : ic}</i><span>${t}</span><small>${esc(notes[i] || "")}</small></div>`).join("");
      el.querySelector(".ss-fill").style.width = `${Math.max(4, (cur + 1) / PH.length * 100)}%`;
    }
    function arm(ms = 30000) { clearTimeout(timer); timer = setTimeout(() => { active = false; render(); }, ms); }
    return {
      start(sc, label) {
        active = true; cur = 0; iid = null; notes = ["simulation lancée"];
        $("#simStage .ss-title").textContent = "🧪 " + label;
        render(); arm(40000);
      },
      incident(id) { iid = id || null; if (!id) { notes[1] = "scénario sans incident (tour)"; this.step(1); arm(9000); } },
      step(n, note) {
        if (!active) return;
        if (note) notes[n] = note;
        if (n > cur) { cur = n; }
        render(); arm(n >= PH.length - 1 ? 14000 : 40000);
      },
      onIncident(inc) {
        if (!active || (iid && inc.id !== iid) || (!iid && !inc.simulated)) return;
        iid = iid || inc.id;
        const cl = inc.classification;
        if (cl) this.step(1, cl.category === "urgent" ? "feu confirmé" : cl.category === "preventive" ? "alerte préventive" : "non urgent : pas d'alarme");
        if (cl && cl.category === "non_urgent") { notes[4] = "aucun moyen engagé"; this.step(4); return; }
        if (inc.relay) this.step(2, inc.relay.chain?.ok ? `${inc.relay.chain.hops.length} saut(s) LoRa` : "satellite");
        if ((inc.alerts || []).length || (inc.requests || []).length) this.step(3, `${(inc.alerts || []).length} canal(aux)`);
        if ((inc.drones || []).length || ["en_route", "controlled", "out"].includes(inc.status)) this.step(4, inc.drones?.length ? "drone en vol" : "équipes engagées");
      },
      close() { active = false; render(); },
    };
  })();
  document.addEventListener("click", (e) => { if (e.target.closest("#ssClose")) STAGE.close(); });

  // ---------- LoRa tower → tower, hop by hop (RSSI, SNR, SF, ACK) on the map
  let loraBusy = Promise.resolve();
  function onLora(ch) {
    if (!map) return;
    if (!ch.ok) { toast("📡 Pas de chemin LoRa : liaison satellite (simulé)", 5000); return; }
    STAGE.step(2, `${ch.hops.length} saut(s) LoRa`);
    loraBusy = loraBusy.then(() => animateChain(ch)).catch((e) => console.warn("LoRa animation:", e));
  }
  function lerpLL(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }
  function runDot(a, b, ms, style) {
    return new Promise((done) => {
      const dot = L.circleMarker(a, style).addTo(map);
      const t0 = performance.now();
      (function f(now) {
        const t = Math.min(1, (now - t0) / ms), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        dot.setLatLng(lerpLL(a, b, e));
        if (t < 1) requestAnimationFrame(f); else { map.removeLayer(dot); done(); }
      })(t0);
    });
  }
  async function animateChain(ch) {
    const panel = $("#loraPanel");
    const slow = 4;     // the real hop takes ~0.25 s: shown 4x slower so the eye can follow it
    panel.hidden = false;
    panel.innerHTML = `<div class="lp-head"><b>📡 Chaîne LoRa ${esc(String(ch.freq_mhz || 433))} MHz</b><small>simulée · ralenti ×${slow}</small><button class="btn small" id="lpClose">✕</button></div>` +
      ch.hops.map((h, i) => `<div class="lp-hop" id="lph${i}"><span class="lp-st">⏳</span><span>${esc(h.from_name || h.from)} → ${esc(h.to_name || h.to)}</span>
        <small class="mono">${h.km} km · RSSI ${h.rssi_dbm} dBm · SNR ${h.snr_db} dB · SF${h.sf} · ${Math.round(h.airtime_ms)} ms</small></div>`).join("") +
      `<div class="lp-foot mono">total ${ch.total_ms} ms · marge min ${ch.weakest_margin_db} dB${ch.incident_id ? ` · incident #${ch.incident_id}` : ""}</div>`;
    $("#lpClose").onclick = () => { panel.hidden = true; };
    const lines = [];
    try { window.HU3D && window.HU3D.setChain && window.HU3D.setChain(ch); } catch { /* 3D not loaded */ }
    // v8: show the whole relay path first (Tour 1 → Tour 2 → … → Centre PC), neighbours highlighted
    const nodes = [[ch.hops[0].from_lat, ch.hops[0].from_lon, ch.hops[0].from_name || ch.hops[0].from]]
      .concat(ch.hops.map((h) => [h.to_lat, h.to_lon, h.to_name || h.to]));
    if (ch.hops.length > 1 || !map.getBounds().contains(nodes.map((n) => [n[0], n[1]]))) {
      try { map.flyToBounds(nodes.map((n) => [n[0], n[1]]), { padding: [90, 90], maxZoom: 12, duration: 0.8 }); await new Promise((r) => setTimeout(r, 900)); } catch { /* map hidden */ }
    }
    lines.push(L.polyline(nodes.map((n) => [n[0], n[1]]), { color: "#22d3ee", weight: 3, opacity: 0.35, dashArray: "2 8", interactive: false }).addTo(map));
    nodes.forEach((n, k) => {
      const last = k === nodes.length - 1;
      const tag = last ? "Centre PC" : `Tour ${k + 1}`;
      lines.push(L.circleMarker([n[0], n[1]], { radius: 16, color: last ? "#facc15" : "#22d3ee", weight: 2, fillOpacity: 0.08, className: "lora-node", interactive: false }).addTo(map));
      lines.push(L.tooltip({ permanent: true, direction: "top", offset: [0, -16], className: "lora-node-tip" + (last ? " gw" : "") })
        .setLatLng([n[0], n[1]]).setContent(`<b>${tag}</b> ${esc(String(n[2]).replace(/^Tour de guet (de |du |d')?/, ""))}`).addTo(map));
    });
    for (let i = 0; i < ch.hops.length; i++) {
      const h = ch.hops[i], a = [h.from_lat, h.from_lon], b = [h.to_lat, h.to_lon];
      const row = $("#lph" + i); row.classList.add("now"); row.querySelector(".lp-st").textContent = "📶";
      const glow = L.polyline([a, b], { color: "#22d3ee", weight: 6, opacity: 0.25, interactive: false }).addTo(map);
      const ln = L.polyline([a, b], { color: "#a5f3fc", weight: 3, dashArray: "10 12", className: "lora-beam", interactive: false }).addTo(map);
      lines.push(glow, ln);
      play("lora");
      await runDot(a, b, Math.max(700, (Number(h.airtime_ms) || 100) * slow), { radius: 7, color: "#fff", weight: 2, fillColor: "#22d3ee", fillOpacity: 1, interactive: false });
      if (h.retries) {
        row.querySelector(".lp-st").textContent = "↻";
        await runDot(a, b, Math.max(500, (Number(h.airtime_ms) || 100) * slow * 0.7), { radius: 6, color: "#fff", weight: 2, fillColor: "#fbbf24", fillOpacity: 1, interactive: false });
      }
      await runDot(b, a, Math.max(350, (Number(h.ack_ms) || 40) * slow), { radius: 4, color: "#4ade80", weight: 2, fillColor: "#22c55e", fillOpacity: 1, interactive: false });
      play("ack");
      row.classList.remove("now"); row.classList.add("ok"); row.querySelector(".lp-st").textContent = "✅";
      const tip = L.tooltip({ permanent: true, direction: "center", className: "lora-tip" }).setLatLng(lerpLL(a, b, 0.5))
        .setContent(`RSSI ${h.rssi_dbm} dBm · SF${h.sf} · ACK ✓${h.retries ? " (×2)" : ""}`).addTo(map);
      lines.push(tip);
    }
    log(`📡 Chaîne LoRa reçue au centre en ${ch.total_ms} ms (${ch.hops.length} saut(s) : ${nodes.map((n, k) => k === nodes.length - 1 ? "Centre PC" : `Tour ${k + 1}`).join(" → ")}, ACK à chaque saut) — simulé`);
    setTimeout(() => { lines.forEach((l) => l && map.hasLayer(l) && map.removeLayer(l)); }, 16000);
    setTimeout(() => { panel.hidden = true; }, 14000);
  }
  function log(text) { try { tick(text, "tower"); } catch { /* ticker not ready */ } }
  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-chain],[data-replay]"); if (!b) return;
    e.stopPropagation();
    try { onLora(await api(`/api/admin/towers/${encodeURIComponent(b.dataset.chain || b.dataset.replay)}/chain`)); }
    catch (err) { toast(err.message); }
  });

  // ---------- auto-diagnostic transmitter
  const HEALTH = { last: null, full: null };
  const HS = { ok: ["🟢", "OK"], warn: ["🟠", "Attention"], fault: ["🔴", "Défaut"], off: ["⚪", "non configuré"] };
  function onHealth(h) {
    const prev = HEALTH.last;
    HEALTH.last = h;
    const c = $("#healthChip");
    c.className = "health-chip " + h.status;
    c.innerHTML = `📟 <b>${h.score} %</b> <span>${HS[h.status][1]}</span><i class="hb"></i>`;
    c.title = `Auto-diagnostic #${h.seq} · trame signée ${h.frame}`;
    c.querySelector(".hb").classList.add("beat");
    if (prev && prev.status === "ok" && h.status === "fault") play("health");
    if ($("#healthBox")) loadHealth(false);
  }
  async function loadHealth(refresh) {
    try {
      HEALTH.full = await api("/api/admin/health" + (refresh ? "?refresh=1" : ""));
      if (!HEALTH.last) onHealth(HEALTH.full);
      if ($("#healthBox")) $("#healthBox").innerHTML = healthHtml(HEALTH.full);
    } catch { /* not logged in yet */ }
  }
  function healthHtml(h) {
    if (!h) return '<div class="muted">Auto-diagnostic en cours…</div>';
    const ago = Math.max(0, Math.round(Date.now() / 1000 - h.ts));
    return `<h3>📟 Transmetteur d'auto-diagnostic <span class="ar muted">جهاز التشخيص الذاتي</span></h3>
      <div class="hb-top"><div class="hb-score ${h.status}"><b>${h.score} %</b><span>${HS[h.status][0]} ${HS[h.status][1]}</span></div>
        <div><div class="mono hb-frame">${esc(h.frame)}<br>sig ${esc(h.signature)} <small>(${esc(h.algo)})</small></div>
        <div class="muted" style="font-size:11px">trame #${h.seq} il y a ${ago} s · toutes les ${h.interval_s} s · exécution ${h.run_ms} ms · serveur actif depuis ${Math.round(h.uptime_s / 60)} min</div>
        <div class="hb-strip">${(h.history || []).map((x) => `<i class="${x.status}" style="height:${Math.max(12, x.score)}%" title="#${x.seq} ${x.score} %"></i>`).join("")}</div></div>
        <button class="btn small" id="hbRun">↻ Auto-test maintenant</button></div>
      <table class="hb-table">${h.checks.map((c) => `<tr class="${c.status}"><td>${HS[c.status][0]}</td><td>${esc(c.label)}${c.simulated ? ' <small class="muted">(simulé)</small>' : ""}</td><td>${esc(c.detail)}</td></tr>`).join("")}</table>
      <div class="hb-towers">${h.towers.map((t) => `<div class="hb-tw ${t.status}"><b>${HS[t.status][0]} ${esc(t.name.replace(/^Tour de guet (de |du |d')?/, ""))}</b>
        <small>🔋 ${t.battery_pct} % · ${t.medium === "lora" ? `📶 ${t.rssi_dbm} dBm, ${t.hops} saut(s)` : "🛰️ satellite"}</small>
        <small>${t.codes.map((c) => `<code class="${c.level}">${esc(c.code)}</code> ${esc(c.text)}`).join("<br>")}</small></div>`).join("")}</div>
      <p class="muted" style="font-size:11px">Mesuré réellement : base de données, disque, flux temps réel, tâches de fond, services configurés et dernier envoi réel, couches SIG, modèle. Simulé (aucun boîtier installé) : battements des tours (batterie, radio, capteurs). La trame est signée HMAC-SHA256 avec la clé du serveur.</p>`;
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest("#hbRun")) loadHealth(true);
    if (e.target.closest("#healthChip")) { const b = document.querySelector('#viewtabs [data-view="iot"]'); if (b) b.click(); setTimeout(() => $("#healthBox")?.scrollIntoView({ behavior: "smooth" }), 400); }
  });
  setTimeout(() => { if (token) loadHealth(false); }, 1500);
// ---------- Live Interactive Carte de risque (GEE + SIG + ML)
  const RCOL = ["#22c55e", "#eab308", "#f97316", "#ef4444"];
  let gridT = null;
  let geeLayerGroup = null;

  (() => {
    const st = document.createElement("style");
    st.textContent = `
      .rose-ctl .rose svg { width: 78px !important; height: 78px !important; }
      .rose-ctl .rose { padding: 5px 7px !important; font-size: 9.5px !important; }
      #gridLegend { display: none !important; }
      @keyframes geePulse {
        0%, 100% { fill-opacity: 0.42; stroke-opacity: 0.95; }
        50% { fill-opacity: 0.68; stroke-opacity: 1; }
      }
      .gee-risk-poly { animation: geePulse 3.2s ease-in-out infinite; }
    `;
    document.head.appendChild(st);
  })();

  function forestRiskStyle(f) {
    const p = f.properties || {};
    const fl = Number(p.flammability_score ?? p.risk_score ?? p.score ?? 0.5);
    const lvl = fl >= 0.85 || fl >= 76 ? 3 : fl >= 0.65 || fl >= 56 ? 2 : fl >= 0.4 || fl >= 31 ? 1 : 0;
    return {
      className: "gee-risk-poly",
      color: RCOL[lvl],
      weight: 2,
      opacity: 0.95,
      fillColor: RCOL[lvl],
      fillOpacity: 0.5,
    };
  }

  async function renderLiveGeeRisk(targetLayer) {
    if (!targetLayer) return;
    targetLayer.clearLayers();
    const b = map.getBounds();
    const bbox = [b.getWest() - 0.8, b.getSouth() - 0.8, b.getEast() + 0.8, b.getNorth() + 0.8].map((x) => x.toFixed(4)).join(",");
    try {
      const fc = await api(`/api/layers/forets_risk?bbox=${bbox}&zoom=11`);
      if (fc?.features?.length) {
        L.geoJSON(fc, {
          renderer: gisCanvas(),
          style: forestRiskStyle,
          onEachFeature: (f, lyr) => {
            const p = f.properties || {};
            const name = p.name || p.nom || "Massif forestier";
            const fl = p.flammability_score != null ? ` · Risque GEE/NDMI ${Math.round(p.flammability_score * 100)} %` : "";
            lyr.bindTooltip(`🛰️ ${esc(name)}${fl}`, { sticky: true });
            lyr.on("click", (ev) => {
              if (ZONE.mode) return zoneClick(ev.latlng);
              diagnose(ev.latlng.lat, ev.latlng.lng);
            });
          },
        }).addTo(targetLayer);
        toast("🛰️ Carte de risque (GEE / Sentinel-2 + SIG) activée en direct");
        return;
      }
    } catch {}
    // Fallback إذا كانت الخريطة خارج حدود الطبقات المحملة
    const c = map.getCenter();
    const g = await api(`/api/risk/grid?bbox=${(c.lng - 0.8).toFixed(3)},${(c.lat - 0.8).toFixed(3)},${(c.lng + 0.8).toFixed(3)},${(c.lat + 0.8).toFixed(3)}&n=12`);
    for (const x of g.cells) {
      L.rectangle([[x.lat - g.dlat / 2, x.lon - g.dlon / 2], [x.lat + g.dlat / 2, x.lon + g.dlon / 2]],
        { className: "gee-risk-poly", color: RCOL[x.level], weight: 0.5, fillColor: RCOL[x.level], fillOpacity: 0.45 })
        .bindTooltip(`🛰️ Risque GEE/ML ${x.score}/100`, { sticky: true })
        .addTo(targetLayer);
    }
  }

  async function loadGrid() {
    if (!gridLayer || !map.hasLayer(gridLayer)) return;
    const b = map.getBounds(), c = map.getCenter();
    const hw = Math.min(1.45, (b.getEast() - b.getWest()) / 2), hh = Math.min(1.45, (b.getNorth() - b.getSouth()) / 2);
    const bb = [c.lng - hw, c.lat - hh, c.lng + hw, c.lat + hh].map((v) => v.toFixed(4)).join(",");
    try {
      const g = await api(`/api/risk/grid?bbox=${bb}&n=14`);
      gridLayer.clearLayers();
      for (const x of g.cells) {
        L.rectangle([[x.lat - g.dlat / 2, x.lon - g.dlon / 2], [x.lat + g.dlat / 2, x.lon + g.dlon / 2]],
          { color: RCOL[x.level], weight: 0.25, opacity: 0.3, fillColor: RCOL[x.level], fillOpacity: 0.3, bubblingMouseEvents: true })
          .bindTooltip(`Risque ${x.score}/100${x.std != null ? ` ± ${x.std}` : ""}`, { sticky: true })
          .addTo(gridLayer);
      }
      let sub = document.getElementById("huRiskInline");
      const leg = document.querySelector(".legend-box, .map-legend, #mapLegend");
      if (leg && !sub) {
        sub = document.createElement("div");
        sub.id = "huRiskInline";
        sub.style.cssText = "margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,.15);font-size:10.5px;";
        leg.appendChild(sub);
      }
      if (sub) {
        sub.hidden = false;
        sub.innerHTML = `<b>Risque :</b> ${RCOL.map((c, i) => `<span style="margin-inline-end:6px"><i style="display:inline-block;width:9px;height:9px;background:${c};border-radius:2px;margin-inline-end:3px"></i>${["faible", "modéré", "élevé", "critique"][i]}</span>`).join("")}`;
      }
    } catch (e) { toast("Carte de risque : " + e.message); }
  }

  setTimeout(() => {
    if (!map) return;
    if (layersCtl && layersCtl._layers) {
      const oldGee = layersCtl._layers.find((x) => x.name && x.name.includes("Carte de risque (GEE)"));
      if (oldGee) {
        layersCtl.removeLayer(oldGee.layer);
        map.removeLayer(oldGee.layer);
      }
      geeLayerGroup = L.layerGroup();
      layersCtl.addOverlay(geeLayerGroup, "Carte de risque (GEE)");
      map.on("overlayadd", (e) => {
        if (e.layer === geeLayerGroup) renderLiveGeeRisk(geeLayerGroup);
      });
    }
    map.on("moveend", () => {
      clearTimeout(gridT);
      gridT = setTimeout(() => {
        loadGrid();
        if (geeLayerGroup && map.hasLayer(geeLayerGroup)) renderLiveGeeRisk(geeLayerGroup);
      }, 500);
    });
    map.on("overlayadd overlayremove", (e) => {
      if (e.layer !== gridLayer) return;
      if (e.type === "overlayadd") loadGrid();
      else { const sub = document.getElementById("huRiskInline"); if (sub) sub.hidden = true; }
      $("#gridBtn")?.classList.toggle("on", e.type === "overlayadd");
    });
  }, 150);

  const ZONE = { mode: 0, a: null, rect: null, cells: null, top: null };
  function zoneToggle(on = !ZONE.mode) {
    ZONE.mode = on ? 1 : 0; ZONE.a = null;
    $("#zoneBtn")?.classList.toggle("on", !!ZONE.mode);
    $("#map").classList.toggle("picking", !!ZONE.mode);
    if (ZONE.mode) toast("📐 Cliquez deux coins opposés de la zone à évaluer", 5000);
  }
  async function zoneClick(ll) {
    if (!ZONE.a) {
      ZONE.a = ll;
      if (ZONE.rect) map.removeLayer(ZONE.rect);
      if (ZONE.cells) map.removeLayer(ZONE.cells);
      ZONE.rect = L.rectangle([ll, ll], { color: "#a78bfa", weight: 2, dashArray: "6 4", fillOpacity: 0.05 }).addTo(map);
      map.on("mousemove", zoneMove);
      return;
    }
    map.off("mousemove", zoneMove);
    const a = ZONE.a; ZONE.rect.setBounds([a, ll]); zoneToggle(false);
    const bb = [Math.min(a.lng, ll.lng), Math.min(a.lat, ll.lat), Math.max(a.lng, ll.lng), Math.max(a.lat, ll.lat)];
    $("#diagPanel").hidden = false;
    $("#diagBody").innerHTML = '<div class="muted">Calcul du risque de la zone…</div>';
    try {
      const z = await api("/api/risk/zone", { method: "POST", json: { bbox: bb, n: 8 } });
      ZONE.cells = L.layerGroup(z.cells.map((c) => L.circleMarker([c.lat, c.lon], { radius: 4, weight: 0, fillColor: RCOL[c.level], fillOpacity: 0.95 })
        .bindTooltip(`${c.score}/100${c.std != null ? ` ± ${c.std}` : ""}`))).addTo(map);
      ZONE.rect.setStyle({ color: RCOL[z.level], dashArray: null, fillColor: RCOL[z.level], fillOpacity: 0.14 });
      ZONE.top = [z.max_cell.lat, z.max_cell.lon];
      $("#diagBody").innerHTML = zoneHtml(z);
    } catch (e) { $("#diagBody").innerHTML = `<div class="muted">Erreur : ${esc(e.message)}</div>`; }
  }
  function zoneMove(e) { if (ZONE.a && ZONE.rect) ZONE.rect.setBounds([ZONE.a, e.latlng]); }
  function zoneHtml(z) {
    const hist = [0, 0, 0, 0]; z.cells.forEach((c) => hist[c.level]++);
    return `<h3 style="margin:0 0 6px">📐 Prédiction du risque de la zone</h3>
      <div class="diag-score" style="--rc:${RCOL[z.level]}"><div><b>${z.score_mean}</b><small>/100</small></div><div>
        <div>Risque moyen <b>${esc(z.level_fr)}</b> · surface ${z.area_km2} km²</div>
        <div class="mono">σ spatial = ${z.std_spatial} (entre ${z.n_cells} cellules) · erreur-type ${z.std_error}${z.std_model_rms != null ? ` · σ modèle moyen ${z.std_model_rms}` : ""}</div>
        <div class="mono">intervalle 68 % : ${z.interval_68[0]}–${z.interval_68[1]} · maximum ${z.score_max}</div></div></div>
      <div class="zone-prob"><b>${z.prob_high_pct} %</b> de la zone en risque élevé (cellules ≥ 50)</div>
      <div class="zone-hist">${hist.map((n, i) => `<div><i style="height:${Math.max(4, n / z.n_cells * 100)}%;background:${RCOL[i]}"></i><small>${n}</small></div>`).join("")}</div>
      <div class="diag-prec ${z.confidence_status === "préliminaire" ? "pre" : "mid"}"><b>Indice de confiance : ${z.confidence_pct} %</b> · ${esc(z.confidence_status)}</div>
      <div class="muted" style="font-size:11px">${esc(z.method_fr)}<br>Sources : Modèle ML + 25 couches SIG + ${esc(z.meteo_source)}</div>
      <button class="btn small" id="zoneFly">🎯 Aller à la cellule la plus à risque</button>`;
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest("#zoneFly") && ZONE.top) map.setView(ZONE.top, Math.max(map.getZoom(), 12));
  });

  // ---------- 3D: phase bar under the view
  window.addEventListener("hu3d-step", (e) => {
    const { idx, total } = e.detail, el = $("#v3dPhases"); if (!el) return;
    const st = window.HU3D?.state?.steps || [];
    el.hidden = false;
    el.innerHTML = st.map((t, i) => `<div class="p3 ${i < idx ? "done" : i === idx ? "now" : ""}" title="${esc(t)}"><i></i><small>${esc(t.replace(/^\d\/\d\s*/, "").split(":")[0].slice(0, 26))}</small></div>`).join("") +
      `<div class="p3bar"><i style="width:${(idx + 1) / total * 100}%"></i></div>`;
  });

  // ------------------------------------------------------------ boot
  if (token) {
    fetch("/api/auth/me", { headers: { authorization: "Bearer " + token } })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(start)
      .catch(() => logout(true));
  } else {
    showLogin();
  }
})();