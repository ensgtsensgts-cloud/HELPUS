"""Risk map that is never empty (v7) + manual zone prediction.

grid(bbox, n): n x n cells. In each cell:
  - inside the 4-wilaya GIS archive (Béjaïa, Tizi Ouzou, Jijel, BBA): gis_manager.evaluate() — the same
    composite index as /api/risk/evaluate (weather points, fuel, ignition, relief, drought) with its σ;
  - elsewhere (Tlemcen demo area and the rest): "estimation locale" from the local DEMO layer
    (web/data/tlemcen_layers.geojson: forest polygons, main roads) + ONE weather value for the whole
    box (Open-Meteo when reachable, otherwise the monthly climatology of northern Algeria, labelled).
zone(bbox): samples the zone, returns the mean score, the SPATIAL standard deviation between the cells
(sample std, n-1), the max cell, the share of cells ≥ 50 (= probability that a point of the zone is
in high risk), the area in km² and a confidence index. Nothing is invented: every number comes from
the cells that are computed and returned with the answer.
"""
import math
import time

import geo
import gis_manager

W_LOCAL = {"meteo": 0.35, "combustible": 0.40, "ignition": 0.25}
# monthly fire-weather climatology of the northern Algerian forests (0..1): peak July-August
CLIMATO = [0.15, 0.15, 0.2, 0.25, 0.4, 0.6, 0.85, 0.85, 0.6, 0.4, 0.2, 0.15]
MAX_N = 16


def _meteo_unit(w: dict | None) -> tuple[float, str]:
    if w and w.get("score") is not None:
        return min(1.0, w["score"] / 11), f"météo du jour (indice {w['score']}/11, Open-Meteo)"
    m = time.localtime().tm_mon
    return CLIMATO[m - 1], f"climatologie du mois ({m:02d}) — pas de météo en ligne"


def _forest_km(lat, lon) -> float:
    best = 99.0
    for f in geo._local().get("features", []):
        g, p = f.get("geometry", {}), f.get("properties", {})
        if g.get("type") == "Polygon" and p.get("kind") == "forest":
            best = min(best, geo._dist_to_polygon_km(lat, lon, g["coordinates"][0]))
            if best == 0:
                break
    return best


def local_cell(lat: float, lon: float, meteo_u: float) -> dict:
    fk = _forest_km(lat, lon)
    fuel = 1.0 if fk == 0 else max(0.12, 0.85 * math.exp(-fk / 1.5))
    rd = geo.road_distance_km(lat, lon)
    ign = 0.25 if rd is None else max(0.1, math.exp(-rd["km"] / 2.5))
    score = 100 * (W_LOCAL["meteo"] * meteo_u + W_LOCAL["combustible"] * fuel + W_LOCAL["ignition"] * ign)
    return {"score": round(score), "std": None, "source": "local",
            "detail": {"forest_km": round(fk, 2), "road_km": None if rd is None else rd["km"],
                       "fuel": round(fuel, 2), "ignition": round(ign, 2), "meteo": round(meteo_u, 2)}}


def _level(s: float) -> int:
    return 3 if s >= 75 else 2 if s >= 50 else 1 if s >= 25 else 0


def grid(bbox: list[float], n: int, weather: dict | None) -> dict:
    w, s, e, nn = bbox
    n = max(2, min(MAX_N, n))
    meteo_u, meteo_src = _meteo_unit(weather)
    dx, dy = (e - w) / n, (nn - s) / n
    cells, srcs = [], set()
    for j in range(n):
        for i in range(n):
            la, lo = s + (j + 0.5) * dy, w + (i + 0.5) * dx
            if gis_manager.available() and gis_manager.covered(la, lo, 0):
                ev = gis_manager.evaluate(la, lo)
                c = {"score": ev["score"], "std": ev["std"], "source": "gis", "precision_pct": ev.get("precision_pct")}
            else:
                c = local_cell(la, lo, meteo_u)
            srcs.add(c["source"])
            cells.append({"lat": round(la, 5), "lon": round(lo, 5), "level": _level(c["score"]), **c})
    return {"bbox": [w, s, e, nn], "n": n, "dlat": dy, "dlon": dx, "cells": cells,
            "sources": sorted(srcs), "meteo_source": meteo_src,
            "label_fr": "Carte de risque — " + (" + ".join(
                {"gis": "indice SIG 4 wilayas", "local": "estimation locale (couche DEMO non officielle)"}[x]
                for x in sorted(srcs))),
            "weights_local": W_LOCAL, "generated": int(time.time())}


def _area_km2(bbox) -> float:
    w, s, e, n = bbox
    return abs(geo.haversine_km(s, w, s, e) + geo.haversine_km(n, w, n, e)) / 2 * geo.haversine_km(s, w, n, w)


def zone(bbox: list[float], weather: dict | None, n: int = 8) -> dict:
    g = grid(bbox, n, weather)
    sc = [c["score"] for c in g["cells"]]
    k = len(sc)
    mean = sum(sc) / k
    sd = (sum((v - mean) ** 2 for v in sc) / (k - 1)) ** 0.5 if k > 1 else 0.0
    se = sd / math.sqrt(k)
    sigmas = [c["std"] for c in g["cells"] if c.get("std") is not None]
    model_sd = (sum(x * x for x in sigmas) / len(sigmas)) ** 0.5 if sigmas else None
    hi = sum(1 for v in sc if v >= 50)
    top = max(g["cells"], key=lambda c: c["score"])
    gis_share = sum(1 for c in g["cells"] if c["source"] == "gis") / k
    precs = [c["precision_pct"] for c in g["cells"] if c.get("precision_pct") is not None]
    if precs:
        conf = round(sum(precs) / len(precs) * gis_share + 30 * (1 - gis_share))
    else:
        conf = 30 if g["meteo_source"].startswith("météo") else 20
    status = "préliminaire" if conf < 60 else "renforcé"
    return {
        "bbox": g["bbox"], "area_km2": round(_area_km2(bbox), 1), "cells": g["cells"], "n_cells": k,
        "score_mean": round(mean, 1), "std_spatial": round(sd, 1), "std_error": round(se, 1),
        "std_model_rms": None if model_sd is None else round(model_sd, 1),
        "interval_68": [round(mean - sd), round(mean + sd)],
        "score_max": top["score"], "max_cell": {"lat": top["lat"], "lon": top["lon"]},
        "prob_high_pct": round(100 * hi / k), "level": _level(mean),
        "level_fr": ["faible", "modéré", "élevé", "très élevé"][_level(mean)],
        "confidence_pct": conf, "confidence_status": status,
        "sources": g["sources"], "meteo_source": g["meteo_source"],
        "method_fr": (f"{k} cellules échantillonnées ; moyenne, écart-type spatial (n-1) entre cellules, "
                      f"part des cellules ≥ 50 = probabilité de risque élevé. "
                      f"Indice de confiance (pas une précision mesurée)."),
    }
