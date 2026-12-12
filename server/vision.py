"""Server-side image analysis + context-aware classification.

Engine 1, YOLOv8 (ultralytics), used when:
  - the `ultralytics` package is installed (pip install -r requirements-vision.txt), and
  - YOLO_FIRE_MODEL points to fire/smoke weights (e.g. a YOLOv8 model trained on the public
    D-Fire dataset, classes "fire" and "smoke"), and
  - a GPU is present, or YOLO_ON_CPU=1 (default; yolov8n runs in ~0.1-0.5 s on a laptop CPU).
  Optional: YOLO_CONTEXT_MODEL=yolov8n.pt (COCO) adds people / chairs / tables / cars around
  the fire, a strong hint of a barbecue or picnic.

Engine 2, smart fallback (always available, Pillow + numpy): colour rules for flame pixels
(Chen et al. 2004: R > Rt, R >= G > B, saturation rule), grey low-saturation smoke pixels,
green and dry vegetation share, and how many cells of a 4x4 grid contain fire (spread).
It is used when YOLO is missing, too slow (VISION_TIMEOUT_S), or fails. Every answer says
which engine produced it.

The image class is only one input. `decide()` adds the context (forest around the point,
weather risk, number of witnesses, satellite, watchtower, what the citizen wrote) before the
final category: URGENT (immediate alert) or NON_URGENT "limited thermal activity"
(barbecue, small stove, small debris burning away from dense cover) = no alarm, an
awareness message instead.
"""
import io
import os
import re
import time

import numpy as np
from PIL import Image

VISION_ENGINE = os.getenv("VISION_ENGINE", "auto")          # auto | yolo | heuristic
YOLO_FIRE_MODEL = os.getenv("YOLO_FIRE_MODEL", "")
YOLO_CONTEXT_MODEL = os.getenv("YOLO_CONTEXT_MODEL", "")
YOLO_ON_CPU = os.getenv("YOLO_ON_CPU", "1") == "1"
VISION_TIMEOUT_S = float(os.getenv("VISION_TIMEOUT_S", "8"))

LABELS = {
    "wildfire": ("Feu de forêt probable", "حريق غابة محتمل"),
    "controlled_small": ("Activité thermique limitée", "نشاط حراري محدود"),
    "uncertain": ("À vérifier", "يحتاج تحقق"),
    "no_fire": ("Pas de feu visible", "لا توجد نار ظاهرة"),
}

_yolo = {"fire": None, "ctx": None, "error": None, "loaded": False}


# ------------------------------------------------------------------ YOLO engine
def _yolo_status() -> dict:
    if VISION_ENGINE == "heuristic":
        return {"usable": False, "why": "VISION_ENGINE=heuristic"}
    try:
        import ultralytics  # noqa: F401
    except ImportError:
        return {"usable": False, "why": "ultralytics non installé"}
    if not YOLO_FIRE_MODEL or not os.path.exists(YOLO_FIRE_MODEL):
        return {"usable": False, "why": "YOLO_FIRE_MODEL absent (poids feu/fumée)"}
    try:
        import torch
        gpu = bool(torch.cuda.is_available())
    except Exception:
        gpu = False
    if not gpu and not YOLO_ON_CPU:
        return {"usable": False, "why": "pas de GPU et YOLO_ON_CPU=0"}
    return {"usable": True, "gpu": gpu}


def engine_info() -> dict:
    st = _yolo_status()
    return {"engine": "yolov8" if st["usable"] else "heuristic", "yolo": st,
            "fire_model": os.path.basename(YOLO_FIRE_MODEL) if YOLO_FIRE_MODEL else None,
            "context_model": os.path.basename(YOLO_CONTEXT_MODEL) if YOLO_CONTEXT_MODEL else None}


def _load_yolo():
    if _yolo["loaded"]:
        return _yolo["fire"]
    _yolo["loaded"] = True
    try:
        from ultralytics import YOLO
        _yolo["fire"] = YOLO(YOLO_FIRE_MODEL)
        if YOLO_CONTEXT_MODEL:
            try:
                _yolo["ctx"] = YOLO(YOLO_CONTEXT_MODEL)
            except Exception as ex:
                _yolo["error"] = f"context: {type(ex).__name__}"
    except Exception as ex:
        _yolo["error"] = f"{type(ex).__name__}: {ex}"[:200]
        _yolo["fire"] = None
    return _yolo["fire"]


CONTEXT_OBJECTS = {"person", "chair", "dining table", "bench", "car", "truck", "bowl", "bottle", "cup",
                   "oven", "umbrella", "dog", "backpack"}


def _yolo_analyze(img: Image.Image) -> dict:
    model = _load_yolo()
    if model is None:
        raise RuntimeError(_yolo["error"] or "YOLO indisponible")
    w, h = img.size
    res = model.predict(img, verbose=False, conf=0.25)[0]
    names = res.names
    fire_area = smoke_area = 0.0
    fire_boxes = smoke_boxes = 0
    best = 0.0
    for b in res.boxes:
        cls = names[int(b.cls[0])].lower()
        x1, y1, x2, y2 = [float(v) for v in b.xyxy[0]]
        area = max(0.0, (x2 - x1) * (y2 - y1)) / (w * h)
        conf = float(b.conf[0])
        if "fire" in cls or "flame" in cls:
            fire_area += area
            fire_boxes += 1
            best = max(best, conf)
        elif "smoke" in cls:
            smoke_area += area
            smoke_boxes += 1
            best = max(best, conf)
    ctx_objects = []
    if _yolo["ctx"] is not None:
        r2 = _yolo["ctx"].predict(img, verbose=False, conf=0.35)[0]
        ctx_objects = sorted({r2.names[int(b.cls[0])] for b in r2.boxes} & CONTEXT_OBJECTS)
    veg = _vegetation(np.asarray(img.convert("RGB").resize((128, 128)), dtype=np.float32))
    feats = {"fire_ratio": round(min(fire_area, 1), 4), "smoke_ratio": round(min(smoke_area, 1), 4),
             "fire_boxes": fire_boxes, "smoke_boxes": smoke_boxes, "best_conf": round(best, 2),
             "context_objects": ctx_objects, **veg}
    if fire_boxes == 0 and smoke_boxes == 0:
        cls_ = "no_fire"
    elif fire_area >= 0.08 or smoke_area >= 0.25 or fire_boxes >= 3 or (smoke_boxes and fire_area >= 0.03):
        cls_ = "wildfire"
    elif fire_boxes <= 2 and fire_area < 0.03 and smoke_area < 0.1:
        cls_ = "controlled_small"
    else:
        cls_ = "uncertain"
    return {"class": cls_, "features": feats, "confidence": round(best, 2)}


# ------------------------------------------------------------------ fallback engine
def _vegetation(rgb: np.ndarray) -> dict:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    s = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1), 0)
    green = (g > r + 8) & (g > b + 8) & (s > 0.18) & (mx > 40)
    dry = (r > g) & (g > b) & (r < 200) & (r - b > 35) & (s > 0.25) & (s < 0.75) & (mx > 60) & (mx < 210)
    return {"green_ratio": round(float(green.mean()), 4), "dry_veg_ratio": round(float(dry.mean()), 4)}


def _heuristic(img: Image.Image) -> dict:
    im = img.convert("RGB")
    im.thumbnail((256, 256))
    rgb = np.asarray(im, dtype=np.float32)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    s = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1), 0)
    # flame pixels: Chen 2004 (R > 135, R >= G > B, saturation rule) + bright
    fire = (r > 150) & (r >= g) & (g > b) & (r - b > 70) & (s >= (255 - r) * 0.2 / 135) & (mx > 160)
    # smoke: grey, low saturation, mid brightness, not pure white
    grey = (np.abs(r - g) < 18) & (np.abs(g - b) < 22)
    smoke = grey & (s < 0.16) & (mx > 95) & (mx < 235)
    h, w = fire.shape
    cells = 0
    for i in range(4):
        for j in range(4):
            c = fire[i * h // 4:(i + 1) * h // 4, j * w // 4:(j + 1) * w // 4]
            if c.size and c.mean() > 0.02:
                cells += 1
    # smoke mostly in the upper half = column rising above the canopy
    smoke_top = float(smoke[: h // 2].mean())
    fr, sr = float(fire.mean()), float(smoke.mean())
    veg = _vegetation(rgb)
    feats = {"fire_ratio": round(fr, 4), "smoke_ratio": round(sr, 4), "smoke_top_ratio": round(smoke_top, 4),
             "fire_cells_4x4": cells, **veg}
    vegetated = veg["green_ratio"] + veg["dry_veg_ratio"]
    if fr < 0.003 and smoke_top < 0.15:
        cls_, conf = "no_fire", 0.6
    elif fr >= 0.06 or cells >= 4 or (sr >= 0.30 and smoke_top >= 0.25 and vegetated >= 0.10) \
            or (fr >= 0.02 and vegetated >= 0.25 and cells >= 2):
        cls_, conf = "wildfire", min(0.95, 0.55 + fr * 3 + cells * 0.05 + sr * 0.3)
    elif fr >= 0.003 and fr < 0.04 and cells <= 2 and smoke_top < 0.2:
        cls_, conf = "controlled_small", 0.55 + (0.15 if vegetated < 0.2 else 0)
    else:
        cls_, conf = "uncertain", 0.4
    return {"class": cls_, "features": feats, "confidence": round(conf, 2)}


def analyze_bytes(data: bytes) -> dict:
    """Image class with the engine used. Never raises: an unreadable image returns uncertain."""
    t0 = time.time()
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except Exception:
        return {"class": "uncertain", "engine": "none", "error": "image illisible", "features": {}}
    st = _yolo_status()
    fallback_reason = None if st["usable"] else st["why"]
    if st["usable"]:
        try:
            out = _yolo_analyze(img)
            out["engine"] = "yolov8" + ("-gpu" if st.get("gpu") else "-cpu")
            out["ms"] = round((time.time() - t0) * 1000)
            if out["ms"] / 1000 > VISION_TIMEOUT_S:
                out["note"] = "YOLO lent sur cette machine : envisager VISION_ENGINE=heuristic"
            return _label(out)
        except Exception as ex:
            fallback_reason = f"YOLO en erreur ({type(ex).__name__})"
    out = _heuristic(img)
    out["engine"] = "heuristic"
    out["fallback_reason"] = fallback_reason
    out["ms"] = round((time.time() - t0) * 1000)
    return _label(out)


def _label(out: dict) -> dict:
    fr, ar = LABELS[out["class"]]
    out["label_fr"], out["label_ar"] = fr, ar
    return out


# ------------------------------------------------------------------ context-aware decision
CONTROLLED_WORDS = re.compile(
    r"barbecue|bbq|m[ée]choui|grillade|brasero|camping|feu de camp|kanoun|canoun|poubelle|ordures|d[ée]chets|"
    r"r[ée]chaud|cuisine|شواء|شوا|مشوي|كانون|نفايات|زبل|الزبالة|ردم|حرق الأعشاب الصغيرة|طهي|طبخ|موقد|فحم|بربكيو",
    re.I)
DANGER_WORDS = re.compile(
    r"forêt|foret|for[eê]t|arbres|pins|propag|s'étend|s.etend|vent|énorme|enorme|gros|grand|maison|village|"
    r"غابة|الغابة|شجر|اشجار|أشجار|صنوبر|ينتشر|تنتشر|كبيرة|كبير|بزاف|دار|ديار|قرية|دوار|ريح",
    re.I)

AWARENESS = {
    "fr": ("Activité thermique limitée détectée (non urgente). Aucune alerte n'a été envoyée aux secours. "
           "Rappel : éteignez complètement votre feu avec de l'eau, jamais à moins de 200 m d'une forêt, "
           "et jamais par vent fort. Si le feu s'échappe, appelez le 14 immédiatement."),
    "ar": ("تم رصد نشاط حراري محدود (غير مستعجل). لم يتم إرسال إنذار للحماية المدنية. "
           "تذكير: أطفئ النار كاملاً بالماء، ولا تشعلها على بعد أقل من 200 م من الغابة، ولا في يوم الريح. "
           "إذا خرجت النار عن السيطرة اتصل بالرقم 14 فوراً."),
}


def decide(*, image: dict | None, kind: str = "", description: str = "", source: str = "citizen",
           forest_near: bool | None = None, weather_level: int | None = None, reports_count: int = 1,
           satellite: dict | None = None, tower: bool = False, danger_text: str | None = None,
           sensors: dict | None = None) -> dict:
    """Final category from the image class + context. Safety first: NON_URGENT only with clear
    evidence of a small controlled fire away from dense cover, and never when something escalates."""
    reasons, escalate = [], []
    img_cls = (image or {}).get("class")
    words_ctrl = bool(CONTROLLED_WORDS.search(description or ""))
    # danger words are read only in reports that do not describe a controlled fire
    # (a second witness saying "flames in the forest" must not be hidden by a first one saying "barbecue")
    words_danger = bool(DANGER_WORDS.search(danger_text if danger_text is not None else (description or "")))
    sat_small = bool(satellite and satellite.get("non_urgent_hint"))

    if img_cls:
        reasons.append(f"image : {LABELS[img_cls][0]} ({(image or {}).get('engine')})")
    ctx_obj = ((image or {}).get("features") or {}).get("context_objects") or []
    if ctx_obj:
        reasons.append("autour du feu : " + ", ".join(ctx_obj) + " (activité humaine encadrée probable)")
    if words_ctrl:
        reasons.append("description : feu domestique / barbecue / déchets")
    if forest_near is not None:
        reasons.append("couvert forestier à moins de 500 m" if forest_near else "pas de forêt dense à proximité (OSM)")

    # ---- preventive alerts (no fire siren): suspicious object / tyre, or solar glare on glass
    fire_seen = img_cls == "wildfire" or kind in ("flames", "spreading") or reports_count >= 3 or (
        satellite and not sat_small)
    if kind == "suspect" and not fire_seen:
        return {"category": "preventive", "label": "sabotage",
                "label_fr": "Alerte préventive — sabotage potentiel (pneu / objet suspect)",
                "label_ar": "إنذار وقائي أمني — احتمال تخريب (عجلة / جسم مشبوه)",
                "confidence": 0.7, "reasons": reasons + ["objet signalé par un citoyen, pas de feu visible"],
                "escalations": [], "route_to": ["forets", "gendarmerie"], "source": source,
                "advice_fr": "Forêts : enlever l'objet et nettoyer le site. Gendarmerie : sécuriser l'axe, surveiller la zone "
                             "(suspicion d'acte criminel), relever les indices.",
                "advice_ar": "الغابات: إزالة الجسم وتنظيف المكان. الدرك: تأمين المحور ومراقبة المنطقة (شبهة فعل إجرامي)."}
    glare = bool(sensors and (sensors.get("fusion") or {}).get("verdict") == "glare")
    if glare and not fire_seen and not words_danger:
        return {"category": "preventive", "label": "glare",
                "label_fr": "Alerte préventive — risque de reflet solaire / verre en forêt (foyer potentiel)",
                "label_ar": "تنبيه وقائي — خطر انعكاس شمسي / زجاج في الغابة (بؤرة اشتعال محتملة)",
                "confidence": 0.75,
                "reasons": reasons + [f"tour {sensors.get('tower')} : point chaud IR {sensors['mlx90614']['ir_c']} °C"
                                      + (" + éclat lumineux caméra" if (sensors.get("camera") or {}).get("flash") else "")
                                      + f", mais CO2 normal ({sensors['mhz19b']['co2_ppm']} ppm) et radar HB100 calme "
                                      f"(turbulence {sensors['hb100']['turbulence']})",
                                      "filtre anti-reflet : pas de combustion → pas d'alarme incendie"],
                "escalations": [], "route_to": ["forets"], "source": source,
                "advice_fr": "Forêts : envoyer le drone ou une patrouille pour retirer la bouteille / le miroir avant qu'il "
                             "n'allume un feu.",
                "advice_ar": "الغابات: إرسال الدرون أو دورية لإزالة الزجاجة / المرآة قبل أن تشعل حريقاً."}

    # what always makes it urgent
    if kind == "spreading":
        escalate.append("le témoin signale un feu qui se propage")
    if reports_count >= 3:
        escalate.append(f"{reports_count} témoins indépendants")
    if tower:
        escalate.append("détection certifiée par une tour de guet")
    if satellite and not sat_small:
        escalate.append("détection satellite significative")
    if img_cls == "wildfire":
        escalate.append("image : fumée dense / flammes étendues")
    if sensors and (sensors.get("fusion") or {}).get("verdict") == "confirmed":
        hb = sensors.get("hb100") or {}
        escalate.append(f"double vérification physique de la tour {sensors.get('tower')} : IR "
                        f"{sensors['mlx90614']['ir_c']} °C + CO2 {sensors['mhz19b']['co2_ppm']} ppm"
                        + (f" + radar HB100 (turbulence {hb.get('turbulence')}) = 3/3" if hb.get("alarm") else ""))
    elif sensors:
        reasons.append(f"capteurs de la tour {sensors.get('tower')} : {sensors['fusion']['verdict']} "
                       f"(IR {sensors['mlx90614']['ir_c']} °C, CO2 {sensors['mhz19b']['co2_ppm']} ppm)")
    if words_danger and (danger_text is not None or not words_ctrl):
        escalate.append("description : forêt, propagation ou habitations")
    if forest_near and (weather_level or 0) >= 2:
        escalate.append("forêt à proximité + risque météo élevé")

    small_evidence = img_cls == "controlled_small" or words_ctrl or sat_small
    if not escalate and small_evidence and not forest_near and kind != "flames_big":
        return {"category": "non_urgent", "label": "limited_thermal",
                "label_fr": "Activité thermique limitée (Non-Urgent)", "label_ar": "نشاط حراري محدود (Non-Urgent)",
                "confidence": round(max((image or {}).get("confidence", 0.5), 0.6 if words_ctrl else 0.5), 2),
                "reasons": reasons, "escalations": [], "awareness_fr": AWARENESS["fr"], "awareness_ar": AWARENESS["ar"],
                "source": source}
    if small_evidence and forest_near and not escalate:
        escalate.append("petit feu mais en forêt : interdit et dangereux, intervention préventive")
    verify = not escalate and img_cls in (None, "uncertain", "no_fire")
    return {"category": "urgent", "label": "wildfire",
            "label_fr": "Feu de forêt — alerte immédiate" + (" (à vérifier)" if verify else ""),
            "label_ar": "حريق غابة — إنذار فوري" + (" (يحتاج تحقق)" if verify else ""),
            "confidence": round((image or {}).get("confidence", 0.5) if img_cls == "wildfire" else 0.5, 2),
            "reasons": reasons, "escalations": escalate, "to_verify": verify, "source": source}
