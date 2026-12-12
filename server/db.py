"""SQLite storage.

incidents         one row per fire (several reports merge into one incident)
reports           one row per signal: citizen photo, SMS, mesh relay, satellite, watchtower sensor
alerts_log        every alert sent (Telegram, e-mail, SMS, LoRa/satellite relay)
incident_actions  what each agency did on an incident (RBAC dashboard)
coordination      requests from one agency to another (road closure, evacuation, water...)
mesh_seen         ids of reports already received through the off-grid mesh (no duplicates)
timeline          persistent journal per incident (post-fire report)
drone_missions    Drone-in-a-Box missions (simulated drones)
maintenance       IoT maintenance tasks scheduled from the dashboard
"""
import json
import os
import sqlite3
import time
from pathlib import Path

# DATA_DIR: put it on a persistent disk in the cloud (Render disk, VPS volume...). Default: server/data
DATA_DIR = Path(os.getenv("DATA_DIR") or (Path(__file__).parent / "data"))
DB_PATH = DATA_DIR / "helpus.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',          -- new | en_route | controlled | out | false_alarm | non_urgent
    category TEXT NOT NULL DEFAULT 'urgent',     -- urgent | non_urgent (limited thermal activity)
    source TEXT NOT NULL DEFAULT 'citizen',      -- citizen | sms | mesh | satellite | tower
    reports_count INTEGER NOT NULL DEFAULT 1,
    max_ai_score REAL,
    satellite_confirmed INTEGER NOT NULL DEFAULT 0,
    simulated INTEGER NOT NULL DEFAULT 0,
    classification TEXT,                          -- JSON: decision of vision.py + context
    relay TEXT,                                   -- JSON: watchtower certificate (LoRa / satellite)
    sat TEXT,                                     -- JSON: satellite analytics (area, direction, intensity)
    enrichment TEXT                               -- JSON: station, route, water, villages, weather, firms
);
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL REFERENCES incidents(id),
    created_at REAL NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    accuracy_m REAL,
    kind TEXT,                                    -- smoke | flames | spreading | satellite | tower
    description TEXT,
    ai_label TEXT,
    ai_score REAL,
    photo TEXT,                                   -- file name in data/photos
    reporter TEXT,                                -- anonymous device id
    channel TEXT DEFAULT 'online',                -- online | sms | mesh | satellite | tower
    vision TEXT                                   -- JSON: server image analysis
);
CREATE TABLE IF NOT EXISTS alerts_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    created_at REAL NOT NULL,
    channel TEXT NOT NULL,                        -- telegram | email | sms | lora | satellite | dashboard
    ok INTEGER NOT NULL,
    detail TEXT
);
CREATE TABLE IF NOT EXISTS incident_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    created_at REAL NOT NULL,
    role TEXT NOT NULL,
    action TEXT NOT NULL,
    note TEXT
);
CREATE TABLE IF NOT EXISTS coordination (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    from_role TEXT NOT NULL,
    to_role TEXT NOT NULL,
    kind TEXT NOT NULL,                           -- road_closure | evacuation | water_support ...
    status TEXT NOT NULL DEFAULT 'open',          -- open | ack | done | declined
    note TEXT
);
CREATE TABLE IF NOT EXISTS timeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER,
    created_at REAL NOT NULL,
    level TEXT,
    text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS drone_missions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    created_at REAL NOT NULL,
    data TEXT NOT NULL                            -- JSON: base, target, schedule, capsules, phase reached
);
CREATE TABLE IF NOT EXISTS maintenance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    node TEXT NOT NULL,
    task TEXT NOT NULL,
    due TEXT,
    role TEXT,
    status TEXT NOT NULL DEFAULT 'planned'        -- planned | done
);
CREATE TABLE IF NOT EXISTS mesh_seen (
    msg_id TEXT PRIMARY KEY,
    created_at REAL NOT NULL,
    incident_id INTEGER,
    hops TEXT
);
"""

# columns added after v3: added to an existing database on start
MIGRATIONS = [
    ("incidents", "category", "TEXT NOT NULL DEFAULT 'urgent'"),
    ("incidents", "source", "TEXT NOT NULL DEFAULT 'citizen'"),
    ("incidents", "classification", "TEXT"),
    ("incidents", "relay", "TEXT"),
    ("incidents", "sat", "TEXT"),
    ("reports", "channel", "TEXT DEFAULT 'online'"),
    ("reports", "vision", "TEXT"),
    ("reports", "azimuth_deg", "REAL"),
    ("reports", "obs_lat", "REAL"),
    ("reports", "obs_lon", "REAL"),
    ("reports", "azimuth_src", "TEXT"),
    ("incidents", "triangulation", "TEXT"),
    ("reports", "compass_mode", "TEXT"),          # v7: smoke | fire | spread | wind
    ("reports", "spread_deg", "REAL"),            # direction toward which the flames advance
    ("reports", "wind_from_deg", "REAL"),         # wind coming from (meteorological convention)
]

JSON_COLS = ("enrichment", "classification", "relay", "sat", "triangulation")


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


def init() -> None:
    with connect() as con:
        con.executescript(SCHEMA)
        for table, col, decl in MIGRATIONS:
            cols = {r["name"] for r in con.execute(f"PRAGMA table_info({table})")}
            if col not in cols:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")


def _loads(v):
    if not v:
        return None
    try:
        return json.loads(v)
    except (TypeError, ValueError):
        return None


def incident_to_dict(row: sqlite3.Row, con: sqlite3.Connection) -> dict:
    d = dict(row)
    for c in JSON_COLS:
        d[c] = _loads(d.get(c))
    d["satellite_confirmed"] = bool(d["satellite_confirmed"])
    d["simulated"] = bool(d["simulated"])
    reports = []
    for r in con.execute(
            "SELECT id, created_at, lat, lon, kind, description, ai_label, ai_score, photo, reporter, channel, vision, "
            "azimuth_deg, obs_lat, obs_lon, azimuth_src, compass_mode, spread_deg, wind_from_deg "
            "FROM reports WHERE incident_id=? ORDER BY created_at", (d["id"],)):
        r = dict(r)
        r["vision"] = _loads(r["vision"])
        reports.append(r)
    d["reports"] = reports
    d["alerts"] = [dict(r) for r in con.execute(
        "SELECT channel, ok, created_at, detail FROM alerts_log WHERE incident_id=? ORDER BY id", (d["id"],))]
    d["requests"] = [dict(r) for r in con.execute(
        "SELECT * FROM coordination WHERE incident_id=? ORDER BY id", (d["id"],))]
    d["drones"] = [{"id": r["id"], **_loads(r["data"])} for r in con.execute(
        "SELECT id, data FROM drone_missions WHERE incident_id=? ORDER BY id", (d["id"],))]
    d["actions"] = [dict(r) for r in con.execute(
        "SELECT role, action, note, created_at FROM incident_actions WHERE incident_id=? ORDER BY id", (d["id"],))]
    return d


def list_incidents(since_hours: float = 72) -> list[dict]:
    cutoff = time.time() - since_hours * 3600
    with connect() as con:
        rows = con.execute(
            "SELECT * FROM incidents WHERE updated_at>=? ORDER BY created_at DESC", (cutoff,)).fetchall()
        return [incident_to_dict(r, con) for r in rows]


def get_incident(incident_id: int) -> dict | None:
    with connect() as con:
        row = con.execute("SELECT * FROM incidents WHERE id=?", (incident_id,)).fetchone()
        return incident_to_dict(row, con) if row else None


def set_json(incident_id: int, column: str, value) -> None:
    if column not in JSON_COLS:
        raise ValueError(column)
    with connect() as con:
        con.execute(f"UPDATE incidents SET {column}=?, updated_at=? WHERE id=?",
                    (json.dumps(value, ensure_ascii=False) if value is not None else None, time.time(), incident_id))


def log_alert(incident_id: int, channel: str, ok: bool, detail: str = "") -> None:
    with connect() as con:
        con.execute("INSERT INTO alerts_log(incident_id, created_at, channel, ok, detail) VALUES (?,?,?,?,?)",
                    (incident_id, time.time(), channel, int(ok), detail[:500]))


def log_action(incident_id: int, role: str, action: str, note: str = "") -> None:
    with connect() as con:
        con.execute("INSERT INTO incident_actions(incident_id, created_at, role, action, note) VALUES (?,?,?,?,?)",
                    (incident_id, time.time(), role, action, note[:500]))


def mesh_seen(msg_id: str) -> int | None:
    """Incident id if this mesh message was already received, else None."""
    with connect() as con:
        row = con.execute("SELECT incident_id FROM mesh_seen WHERE msg_id=?", (msg_id,)).fetchone()
        return row["incident_id"] if row else None


def mesh_remember(msg_id: str, incident_id: int, hops: list) -> None:
    with connect() as con:
        con.execute("INSERT OR IGNORE INTO mesh_seen(msg_id, created_at, incident_id, hops) VALUES (?,?,?,?)",
                    (msg_id, time.time(), incident_id, json.dumps(hops, ensure_ascii=False)))


def add_request(incident_id: int, from_role: str, to_role: str, kind: str, note: str = "") -> dict:
    now = time.time()
    with connect() as con:
        cur = con.execute("INSERT INTO coordination(incident_id, created_at, updated_at, from_role, to_role, kind, note) "
                          "VALUES (?,?,?,?,?,?,?)", (incident_id, now, now, from_role, to_role, kind, note[:300]))
        return dict(con.execute("SELECT * FROM coordination WHERE id=?", (cur.lastrowid,)).fetchone())


def get_request(rid: int) -> dict | None:
    with connect() as con:
        r = con.execute("SELECT * FROM coordination WHERE id=?", (rid,)).fetchone()
        return dict(r) if r else None


def set_request_status(rid: int, status: str) -> dict:
    with connect() as con:
        con.execute("UPDATE coordination SET status=?, updated_at=? WHERE id=?", (status, time.time(), rid))
        return dict(con.execute("SELECT * FROM coordination WHERE id=?", (rid,)).fetchone())


def list_requests(since_hours: float = 72) -> list[dict]:
    cutoff = time.time() - since_hours * 3600
    with connect() as con:
        return [dict(r) for r in con.execute(
            "SELECT * FROM coordination WHERE updated_at>=? ORDER BY id DESC", (cutoff,))]


def add_timeline(incident_id: int | None, text: str, level: str = "info") -> None:
    with connect() as con:
        con.execute("INSERT INTO timeline(incident_id, created_at, level, text) VALUES (?,?,?,?)",
                    (incident_id, time.time(), level, text[:400]))


def get_timeline(incident_id: int) -> list[dict]:
    with connect() as con:
        return [dict(r) for r in con.execute(
            "SELECT created_at, level, text FROM timeline WHERE incident_id=? ORDER BY id", (incident_id,))]


def save_drone(mission: dict) -> int:
    with connect() as con:
        data = json.dumps({k: v for k, v in mission.items() if k != "id"}, ensure_ascii=False)
        if mission.get("id"):
            con.execute("UPDATE drone_missions SET data=? WHERE id=?", (data, mission["id"]))
            return mission["id"]
        cur = con.execute("INSERT INTO drone_missions(incident_id, created_at, data) VALUES (?,?,?)",
                          (mission["incident_id"], time.time(), data))
        return cur.lastrowid


def list_drones(since_hours: float = 24) -> list[dict]:
    cutoff = time.time() - since_hours * 3600
    with connect() as con:
        return [{"id": r["id"], **_loads(r["data"])} for r in con.execute(
            "SELECT id, data FROM drone_missions WHERE created_at>=? ORDER BY id DESC", (cutoff,))]


def add_maintenance(node: str, task: str, due: str, role: str) -> dict:
    with connect() as con:
        cur = con.execute("INSERT INTO maintenance(created_at, node, task, due, role) VALUES (?,?,?,?,?)",
                          (time.time(), node[:40], task[:200], due[:20], role))
        return dict(con.execute("SELECT * FROM maintenance WHERE id=?", (cur.lastrowid,)).fetchone())


def list_maintenance() -> list[dict]:
    with connect() as con:
        return [dict(r) for r in con.execute("SELECT * FROM maintenance ORDER BY status, due, id DESC")]


def set_maintenance_status(mid: int, status: str) -> None:
    with connect() as con:
        con.execute("UPDATE maintenance SET status=? WHERE id=?", (status, mid))
