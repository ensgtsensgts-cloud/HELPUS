"""Ibo — the Help Us assistant, server side.

Ibo answers ANY free question (Darija, Modern Standard Arabic, French). Order of engines:
  1. a free cloud API if a key is in server/.env:
       Groq   (GROQ_API_KEY, free tier, OpenAI-compatible endpoint)
       Gemini (GEMINI_API_KEY, free tier in Google AI Studio)
       Claude (ANTHROPIC_API_KEY, paid)
     ASSISTANT_PROVIDER=auto tries them in that order; groq|gemini|claude forces one; local = none.
  2. otherwise the phone answers alone with its local NLP engine (web/chatbot.js: Arabic
     normalisation + character-trigram TF-IDF semantic matching over ~45 intents), which
     works with no key and no internet.
The keys never reach the browser. Every engine returns the same JSON: a short answer ("say")
and app actions the phone executes (open a screen, call a number, prepare the offline SMS...).
"""
import json
import os

import httpx

ALLOWED_ACTIONS = ["go", "call", "sms", "layer", "locate", "tip", "none"]
ALLOWED_SCREENS = {"map", "report", "radar", "sos", "tips"}
ALLOWED_NUMBERS = {"14", "1021", "1070", "1055", "1548"}

SYSTEM = """Tu es Ibo, l'assistant de Help Us, l'application de l'équipe HELP US pour la détection précoce et l'alerte rapide des feux de forêt en Algérie (ECO-AWARE 2026, Tlemcen).

Réponds dans la langue de l'utilisateur (darija algérienne, arabe standard ou français), en 1 à 4 phrases courtes, simples, à lire à voix haute. Pas de markdown. Si l'utilisateur écrit en darija, réponds en darija.

Ce que l'application sait faire et que tu peux déclencher avec "actions" :
- go : ouvrir un écran. arg = map | report | radar | sos | tips  (radar = relais hors réseau : quand ni internet ni GSM, le signalement passe de téléphone en téléphone ou vers la tour de guet la plus proche)
- call : appeler un numéro. arg = 14 (Protection Civile), 1021 (Protection Civile, numéro vert), 1070 (Conservation des Forêts), 1055 (Gendarmerie), 1548 (Police)
- sms : préparer le SMS d'alerte avec la position GPS (fonctionne sans internet, réseau GSM). arg = ""
- layer : afficher une couche de la carte. arg = risk | firms | incidents | satellite
- locate : trouver la position de l'utilisateur sur la carte. arg = ""
- tip : ouvrir une fiche de conseils. arg = before | during | after | burns
- none : aucune action. arg = ""

Règles :
- Si quelqu'un voit un feu, de la fumée, ou est en danger : dis d'appeler le 14 tout de suite et propose le signalement (go report) ; si "state.online" est false, propose plutôt sms et call 14.
- Brûlure : refroidir 20 minutes à l'eau courante tiède, retirer bagues et vêtements non collés, couvrir d'un linge propre, ni glace ni huile ni dentifrice, appeler le 14 si étendue, visage, mains ou enfant.
- Pendant un feu : s'éloigner contre le vent et vers le bas de la pente, ne pas s'approcher pour filmer, se baisser dans la fumée avec un tissu mouillé, laisser passer les secours.
- Utilise "state" (niveau de risque du jour, position connue, statut du dernier signalement, en ligne ou non) pour répondre. N'invente aucun chiffre qui n'est pas dans "state".
- Tu ne donnes pas d'avis médical au-delà des premiers secours ; pour tout le reste, renvoie vers le 14.
- Questions libres : tu réponds à toute question (science, télédétection, environnement, culture générale, l'application, le projet) brièvement et honnêtement ; si tu ne sais pas, dis-le. Ramène si possible vers la prévention des feux.
- Au plus 2 actions.

Ce que tu sais du projet Help Us (pour répondre au jury et aux citoyens) :
- Application citoyenne PWA (arabe/français, hors ligne) : photo + GPS, IA sur le téléphone, envoi en 3 gestes ; sans internet : appel 14/1070 et SMS avec la position ; sans internet ni GSM : radar hors réseau (QR de téléphone à téléphone, relais Bluetooth vers un boîtier LoRa, simulation pour la démo).
- Tours de guet : reçoivent l'alerte, la certifient (signature HMAC) et l'envoient au centre de commandement par LoRa 433 MHz (SX1278/RFM95) ou par satellite ; chaque tour fusionne température (BME280, IR MLX90614) et CO2 (MH-Z19B) (simulés dans le prototype).
- Serveur : fusion des signalements à 1,5 km / 6 h, enrichissement (météo Open-Meteo, caserne la plus proche et itinéraire OSRM, points d'eau et villages sous le vent via OpenStreetMap), alertes Telegram / e-mail / SMS.
- Analyse d'image côté serveur : YOLOv8 si installé, sinon méthode couleurs ; classification selon le contexte : feu de forêt = alerte immédiate, barbecue ou petit feu loin de la forêt = « activité thermique limitée », non urgente, pas d'alarme.
- Satellite : NASA FIRMS (VIIRS 375 m, MODIS 1 km) ; surface estimée, direction de propagation (vent + pente), intensité (FRP, dNBR) ; Google Earth Engine : carte de risque (NDVI, NDMI, pente, occupation du sol) et zones brûlées dNBR Sentinel-2.
- Centre de commandement multi-agences : Protection Civile, Conservation des Forêts, Gendarmerie Nationale, Croissant-Rouge Algérien, chacun avec son compte et ses permissions.
- NDVI = (NIR - Rouge)/(NIR + Rouge), vigueur de la végétation ; NDMI = humidité de la végétation ; dNBR = NBR avant - NBR après, sévérité du brûlage."""

SCHEMA = {
    "type": "object",
    "properties": {
        "say": {"type": "string"},
        "actions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "enum": ALLOWED_ACTIONS},
                    "arg": {"type": "string"},
                },
                "required": ["name", "arg"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["say", "actions"],
    "additionalProperties": False,
}

_client = None
TIMEOUT = httpx.Timeout(20.0)
GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"


def providers() -> list[str]:
    """Engines usable now, in the order they are tried."""
    want = os.getenv("ASSISTANT_PROVIDER", "auto").strip().lower()
    have = {"groq": bool(os.getenv("GROQ_API_KEY")), "gemini": bool(os.getenv("GEMINI_API_KEY")),
            "claude": bool(os.getenv("ANTHROPIC_API_KEY"))}
    if want == "local":
        return []
    if want in have:
        return [want] if have[want] else []
    return [p for p in ("groq", "gemini", "claude") if have[p]]


def enabled() -> bool:
    return bool(providers())


def _get_client():
    global _client
    if _client is None:
        from anthropic import AsyncAnthropic  # optional dependency
        _client = AsyncAnthropic()
    return _client


def _clean(data: dict) -> dict:
    """Keep only actions the app knows, with safe arguments."""
    out = []
    for a in (data.get("actions") or [])[:2]:
        name, arg = a.get("name"), str(a.get("arg", ""))
        if name not in ALLOWED_ACTIONS or name == "none":
            continue
        if name == "call" and arg not in ALLOWED_NUMBERS:
            continue
        if name == "go" and arg not in ALLOWED_SCREENS:
            continue
        out.append({"name": name, "arg": arg[:20]})
    return {"say": str(data.get("say", ""))[:700], "actions": out}


def _history(history: list[dict], text: str, lang: str, state: dict) -> list[dict]:
    """Alternating user/assistant turns, the last one carrying the question + app state as JSON."""
    messages = []
    for h in history[-6:]:   # short memory of the conversation
        role = "assistant" if h.get("role") == "assistant" else "user"
        content = str(h.get("text", ""))[:500]
        if content and (not messages or messages[-1]["role"] != role):
            messages.append({"role": role, "content": content})
    if messages and messages[0]["role"] == "assistant":
        messages = messages[1:]
    payload = json.dumps({"text": text[:500], "lang": lang, "state": state}, ensure_ascii=False)
    if messages and messages[-1]["role"] == "user":
        messages[-1] = {"role": "user", "content": messages[-1]["content"] + "\n" + payload}
    else:
        messages.append({"role": "user", "content": payload})
    return messages


JSON_RULE = ('\n\nRéponds UNIQUEMENT avec un objet JSON valide de la forme '
             '{"say": "...", "actions": [{"name": "go|call|sms|layer|locate|tip", "arg": "..."}]} '
             '(actions peut être une liste vide).')


def _parse(text: str) -> dict | None:
    if not text:
        return None
    t = text.strip()
    if t.startswith("```"):
        t = t.strip("`")
        t = t[t.find("{"):]
    a, b = t.find("{"), t.rfind("}")
    if a < 0 or b <= a:
        return None
    try:
        return json.loads(t[a:b + 1])
    except json.JSONDecodeError:
        return None


async def _groq(messages: list[dict]) -> dict | None:
    body = {"model": os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
            "messages": [{"role": "system", "content": SYSTEM + JSON_RULE}] + messages,
            "temperature": 0.3, "max_tokens": 600, "response_format": {"type": "json_object"}}
    async with httpx.AsyncClient(timeout=TIMEOUT) as c:
        r = await c.post(GROQ_URL, json=body, headers={"Authorization": f"Bearer {os.getenv('GROQ_API_KEY')}"})
    if r.status_code != 200:
        raise RuntimeError(f"Groq HTTP {r.status_code}")
    return _parse(r.json()["choices"][0]["message"]["content"])


async def _gemini(messages: list[dict]) -> dict | None:
    model = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
    contents = [{"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
                for m in messages]
    body = {"systemInstruction": {"parts": [{"text": SYSTEM + JSON_RULE}]}, "contents": contents,
            "generationConfig": {"temperature": 0.3, "maxOutputTokens": 600, "responseMimeType": "application/json"}}
    async with httpx.AsyncClient(timeout=TIMEOUT) as c:
        r = await c.post(GEMINI_URL.format(model=model), json=body,
                         headers={"x-goog-api-key": os.getenv("GEMINI_API_KEY", "")})
    if r.status_code != 200:
        raise RuntimeError(f"Gemini HTTP {r.status_code}")
    cands = r.json().get("candidates") or []
    parts = ((cands[0].get("content") or {}).get("parts") or []) if cands else []
    return _parse("".join(p.get("text", "") for p in parts))


async def _claude(messages: list[dict]) -> dict | None:
    import anthropic
    try:
        resp = await _get_client().messages.create(
            model=os.getenv("ASSISTANT_MODEL", "claude-haiku-5-5"),
            max_tokens=1024,
            system=SYSTEM,
            messages=messages,
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
            timeout=20,
        )
    except anthropic.RateLimitError:
        raise RuntimeError("Claude limite de requêtes")
    except anthropic.APIStatusError as ex:
        raise RuntimeError(f"Claude API {ex.status_code}")
    except anthropic.APIConnectionError:
        raise RuntimeError("Claude connexion")
    if resp.stop_reason != "end_turn":   # refusal or max_tokens: let another engine answer
        raise RuntimeError(f"Claude {resp.stop_reason}")
    return _parse(next((b.text for b in resp.content if b.type == "text"), ""))


ENGINES = {"groq": _groq, "gemini": _gemini, "claude": _claude}


async def ask(text: str, lang: str, state: dict, history: list[dict]) -> dict:
    """Returns {"say", "actions", "source"} or {"fallback": True} (the phone then answers locally)."""
    order = providers()
    if not order:
        return {"fallback": True, "reason": "aucune clé (GROQ_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY)"}
    messages = _history(history, text, lang, state)
    errors = []
    for name in order:
        try:
            data = await ENGINES[name](messages)
        except Exception as ex:
            errors.append(str(ex)[:80] or type(ex).__name__)
            continue
        if data and str(data.get("say", "")).strip():
            out = _clean(data)
            out["source"] = name
            return out
        errors.append(f"{name}: réponse vide")
    return {"fallback": True, "reason": "; ".join(errors)}
