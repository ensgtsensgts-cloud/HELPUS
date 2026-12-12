// Help Us v8 — Offline local basemap (no internet, no tile server).
// The map background is DRAWN on the phone / PC from local data: coordinate grid, approximate
// Tlemcen wilaya boundary and coastline, forests, main roads, towns and water points
// (web/data/tlemcen_layers.geojson, cached by the service worker). Clicks and drags on the map
// keep working because this is a normal Leaflet layer.
// DEMO DATA: boundary, coastline and positions are approximate, not official.
(function () {
  "use strict";
  // Approximate outline of the wilaya of Tlemcen (simplified by hand, [lon, lat]).
  const WILAYA = [[-2.21, 35.09], [-2.05, 35.08], [-1.86, 35.10], [-1.72, 35.15], [-1.65, 35.19], [-1.55, 35.22],
    [-1.47, 35.16], [-1.35, 35.13], [-1.20, 35.15], [-1.08, 35.15], [-0.96, 35.06], [-0.90, 34.86], [-0.95, 34.60],
    [-1.00, 34.36], [-1.10, 34.16], [-1.30, 34.06], [-1.55, 34.10], [-1.74, 34.25], [-1.80, 34.45], [-1.79, 34.62],
    [-1.83, 34.78], [-1.92, 34.88], [-2.05, 34.96], [-2.16, 35.03], [-2.21, 35.09]];
  // Approximate Mediterranean coastline (west → east, [lon, lat]); the sea is painted north of it.
  const COAST = [[-3.2, 35.25], [-2.6, 35.15], [-2.21, 35.09], [-2.05, 35.08], [-1.86, 35.10], [-1.72, 35.15],
    [-1.65, 35.19], [-1.55, 35.22], [-1.45, 35.27], [-1.38, 35.30], [-1.25, 35.33], [-1.10, 35.38], [-0.95, 35.47],
    [-0.80, 35.62], [-0.64, 35.72], [-0.40, 35.85], [0.0, 35.95], [0.6, 36.15], [1.5, 36.5], [3.0, 36.8], [5.0, 36.85], [8.6, 36.95]];
  // Extra towns for orientation (Tlemcen wilaya and neighbours). Approximate positions.
  const TOWNS = [
    { n: "Maghnia", ar: "مغنية", c: [-1.73, 34.85], r: 1 }, { n: "Ghazaouet", ar: "الغزوات", c: [-1.86, 35.10], r: 1 },
    { n: "Nedroma", ar: "ندرومة", c: [-1.75, 35.01], r: 2 }, { n: "Remchi", ar: "الرمشي", c: [-1.43, 35.06], r: 1 },
    { n: "Marsa Ben M'hidi", ar: "مرسى بن مهيدي", c: [-2.21, 35.08], r: 2 }, { n: "Honaine", ar: "هنين", c: [-1.65, 35.18], r: 2 },
    { n: "Sidi Djillali", ar: "سيدي الجيلالي", c: [-1.58, 34.46], r: 2 }, { n: "El Aricha", ar: "العريشة", c: [-1.27, 34.22], r: 2 },
    { n: "Bab El Assa", ar: "باب العسة", c: [-2.03, 34.97], r: 2 },
    { n: "Oran", ar: "وهران", c: [-0.64, 35.70], r: 0, out: true }, { n: "Aïn Témouchent", ar: "عين تموشنت", c: [-1.14, 35.30], r: 1, out: true },
    { n: "Sidi Bel Abbès", ar: "سيدي بلعباس", c: [-0.63, 35.19], r: 0, out: true }, { n: "Béni Saf", ar: "بني صاف", c: [-1.38, 35.30], r: 2, out: true },
    { n: "Oujda (Maroc)", ar: "وجدة (المغرب)", c: [-1.91, 34.68], r: 1, out: true }, { n: "Naâma", ar: "النعامة", c: [-0.31, 33.27], r: 1, out: true },
  ];
  const THEMES = {
    light: { land: "#f1f0e6", sea: "#bfdbf3", seaTxt: "#3b6f9e", grid: "rgba(29,53,87,.18)", gridTxt: "rgba(29,53,87,.65)",
      wil: "#7c3aed", wilFill: "rgba(124,58,237,.05)", forest: "rgba(34,139,34,.32)", forestLine: "#2f7d32",
      road: "#e8a33b", roadCase: "#ffffff", town: "#1f2937", townHalo: "rgba(255,255,255,.92)", water: "#1d4ed8",
      station: "#d62828", banner: "rgba(29,53,87,.75)" },
    dark: { land: "#111a2b", sea: "#0a2540", seaTxt: "#5fa8e8", grid: "rgba(148,163,184,.16)", gridTxt: "rgba(148,163,184,.6)",
      wil: "#a78bfa", wilFill: "rgba(167,139,250,.06)", forest: "rgba(34,197,94,.24)", forestLine: "#22c55e",
      road: "#f2b84b", roadCase: "#0b1220", town: "#e2e8f0", townHalo: "rgba(11,18,32,.9)", water: "#60a5fa",
      station: "#ef4444", banner: "rgba(148,163,184,.7)" },
  };
  const STEPS = [2, 1, 0.5, 0.25, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001];

  function make(opts = {}) {
    if (!window.L) return null;
    const th = THEMES[opts.theme] || THEMES.light;
    let geo = null;
    const lang = () => (typeof opts.lang === "function" ? opts.lang() : opts.lang) || "fr";
    const Layer = L.GridLayer.extend({
      createTile(coords) {
        const tile = document.createElement("canvas");
        const size = this.getTileSize();
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        tile.width = size.x * dpr; tile.height = size.y * dpr;
        tile.style.width = size.x + "px"; tile.style.height = size.y + "px";
        try { draw(tile.getContext("2d"), coords, size, dpr); } catch (e) { console.warn("offline base", e); }
        return tile;
      },
    });
    const layer = new Layer({ maxZoom: 19, attribution: opts.attribution || "Fond local hors ligne · données démo approximatives" });
    layer.setData = (g) => { geo = g; layer.redraw(); };
    layer.isOfflineBase = true;

    function draw(ctx, coords, size, dpr) {
      const z = coords.z, ox = coords.x * size.x, oy = coords.y * size.y;
      ctx.scale(dpr, dpr);
      const P = (lon, lat) => { const p = L.CRS.EPSG3857.latLngToPoint(L.latLng(lat, lon), z); return [p.x - ox, p.y - oy]; };
      const path = (pts, close) => { ctx.beginPath(); pts.forEach(([lo, la], i) => { const [x, y] = P(lo, la); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); if (close) ctx.closePath(); };
      // land + sea
      ctx.fillStyle = th.land; ctx.fillRect(0, 0, size.x, size.y);
      ctx.fillStyle = th.sea;
      path([...COAST, [COAST[COAST.length - 1][0], 60], [COAST[0][0], 60]], true); ctx.fill();
      ctx.strokeStyle = th.seaTxt; ctx.lineWidth = 1; path(COAST); ctx.stroke();
      // wilaya
      ctx.fillStyle = th.wilFill; path(WILAYA, true); ctx.fill();
      // forests
      if (geo) for (const f of geo.features) {
        if (f.properties?.kind !== "forest" || f.geometry?.type !== "Polygon") continue;
        ctx.fillStyle = th.forest; ctx.strokeStyle = th.forestLine; ctx.lineWidth = 1;
        path(f.geometry.coordinates[0], true); ctx.fill(); ctx.stroke();
      }
      // coordinate grid
      const nw = L.CRS.EPSG3857.pointToLatLng(L.point(ox, oy), z), se = L.CRS.EPSG3857.pointToLatLng(L.point(ox + size.x, oy + size.y), z);
      const pxDeg = 256 * Math.pow(2, z) / 360;
      const step = STEPS.slice().reverse().find((s) => s * pxDeg >= 130) || 2;
      const dec = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
      ctx.strokeStyle = th.grid; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      const lons = [], lats = [];
      for (let lo = Math.floor(nw.lng / step) * step; lo <= se.lng + step; lo += step) lons.push(+lo.toFixed(6));
      for (let la = Math.floor(se.lat / step) * step; la <= nw.lat + step; la += step) lats.push(+la.toFixed(6));
      for (const lo of lons) { const [x] = P(lo, 0); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, size.y); ctx.stroke(); }
      for (const la of lats) { const [, y] = P(0, la); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(size.x, y); ctx.stroke(); }
      ctx.setLineDash([]);
      ctx.font = "10px system-ui, sans-serif"; ctx.fillStyle = th.gridTxt; ctx.textBaseline = "top";
      for (const lo of lons) for (const la of lats) {
        const [x, y] = P(lo, la);
        if (x < -60 || x > size.x || y < -30 || y > size.y) continue;
        ctx.fillText(`${Math.abs(la).toFixed(dec)}°${la >= 0 ? "N" : "S"} ${Math.abs(lo).toFixed(dec)}°${lo >= 0 ? "E" : "O"}`, x + 3, y + 3);
      }
      // wilaya outline
      ctx.strokeStyle = th.wil; ctx.lineWidth = z >= 10 ? 2.5 : 2; ctx.setLineDash([8, 5]); path(WILAYA, true); ctx.stroke(); ctx.setLineDash([]);
      // roads
      if (geo) for (const f of geo.features) {
        if (f.properties?.kind !== "road" || f.geometry?.type !== "LineString") continue;
        const w = z >= 13 ? 6 : z >= 11 ? 4.5 : 3;
        ctx.lineCap = "round"; ctx.lineJoin = "round";
        ctx.strokeStyle = th.roadCase; ctx.lineWidth = w + 2; path(f.geometry.coordinates); ctx.stroke();
        ctx.strokeStyle = th.road; ctx.lineWidth = w; path(f.geometry.coordinates); ctx.stroke();
      }
      // water + stations (symbols)
      if (geo) for (const f of geo.features) {
        const k = f.properties?.kind; if (f.geometry?.type !== "Point") continue;
        const [x, y] = P(...f.geometry.coordinates);
        if (x < -20 || x > size.x + 20 || y < -20 || y > size.y + 20) continue;
        if (k === "water") {
          ctx.fillStyle = th.water; ctx.beginPath(); ctx.arc(x, y, z >= 11 ? 5 : 3.5, 0, 7); ctx.fill();
          ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke();
        } else if (k === "fire_station" && z >= 9) {
          const s = z >= 12 ? 7 : 5;
          ctx.fillStyle = th.station; ctx.fillRect(x - s, y - s, 2 * s, 2 * s);
          ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.strokeRect(x - s, y - s, 2 * s, 2 * s);
          if (z >= 12) { ctx.fillStyle = "#fff"; ctx.font = "bold 8px system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText("PC", x, y + .5); ctx.textAlign = "start"; }
        }
      }
      // towns: geojson places + orientation towns (labels drawn the same way in every tile → no cut)
      const ar = lang() === "ar";
      const towns = [];
      if (geo) for (const f of geo.features) if (f.properties?.kind === "place" && f.geometry?.type === "Point")
        towns.push({ n: f.properties.name_fr, ar: f.properties.name_ar, c: f.geometry.coordinates, r: f.properties.name_fr === "Tlemcen" ? 0 : 2 });
      towns.push(...TOWNS);
      for (const t of towns) {
        const minZ = t.r === 0 ? 0 : t.r === 1 ? 8 : 10;
        if (z < minZ) continue;
        const [x, y] = P(...t.c);
        if (x < -160 || x > size.x + 160 || y < -30 || y > size.y + 30) continue;
        ctx.fillStyle = th.town; ctx.beginPath(); ctx.arc(x, y, t.r === 0 ? 5 : 3.5, 0, 7); ctx.fill();
        ctx.strokeStyle = th.townHalo; ctx.lineWidth = 1.5; ctx.stroke();
        const label = ar && t.ar ? t.ar : t.n;
        ctx.font = `${t.r === 0 ? "bold 14px" : t.r === 1 ? "bold 12px" : "11px"} system-ui, sans-serif`;
        ctx.textBaseline = "middle"; ctx.lineWidth = 3.5; ctx.strokeStyle = th.townHalo; ctx.lineJoin = "round";
        ctx.strokeText(label, x + 7, y - 7); ctx.fillStyle = t.out ? th.gridTxt : th.town; ctx.fillText(label, x + 7, y - 7);
      }
      if (z >= 7 && z <= 11) {   // sea label
        const [sx, sy] = P(-1.6, 35.55);
        ctx.font = "italic 13px system-ui"; ctx.fillStyle = th.seaTxt; ctx.fillText(ar ? "البحر الأبيض المتوسط" : "Mer Méditerranée", sx, sy);
      }
    }
    return layer;
  }

  // Auto switch: start on the local base if the device is offline; switch to it when the tile
  // server keeps failing or the network drops; offer the online base again when it is back.
  function attach(map, bases, off, opts = {}) {
    let previous = null, auto = false;
    const current = () => Object.values(bases).find((l) => l !== off && map.hasLayer(l));
    function toOffline(reason) {
      if (map.hasLayer(off)) return;
      const cur = current(); if (cur) { previous = cur; map.removeLayer(cur); }
      off.addTo(map); off.bringToBack(); auto = true;
      opts.onSwitch && opts.onSwitch(reason, true);
    }
    function toOnline() {
      if (!auto || !previous || !map.hasLayer(off)) return;
      map.removeLayer(off); previous.addTo(map); auto = false;
      opts.onSwitch && opts.onSwitch("online", false);
    }
    for (const layer of Object.values(bases)) {
      if (layer === off) continue;
      let ok = 0, ko = 0, t0 = Date.now();
      layer.on("tileload", () => { ok++; });
      layer.on("tileerror", () => {
        ko++;
        if (Date.now() - t0 > 20000) { ok = 0; ko = 1; t0 = Date.now(); }   // judge recent tiles only
        if (ko >= (opts.threshold || 6) && ok === 0 && map.hasLayer(layer)) toOffline("tiles");
      });
    }
    window.addEventListener("offline", () => toOffline("offline"));
    window.addEventListener("online", () => setTimeout(toOnline, 1500));
    if (!navigator.onLine) toOffline("offline");
    return { toOffline, toOnline, isOffline: () => map.hasLayer(off) };
  }

  window.HUOffline = { make, attach, WILAYA, COAST };
})();
