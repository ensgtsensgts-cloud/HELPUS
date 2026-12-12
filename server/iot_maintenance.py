"""IoT health, predictive maintenance and durability of the forest network (SIMULATED nodes).

Each node = one watchtower box (ESP32 + LoRa SX1278 433 MHz + BME280 + MLX90614 + MH-Z19B + HB100
+ misting / suppression valves) powered by a solar panel and a LiFePO4 battery, in an IP67 box.
Without the real boxes, the values are simulated but follow real physics:
  - solar production follows the sun height of the hour (Tlemcen latitude) x a dust factor per panel;
  - battery state of charge follows production minus consumption;
  - LoRa RSSI / SNR come from the same link budget as towers.py;
  - box temperature = air + solar heating; components rated -40..+85 °C.
Predictive maintenance rules flag: dirty panel (production < 75 % of expected), CO2 sensor that
needs a fresh-air zero calibration (> 180 days, or drift), low water tank, weak radio margin,
hot box, low battery.
"""
import math
import time

import towers

PANEL_W = 60.0                 # solar panel peak power per node
BATTERY_WH = 12.8 * 40         # LiFePO4 12.8 V 40 Ah
LOAD_W = 2.4                   # average consumption (ESP32 duty cycle, sensors, LoRa, radar)
COMPONENT_MAX_C = 85.0
LAT = 34.88

# per-node "history" (demo): dust on the panel, days since CO2 calibration, battery age
PROFILE = {
    "T-HAFIR": {"dust": 0.95, "co2_cal_days": 40, "batt_cycles": 210},
    "T-ZARIFET": {"dust": 0.91, "co2_cal_days": 95, "batt_cycles": 340},
    "T-AINFEZZA": {"dust": 0.71, "co2_cal_days": 120, "batt_cycles": 420},
    "T-BENISNOUS": {"dust": 0.88, "co2_cal_days": 205, "batt_cycles": 380},
    "T-SEBDOU": {"dust": 0.64, "co2_cal_days": 60, "batt_cycles": 520},
    "T-FELLAOUCENE": {"dust": 0.93, "co2_cal_days": 150, "batt_cycles": 150},
}


def _sun_factor(t: float) -> float:
    """0..1 clear-sky production factor from the solar elevation at Tlemcen (local time ~ UTC+1)."""
    lt = time.gmtime(t + 3600)
    doy = lt.tm_yday
    hour = lt.tm_hour + lt.tm_min / 60
    decl = 23.44 * math.sin(math.radians(360 / 365 * (doy - 81)))
    ha = 15 * (hour - 12.5)
    el = math.degrees(math.asin(math.sin(math.radians(LAT)) * math.sin(math.radians(decl))
                                + math.cos(math.radians(LAT)) * math.cos(math.radians(decl)) * math.cos(math.radians(ha))))
    return max(0.0, math.sin(math.radians(el)))


def node(tower: dict, now: float | None = None) -> dict:
    now = now or time.time()
    tid = tower["id"]
    pr = PROFILE.get(tid, {"dust": 0.9, "co2_cal_days": 90, "batt_cycles": 300})
    r = towers.readings(tower)
    sun = _sun_factor(now)
    expected_w = PANEL_W * sun * 0.8
    prod_w = expected_w * pr["dust"]
    eff_pct = round(100 * pr["dust"]) if expected_w > 1 else None
    # state of charge: full at the end of a sunny afternoon, lowest just before sunrise
    lt = time.gmtime(now + 3600)
    h = lt.tm_hour + lt.tm_min / 60
    night_h = (h - 18) % 24 if (h >= 18 or h < 7) else 0
    soc = 100 - night_h * LOAD_W / BATTERY_WH * 100 - (1 - pr["dust"]) * 25
    soc = round(max(15, min(100, soc)))
    autonomy_days = round(BATTERY_WH * soc / 100 / (LOAD_W * 24), 1)
    box_c = round(r["bme280"]["air_c"] + 4 + 14 * sun, 1)
    rssi, snr = r["lora"]["rssi_dbm"], r["lora"]["snr_db"]
    path = towers.uplink_path(tower)
    margin = None
    if path["medium"] == "lora":
        ms = [h_["snr_margin_db"] for h_ in path["hops"] if h_.get("snr_margin_db") is not None]
        margin = round(min(ms), 1) if ms else None
    # packet delivery estimate from the link margin (logistic, 50 % at 0 dB, 99 % at ~10 dB)
    pdr = 0.95 if path["medium"] == "satellite" else (round(1 / (1 + math.exp(-((margin or 6) - 1) / 1.8)), 3))
    alerts = []
    if eff_pct is not None and eff_pct < 75:
        alerts.append({"level": "warn", "code": "panel_dust",
                       "fr": f"Rendement du panneau {eff_pct} % de l'attendu : nettoyage (poussière)",
                       "ar": f"مردود اللوح {eff_pct}٪ من المتوقع: تنظيف (غبار)"})
    if pr["co2_cal_days"] > 180:
        alerts.append({"level": "warn", "code": "co2_cal",
                       "fr": f"MH-Z19B : dernière calibration il y a {pr['co2_cal_days']} j → zéro à l'air libre (400 ppm)",
                       "ar": f"MH-Z19B: آخر معايرة منذ {pr['co2_cal_days']} يوم → معايرة في الهواء الطلق"})
    if r["water_level_pct"] < 35:
        alerts.append({"level": "crit" if r["water_level_pct"] < 15 else "warn", "code": "water_low",
                       "fr": f"Réservoir à {r['water_level_pct']} % : remplissage (camion-citerne)",
                       "ar": f"الخزان {r['water_level_pct']}٪: إعادة الملء"})
    if margin is not None and margin < 8:
        alerts.append({"level": "warn", "code": "radio_margin",
                       "fr": f"Marge radio faible ({margin} dB) : orienter l'antenne ou relais", "ar": "هامش راديو ضعيف"})
    if path["medium"] == "satellite":
        alerts.append({"level": "info", "code": "satellite",
                       "fr": "Hors portée LoRa : liaison satellite (coût par message)", "ar": "خارج LoRa: ربط ساتلي"})
    if box_c > 70:
        alerts.append({"level": "warn", "code": "box_hot", "fr": f"Boîtier à {box_c} °C (limite 85 °C)", "ar": "العلبة ساخنة"})
    if soc < 30:
        alerts.append({"level": "warn", "code": "battery", "fr": f"Batterie {soc} %", "ar": f"البطارية {soc}٪"})
    if pr["batt_cycles"] > 500:
        alerts.append({"level": "info", "code": "battery_age",
                       "fr": f"Batterie : {pr['batt_cycles']} cycles, contrôle de capacité conseillé",
                       "ar": "البطارية: فحص السعة"})
    health = max(0, 100 - sum({"crit": 35, "warn": 15, "info": 4}[a["level"]] for a in alerts))
    return {"node": tid, "name_fr": tower["name_fr"], "simulated": True, "health_pct": health,
            "solar": {"panel_w": PANEL_W, "production_w": round(prod_w, 1), "expected_w": round(expected_w, 1),
                      "efficiency_pct": eff_pct, "sun_factor": round(sun, 2)},
            "battery": {"soc_pct": soc, "capacity_wh": BATTERY_WH, "load_w": LOAD_W, "autonomy_days": autonomy_days,
                        "cycles": pr["batt_cycles"]},
            "lora": {"rssi_dbm": rssi, "snr_db": snr, "medium": path["medium"], "hops": len(path["hops"]),
                     "margin_db": margin, "pdr": pdr},
            "box": {"temp_c": box_c, "rating": "IP67", "max_c": COMPONENT_MAX_C},
            "co2_sensor": {"days_since_calibration": pr["co2_cal_days"]},
            "water_level_pct": r["water_level_pct"], "alerts": alerts}


def overview() -> dict:
    nodes = [node(t) for t in towers.TOWERS]
    online = [n for n in nodes if n["lora"]["medium"] in ("lora", "satellite")]
    multi = sum(1 for n in nodes if n["lora"]["medium"] == "lora" and n["lora"]["hops"] > 1)
    return {
        "nodes": nodes, "simulated": True,
        "kpi": {
            "nodes": len(nodes), "online": len(online),
            "solar_share_pct": 100,
            "mean_autonomy_days": round(sum(n["battery"]["autonomy_days"] for n in nodes) / len(nodes), 1),
            "component_max_c": COMPONENT_MAX_C, "rating": "IP67",
            "mesh_multi_hop_nodes": multi,
            "delivery_pct": round(100 * sum(n["lora"]["pdr"] for n in nodes) / len(nodes), 1),
            "alerts": sum(len(n["alerts"]) for n in nodes),
        },
        "notes_fr": ["Valeurs simulées : aucun boîtier réel n'est encore installé.",
                     "100 % solaire par conception (panneau 60 W + LiFePO4 512 Wh) ; autonomie calculée sans soleil.",
                     "Tenue en température : composants de grade industriel -40 à +85 °C (spécification visée).",
                     "Taux de livraison estimé à partir de la marge radio de chaque lien (direct, 2 sauts ou satellite)."],
    }
