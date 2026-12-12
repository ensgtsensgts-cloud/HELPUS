"""Modèle HELP US — entraîne un classifieur de taille d'incendie (Petit / Moyen / Grand)
et un régresseur de superficie, à partir de data.csv (66 feux documentés, 2000–2024,
avec météo du jour du feu et indices Landsat NDVI / NBR / dNBR).

Usage :  cd server/ml && python train_model.py
Sorties : model.pkl (utilisé par /api/predict-risk) et model_meta.json (métriques).

Les métriques sont calculées en validation croisée répétée (5 plis × 10) et comparées
à un modèle naïf (classe la plus fréquente) : c'est ce qui permet de dire honnêtement
au jury si le modèle apprend quelque chose.
"""
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.dummy import DummyClassifier
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.model_selection import RepeatedKFold, RepeatedStratifiedKFold, cross_val_score, cross_validate

HERE = Path(__file__).parent
FEATURES = ["AirTemp_C", "Humidity_pct", "WindSpeed_ms", "Rain_30d_before_mm", "Month"]
ACRE_TO_HA = 0.404686


def train(verbose: bool = True) -> dict:
    df = pd.read_csv(HERE / "data.csv", parse_dates=["Fire_Date"])
    df["Month"] = df.Fire_Date.dt.month
    d = df.dropna(subset=FEATURES).copy()

    # classes de taille : petit / moyen / grand (terciles de la superficie)
    q = d.Area_Acres.quantile([1 / 3, 2 / 3]).values
    d["cls"] = pd.cut(d.Area_Acres, [-1, q[0], q[1], 1e9], labels=["Petit", "Moyen", "Grand"])
    X, y = d[FEATURES], d.cls.astype(str)

    cv = RepeatedStratifiedKFold(n_splits=5, n_repeats=10, random_state=0)
    clf = RandomForestClassifier(300, max_depth=4, min_samples_leaf=3, random_state=0)
    # 5 plis x 10 répétitions = 50 évaluations : moyenne ET écart-type réels entre les plis
    cvr = cross_validate(clf, X, y, cv=cv, scoring=["accuracy", "precision_macro"])
    accs, precs = cvr["test_accuracy"], cvr["test_precision_macro"]
    acc = accs.mean()
    bases = cross_val_score(DummyClassifier(strategy="most_frequent"), X, y, cv=cv)
    base = bases.mean()

    reg = RandomForestRegressor(300, max_depth=4, min_samples_leaf=3, random_state=0)
    r2 = cross_val_score(reg, X, np.log10(d.Area_Acres),
                         cv=RepeatedKFold(n_splits=5, n_repeats=10, random_state=0), scoring="r2").mean()

    clf.fit(X, y)
    reg.fit(X, np.log10(d.Area_Acres))
    joblib.dump({"clf": clf, "reg": reg, "features": FEATURES}, HERE / "model.pkl")

    sev = df.dropna(subset=["dNBR"]).dNBR
    severity = pd.cut(sev, [-9, .1, .27, .44, .66, 9],
                      labels=["Non brûlé", "Faible", "Modéré-bas", "Modéré-haut", "Élevé"]).value_counts().to_dict()

    meta = {
        "n": int(len(d)),
        "thresholds_acres": [float(q[0]), float(q[1])],
        "thresholds_ha": [round(float(q[0]) * ACRE_TO_HA), round(float(q[1]) * ACRE_TO_HA)],
        "cv_accuracy": round(float(acc), 3),
        "cv_accuracy_std": round(float(accs.std(ddof=1)), 3),
        "cv_precision_macro": round(float(precs.mean()), 3),
        "cv_precision_macro_std": round(float(precs.std(ddof=1)), 3),
        "cv_folds": int(len(accs)),
        "cv_scheme": "RepeatedStratifiedKFold 5 plis x 10 répétitions",
        "baseline_accuracy": round(float(base), 3),
        "baseline_accuracy_std": round(float(bases.std(ddof=1)), 3),
        "cv_r2_log_area": round(float(r2), 3),
        "skill_over_baseline": round(float(acc - base), 3),
        "importance": {k: round(float(v), 3) for k, v in zip(FEATURES, clf.feature_importances_)},
        "class_counts": {k: int(v) for k, v in d.cls.value_counts().items()},
        "dnbr_severity_counts": {str(k): int(v) for k, v in severity.items()},
    }
    (HERE / "model_meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    if verbose:
        print(json.dumps(meta, indent=2, ensure_ascii=False))
    return meta


if __name__ == "__main__":
    train()
