"""Shared song queues and time-limited control for songbook events."""
import re
import time
import uuid

from superpresenter.services.song_search import normalize
from superpresenter.song_service_store import SONG_ID, ServiceError, latest_song


LEASE_SECONDS = 20
TITLE_SLIDE = -1
LAST_PART = -2


def event_key(name):
    return " ".join(re.findall(r"[^\W_]+", normalize(name)))


def event_state(db, event, now):
    queue = db.execute(
        """SELECT q.id AS entry, q.song_id AS id, q.revision, r.title, NULLIF(v.label, '') AS versionLabel
           FROM live_event_queue q JOIN song_revisions r
           ON (q.song_id, q.revision) = (r.song_id, r.revision)
           LEFT JOIN song_versions v ON v.song_id = q.song_id
           WHERE q.event_id = ? ORDER BY q.id""", (event["id"],),
    )
    return {
        "id": event["id"], "name": event["name"],
        "queue": [{key: value for key, value in dict(row).items() if value is not None} for row in queue],
        "activeEntry": event["active_entry"], "part": event["part"],
        "controlled": event["lease_until"] > now,
    }


def dispatch_event(db, method, path, payload):
    prefix = "/api/songbook/events"
    if path == prefix:
        if method == "GET":
            return [dict(row) for row in db.execute("SELECT id, name FROM live_events ORDER BY name_key")]
        if method == "POST":
            name = payload.get("name")
            if not isinstance(name, str) or not 1 <= len(name.strip()) <= 120 or not event_key(name):
                raise ServiceError(422, "Zadejte název akce o délce 1 až 120 znaků.")
            name = name.strip()
            key = event_key(name)
            if db.execute("SELECT 1 FROM live_events WHERE name_key = ?", (key,)).fetchone():
                raise ServiceError(409, "Akce s tímto názvem už existuje. Vyberte ji v seznamu.")
            identifier = str(uuid.uuid4())
            db.execute("INSERT INTO live_events (id, name, name_key) VALUES (?, ?, ?)", (identifier, name, key))
            return {"id": identifier, "name": name}

    match = re.fullmatch(prefix + r"/([0-9a-f-]{36})(?:/(queue(?:/remove)?|control|delete|songs/([0-9]{1,15})))?", path)
    if not match:
        raise ServiceError(404, "Akce není dostupná.")
    identifier, action, entry_id = match.groups()
    if method == "POST" and action == "delete":
        db.execute("DELETE FROM live_event_queue WHERE event_id = ?", (identifier,))
        db.execute("DELETE FROM live_events WHERE id = ?", (identifier,))
        return {"ok": True}
    event = db.execute("SELECT * FROM live_events WHERE id = ?", (identifier,)).fetchone()
    if not event:
        raise ServiceError(404, "Akce není dostupná.")
    now = time.time()
    if method == "GET" and action is None:
        return event_state(db, event, now)
    if method == "GET" and entry_id:
        stored = db.execute(
            """SELECT q.song_id AS id, q.revision, r.title, r.xml FROM live_event_queue q
               JOIN song_revisions r ON (q.song_id, q.revision) = (r.song_id, r.revision)
               WHERE q.event_id = ? AND q.id = ?""", (identifier, int(entry_id)),
        ).fetchone()
        if stored:
            return dict(stored)
        raise ServiceError(404, "Píseň ve frontě není dostupná.")
    if method == "POST" and action == "queue":
        song_id = payload.get("song")
        song = latest_song(db, song_id) if isinstance(song_id, str) and SONG_ID.fullmatch(song_id) else None
        if not song:
            raise ServiceError(404, "Píseň už v knihovně není dostupná.")
        cursor = db.execute("INSERT INTO live_event_queue (event_id, song_id, revision) VALUES (?, ?, ?)",
                            (identifier, song["id"], song["revision"]))
        return {"entry": cursor.lastrowid}
    if method == "POST" and action == "queue/remove":
        return remove_queue_entry(db, event, payload.get("entry"))
    if method == "POST" and action == "control":
        return control_event(db, event, payload, now)
    raise ServiceError(404, "Akce není dostupná.")


def remove_queue_entry(db, event, entry):
    if type(entry) is not int or not 1 <= entry < 10**15:
        raise ServiceError(422, "Neplatná položka fronty.")
    identifier = event["id"]
    removed = db.execute("DELETE FROM live_event_queue WHERE event_id = ? AND id = ?", (identifier, entry))
    if removed.rowcount and event["active_entry"] == entry:
        next_entry = db.execute(
            """SELECT coalesce(min(CASE WHEN id > ? THEN id END), max(id))
               FROM live_event_queue WHERE event_id = ?""", (entry, identifier),
        ).fetchone()[0]
        db.execute("UPDATE live_events SET active_entry = ?, part = 0 WHERE id = ?", (next_entry, identifier))
    return {"ok": True}


def check_control(session, payload, now, busy_message):
    token = payload.get("client")
    action = payload.get("action")
    if not isinstance(token, str) or not SONG_ID.fullmatch(token):
        raise ServiceError(422, "Neplatné připojení k přehrávání.")
    occupied = session is not None and session["lease_until"] > now
    is_controller = occupied and session["controller"] == token
    if action == "claim" and occupied and not is_controller:
        raise ServiceError(409, busy_message)
    if action in ("renew", "select", "part", "position") and not is_controller:
        raise ServiceError(409, "Přepínání už nemáte aktivní. Vyberte roli znovu.")
    return token, action


def control_event(db, event, payload, now):
    token, action = check_control(event, payload, now, "Někdo už v této akci přepíná.")
    identifier = event["id"]
    if action == "release":
        db.execute("""UPDATE live_events SET controller = NULL, lease_until = 0
                      WHERE id = ? AND controller = ?""", (identifier, token))
        return {"ok": True}
    if action not in ("claim", "renew", "select", "part"):
        raise ServiceError(422, "Neznámá akce přepínání.")

    entry, part = event["active_entry"], event["part"]
    if action == "select":
        entry = payload.get("entry")
        if type(entry) is not int or not db.execute(
            "SELECT 1 FROM live_event_queue WHERE event_id = ? AND id = ?", (identifier, entry)
        ).fetchone():
            raise ServiceError(422, "Píseň není v této frontě.")
        start = payload.get("start")
        if start not in (None, "title", "end"):
            raise ServiceError(422, "Neplatný začátek přehrávání.")
        part = TITLE_SLIDE if start == "title" else LAST_PART if start == "end" else 0
    if action == "part":
        part = payload.get("part")
        if entry is None or payload.get("entry") != entry or type(part) is not int or not TITLE_SLIDE <= part <= 16384:
            raise ServiceError(422, "Aktuální píseň se mezitím změnila.")
    db.execute(
        "UPDATE live_events SET controller = ?, lease_until = ?, active_entry = ?, part = ? WHERE id = ?",
        (token, now + LEASE_SECONDS, entry, part, identifier),
    )
    return {"ok": True}


def dispatch_playlist_playback(db, method, identifier, version, scope, payload):
    if scope is None:
        raise ServiceError(401, "Songbook access required.")
    playlist = db.execute("SELECT band_id FROM playlists WHERE id = ?", (identifier,)).fetchone()
    if playlist is None:
        raise ServiceError(404, "Playlist není dostupný.")
    band = playlist["band_id"]
    upcoming = "upcoming" if band == "default" else "upcoming:" + band
    if scope not in ("local", "playlist:" + identifier, upcoming) or method not in ("GET", "POST"):
        raise ServiceError(403, "Permission denied.")
    current = db.execute(
        "SELECT max(version) FROM playlist_versions WHERE playlist_id = ? AND state = 'confirmed'",
        (identifier,),
    ).fetchone()[0]
    if current != int(version):
        raise ServiceError(409, "Playlist se mezitím změnil. Otevřete termín znovu.")
    key = (identifier, current)
    session = db.execute("SELECT * FROM playlist_playback WHERE (playlist_id, version) = (?, ?)", key).fetchone()
    position, part = (session["position"], session["part"]) if session else (0, 0)
    now = time.time()
    if method == "GET":
        return {"position": position, "part": part, "controlled": bool(session and session["lease_until"] > now)}
    token, action = check_control(session, payload, now, "Někdo už v tomto playlistu přepíná.")
    if action == "release":
        db.execute("""UPDATE playlist_playback SET controller = NULL, lease_until = 0
                      WHERE (playlist_id, version) = (?, ?) AND controller = ?""", (*key, token))
        return {"ok": True}
    if action == "position":
        position, part = payload.get("position"), payload.get("part")
        if (type(part) is not int or not LAST_PART <= part <= 16384 or type(position) is not int
                or not 0 <= position < 100 or not db.execute(
                    "SELECT 1 FROM playlist_items WHERE (playlist_id, version, position) = (?, ?, ?)",
                    (*key, position),
                ).fetchone()):
            raise ServiceError(422, "Neplatná pozice přehrávání.")
    elif action not in ("claim", "renew"):
        raise ServiceError(422, "Neznámá akce přepínání.")
    db.execute(
        """INSERT INTO playlist_playback (playlist_id, version, position, part, controller, lease_until)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (playlist_id, version) DO UPDATE SET
           position = excluded.position, part = excluded.part, controller = excluded.controller,
           lease_until = excluded.lease_until""",
        (*key, position, part, token, now + LEASE_SECONDS),
    )
    return {"ok": True}
