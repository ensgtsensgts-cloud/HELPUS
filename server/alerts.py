"""Alert channels. All secrets come from environment variables (.env), never from the browser.

- Telegram : bot posts to the Protection Civile / Forêts group (photo + map link)
- E-mail   : SMTP (e.g. a Gmail account with an app password)
- SMS      : real SMS through an Android phone running "SMS Gateway for Android"
             (https://sms-gate.app), otherwise a simulated SMS shown on the dashboard

A NON-URGENT incident (limited thermal activity: barbecue, small stove...) is never pushed on
these channels: it only appears, greyed, on the dashboard. Satellite alerts always carry the
estimated area, the spread direction and the intensity.
"""
import asyncio
import os
import smtplib
from email.message import EmailMessage
from pathlib import Path

import httpx

import db
import geo

STATUS_FR = {"new": "Nouveau", "en_route": "Équipe en route", "controlled": "Maîtrisé",
             "out": "Éteint", "false_alarm": "Fausse alerte", "non_urgent": "Non urgent"}
SOURCE_FR = {"citizen": "citoyen (application)", "sms": "citoyen (SMS sans internet)",
             "mesh": "citoyen (relais hors réseau, mesh)", "satellite": "satellite NASA FIRMS",
             "tower": "capteur de tour de guet"}


def satellite_lines(sat: dict) -> list[str]:
    """The three mandatory satellite lines, French + Arabic."""
    out = []
    out.append(f"📐 Surface estimée : {sat['area_ha']} ha ({sat['pixels']} pixel(s) {'/'.join(sat['sensors'])}, majorant)"
               f" | المساحة المقدرة: {sat['area_ha']} هكتار")
    d = sat.get("direction")
    if d:
        out.append(f"🧭 Direction de propagation : {d['fr']} | اتجاه الانتشار: {d['ar']} ({d['basis']})")
    else:
        out.append("🧭 Direction de propagation : inconnue (pas de vent ni de pente) | اتجاه الانتشار: غير معروف")
    it = sat["intensity"]
    extra = f", dNBR {it['dnbr']}" if it.get("dnbr") is not None else ""
    out.append(f"🔥 Intensité : {it['fr'].upper()} (FRP max {it['max_frp_mw']} MW, total {it['sum_frp_mw']} MW{extra})"
               f" | الشدة: {it['ar']}")
    return out
LEVEL_FR = ["faible", "moyen", "élevé", "très élevé"]


def build_text(inc: dict, base_url: str) -> str:
    e = inc.get("enrichment") or {}
    w = e.get("weather") or {}
    lines = []
    tag = "[SIMULATION] " if inc.get("simulated") else ""
    cl = inc.get("classification") or {}
    lines.append(f"🔥 {tag}ALERTE FEU #{inc['id']} — {STATUS_FR.get(inc['status'], inc['status'])}")
    if cl:
        lines.append(f"Classification : {cl.get('label_fr')} | {cl.get('label_ar')}")
    lines.append(f"Source : {SOURCE_FR.get(inc.get('source'), inc.get('source') or 'citoyen')}")
    lines.append(f"Position : {inc['lat']:.5f}, {inc['lon']:.5f}")
    lines.append(f"Carte : https://maps.google.com/?q={inc['lat']:.5f},{inc['lon']:.5f}")
    last = (inc.get("reports") or [{}])[-1]
    if last.get("kind") or last.get("description"):
        lines.append(f"Signalement : {last.get('kind') or ''} {last.get('description') or ''}".strip())
    lines.append(f"Signalements : {inc['reports_count']}"
                 + (f" | IA photo : {last.get('ai_label')} {round((last.get('ai_score') or 0) * 100)} %"
                    if last.get("ai_label") else ""))
    if inc.get("satellite_confirmed"):
        lines.append("🛰️ Confirmé par satellite (NASA FIRMS)")
    if inc.get("sat"):
        lines.extend(satellite_lines(inc["sat"]))
    rl = inc.get("relay")
    if rl:
        up = rl.get("uplink") or {}
        medium = f"LoRa {float(os.getenv('LORA_FREQ_MHZ', '433')):g} MHz" if up.get("medium") == "lora" else "satellite (SBD)"
        lines.append(f"🗼 Certifié par {rl['tower']['name_fr']} — certificat {rl['cert_id']} via {medium}"
                     f" ({len(up.get('hops') or [])} saut(s), ~{up.get('latency_s')} s) [radio simulée]")
    sens = (rl or {}).get("sensors") or {}
    if sens.get("fusion", {}).get("verdict") == "confirmed":
        lines.append(f"🌡️ Capteurs de la tour : IR {sens['mlx90614']['ir_c']} °C, CO2 {sens['mhz19b']['co2_ppm']} ppm"
                     + (f", radar HB100 turbulence {sens['hb100']['turbulence']}" if (sens.get("hb100") or {}).get("alarm") else "")
                     + f" → {sens['fusion'].get('score', 2)}/3 [simulé]")
    tri = inc.get("triangulation") or {}
    if tri and not tri.get("provisional"):
        lines.append(f"🧭 Position triangulée : {tri.get('n')} relèvements boussole, dispersion {tri.get('spread_m')} m")
    elif tri.get("provisional"):
        lines.append("🧭 Position provisoire (1 seul relèvement, distance inconnue)")
    for d in inc.get("drones") or []:
        lines.append(f"🚁 Drone-in-a-Box {d['base']['name_fr'].split('— ')[-1]} : arrivée prévue en {d['eta_s'] // 60} min "
                     f"{d['eta_s'] % 60:02d} s, {d['capsules']} capsules extinctrices [drone simulé]")
    if w:
        now = w.get("now") or {}
        lines.append(f"Météo : {now.get('temp')}°C, HR {now.get('rh')} %, vent {now.get('wind_kmh')} km/h"
                     + (f" de secteur {geo.compass(now['wind_from_deg'])}" if now.get("wind_from_deg") is not None else "")
                     + f" — risque {LEVEL_FR[w.get('level', 0)]}")
    st = (e.get("stations") or [None])[0]
    if st:
        rt = e.get("route")
        lines.append(f"Caserne la plus proche : {st['name'] or 'Protection Civile'} ({st['dist_km']} km)"
                     + (f", ~{rt['minutes']} min par la route" if rt else ""))
    dw = e.get("downwind") or []
    if dw:
        lines.append("⚠️ Sous le vent : " + ", ".join(f"{p['name'] or p['type']} ({p['dist_km']} km)" for p in dw[:5]))
    wt = e.get("water") or []
    if wt:
        lines.append(f"💧 Point d'eau le plus proche : {wt[0]['dist_km']} km")
    lines.append(f"Suivi : {base_url}/dashboard.html#incident-{inc['id']}")
    return "\n".join(lines)


async def send_telegram(inc: dict, text: str, photo_path: Path | None) -> tuple[bool, str]:
    token, chat = os.getenv("TELEGRAM_BOT_TOKEN"), os.getenv("TELEGRAM_CHAT_ID")
    if not token or not chat:
        return False, "non configuré"
    base = f"https://api.telegram.org/bot{token}"
    try:
        async with httpx.AsyncClient(timeout=20) as c:
            if photo_path and photo_path.exists():
                with photo_path.open("rb") as f:
                    r = await c.post(f"{base}/sendPhoto", data={"chat_id": chat, "caption": text[:1000]},
                                     files={"photo": (photo_path.name, f, "image/jpeg")})
            else:
                r = await c.post(f"{base}/sendMessage", data={"chat_id": chat, "text": text})
            await c.post(f"{base}/sendLocation", data={"chat_id": chat, "latitude": inc["lat"], "longitude": inc["lon"]})
        return r.status_code == 200, f"HTTP {r.status_code}"
    except Exception as ex:
        return False, type(ex).__name__


def _send_email_sync(subject: str, text: str, photo_path: Path | None) -> tuple[bool, str]:
    host, to = os.getenv("SMTP_HOST"), os.getenv("ALERT_EMAIL_TO")
    if not host or not to:
        return False, "non configuré"
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = subject, os.getenv("SMTP_FROM", os.getenv("SMTP_USER", "")), to
    msg.set_content(text)
    if photo_path and photo_path.exists():
        msg.add_attachment(photo_path.read_bytes(), maintype="image", subtype="jpeg", filename=photo_path.name)
    try:
        with smtplib.SMTP(host, int(os.getenv("SMTP_PORT", "587")), timeout=20) as s:
            s.starttls()
            s.login(os.getenv("SMTP_USER", ""), os.getenv("SMTP_PASSWORD", ""))
            s.send_message(msg)
        return True, "envoyé"
    except Exception as ex:
        return False, type(ex).__name__


async def send_email(inc, text, photo_path):
    subject = f"{'[SIMULATION] ' if inc.get('simulated') else ''}ALERTE FEU #{inc['id']} — {inc['lat']:.4f}, {inc['lon']:.4f}"
    return await asyncio.to_thread(_send_email_sync, subject, text, photo_path)


async def send_sms(inc: dict) -> tuple[bool, str]:
    """Short SMS (160 chars). Real if SMS_GATEWAY_URL is set, otherwise simulated."""
    body = (f"FEU #{inc['id']} {inc['lat']:.4f},{inc['lon']:.4f} "
            f"maps.google.com/?q={inc['lat']:.4f},{inc['lon']:.4f}"
            + (" SAT-CONFIRME" if inc.get("satellite_confirmed") else ""))[:160]
    url, numbers = os.getenv("SMS_GATEWAY_URL"), [n.strip() for n in os.getenv("SMS_TO", "").split(",") if n.strip()]
    if not url or not numbers:
        return True, f"SIMULÉ → {body}"
    try:
        async with httpx.AsyncClient(timeout=20) as c:
            r = await c.post(url, json={"textMessage": {"text": body}, "phoneNumbers": numbers},
                             auth=(os.getenv("SMS_GATEWAY_USER", ""), os.getenv("SMS_GATEWAY_PASSWORD", "")))
        return r.status_code < 300, f"HTTP {r.status_code}"
    except Exception as ex:
        return False, type(ex).__name__


async def dispatch(inc: dict, base_url: str, photo_path: Path | None, reason: str) -> None:
    """Send on every channel in parallel and log each result. Non-urgent: dashboard only."""
    if inc.get("category") == "non_urgent":
        db.log_alert(inc["id"], "dashboard", True, "activité thermique limitée : aucune alerte externe (anti-fausse alerte)")
        return
    if inc.get("category") == "preventive":
        # preventive alert: no fire siren, no SMS; one Telegram message for Forêts / Gendarmerie
        cl = inc.get("classification") or {}
        text = (f"🟠 ALERTE PRÉVENTIVE (pas de feu) — incident #{inc['id']}"
                + (" [SIMULATION]" if inc.get("simulated") else "") + "\n"
                f"{cl.get('label_fr', '')}\n{cl.get('label_ar', '')}\n"
                f"📍 {inc['lat']:.5f}, {inc['lon']:.5f} — https://maps.google.com/?q={inc['lat']},{inc['lon']}\n"
                f"➡️ {cl.get('advice_fr', '')}\n"
                f"🖥️ {base_url}/dashboard.html#incident-{inc['id']}")
        res = await asyncio.gather(send_telegram(inc, text, photo_path), return_exceptions=True)
        ok, detail = (False, repr(res[0])) if isinstance(res[0], Exception) else res[0]
        db.log_alert(inc["id"], "telegram", ok, "préventif : " + detail)
        db.log_alert(inc["id"], "dashboard", True, "alerte préventive : orientée vers " +
                     " + ".join(cl.get("route_to") or []) + " (pas de sirène incendie)")
        return
    text = build_text(inc, base_url)
    if reason != "new":
        text = f"🔁 Mise à jour ({reason})\n" + text
    results = await asyncio.gather(send_telegram(inc, text, photo_path), send_email(inc, text, photo_path),
                                   send_sms(inc), return_exceptions=True)
    for ch, res in zip(("telegram", "email", "sms"), results):
        ok, detail = (False, repr(res)) if isinstance(res, Exception) else res
        db.log_alert(inc["id"], ch, ok, detail)
