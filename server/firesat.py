"""Satellite fire analytics: from raw NASA FIRMS hotspots to what a commander needs.

For each fire (cluster of hotspots):
  - estimated area (ha): footprint of the distinct pixels. VIIRS pixel 375 m ≈ 14 ha,
    MODIS pixel 1 km ≈ 100 ha. It is an UPPER BOUND (a pixel is flagged even if only part burns);
    the exact burned area comes after the fire from the Sentinel-2 dNBR script (gee/).
  - spread direction (compass + degrees): vector sum of the wind (the fire goes where the
    wind blows TO) and of the upslope direction (fire climbs slopes), weighted by wind speed
    and slope; the DEM comes from the Open-Meteo elevation API (Copernicus 90 m).
  - intensity: from Fire Radiative Power (MW) of the hotspots, raised by dNBR when known
    (USGS burn-severity classes).
  - a non-urgent hint for a single weak pixel outside forest (typical agricultural burn).
"""
import math

import geo

PIXEL_HA = {"VIIRS": 14.06, "MODIS": 100.0}   # 375 m x 375 m, 1 km x 1 km

LEVELS = [
    ("low", "faible", "منخفضة"),
    ("medium", "modérée", "متوسطة"),
    ("high", "élevée", "مرتفعة"),
    ("critical", "critique", "حرجة"),
]


def _sensor(src: str) -> str:
    return "MODIS" if "MODIS" in (src or "").upper() else "VIIRS"


def cluster(points: list[dict], eps_km: float = 1.2) -> list[list[dict]]:
    """Single-link clustering: hotspots closer than eps_km belong to the same fire."""
    groups: list[list[dict]] = []
    for p in points:
        joined = [g for g in groups if any(geo.haversine_km(p["lat"], p["lon"], q["lat"], q["lon"]) <= eps_km for q in g)]
        if not joined:
            groups.append([p])
            continue
        base = joined[0]
        base.append(p)
        for g in joined[1:]:
            base.extend(g)
            groups.remove(g)
    return groups


def area_ha(points: list[dict]) -> float:
    """Distinct pixels (duplicates from several satellites removed) x pixel footprint."""
    seen: list[tuple[float, float, str]] = []
    total = 0.0
    for p in sorted(points, key=lambda x: _sensor(x.get("source")) != "VIIRS"):   # VIIRS first (finer)
        s = _sensor(p.get("source"))
        half = 0.19 if s == "VIIRS" else 0.5
        if any(geo.haversine_km(p["lat"], p["lon"], a, b) < half for a, b, _ in seen):
            continue
        seen.append((p["lat"], p["lon"], s))
        total += PIXEL_HA[s]
    return round(total, 1)


def area_bootstrap(points: list[dict], b: int = 200) -> dict:
    """Standard deviation of the area by bootstrap: the hotspots are resampled with replacement b times
    and the footprint recomputed each time. Computed from the real pixel list, nothing invented.
    With < 3 pixels the spread is not meaningful (returned as None)."""
    n = len(points)
    if n < 3:
        return {"std_ha": None, "b": 0, "n": n, "method": "bootstrap (≥ 3 pixels requis)"}
    import random
    rng = random.Random(n * 7919 + int(sum(p["lat"] * 1e4 for p in points)))   # reproducible for one fire
    vals = sorted(area_ha([points[rng.randrange(n)] for _ in range(n)]) for _ in range(b))
    m = sum(vals) / b
    sd = (sum((v - m) ** 2 for v in vals) / (b - 1)) ** 0.5
    return {"std_ha": round(sd, 1), "mean_ha": round(m, 1), "ci90_ha": [vals[int(0.05 * b)], vals[int(0.95 * b) - 1]],
            "b": b, "n": n, "method": "bootstrap sur les pixels FIRMS (rééchantillonnage avec remise)"}


def frp_level(max_frp: float, sum_frp: float) -> int:
    if max_frp > 100 or sum_frp > 200:
        return 3
    if max_frp > 30:
        return 2
    if max_frp >= 10:
        return 1
    return 0


def dnbr_level(dnbr: float | None) -> int | None:
    """USGS classes: <0.1 unburned, 0.1-0.27 low, 0.27-0.44 moderate-low, 0.44-0.66 moderate-high, >0.66 high."""
    if dnbr is None:
        return None
    if dnbr >= 0.66:
        return 3
    if dnbr >= 0.44:
        return 2
    if dnbr >= 0.27:
        return 1
    return 0


def spread_direction(wind_from_deg: float | None, wind_kmh: float | None,
                     upslope_deg: float | None, slope_pct: float | None) -> dict | None:
    """Direction the front moves to. Wind weight = km/h / 10, slope weight = slope % / 5
    (a 20 % slope pushes about like a 40 km/h wind). None if neither is known."""
    vx = vy = 0.0
    parts = []
    if wind_from_deg is not None and wind_kmh:
        to = (wind_from_deg + 180) % 360
        wgt = max(wind_kmh, 1) / 10
        vx += wgt * math.sin(math.radians(to))
        vy += wgt * math.cos(math.radians(to))
        parts.append(f"vent {round(wind_kmh)} km/h vers {round(to)}°")
    if upslope_deg is not None and slope_pct:
        wgt = slope_pct / 5
        vx += wgt * math.sin(math.radians(upslope_deg))
        vy += wgt * math.cos(math.radians(upslope_deg))
        parts.append(f"pente {slope_pct} % vers {round(upslope_deg)}°")
    if not parts or (abs(vx) < 1e-6 and abs(vy) < 1e-6):
        return None
    deg = (math.degrees(math.atan2(vx, vy)) + 360) % 360
    return {"deg": round(deg), "fr": geo.compass_short(deg, "fr"), "ar": geo.compass_short(deg, "ar"),
            "basis": " + ".join(parts)}


def analytics(points: list[dict], weather: dict | None = None, slope: dict | None = None,
              dnbr: float | None = None, forest_near: bool | None = None) -> dict:
    """Area, direction, intensity for one fire. `points` are FIRMS hotspots of that fire."""
    frps = [float(p.get("frp") or 0) for p in points] or [0.0]
    max_frp, sum_frp = max(frps), sum(frps)
    lvl = frp_level(max_frp, sum_frp)
    dl = dnbr_level(dnbr)
    final = max(lvl, dl) if dl is not None else lvl
    now = (weather or {}).get("now") or {}
    direction = spread_direction(now.get("wind_from_deg"), now.get("wind_kmh"),
                                 (slope or {}).get("upslope_deg"), (slope or {}).get("slope_pct"))
    a = area_ha(points)
    lat = sum(p["lat"] for p in points) / len(points)
    lon = sum(p["lon"] for p in points) / len(points)
    sensors = sorted({_sensor(p.get("source")) for p in points})
    non_urgent_hint = len(points) == 1 and max_frp < 5 and forest_near is False
    key, fr, ar = LEVELS[final]
    return {
        "lat": round(lat, 5), "lon": round(lon, 5), "pixels": len(points), "sensors": sensors,
        "area_ha": a, "area_std": area_bootstrap(points), "area_note": "majorant : empreinte des pixels (VIIRS 14 ha, MODIS 100 ha)",
        "direction": direction,
        "intensity": {"level": key, "fr": fr, "ar": ar, "max_frp_mw": round(max_frp, 1), "sum_frp_mw": round(sum_frp, 1),
                      "from_frp": LEVELS[lvl][0], "dnbr": dnbr, "from_dnbr": LEVELS[dl][0] if dl is not None else None},
        "slope": slope, "wind": {"from_deg": now.get("wind_from_deg"), "kmh": now.get("wind_kmh")} if now else None,
        "acq": sorted({f"{p.get('date', '')} {p.get('time', '')}".strip() for p in points})[-1:],
        "non_urgent_hint": non_urgent_hint,
        "non_urgent_reason": "1 pixel faible (< 5 MW) hors forêt : brûlage agricole probable" if non_urgent_hint else None,
    }


def demo_points(lat: float, lon: float, toward_deg: float = 45) -> list[dict]:
    """Synthetic VIIRS hotspots for the jury demo (a fire stretched toward NE)."""
    pts = []
    frps = [14.2, 38.5, 61.0, 27.3, 9.8]
    for i, f in enumerate(frps):
        la, lo = geo.offset(lat, lon, 0.33 * i, toward_deg)
        pts.append({"lat": round(la, 5), "lon": round(lo, 5), "frp": f, "confidence": "h",
                    "source": "VIIRS_NOAA20_NRT (SIMULATION)", "date": "", "time": ""})
    pts.append({"lat": round(lat + 0.002, 5), "lon": round(lon - 0.003, 5), "frp": 45.0, "confidence": "n",
                "source": "MODIS_NRT (SIMULATION)", "date": "", "time": ""})
    return pts
