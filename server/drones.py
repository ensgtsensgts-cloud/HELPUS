"""Drone-in-a-Box missions (SIMULATED drones, real geometry and timing).

Concept: a protected charging box on each watchtower (or at a forest station) holds a drone.
When a fire is confirmed (tower sensors, triangulated bearings, satellite...), the box opens and
the drone flies by itself to the GPS point, drops fire-extinguishing capsules / balls (they burst
in contact with flames and release a retardant powder), then climbs and streams video to the
Protection Civile and Forêts command rooms.

4 phases (shown live on the dashboard):
  1. detection   tower / bearings compute the GPS point, take-off order sent       (DETECT_S)
  2. transit     box opening + take-off (BOX_S), then flight at DRONE_KMH to the target
  3. drop        capsules released over the hot spot                              (DROP_S)
  4. stream      the drone climbs and streams (simulated feed) until the battery limit

No real drone is connected in this prototype: positions, times and the video feed are simulated
and labelled so. For a jury demo the clock of SIMULATED incidents can be accelerated
(DRONE_DEMO_SPEEDUP, default x10, shown on screen).
"""
import os
import time

import geo
import towers

DRONE_KMH = float(os.getenv("DRONE_KMH", "70"))
DETECT_S = 4.0
BOX_S = 20.0                        # box roof opening + motors + GPS lock
DROP_S = 30.0
ENDURANCE_MIN = float(os.getenv("DRONE_ENDURANCE_MIN", "35"))
CAPSULES = int(os.getenv("DRONE_CAPSULES", "6"))
CAPSULE_KG = 1.3
DEMO_SPEEDUP = max(1.0, float(os.getenv("DRONE_DEMO_SPEEDUP", "10")))
MAX_RANGE_KM = float(os.getenv("DRONE_MAX_RANGE_KM", "15"))

# one Drone-in-a-Box per tower (demo positions = tower positions) + one at the forest station of Tlemcen
BASES = [{"id": "D-" + t["id"][2:], "name_fr": f"Drone-in-a-Box — {t['name_fr'].replace('Tour de guet ', '')}",
          "lat": t["lat"], "lon": t["lon"], "tower": t["id"]} for t in towers.TOWERS]
BASES.append({"id": "D-CF-TLEMCEN", "name_fr": "Drone-in-a-Box — Conservation des Forêts (Tlemcen)",
              "lat": 34.8780, "lon": -1.3290, "tower": None})

PHASES = [("detection", "1. Détection et triangulation", "١. الرصد والتثليث"),
          ("transit", "2. Décollage automatique et vol", "٢. الإقلاع الآلي والطيران"),
          ("drop", "3. Largage des capsules extinctrices", "٣. إسقاط كبسولات الإطفاء"),
          ("stream", "4. Vidéo en direct", "٤. البث المباشر"),
          ("done", "Retour à la base", "العودة إلى القاعدة")]


def nearest_base(lat: float, lon: float, busy: set[str]) -> tuple[dict, float] | None:
    best = None
    for b in BASES:
        if b["id"] in busy:
            continue
        d = geo.haversine_km(lat, lon, b["lat"], b["lon"])
        if best is None or d < best[1]:
            best = (b, d)
    return best


def plan(incident: dict, kind: str, by: str, busy: set[str], origin: str) -> dict:
    """Mission schedule (seconds from creation, in mission time)."""
    lat, lon = incident["lat"], incident["lon"]
    nb = nearest_base(lat, lon, busy)
    if not nb:
        raise ValueError("aucun drone disponible")
    base, km = nb
    if km > MAX_RANGE_KM:
        raise ValueError(f"base la plus proche à {km:.1f} km : hors du rayon d'action du drone ({MAX_RANGE_KM:.0f} km)")
    flight_s = km / DRONE_KMH * 3600
    t_detect = DETECT_S
    t_arrive = t_detect + BOX_S + flight_s
    t_drop_end = t_arrive + (DROP_S if kind == "fire" else 10)
    t_end = min(ENDURANCE_MIN * 60 - flight_s, t_drop_end + 20 * 60)
    speed = DEMO_SPEEDUP if incident.get("simulated") else 1.0
    return {"incident_id": incident["id"], "kind": kind, "by": by, "origin": origin, "simulated": True,
            "created_at": time.time(), "speedup": speed, "base": base, "target": {"lat": lat, "lon": lon},
            "dist_km": round(km, 2), "speed_kmh": DRONE_KMH, "eta_s": round(t_arrive),
            "schedule": {"detection": 0, "transit": t_detect, "arrive": t_arrive, "drop_end": t_drop_end,
                         "end": max(t_end, t_drop_end + 60)},
            "capsules": CAPSULES if kind == "fire" else 0, "capsule_kg": CAPSULE_KG,
            "under_5_min": t_arrive <= 300, "recalled": None, "phase_seen": "detection"}


def state(m: dict, now: float | None = None) -> dict:
    """Phase, position and countdown of a mission, computed from its schedule."""
    now = now or time.time()
    sc = m["schedule"]
    t = (now - m["created_at"]) * m.get("speedup", 1)
    if m.get("recalled"):
        t = max(t, sc["end"])
    b, tg = m["base"], m["target"]
    if t < sc["transit"]:
        phase, frac = "detection", 0.0
    elif t < sc["arrive"]:
        phase = "transit"
        fly = sc["arrive"] - sc["transit"] - BOX_S
        frac = 0.0 if t < sc["transit"] + BOX_S else min(1.0, (t - sc["transit"] - BOX_S) / max(fly, 1))
    elif t < sc["drop_end"]:
        phase, frac = "drop", 1.0
    elif t < sc["end"]:
        phase, frac = ("stream" if m["kind"] == "fire" else "stream"), 1.0
    else:
        phase, frac = "done", 0.0
    lat = b["lat"] + (tg["lat"] - b["lat"]) * frac
    lon = b["lon"] + (tg["lon"] - b["lon"]) * frac
    dropped = 0
    if m["capsules"]:
        if phase == "drop":
            dropped = min(m["capsules"], int((t - sc["arrive"]) / (DROP_S / m["capsules"])) + 1)
        elif phase in ("stream", "done"):
            dropped = m["capsules"]
    alt = 0 if phase == "detection" or (phase == "transit" and frac == 0) else (25 if phase == "drop" else 120)
    batt = max(5, round(100 - (min(t, sc["end"]) - sc["transit"]) / (ENDURANCE_MIN * 60) * 100)) if t > sc["transit"] else 100
    labels = {p[0]: (p[1], p[2]) for p in PHASES}
    return {**m, "phase": phase, "phase_fr": labels[phase][0], "phase_ar": labels[phase][1],
            "pos": {"lat": round(lat, 5), "lon": round(lon, 5)}, "alt_m": alt, "battery_pct": batt,
            "eta_left_s": max(0, round((sc["arrive"] - t) / m.get("speedup", 1))) if phase in ("detection", "transit") else 0,
            "eta_left_mission_s": max(0, round(sc["arrive"] - t)) if phase in ("detection", "transit") else 0,
            "capsules_dropped": dropped, "mission_t": round(t)}
