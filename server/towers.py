"""Watchtower network + simulated LoRa / satellite uplink + multi-sensor fusion.

Real system (roadmap): each forest watchtower has a solar-powered ESP32 + LoRa 433 MHz (SX1278/RFM95; 868 MHz possible via LORA_FREQ_MHZ)
module (and optionally an AI camera / thermal sensor). A phone with no network reaches the
nearest tower (Bluetooth to the tower's relay box, or through other phones), the tower signs
the alert and sends it to the command center over LoRa, hop by hop through other towers,
or by satellite (Iridium-type short burst data) when no LoRa path exists.

Multi-sensor fusion (anti false alarm): each tower box reads
  - BME280 (ambient air temperature / humidity) and MLX90614 (infrared surface temperature, °C),
  - MH-Z19B (CO2, ppm): open air ~420 ppm, a combustion plume pushes it above 1000 ppm,
  - its LoRa module (RSSI of the last packet received by the gateway, ACK of the gateway).
  - HB100 microwave Doppler radar (10.525 GHz): the turbulence of a flame / hot smoke column
    moves the air and the particles, which shifts the reflected wave (Doppler). Unlike the camera it
    is not blinded by smoke; it only says "something moves/boils here", it does not see heat.
A detection is "physically confirmed" when the temperature is abnormal AND CO2 > 1000 ppm
(3/3 when the radar also sees turbulence). Solar-glare filter: a hot spot / flash with normal CO2
and a quiet radar is a reflection on glass or a mirror, not a fire -> preventive alert, no fire alarm.

Active response (simulated actuators): preventive misting when air > 40 °C and humidity < 20 %,
automatic first suppression (valves of the water curtain around the tower) in < 1 s when 3/3 sensors
confirm a fire. A water tank level is tracked for both.
Without the hardware, readings are SIMULATED (realistic baseline + noise) and marked so; the jury
simulation raises temperature and CO2 on the nearest tower.

Here the radio part is SIMULATED with the real physics: free-space path loss at the LoRa frequency,
a vegetation/terrain margin, LoRa receiver sensitivity per spreading factor, and the exact
LoRa time-on-air formula (Semtech AN1200.13). The certificate is a real HMAC signature.
"""
import hashlib
import hmac
import json
import math
import os
import time
from pathlib import Path

import geo

DATA = json.loads((Path(__file__).parent / "data_static" / "towers.json").read_text(encoding="utf-8"))
TOWERS: list[dict] = DATA["towers"]
GATEWAY: dict = DATA["gateway"]

# SX1278 / RFM98 modules = 433 MHz band ; RFM95W / SX1276 = 868 MHz band. Set LORA_FREQ_MHZ to match the modules.
FREQ_MHZ = float(os.getenv("LORA_FREQ_MHZ", "433"))
LORA_MODULE = os.getenv("LORA_MODULE", "SX1278 / RFM95 (LoRa)")
TX_DBM = float(os.getenv("LORA_TX_DBM", "14"))          # 14 dBm (25 mW): conservative ISM power
TERRAIN_LOSS_DB = float(os.getenv("LORA_TERRAIN_DB", "18"))  # forest + relief margin
BW_HZ = 125_000
# receiver sensitivity (dBm) at 125 kHz, Semtech SX1276 datasheet
SENSITIVITY = {7: -123, 8: -126, 9: -129, 10: -132, 11: -134.5, 12: -137}
LINK_MARGIN_DB = 6
MAX_LORA_KM = float(os.getenv("LORA_MAX_KM", "25"))     # beyond this, earth curvature/relief: no direct link
PHONE_REACH_KM = float(os.getenv("TOWER_PHONE_REACH_KM", "15"))
_SECRET = (os.getenv("SECRET_KEY") or "helpus-demo-secret").encode()


def public_list() -> dict:
    return {"gateway": GATEWAY, "towers": TOWERS, "note": DATA.get("_note", ""), "simulated_radio": True}


def get(tower_id: str) -> dict | None:
    return next((t for t in TOWERS if t["id"] == tower_id), None)


def nearest(lat: float, lon: float, n: int = 3) -> list[dict]:
    out = []
    for t in TOWERS:
        d = geo.haversine_km(lat, lon, t["lat"], t["lon"])
        out.append({**t, "dist_km": round(d, 2), "bearing": round(geo.bearing_deg(lat, lon, t["lat"], t["lon"])),
                    "in_reach": d <= PHONE_REACH_KM})
    out.sort(key=lambda x: x["dist_km"])
    return out[:n]


# ------------------------------------------------------------------ LoRa physics
def fspl_db(d_km: float, f_mhz: float = FREQ_MHZ) -> float:
    d_km = max(d_km, 0.01)
    return 20 * math.log10(d_km) + 20 * math.log10(f_mhz) + 32.44


def time_on_air_ms(payload_bytes: int, sf: int, bw_hz: int = BW_HZ, cr: int = 1, preamble: int = 8) -> float:
    """LoRa time on air (explicit header, CRC on, low data rate optimisation for SF11/12)."""
    t_sym = (2 ** sf) / bw_hz
    de = 1 if sf >= 11 else 0
    n = 8 + max(math.ceil((8 * payload_bytes - 4 * sf + 28 + 16) / (4 * (sf - 2 * de))) * (cr + 4), 0)
    return round(((preamble + 4.25) + n) * t_sym * 1000, 1)


def link(a: dict, b: dict, payload_bytes: int = 48) -> dict:
    d = geo.haversine_km(a["lat"], a["lon"], b["lat"], b["lon"])
    rssi = TX_DBM + a.get("antenna_dbi", 2) + b.get("antenna_dbi", 2) - fspl_db(d) - TERRAIN_LOSS_DB
    sf = next((s for s in sorted(SENSITIVITY) if rssi - SENSITIVITY[s] >= LINK_MARGIN_DB), None)
    ok = sf is not None and d <= MAX_LORA_KM
    return {"from": a.get("id"), "to": b.get("id"), "km": round(d, 2), "rssi_dbm": round(rssi, 1),
            "sf": sf if ok else None, "airtime_ms": time_on_air_ms(payload_bytes, sf) if ok else None,
            "snr_margin_db": round(rssi - SENSITIVITY[sf], 1) if ok else None, "ok": ok}


def uplink_path(tower: dict) -> dict:
    """Best path tower → command center: direct LoRa, 2 hops through another tower, else satellite."""
    direct = link(tower, GATEWAY)
    if direct["ok"]:
        return {"medium": "lora", "hops": [direct], "latency_s": round(direct["airtime_ms"] / 1000 + 0.3, 2)}
    best = None
    for mid in TOWERS:
        if mid["id"] == tower["id"]:
            continue
        a, b = link(tower, mid), link(mid, GATEWAY)
        if a["ok"] and b["ok"]:
            lat_s = (a["airtime_ms"] + b["airtime_ms"]) / 1000 + 0.8
            if not best or lat_s < best["latency_s"]:
                best = {"medium": "lora", "hops": [a, b], "latency_s": round(lat_s, 2)}
    if best:
        return best
    return {"medium": "satellite", "hops": [{"from": tower["id"], "to": "IRIDIUM-SBD", "ok": True,
                                             "note": "message court (≤ 340 octets) par satellite"}],
            "latency_s": 25.0}


ACK_BYTES = 12


def relay_chain(tower: dict, payload_bytes: int = 48) -> dict:
    """Tower-to-tower LoRa relay (store-and-forward mesh) towards the command-center gateway.
    Widest path: maximises the weakest SNR margin, so a weak direct link is replaced by sturdier hops
    through other towers. Each hop: RSSI, SNR margin, SF, airtime, ACK (12-byte frame) and retries
    (1 retry when the margin is under 8 dB). Physics is real (link budget); the radios are simulated."""
    nodes = {t["id"]: t for t in TOWERS}
    nodes[GATEWAY["id"]] = GATEWAY
    best = {tower["id"]: (1e9, [])}        # node -> (weakest margin on the path, hops)
    todo = [tower["id"]]
    while todo:
        todo.sort(key=lambda n: -best[n][0])
        cur = todo.pop(0)
        if cur == GATEWAY["id"]:
            continue
        for nid, node in nodes.items():
            if nid == cur or any(h["from"] == nid for h in best[cur][1]) or nid == tower["id"]:
                continue
            ln = link(nodes[cur], node, payload_bytes)
            if not ln["ok"]:
                continue
            m = min(best[cur][0], ln["snr_margin_db"])
            if nid not in best or m > best[nid][0] + 0.5 or (abs(m - best[nid][0]) <= 0.5 and len(best[cur][1]) + 1 < len(best[nid][1])):
                best[nid] = (m, best[cur][1] + [ln])
                if nid not in todo:
                    todo.append(nid)
    if GATEWAY["id"] not in best:
        return {"ok": False, "medium": "satellite", "hops": [], "note": "aucune chaîne LoRa : bascule satellite"}
    hops, t_ms = [], 0.0
    # SNR: noise floor -117 dBm (125 kHz, NF 6 dB); SX127x reports saturate near +10 dB
    for ln in best[GATEWAY["id"]][1]:
        a, b = nodes[ln["from"]], nodes[ln["to"]]
        retries = 1 if ln["snr_margin_db"] < 8 else 0
        ack_ms = time_on_air_ms(ACK_BYTES, ln["sf"])
        hop_ms = (ln["airtime_ms"] + ack_ms) * (1 + retries) + 120       # + processing / listen-before-talk
        t_ms += hop_ms
        hops.append({**ln, "from_name": a.get("name_fr", a["id"]), "to_name": b.get("name_fr", b["id"]),
                     "from_lat": a["lat"], "from_lon": a["lon"], "to_lat": b["lat"], "to_lon": b["lon"],
                     "snr_db": round(min(10.0, ln["rssi_dbm"] + 117), 1), "ack": True, "ack_ms": ack_ms, "retries": retries,
                     "hop_ms": round(hop_ms), "t_ms": round(t_ms)})
    return {"ok": True, "medium": "lora", "hops": hops, "total_ms": round(t_ms),
            "weakest_margin_db": round(best[GATEWAY["id"]][0], 1), "freq_mhz": FREQ_MHZ, "simulated": True}


def certify(tower: dict, incident_id: int, lat: float, lon: float, origin: str) -> dict:
    """Signed record of the tower relay, attached to the incident and to the alert text."""
    ts = int(time.time())
    msg = f"{tower['id']}|{incident_id}|{lat:.5f}|{lon:.5f}|{ts}|{origin}"
    sig = hmac.new(_SECRET, msg.encode(), hashlib.sha256).hexdigest()
    path = uplink_path(tower)
    phone_leg = None
    if origin in ("citizen", "mesh", "sms"):
        phone_leg = link({"id": "PHONE", "lat": lat, "lon": lon, "antenna_dbi": 2}, tower, payload_bytes=40)
    return {
        "cert_id": f"HU-{tower['id'][2:]}-{sig[:10].upper()}",
        "signature": sig, "signed": msg, "algo": "HMAC-SHA256",
        "tower": {k: tower[k] for k in ("id", "name_fr", "name_ar", "lat", "lon")},
        "dist_km": round(geo.haversine_km(lat, lon, tower["lat"], tower["lon"]), 2),
        "origin": origin, "phone_leg": phone_leg, "uplink": path, "chain": relay_chain(tower), "ts": ts, "simulated": True,
    }


def verify(relay: dict) -> bool:
    if not relay or "signed" not in relay:
        return False
    good = hmac.new(_SECRET, relay["signed"].encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(good, relay.get("signature", ""))


# ------------------------------------------------------------------ multi-sensor fusion (simulated hardware)
import random  # noqa: E402

CO2_ALARM_PPM = float(os.getenv("CO2_ALARM_PPM", "1000"))
IR_ALARM_C = float(os.getenv("IR_ALARM_C", "60"))
AMBIENT_RISE_C = float(os.getenv("AMBIENT_RISE_C", "8"))
ALARM_DECAY_S = 900          # a simulated plume fades in 15 minutes
_alarm: dict[str, float] = {}          # tower id -> time the plume started
_rng = random.Random()


def raise_alarm(tower_id: str) -> None:
    """Jury simulation: smoke plume in front of this tower (temperature and CO2 go up)."""
    _alarm[tower_id] = time.time()
    _glare.pop(tower_id, None)


def _plume(tower_id: str) -> float:
    """0..1 intensity of the simulated plume (rises in 20 s, fades over ALARM_DECAY_S)."""
    t0 = _alarm.get(tower_id)
    if not t0:
        return 0.0
    dt = time.time() - t0
    if dt > ALARM_DECAY_S:
        _alarm.pop(tower_id, None)
        return 0.0
    return min(1.0, dt / 8 + 0.6) * (1 - dt / ALARM_DECAY_S) ** 0.5


# ------------------------------------------------------------------ HB100 radar, glare filter, misting, suppression
RADAR_ALARM = float(os.getenv("RADAR_ALARM_INDEX", "0.45"))   # turbulence index 0..1
MIST_AIR_C = float(os.getenv("MIST_AIR_C", "40"))
MIST_RH_PCT = float(os.getenv("MIST_RH_PCT", "20"))
TANK_L = float(os.getenv("TOWER_TANK_L", "3000"))
MIST_LPM = float(os.getenv("MIST_LPM", "8"))                    # litres / minute while misting
SUPPRESS_LPM = float(os.getenv("SUPPRESS_LPM", "150"))          # litres / minute, valves fully open
SUPPRESS_S = float(os.getenv("SUPPRESS_S", "90"))               # one suppression burst
SUPPRESS_RADIUS_KM = float(os.getenv("SUPPRESS_RADIUS_KM", "0.3"))
AUTO_SUPPRESSION = os.getenv("AUTO_SUPPRESSION", "1") == "1"

_glare: dict[str, float] = {}          # tower id -> time a reflection hot spot appeared (simulation)
_heat: dict[str, float] = {}           # tower id -> time a heatwave started (simulation: air 43 °C, RH 14 %)
_tank: dict[str, dict] = {}            # tower id -> {"l": litres, "t": last update}
_mist: dict[str, dict] = {}            # tower id -> {"on", "mode", "since", "by"}
_supp: dict[str, dict] = {}            # tower id -> {"since", "mode", "by", "response_ms", "incident_id", "target_km"}
_tank_seed = {"T-HAFIR": 0.92, "T-ZARIFET": 0.81, "T-AINFEZZA": 0.66, "T-BENISNOUS": 0.48,
              "T-SEBDOU": 0.27, "T-FELLAOUCENE": 0.74}


def raise_glare(tower_id: str) -> None:
    """Jury simulation: sun reflection on a bottle / mirror in front of this tower."""
    _glare[tower_id] = time.time()
    _alarm.pop(tower_id, None)


def raise_heatwave(tower_id: str) -> None:
    """Jury simulation: heatwave + very dry air at this tower (triggers preventive misting)."""
    _heat[tower_id] = time.time()


def _active(d: dict, tower_id: str, ttl: float) -> float:
    t0 = d.get(tower_id)
    if not t0:
        return 0.0
    if time.time() - t0 > ttl:
        d.pop(tower_id, None)
        return 0.0
    return 1.0


def _water(tower_id: str) -> float:
    """Litres left, after consuming what misting / suppression used since the last call."""
    now = time.time()
    st = _tank.setdefault(tower_id, {"l": TANK_L * _tank_seed.get(tower_id, 0.8), "t": now})
    dt_min = (now - st["t"]) / 60
    use = 0.0
    if _mist.get(tower_id, {}).get("on"):
        use += MIST_LPM * dt_min
    sp = _supp.get(tower_id)
    if sp:
        end = sp["since"] + SUPPRESS_S
        run = max(0.0, min(now, end) - max(st["t"], sp["since"])) / 60
        use += SUPPRESS_LPM * run
        if now >= end:
            sp["ended"] = sp.get("ended") or end
    st["l"] = max(0.0, st["l"] - use)
    st["t"] = now
    if st["l"] <= 0 and _mist.get(tower_id, {}).get("on"):
        _mist[tower_id].update(on=False, stopped="réservoir vide")
    return st["l"]


def refill(tower_id: str) -> None:
    _tank[tower_id] = {"l": TANK_L, "t": time.time()}


def set_misting(tower_id: str, on: bool, mode: str = "manual", by: str = "") -> dict:
    _water(tower_id)
    if on:
        _mist[tower_id] = {"on": True, "mode": mode, "since": time.time(), "by": by}
    else:
        m = _mist.get(tower_id) or {}
        _mist[tower_id] = {**m, "on": False, "stopped_at": time.time(), "by_stop": by}
    return _mist[tower_id]


def trigger_suppression(tower_id: str, mode: str = "manual", by: str = "", incident_id: int | None = None,
                        target_km: float | None = None) -> dict:
    """Open the valves of the water curtain. Automatic mode: < 1 s after 3/3 sensors confirm."""
    cur = _supp.get(tower_id)
    if cur and time.time() < cur["since"] + SUPPRESS_S:
        return cur
    _water(tower_id)
    _supp[tower_id] = {"since": time.time(), "mode": mode, "by": by,
                       "response_ms": 380 + _rng.randint(0, 420) if mode == "auto" else None,
                       "incident_id": incident_id, "target_km": target_km,
                       "in_range": target_km is None or target_km <= SUPPRESS_RADIUS_KM}
    return _supp[tower_id]


def readings(tower: dict, ambient_c: float | None = None) -> dict:
    """Current sensor values of one tower + fusion verdict + actuators (all SIMULATED without hardware)."""
    tid = tower["id"]
    k = _plume(tid)
    g = _active(_glare, tid, ALARM_DECAY_S)
    hw = _active(_heat, tid, ALARM_DECAY_S)
    base = ambient_c if ambient_c is not None else 24.0 - (tower.get("alt_m", 1000) - 800) / 150
    if hw:
        base = max(base, 43.0)
    air = base + _rng.uniform(-0.4, 0.4) + k * 17
    ir = base + 3 + _rng.uniform(-0.8, 0.8) + k * 82 + g * 46     # a reflection = local hot spot on the IR sensor
    co2 = 418 + _rng.uniform(-12, 18) + k * 1350
    rh = max(8.0, (14 if hw else 38) - k * 22 + _rng.uniform(-1, 1))
    turb = min(1.0, 0.06 + _rng.uniform(0, 0.08) + k * 0.82)       # HB100 turbulence index (glare: none)
    doppler = round(turb * 140 + _rng.uniform(0, 6), 1)
    mist = _mist.get(tid) or {"on": False}
    if (mist.get("on") is False or not mist) and air > MIST_AIR_C and rh < MIST_RH_PCT and _water(tid) > 0:
        mist = set_misting(tid, True, "auto", "règle air > %g °C et HR < %g %%" % (MIST_AIR_C, MIST_RH_PCT))
    elif mist.get("on") and mist.get("mode") == "auto" and not (air > MIST_AIR_C - 3 and rh < MIST_RH_PCT + 8):
        mist = set_misting(tid, False, "auto", "conditions revenues à la normale")
    if mist.get("on"):                                              # the mist cools the air around the tower
        on_s = time.time() - mist["since"]
        air -= min(6.0, on_s / 10)
        rh += min(18.0, on_s / 4)
    path = uplink_path(tower)
    rssi = path["hops"][0].get("rssi_dbm") if path["medium"] == "lora" else None
    ack = path["medium"] in ("lora", "satellite")
    hot = ir >= IR_ALARM_C or (air - base) >= AMBIENT_RISE_C
    gas = co2 > CO2_ALARM_PPM
    radar = turb >= RADAR_ALARM
    flash = bool(g)
    if hot and gas:
        verdict = "confirmed"
    elif hot and not gas and not radar:
        verdict = "glare"            # hot spot / flash without combustion gas nor turbulence
    elif hot or gas or radar:
        verdict = "partial"
    else:
        verdict = "normal"
    score = int(hot) + int(gas) + int(radar)
    water = _water(tid)
    if verdict == "confirmed" and radar and AUTO_SUPPRESSION and water > 0:
        trigger_suppression(tid, "auto", "fusion 3/3 capteurs")
    sp = _supp.get(tid)
    sp_on = bool(sp and time.time() < sp["since"] + SUPPRESS_S and water > 0)
    rssi_v = None if rssi is None else round(rssi + _rng.uniform(-1.5, 1.5), 1)
    stats = _record(tid, air, ir, co2, rh)
    return {
        "tower": tid, "simulated": True, "ts": int(time.time()), "stats": stats,
        "lora": {"module": LORA_MODULE, "freq_mhz": FREQ_MHZ, "rssi_dbm": rssi_v,
                 "snr_db": None if rssi_v is None else round(min(10.0, rssi_v + 117 - 8 + _rng.uniform(-1, 1)), 1),
                 "sf": path["hops"][0].get("sf") if path["medium"] == "lora" else None, "ack": ack,
                 "retries": 0 if ack else 3, "medium": path["medium"]},
        "bme280": {"air_c": round(air, 1), "humidity_pct": round(rh, 0)},
        "mlx90614": {"ir_c": round(ir, 1), "alarm": ir >= IR_ALARM_C},
        "mhz19b": {"co2_ppm": round(co2), "alarm": gas},
        "hb100": {"freq_ghz": 10.525, "doppler_hz": doppler, "turbulence": round(turb, 2), "alarm": radar},
        "camera": {"flash": flash},
        "fusion": {"verdict": verdict, "hot": hot, "gas": gas, "radar": radar, "score": score,
                   "rule": f"feu : chaleur (IR ≥ {IR_ALARM_C:.0f} °C ou air +{AMBIENT_RISE_C:.0f} °C) ET CO2 > "
                           f"{CO2_ALARM_PPM:.0f} ppm (+ radar HB100 = 3/3) · reflet : chaleur seule, CO2 normal, radar calme"},
        "water_level_pct": round(100 * water / TANK_L), "water_l": round(water),
        "misting": {"on": bool(mist.get("on")), "mode": mist.get("mode"), "since": mist.get("since"),
                    "rule": f"auto si air > {MIST_AIR_C:.0f} °C et HR < {MIST_RH_PCT:.0f} %",
                    "stopped": mist.get("stopped")},
        "suppression": {"active": sp_on, "mode": (sp or {}).get("mode"), "since": (sp or {}).get("since"),
                        "response_ms": (sp or {}).get("response_ms"), "in_range": (sp or {}).get("in_range"),
                        "duration_s": SUPPRESS_S, "radius_km": SUPPRESS_RADIUS_KM,
                        "rule": "auto en < 1 s si chaleur + CO2 + radar (3/3)"},
    }


# rolling history of the readings: mean ± standard deviation really computed on the last samples
HISTORY_N = int(os.getenv("TOWER_HISTORY_N", "30"))
_hist: dict[str, list[tuple]] = {}


def _record(tid: str, air: float, ir: float, co2: float, rh: float) -> dict:
    h = _hist.setdefault(tid, [])
    h.append((time.time(), air, ir, co2, rh))
    del h[:-HISTORY_N]
    return history_stats(tid)


def history_stats(tid: str) -> dict:
    """Sample mean and sample standard deviation (n-1) of each sensor over the stored readings."""
    h = _hist.get(tid) or []
    n = len(h)
    out = {"n": n, "window_s": round(h[-1][0] - h[0][0]) if n > 1 else 0}
    for i, key in enumerate(("air_c", "ir_c", "co2_ppm", "rh_pct"), start=1):
        vals = [r[i] for r in h]
        if not vals:
            continue
        m = sum(vals) / n
        sd = (sum((v - m) ** 2 for v in vals) / (n - 1)) ** 0.5 if n > 1 else None
        out[key] = {"mean": round(m, 1), "std": None if sd is None else round(sd, 2),
                    "min": round(min(vals), 1), "max": round(max(vals), 1)}
    return out


def all_readings(ambient_c: float | None = None) -> list[dict]:
    return [readings(t, ambient_c) for t in TOWERS]


def annotate_suppression(tower_id: str, incident_id: int, target_km: float) -> dict | None:
    sp = _supp.get(tower_id)
    if sp and not sp.get("incident_id"):
        sp.update(incident_id=incident_id, target_km=round(target_km, 2), in_range=target_km <= SUPPRESS_RADIUS_KM)
    return sp


def actuator_history() -> dict:
    """For the post-fire report: what each tower used."""
    out = {}
    for t in TOWERS:
        tid = t["id"]
        w = _water(tid)
        out[tid] = {"water_l": round(w), "water_used_l": round(TANK_L * _tank_seed.get(tid, 0.8) - w)
                    if tid in _tank else 0, "misting": _mist.get(tid), "suppression": _supp.get(tid)}
    return out
