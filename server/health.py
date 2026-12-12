"""Auto-diagnostic transmitter (v7): the server checks itself and its components every HEALTH_INTERVAL_S.

What is REALLY measured: database latency and size, free disk, SSE clients, background tasks alive,
which external services are configured and their last real delivery result (alerts_log), GIS layers
indexed, model file + its cross-validation, process uptime.
What is SIMULATED (no box installed yet): the watchtower heartbeats (battery, solar, radio, sensors).
They come from iot_maintenance / towers and are labelled "simulé".

Each run produces a compact heartbeat frame signed with HMAC-SHA256 (same SECRET_KEY as the tower
certificates), so a receiver can check it was not forged. The dashboard shows it in the IoT tab.
"""
import hashlib
import hmac
import os
import shutil
import time

import db
import gis_manager
import iot_maintenance
import towers
from ml import predictor

INTERVAL_S = int(os.getenv("HEALTH_INTERVAL_S", "30"))
_SECRET = (os.getenv("SECRET_KEY") or "help-us-demo").encode()
STARTED = time.time()
_seq = 0
_last: dict | None = None
_history: list[dict] = []          # last 20 runs (status + score) for the pulse strip


def _chk(cid, label, status, detail, value=None, simulated=False):
    return {"id": cid, "label": label, "status": status, "detail": detail, "value": value, "simulated": simulated}


def _db_check() -> list[dict]:
    out = []
    t0 = time.perf_counter()
    try:
        with db.connect() as con:
            n = con.execute("SELECT COUNT(*) FROM incidents").fetchone()[0]
            last = {r["channel"]: (r["ok"], r["created_at"]) for r in con.execute(
                "SELECT channel, ok, created_at FROM alerts_log WHERE id IN "
                "(SELECT MAX(id) FROM alerts_log GROUP BY channel)")}
        ms = (time.perf_counter() - t0) * 1000
        size_kb = db.DB_PATH.stat().st_size / 1024 if db.DB_PATH.exists() else 0
        out.append(_chk("db", "Base de données SQLite", "ok" if ms < 200 else "warn",
                        f"{ms:.1f} ms · {n} incident(s) · {size_kb:.0f} Ko", round(ms, 1)))
    except Exception as ex:      # noqa: BLE001
        out.append(_chk("db", "Base de données SQLite", "fault", f"erreur : {ex}"))
        last = {}
    try:
        du = shutil.disk_usage(db.DATA_DIR if db.DATA_DIR.exists() else ".")
        free = du.free / du.total * 100
        out.append(_chk("disk", "Disque (DATA_DIR)", "ok" if free > 10 else ("warn" if free > 3 else "fault"),
                        f"{du.free / 1e9:.1f} Go libres ({free:.0f} %)", round(free, 1)))
    except Exception as ex:      # noqa: BLE001
        out.append(_chk("disk", "Disque (DATA_DIR)", "warn", str(ex)))
    return out, last


def _service(cid, label, configured, last, channel):
    if not configured:
        return _chk(cid, label, "off", "non configuré (.env) : affiché seulement sur le tableau de bord")
    if channel in last:
        ok, t = last[channel]
        ago = int(time.time() - t)
        return _chk(cid, label, "ok" if ok else "warn",
                    f"configuré · dernier envoi {'réussi' if ok else 'ÉCHOUÉ'} il y a {ago // 60} min")
    return _chk(cid, label, "ok", "configuré · aucun envoi encore")


def run(ctx: dict | None = None) -> dict:
    """ctx: {'subscribers': int, 'tasks': {'firms': task|None, 'drones': task}}"""
    global _seq, _last
    ctx = ctx or {}
    t0 = time.perf_counter()
    checks, last = _db_check()
    subs = ctx.get("subscribers", 0)
    checks.append(_chk("sse", "Flux temps réel (SSE)", "ok", f"{subs} poste(s) connecté(s)", subs))
    for key, label in (("drones", "Superviseur drones"), ("firms", "Surveillance satellite FIRMS")):
        task = (ctx.get("tasks") or {}).get(key)
        if task is None:
            checks.append(_chk("task_" + key, label, "off", "inactif (clé non configurée)" if key == "firms" else "inactif"))
        else:
            alive = not task.done()
            checks.append(_chk("task_" + key, label, "ok" if alive else "fault", "tâche active" if alive else "tâche arrêtée !"))
    checks.append(_service("telegram", "Alerte Telegram", bool(os.getenv("TELEGRAM_BOT_TOKEN")), last, "telegram"))
    checks.append(_service("email", "Alerte e-mail", bool(os.getenv("SMTP_HOST")), last, "email"))
    checks.append(_service("sms", "Passerelle SMS", bool(os.getenv("SMS_GATEWAY_URL")), last, "sms"))
    if gis_manager.available():
        cat = gis_manager.catalog()
        n = len(cat.get("layers") or [])
        k = sum(1 for x in cat.get("layers") or [] if x.get("loaded"))
        checks.append(_chk("gis", "Couches SIG (4 wilayas)", "ok" if n else "warn", f"{n} couche(s), {k} indexée(s) en mémoire", n))
    else:
        checks.append(_chk("gis", "Couches SIG (4 wilayas)", "off", "dossier data_static/gis absent"))
    try:
        m = predictor.meta() or {}
        stt = predictor.state()
        cv = (f"CV {m.get('cv_accuracy')} ± {m.get('cv_accuracy_std')} sur {m.get('cv_folds')} plis "
              f"(référence {m.get('baseline_accuracy')})")
        checks.append(_chk("model", "Modèle HELP US", {"loaded": "ok", "file": "ok", "training": "warn"}.get(stt, "warn"),
                           {"loaded": "chargé · ", "file": "fichier présent · ", "training": "entraînement en cours · ",
                            "absent": "model.pkl absent (entraîné au 1er appel) · "}[stt] + cv))
    except Exception as ex:      # noqa: BLE001
        checks.append(_chk("model", "Modèle HELP US", "warn", str(ex)))

    # watchtower heartbeats (SIMULATED boxes)
    nodes = []
    for t in towers.TOWERS:
        n = iot_maintenance.node(t)
        st = towers.history_stats(t["id"])
        codes = [{"code": a["code"].upper(), "text": a.get("fr", a["code"]),
                  "level": {"crit": "fault", "warn": "warn"}.get(a.get("level"), "info")}
                 for a in n.get("alerts") or []]
        ir = st.get("ir_c") or {}
        if st.get("n", 0) >= 5 and ir.get("std") is not None and ir["std"] < 0.05:
            codes.append({"code": "S04", "text": "capteur IR figé (écart-type ≈ 0)", "level": "fault"})
        status = "fault" if any(c["level"] == "fault" for c in codes) else (
            "warn" if any(c["level"] == "warn" for c in codes) else "ok")
        nodes.append({"tower": t["id"], "name": t["name_fr"], "status": status, "simulated": True,
                      "battery_pct": n["battery"]["soc_pct"], "rssi_dbm": n["lora"]["rssi_dbm"],
                      "medium": n["lora"]["medium"], "hops": n["lora"]["hops"], "health_pct": n["health_pct"],
                      "codes": codes or [{"code": "OK00", "text": "auto-test OK", "level": "ok"}],
                      "samples": st.get("n", 0)})
    bad = [x for x in nodes if x["status"] != "ok"]
    checks.append(_chk("towers", "Tours de guet (heartbeat)", "ok" if not bad else
                       ("fault" if any(x["status"] == "fault" for x in bad) else "warn"),
                       f"{len(nodes) - len(bad)}/{len(nodes)} sans défaut (simulé)", len(nodes) - len(bad), simulated=True))

    rated = [c for c in checks if c["status"] != "off"]
    w = {"ok": 1.0, "warn": 0.5, "fault": 0.0}
    score = round(100 * sum(w[c["status"]] for c in rated) / max(1, len(rated)))
    overall = "fault" if any(c["status"] == "fault" for c in checks) else ("warn" if any(c["status"] == "warn" for c in checks) else "ok")
    _seq += 1
    ts = int(time.time())
    n_ok = sum(1 for c in rated if c["status"] == "ok")
    frame = f"HU-HB#{_seq}|{ts}|{overall.upper()}|{score}|{n_ok}/{len(rated)}|T{len(nodes) - len(bad)}/{len(nodes)}"
    sig = hmac.new(_SECRET, frame.encode(), hashlib.sha256).hexdigest()[:16]
    prev = _last["status"] if _last else None
    _last = {"seq": _seq, "ts": ts, "status": overall, "score": score, "checks": checks, "towers": nodes,
             "frame": frame, "signature": sig, "algo": "HMAC-SHA256 (16 premiers hex)",
             "uptime_s": int(time.time() - STARTED), "interval_s": INTERVAL_S,
             "run_ms": round((time.perf_counter() - t0) * 1000, 1), "changed": prev is not None and prev != overall,
             "previous": prev}
    _history.append({"seq": _seq, "ts": ts, "status": overall, "score": score})
    del _history[:-20]
    _last["history"] = list(_history)
    return _last


def last() -> dict | None:
    return _last
