"""Help Us — alert server.

Run:  uvicorn main:app --host 0.0.0.0 --port 8000   (from the server/ folder)
Then: http://localhost:8000/                 citizen app
      http://localhost:8000/dashboard.html   multi-agency command center (login per agency)
"""
import asyncio
import json
import os
import re
import secrets
import threading
import time
import uuid
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

load_dotenv(Path(__file__).parent / ".env")

import alerts     # noqa: E402  (after load_dotenv)
import assistant  # noqa: E402
import auth       # noqa: E402
import db         # noqa: E402
import drones     # noqa: E402
import firesat    # noqa: E402
import geo        # noqa: E402
import gis_manager  # noqa: E402
import health as selfdiag  # noqa: E402
import risk_grid  # noqa: E402
import iot_maintenance  # noqa: E402
import towers     # noqa: E402
import vision     # noqa: E402
from ml import predictor  # noqa: E402

ROOT = Path(__file__).parent
WEB = ROOT.parent / "web"
PHOTOS = db.DATA_DIR / "photos"
PHOTOS.mkdir(parents=True, exist_ok=True)

PUBLIC_URL = os.getenv("PUBLIC_URL", "http://localhost:8000").rstrip("/")
MERGE_RADIUS_KM = float(os.getenv("MERGE_RADIUS_KM", "1.5"))
MERGE_WINDOW_H = float(os.getenv("MERGE_WINDOW_H", "6"))
# Zone surveillée pour la détection satellite automatique (ouest, sud, est, nord) — défaut : wilaya de Tlemcen
MONITOR_BBOX = [float(x) for x in os.getenv("MONITOR_BBOX", "-2.25,34.10,-0.85,35.30").split(",")]
SIM_LAT, SIM_LON = float(os.getenv("SIM_LAT", "34.78")), float(os.getenv("SIM_LON", "-1.43"))
# barbecue de démonstration : jardin en périphérie de ville, loin de la forêt
SIM_BBQ_LAT, SIM_BBQ_LON = float(os.getenv("SIM_BBQ_LAT", "34.9050")), float(os.getenv("SIM_BBQ_LON", "-1.3000"))
MAX_PHOTO_BYTES = 6 * 1024 * 1024
SMS_WEBHOOK_TOKEN = os.getenv("SMS_WEBHOOK_TOKEN", "")
ACTIVE = ("new", "en_route", "controlled", "non_urgent")
KINDS = ("smoke", "flames", "spreading", "suspect")   # suspect = tyre / suspicious object (no fire)


# ------------------------------------------------------------ live events (SSE)
subscribers: set[asyncio.Queue] = set()


def broadcast(event: str, data: dict) -> None:
    msg = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
    for q in list(subscribers):
        try:
            q.put_nowait(msg)
        except asyncio.QueueFull:
            pass


def emit_lora(chain: dict | None, incident_id: int | None = None) -> None:
    """LoRa mesh hop-by-hop (simulated radio): SSE 'lora' for the dashboard animation + one ticker line per hop."""
    if not chain:
        return
    try:
        _emit_lora(chain, incident_id)
    except Exception as ex:      # noqa: BLE001 - the radio display must never block an alert
        print("emit_lora:", ex)


def _emit_lora(chain: dict, incident_id: int | None) -> None:
    broadcast("lora", {**chain, "incident_id": incident_id})
    if not chain.get("ok"):
        log_event("📡 Pas de chemin LoRa vers le centre → bascule satellite (simulé)", "tower", incident_id)
        return
    for h in chain["hops"]:
        log_event(f"📡 {h.get('from_name', h['from'])} → {h.get('to_name', h['to'])} : RSSI {h['rssi_dbm']} dBm, SNR {h['snr_db']} dB, SF{h['sf']}, "
                  f"ACK ✓ {round(h.get('ack_ms') or 0)} ms" + (f" ({h['retries']} retransmission)" if h.get('retries') else "")
                  + " (simulé)", "tower", incident_id)


def log_event(text: str, level: str = "info", incident_id: int | None = None) -> None:
    """One line on the command center ticker."""
    broadcast("log", {"t": time.time(), "text": text, "level": level, "incident_id": incident_id})
    if incident_id:
        try:
            db.add_timeline(incident_id, text, level)   # kept for the post-fire report
        except Exception as ex:  # never break an alert for the journal
            print("timeline:", ex)


# ------------------------------------------------------------ helpers
def public_view(inc: dict) -> dict:
    """What citizens may see: no photos, no descriptions, no reporter data."""
    out = {k: inc.get(k) for k in ("id", "lat", "lon", "status", "category", "source", "created_at", "updated_at",
                                   "reports_count", "satellite_confirmed", "simulated")}
    cl = inc.get("classification") or {}
    if cl:
        out["classification"] = {k: cl.get(k) for k in ("category", "label", "label_fr", "label_ar",
                                                        "awareness_fr", "awareness_ar", "to_verify")}
    rl = inc.get("relay") or {}
    if rl:
        out["relay"] = {"cert_id": rl.get("cert_id"), "tower": rl.get("tower"),
                        "medium": (rl.get("uplink") or {}).get("medium")}
    if inc.get("triangulation"):
        tr = inc["triangulation"]
        out["triangulation"] = {k: tr.get(k) for k in ("n", "spread_m", "provisional")}
    if inc.get("sat"):
        s = inc["sat"]
        out["sat"] = {"area_ha": s.get("area_ha"), "direction": s.get("direction"), "intensity": s.get("intensity")}
    return out


_rate: dict[str, deque] = defaultdict(deque)


def rate_limited(ip: str, limit: int = 8, window_s: int = 600) -> bool:
    q, now = _rate[ip], time.time()
    while q and now - q[0] > window_s:
        q.popleft()
    if len(q) >= limit:
        return True
    q.append(now)
    return False


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def in_algeria(lat: float, lon: float) -> bool:
    return 18.0 <= lat <= 38.0 and -9.0 <= lon <= 12.5


# ------------------------------------------------------------ incident pipeline
PREVENTIVE_MERGE_KM = 0.3


def _is_preventive(classification) -> bool:
    try:
        return (json.loads(classification) if isinstance(classification, str) else classification or {}).get("category") == "preventive"
    except (ValueError, AttributeError):
        return False


def local_context(lat, lon) -> dict:
    """Offline context: 4-wilaya OSM archive inside its extent, else the Tlemcen demo layer."""
    return gis_manager.local_context(lat, lon) if gis_manager.available() and gis_manager.covered(lat, lon) \
        else geo.local_context(lat, lon)


def road_distance(lat, lon):
    if gis_manager.available() and gis_manager.covered(lat, lon):
        return gis_manager.road_distance_km(lat, lon)
    return geo.road_distance_km(lat, lon)


def confirmations_for(inc: dict | None, firms_n: int = 0) -> list[str]:
    """Independent confirmations of a fire, used to raise the precision index."""
    out = []
    if inc:
        sens = ((inc.get("relay") or {}).get("sensors") or {}).get("fusion") or {}
        if sens.get("verdict") == "confirmed":
            out.append("capteurs de tour 3/3" if sens.get("radar") else "capteurs de tour (chaleur + CO2)")
        tri = inc.get("triangulation") or {}
        if tri and not tri.get("provisional") and (tri.get("n") or 0) >= 2:
            out.append(f"triangulation ({tri['n']} visées)")
        if (inc.get("reports_count") or 0) >= 2:
            out.append(f"{inc['reports_count']} signalements")
        if inc.get("satellite_confirmed") and not firms_n:
            out.append("satellite")
    if firms_n:
        out.append(f"{firms_n} point(s) FIRMS")
    return out


def attach_or_create(lat, lon, simulated: bool, source: str = "citizen", group: str = "fire") -> tuple[int, bool]:
    """Merge with an active incident nearby, else create a new one. Returns (id, created).
    group "preventive" (tyre / suspect object, glare) only merges with preventive alerts; a fire report
    merges with a preventive alert only at the same spot (<= 300 m: the glass or the tyre did ignite)."""
    cutoff = time.time() - MERGE_WINDOW_H * 3600
    with db.connect() as con:
        # a simulated fire never merges with a real one (and vice versa)
        rows = con.execute("SELECT id, lat, lon, classification FROM incidents WHERE updated_at>=? AND status IN (?,?,?,?) AND simulated=?",
                           (cutoff, *ACTIVE, int(simulated))).fetchall()
        cands = []
        for r in rows:
            d = geo.haversine_km(lat, lon, r["lat"], r["lon"])
            prev = _is_preventive(r["classification"])
            if group == "preventive" and not prev:
                continue
            if group != "preventive" and prev and d > PREVENTIVE_MERGE_KM:
                continue
            cands.append((d, r["id"]))
        best = min(cands, default=None)
        now = time.time()
        if best and best[0] <= MERGE_RADIUS_KM:
            con.execute("UPDATE incidents SET reports_count=reports_count+1, updated_at=? WHERE id=?", (now, best[1]))
            return best[1], False
        cur = con.execute("INSERT INTO incidents(lat, lon, created_at, updated_at, simulated, source) VALUES (?,?,?,?,?,?)",
                          (lat, lon, now, now, int(simulated), source))
        return cur.lastrowid, True


def add_report(iid: int, lat: float, lon: float, *, kind: str, description: str = "", reporter: str = "",
               channel: str = "online", accuracy: float | None = None, ai_label: str | None = None,
               ai_score: float | None = None, photo: str | None = None, vision_result: dict | None = None,
               azimuth: float | None = None, obs_lat: float | None = None, obs_lon: float | None = None,
               azimuth_src: str | None = None, compass_mode: str | None = None,
               spread_deg: float | None = None, wind_from_deg: float | None = None) -> int:
    """Store one signal and return the incident's report count."""
    with db.connect() as con:
        con.execute("INSERT INTO reports(incident_id, created_at, lat, lon, accuracy_m, kind, description, ai_label, "
                    "ai_score, photo, reporter, channel, vision, azimuth_deg, obs_lat, obs_lon, azimuth_src, "
                    "compass_mode, spread_deg, wind_from_deg) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (iid, time.time(), lat, lon, accuracy, kind[:20], description[:500], (ai_label or "")[:20] or None,
                     ai_score, photo, reporter[:64], channel,
                     json.dumps(vision_result, ensure_ascii=False) if vision_result else None,
                     None if azimuth is None else round(azimuth % 360, 1), obs_lat, obs_lon,
                     (azimuth_src or "")[:12] or None, compass_mode if compass_mode in COMPASS_MODES else None,
                     None if spread_deg is None else round(spread_deg % 360, 1),
                     None if wind_from_deg is None else round(wind_from_deg % 360, 1)))
        if ai_score is not None:
            con.execute("UPDATE incidents SET max_ai_score=MAX(COALESCE(max_ai_score,0), ?) WHERE id=?", (ai_score, iid))
        return con.execute("SELECT reports_count FROM incidents WHERE id=?", (iid,)).fetchone()[0]


COMPASS_MODES = ("smoke", "fire", "spread", "wind")


# ------------------------------------------------------------ bearings + triangulation
FAR_DEFAULT_KM = float(os.getenv("BEARING_DEFAULT_KM", "3"))


def bearing_obs(inc: dict) -> list[dict]:
    """Observer positions + azimuths stored with the reports of an incident (citizens, towers)."""
    return [{"lat": r["obs_lat"], "lon": r["obs_lon"], "az": r["azimuth_deg"], "channel": r.get("channel"),
             "src": r.get("azimuth_src"), "t": r["created_at"]}
            for r in inc.get("reports") or [] if r.get("azimuth_deg") is not None and r.get("obs_lat") is not None]


def attach_by_bearing(obs_lat, obs_lon, az, simulated: bool) -> tuple[int, bool, dict | None]:
    """A witness sees smoke far away in direction az. Find an active incident whose bearings cross
    this new line (triangulation) or which lies on it; else open an incident at a provisional point
    FAR_DEFAULT_KM along the line. Returns (incident id, created, triangulation or None)."""
    cutoff = time.time() - MERGE_WINDOW_H * 3600
    best = None
    for inc in db.list_incidents(since_hours=MERGE_WINDOW_H):
        if inc["updated_at"] < cutoff or inc["status"] not in ACTIVE or inc["simulated"] != simulated:
            continue
        if _is_preventive(inc.get("classification")):      # smoke far away is a fire, not a tyre / glare alert
            continue
        by_bearing = bool(inc.get("triangulation"))          # position known only from compass bearings
        prov = (inc.get("triangulation") or {}).get("provisional", False)
        tri = None
        if by_bearing:
            obs = bearing_obs(inc) + [{"lat": obs_lat, "lon": obs_lon, "az": az}]
            tri = geo.triangulate(obs) if len(obs) >= 2 else None
        if tri and tri["angle_deg"] >= 15:
            score = tri["spread_m"]
        elif not prov:      # known position (GPS, sensors, satellite): the new line must pass close to it
            d = geo.haversine_km(obs_lat, obs_lon, inc["lat"], inc["lon"])
            off = geo.angle_diff(geo.bearing_deg(obs_lat, obs_lon, inc["lat"], inc["lon"]), az)
            if d > 25 or off > 8:
                continue
            tri, score = None, 5000 + off * 100
        else:
            continue
        if tri and geo.haversine_km(obs_lat, obs_lon, tri["lat"], tri["lon"]) > 25:
            continue
        if best is None or score < best[0]:
            best = (score, inc, tri)
    now = time.time()
    if best:
        _, inc, tri = best
        with db.connect() as con:
            con.execute("UPDATE incidents SET reports_count=reports_count+1, updated_at=? WHERE id=?", (now, inc["id"]))
        return inc["id"], False, tri
    lat, lon = geo.offset(obs_lat, obs_lon, FAR_DEFAULT_KM, az)
    with db.connect() as con:
        cur = con.execute("INSERT INTO incidents(lat, lon, created_at, updated_at, simulated, source) VALUES (?,?,?,?,?,?)",
                          (lat, lon, now, now, int(simulated), "citizen"))
        iid = cur.lastrowid
    db.set_json(iid, "triangulation", {"provisional": True, "n": 1, "spread_m": None,
                                       "note": f"1 seul relèvement ({az:.0f}°) : position provisoire à {FAR_DEFAULT_KM:g} km, "
                                               "distance inconnue"})
    return iid, True, None


def apply_triangulation(iid: int, tri: dict) -> None:
    """Move the incident to the crossing point of the bearings."""
    tri = {**tri, "provisional": False, "at": time.time()}
    with db.connect() as con:
        con.execute("UPDATE incidents SET lat=?, lon=?, updated_at=? WHERE id=?", (tri["lat"], tri["lon"], time.time(), iid))
    db.set_json(iid, "triangulation", tri)
    log_event(f"🧭 Triangulation #{iid} : {tri['n']} relèvements se croisent ({tri['lat']}, {tri['lon']}), "
              f"dispersion {tri['spread_m']} m, angle {tri['angle_deg']}°", "tower", iid)


def classify(inc: dict, forest_near: bool | None, weather_level: int | None, sensors: dict | None = None) -> dict:
    """Context-aware decision for the whole incident (latest report with an image wins)."""
    reps = inc.get("reports") or []
    with_img = [r for r in reps if r.get("vision")]
    last = (with_img or reps or [{}])[-1]
    human = [r.get("description") or "" for r in reps if r.get("channel") not in ("satellite", "tower")]
    descr = " ".join(human)
    danger = " ".join(d for d in human if not vision.CONTROLLED_WORDS.search(d))
    kinds = {r.get("kind") for r in reps}
    return vision.decide(
        image=last.get("vision"), kind="spreading" if "spreading" in kinds else (last.get("kind") or ""),
        description=descr, source=inc.get("source") or "citizen", forest_near=forest_near,
        weather_level=weather_level, reports_count=inc.get("reports_count", 1),
        satellite=inc.get("sat"), tower=inc.get("source") == "tower" or any(r.get("channel") == "tower" for r in reps),
        danger_text=danger, sensors=sensors)


async def enrich_and_alert(incident_id: int, photo: Path | None, reason: str,
                           sat_points: list[dict] | None = None, relay_tower: str | None = None) -> None:
    inc = db.get_incident(incident_id)
    if not inc:
        return
    lat, lon = inc["lat"], inc["lon"]
    w, osm, near, slp = await asyncio.gather(
        geo.weather(lat, lon), geo.nearby_osm(lat, lon), geo.firms_near(lat, lon), geo.slope(lat, lon))
    if not osm:   # no internet / Overpass down: 4-wilaya archive or local Tlemcen layer
        osm = local_context(lat, lon)
    e = {"weather": w, "firms": near[:10], "slope": slp, "context_source": "local" if osm.get("offline") else "osm"}
    if w:
        e["ml"] = await ml_prediction(w["features"])
    forest_near = osm.get("forest_near") if osm else None
    if osm:
        e.update(stations=osm["stations"], water=osm["water"], places=osm["places"][:20], forest_near=forest_near,
                 downwind=geo.downwind(osm["places"], ((w or {}).get("now") or {}).get("wind_from_deg")))
        if osm["stations"]:
            s = osm["stations"][0]
            e["route"] = await geo.route(s["lat"], s["lon"], lat, lon) or geo.route_estimate(s["lat"], s["lon"], lat, lon)
    e["towers"] = towers.nearest(lat, lon, 3)
    road = road_distance(lat, lon)
    e["road"] = road
    e["prediction"] = predictor.ensemble(weather=w, ml=e.get("ml"), forest_near=forest_near, firms_count=len(near),
                                         slope=slp, road_km=road["km"] if road else None,
                                         month=time.gmtime().tm_mon, confirmations=confirmations_for(inc, len(near)))
    if gis_manager.available() and gis_manager.covered(lat, lon):
        try:
            g = gis_manager.evaluate(lat, lon, {**gis_ctx(inc, len(near)), "slope_live": slp})
            e["gis"] = {k: g[k] for k in ("score", "std", "interval_68", "level_fr", "precision_pct",
                                          "precision_status", "lora", "components")}
        except Exception as ex:          # the alert must go out even if the GIS layer fails
            log_event(f"⚠️ SIG 4 wilayas indisponible : {ex}", "system")
    pts = sat_points or ([p for p in near] if near and inc.get("source") == "satellite" else None)
    with db.connect() as con:
        con.execute("UPDATE incidents SET enrichment=?, satellite_confirmed=MAX(satellite_confirmed, ?), updated_at=? "
                    "WHERE id=?", (json.dumps(e, ensure_ascii=False), int(bool(near) or bool(sat_points)), time.time(),
                                   incident_id))
    if pts:
        db.set_json(incident_id, "sat", firesat.analytics(pts, w, slp, forest_near=forest_near))
    inc = db.get_incident(incident_id)

    # tower that will relay the alert + its physical sensors (IR temperature, CO2, LoRa)
    t = towers.get(relay_tower) if relay_tower else None
    if not t:
        n = towers.nearest(lat, lon, 1)[0]
        t = towers.get(n["id"]) if (n["in_reach"] or inc.get("source") in ("mesh", "tower")) else None
    sensors = towers.readings(t, ((w or {}).get("now") or {}).get("temp")) if t else None
    if sensors and sensors["suppression"]["active"]:
        sp = towers.annotate_suppression(t["id"], incident_id, geo.haversine_km(lat, lon, t["lat"], t["lon"]))
        if sp and not sp.get("logged"):
            sp["logged"] = True
            log_event(f"💦 {t['name_fr']} : extinction automatique déclenchée en {sp.get('response_ms')} ms "
                      f"(chaleur + CO2 + radar 3/3) — "
                      + ("foyer dans le rayon des buses" if sp.get("in_range") else
                         f"foyer à {sp.get('target_km')} km : rideau d'eau de protection de la tour et de la lisière"),
                      "tower", incident_id)

    # context-aware classification -> category (+ status when it changes)
    cl = classify(inc, forest_near, (w or {}).get("level"), sensors)
    db.set_json(incident_id, "classification", cl)
    with db.connect() as con:
        if cl["category"] == "non_urgent" and inc["status"] == "new":
            con.execute("UPDATE incidents SET category='non_urgent', status='non_urgent' WHERE id=?", (incident_id,))
        elif cl["category"] == "preventive":
            con.execute("UPDATE incidents SET category='preventive', status=CASE WHEN status='non_urgent' THEN 'new' "
                        "ELSE status END WHERE id=?", (incident_id,))
        elif cl["category"] == "urgent":
            con.execute("UPDATE incidents SET category='urgent', status=CASE WHEN status='non_urgent' THEN 'new' "
                        "ELSE status END WHERE id=?", (incident_id,))
    inc = db.get_incident(incident_id)

    # watchtower certification + LoRa / satellite uplink (simulated radio)
    if cl["category"] == "urgent" and not inc.get("relay"):
        if t:
            rl = towers.certify(t, incident_id, lat, lon, inc.get("source") or "citizen")
            rl["sensors"] = sensors
            db.set_json(incident_id, "relay", rl)
            up = rl["uplink"]
            db.log_alert(incident_id, up["medium"], True,
                         f"{rl['cert_id']} {t['name_fr']} → centre : {len(up['hops'])} saut(s), ~{up['latency_s']} s (simulé)")
            log_event(f"🗼 {t['name_fr']} a certifié l'alerte #{incident_id} ({rl['cert_id']}) via "
                      f"{'LoRa' if up['medium'] == 'lora' else 'satellite'}", "tower", incident_id)
            emit_lora(rl.get("chain"), incident_id)
            if sensors:
                f = sensors["fusion"]["verdict"]
                log_event(f"🌡️ {t['id']} : IR {sensors['mlx90614']['ir_c']} °C, CO2 {sensors['mhz19b']['co2_ppm']} ppm → "
                          + {"confirmed": "double vérification ✓", "partial": "un seul capteur en alarme",
                             "glare": "chaleur sans CO2 ni radar : reflet probable (filtre anti-fausse alerte)",
                             "normal": "capteurs normaux"}.get(f, f), "tower", incident_id)
            inc = db.get_incident(incident_id)
    elif cl["category"] == "urgent" and relay_tower and t:
        # incident already certified: the reporting tower still relays its new detection hop by hop
        emit_lora(towers.relay_chain(t), incident_id)

    # Drone-in-a-Box: automatic take-off when the fire is physically confirmed (tower 3 sensors or satellite)
    if cl["category"] == "urgent" and not inc.get("drones") and (
            (sensors and sensors["fusion"]["verdict"] == "confirmed") or inc.get("source") in ("tower", "satellite")):
        try:
            launch_drone(inc, "fire", "auto", "confirmation " + ("capteurs de la tour" if sensors else inc.get("source")))
        except ValueError as ex:
            log_event(f"🚁 Pas de décollage automatique pour #{incident_id} : {ex}", "info", incident_id)
        inc = db.get_incident(incident_id)

    # preventive alert: routed automatically to the agencies concerned (no fire siren)
    if cl["category"] == "preventive":
        routed = {r["to_role"] for r in inc.get("requests") or []}
        kinds = {"forets": "object_removal" if cl["label"] == "sabotage" else "glare_check",
                 "gendarmerie": "zone_security"}
        for role in cl.get("route_to") or []:
            if role not in routed:
                req = db.add_request(incident_id, "system", role, kinds[role], cl["label_fr"])
                broadcast("request", req)
        inc = db.get_incident(incident_id)

    broadcast("incident", inc)
    if cl["category"] == "non_urgent":
        log_event(f"🟢 #{incident_id} classé « activité thermique limitée » — pas d'alerte externe", "info", incident_id)
    elif cl["category"] == "preventive":
        log_event(f"🟠 #{incident_id} {cl['label_fr']} → " + " + ".join(auth.ROLES[r]["short"] for r in cl.get("route_to") or []),
                  "preventive", incident_id)
    else:
        log_event(f"🔥 Alerte #{incident_id} envoyée ({reason})", "alert", incident_id)
    await alerts.dispatch(inc, PUBLIC_URL, photo, reason)
    broadcast("incident", db.get_incident(incident_id))


async def ml_prediction(features: dict) -> dict:
    try:
        return await asyncio.to_thread(predictor.predict, features)
    except Exception as ex:
        return {"available": False, "reason": str(ex)[:200]}


async def new_satellite_fire(points: list[dict], simulated: bool) -> int:
    """One FIRMS cluster -> incident with satellite analytics."""
    lat = sum(p["lat"] for p in points) / len(points)
    lon = sum(p["lon"] for p in points) / len(points)
    iid, created = attach_or_create(lat, lon, simulated=simulated, source="satellite")
    srcs = sorted({p["source"] for p in points})
    add_report(iid, lat, lon, kind="satellite", channel="satellite", reporter="nasa-firms",
               description=f"{len(points)} point(s) chaud(s) {', '.join(srcs)} — FRP max "
                           f"{max(float(p.get('frp') or 0) for p in points)} MW")
    with db.connect() as con:
        con.execute("UPDATE incidents SET satellite_confirmed=1 WHERE id=?", (iid,))
    log_event(f"🛰️ Détection satellite → incident #{iid} ({len(points)} pixel(s))", "sat", iid)
    asyncio.create_task(enrich_and_alert(iid, None, "new" if created else "confirmé par satellite", sat_points=points))
    return iid


# ------------------------------------------------------------ satellite watcher
async def firms_watcher() -> None:
    """Every 10 min: confirm open incidents with FIRMS, and open an incident per unreported
    fire (cluster of hotspots) inside the monitored zone."""
    await asyncio.sleep(5)
    while True:
        try:
            pts = await geo.firms_hotspots(force=True)
            w, s, e, n = MONITOR_BBOX
            for inc in db.list_incidents(since_hours=MERGE_WINDOW_H):
                if inc["status"] in ACTIVE and not inc["satellite_confirmed"]:
                    near = [p for p in pts if geo.haversine_km(inc["lat"], inc["lon"], p["lat"], p["lon"]) <= 3]
                    if near:
                        with db.connect() as con:
                            con.execute("UPDATE incidents SET satellite_confirmed=1, updated_at=? WHERE id=?",
                                        (time.time(), inc["id"]))
                        asyncio.create_task(enrich_and_alert(inc["id"], None, "confirmé par satellite", sat_points=near))
            zone = [p for p in pts if w <= p["lon"] <= e and s <= p["lat"] <= n and p["confidence"] not in ("l", "low")]
            for group in firesat.cluster(zone):
                lat = sum(p["lat"] for p in group) / len(group)
                lon = sum(p["lon"] for p in group) / len(group)
                known = any(geo.haversine_km(lat, lon, i["lat"], i["lon"]) <= MERGE_RADIUS_KM
                            for i in db.list_incidents(since_hours=MERGE_WINDOW_H) if i["status"] in ACTIVE)
                if not known:
                    await new_satellite_fire(group, simulated=False)
        except Exception as ex:  # never let the watcher die
            print("firms_watcher:", ex)
        await asyncio.sleep(600)


TASKS: dict = {}


def health_ctx() -> dict:
    return {"subscribers": len(subscribers), "tasks": TASKS}


async def health_watcher() -> None:
    """Auto-diagnostic transmitter: one signed heartbeat frame every HEALTH_INTERVAL_S (SSE 'health')."""
    await asyncio.sleep(3)
    while True:
        try:
            h = await asyncio.to_thread(selfdiag.run, health_ctx())
            broadcast("health", {k: h[k] for k in ("seq", "ts", "status", "score", "frame", "signature", "history")})
            if h["changed"]:
                log_event(f"📟 Auto-diagnostic : état {h['previous']} → {h['status']} (score {h['score']} %)",
                          "info" if h["status"] == "ok" else "alert")
        except Exception as ex:      # noqa: BLE001 - the watchdog must never die
            print("health:", ex)
        await asyncio.sleep(selfdiag.INTERVAL_S)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init()
    task = asyncio.create_task(firms_watcher()) if os.getenv("FIRMS_MAP_KEY") else None
    dtask = asyncio.create_task(drone_watcher())
    TASKS.update(firms=task, drones=dtask)
    htask = asyncio.create_task(health_watcher())
    if gis_manager.available():      # index the 4-wilaya layers in the background (~2 s)
        threading.Thread(target=gis_manager.preload, daemon=True).start()
    yield
    htask.cancel()
    dtask.cancel()
    if task:
        task.cancel()


app = FastAPI(title="Help Us", lifespan=lifespan)


# ------------------------------------------------------------ public API
@app.get("/api/health")
async def health():
    return {"ok": True, "telegram": bool(os.getenv("TELEGRAM_BOT_TOKEN")), "email": bool(os.getenv("SMTP_HOST")),
            "sms_real": bool(os.getenv("SMS_GATEWAY_URL")), "sms_inbound": bool(SMS_WEBHOOK_TOKEN),
            "firms": bool(os.getenv("FIRMS_MAP_KEY")), "ml_model": await asyncio.to_thread(predictor.available),
            "assistant": assistant.providers(), "vision": vision.engine_info(),
            "agencies": auth.configured_roles(), "towers": len(towers.TOWERS), "radio": f"simulée (LoRa {towers.FREQ_MHZ:g} MHz / satellite)"}


@app.get("/api/risk")
async def risk(lat: float, lon: float):
    """Risk of the day = weather index (Open-Meteo), with the HELP US model's propagation
    potential next to it as a second opinion with its measured reliability."""
    w = await geo.weather(lat, lon)
    if not w:
        raise HTTPException(502, "météo indisponible")
    return {**w, "ml": await ml_prediction(w["features"])}


class FeaturesIn(BaseModel):
    AirTemp_C: float
    Humidity_pct: float
    WindSpeed_ms: float
    Rain_30d_before_mm: float
    Month: int


@app.get("/api/predict-risk")
async def predict_risk_get(lat: float, lon: float):
    w = await geo.weather(lat, lon)
    if not w:
        raise HTTPException(502, "météo indisponible")
    return await ml_prediction(w["features"])


@app.post("/api/predict-risk")
async def predict_risk_post(body: FeaturesIn):
    return await ml_prediction(body.model_dump())


@app.get("/api/prediction")
async def prediction(lat: float, lon: float, ndvi: float | None = None, ndmi: float | None = None):
    """Multi-source fire danger (weighted ensemble): weather + vegetation (NDVI/NDMI if given, else
    forest cover) + FIRMS + slope/aspect + roads + ML model, with a confidence score."""
    w, osm, near, slp = await asyncio.gather(geo.weather(lat, lon), geo.nearby_osm(lat, lon),
                                             geo.firms_near(lat, lon), geo.slope(lat, lon))
    osm = osm or local_context(lat, lon)
    ml = await ml_prediction(w["features"]) if w else None
    road = road_distance(lat, lon)
    inc = nearby_incident(lat, lon)
    return predictor.ensemble(weather=w, ml=ml, ndvi=ndvi, ndmi=ndmi, forest_near=osm.get("forest_near"),
                              firms_count=len(near), slope=slp, road_km=road["km"] if road else None,
                              month=time.gmtime().tm_mon, confirmations=confirmations_for(inc, len(near)))


def nearby_incident(lat, lon, km: float = 1.5) -> dict | None:
    best = None
    for i in db.list_incidents(since_hours=MERGE_WINDOW_H):
        if i["status"] not in ACTIVE:
            continue
        d = geo.haversine_km(lat, lon, i["lat"], i["lon"])
        if d <= km and (best is None or d < best[0]):
            best = (d, i)
    return best[1] if best else None


def gis_ctx(inc: dict | None, firms_n: int = 0) -> dict:
    ctx = {"firms": firms_n}
    if inc:
        sens = ((inc.get("relay") or {}).get("sensors") or {}).get("fusion") or {}
        tri = inc.get("triangulation") or {}
        ctx.update(sensor_confirmed=sens.get("verdict") == "confirmed",
                   triangulated=bool(tri and not tri.get("provisional") and (tri.get("n") or 0) >= 2),
                   reports=inc.get("reports_count") or 0)
        if inc.get("satellite_confirmed") and not firms_n:
            ctx["firms"] = 1
    return ctx


async def _soft(coro, timeout: float = 6):
    try:
        return await asyncio.wait_for(coro, timeout)
    except Exception:
        return None


# ------------------------------------------------------------ 4-wilaya GIS (Béjaïa, Tizi Ouzou, Jijel, BBA)
def _need_gis():
    if not gis_manager.available():
        raise HTTPException(503, "couches SIG absentes : lancer python tools/import_osm.py /chemin/Extract_OSM")


@app.get("/api/layers")
async def layers_catalog(request: Request):
    _need_gis()
    role = None
    try:
        role = auth.current_role(request)
    except HTTPException:
        pass
    return gis_manager.catalog(role)


@app.get("/api/layers/{layer_id}")
async def layer_features(layer_id: str, bbox: str | None = None, zoom: int | None = None, limit: int | None = None):
    _need_gis()
    bb = None
    if bbox:
        try:
            bb = [float(x) for x in bbox.split(",")]
            assert len(bb) == 4
        except (ValueError, AssertionError):
            raise HTTPException(400, "bbox = ouest,sud,est,nord")
    fc = await asyncio.to_thread(gis_manager.features, layer_id, bb, zoom, limit)
    if fc is None:
        raise HTTPException(404, "couche inconnue")
    return fc


@app.get("/api/risk/evaluate")
async def risk_evaluate(lat: float, lon: float):
    """Composite risk 0-100 + standard deviation + precision index. Inside the 4 wilayas: GIS archive;
    elsewhere (Tlemcen): the multi-source ensemble of /api/prediction in the same shape."""
    inc = nearby_incident(lat, lon)
    near, slp = await asyncio.gather(_soft(geo.firms_near(lat, lon)), _soft(geo.slope(lat, lon)))
    near = near or []
    if gis_manager.available() and gis_manager.covered(lat, lon):
        r = await asyncio.to_thread(gis_manager.evaluate, lat, lon, {**gis_ctx(inc, len(near)), "slope_live": slp})
        r["incident_id"] = inc["id"] if inc else None
        return r
    p = await prediction(lat, lon)
    if not p.get("available"):
        return {"covered": False, "available": False, "lat": lat, "lon": lon}
    return {"covered": False, "available": True, "lat": lat, "lon": lon, "score": p["score_pct"], "std": p["std_pct"],
            "interval_68": p["interval_68"], "level_fr": p["level_fr"], "level_ar": p["level_ar"],
            "precision_pct": p["precision_pct"], "precision_status": p["precision_status"],
            "precision_basis": {"coverage_pct": p["coverage_pct"], "agreement_pct": p["agreement_pct"],
                                "confirmations": p["confirmations"]},
            "components": {k: {"score": v["score_pct"], "weight": v["weight"], "detail": v["detail"]}
                           for k, v in p["sources"].items()},
            "lora": {"gsm_blind": None, "route": "voir onglet Capteurs des tours (Tlemcen)",
                     "nearest_relay": (towers.nearest(lat, lon, 1) or [None])[0]},
            "model_cv": p["model_cv"], "incident_id": inc["id"] if inc else None,
            "method_fr": p["method"], "honesty_fr": p["honesty_fr"],
            "note_fr": "Hors des 4 wilayas de l'archive : ensemble multi-sources (météo en ligne, couche locale démo de Tlemcen)."}


def _bbox(txt: str, max_deg: float) -> list[float]:
    try:
        w, s_, e, n = (float(x) for x in txt.split(","))
    except ValueError:
        raise HTTPException(400, "bbox = ouest,sud,est,nord")
    if not (w < e and s_ < n) or e - w > max_deg or n - s_ > max_deg:
        raise HTTPException(400, f"bbox invalide (max {max_deg}° de côté)")
    return [w, s_, e, n]


@app.get("/api/risk/grid")
async def risk_grid_ep(bbox: str, n: int = 12):
    """Risk map that is never empty: GIS index in the 4 wilayas, local estimate elsewhere (labelled)."""
    b = _bbox(bbox, 3.0)
    w = await _soft(geo.weather((b[1] + b[3]) / 2, (b[0] + b[2]) / 2), 5)
    return await asyncio.to_thread(risk_grid.grid, b, n, w)


class ZoneIn(BaseModel):
    bbox: list[float]
    n: int = 8


@app.post("/api/risk/zone")
async def risk_zone(body: ZoneIn):
    """Manual zone drawn on the map → mean risk, spatial standard deviation, probability of high risk."""
    if len(body.bbox) != 4:
        raise HTTPException(400, "bbox = [ouest, sud, est, nord]")
    b = _bbox(",".join(str(x) for x in body.bbox), 1.0)
    w = await _soft(geo.weather((b[1] + b[3]) / 2, (b[0] + b[2]) / 2), 5)
    return await asyncio.to_thread(risk_grid.zone, b, w, max(3, min(12, body.n)))


@app.get("/api/dispatch/nearest")
async def dispatch_nearest(lat: float, lon: float):
    """Intervention plan per agency (PC, Forêts, Gendarmerie, Croissant-Rouge) from the 4-wilaya archive;
    outside it, the Tlemcen local context."""
    if gis_manager.available() and gis_manager.covered(lat, lon):
        return await asyncio.to_thread(gis_manager.dispatch, lat, lon, drones.BASES)
    ctx = local_context(lat, lon)
    return {"covered": False, "lat": lat, "lon": lon, "context": ctx,
            "towers": towers.nearest(lat, lon, 3),
            "note_fr": "Hors des 4 wilayas de l'archive : couche locale démo de Tlemcen (casernes, points d'eau, localités)."}


@app.get("/api/postfire/erosion")
async def postfire_erosion(lat: float, lon: float, burned: bool | None = None):
    """Post-fire erosion and flash-flood risk from the 2025 rainfall (before / summer / after) and the slope."""
    if not (gis_manager.available() and gis_manager.covered(lat, lon)):
        return {"available": False, "note_fr": "pluies 2025 disponibles seulement pour Béjaïa, Tizi Ouzou, Jijel et BBA"}
    return await asyncio.to_thread(gis_manager.erosion, lat, lon, burned)


@app.get("/api/model-info")
async def model_info():
    return predictor.meta()


@app.get("/api/firms")
async def firms():
    return {"points": await geo.firms_hotspots(), "configured": bool(os.getenv("FIRMS_MAP_KEY"))}


@app.get("/api/incidents")
async def incidents_public():
    return [public_view(i) for i in db.list_incidents() if i["status"] != "false_alarm"]


@app.get("/api/incidents/{incident_id}")
async def incident_public(incident_id: int):
    inc = db.get_incident(incident_id)
    if not inc:
        raise HTTPException(404)
    return public_view(inc)


@app.get("/api/towers")
async def towers_list():
    """Public: the phone caches it to find the nearest tower with no network."""
    return towers.public_list()


@app.get("/api/towers/nearest")
async def towers_nearest(lat: float, lon: float):
    return towers.nearest(lat, lon, 3)


@app.post("/api/vision/analyze")
async def vision_analyze(request: Request, photo: UploadFile = File(...), description: str = Form("")):
    """Preview of the server image analysis (no incident created)."""
    if rate_limited("vision:" + client_ip(request), limit=20, window_s=600):
        raise HTTPException(429, "trop de requêtes")
    data = await photo.read(MAX_PHOTO_BYTES + 1)
    if len(data) > MAX_PHOTO_BYTES:
        raise HTTPException(413, "photo trop lourde (6 Mo max)")
    v = await asyncio.to_thread(vision.analyze_bytes, data)
    return {"vision": v, "preliminary": vision.decide(image=v, description=description)}


@app.post("/api/reports")
async def create_report(request: Request, background: BackgroundTasks,
                        lat: float = Form(...), lon: float = Form(...), accuracy: float | None = Form(None),
                        kind: str = Form("smoke"), description: str = Form(""),
                        ai_label: str | None = Form(None), ai_score: float | None = Form(None),
                        device: str = Form(""), simulated: bool = Form(False), msg_id: str = Form(""),
                        azimuth_deg: float | None = Form(None), azimuth_src: str = Form(""),
                        obs_lat: float | None = Form(None), obs_lon: float | None = Form(None),
                        far: bool = Form(False), compass_mode: str = Form(""),
                        spread_deg: float | None = Form(None), wind_from_deg: float | None = Form(None),
                        photo: UploadFile | None = File(None)):
    """Citizen report. msg_id (optional) is shared with the off-grid relay: if the same report
    already arrived through another phone, it is not counted twice."""
    if msg_id and re.fullmatch(r"[A-Za-z0-9_-]{6,64}", msg_id):
        known = db.mesh_seen(msg_id)
        if known:
            return {"incident_id": known, "merged": True, "duplicate": True}
    else:
        msg_id = ""
    if rate_limited(client_ip(request)):
        raise HTTPException(429, "trop de signalements, réessayez plus tard")
    if not in_algeria(lat, lon):
        raise HTTPException(400, "position hors Algérie")
    photo_path, v = None, None
    if photo is not None and photo.filename:
        if not (photo.content_type or "").startswith("image/"):
            raise HTTPException(400, "photo invalide")
        data = await photo.read(MAX_PHOTO_BYTES + 1)
        if len(data) > MAX_PHOTO_BYTES:
            raise HTTPException(413, "photo trop lourde (6 Mo max)")
        photo_path = PHOTOS / f"{uuid.uuid4().hex}.jpg"
        photo_path.write_bytes(data)
        v = await asyncio.to_thread(vision.analyze_bytes, data)
    kind = kind if kind in KINDS else "smoke"
    az = None if azimuth_deg is None or not (0 <= azimuth_deg <= 360) else azimuth_deg
    olat, olon = (obs_lat, obs_lon) if obs_lat is not None and obs_lon is not None else (lat, lon)
    tri = None
    if az is not None and far and kind != "suspect":
        # the smoke is far away in direction az: triangulate with the other bearings
        iid, created, tri = attach_by_bearing(olat, olon, az, simulated)
        inc0 = db.get_incident(iid)
        lat, lon = inc0["lat"], inc0["lon"]
    else:
        iid, created = attach_or_create(lat, lon, simulated, source="citizen",
                                        group="preventive" if kind == "suspect" else "fire")
    count = add_report(iid, lat, lon, kind=kind, description=description, reporter=device, accuracy=accuracy,
                       ai_label=ai_label, ai_score=ai_score, photo=photo_path.name if photo_path else None,
                       vision_result=v, azimuth=az, obs_lat=olat if az is not None else None,
                       obs_lon=olon if az is not None else None, azimuth_src=azimuth_src,
                       compass_mode=compass_mode or ("smoke" if az is not None else None),
                       spread_deg=spread_deg if spread_deg is not None and 0 <= spread_deg <= 360 else None,
                       wind_from_deg=wind_from_deg if wind_from_deg is not None and 0 <= wind_from_deg <= 360 else None)
    if tri:
        apply_triangulation(iid, tri)
    if msg_id:
        db.mesh_remember(msg_id, iid, [{"device": device[:40], "via": "internet"}])
    log_event(f"📱 Signalement citoyen{' (pneu / objet suspect)' if kind == 'suspect' else ''}"
              f"{f' — azimut {az:.0f}°' if az is not None else ''} → incident #{iid}{' (nouveau)' if created else ''}",
              "citizen", iid)
    if created:
        background.add_task(enrich_and_alert, iid, photo_path, "new")
    else:
        inc = db.get_incident(iid)
        broadcast("incident", inc)
        if count == 3 or inc.get("category") in ("non_urgent", "preventive") or tri:
            background.add_task(enrich_and_alert, iid, photo_path, "triangulation" if tri else f"{count} témoins")
    pre = vision.decide(image=v, kind=kind, description=description, reports_count=count)
    return {"incident_id": iid, "merged": not created, "vision": v,
            "triangulation": (db.get_incident(iid) or {}).get("triangulation"),
            "preliminary": {k: pre[k] for k in ("category", "label_fr", "label_ar") if k in pre}
            | ({"awareness_fr": pre["awareness_fr"], "awareness_ar": pre["awareness_ar"]} if pre["category"] == "non_urgent" else {})}


# ------------------------------------------------------------ off-grid mesh relay
class Hop(BaseModel):
    device: str = ""
    via: str = ""          # qr | bluetooth | wifi | lora | sim
    t: float | None = None


class MeshIn(BaseModel):
    msg_id: str
    lat: float
    lon: float
    kind: str = "smoke"
    description: str = ""
    created_at: float | None = None
    hops: list[Hop] = []
    tower_id: str | None = None
    simulated: bool = False


@app.post("/api/mesh/relay")
async def mesh_relay(body: MeshIn, request: Request, background: BackgroundTasks):
    """A report that travelled with no network (phone -> phone -> tower, Store-Carry-Forward)
    and reached a device with internet. The same message can arrive by several carriers:
    msg_id removes duplicates."""
    if rate_limited("mesh:" + client_ip(request), limit=30, window_s=600):
        raise HTTPException(429, "trop de messages")
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,64}", body.msg_id):
        raise HTTPException(400, "msg_id invalide")
    if not in_algeria(body.lat, body.lon):
        raise HTTPException(400, "position hors Algérie")
    known = db.mesh_seen(body.msg_id)
    if known:
        return {"ok": True, "duplicate": True, "incident_id": known}
    hops = [h.model_dump() for h in body.hops[:12]]
    iid, created = attach_or_create(body.lat, body.lon, body.simulated, source="mesh")
    age_min = round((time.time() - body.created_at) / 60, 1) if body.created_at else None
    path = " → ".join(f"{h['device'] or '?'}({h['via']})" for h in hops) or "direct"
    add_report(iid, body.lat, body.lon, kind=body.kind if body.kind in KINDS else "smoke",
               description=(body.description[:300] + f" [relais hors réseau : {path}"
                            + (f", {age_min} min en transit]" if age_min is not None else "]")),
               reporter=(hops[0]["device"] if hops else "mesh")[:64], channel="mesh")
    db.mesh_remember(body.msg_id, iid, hops)
    broadcast("relay", {"incident_id": iid, "hops": hops, "lat": body.lat, "lon": body.lon, "tower_id": body.tower_id})
    log_event(f"📡 Message hors réseau reçu ({len(hops)} saut(s)) → incident #{iid}", "mesh", iid)
    if created:
        background.add_task(enrich_and_alert, iid, None, "new", None, body.tower_id)
    elif (db.get_incident(iid) or {}).get("category") == "non_urgent":
        background.add_task(enrich_and_alert, iid, None, "nouveau témoin hors réseau", None, body.tower_id)
    else:
        broadcast("incident", db.get_incident(iid))
    return {"ok": True, "duplicate": False, "incident_id": iid, "merged": not created}


# ------------------------------------------------------------ Ibo assistant (chatbot)
class AssistantIn(BaseModel):
    text: str
    lang: str = "ar"
    state: dict = {}
    history: list[dict] = []


@app.post("/api/assistant")
async def assistant_endpoint(body: AssistantIn, request: Request):
    if rate_limited("chat:" + client_ip(request), limit=30, window_s=300):
        return {"fallback": True, "reason": "trop de questions"}
    return await assistant.ask(body.text, body.lang, body.state, body.history)


# ------------------------------------------------------------ SMS inbound (offline reports)
SMS_COORDS = re.compile(r"(-?\d{1,2}\.\d{3,})\s*[,;/ ]\s*(-?\d{1,3}\.\d{3,})")
SMS_KIND = re.compile(r"#(?:FW|HU)\s+(smoke|flames|spreading)", re.I)


@app.post("/api/sms/inbound")
async def sms_inbound(request: Request, token: str = ""):
    """Webhook for the Android SMS gateway phone (sms-gate.app "sms:received" event) or any
    gateway posting {"from": ..., "text": ...}."""
    if not SMS_WEBHOOK_TOKEN or not secrets.compare_digest(token, SMS_WEBHOOK_TOKEN):
        raise HTTPException(401, "token invalide")
    body = await request.json()
    payload = body.get("payload", body)
    text = payload.get("message") or payload.get("text") or ""
    sender = str(payload.get("phoneNumber") or payload.get("from") or "")
    m = SMS_COORDS.search(text)
    if not m:
        return {"ok": False, "reason": "pas de coordonnées dans le SMS"}
    lat, lon = float(m.group(1)), float(m.group(2))
    if not in_algeria(lat, lon):
        return {"ok": False, "reason": "position hors Algérie"}
    k = SMS_KIND.search(text)
    kind = k.group(1).lower() if k else "smoke"
    iid, created = attach_or_create(lat, lon, simulated=False, source="sms")
    add_report(iid, lat, lon, kind=kind, description="Signalement par SMS (sans internet)",
               reporter="sms:***" + sender[-4:], channel="sms")
    log_event(f"✉️ SMS citoyen → incident #{iid}", "citizen", iid)
    if created or (db.get_incident(iid) or {}).get("category") == "non_urgent":
        asyncio.create_task(enrich_and_alert(iid, None, "new" if created else "nouveau témoin SMS"))
    else:
        broadcast("incident", db.get_incident(iid))
    return {"ok": True, "incident_id": iid, "merged": not created}


# ------------------------------------------------------------ agency login (RBAC)
class LoginIn(BaseModel):
    username: str
    password: str


@app.get("/api/auth/agencies")
async def agencies():
    return auth.public_roles()


@app.post("/api/auth/login")
async def login(body: LoginIn, request: Request):
    if rate_limited("login:" + client_ip(request), limit=10, window_s=600):
        raise HTTPException(429, "trop de tentatives, attendez 10 minutes")
    if not auth.configured_roles():
        raise HTTPException(503, "Aucun compte d'agence dans server/.env")
    role = auth.login(body.username, body.password)
    if not role:
        await asyncio.sleep(0.5)
        raise HTTPException(401, "identifiant ou mot de passe incorrect")
    log_event(f"🔐 Connexion : {auth.ROLES[role]['name_fr']}", "auth")
    return {"token": auth.make_token(role), "profile": auth.profile(role)}


@app.get("/api/auth/me")
async def me(request: Request):
    return auth.profile(auth.current_role(request))


# ------------------------------------------------------------ command center API (token required)
class StatusIn(BaseModel):
    status: str


class ActionIn(BaseModel):
    action: str
    note: str = ""


class SimIn(BaseModel):
    scenario: str = "citizen"     # citizen | satellite | tower | mesh | barbecue | triangulation | glare | heatwave | suspect | kabylie


class OnIn(BaseModel):
    on: bool = True


class DroneIn(BaseModel):
    kind: str | None = None      # fire | inspection (default: from the incident category)


class MaintIn(BaseModel):
    node: str
    task: str
    due: str = ""


class MaintStatusIn(BaseModel):
    status: str


@app.get("/api/admin/incidents")
async def incidents_admin(request: Request):
    auth.current_role(request)
    return db.list_incidents()


@app.patch("/api/admin/incidents/{incident_id}")
async def set_status(incident_id: int, body: StatusIn, request: Request):
    role = auth.current_role(request)
    if body.status not in auth.ROLES[role]["statuses"]:
        raise HTTPException(403, f"le statut « {body.status} » n'est pas autorisé pour {auth.ROLES[role]['name_fr']}")
    with db.connect() as con:
        cur = con.execute("UPDATE incidents SET status=?, updated_at=? WHERE id=?", (body.status, time.time(), incident_id))
        if cur.rowcount == 0:
            raise HTTPException(404)
        if body.status == "non_urgent":
            con.execute("UPDATE incidents SET category='non_urgent' WHERE id=?", (incident_id,))
    db.log_action(incident_id, role, "status:" + body.status)
    log_event(f"{auth.ROLES[role]['emoji']} {auth.ROLES[role]['short']} : #{incident_id} → {alerts.STATUS_FR.get(body.status)}",
              "action", incident_id)
    inc = db.get_incident(incident_id)
    broadcast("incident", inc)
    return inc


@app.post("/api/admin/incidents/{incident_id}/actions")
async def add_action(incident_id: int, body: ActionIn, request: Request):
    role = auth.current_role(request)
    if body.action not in auth.ROLES[role]["actions"]:
        raise HTTPException(403, "action réservée à une autre agence")
    if not db.get_incident(incident_id):
        raise HTTPException(404)
    db.log_action(incident_id, role, body.action, body.note)
    if body.action == "dispatch_team":
        with db.connect() as con:
            con.execute("UPDATE incidents SET status='en_route', updated_at=? WHERE id=? AND status IN ('new','non_urgent')",
                        (time.time(), incident_id))
    label = auth.ACTION_LABELS[body.action][0]
    log_event(f"{auth.ROLES[role]['emoji']} {auth.ROLES[role]['short']} : {label} (#{incident_id})", "action", incident_id)
    inc = db.get_incident(incident_id)
    broadcast("incident", inc)
    return inc


class RequestIn(BaseModel):
    kind: str
    note: str = ""


class RequestStatusIn(BaseModel):
    status: str


@app.post("/api/admin/incidents/{incident_id}/requests")
async def request_support(incident_id: int, body: RequestIn, request: Request):
    """Inter-agency coordination: the connected agency asks another one for immediate support."""
    role = auth.current_role(request)
    allowed = auth.requests_for(role)
    if body.kind not in allowed:
        raise HTTPException(403, "demande impossible pour votre agence")
    if not db.get_incident(incident_id):
        raise HTTPException(404)
    req = db.add_request(incident_id, role, allowed[body.kind]["to"], body.kind, body.note)
    src, dst = auth.ROLES[role], auth.ROLES[req["to_role"]]
    log_event(f"📣 {src['emoji']} {src['short']} → {dst['emoji']} {dst['short']} : {allowed[body.kind]['fr']} (#{incident_id})",
              "coord", incident_id)
    broadcast("request", req)
    inc = db.get_incident(incident_id)
    broadcast("incident", inc)
    return inc


@app.patch("/api/admin/requests/{rid}")
async def answer_request(rid: int, body: RequestStatusIn, request: Request):
    """Only the agency the request is addressed to can accept, finish or decline it."""
    role = auth.current_role(request)
    req = db.get_request(rid)
    if not req:
        raise HTTPException(404)
    if req["to_role"] != role:
        raise HTTPException(403, "cette demande est adressée à une autre agence")
    if body.status not in ("ack", "done", "declined"):
        raise HTTPException(400, "statut inconnu")
    req = db.set_request_status(rid, body.status)
    label = {"ack": "acceptée", "done": "terminée", "declined": "refusée"}[body.status]
    r = auth.ROLES[role]
    log_event(f"{r['emoji']} {r['short']} : demande « {auth.REQUESTS[req['kind']]['fr']} » {label} (#{req['incident_id']})",
              "coord", req["incident_id"])
    db.log_action(req["incident_id"], role, f"request:{req['kind']}:{body.status}")
    broadcast("request", req)
    broadcast("incident", db.get_incident(req["incident_id"]))
    return req


@app.get("/api/admin/requests")
async def list_requests(request: Request):
    auth.current_role(request)
    return db.list_requests()


def _jitter(lat, lon, scale=20000):
    return lat + (secrets.randbelow(100) - 50) / scale, lon + (secrets.randbelow(100) - 50) / scale


@app.post("/api/admin/simulate")
async def simulate(request: Request, background: BackgroundTasks, body: SimIn | None = None):
    """Demo scenarios for the jury (marked SIMULATION everywhere)."""
    role = auth.current_role(request)
    auth.require(role, "simulate")
    sc = (body.scenario if body else "citizen")

    def heat_nearest(lat, lon):
        """Jury proof of the double check: the nearest tower sees the plume (temperature + CO2 rise)."""
        n = towers.nearest(lat, lon, 1)[0]
        towers.raise_alarm(n["id"])
        log_event(f"🧪 Simulation : panache de fumée devant {n['name_fr']} (température et CO2 en hausse)", "tower")
        broadcast("towers", {"raised": n["id"]})
    if sc == "satellite":
        lat, lon = _jitter(SIM_LAT - 0.01, SIM_LON + 0.02)
        heat_nearest(lat, lon)
        iid = await new_satellite_fire(firesat.demo_points(lat, lon, 45), simulated=True)
        return {"incident_id": iid, "scenario": sc}
    if sc == "tower":
        # v8: Terny relay tower → its alert climbs the mesh hop by hop: Terny → Hafir → Zarifet → Centre PC
        t = towers.get(os.getenv("SIM_TOWER_ID", "T-TERNY")) or towers.get("T-ZARIFET")
        towers.raise_alarm(t["id"])
        broadcast("towers", {"raised": t["id"]})
        return await tower_detect_impl(t, role, background, simulated=True)
    if sc == "mesh":
        lat, lon = _jitter(SIM_LAT + 0.012, SIM_LON - 0.01)
        towers.raise_alarm("T-HAFIR")
        msg = MeshIn(msg_id="sim" + uuid.uuid4().hex[:12], lat=lat, lon=lon, kind="flames",
                     description="Flammes dans la forêt, pas de réseau (simulation)", created_at=time.time() - 240,
                     hops=[Hop(device="téléphone-A", via="sim", t=time.time() - 240),
                           Hop(device="téléphone-B", via="bluetooth", t=time.time() - 120),
                           Hop(device="T-HAFIR", via="lora", t=time.time() - 5)],
                     tower_id="T-HAFIR", simulated=True)
        return await mesh_relay(msg, request, background)
    if sc == "glare":
        t = towers.get("T-HAFIR")
        towers.raise_glare(t["id"])
        broadcast("towers", {"raised": t["id"], "glare": True})
        log_event(f"🧪 Simulation : reflet du soleil sur une bouteille devant {t['name_fr']}", "tower")
        return await tower_detect_impl(t, role, background, simulated=True, dist_km=0.45, kind="hotspot",
                                       what="point chaud / éclat lumineux", group="preventive")
    if sc == "heatwave":
        t = towers.get("T-SEBDOU")
        towers.raise_heatwave(t["id"])
        towers.readings(t)          # applies the misting rule now
        broadcast("towers", {"raised": t["id"], "heatwave": True})
        log_event(f"🧪 Simulation : canicule à {t['name_fr']} (43 °C, HR 14 %) → brumisation préventive automatique",
                  "tower")
        return {"incident_id": None, "scenario": sc, "tower": t["id"]}
    if sc == "suspect":
        lat, lon = _jitter(34.835, -1.372)
        iid, created = attach_or_create(lat, lon, simulated=True, source="citizen", group="preventive")
        add_report(iid, lat, lon, kind="suspect", reporter="simulation",
                   description="Pile de pneus abandonnés au bord de la piste forestière de Zarifet (simulation)")
        log_event(f"🧪 Simulation : pneus suspects signalés → incident #{iid}", "citizen", iid)
        background.add_task(enrich_and_alert, iid, None, "new")
        return {"incident_id": iid, "scenario": sc}
    if sc == "triangulation":
        flat, flon = _jitter(SIM_LAT - 0.004, SIM_LON - 0.012)
        heat_nearest(flat, flon)
        observers = [("témoin à Terny", 34.797, -1.364), ("témoin à Beni Mester", 34.870, -1.420)]
        iid = None
        for i, (who, olat, olon) in enumerate(observers):
            az = (geo.bearing_deg(olat, olon, flat, flon) + (secrets.randbelow(31) - 15) / 10) % 360
            iid, created, tri = attach_by_bearing(olat, olon, az, simulated=True)
            inc0 = db.get_incident(iid)
            add_report(iid, inc0["lat"], inc0["lon"], kind="smoke", reporter="simulation", azimuth=az, obs_lat=olat,
                       obs_lon=olon, azimuth_src="sensor",
                       description=f"Fumée au loin vue par un {who}, boussole {az:.0f}° (simulation)")
            log_event(f"🧭 Simulation : {who} vise la fumée à {az:.0f}° → incident #{iid}", "citizen", iid)
            if tri:
                apply_triangulation(iid, tri)
        t = towers.get("T-HAFIR")
        az = geo.bearing_deg(t["lat"], t["lon"], flat, flon)
        inc0 = db.get_incident(iid)
        obs = bearing_obs(inc0) + [{"lat": t["lat"], "lon": t["lon"], "az": az}]
        add_report(iid, inc0["lat"], inc0["lon"], kind="smoke", channel="tower", reporter=t["id"], azimuth=az,
                   obs_lat=t["lat"], obs_lon=t["lon"], azimuth_src="tower",
                   description=f"Caméra de {t['name_fr']} : fumée à l'azimut {az:.0f}° (simulation)")
        tri = geo.triangulate(obs)
        if tri:
            apply_triangulation(iid, tri)
        background.add_task(enrich_and_alert, iid, None, "triangulation", None, t["id"])
        return {"incident_id": iid, "scenario": sc}
    if sc == "kabylie":
        # fire in the Yakouren forest (Tizi Ouzou): uses the 4-wilaya archive for context and dispatch
        lat, lon = _jitter(36.733, 4.435)
        iid, created = attach_or_create(lat, lon, simulated=True, source="citizen")
        v = {"class": "wildfire", "engine": "simulation", "confidence": 0.88,
             "features": {"fire_ratio": 0.08, "smoke_ratio": 0.32, "fire_cells_4x4": 5, "green_ratio": 0.35},
             "label_fr": vision.LABELS["wildfire"][0], "label_ar": vision.LABELS["wildfire"][1]}
        add_report(iid, lat, lon, kind="smoke", ai_label="fumee", ai_score=0.9, reporter="simulation", vision_result=v,
                   description="Fumée au-dessus de la forêt de Yakouren, Tizi Ouzou (simulation)")
        log_event(f"🧪 Simulation : feu à Yakouren (Tizi Ouzou) #{iid} — couches SIG 4 wilayas", "citizen", iid)
        if created:
            background.add_task(enrich_and_alert, iid, None, "new")
        return {"incident_id": iid, "scenario": sc}
    if sc == "barbecue":
        lat, lon = _jitter(SIM_BBQ_LAT, SIM_BBQ_LON)
        iid, created = attach_or_create(lat, lon, simulated=True, source="citizen")
        v = {"class": "controlled_small", "engine": "simulation", "confidence": 0.8,
             "features": {"fire_ratio": 0.012, "smoke_ratio": 0.04, "fire_cells_4x4": 1, "green_ratio": 0.05},
             "label_fr": vision.LABELS["controlled_small"][0], "label_ar": vision.LABELS["controlled_small"][1]}
        add_report(iid, lat, lon, kind="smoke", channel="online", reporter="simulation", vision_result=v,
                   description="Barbecue familial dans un jardin, petit feu de charbon (simulation)")
        background.add_task(enrich_and_alert, iid, None, "new")
        return {"incident_id": iid, "scenario": sc}
    lat, lon = _jitter(SIM_LAT, SIM_LON)
    heat_nearest(lat, lon)
    iid, created = attach_or_create(lat, lon, simulated=True, source="citizen")
    v = {"class": "wildfire", "engine": "simulation", "confidence": 0.9,
         "features": {"fire_ratio": 0.09, "smoke_ratio": 0.35, "fire_cells_4x4": 6, "green_ratio": 0.3},
         "label_fr": vision.LABELS["wildfire"][0], "label_ar": vision.LABELS["wildfire"][1]}
    add_report(iid, lat, lon, kind="smoke", ai_label="fumee", ai_score=0.92, reporter="simulation", vision_result=v,
               description="Fumée épaisse au-dessus de la forêt de pins (simulation)")
    log_event(f"🧪 Simulation : feu citoyen #{iid}", "citizen", iid)
    if created:
        background.add_task(enrich_and_alert, iid, None, "new")
    return {"incident_id": iid, "scenario": sc}


async def tower_detect_impl(t: dict, role: str, background: BackgroundTasks, simulated: bool,
                            dist_km: float | None = None, kind: str = "smoke", what: str = "fumée",
                            group: str = "fire") -> dict:
    """A tower sensor sees smoke / a hot spot. Sensor-confirmed plume = close to the tower (0.1-0.4 km),
    camera detection = further (1.5-4 km). The azimuth is kept for triangulation."""
    bearing = secrets.randbelow(360)
    dist = dist_km if dist_km is not None else 0.12 + secrets.randbelow(25) / 100
    lat, lon = geo.offset(t["lat"], t["lon"], dist, bearing)
    iid, created = attach_or_create(lat, lon, simulated=simulated, source="tower", group=group)
    sensor = t["sensors"][0]
    add_report(iid, lat, lon, kind=kind, channel="tower", reporter=t["id"], azimuth=bearing, obs_lat=t["lat"],
               obs_lon=t["lon"], azimuth_src="tower",
               description=f"Capteur {sensor} de {t['name_fr']} : {what} à {dist:.2f} km, azimut {bearing}°"
                           + (" (simulation)" if simulated else ""))
    log_event(f"🗼 {t['name_fr']} : détection capteur → incident #{iid}", "tower", iid)
    background.add_task(enrich_and_alert, iid, None, "new" if created else "tour de guet", None, t["id"])
    return {"incident_id": iid, "scenario": "tower", "tower": t["id"]}


@app.post("/api/admin/towers/{tower_id}/detect")
async def tower_detect(tower_id: str, request: Request, background: BackgroundTasks):
    role = auth.current_role(request)
    auth.require(role, "tower_ops")
    t = towers.get(tower_id)
    if not t:
        raise HTTPException(404, "tour inconnue")
    towers.raise_alarm(t["id"])
    broadcast("towers", {"raised": t["id"]})
    return await tower_detect_impl(t, role, background, simulated=True)


@app.get("/api/admin/towers/status")
async def tower_status(request: Request):
    """Live sensor readings of every tower (simulated unless real boxes post their values)."""
    auth.current_role(request)
    return towers.all_readings()


@app.get("/api/admin/towers/links")
async def tower_links(request: Request):
    """Radio budget of each tower toward the command center (for the network map)."""
    auth.current_role(request)
    return [{"tower": t["id"], **towers.uplink_path(t)} for t in towers.TOWERS]


# ------------------------------------------------------------ tower actuators (misting / suppression)
def _tower_or_404(tower_id: str) -> dict:
    t = towers.get(tower_id)
    if not t:
        raise HTTPException(404, "tour inconnue")
    return t


@app.post("/api/admin/towers/{tower_id}/misting")
async def tower_misting(tower_id: str, body: OnIn, request: Request):
    role = auth.current_role(request)
    auth.require(role, "misting")
    t = _tower_or_404(tower_id)
    towers.set_misting(t["id"], body.on, "manual", auth.ROLES[role]["short"])
    log_event(f"💧 {auth.ROLES[role]['short']} : brumisation préventive {'activée' if body.on else 'arrêtée'} "
              f"à {t['name_fr']} (simulé)", "tower")
    broadcast("towers", {"tower": t["id"]})
    return towers.readings(t)


@app.post("/api/admin/towers/{tower_id}/suppression")
async def tower_suppression(tower_id: str, request: Request):
    role = auth.current_role(request)
    auth.require(role, "suppression")
    t = _tower_or_404(tower_id)
    towers.trigger_suppression(t["id"], "manual", auth.ROLES[role]["short"])
    log_event(f"💦 {auth.ROLES[role]['short']} : vannes d'extinction ouvertes à {t['name_fr']} (simulé)", "tower")
    broadcast("towers", {"tower": t["id"]})
    return towers.readings(t)


@app.post("/api/admin/towers/{tower_id}/refill")
async def tower_refill(tower_id: str, request: Request):
    role = auth.current_role(request)
    auth.require(role, "misting")
    t = _tower_or_404(tower_id)
    towers.refill(t["id"])
    log_event(f"🚛 {auth.ROLES[role]['short']} : réservoir de {t['name_fr']} rempli (simulé)", "tower")
    broadcast("towers", {"tower": t["id"]})
    return towers.readings(t)


# ------------------------------------------------------------ Drone-in-a-Box (simulated drones)
def _busy_bases() -> set[str]:
    return {m["base"]["id"] for m in db.list_drones(6) if drones.state(m)["phase"] != "done"}


def launch_drone(inc: dict, kind: str, by: str, origin: str) -> dict:
    m = drones.plan(inc, kind, by, _busy_bases(), origin)
    m["id"] = db.save_drone(m)
    st = drones.state(m)
    eta = st["eta_s"]
    log_event(f"🚁 {m['base']['name_fr']} : décollage ({'mission extinction' if kind == 'fire' else 'mission inspection'}) "
              f"vers #{inc['id']} — {m['dist_km']} km à {m['speed_kmh']:.0f} km/h, arrivée en {eta // 60} min {eta % 60:02d} s"
              f"{' (accéléré ×%g pour la démo)' % m['speedup'] if m['speedup'] > 1 else ''} — drone simulé", "drone", inc["id"])
    broadcast("drone", st)
    return st


async def drone_watcher() -> None:
    """Announces each phase change and streams the drone positions to the dashboards (1 Hz)."""
    msgs = {"transit": "🚁 Phase 2 : box ouverte, décollage automatique",
            "drop": "🧯 Phase 3 : arrivée sur le foyer, largage des capsules extinctrices",
            "stream": "📹 Phase 4 : le drone remonte, vidéo en direct pour PC et Forêts (flux simulé)",
            "done": "🔋 Mission terminée : retour à la base et recharge"}
    while True:
        try:
            if subscribers:
                for m in db.list_drones(6):
                    st = drones.state(m)
                    if st["phase"] != m.get("phase_seen"):
                        m["phase_seen"] = st["phase"]
                        if st["phase"] == "stream":
                            m["capsules_used"] = m["capsules"]
                        db.save_drone(m)
                        extra = f" ({m['capsules']} capsules × {m['capsule_kg']} kg)" if st["phase"] == "drop" and m["capsules"] else ""
                        log_event(f"{msgs.get(st['phase'], st['phase'])}{extra} — #{m['incident_id']}", "drone",
                                  m["incident_id"])
                        broadcast("incident", db.get_incident(m["incident_id"]))
                    if st["phase"] != "done" or time.time() - m["created_at"] < 600:
                        broadcast("drone", st)
        except Exception as ex:  # keep the loop alive
            print("drone_watcher:", ex)
        await asyncio.sleep(1)


@app.get("/api/admin/drones")
async def drones_list(request: Request):
    auth.current_role(request)
    return {"bases": drones.BASES, "missions": [drones.state(m) for m in db.list_drones(24)],
            "speed_kmh": drones.DRONE_KMH, "simulated": True}


@app.post("/api/admin/incidents/{incident_id}/drone")
async def drone_dispatch(incident_id: int, request: Request, body: DroneIn | None = None):
    role = auth.current_role(request)
    auth.require(role, "drone_ops")
    inc = db.get_incident(incident_id)
    if not inc:
        raise HTTPException(404)
    kind = (body.kind if body and body.kind in ("fire", "inspection") else None) or (
        "inspection" if inc.get("category") in ("preventive", "non_urgent") else "fire")
    try:
        st = launch_drone(inc, kind, auth.ROLES[role]["short"], "manuel")
    except ValueError as ex:
        raise HTTPException(409, str(ex))
    db.log_action(incident_id, role, f"drone:{kind}")
    broadcast("incident", db.get_incident(incident_id))
    return st


@app.post("/api/admin/drones/{mid}/recall")
async def drone_recall(mid: int, request: Request):
    role = auth.current_role(request)
    auth.require(role, "drone_ops")
    m = next((x for x in db.list_drones(48) if x["id"] == mid), None)
    if not m:
        raise HTTPException(404)
    m["recalled"] = time.time()
    db.save_drone(m)
    log_event(f"🚁 {auth.ROLES[role]['short']} : drone de {m['base']['name_fr']} rappelé à la base", "drone", m["incident_id"])
    st = drones.state(m)
    broadcast("drone", st)
    return st


# ------------------------------------------------------------ IoT health + predictive maintenance
@app.get("/api/admin/health")
async def admin_health(request: Request, refresh: bool = False):
    """Full auto-diagnostic (checks + tower heartbeats + signed frame). refresh=1 runs it now."""
    auth.current_role(request)
    h = selfdiag.last()
    if refresh or not h:
        h = await asyncio.to_thread(selfdiag.run, health_ctx())
        broadcast("health", {k: h[k] for k in ("seq", "ts", "status", "score", "frame", "signature", "history")})
    return h


@app.get("/api/admin/towers/{tower_id}/chain")
async def tower_chain(tower_id: str, request: Request, notify: bool = False):
    """LoRa relay test from one tower to the command center, hop by hop (simulated radios)."""
    auth.current_role(request)
    t = _tower_or_404(tower_id)
    ch = towers.relay_chain(t)
    if notify:
        emit_lora(ch)
    return ch


@app.get("/api/admin/iot")
async def iot_overview(request: Request):
    auth.current_role(request)
    return {**iot_maintenance.overview(), "maintenance": db.list_maintenance()}


@app.post("/api/admin/iot/maintenance")
async def iot_schedule(body: MaintIn, request: Request):
    role = auth.current_role(request)
    auth.require(role, "iot")
    if not towers.get(body.node):
        raise HTTPException(404, "nœud inconnu")
    task = db.add_maintenance(body.node, body.task, body.due, role)
    log_event(f"🛠️ {auth.ROLES[role]['short']} : maintenance planifiée sur {body.node} — {body.task} ({body.due or 'dès que possible'})",
              "info")
    return task


@app.patch("/api/admin/iot/maintenance/{mid}")
async def iot_maintenance_status(mid: int, body: MaintStatusIn, request: Request):
    role = auth.current_role(request)
    auth.require(role, "iot")
    if body.status not in ("planned", "done"):
        raise HTTPException(400, "statut inconnu")
    db.set_maintenance_status(mid, body.status)
    return {"ok": True}


# ------------------------------------------------------------ post-fire report data
@app.get("/api/admin/incidents/{incident_id}/postfire")
async def postfire(incident_id: int, request: Request):
    auth.current_role(request)
    inc = db.get_incident(incident_id)
    if not inc:
        raise HTTPException(404)
    tw = towers.actuator_history()
    near = [t["id"] for t in towers.TOWERS if geo.haversine_km(inc["lat"], inc["lon"], t["lat"], t["lon"]) <= 15]
    ero = gis_manager.erosion(inc["lat"], inc["lon"], True) \
        if gis_manager.available() and gis_manager.covered(inc["lat"], inc["lon"]) else {"available": False}
    return {"incident": inc, "timeline": db.get_timeline(incident_id), "erosion": ero,
            "drones": [drones.state({**m}) for m in inc.get("drones") or []],
            "towers": {k: v for k, v in tw.items() if k in near},
            "sensors_now": [towers.readings(towers.get(k)) for k in near]}


@app.get("/api/admin/photo/{name}")
async def photo(name: str, request: Request, token: str = ""):
    role = auth.current_role(request, token)
    auth.require(role, "view_photos")
    p = (PHOTOS / name).resolve()
    if p.parent != PHOTOS.resolve() or not p.exists():
        raise HTTPException(404)
    return FileResponse(p)


@app.get("/api/admin/events")
async def events(request: Request, token: str = ""):
    auth.current_role(request, token)
    q: asyncio.Queue = asyncio.Queue(maxsize=200)
    subscribers.add(q)

    async def stream():
        try:
            yield "event: hello\ndata: {}\n\n"
            while True:
                try:
                    yield await asyncio.wait_for(q.get(), timeout=20)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            subscribers.discard(q)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


@app.exception_handler(HTTPException)
async def http_error(_req, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


# ------------------------------------------------------------ static web app (last)
app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
