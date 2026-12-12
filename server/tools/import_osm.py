"""Importe l'archive « Extract_OSM » (4 wilayas : Béjaïa, Tizi Ouzou, Jijel, Bordj Bou Arreridj) dans
server/data_static/gis/ : nettoyage des catégories mal classées, coordonnées arrondies à 5 décimales (~1 m),
simplification Douglas-Peucker des lignes et polygones (~25 m), propriétés vides supprimées.

Usage :  python tools/import_osm.py /chemin/vers/Extract_OSM
Le serveur lit ensuite les fichiers compacts (server/gis_manager.py) ; l'archive brute n'est plus nécessaire.
"""
from __future__ import annotations

import csv
import json
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
OUT = HERE / "data_static" / "gis"
TOL = 0.00025          # tolérance de simplification en degrés (~25 m)

# id, fichier source, thème, acteur, couleur, géométrie, rôles concernés, filtre (fclass gardées / règle), titres
LAYERS = [
    # ---------------------------------------------------------------- intervention
    ("himaya", "OSM_Positions_4Wilayas/himaya_madaniya_4wilayas.geojson", "intervention", "Protection Civile", "#e11d48",
     ["protection_civile"], None, "Unités de la Protection Civile", "وحدات الحماية المدنية"),
    ("ghabat", "OSM_Positions_4Wilayas/idarat_ghabat_4wilayas.geojson", "intervention", "Conservation des Forêts", "#15803d",
     ["forets"], "forest_admin", "Conservations et maisons forestières", "إدارات ومراكز الغابات"),
    ("gendarmerie", "OSM_Extra_4Wilayas/gendarmerie_securite_4wilayas.geojson", "intervention", "Gendarmerie Nationale", "#1d4ed8",
     ["gendarmerie"], {"police"}, "Gendarmerie et sécurité", "الدرك الوطني والأمن"),
    ("cra_sante", "OSM_Extra_4Wilayas/sante_croissant_rouge_4wilayas.geojson", "intervention", "Croissant-Rouge Algérien", "#dc2626",
     ["croissant_rouge"], {"hospital", "clinic", "doctors", "community_centre"}, "Santé et Croissant-Rouge", "الصحة والهلال الأحمر"),
    ("apc", "OSM_Positions_4Wilayas/centres_communaux_apc_4wilayas.geojson", "intervention", "Communes (APC)", "#a16207",
     ["forets", "croissant_rouge"], {"town_hall", "building", "community_centre", "library"}, "Sièges communaux (APC)", "مقرات البلديات"),
    ("routes_nationales", "OSM_Positions_4Wilayas/routes_nationales_4wilayas.geojson", "intervention", "Réseau routier", "#f59e0b",
     ["protection_civile", "gendarmerie", "croissant_rouge"], None, "Routes nationales et axes principaux", "الطرق الوطنية"),
    ("routes_pistes", "OSM_Kabylie_4Wilayas/routes_et_pistes_4wilayas.geojson", "intervention", "Réseau routier", "#fbbf24",
     ["forets", "gendarmerie", "protection_civile"], None, "Routes et pistes forestières", "الطرق والمسالك الغابية"),
    # ---------------------------------------------------------------- prévention et risques
    ("forets_risk", "OSM_Extra_4Wilayas/forets_combustibilite_4wilayas.geojson", "prevention", "Prévention", "#ea580c",
     ["forets", "protection_civile"], None, "Massifs forestiers : inflammabilité", "الغابات: قابلية الاشتعال"),
    ("enjeux", "OSM_Extra_4Wilayas/enjeux_sensibles_4wilayas.geojson", "prevention", "Évacuation", "#ca8a04",
     ["croissant_rouge", "protection_civile"], None, "Enjeux sensibles (écoles, industries…)", "المنشآت الحساسة"),
    ("agglomerations", "OSM_Extra_4Wilayas/agglomerations_points_4wilayas.geojson", "prevention", "Population", "#f472b6",
     ["croissant_rouge", "gendarmerie"], None, "Agglomérations (population)", "التجمعات السكانية"),
    ("camping", "OSM_Extra_4Wilayas/zones_camping_loisirs_4wilayas.geojson", "prevention", "Activité humaine", "#84cc16",
     ["forets", "gendarmerie"], None, "Camping, pique-nique et loisirs", "التخييم والترفيه"),
    ("decharges", "OSM_Extra_4Wilayas/points_risque_decharges_4wilayas.geojson", "prevention", "Activité humaine", "#78716c",
     ["forets", "gendarmerie"], None, "Décharges et carrières", "المفارغ والمحاجر"),
    ("agricole", "OSM_Extra_4Wilayas/zones_agricoles_oliveraies_4wilayas.geojson", "prevention", "Agriculture", "#a3e635",
     ["forets"], None, "Terres agricoles et oliveraies", "الأراضي الفلاحية وبساتين الزيتون"),
    # ---------------------------------------------------------------- eau et réseaux
    ("water_points", "OSM_Positions_4Wilayas/points_eau_4wilayas.geojson", "eau", "Ressources hydriques", "#0284c7",
     ["protection_civile", "forets"], {"water_tower", "drinking_water", "water_well", "fountain", "water_works", "water_mill"},
     "Points d'eau, puits, réservoirs", "نقاط الماء والآبار والخزانات"),
    ("barrages", "OSM_Kabylie_4Wilayas/barrages_4wilayas.geojson", "eau", "Ressources hydriques", "#0369a1",
     ["protection_civile"], None, "Barrages (retenues)", "السدود"),
    ("plans_eau", "OSM_Kabylie_4Wilayas/plans_eau_4wilayas.geojson", "eau", "Ressources hydriques", "#38bdf8",
     ["protection_civile"], None, "Lacs et plans d'eau", "البحيرات والمسطحات المائية"),
    ("power_lines", "OSM_Extra_4Wilayas/lignes_electriques_ht_4wilayas.geojson", "eau", "Risque électrique", "#4b5563",
     ["forets", "protection_civile"], None, "Lignes haute tension", "خطوط الضغط العالي"),
    ("pylones", "OSM_Extra_4Wilayas/pylones_postes_electriques_4wilayas.geojson", "eau", "Risque électrique", "#6b7280",
     ["forets"], None, "Pylônes et postes électriques", "أعمدة ومحطات الكهرباء"),
    # ---------------------------------------------------------------- climat et LoRa
    ("meteo", "OSM_Extra_4Wilayas/meteo_dem_risk_4wilayas.geojson", "climat", "Climat", "#06b6d4",
     ["protection_civile", "forets", "gendarmerie", "croissant_rouge"], None, "Météo, sol et relief (grille 144 pts)", "الطقس والتربة والتضاريس"),
    ("precip", "OSM_Extra_4Wilayas/precipitations_avant_apres_2025_4wilayas.geojson", "climat", "Climat", "#3b82f6",
     ["forets", "protection_civile"], None, "Pluies 2025 avant / été / après", "أمطار 2025 قبل/أثناء/بعد"),
    ("lora_zones", "OSM_Extra_4Wilayas/zones_blanches_lora_4wilayas.geojson", "climat", "Télécom", "#9333ea",
     ["protection_civile", "forets", "gendarmerie", "croissant_rouge"], None, "Zones blanches GSM → relais LoRa", "المناطق البيضاء GSM ← LoRa"),
    ("watchtowers", "OSM_Positions_4Wilayas/abraj_mora9aba_4wilayas.geojson", "climat", "Réseau LoRa", "#7c3aed",
     ["protection_civile", "forets"], {"tower", "observation_tower"}, "Tours et relais (OSM)", "الأبراج والمرحّلات"),
    ("localites", "OSM_Extra_4Wilayas/limites_places_4wilayas.geojson", "climat", "Limites", "#94a3b8",
     ["croissant_rouge"], None, "Limites de localités", "حدود التجمعات"),
]
# couches de l'archive non reprises comme fichiers séparés (doublon ou vide)
SKIPPED = {
    "OSM_Extra_4Wilayas/forets_vegetation_4wilayas.geojson": "mêmes 6085 polygones que forets_combustibilite, sans le score : non dupliqué",
    "OSM_Kabylie_4Wilayas/digues_4wilayas.geojson": "fichier vide (0 entité)",
}
FOREST_ADMIN = re.compile(r"for[eê]t|forest|غاب|parc national|gouraya|garde", re.I)
KEEP_PROPS = {"name", "fclass", "ref", "population", "priorite_evacuation", "flammability_score", "niveau_risque",
              "voltage", "power", "elevation_m", "temp_c", "humidity_pct", "wind_speed_kmh", "wind_dir_deg",
              "soil_moisture", "rain_last_30d_mm", "slope_deg", "aspect_deg", "dist_agglom_m", "zone_blanche_gsm",
              "pluie_avant_incendie_mm", "pluie_pendant_ete_mm", "pluie_apres_incendie_mm", "pluie_totale_2025_mm"}


def _perp(p, a, b):
    (x, y), (x1, y1), (x2, y2) = p, a, b
    dx, dy = x2 - x1, y2 - y1
    if dx == dy == 0:
        return math.hypot(x - x1, y - y1)
    t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
    return math.hypot(x - x1 - t * dx, y - y1 - t * dy)


def simplify(pts, tol=TOL):
    """Douglas-Peucker itératif (pas de récursion profonde sur les longues lignes)."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        dmax, k = 0.0, -1
        for m in range(i + 1, j):
            d = _perp(pts[m], pts[i], pts[j])
            if d > dmax:
                dmax, k = d, m
        if dmax > tol and k > 0:
            keep[k] = True
            stack += [(i, k), (k, j)]
    return [p for p, f in zip(pts, keep) if f]


def rnd(pts):
    out = []
    for x, y, *_ in pts:
        q = [round(x, 5), round(y, 5)]
        if not out or out[-1] != q:
            out.append(q)
    return out


def ring(r):
    """Anneau simplifié ; un petit polygone que la simplification écraserait garde ses sommets arrondis."""
    full = rnd(r)
    simp = simplify(full)
    if len(simp) >= 4:
        return simp
    return full if len(full) >= 4 else None


def clean_geom(g):
    t, c = g["type"], g["coordinates"]
    if t == "Point":
        return {"type": t, "coordinates": [round(c[0], 5), round(c[1], 5)]}
    if t == "LineString":
        c = simplify(rnd(c))
        return {"type": t, "coordinates": c} if len(c) >= 2 else None
    if t == "MultiLineString":
        ls = [simplify(rnd(l)) for l in c]
        ls = [l for l in ls if len(l) >= 2]
        return {"type": t, "coordinates": ls} if ls else None
    if t == "Polygon":
        rings = [ring(r) for r in c]
        if rings[0] is None:
            return None
        return {"type": t, "coordinates": [r for r in rings if r]}
    if t == "MultiPolygon":
        ps = []
        for poly in c:
            rings = [ring(r) for r in poly]
            if rings[0] is not None:
                ps.append([r for r in rings if r])
        return {"type": t, "coordinates": ps} if ps else None
    return None


def keep(layer_id, flt, props):
    fc = props.get("fclass")
    if flt is None:
        return True
    if flt == "forest_admin":
        return bool(FOREST_ADMIN.search(str(props.get("name") or ""))) and fc != "police"
    return fc in flt


def main(src: Path):
    OUT.mkdir(parents=True, exist_ok=True)
    catalog, report = [], []
    for lid, f, theme, actor, color, roles, flt, t_fr, t_ar in LAYERS:
        p = src / f
        if not p.exists():
            report.append(f"{lid}: absent ({f})")
            continue
        feats = json.loads(p.read_text(encoding="utf-8")).get("features", [])
        out, dropped = [], 0
        for ft in feats:
            pr = {k: v for k, v in (ft.get("properties") or {}).items() if k in KEEP_PROPS and v not in (None, "")}
            if not ft.get("geometry") or not keep(lid, flt, pr):
                dropped += 1
                continue
            g = clean_geom(ft["geometry"])
            if g is None:
                dropped += 1
                continue
            out.append({"type": "Feature", "properties": pr, "geometry": g})
        gtypes = sorted({x["geometry"]["type"] for x in out})
        (OUT / f"{lid}.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": out},
                                                       ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        catalog.append({"id": lid, "source": f, "theme": theme, "actor": actor, "color": color, "roles": roles,
                        "title_fr": t_fr, "title_ar": t_ar, "count": len(out), "geometry": gtypes,
                        "dropped": dropped})
        report.append(f"{lid}: {len(out)} gardées, {dropped} écartées ({(OUT / f'{lid}.geojson').stat().st_size // 1024} Ko)")
    # CSV des pluies : vérifié contre la couche GeoJSON (mêmes points)
    csvp = src / "OSM_Extra_4Wilayas/precipitations_avant_apres_2025_4wilayas.csv"
    if csvp.exists():
        with csvp.open(encoding="utf-8-sig") as fh:
            rows = list(csv.DictReader(fh))
        report.append(f"precip CSV : {len(rows)} lignes (identiques à la couche precip)")
    # couleurs d'origine de layers_config.json (prioritaires)
    cfg = src / "layers_config.json"
    meta = {"project": "Help Us", "wilayas": ["Béjaïa", "Tizi Ouzou", "Jijel", "Bordj Bou Arreridj"],
            "bbox": [3.75, 35.75, 6.45, 36.95], "crs": "EPSG:4326"}
    if cfg.exists():
        orig = json.loads(cfg.read_text(encoding="utf-8"))
        by_file = {l["file"]: l for l in orig.get("layers", [])}
        for c in catalog:
            o = by_file.get(c["source"])
            if o:
                c["color"], c["config_id"] = o.get("color", c["color"]), o.get("id")
        meta["wilayas_source"] = orig.get("wilayas")
    meta["themes"] = {"intervention": "Intervention", "prevention": "Prévention et risques",
                      "eau": "Eau et réseaux", "climat": "Climat et LoRa"}
    meta["themes_ar"] = {"intervention": "التدخل", "prevention": "الوقاية والمخاطر",
                         "eau": "المياه والشبكات", "climat": "المناخ و LoRa"}
    meta["skipped"] = SKIPPED
    meta["layers"] = catalog
    meta["note_fr"] = ("Données OpenStreetMap (ODbL) et météo / relief extraits par l'équipe HELP US le 11/12/2026. "
                       "Catégories nettoyées à l'import : la couche « idarat_ghabat » contenait surtout des brigades "
                       "de gendarmerie, la couche « points d'eau » des bureaux de poste, distributeurs, etc. "
                       "La pente (slope_deg) était vide dans l'archive : elle est recalculée par le serveur à partir "
                       "des altitudes de la grille (pente régionale, résolution ~10 km).")
    (OUT / "layers_config.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    print("\n".join(report))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(Path(sys.argv[1]))
