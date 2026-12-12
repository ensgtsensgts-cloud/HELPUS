"""Multi-agency login (RBAC) for the command center.

Each agency has its own account, set in server/.env:
    AUTH_PROTECTION_CIVILE=pc:motdepasse
    AUTH_FORETS=forets:motdepasse
    AUTH_GENDARMERIE=gn:motdepasse
    AUTH_CROISSANT_ROUGE=cra:motdepasse

After login the server gives a signed token (HMAC-SHA256, SECRET_KEY) that carries the role
and an expiry. Passwords and the secret never reach the browser; the token is checked on
every dashboard request. Roles decide what each agency may see and do.
"""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time

from fastapi import HTTPException, Request

TOKEN_TTL_S = int(os.getenv("TOKEN_TTL_H", "12")) * 3600
_SECRET = (os.getenv("SECRET_KEY") or secrets.token_hex(32)).encode()   # random secret = tokens reset on restart

ALL_STATUSES = ["new", "en_route", "controlled", "out", "false_alarm", "non_urgent"]

# The emojis are neutral badges: no official emblem is reproduced.
ROLES: dict[str, dict] = {
    "protection_civile": {
        "env": "AUTH_PROTECTION_CIVILE",
        "name_fr": "Protection Civile", "name_ar": "الحماية المدنية",
        "short": "PC", "emoji": "🚒", "color": "#e63946",
        "mission_fr": "Itinéraires des camions, points d'eau, intervention rapide",
        "mission_ar": "مسارات الشاحنات، نقاط الماء، التدخل السريع",
        "statuses": ALL_STATUSES,
        "actions": ["dispatch_team", "request_air_support", "water_resupply"],
        "permissions": ["view_all", "set_status", "dispatch", "simulate", "view_photos", "tower_ops",
                        "drone_ops", "suppression", "misting", "iot"],
    },
    "forets": {
        "env": "AUTH_FORETS",
        "name_fr": "Conservation des Forêts", "name_ar": "محافظة الغابات",
        "short": "CF", "emoji": "🌲", "color": "#2a9d8f",
        "mission_fr": "Couvert végétal, tours de guet, reboisement",
        "mission_ar": "الغطاء النباتي، أبراج المراقبة، إعادة التشجير",
        "statuses": ["controlled", "out", "false_alarm", "non_urgent"],
        "actions": ["tower_check", "send_forest_brigade", "reforest_plan", "burned_area_survey", "object_removed"],
        "permissions": ["view_all", "set_status_limited", "tower_ops", "simulate", "view_photos", "drone_ops",
                        "misting", "iot"],
    },
    "gendarmerie": {
        "env": "AUTH_GENDARMERIE",
        "name_fr": "Gendarmerie Nationale", "name_ar": "الدرك الوطني",
        "short": "GN", "emoji": "🛡️", "color": "#457b9d",
        "mission_fr": "Sécurité routière, fermeture des axes, enquête",
        "mission_ar": "أمن الطرق، غلق المحاور، التحقيق",
        "statuses": [],
        "actions": ["close_road", "open_road", "escort_convoy", "open_investigation", "zone_surveillance"],
        "permissions": ["view_all", "road_control", "investigation", "view_photos", "iot_view"],
    },
    "croissant_rouge": {
        "env": "AUTH_CROISSANT_ROUGE",
        "name_fr": "Croissant-Rouge Algérien", "name_ar": "الهلال الأحمر الجزائري",
        "short": "CRA", "emoji": "⛑️", "color": "#d62828",
        "mission_fr": "Évacuation, villages menacés, premiers secours",
        "mission_ar": "الإجلاء، القرى المهددة، الإسعافات الأولية",
        "statuses": [],
        "actions": ["start_evacuation", "first_aid_post", "shelter_open", "families_informed"],
        "permissions": ["view_all", "evacuation", "first_aid", "view_photos", "iot_view"],
    },
}

ACTION_LABELS = {
    "dispatch_team": ("Équipe d'intervention envoyée", "تم إرسال فرقة التدخل"),
    "request_air_support": ("Moyens aériens demandés", "طلب وسائل جوية"),
    "water_resupply": ("Ravitaillement en eau organisé", "تنظيم التزود بالماء"),
    "tower_check": ("Vérification par la tour de guet", "تحقق برج المراقبة"),
    "send_forest_brigade": ("Brigade forestière envoyée", "إرسال فرقة الغابات"),
    "reforest_plan": ("Zone ajoutée au plan de reboisement", "إضافة المنطقة لمخطط إعادة التشجير"),
    "burned_area_survey": ("Relevé de la zone brûlée (dNBR) demandé", "طلب مسح المنطقة المحروقة"),
    "close_road": ("Axe routier fermé", "غلق المحور الطرقي"),
    "open_road": ("Axe routier rouvert", "إعادة فتح المحور"),
    "escort_convoy": ("Escorte des engins assurée", "مرافقة الآليات"),
    "open_investigation": ("Enquête ouverte", "فتح تحقيق"),
    "start_evacuation": ("Évacuation lancée", "انطلاق الإجلاء"),
    "first_aid_post": ("Poste de premiers secours installé", "تنصيب مركز إسعافات أولية"),
    "shelter_open": ("Centre d'hébergement ouvert", "فتح مركز إيواء"),
    "families_informed": ("Familles informées", "إعلام العائلات"),
    "object_removed": ("Objet suspect / verre retiré, site nettoyé", "إزالة الجسم المشبوه / الزجاج وتنظيف المكان"),
    "zone_surveillance": ("Zone sous surveillance (suspicion d'acte criminel)", "المنطقة تحت المراقبة (شبهة فعل إجرامي)"),
}


# Inter-agency coordination: what one agency can ask another one, on an incident.
REQUESTS = {
    "road_closure": {"to": "gendarmerie", "fr": "Fermeture d'un axe routier", "ar": "غلق محور طرقي", "emoji": "🚧"},
    "escort": {"to": "gendarmerie", "fr": "Escorte des engins / axe des secours dégagé", "ar": "مرافقة الآليات وفتح طريق النجدة", "emoji": "🚓"},
    "evacuation": {"to": "croissant_rouge", "fr": "Évacuation des habitants menacés", "ar": "إجلاء السكان المهددين", "emoji": "🏃"},
    "first_aid": {"to": "croissant_rouge", "fr": "Poste de premiers secours / ambulances", "ar": "مركز إسعافات أولية / سيارات إسعاف", "emoji": "⛑️"},
    "water_support": {"to": "protection_civile", "fr": "Renfort en eau (camions-citernes)", "ar": "تعزيز مائي (شاحنات صهريج)", "emoji": "💧"},
    "fire_trucks": {"to": "protection_civile", "fr": "Renfort d'engins d'intervention", "ar": "تعزيز بآليات التدخل", "emoji": "🚒"},
    "tower_check": {"to": "forets", "fr": "Vérification par la tour de guet", "ar": "تحقق برج المراقبة", "emoji": "🗼"},
    "forest_brigade": {"to": "forets", "fr": "Brigade forestière et guide du terrain", "ar": "فرقة الغابات ودليل الميدان", "emoji": "🌲"},
    # sent automatically by the system for preventive alerts (not offered as buttons)
    "object_removal": {"to": "forets", "fr": "Retirer le pneu / l'objet suspect et nettoyer le site", "ar": "إزالة العجلة / الجسم المشبوه وتنظيف المكان", "emoji": "🛞", "system": True},
    "glare_check": {"to": "forets", "fr": "Vérifier le reflet (verre / miroir) : drone ou patrouille", "ar": "تفقد الانعكاس (زجاج / مرآة) بالدرون أو دورية", "emoji": "🔆", "system": True},
    "zone_security": {"to": "gendarmerie", "fr": "Sécuriser l'axe et surveiller la zone (suspicion d'acte criminel)", "ar": "تأمين المحور ومراقبة المنطقة (شبهة فعل إجرامي)", "emoji": "🚔", "system": True},
}
REQUEST_STATUSES = ("open", "ack", "done", "declined")


def requests_for(role: str) -> dict:
    """Requests this agency may send (never to itself)."""
    return {k: v for k, v in REQUESTS.items() if v["to"] != role and not v.get("system")}


def _accounts() -> dict[str, tuple[str, str]]:
    """role -> (username, password) for the accounts defined in .env."""
    out = {}
    for role, r in ROLES.items():
        raw = os.getenv(r["env"], "")
        if ":" in raw:
            user, pwd = raw.split(":", 1)
            if user.strip() and pwd:
                out[role] = (user.strip(), pwd)
    return out


def configured_roles() -> list[str]:
    return list(_accounts())


def public_roles() -> list[dict]:
    """For the login screen: names, colours, missions. Never usernames or passwords."""
    acc = _accounts()
    return [{"role": k, "name_fr": r["name_fr"], "name_ar": r["name_ar"], "short": r["short"], "emoji": r["emoji"],
             "color": r["color"], "mission_fr": r["mission_fr"], "mission_ar": r["mission_ar"],
             "configured": k in acc} for k, r in ROLES.items()]


def profile(role: str) -> dict:
    r = ROLES[role]
    return {"role": role, **{k: r[k] for k in ("name_fr", "name_ar", "short", "emoji", "color", "mission_fr",
                                               "mission_ar", "statuses", "actions", "permissions")},
            "action_labels": {a: ACTION_LABELS[a] for a in r["actions"]},
            "can_request": requests_for(role), "all_requests": REQUESTS,
            "agencies": {k: {"name_fr": v["name_fr"], "name_ar": v["name_ar"], "short": v["short"], "emoji": v["emoji"],
                             "color": v["color"]} for k, v in ROLES.items()}
                         | {"system": {"name_fr": "Help Us (automatique)", "name_ar": "Help Us (آلي)", "short": "Help Us",
                                       "emoji": "🤖", "color": "#f59e0b"}}}


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def make_token(role: str) -> str:
    body = _b64(json.dumps({"r": role, "exp": int(time.time()) + TOKEN_TTL_S, "n": secrets.token_hex(4)}).encode())
    sig = _b64(hmac.new(_SECRET, body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def check_token(token: str | None) -> str | None:
    """Role name if the token is valid and not expired."""
    if not token or "." not in token:
        return None
    body, sig = token.rsplit(".", 1)
    good = _b64(hmac.new(_SECRET, body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(sig, good):
        return None
    try:
        data = json.loads(_unb64(body))
    except (ValueError, json.JSONDecodeError):
        return None
    if data.get("exp", 0) < time.time() or data.get("r") not in ROLES:
        return None
    return data["r"]


def login(username: str, password: str) -> str | None:
    """Role if the credentials match an account (constant-time comparison)."""
    found = None
    for role, (u, p) in _accounts().items():
        ok_u = hmac.compare_digest(username.strip().encode(), u.encode())
        ok_p = hmac.compare_digest(password.encode(), p.encode())
        if ok_u and ok_p:
            found = role
    return found


def current_role(request: Request, token: str | None = None) -> str:
    """Role of the request (Authorization: Bearer <token>, or ?token= for SSE and photos)."""
    if not configured_roles():
        raise HTTPException(503, "Aucun compte d'agence dans .env (AUTH_PROTECTION_CIVILE=...)")
    h = request.headers.get("authorization", "")
    tok = h[7:] if h.lower().startswith("bearer ") else token
    role = check_token(tok)
    if not role:
        raise HTTPException(401, "session expirée, reconnectez-vous")
    return role


def require(role: str, permission: str) -> None:
    if permission not in ROLES[role]["permissions"]:
        raise HTTPException(403, f"permission « {permission} » réservée à une autre agence")
