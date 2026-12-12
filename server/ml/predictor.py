"""Loads the HELP US model (model.pkl) and predicts the propagation potential of a fire
that would start today: size class (Petit / Moyen / Grand) with probabilities, and an
indicative burned area.

The model is optional: if scikit-learn is not installed, /api/predict-risk answers
"available": false and the app keeps working on the weather index alone.
"""
import json
import math
import threading
from pathlib import Path

HERE = Path(__file__).parent
ACRE_TO_HA = 0.404686
_model = None
_lock = threading.Lock()     # one training at a time (first call trains ~20 s when model.pkl is missing)


def meta() -> dict:
    p = HERE / "model_meta.json"
    return json.loads(p.read_text()) if p.exists() else {}


def _load():
    global _model
    if _model is not None:
        return _model
    with _lock:
        if _model is not None:
            return _model
        import joblib  # noqa: deferred so the server starts without scikit-learn
        pkl = HERE / "model.pkl"
        if not pkl.exists():
            from ml.train_model import train
            train(verbose=False)
        _model = joblib.load(pkl)
    return _model


def state() -> str:
    """Non-blocking: 'loaded' | 'file' (model.pkl present, not loaded yet) | 'training' | 'absent'."""
    if _model is not None:
        return "loaded"
    if _lock.locked():
        return "training"
    return "file" if (HERE / "model.pkl").exists() else "absent"


def available() -> bool:
    try:
        _load()
        return True
    except Exception:
        return False


def reliability(m: dict) -> str:
    """'faible' unless cross-validated accuracy clearly beats the naive baseline."""
    gain = m.get("cv_accuracy", 0) - m.get("baseline_accuracy", 0)
    return "bonne" if gain >= 0.15 else "moyenne" if gain >= 0.05 else "faible"


def predict(features: dict) -> dict:
    model = _load()
    import pandas as pd
    cols = model["features"]
    missing = [c for c in cols if features.get(c) is None]
    if missing:
        raise ValueError(f"variables manquantes : {', '.join(missing)}")
    X = pd.DataFrame([[float(features[c]) for c in cols]], columns=cols)
    clf, reg = model["clf"], model["reg"]
    probs = dict(zip(clf.classes_, clf.predict_proba(X)[0]))
    order = ["Petit", "Moyen", "Grand"]
    probs = {k: round(float(probs.get(k, 0)), 3) for k in order}
    cls = max(probs, key=probs.get)
    area_ha = float(10 ** reg.predict(X)[0]) * ACRE_TO_HA
    m = meta()
    # index 0–2 used by the app; potential is high when "Grand" dominates
    level = 2 if cls == "Grand" else 1 if cls == "Moyen" else 0
    return {
        "available": True,
        "class": cls, "level": level, "probabilities": probs,
        "area_ha_indicative": round(area_ha),
        "inputs": {c: features[c] for c in cols},
        "model": {"n_fires": m.get("n"), "cv_accuracy": m.get("cv_accuracy"),
                  "baseline_accuracy": m.get("baseline_accuracy"), "reliability": reliability(m),
                  "thresholds_ha": m.get("thresholds_ha")},
    }


# ------------------------------------------------------------------ multi-source weighted ensemble
# Each source gives a 0..1 "fire danger" sub-score. The fused score is the weighted mean of the
# sources that are AVAILABLE; missing sources lower the confidence instead of being invented.
WEIGHTS = {
    "weather": 0.30,      # Open-Meteo: temperature, humidity, wind, days without rain (index 0..11)
    "vegetation": 0.20,   # NDVI / NDMI (Sentinel-2 via GEE) when given, else forest cover (OSM / local layer)
    "satellite": 0.15,    # NASA FIRMS hotspots near the point (recent activity)
    "topography": 0.15,   # slope + south-facing aspect (Copernicus DEM via Open-Meteo elevation)
    "human": 0.10,        # proximity of roads (ignitions are mostly human, near access roads)
    "model": 0.10,        # HELP US ML model (propagation class) — weak, measured accuracy is low
}


def _clip(x):
    return max(0.0, min(1.0, x))


def model_cv() -> dict:
    """Cross-validation figures of the HELP US model, mean AND standard deviation over the folds."""
    m = meta()
    return {"accuracy": m.get("cv_accuracy"), "accuracy_std": m.get("cv_accuracy_std"),
            "precision_macro": m.get("cv_precision_macro"), "precision_macro_std": m.get("cv_precision_macro_std"),
            "baseline_accuracy": m.get("baseline_accuracy"), "baseline_accuracy_std": m.get("baseline_accuracy_std"),
            "folds": m.get("cv_folds"), "scheme": m.get("cv_scheme"), "n": m.get("n"),
            "verdict_fr": ("pas meilleur que la référence naïve à ±1 écart-type : le modèle reste un avis secondaire"
                           if m.get("cv_accuracy") is not None and m.get("cv_accuracy_std") is not None and
                           m["cv_accuracy"] - m["cv_accuracy_std"] <= (m.get("baseline_accuracy") or 0) else
                           "meilleur que la référence naïve")}


def ensemble(*, weather: dict | None = None, ml: dict | None = None, ndvi: float | None = None,
             ndmi: float | None = None, forest_near: bool | None = None, firms_count: int | None = None,
             slope: dict | None = None, road_km: float | None = None, month: int | None = None,
             confirmations: list[str] | None = None) -> dict:
    src = {}
    if weather:
        src["weather"] = (_clip(weather.get("score", 0) / 11),
                          f"indice météo {weather.get('score')}/11 ({weather.get('dry_days')} j sans pluie)")
    if ndmi is not None or ndvi is not None:
        dry = _clip((0.25 - (ndmi if ndmi is not None else 0.1)) / 0.45)   # NDMI < -0.2 very dry, > 0.25 wet
        fuel = _clip(((ndvi if ndvi is not None else 0.45) - 0.15) / 0.55)  # more biomass = more fuel
        src["vegetation"] = (0.6 * dry + 0.4 * fuel, f"NDMI {ndmi} / NDVI {ndvi} (Sentinel-2)")
    elif forest_near is not None:
        summer = month in (6, 7, 8, 9) if month else False
        v = (0.75 if summer else 0.55) if forest_near else (0.3 if summer else 0.15)
        src["vegetation"] = (v, ("forêt à < 500 m" if forest_near else "pas de forêt dense")
                             + (", saison sèche" if summer else "") + " (proxy sans NDVI)")
    if firms_count is not None:
        src["satellite"] = (_clip(firms_count / 4), f"{firms_count} point(s) chaud(s) FIRMS à < 3 km")
    if slope:
        sp = _clip((slope.get("slope_pct") or 0) / 40)
        up = slope.get("upslope_deg")
        south = 0.5 if up is None else _clip(0.5 + 0.5 * math.cos(math.radians((up + 180) % 360 - 180)))
        src["topography"] = (0.7 * sp + 0.3 * south, f"pente {slope.get('slope_pct')} %, exposition "
                             + ("inconnue" if up is None else f"{(up + 180) % 360:.0f}°"))
    if road_km is not None:
        src["human"] = (_clip(1 - road_km / 5), f"route à {road_km} km (tracé schématique)")
    if ml and ml.get("available"):
        p = ml.get("probabilities") or {}
        src["model"] = (_clip(p.get("Grand", 0) + 0.5 * p.get("Moyen", 0)), f"modèle HELP US : {ml.get('class')}")
    if not src:
        return {"available": False}
    wsum = sum(WEIGHTS[k] for k in src)
    score = sum(WEIGHTS[k] * v for k, (v, _) in src.items()) / wsum
    coverage = wsum / sum(WEIGHTS.values())
    vals = [v for v, _ in src.values()]
    mean = sum(vals) / len(vals)
    spread = (sum((v - mean) ** 2 for v in vals) / len(vals)) ** 0.5
    agreement = _clip(1 - 2 * spread)
    confidence = round(100 * coverage * (0.5 + 0.5 * agreement))
    # weighted standard deviation of the source scores around the ensemble score (real dispersion)
    std = math.sqrt(sum(WEIGHTS[k] * (v - score) ** 2 for k, (v, _) in src.items()) / wsum)
    conf = confirmations or []
    precision = min(97, round(0.6 * confidence + (20 if len(conf) >= 2 else 12 if conf else 0) + 5 * min(len(conf), 3)))
    status = "confirmé (multi-sources)" if len(conf) >= 2 else "renforcé" if conf else "préliminaire"
    level = 3 if score >= 0.7 else 2 if score >= 0.5 else 1 if score >= 0.3 else 0
    m = meta()
    return {
        "available": True, "score_pct": round(100 * score), "level": level,
        "level_fr": ["faible", "modéré", "élevé", "très élevé"][level],
        "level_ar": ["ضعيف", "متوسط", "مرتفع", "مرتفع جداً"][level],
        "confidence_pct": confidence, "coverage_pct": round(100 * coverage), "agreement_pct": round(100 * agreement),
        "std_pct": round(100 * std, 1),
        "interval_68": [max(0, round(100 * (score - std))), min(100, round(100 * (score + std)))],
        "precision_pct": precision, "precision_status": status, "confirmations": conf,
        "model_cv": model_cv(),
        "sources": {k: {"score_pct": round(100 * v), "weight": WEIGHTS[k], "detail": d} for k, (v, d) in src.items()},
        "missing": [k for k in WEIGHTS if k not in src],
        "method": ("moyenne pondérée des sources disponibles ; écart-type = dispersion pondérée des sources autour "
                   "du score ; confiance = couverture des sources × accord entre elles ; précision = confiance "
                   "renforcée par les confirmations indépendantes (capteurs, satellite, citoyens)"),
        "honesty_fr": ("Le score de confiance mesure la quantité et la cohérence des données, pas une précision "
                       "mesurée. La précision réelle demande des feux algériens étiquetés. Modèle ML seul : "
                       f"exactitude en validation croisée {m.get('cv_accuracy')} ± {m.get('cv_accuracy_std')} "
                       f"(précision macro {m.get('cv_precision_macro')} ± {m.get('cv_precision_macro_std')}, "
                       f"{m.get('cv_folds')} plis ; référence naïve {m.get('baseline_accuracy')})."),
    }
