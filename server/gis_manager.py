"""Help Us — gestionnaire SIG des 4 wilayas (Béjaïa, Tizi Ouzou, Jijel, Bordj Bou Arreridj).

Charge les couches compactes de data_static/gis/ (produites par tools/import_osm.py) à la demande, les garde
en mémoire avec des index numpy (points, segments, emprises de polygones) et répond en quelques ms à :
  * features(layer, bbox, zoom)      : sous-ensemble GeoJSON simplifié selon le zoom (carte légère) ;
  * evaluate(lat, lon, ctx)          : indice de risque composite 0-100 avec écart-type PROPAGÉ et indice de précision ;
  * dispatch(lat, lon)               : plan d'intervention par agence (ressources les plus proches, routes, évacuation) ;
  * erosion(lat, lon)                : risque d'érosion / crue après incendie (pluies 2025 + pente).

Hors de l'emprise des 4 wilayas (par ex. Tlemcen), le serveur garde ses chemins actuels (couche locale démo,
météo en ligne) : covered() renvoie False et main.py n'appelle pas ces fonctions.

Honnêteté : l'écart-type vient des données (dispersion des stations voisines, résidu de la régression du relief,
incertitude de classe de combustibilité) ; ce n'est pas une erreur mesurée sur des feux réels. La pente est une
pente RÉGIONALE (~10 km) car slope_deg était vide dans l'archive.
"""
from __future__ import annotations

import json
import math
import os
import threading
import time
from pathlib import Path

import numpy as np

GIS_DIR = Path(os.getenv("GIS_DATA_DIR") or Path(__file__).resolve().parent / "data_static" / "gis")
ROAD_FACTOR = float(os.getenv("OFFLINE_ROAD_FACTOR", "1.4"))
TRUCK_KMH = float(os.getenv("OFFLINE_TRUCK_KMH", "45"))
EVAC_RADIUS_KM = float(os.getenv("EVAC_RADIUS_KM", "3"))
MAX_FEATURES = int(os.getenv("GIS_MAX_FEATURES", "6000"))

_LOCK = threading.Lock()
_CFG: dict | None = None
_CACHE: dict[str, "Layer"] = {}
_SIMPL: dict[tuple, list] = {}

ROAD_RANK = {"motorway": 0, "trunk": 1, "primary": 2, "secondary": 3, "tertiary": 4, "unclassified": 5, "track": 6}
PRIORITY = {"CRITIQUE": 0, "HAUTE": 1, "MOYENNE": 2}


# ------------------------------------------------------------------ geometry helpers
def _k(lat0: float) -> tuple[float, float]:
    return 111.32 * math.cos(math.radians(lat0)), 110.57


def _bearing(lat1, lon1, lat2, lon2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


DIRS_FR = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"]


def _dir(b: float) -> str:
    return DIRS_FR[int((b + 22.5) // 45) % 8]


def _simplify(pts, tol):
    from tools.import_osm import simplify
    return simplify(pts, tol)


def _wstd(vals, w) -> float:
    vals, w = np.asarray(vals, float), np.asarray(w, float)
    if len(vals) < 2 or w.sum() <= 0:
        return 0.0
    m = np.average(vals, weights=w)
    return float(math.sqrt(np.average((vals - m) ** 2, weights=w)))


def _clip(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


# ------------------------------------------------------------------ layers
class Layer:
    def __init__(self, lid: str, fc: dict):
        self.id = lid
        self.features = fc.get("features", [])
        self.kind = None
        pts, segs, sfeat, boxes = [], [], [], []
        for i, f in enumerate(self.features):
            g = f["geometry"]
            t, c = g["type"], g["coordinates"]
            if t == "Point":
                self.kind = self.kind or "point"
                pts.append(c)
                boxes.append((c[0], c[1], c[0], c[1]))
                continue
            lines = [c] if t == "LineString" else c if t == "MultiLineString" else \
                [r for r in c] if t == "Polygon" else [r for poly in c for r in poly]
            self.kind = self.kind or ("line" if "Line" in t else "poly")
            xs = [p[0] for l in lines for p in l]
            ys = [p[1] for l in lines for p in l]
            boxes.append((min(xs), min(ys), max(xs), max(ys)))
            for l in lines:
                for a, b in zip(l[:-1], l[1:]):
                    segs.append((a[0], a[1], b[0], b[1]))
                    sfeat.append(i)
        self.boxes = np.array(boxes, float).reshape(-1, 4)
        self.pts = np.array(pts, float).reshape(-1, 2)
        self.segs = np.array(segs, float).reshape(-1, 4)
        self.sfeat = np.array(sfeat, int)

    # distance (km) from (lat, lon) to every point feature
    def point_dist(self, lat, lon):
        kx, ky = _k(lat)
        return np.hypot((self.pts[:, 0] - lon) * kx, (self.pts[:, 1] - lat) * ky)

    # distance (km) to every segment, then min per feature
    def seg_dist(self, lat, lon, max_km=None):
        if not len(self.segs):
            return np.array([]), np.array([], int)
        kx, ky = _k(lat)
        s = self.segs
        if max_km:
            dx, dy = max_km / kx, max_km / ky
            m = (np.minimum(s[:, 0], s[:, 2]) <= lon + dx) & (np.maximum(s[:, 0], s[:, 2]) >= lon - dx) & \
                (np.minimum(s[:, 1], s[:, 3]) <= lat + dy) & (np.maximum(s[:, 1], s[:, 3]) >= lat - dy)
            s, fi = s[m], self.sfeat[m]
        else:
            fi = self.sfeat
        if not len(s):
            return np.array([]), np.array([], int)
        x1, y1 = (s[:, 0] - lon) * kx, (s[:, 1] - lat) * ky
        x2, y2 = (s[:, 2] - lon) * kx, (s[:, 3] - lat) * ky
        dx, dy = x2 - x1, y2 - y1
        L2 = dx * dx + dy * dy
        t = np.clip(np.where(L2 > 0, -(x1 * dx + y1 * dy) / np.where(L2 > 0, L2, 1), 0), 0, 1)
        return np.hypot(x1 + t * dx, y1 + t * dy), fi

    def contains(self, lat, lon) -> list[int]:
        """Indices of polygon features containing the point (bbox prefilter + ray casting)."""
        if self.kind != "poly" or not len(self.boxes):
            return []
        b = self.boxes
        cand = np.nonzero((b[:, 0] <= lon) & (b[:, 2] >= lon) & (b[:, 1] <= lat) & (b[:, 3] >= lat))[0]
        out = []
        for i in cand:
            g = self.features[i]["geometry"]
            polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
            for poly in polys:
                if _in_ring(poly[0], lon, lat) and not any(_in_ring(h, lon, lat) for h in poly[1:]):
                    out.append(int(i))
                    break
        return out


def _in_ring(ring, x, y) -> bool:
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def available() -> bool:
    return (GIS_DIR / "layers_config.json").exists()


def config() -> dict:
    global _CFG
    if _CFG is None:
        _CFG = json.loads((GIS_DIR / "layers_config.json").read_text(encoding="utf-8")) if available() else \
            {"layers": [], "bbox": None}
    return _CFG


def catalog(role: str | None = None) -> dict:
    cfg = config()
    layers = []
    for l in cfg.get("layers", []):
        d = {k: l[k] for k in ("id", "theme", "actor", "color", "roles", "title_fr", "title_ar", "count", "geometry")}
        d["for_role"] = bool(role and (role in l["roles"] or role == "protection_civile"))
        d["loaded"] = l["id"] in _CACHE
        layers.append(d)
    return {"available": available(), "wilayas": cfg.get("wilayas"), "bbox": cfg.get("bbox"),
            "themes": cfg.get("themes"), "themes_ar": cfg.get("themes_ar"), "note_fr": cfg.get("note_fr"),
            "skipped": cfg.get("skipped"), "layers": layers}


def layer(lid: str) -> Layer | None:
    if lid in _CACHE:
        return _CACHE[lid]
    ids = {l["id"] for l in config().get("layers", [])}
    if lid not in ids:
        return None
    with _LOCK:
        if lid not in _CACHE:
            t = time.time()
            fc = json.loads((GIS_DIR / f"{lid}.geojson").read_text(encoding="utf-8"))
            _CACHE[lid] = Layer(lid, fc)
            _CACHE[lid].load_s = round(time.time() - t, 2)
    return _CACHE[lid]


def preload(ids=None):
    """Called in a background thread at start-up: the first click on the map is then instant."""
    for lid in ids or ["meteo", "precip", "lora_zones", "forets_risk", "himaya", "ghabat", "gendarmerie",
                       "cra_sante", "apc", "water_points", "barrages", "enjeux", "agglomerations", "camping",
                       "decharges", "power_lines", "routes_nationales", "watchtowers", "routes_pistes"]:
        try:
            layer(lid)
        except Exception as e:     # a broken file must not stop the server
            print(f"[gis] {lid}: {e}")


def covered(lat: float, lon: float, margin: float = 0.05) -> bool:
    b = config().get("bbox")
    return bool(b) and b[0] - margin <= lon <= b[2] + margin and b[1] - margin <= lat <= b[3] + margin


# ------------------------------------------------------------------ map features
def features(lid: str, bbox: list[float] | None = None, zoom: int | None = None, limit: int | None = None) -> dict | None:
    L = layer(lid)
    if L is None:
        return None
    limit = min(limit or MAX_FEATURES, MAX_FEATURES)
    idx = np.arange(len(L.features))
    if bbox and len(L.boxes):
        x0, y0, x1, y1 = bbox
        b = L.boxes
        idx = np.nonzero((b[:, 2] >= x0) & (b[:, 0] <= x1) & (b[:, 3] >= y0) & (b[:, 1] <= y1))[0]
    feats = [L.features[i] for i in idx]
    if lid in ("routes_pistes", "routes_nationales"):
        feats.sort(key=lambda f: ROAD_RANK.get(f["properties"].get("fclass"), 9))
        if zoom is not None and zoom < 11:          # small scale: main roads only
            feats = [f for f in feats if ROAD_RANK.get(f["properties"].get("fclass"), 9) <= (3 if zoom < 10 else 4)]
    elif lid == "enjeux":
        feats.sort(key=lambda f: PRIORITY.get(f["properties"].get("priorite_evacuation"), 9))
    elif lid == "agglomerations":
        feats.sort(key=lambda f: -(f["properties"].get("population") or 0))
    total = len(feats)
    feats = feats[:limit]
    if L.kind in ("line", "poly") and zoom is not None and zoom < 13:
        tol = 360 / (256 * 2 ** zoom) * 1.2           # ~1.2 screen pixel
        out = []
        for f in feats:
            out.append(_simplified(lid, f, round(tol, 6)))
        feats = out
    return {"type": "FeatureCollection", "features": feats, "total": total, "returned": len(feats),
            "truncated": total > len(feats), "layer": lid}


def _simplified(lid, f, tol):
    key = (lid, id(f), tol)
    if key in _SIMPL:
        return _SIMPL[key]
    g = f["geometry"]
    t, c = g["type"], g["coordinates"]

    def ring(r, closed):
        s = _simplify(r, tol)
        return s if len(s) >= (4 if closed else 2) else r
    if t == "LineString":
        c2 = ring(c, False)
    elif t == "MultiLineString":
        c2 = [ring(l, False) for l in c]
    elif t == "Polygon":
        c2 = [ring(r, True) for r in c]
    elif t == "MultiPolygon":
        c2 = [[ring(r, True) for r in p] for p in c]
    else:
        c2 = c
    out = {"type": "Feature", "properties": f["properties"], "geometry": {"type": t, "coordinates": c2}}
    if len(_SIMPL) < 200000:
        _SIMPL[key] = out
    return out


# ------------------------------------------------------------------ queries
FCLASS_FR = {"police": "brigade / poste de sécurité", "fire_station": "unité de Protection Civile",
             "hospital": "hôpital", "clinic": "polyclinique", "doctors": "cabinet médical", "school": "école",
             "water_tower": "château d'eau", "drinking_water": "point d'eau potable", "water_well": "puits",
             "fountain": "fontaine", "town_hall": "siège APC", "tower": "tour / relais", "quarry": "carrière",
             "landfill": "décharge", "camp_site": "camping", "picnic_site": "aire de pique-nique",
             "primary": "route principale", "secondary": "route secondaire", "tertiary": "route tertiaire",
             "trunk": "voie express", "motorway": "autoroute", "track": "piste", "unclassified": "route locale",
             "reservoir": "retenue d'eau", "water": "plan d'eau"}


def _label(p: dict, default: str) -> str:
    fc = p.get("fclass")
    return p.get("name") or p.get("ref") or (FCLASS_FR.get(fc, fc) + " (sans nom OSM)" if fc else default)


def _pt_info(L: Layer, i: int, d: float, lat: float, lon: float) -> dict:
    f = L.features[i]
    x, y = f["geometry"]["coordinates"]
    b = _bearing(lat, lon, y, x)
    p = f["properties"]
    return {"name": _label(p, L.id), "type": FCLASS_FR.get(p.get("fclass"), p.get("fclass")), "fclass": p.get("fclass"),
            "lat": y, "lon": x, "dist_km": round(float(d), 2), "bearing": round(b), "dir": _dir(b),
            "eta_min": round(d * ROAD_FACTOR / TRUCK_KMH * 60), **{k: p[k] for k in ("population", "priorite_evacuation") if k in p}}


def nearest(lid: str, lat: float, lon: float, k: int = 3, max_km: float = 60, where=None) -> list[dict]:
    L = layer(lid)
    if L is None or not len(L.pts):
        return []
    d = L.point_dist(lat, lon)
    order = np.argsort(d)
    out = []
    for i in order:
        if d[i] > max_km or len(out) >= k:
            break
        if where and not where(L.features[i]["properties"]):
            continue
        out.append(_pt_info(L, int(i), d[i], lat, lon))
    return out


def within(lid: str, lat: float, lon: float, r_km: float) -> list[dict]:
    L = layer(lid)
    if L is None or not len(L.pts):
        return []
    d = L.point_dist(lat, lon)
    return [_pt_info(L, int(i), d[i], lat, lon) for i in np.argsort(d) if d[i] <= r_km]


def nearest_lines(lid: str, lat: float, lon: float, max_km: float = 5, k: int = 3, where=None) -> list[dict]:
    """Closest line features, one per distinct name/ref."""
    L = layer(lid)
    if L is None:
        return []
    d, fi = L.seg_dist(lat, lon, max_km)
    if not len(d):
        return []
    best: dict[int, float] = {}
    for dist, i in zip(d, fi):
        if dist <= max_km and dist < best.get(int(i), 1e9):
            best[int(i)] = float(dist)
    seen, out = set(), []
    for i, dist in sorted(best.items(), key=lambda kv: kv[1]):
        p = L.features[i]["properties"]
        if where and not where(p):
            continue
        label = p.get("ref") or p.get("name") or (f"ligne {int(p['voltage']) // 1000} kV"
                                                   if str(p.get("voltage", "")).isdigit() else None) or _label(p, L.id)
        key = (label, p.get("fclass"))
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": label, "fclass": p.get("fclass"), "dist_km": round(dist, 2), "feature": i})
        if len(out) >= k:
            break
    return out


def poly_at(lid: str, lat: float, lon: float, search_km: float = 3) -> dict:
    """Polygon containing the point, else the nearest one (distance to its edge)."""
    L = layer(lid)
    if L is None:
        return {"inside": False, "dist_km": None, "props": None}
    ins = L.contains(lat, lon)
    if ins:
        return {"inside": True, "dist_km": 0.0, "props": L.features[ins[0]]["properties"]}
    d, fi = L.seg_dist(lat, lon, search_km)
    if not len(d):
        return {"inside": False, "dist_km": None, "props": None}
    j = int(np.argmin(d))
    return {"inside": False, "dist_km": round(float(d[j]), 2), "props": L.features[int(fi[j])]["properties"]}


def idw(lid: str, lat: float, lon: float, fields: list[str], k: int = 4) -> dict:
    """Inverse-distance interpolation from the k nearest grid points; keeps each neighbour for the spread."""
    L = layer(lid)
    if L is None or not len(L.pts):
        return {}
    d = L.point_dist(lat, lon)
    order = np.argsort(d)[:k]
    w = 1 / np.maximum(d[order], 0.3) ** 2
    neigh = [L.features[i]["properties"] for i in order]
    out = {"neighbours": len(order), "nearest_km": round(float(d[order[0]]), 1),
           "weights": (w / w.sum()).round(3).tolist(), "values": neigh, "dist_km": d[order].round(1).tolist()}
    for f in fields:
        vals = [(p.get(f), wi) for p, wi in zip(neigh, w) if p.get(f) is not None]
        if vals:
            v, ww = zip(*vals)
            out[f] = round(float(np.average(v, weights=ww)), 3)
            out[f + "_std"] = round(_wstd(v, ww), 3)
    return out


def slope_at(lat: float, lon: float, k: int = 8) -> dict:
    """Regional slope / aspect by least-squares plane fit z = a + b·x + c·y on the k nearest grid altitudes.
    The standard deviation of the slope comes from the regression covariance (residual variance)."""
    L = layer("meteo")
    if L is None or len(L.pts) < 4:
        return {}
    d = L.point_dist(lat, lon)
    order = np.argsort(d)[:k]
    kx, ky = _k(lat)
    X = np.column_stack([np.ones(len(order)), (L.pts[order, 0] - lon) * kx, (L.pts[order, 1] - lat) * ky])
    z = np.array([L.features[i]["properties"].get("elevation_m") or 0 for i in order], float)
    coef, res, rank, _ = np.linalg.lstsq(X, z, rcond=None)
    _, b, c = coef                                         # m per km eastward / northward
    g = math.hypot(b, c)
    slope = math.degrees(math.atan(g / 1000))
    aspect = (math.degrees(math.atan2(-b, -c)) + 360) % 360      # direction the slope faces (downhill)
    dof = max(1, len(order) - 3)
    resid = z - X @ coef
    s2 = float(resid @ resid) / dof
    try:
        cov = s2 * np.linalg.inv(X.T @ X)
        var_g = ((b / g) ** 2 * cov[1, 1] + (c / g) ** 2 * cov[2, 2] + 2 * b * c / g ** 2 * cov[1, 2]) if g > 0 else cov[1, 1]
        slope_std = math.degrees(math.atan(math.sqrt(max(0.0, var_g)) / 1000))
    except np.linalg.LinAlgError:
        slope_std = None
    return {"slope_deg": round(slope, 2), "slope_std_deg": None if slope_std is None else round(slope_std, 2),
            "aspect_deg": round(aspect), "aspect_dir": _dir(aspect), "elevation_m": round(float(coef[0])),
            "rmse_m": round(math.sqrt(s2)), "points": len(order), "radius_km": round(float(d[order[-1]]), 1),
            "method": "plan des moindres carrés sur les altitudes des 8 points de grille les plus proches (pente régionale)"}


# ------------------------------------------------------------------ composite risk
WEIGHTS = {"meteo": 0.30, "combustible": 0.25, "ignition": 0.20, "relief": 0.15, "secheresse": 0.10}


def _meteo_score(p: dict) -> float:
    t = _clip(((p.get("temp_c") or 15) - 10) / 30)
    dry = _clip((65 - (p.get("humidity_pct") or 50)) / 50)
    wind = _clip((p.get("wind_speed_kmh") or 0) / 50)
    return 0.35 * t + 0.4 * dry + 0.25 * wind


def _drought_score(p: dict) -> float:
    rain = _clip(1 - (p.get("rain_last_30d_mm") or 0) / 60)
    soil = _clip(1 - (p.get("soil_moisture") or 0) / 0.3)
    return 0.5 * rain + 0.5 * soil


def evaluate(lat: float, lon: float, ctx: dict | None = None) -> dict:
    """Composite fire risk 0-100 at a point, with a propagated standard deviation and a precision index.
    ctx (from main.py): confirmations by sensors / satellite / citizens near the point."""
    ctx = ctx or {}
    comp, notes = {}, []
    # 1. weather: IDW of the 4 nearest grid points; std = weighted spread of the score at those points
    met = idw("meteo", lat, lon, ["temp_c", "humidity_pct", "wind_speed_kmh", "wind_dir_deg", "soil_moisture",
                                   "rain_last_30d_mm", "elevation_m"])
    if met:
        sc = [_meteo_score(p) for p in met["values"]]
        dr = [_drought_score(p) for p in met["values"]]
        w = met["weights"]
        comp["meteo"] = (float(np.average(sc, weights=w)), _wstd(sc, w),
                         f"T {met.get('temp_c', 0):.1f} °C, HR {met.get('humidity_pct', 0):.0f} %, vent {met.get('wind_speed_kmh', 0):.0f} km/h "
                         f"(IDW de {met['neighbours']} points, le plus proche à {met['nearest_km']} km)")
        comp["secheresse"] = (float(np.average(dr, weights=w)), _wstd(dr, w),
                              f"pluie 30 j {met.get('rain_last_30d_mm', 0):.1f} mm, humidité du sol {met.get('soil_moisture', 0):.2f} m³/m³")
    # 2. fuel: flammability of the forest polygon (inside) or decaying with distance
    fo = poly_at("forets_risk", lat, lon, 3)
    if fo["props"]:
        fs = float(fo["props"].get("flammability_score") or 0.5)
        if fo["inside"]:
            comp["combustible"] = (fs, 0.05, f"dans un massif « {fo['props'].get('fclass')} » : inflammabilité {fs} "
                                   f"({fo['props'].get('niveau_risque')})")
        else:
            v = fs * math.exp(-fo["dist_km"] / 0.6)
            comp["combustible"] = (v, 0.1 * v + 0.03, f"massif {fo['props'].get('fclass')} (inflammabilité {fs}) à {fo['dist_km']} km")
    else:
        comp["combustible"] = (0.05, 0.05, "aucun massif forestier à moins de 3 km")
    # 3. ignition sources: HV lines, camping / leisure, dumps / quarries, roads, villages
    srcs = []
    hv = nearest_lines("power_lines", lat, lon, 3, 1)
    if hv:
        srcs.append(("ligne HT", hv[0]["dist_km"], 0.25, 0.9))
    for lid, lab, scale, wgt in (("camping", "camping / loisirs", 0.8, 0.8), ("decharges", "décharge / carrière", 0.6, 0.7),
                                 ("agglomerations", "habitation", 0.5, 0.5)):
        n = nearest(lid, lat, lon, 1, 5)
        if n:
            srcs.append((lab + (f" « {n[0]['name']} »" if n[0]['name'] and n[0]['name'] != n[0]['fclass'] else ""),
                         n[0]["dist_km"], scale, wgt))
    rd = nearest_lines("routes_pistes", lat, lon, 2, 1)
    if rd:
        srcs.append((f"route / piste ({rd[0]['fclass']})", rd[0]["dist_km"], 0.3, 0.6))
    if srcs:
        ps = [wgt * math.exp(-d / s) for _, d, s, wgt in srcs]
        ign = 1 - float(np.prod([1 - p for p in ps]))
        main_src = max(zip(ps, srcs))[1]
        comp["ignition"] = (ign, 0.1 * ign + 0.02, f"source dominante : {main_src[0]} à {main_src[1]} km")
    # 4. relief: regional slope (computed) + south / south-west exposure
    sl = slope_at(lat, lon)
    live = ctx.get("slope_live")          # local slope from the online DEM when reachable (geo.slope)
    if sl:
        south = 0.5 + 0.5 * math.cos(math.radians(sl["aspect_deg"] - 200))
        rough = _clip(sl["rmse_m"] / 300)             # relief ruggedness: altitude scatter around the plane
        if live and live.get("slope_pct") is not None:
            sdeg = math.degrees(math.atan((live["slope_pct"] or 0) / 100))
            s_n, s_std = _clip(sdeg / 30), 0.05
            txt = f"pente locale {sdeg:.1f}° (MNT en ligne), rugosité ±{sl['rmse_m']} m, exposition {sl['aspect_dir']}"
        else:
            s_n = max(_clip(sl["slope_deg"] / 25), rough)
            s_std = math.hypot(_clip((sl["slope_std_deg"] or 0) / 25), 0.1)
            txt = (f"pente régionale {sl['slope_deg']}° ± {sl['slope_std_deg']}°, rugosité du relief ±{sl['rmse_m']} m "
                   f"(écart-type des altitudes autour du plan), exposition {sl['aspect_dir']} ({sl['aspect_deg']}°)")
        comp["relief"] = (0.7 * s_n + 0.3 * south, 0.7 * s_std + 0.03, txt)
    W = sum(WEIGHTS[k] for k in comp)
    score = sum(WEIGHTS[k] * v for k, (v, _, _) in comp.items()) / W
    # error propagation for a weighted mean of independent components
    std = math.sqrt(sum((WEIGHTS[k] / W) ** 2 * s ** 2 for k, (_, s, _) in comp.items()))
    coverage = W / sum(WEIGHTS.values())
    # precision index: data coverage, how tight the estimate is, how far the nearest station is
    dist_pen = _clip(1 - max(0.0, (met.get("nearest_km", 20) if met else 20) - 5) / 30, 0.4, 1)
    # data alone can reach 60 % at most ("préliminaire"); independent field / satellite confirmations add the rest
    base = 60 * coverage * (1 - _clip(std / 0.2)) * dist_pen
    conf = []
    if ctx.get("sensor_confirmed"):
        conf.append(("capteurs de tour (chaleur + CO₂ + radar)", 20))
    if ctx.get("firms"):
        conf.append((f"{ctx['firms']} point(s) chaud(s) satellite FIRMS à < 3 km", 15))
    if ctx.get("triangulated"):
        conf.append(("position triangulée par plusieurs visées", 8))
    if ctx.get("reports", 0) >= 2:
        conf.append((f"{ctx['reports']} signalements citoyens", 7))
    precision = min(97, round(base + sum(b for _, b in conf)))
    status = "confirmé (multi-sources)" if len(conf) >= 2 else "renforcé" if conf else "préliminaire"
    level = 3 if score >= 0.7 else 2 if score >= 0.5 else 1 if score >= 0.3 else 0
    lora = lora_status(lat, lon)
    return {
        "covered": True, "lat": lat, "lon": lon,
        "score": round(100 * score), "std": round(100 * std, 1),
        "interval_68": [max(0, round(100 * (score - std))), min(100, round(100 * (score + std)))],
        "level": level, "level_fr": ["faible", "modéré", "élevé", "très élevé"][level],
        "level_ar": ["ضعيف", "متوسط", "مرتفع", "مرتفع جداً"][level],
        "precision_pct": precision, "precision_status": status,
        "precision_basis": {"coverage_pct": round(100 * coverage), "spread_penalty_pct": round(100 * _clip(std / 0.2)),
                            "station_distance_factor": round(dist_pen, 2), "confirmations": [c for c, _ in conf]},
        "components": {k: {"score": round(100 * v), "std": round(100 * s, 1), "weight": WEIGHTS[k], "detail": d}
                       for k, (v, s, d) in comp.items()},
        "slope": sl, "weather": {k: met.get(k) for k in ("temp_c", "humidity_pct", "wind_speed_kmh", "wind_dir_deg",
                                                         "soil_moisture", "rain_last_30d_mm")} if met else None,
        "lora": lora,
        "method_fr": ("Moyenne pondérée : météo 30 %, combustibilité 25 %, sources d'ignition 20 %, relief 15 %, "
                      "sécheresse 10 %. Écart-type = propagation des incertitudes des composantes (dispersion "
                      "des points météo voisins, résidu de la régression du relief, incertitude de classe)."),
        "honesty_fr": ("Indice " + status + ". La précision est un indice de confiance calculé (couverture, "
                       "dispersion, distance aux stations) et non une exactitude mesurée sur des feux réels. Elle "
                       "monte quand les capteurs d'une tour, le satellite FIRMS ou plusieurs citoyens confirment. "
                       "Météo = instantané de l'extraction du 11/12/2026 ; pente = régionale (~10 km)."),
    }


def lora_status(lat: float, lon: float) -> dict:
    z = nearest("lora_zones", lat, lon, 1, 25)
    tw = nearest("watchtowers", lat, lon, 1, 25)
    blind = bool(z and z[0].get("dist_km", 99) <= 12 and layer("lora_zones").features and _zone_flag(z[0]))
    return {"gsm_blind": blind, "grid_point_km": z[0]["dist_km"] if z else None,
            "route": "LoRa 433 MHz via relais" if blind else "GSM / 4G (SMS, appel 14)",
            "nearest_relay": tw[0] if tw else None,
            "note": "zone blanche estimée sur la grille de 144 points (distance aux agglomérations)"}


def _zone_flag(info: dict) -> bool:
    L = layer("lora_zones")
    d = L.point_dist(info["lat"], info["lon"])
    p = L.features[int(np.argmin(d))]["properties"]
    return bool(p.get("zone_blanche_gsm"))


# ------------------------------------------------------------------ dispatch plan
def _checkpoints(lat, lon, r_km=EVAC_RADIUS_KM, max_n=6) -> list[dict]:
    """Points where main roads cross the evacuation circle: suggested Gendarmerie checkpoints."""
    L = layer("routes_pistes")
    if L is None:
        return []
    kx, ky = _k(lat)
    s = L.segs
    dx, dy = (r_km + 0.5) / kx, (r_km + 0.5) / ky
    m = (np.minimum(s[:, 0], s[:, 2]) <= lon + dx) & (np.maximum(s[:, 0], s[:, 2]) >= lon - dx) & \
        (np.minimum(s[:, 1], s[:, 3]) <= lat + dy) & (np.maximum(s[:, 1], s[:, 3]) >= lat - dy)
    out = []
    for (x1, y1, x2, y2), fi in zip(s[m], L.sfeat[m]):
        p = L.features[int(fi)]["properties"]
        if ROAD_RANK.get(p.get("fclass"), 9) > 4:
            continue
        d1 = math.hypot((x1 - lon) * kx, (y1 - lat) * ky)
        d2 = math.hypot((x2 - lon) * kx, (y2 - lat) * ky)
        if (d1 - r_km) * (d2 - r_km) <= 0 and d1 != d2:
            t = (r_km - d1) / (d2 - d1)
            px, py = x1 + t * (x2 - x1), y1 + t * (y2 - y1)
            if all(math.hypot((px - o["lon"]) * kx, (py - o["lat"]) * ky) > 0.8 for o in out):
                b = _bearing(lat, lon, py, px)
                out.append({"lat": round(py, 5), "lon": round(px, 5), "road": p.get("ref") or p.get("name") or p.get("fclass"),
                            "fclass": p.get("fclass"), "bearing": round(b), "dir": _dir(b)})
    out.sort(key=lambda o: ROAD_RANK.get(o["fclass"], 9))
    return out[:max_n]


def dispatch(lat: float, lon: float, drone_bases: list | None = None) -> dict:
    met = idw("meteo", lat, lon, ["wind_dir_deg", "wind_speed_kmh"], 4)
    wind_from = met.get("wind_dir_deg")
    downwind = None if wind_from is None else (wind_from + 180) % 360
    r = EVAC_RADIUS_KM

    def is_down(b):
        return downwind is not None and abs((b - downwind + 180) % 360 - 180) <= 50

    # ---- Protection Civile: units, water, dams, drone
    pc_units = nearest("himaya", lat, lon, 3)
    water = nearest("water_points", lat, lon, 3, 15)
    dams = nearest_lines("barrages", lat, lon, 25, 2) or nearest_lines("plans_eau", lat, lon, 15, 2)
    drone = None
    for b in drone_bases or []:
        d = math.hypot((b["lon"] - lon) * _k(lat)[0], (b["lat"] - lat) * _k(lat)[1])
        if drone is None or d < drone["dist_km"]:
            drone = {"base": b.get("name_fr") or b.get("id"), "dist_km": round(d, 1)}
    drone_txt = (f"Drone-in-a-Box le plus proche : {drone['base']} à {drone['dist_km']} km"
                 if drone and drone["dist_km"] <= 15 else
                 "aucune base Drone-in-a-Box dans cette wilaya (bases simulées à Tlemcen) : drone mobile à déployer")
    # ---- Forêts: conservations, APC, tracks, towers for misting
    fo_units = nearest("ghabat", lat, lon, 2)
    apc = nearest("apc", lat, lon, 2, 30)
    tracks = nearest_lines("routes_pistes", lat, lon, 3, 3, where=lambda p: p.get("fclass") == "track")
    forest = poly_at("forets_risk", lat, lon, 3)
    # ---- Gendarmerie: brigades, roads to close, checkpoints
    gn_units = nearest("gendarmerie", lat, lon, 2, where=lambda p: True)
    roads = nearest_lines("routes_nationales", lat, lon, 6, 4) or \
        nearest_lines("routes_pistes", lat, lon, 4, 4, where=lambda p: ROAD_RANK.get(p.get("fclass"), 9) <= 4)
    cps = _checkpoints(lat, lon, r)
    # ---- Croissant-Rouge / santé: hospitals, sensitive sites and villages in the 3 km circle
    hosp = nearest("cra_sante", lat, lon, 2, 40, where=lambda p: p.get("fclass") == "hospital")
    clinics = nearest("cra_sante", lat, lon, 2, 20, where=lambda p: p.get("fclass") in ("clinic", "doctors"))
    sites = within("enjeux", lat, lon, r)
    for s in sites:
        s["downwind"] = is_down(s["bearing"])
    sites.sort(key=lambda s: (PRIORITY.get(s.get("priorite_evacuation"), 9), not s["downwind"], s["dist_km"]))
    villages = within("agglomerations", lat, lon, r)
    for v in villages:
        v["downwind"] = is_down(v["bearing"])
    villages.sort(key=lambda v: (not v["downwind"], -(v.get("population") or 0), v["dist_km"]))
    pop = sum(v.get("population") or 0 for v in villages)
    safe_dir = None if wind_from is None else _dir(wind_from)       # move people upwind
    return {
        "covered": True, "lat": lat, "lon": lon, "radius_km": r,
        "wind": {"from_deg": None if wind_from is None else round(wind_from), "to_deg": None if downwind is None else round(downwind),
                 "speed_kmh": None if met.get("wind_speed_kmh") is None else round(met["wind_speed_kmh"]),
                 "from_dir": None if wind_from is None else _dir(wind_from)},
        "protection_civile": {
            "units": pc_units, "water_points": water, "dams": dams, "drone": drone_txt,
            "actions": ([f"Engager {pc_units[0]['name']} ({pc_units[0]['dist_km']} km, ~{pc_units[0]['eta_min']} min)"] if pc_units else [])
            + ([f"Ravitaillement : {water[0]['name']} ({water[0]['fclass']}) à {water[0]['dist_km']} km"] if water else [])
            + ([f"Écopage hélicoptère / pompage : {dams[0]['name']} à {dams[0]['dist_km']} km"] if dams else [])
            + [drone_txt]},
        "forets": {
            "units": fo_units, "communes": apc, "tracks": tracks,
            "forest": forest["props"] and {"inside": forest["inside"], "dist_km": forest["dist_km"], **forest["props"]},
            "actions": ([f"Conservation / brigade forestière : {fo_units[0]['name']} ({fo_units[0]['dist_km']} km)"] if fo_units else
                        ["aucune conservation des forêts identifiée dans l'archive à proximité"])
            + ([f"Mobiliser la commune : {apc[0]['name']} ({apc[0]['dist_km']} km)"] if apc else [])
            + ([f"Accès par piste forestière à {tracks[0]['dist_km']} km"] if tracks else ["pas de piste forestière à < 3 km"])
            + ["Brumisation préventive des lisières si air > 40 °C et HR < 20 % (tours équipées)"]},
        "gendarmerie": {
            "units": gn_units, "roads_to_close": roads, "checkpoints": cps,
            "actions": ([f"Brigade : {gn_units[0]['name']} ({gn_units[0]['dist_km']} km)"] if gn_units else [])
            + [f"Fermer {x['name']} ({x['fclass']}) à {x['dist_km']} km" for x in roads[:3]]
            + [f"{len(cps)} point(s) de contrôle sur le cercle de {r:g} km"]},
        "croissant_rouge": {
            "hospitals": hosp, "clinics": clinics, "sites": sites[:15], "sites_total": len(sites),
            "villages": villages[:10], "villages_total": len(villages), "population_3km": pop,
            "evacuate_towards": safe_dir,
            "actions": [f"{len(sites)} établissement(s) sensible(s) dans {r:g} km (écoles et crèches en priorité, "
                        f"d'abord sous le vent)", f"Population estimée dans {r:g} km : {pop} hab. (OSM)"]
            + ([f"Évacuer vers le {safe_dir} (contre le vent)"] if safe_dir else [])
            + ([f"Hôpital : {hosp[0]['name']} ({hosp[0]['dist_km']} km)"] if hosp else [])},
        "note_fr": "Distances à vol d'oiseau ; temps estimés avec un facteur route x" f"{ROAD_FACTOR} à {TRUCK_KMH:g} km/h. Données OSM (ODbL).",
    }


# ------------------------------------------------------------------ post-fire erosion / floods
def erosion(lat: float, lon: float, burned: bool | None = None) -> dict:
    """Post-fire erosion and flash-flood risk, RUSLE-like: rainfall after the fire (R), regional slope (LS)
    and the loss of vegetation cover (C, burned forest)."""
    pr = idw("precip", lat, lon, ["pluie_avant_incendie_mm", "pluie_pendant_ete_mm", "pluie_apres_incendie_mm",
                                   "pluie_totale_2025_mm"], 4)
    sl = slope_at(lat, lon)
    if not pr or not sl:
        return {"available": False}
    fo = poly_at("forets_risk", lat, lon, 1)
    burned = fo["inside"] if burned is None else burned
    after = pr["pluie_apres_incendie_mm"]
    R = _clip(after / 500)
    LS = _clip(math.sin(math.radians(sl["slope_deg"])) / math.sin(math.radians(20)))
    C = 0.45 if burned else 0.12                     # bare burned soil vs vegetated
    idx = R * (0.3 + 0.7 * LS) * (C / 0.45)
    # spread: index recomputed with each neighbour's rainfall
    vals = [_clip((p.get("pluie_apres_incendie_mm") or 0) / 500) * (0.3 + 0.7 * LS) * (C / 0.45) for p in pr["values"]]
    std = _wstd(vals, pr["weights"])
    level = 3 if idx >= 0.55 else 2 if idx >= 0.35 else 1 if idx >= 0.15 else 0
    flood = after >= 120 and sl["slope_deg"] >= 3
    return {
        "available": True, "index": round(100 * idx), "std": round(100 * std, 1),
        "level_fr": ["faible", "modéré", "élevé", "très élevé"][level], "burned_cover": burned,
        "rain_mm": {"avant_jan_mai": round(pr["pluie_avant_incendie_mm"]), "ete_juin_aout": round(pr["pluie_pendant_ete_mm"]),
                    "apres_sept_dec": round(after), "total_2025": round(pr["pluie_totale_2025_mm"]),
                    "apres_std": round(pr.get("pluie_apres_incendie_mm_std") or 0)},
        "slope_deg": sl["slope_deg"], "slope_std_deg": sl["slope_std_deg"],
        "flash_flood_risk": flood,
        "recommendations_fr": (["Fascines et cordons de branches perpendiculaires à la pente",
                                "Curage des oueds et buses en aval avant les pluies d'automne",
                                "Interdire le pâturage 2 à 3 ans sur la zone brûlée",
                                "Reboisement en essences locales (chêne-liège, chêne zéen, pin d'Alep) après 1 an"]
                               if level >= 2 else ["Surveillance des ravines après chaque forte pluie",
                                                   "Régénération naturelle à suivre (NDVI Sentinel-2)"])
        + (["Alerte crue éclair pour les villages en aval"] if flood else []),
        "method_fr": "type RUSLE : R = pluie sept.-déc. 2025 / 500 mm, LS = sin(pente)/sin(20°), C = 0,45 sol brûlé / 0,12 végétalisé",
    }


# ------------------------------------------------------------------ compatibility with main.py (geo.local_context format)
def local_context(lat: float, lon: float) -> dict:
    """Same shape as geo.local_context (Tlemcen demo layer), built from the 4-wilaya archive: used when
    Overpass is unreachable and the point is inside the archive's extent."""
    def conv(lst, typ=None):
        return [{"lat": x["lat"], "lon": x["lon"], "name": x["name"], "dist_km": x["dist_km"], "bearing": x["bearing"],
                 **({"type": typ or x.get("fclass")} if typ is not False else {})} for x in lst]
    st = conv(nearest("himaya", lat, lon, 3, 60), False)
    wa = conv(nearest("water_points", lat, lon, 5, 20))
    pl = [{**p, "type": "town" if (p.get("population") or 0) > 20000 else "village"}
          for p in conv(within("agglomerations", lat, lon, 10)[:40], False)]
    pl += conv([s for s in within("enjeux", lat, lon, 5) if s.get("fclass") in ("school", "kindergarten", "nursing_home")][:10],
               "school")
    fo = poly_at("forets_risk", lat, lon, 1)
    return {"stations": st, "water": wa, "places": pl, "forest_near": bool(fo["inside"] or (fo["dist_km"] or 9) <= 0.5),
            "forest_polygons": 1 if fo["props"] else 0, "offline": True, "source": "archive OSM 4 wilayas"}


def road_distance_km(lat: float, lon: float) -> dict | None:
    r = nearest_lines("routes_pistes", lat, lon, 10, 1)
    return {"km": r[0]["dist_km"], "name": r[0]["name"], "source": "OSM (archive 4 wilayas)"} if r else None
