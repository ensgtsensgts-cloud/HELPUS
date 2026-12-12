"""External data used to enrich an incident: weather risk, NASA FIRMS, OSM (Overpass), OSRM route.

Every call has a short timeout and returns None on failure, so an alert is never blocked
by a slow third-party service.
"""
import csv
import io
import math
import os
import time

import httpx

TIMEOUT = httpx.Timeout(12.0)
HEADERS = {"User-Agent": "HelpUs/1.0 (student project)"}
ALGERIA_BBOX = "-8.7,18.9,12.0,37.1"   # west,south,east,north
OVERPASS_URL = os.getenv("OVERPASS_URL", "https://overpass-api.de/api/interpreter")
OSRM_URL = os.getenv("OSRM_URL", "https://router.project-osrm.org")


# ---------------------------------------------------------------- geometry
def haversine_km(lat1, lon1, lat2, lon2) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def bearing_deg(lat1, lon1, lat2, lon2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def angle_diff(a, b) -> float:
    return abs((a - b + 180) % 360 - 180)


# ----------------------------------------------------------- weather risk
def weather_risk_from_values(t_max, rh_min, wind_max, dry_days) -> dict:
    """Simple fire-weather index (0–11) → 4 levels. Documented in the README."""
    score = 0
    score += 3 if t_max >= 35 else 2 if t_max >= 30 else 1 if t_max >= 25 else 0
    score += 3 if rh_min < 20 else 2 if rh_min < 30 else 1 if rh_min < 40 else 0
    score += 3 if wind_max >= 40 else 2 if wind_max >= 25 else 1 if wind_max >= 15 else 0
    score += 2 if dry_days >= 14 else 1 if dry_days >= 7 else 0
    level = 3 if score >= 8 else 2 if score >= 6 else 1 if score >= 3 else 0
    return {"score": score, "level": level, "t_max": t_max, "rh_min": rh_min,
            "wind_max_kmh": wind_max, "dry_days": dry_days}


_weather_cache: dict = {}


async def weather(lat: float, lon: float) -> dict | None:
    key = (round(lat, 2), round(lon, 2))
    hit = _weather_cache.get(key)
    if hit and time.time() - hit[0] < 1800:
        return hit[1]
    params = {
        "latitude": lat, "longitude": lon, "timezone": "Africa/Algiers",
        "current": "temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m",
        "daily": "temperature_2m_max,relative_humidity_2m_min,relative_humidity_2m_mean,wind_speed_10m_max,wind_speed_10m_mean,precipitation_sum",
        "past_days": 30, "forecast_days": 1,
    }
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, headers=HEADERS) as c:
            r = await c.get("https://api.open-meteo.com/v1/forecast", params=params)
            r.raise_for_status()
            j = r.json()
    except Exception:
        return None
    d, cur = j["daily"], j["current"]
    rain = d["precipitation_sum"]
    dry_days = 0
    for v in reversed(rain):
        if v is not None and v >= 1.0:
            break
        dry_days += 1
    risk = weather_risk_from_values(d["temperature_2m_max"][-1] or 0, d["relative_humidity_2m_min"][-1] or 100,
                                    d["wind_speed_10m_max"][-1] or 0, dry_days)
    rain_30d = round(sum(v or 0 for v in rain[-31:-1]), 1)
    features = {   # inputs of the HELP US model (ml/), same units as its training data
        "AirTemp_C": d["temperature_2m_max"][-1], "Humidity_pct": (d.get("relative_humidity_2m_mean") or [None])[-1],
        "WindSpeed_ms": round(((d.get("wind_speed_10m_mean") or [0])[-1] or 0) / 3.6, 2),
        "Rain_30d_before_mm": rain_30d, "Month": int(d["time"][-1][5:7])}
    out = {**risk, "rain_30d_mm": rain_30d, "features": features,
           "now": {"temp": cur["temperature_2m"], "rh": cur["relative_humidity_2m"],
                   "wind_kmh": cur["wind_speed_10m"], "wind_from_deg": cur["wind_direction_10m"]}}
    _weather_cache[key] = (time.time(), out)
    return out


# -------------------------------------------------------------- NASA FIRMS
_firms_cache = {"t": 0.0, "points": []}
FIRMS_SOURCES = ["VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT"]


async def firms_hotspots(force: bool = False) -> list[dict]:
    """Hotspots over Algeria for the last 24 h. Cached 10 minutes. Key stays on the server."""
    key = os.getenv("FIRMS_MAP_KEY", "")
    if not key:
        return []
    if not force and time.time() - _firms_cache["t"] < 600:
        return _firms_cache["points"]
    pts = []
    async with httpx.AsyncClient(timeout=TIMEOUT, headers=HEADERS) as c:
        for src in FIRMS_SOURCES:
            url = f"https://firms.modaps.eosdis.nasa.gov/api/area/csv/{key}/{src}/{ALGERIA_BBOX}/1"
            try:
                r = await c.get(url)
                r.raise_for_status()
            except Exception:
                continue
            for row in csv.DictReader(io.StringIO(r.text)):
                try:
                    pts.append({"lat": float(row["latitude"]), "lon": float(row["longitude"]),
                                "date": row.get("acq_date"), "time": row.get("acq_time"),
                                "frp": float(row.get("frp") or 0), "confidence": row.get("confidence"),
                                "source": src})
                except (KeyError, ValueError):
                    continue
    _firms_cache.update(t=time.time(), points=pts)
    return pts


async def firms_near(lat, lon, radius_km=3.0) -> list[dict]:
    return [p for p in await firms_hotspots() if haversine_km(lat, lon, p["lat"], p["lon"]) <= radius_km]


# ------------------------------------------------------------ OSM Overpass
async def overpass(query: str) -> list[dict] | None:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(25.0), headers=HEADERS) as c:
            r = await c.post(OVERPASS_URL, data={"data": query})
            r.raise_for_status()
            return r.json().get("elements", [])
    except Exception:
        return None


def _pt(e):
    if "lat" in e:
        return e["lat"], e["lon"]
    if "center" in e:
        return e["center"]["lat"], e["center"]["lon"]
    return None


async def nearby_osm(lat: float, lon: float) -> dict | None:
    """Fire stations (30 km), water points (8 km), settlements and schools (10 km) in one request."""
    q = f"""[out:json][timeout:20];
(
  nwr(around:30000,{lat},{lon})["amenity"="fire_station"];
  nwr(around:8000,{lat},{lon})["natural"="water"];
  nwr(around:8000,{lat},{lon})["man_made"~"water_tower|reservoir_covered|water_well"];
  nwr(around:8000,{lat},{lon})["amenity"="fire_hydrant"];
  nwr(around:8000,{lat},{lon})["emergency"="fire_hydrant"];
  node(around:10000,{lat},{lon})["place"~"city|town|village|hamlet"];
  nwr(around:10000,{lat},{lon})["amenity"~"school|hospital|clinic"];
  way(around:500,{lat},{lon})["landuse"="forest"];
  way(around:500,{lat},{lon})["natural"~"^(wood|scrub)$"];
  relation(around:500,{lat},{lon})["landuse"="forest"];
  relation(around:500,{lat},{lon})["natural"="wood"];
);
out center tags;"""
    els = await overpass(q)
    if els is None:
        return None
    stations, water, places = [], [], []
    forest = 0
    for e in els:
        t0 = e.get("tags", {})
        if t0.get("landuse") == "forest" or t0.get("natural") in ("wood", "scrub"):
            forest += 1
            continue
        p = _pt(e)
        if not p:
            continue
        t = e.get("tags", {})
        item = {"lat": p[0], "lon": p[1], "name": t.get("name:fr") or t.get("name") or t.get("name:ar") or "",
                "dist_km": round(haversine_km(lat, lon, *p), 2), "bearing": round(bearing_deg(lat, lon, *p))}
        if t.get("amenity") == "fire_station":
            stations.append(item)
        elif "place" in t or t.get("amenity") in ("school", "hospital", "clinic"):
            item["type"] = t.get("place") or t.get("amenity")
            places.append(item)
        else:
            item["type"] = t.get("natural") or t.get("man_made") or "hydrant"
            water.append(item)
    for lst in (stations, water, places):
        lst.sort(key=lambda x: x["dist_km"])
    return {"stations": stations[:3], "water": water[:5], "places": places, "forest_near": forest > 0,
            "forest_polygons": forest}


def downwind(places: list[dict], wind_from_deg: float | None, spread_deg: float = 45) -> list[dict]:
    """Places in the direction the fire is pushed (wind blows FROM wind_from_deg)."""
    if wind_from_deg is None:
        return []
    to_deg = (wind_from_deg + 180) % 360
    return [p for p in places if angle_diff(p["bearing"], to_deg) <= spread_deg][:8]


# ----------------------------------------------------------------- OSRM
async def route(from_lat, from_lon, to_lat, to_lon) -> dict | None:
    url = f"{OSRM_URL}/route/v1/driving/{from_lon},{from_lat};{to_lon},{to_lat}"
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, headers=HEADERS) as c:
            r = await c.get(url, params={"overview": "simplified", "geometries": "geojson"})
            r.raise_for_status()
            j = r.json()
        rt = j["routes"][0]
        return {"km": round(rt["distance"] / 1000, 1), "minutes": round(rt["duration"] / 60),
                "geometry": rt["geometry"]["coordinates"]}
    except Exception:
        return None


# ------------------------------------------------------------ elevation (slope)
def offset(lat, lon, dist_km, bearing):
    """Point at dist_km in direction bearing (degrees) from (lat, lon)."""
    r = 6371.0
    br, p1, l1 = math.radians(bearing), math.radians(lat), math.radians(lon)
    p2 = math.asin(math.sin(p1) * math.cos(dist_km / r) + math.cos(p1) * math.sin(dist_km / r) * math.cos(br))
    l2 = l1 + math.atan2(math.sin(br) * math.sin(dist_km / r) * math.cos(p1),
                         math.cos(dist_km / r) - math.sin(p1) * math.sin(p2))
    return math.degrees(p2), math.degrees(l2)


async def elevations(points: list[tuple[float, float]]) -> list[float] | None:
    """Open-Meteo elevation API (Copernicus DEM 90 m), up to 100 points per call."""
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, headers=HEADERS) as c:
            r = await c.get("https://api.open-meteo.com/v1/elevation",
                            params={"latitude": ",".join(f"{p[0]:.5f}" for p in points),
                                    "longitude": ",".join(f"{p[1]:.5f}" for p in points)})
            r.raise_for_status()
            return [float(v) for v in r.json()["elevation"]]
    except Exception:
        return None


async def slope(lat: float, lon: float, step_km: float = 0.4) -> dict | None:
    """Upslope direction and slope (%) from 8 DEM samples around the point."""
    bearings = [0, 45, 90, 135, 180, 225, 270, 315]
    pts = [(lat, lon)] + [offset(lat, lon, step_km, b) for b in bearings]
    el = await elevations(pts)
    if not el:
        return None
    c = el[0]
    gx = sum((el[i + 1] - c) * math.sin(math.radians(b)) for i, b in enumerate(bearings)) / 4
    gy = sum((el[i + 1] - c) * math.cos(math.radians(b)) for i, b in enumerate(bearings)) / 4
    mag = math.hypot(gx, gy)
    return {"elevation_m": round(c), "slope_pct": round(mag / (step_km * 1000) * 100, 1),
            "upslope_deg": round((math.degrees(math.atan2(gx, gy)) + 360) % 360) if mag > 0.5 else None}


COMPASS_FR = ["Nord", "Nord-Est", "Est", "Sud-Est", "Sud", "Sud-Ouest", "Ouest", "Nord-Ouest"]
COMPASS_AR = ["الشمال", "الشمال الشرقي", "الشرق", "الجنوب الشرقي", "الجنوب", "الجنوب الغربي", "الغرب", "الشمال الغربي"]


COMPASS_AR_SHORT = ["شمال", "شمال-شرق", "شرق", "جنوب-شرق", "جنوب", "جنوب-غرب", "غرب", "شمال-غرب"]


def compass(deg: float, lang="fr") -> str:
    i = int(((deg % 360) + 22.5) // 45) % 8
    return (COMPASS_AR if lang == "ar" else COMPASS_FR)[i]


def compass_short(deg: float, lang="fr") -> str:
    """e.g. "Nord-Est 45°" / "شمال-شرق 45°"."""
    i = int(((deg % 360) + 22.5) // 45) % 8
    name = COMPASS_AR_SHORT[i] if lang == "ar" else COMPASS_FR[i]
    return f"{name} {round(deg) % 360}°"


# ------------------------------------------------------------ local layers (offline fallback)
# web/data/tlemcen_layers.geojson: forests, Protection Civile units, water points, places of the
# wilaya of Tlemcen (DEMO positions). Used when Overpass / OSRM cannot be reached, so the map,
# the enrichment and an estimated route still work with no internet at all.
import json as _json
from pathlib import Path as _Path

LOCAL_LAYERS = _Path(__file__).parent.parent / "web" / "data" / "tlemcen_layers.geojson"
_local_cache: dict | None = None
ROAD_FACTOR = float(os.getenv("OFFLINE_ROAD_FACTOR", "1.4"))     # road distance / straight line in hilly areas
TRUCK_KMH = float(os.getenv("OFFLINE_TRUCK_KMH", "45"))


def _local() -> dict:
    global _local_cache
    if _local_cache is None:
        try:
            _local_cache = _json.loads(LOCAL_LAYERS.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            _local_cache = {"features": []}
    return _local_cache


def _in_ring(lat, lon, ring) -> bool:
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def _dist_to_polygon_km(lat, lon, ring) -> float:
    if _in_ring(lat, lon, ring):
        return 0.0
    return min(haversine_km(lat, lon, y, x) for x, y in ring)


def local_context(lat: float, lon: float) -> dict:
    """Same shape as nearby_osm(), from the local GeoJSON."""
    stations, water, places, forest = [], [], [], 0
    for f in _local().get("features", []):
        p, g = f.get("properties", {}), f.get("geometry", {})
        if g.get("type") == "Polygon":
            if p.get("kind") == "forest" and _dist_to_polygon_km(lat, lon, g["coordinates"][0]) <= 0.5:
                forest += 1
            continue
        if g.get("type") != "Point":
            continue
        plon, plat = g["coordinates"]
        d = haversine_km(lat, lon, plat, plon)
        item = {"lat": plat, "lon": plon, "name": p.get("name_fr", ""), "name_ar": p.get("name_ar", ""),
                "dist_km": round(d, 2), "bearing": round(bearing_deg(lat, lon, plat, plon)), "source": "local"}
        if p.get("kind") == "fire_station" and d <= 40:
            stations.append(item)
        elif p.get("kind") == "water" and d <= 10:
            water.append({**item, "type": "water"})
        elif p.get("kind") == "place" and d <= 10:
            places.append({**item, "type": p.get("place", "village")})
    for lst in (stations, water, places):
        lst.sort(key=lambda x: x["dist_km"])
    return {"stations": stations[:3], "water": water[:5], "places": places, "forest_near": forest > 0,
            "forest_polygons": forest, "offline": True}


def route_estimate(from_lat, from_lon, to_lat, to_lon) -> dict:
    """Offline route: straight line x road factor at truck speed (clearly an estimate)."""
    km = haversine_km(from_lat, from_lon, to_lat, to_lon) * ROAD_FACTOR
    return {"km": round(km, 1), "minutes": round(km / TRUCK_KMH * 60), "estimated": True,
            "geometry": [[from_lon, from_lat], [to_lon, to_lat]]}


# ------------------------------------------------------------ roads (local demo layer) and triangulation
def _seg_dist_km(lat, lon, a, b) -> float:
    """Distance from a point to segment a-b ([lon, lat] pairs), local flat approximation."""
    kx = 111.32 * math.cos(math.radians(lat))
    ky = 110.57
    px, py = 0.0, 0.0
    ax, ay = (a[0] - lon) * kx, (a[1] - lat) * ky
    bx, by = (b[0] - lon) * kx, (b[1] - lat) * ky
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    cx, cy = ax + t * dx, ay + t * dy
    return math.hypot(cx - px, cy - py)


def road_distance_km(lat: float, lon: float) -> dict | None:
    """Nearest main road of the local layer (schematic demo lines)."""
    best = None
    for f in _local().get("features", []):
        g, p = f.get("geometry", {}), f.get("properties", {})
        if g.get("type") != "LineString" or p.get("kind") != "road":
            continue
        c = g["coordinates"]
        for a, b in zip(c, c[1:]):
            d = _seg_dist_km(lat, lon, a, b)
            if best is None or d < best["km"]:
                best = {"km": round(d, 2), "name": p.get("name_fr", ""), "source": "local (schématique)"}
    return best


def triangulate(obs: list[dict], max_km: float = 30.0) -> dict | None:
    """Least-squares intersection of bearing lines.
    obs: [{"lat", "lon", "az"}] (observer position + azimuth of the smoke, degrees from north).
    Returns {"lat", "lon", "n", "spread_m", "angle_deg"} or None (parallel lines, point behind an
    observer, or too far)."""
    pts = [o for o in obs if o.get("az") is not None and o.get("lat") is not None]
    if len(pts) < 2:
        return None
    lat0 = sum(o["lat"] for o in pts) / len(pts)
    lon0 = sum(o["lon"] for o in pts) / len(pts)
    kx, ky = 111.32 * math.cos(math.radians(lat0)), 110.57
    A = [[0.0, 0.0], [0.0, 0.0]]
    bv = [0.0, 0.0]
    lines = []
    for o in pts:
        px, py = (o["lon"] - lon0) * kx, (o["lat"] - lat0) * ky
        a = math.radians(o["az"])
        dx, dy = math.sin(a), math.cos(a)
        m = [[1 - dx * dx, -dx * dy], [-dx * dy, 1 - dy * dy]]
        for i in range(2):
            for j in range(2):
                A[i][j] += m[i][j]
        bv[0] += m[0][0] * px + m[0][1] * py
        bv[1] += m[1][0] * px + m[1][1] * py
        lines.append((px, py, dx, dy))
    det = A[0][0] * A[1][1] - A[0][1] * A[1][0]
    if abs(det) < 0.02:          # lines (almost) parallel: no reliable crossing
        return None
    x = (bv[0] * A[1][1] - A[0][1] * bv[1]) / det
    y = (A[0][0] * bv[1] - bv[0] * A[1][0]) / det
    res = []
    for px, py, dx, dy in lines:
        ahead = (x - px) * dx + (y - py) * dy
        if ahead <= 0 or math.hypot(x - px, y - py) > max_km:
            return None
        res.append(abs((x - px) * dy - (y - py) * dx))
    azs = sorted(o["az"] % 360 for o in pts)
    best_angle = max(angle_diff(a, b) for i, a in enumerate(azs) for b in azs[i + 1:])
    return {"lat": round(lat0 + y / ky, 5), "lon": round(lon0 + x / kx, 5), "n": len(pts),
            "spread_m": round(1000 * (sum(r * r for r in res) / len(res)) ** 0.5),
            "angle_deg": round(min(best_angle, 180), 1)}
