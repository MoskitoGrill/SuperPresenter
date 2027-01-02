"""Local HTTP API and operator commands for the private song library."""

import argparse
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
import uuid
from datetime import date, datetime, timezone
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from superpresenter.services.song_search import excerpt, normalize as normalize_song_search
from superpresenter.live_events import dispatch_event, dispatch_playlist_playback
from superpresenter.song_service_review import deadline_passed, has_review_changes, review_snapshot, validate_snapshot

from superpresenter.song_service_store import (
    MAX_XML, SONG_ID, ServiceError, copy_database, database, import_library,
    latest_song, migrate, save_song, song_document,
)

SESSION_SECONDS = 12 * 60 * 60
MAX_JSON = 6 * MAX_XML + 1024
ROLES = ("leader", "member", "desktop")
EXTERNAL_PASSWORD = "@external"
HAS_CONFIRMED_SONGS = """EXISTS (SELECT 1 FROM playlist_items i
    WHERE i.playlist_id = p.id AND i.version = (
        SELECT max(v.version) FROM playlist_versions v
        WHERE v.playlist_id = p.id AND v.state = 'confirmed'
    ))"""


def password_digest(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64 * MAX_XML)


def add_account(db, username, role, password=None):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_.@-]{0,127}", username):
        raise ValueError("Use a lowercase username of up to 128 characters.")
    credential = None
    if role != "desktop":
        if not isinstance(password, str) or not 12 <= len(password) <= 256:
            raise ValueError("Password must have 12 to 256 characters.")
        salt = secrets.token_bytes(16)
        credential = f"{salt.hex()}:{password_digest(password, salt).hex()}"
    db.execute("INSERT INTO accounts(username, role, password) VALUES (?, ?, ?)", (username, role, credential))
    if role == "desktop":
        return issue_token(db, username, None)


def token_digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def issue_token(db, username, expires):
    token = secrets.token_urlsafe(32)
    db.execute("INSERT INTO tokens VALUES (?, ?, ?)", (token_digest(token), username, expires))
    return token


def login(db, payload):
    username, password = payload.get("username"), payload.get("password")
    if not isinstance(username, str) or not isinstance(password, str) or len(password) > 256:
        raise ServiceError(401, "Invalid credentials.")
    row = db.execute("SELECT password FROM accounts WHERE username = ? AND enabled = 1", (username,)).fetchone()
    credential = row["password"] if row else None
    if credential == EXTERNAL_PASSWORD:
        credential = None
    salt, digest = credential.split(":") if credential else ("00" * 16, "00" * 64)
    if not hmac.compare_digest(password_digest(password, bytes.fromhex(salt)).hex(), digest) or not credential:
        raise ServiceError(401, "Invalid credentials.")
    now = int(time.time())
    db.execute("DELETE FROM tokens WHERE expires_at <= ?", (now,))
    return {"token": issue_token(db, username, now + SESSION_SECONDS), "expiresIn": SESSION_SECONDS}


def authenticate(db, token):
    row = db.execute(
        """SELECT a.username, a.role FROM tokens t JOIN accounts a USING (username)
           WHERE t.digest = ? AND a.enabled = 1 AND (t.expires_at IS NULL OR t.expires_at > ?)""",
        (token_digest(token), int(time.time())),
    ).fetchone()
    if row is None:
        raise ServiceError(401, "Authentication required.")
    return row


def require_role(account, role):
    if account["role"] != role:
        raise ServiceError(403, "Permission denied.")


def nonnegative_int(value):
    if type(value) is not int or not 0 <= value < 2**63 - 1:
        raise ValueError("Expected a non-negative integer.")
    return value


def playlist_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError("Expected a date in YYYY-MM-DD format.")
    return date.fromisoformat(value).isoformat()


def band_id(value):
    if not isinstance(value, str) or (value != "default" and not SONG_ID.fullmatch(value)):
        raise ValueError("Invalid band ID.")
    return value.lower()


def desktop_band(db, account):
    row = db.execute("SELECT band_id FROM desktop_bands WHERE username = ?", (account["username"],)).fetchone()
    return row["band_id"] if row else "default"


def save_band(db, payload, identifier=None):
    name = payload.get("name")
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 100:
        raise ServiceError(422, "Zadejte název kapely o délce 1 až 100 znaků.")
    name = name.strip()
    if any(row["name"].casefold() == name.casefold() and row["id"] != identifier
           for row in db.execute("SELECT id, name FROM bands")):
        raise ServiceError(422, "Kapela s tímto názvem už existuje.")
    if identifier is None:
        identifier = str(uuid.uuid4())
        db.execute("INSERT INTO bands VALUES (?, ?)", (identifier, name))
    elif not db.execute("UPDATE bands SET name = ? WHERE id = ?", (name, identifier)).rowcount:
        raise ServiceError(404, "Band not found.")
    return {"id": identifier, "name": name}


def playlist_version(db, playlist_id, state):
    return db.execute(
        """SELECT version, source_draft FROM playlist_versions WHERE playlist_id = ? AND state = ?
           ORDER BY version DESC LIMIT 1""", (playlist_id, state),
    ).fetchone()


def playlist_view(db, playlist, state):
    current = playlist_version(db, playlist["id"], state)
    if current is None:
        raise ServiceError(404, "Playlist not found.")
    items = db.execute(
        """SELECT i.song_id AS id, i.song_revision AS revision, i.arrangement, r.title,
                  i.snapshot_xml IS NOT NULL AS merged,
                  coalesce(i.snapshot_xml, r.xml) AS xml,
                  EXISTS(SELECT 1 FROM song_versions v WHERE v.family_id = i.song_id) AS is_base
           FROM playlist_items i JOIN song_revisions r
              ON (i.song_id, i.song_revision) = (r.song_id, r.revision)
           WHERE i.playlist_id = ? AND i.version = ? ORDER BY i.position""",
        (playlist["id"], current["version"]),
    )
    results = []
    for row in items:
        item = dict(row)
        if item.pop("is_base"):
            item["versionLabel"] = "Výchozí"
        merged = item.pop("merged")
        if merged or "song-version=" in item["xml"]:
            root = ET.fromstring(item["xml"])
            if merged:
                item["title"] = root.get("name", "")
            if label := root.get("song-version"):
                item.update(versionLabel=label, familyTitle=root.get("song-family-title", item["title"]))
        results.append(item)
    band = db.execute("SELECT name FROM bands WHERE id = ?", (playlist["band_id"],)).fetchone()
    event = db.execute("SELECT name FROM playlist_events WHERE sunday = ? AND band_id = ?",
                       (playlist["sunday"], playlist["band_id"])).fetchone()
    return {**dict(playlist), "bandName": band["name"], "eventName": event["name"] if event else None,
            "version": current["version"],
            "sourceDraft": confirmed_source(db, playlist["id"], current) if state == "confirmed" else None,
            "state": state, "items": results}


def write_playlist(db, playlist_id, state, username, items, source_draft=None):
    version = db.execute(
        "SELECT coalesce(max(version), 0) + 1 FROM playlist_versions WHERE playlist_id = ?",
        (playlist_id,),
    ).fetchone()[0]
    db.execute(
        "INSERT INTO playlist_versions(playlist_id, version, state, created_by, source_draft) VALUES (?, ?, ?, ?, ?)",
        (playlist_id, version, state, username, source_draft),
    )
    db.executemany(
        """INSERT INTO playlist_items(playlist_id, version, position, song_id, song_revision, arrangement, snapshot_xml)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        ((playlist_id, version, position, *item) for position, item in enumerate(items)),
    )


def store_draft(db, payload, account):
    sunday = playlist_date(payload.get("sunday"))
    band = band_id(payload.get("band", "default"))
    if not db.execute("SELECT 1 FROM bands WHERE id = ?", (band,)).fetchone():
        raise ServiceError(404, "Band not found.")
    expected = nonnegative_int(payload.get("expectedVersion"))
    items = payload.get("items")
    if not isinstance(items, list) or len(items) > 100:
        raise ValueError("Expected a list of at most 100 playlist items.")
    pinned = []
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("Expected a playlist item object.")
        song_id, arrangement = item.get("id"), item.get("arrangement", "default")
        if band != "default" and arrangement != "band:" + band:
            raise ServiceError(422, "Položka musí používat pořadí vybrané kapely.")
        revision = nonnegative_int(item.get("revision"))
        if not isinstance(song_id, str) or not SONG_ID.fullmatch(song_id):
            raise ValueError("Expected a song ID.")
        if not isinstance(arrangement, str) or not arrangement.strip() or len(arrangement) > 256:
            raise ValueError("Expected an arrangement name.")
        song_id = song_id.lower()
        if not db.execute("SELECT 1 FROM song_revisions WHERE song_id = ? AND revision = ?",
                          (song_id, revision)).fetchone():
            raise ServiceError(404, "Song revision not found.")
        pinned.append((song_id, revision, arrangement, None))

    playlist = db.execute("SELECT * FROM playlists WHERE sunday = ? AND band_id = ?", (sunday, band)).fetchone()
    if "expectedPlaylistId" in payload and payload["expectedPlaylistId"] != (playlist["id"] if playlist else None):
        raise ServiceError(409, "Playlist draft has moved.")
    if playlist is None:
        playlist_id = str(uuid.uuid4())
        db.execute("INSERT INTO playlists VALUES (?, ?, ?)", (playlist_id, sunday, band))
        playlist = db.execute("SELECT * FROM playlists WHERE id = ?", (playlist_id,)).fetchone()
    draft = playlist_version(db, playlist["id"], "draft")
    if expected != (draft["version"] if draft else 0):
        raise ServiceError(409, "Playlist draft has changed.")
    write_playlist(db, playlist["id"], "draft", account["username"], pinned)
    if "expectedConfirmedVersion" in payload:
        saved = playlist_version(db, playlist["id"], "draft")
        previous_positions = payload.get("previousPositions")
        if previous_positions is not None and (
            not isinstance(previous_positions, list) or len(previous_positions) != len(pinned)
            or any(type(position) is not int or not 0 <= position < 100 for position in previous_positions)
            or len(set(previous_positions)) != len(previous_positions)
        ):
            raise ValueError("Invalid previous playlist positions.")
        return confirm_playlist(db, playlist, {
            "expectedVersion": saved["version"],
            "expectedConfirmedVersion": payload["expectedConfirmedVersion"],
        }, account, preserve_reviews=True, previous_draft=expected, previous_positions=previous_positions)
    return playlist_view(db, playlist, "draft")


def carry_playlist_reviews(db, playlist_id, confirmed, items, previous_draft, previous_positions):
    """Keep approved snapshots and dismissals for unchanged entries on automatic confirmation."""
    source = confirmed_source(db, playlist_id, confirmed)
    if source is None:
        return items, []
    positions_known = source == previous_draft and previous_positions is not None
    previous = {}
    for row in db.execute(
        """SELECT d.song_id, d.song_revision, d.arrangement, c.position, c.song_revision AS approved_revision,
                  c.snapshot_xml FROM playlist_items d JOIN playlist_items c
           ON (c.playlist_id, c.position, c.song_id, c.arrangement) =
              (d.playlist_id, d.position, d.song_id, d.arrangement)
           WHERE d.playlist_id = ? AND d.version = ? AND c.version = ? ORDER BY d.position""",
        (playlist_id, source, confirmed["version"]),
    ):
        key = (row["song_id"], row["song_revision"], row["arrangement"],
               row["position"] if positions_known else None)
        previous.setdefault(key, []).append(row)
    dismissed = {}
    for row in db.execute(
        "SELECT * FROM playlist_review_dismissals WHERE playlist_id = ?", (playlist_id,),
    ):
        key = (row["position"], row["song_id"], row["base_revision"])
        dismissed.setdefault(key, []).append(row["proposed_revision"])
    carried = []
    for position, (song_id, revision, arrangement, _) in enumerate(items):
        matches = previous.get((song_id, revision, arrangement,
                                previous_positions[position] if positions_known else None))
        if matches:
            row = matches.pop(0)
            approved = row["approved_revision"]
            items[position] = (song_id, approved, arrangement, row["snapshot_xml"])
            carried.extend((playlist_id, position, song_id, approved, proposed)
                           for proposed in dismissed.get((row["position"], song_id, approved), []))
    return items, carried


def confirm_playlist(db, playlist, payload, account, *, preserve_reviews=False,
                     previous_draft=None, previous_positions=None):
    expected = nonnegative_int(payload.get("expectedVersion"))
    draft = playlist_version(db, playlist["id"], "draft")
    if draft is None or draft["version"] != expected:
        raise ServiceError(409, "Playlist draft has changed.")
    confirmed = playlist_version(db, playlist["id"], "confirmed")
    if "expectedConfirmedVersion" in payload and nonnegative_int(payload["expectedConfirmedVersion"]) != (
        confirmed["version"] if confirmed else 0
    ):
        raise ServiceError(409, "Potvrzený playlist se mezitím změnil.")
    if confirmed_source(db, playlist["id"], confirmed) != expected:
        for item in playlist_view(db, playlist, "draft")["items"]:
            check_playlist_song(item["xml"], item["arrangement"], item["title"])
        items = db.execute(
            """SELECT song_id, song_revision, arrangement, snapshot_xml FROM playlist_items
               WHERE playlist_id = ? AND version = ? ORDER BY position""", (playlist["id"], expected),
        ).fetchall()
        carried = []
        if preserve_reviews:
            items, carried = carry_playlist_reviews(db, playlist["id"], confirmed, items,
                                                    previous_draft, previous_positions)
        write_playlist(db, playlist["id"], "confirmed", account["username"], items, expected)
        db.execute("DELETE FROM playlist_review_dismissals WHERE playlist_id = ?", (playlist["id"],))
        db.executemany("INSERT INTO playlist_review_dismissals VALUES (?, ?, ?, ?, ?)", carried)
    return playlist_view(db, playlist, "confirmed")


def move_playlist(db, payload):
    source_date = playlist_date(payload.get("source"))
    target_date = playlist_date(payload.get("target"))
    mode = payload.get("mode")
    if source_date == target_date or date.fromisoformat(target_date).weekday() != 6:
        raise ValueError("Vyberte jinou neděli.")
    if mode not in ("move", "swap", "replace"):
        raise ValueError("Neplatný způsob přesunu.")

    def slot(day):
        record = db.execute("SELECT id FROM playlists WHERE sunday = ? AND band_id = 'default'", (day,)).fetchone()
        if record is None:
            return None, False
        identifier = record["id"]
        draft = playlist_version(db, identifier, "draft")
        confirmed = playlist_version(db, identifier, "confirmed")
        has_items = draft and db.execute(
            "SELECT 1 FROM playlist_items WHERE playlist_id = ? AND version = ? LIMIT 1",
            (identifier, draft["version"]),
        ).fetchone()
        return [identifier, draft["version"] if draft else 0, confirmed["version"] if confirmed else 0], bool(
            confirmed or has_items
        )

    source, source_occupied = slot(source_date)
    target, target_occupied = slot(target_date)
    if not source_occupied or source != payload.get("expectedSource") or target != payload.get("expectedTarget"):
        raise ServiceError(409, "Některý z playlistů se mezitím změnil.")
    if target_occupied != (mode != "move"):
        raise ServiceError(409, "Obsazenost cílové neděle se mezitím změnila.")

    if mode == "replace":
        for table in ("playlist_review_dismissals", "playlist_readers", "playlist_items", "playlist_versions"):
            db.execute(f"DELETE FROM {table} WHERE playlist_id = ?", (target[0],))
        db.execute("DELETE FROM playlists WHERE id = ?", (target[0],))
    elif target:
        # Stage the occupied date in this write transaction to satisfy the unique date/band constraint.
        db.execute("UPDATE playlists SET sunday = ? WHERE id = ?", (str(uuid.uuid4()), target[0]))
    db.execute("UPDATE playlists SET sunday = ? WHERE id = ?", (target_date, source[0]))
    if target and mode != "replace":
        db.execute("UPDATE playlists SET sunday = ? WHERE id = ?", (source_date, target[0]))
    return {"sunday": target_date}


def confirmed_source(db, playlist_id, confirmed):
    if confirmed is None or confirmed["source_draft"] is not None:
        return confirmed["source_draft"] if confirmed else None
    return db.execute(
        """SELECT max(version) FROM playlist_versions WHERE playlist_id = ? AND state = 'draft' AND version < ?""",
        (playlist_id, confirmed["version"]),
    ).fetchone()[0]


def check_playlist_song(xml, arrangement, title):
    try:
        validate_snapshot(xml, arrangement)
    except ValueError as error:
        raise ServiceError(422, f"{title}: {error}") from error


def pending_reviews(db, playlist, confirmed):
    return db.execute(
        """SELECT i.position, i.song_id, i.song_revision, i.arrangement,
                  coalesce(i.snapshot_xml, old.xml) AS approved_xml,
                  proposed.xml AS proposed_xml, proposed.title, proposed.revision AS proposed_revision,
                  proposed.created_at
           FROM playlist_items i
           JOIN song_revisions old ON (old.song_id, old.revision) = (i.song_id, i.song_revision)
           JOIN song_revisions proposed ON proposed.song_id = i.song_id
           WHERE i.playlist_id = ? AND i.version = ? AND proposed.revision > i.song_revision
             AND proposed.revision = (SELECT max(revision) FROM song_revisions WHERE song_id = i.song_id)
             AND NOT EXISTS (
               SELECT 1 FROM playlist_review_dismissals d
               WHERE (d.playlist_id, d.position, d.song_id, d.base_revision, d.proposed_revision)
                   = (i.playlist_id, i.position, i.song_id, i.song_revision, proposed.revision)
             )
           ORDER BY i.position""",
        (playlist["id"], confirmed["version"]),
    ).fetchall()


def playlist_reviews(db, playlist, confirmed):
    reviews = []
    for row in pending_reviews(db, playlist, confirmed):
        diff, _ = review_snapshot(row["approved_xml"], row["proposed_xml"], row["arrangement"])
        if not has_review_changes(diff):
            continue
        created = datetime.fromisoformat(row["created_at"]).replace(tzinfo=timezone.utc)
        reviews.append({"position": row["position"], "title": row["title"],
                        "revision": row["proposed_revision"], "late": deadline_passed(playlist["sunday"], created),
                        **diff})
    return {"late": deadline_passed(playlist["sunday"]), "version": confirmed["version"], "items": reviews}


def decide_review(db, playlist, confirmed, payload, account):
    position = nonnegative_int(payload.get("position"))
    expected = nonnegative_int(payload.get("expectedVersion"))
    revision = nonnegative_int(payload.get("revision"))
    decision = payload.get("decision")
    if decision not in ("text", "all", "keep"):
        raise ValueError("Invalid review decision.")
    if expected != confirmed["version"]:
        raise ServiceError(409, "Potvrzený playlist se mezitím změnil.")
    change = next((row for row in pending_reviews(db, playlist, confirmed) if row["position"] == position), None)
    if change is None or change["proposed_revision"] != revision:
        raise ServiceError(409, "Navrhovaná revize se mezitím změnila.")
    if decision == "keep":
        db.execute("INSERT INTO playlist_review_dismissals VALUES (?, ?, ?, ?, ?)",
                   (playlist["id"], position, change["song_id"], change["song_revision"], revision))
    else:
        snapshot = None
        if decision == "text":
            diff, snapshot = review_snapshot(change["approved_xml"], change["proposed_xml"], change["arrangement"])
            if diff["blockers"] or (diff["warnings"] and payload.get("checkedLines") is not True):
                raise ServiceError(422, "Zkontrolujte dotčené části a výběry řádků.")
        check_playlist_song(snapshot or change["proposed_xml"], change["arrangement"], change["title"])
        items = [tuple(row) for row in db.execute(
            """SELECT song_id, song_revision, arrangement, snapshot_xml FROM playlist_items
               WHERE playlist_id = ? AND version = ? ORDER BY position""", (playlist["id"], expected),
        )]
        items[position] = (change["song_id"], revision, change["arrangement"], snapshot)
        write_playlist(db, playlist["id"], "confirmed", account["username"], items,
                       confirmed_source(db, playlist["id"], confirmed))
    return playlist_view(db, playlist, "confirmed")


def search_text(value):
    return " ".join(re.findall(r"\w+", normalize_song_search(value)))


@lru_cache(maxsize=128)
def search_sections(xml):
    try:
        root = ET.fromstring(xml.encode("utf-8"))
    except (ET.ParseError, LookupError):
        return ()
    return tuple((section.text, search_text(section.text))
                 for section in root.findall("variant/section") if section.text)


def song_catalogue(db, query=""):
    term = search_text(query)
    words = term.split()
    matches, entries = [], []
    for row in db.execute(
        """SELECT r.song_id AS id, r.revision, r.title, r.xml, v.family_id, v.label, v.source_hint
           FROM song_revisions r LEFT JOIN song_versions v ON v.song_id = r.song_id
           WHERE r.revision = (SELECT max(revision) FROM song_revisions WHERE song_id = r.song_id)
           ORDER BY r.title COLLATE NOCASE, r.song_id"""
    ):
        result = {"id": row["id"], "revision": row["revision"], "title": row["title"]}
        if row["family_id"]:
            result.update(familyId=row["family_id"], versionLabel=row["label"])
        if row["source_hint"] and not row["family_id"]:
            result["versionHint"] = row["source_hint"]
        entries.append(result)
        if not term:
            continue
        title = search_text(" ".join(filter(None, (row["title"], row["label"], row["source_hint"]))))
        sections = search_sections(row["xml"])
        phrase_match = next((text for text, key in sections if term in key), None)
        text_match = phrase_match or next(
            (text for text, key in sections if all(word in key for word in words)), None
        )
        if term in title:
            rank = 0 if title == term else 1 if title.startswith(term) else 2
        elif phrase_match:
            rank = 3
        elif all(word in title for word in words):
            rank = 4
        elif text_match:
            rank = 5
        else:
            continue
        if text_match:
            result = {**result, "excerpt": excerpt(text_match, words, limit=90)}
        matches.append((rank, result))
    if not term:
        return entries
    matches.sort(key=lambda result: result[0])
    found = [song for _, song in matches]
    ids = {song["id"] for song in found}
    families = {song.get("familyId", song["id"]) for song in found}
    return found + [song for song in entries if song["id"] not in ids and song.get("familyId", song["id"]) in families]


def dispatch_songbook(db, method, path, scope, query=""):
    if scope is None:
        raise ServiceError(401, "Songbook access required.")
    if method != "GET":
        raise ServiceError(403, "Songbook access is read only.")
    if path == "/api/songbook/playlists/upcoming":
        filters = parse_qs(query)
        band = band_id(filters.get("band", ["default"])[0])
        needed = "upcoming" if band == "default" else "upcoming:" + band
        if scope not in ("local", needed):
            raise ServiceError(403, "Permission denied.")
        today = datetime.now(ZoneInfo("Europe/Prague")).date().isoformat()
        confirmed = """FROM playlists p WHERE p.band_id = ?
                       AND EXISTS (SELECT 1 FROM playlist_versions v
                                   WHERE v.playlist_id = p.id AND v.state = 'confirmed')"""
        if filters.get("view") == ["schedule"]:
            confirmed_events = db.execute(
                f"SELECT p.sunday {confirmed} AND strftime('%w', p.sunday) != '0'",
                (band,),
            )
            event_names = dict(db.execute("SELECT sunday, name FROM playlist_events WHERE band_id = ?", (band,)))
            dates = set(event_names)
            dates.update(row["sunday"] for row in confirmed_events)
            return {"today": today, "events": sorted(dates), "eventNames": event_names}
        if "sunday" in filters:
            day = playlist_date(filters["sunday"][0])
            record = db.execute(f"SELECT p.* {confirmed} AND p.sunday = ?", (band, day)).fetchone()
        else:
            record = db.execute(
                f"""SELECT p.* FROM playlists p WHERE p.band_id = ? AND p.sunday >= ?
                    AND {HAS_CONFIRMED_SONGS} ORDER BY p.sunday LIMIT 1""", (band, today),
            ).fetchone()
        if record is None:
            raise ServiceError(404, "No upcoming confirmed playlist.")
        return playlist_view(db, record, "confirmed")
    playlist = re.fullmatch(r"/api/songbook/playlists/([0-9a-f-]{36})", path)
    if playlist:
        if scope not in ("local", "playlist:" + playlist[1]):
            raise ServiceError(403, "Permission denied.")
        record = db.execute("SELECT * FROM playlists WHERE id = ?", (playlist[1],)).fetchone()
        if record is None:
            raise ServiceError(404, "Playlist not found.")
        return playlist_view(db, record, "confirmed")
    if scope not in ("local", "catalogue"):
        raise ServiceError(403, "Permission denied.")
    if path == "/api/songbook/songs":
        return song_catalogue(db, parse_qs(query).get("q", [""])[0])
    song = re.fullmatch(r"/api/songbook/songs/([0-9a-f-]{36})", path)
    if song:
        record = latest_song(db, song[1])
        if record is not None:
            return dict(record)
    raise ServiceError(404, "Song not found.")


def dispatch(db, method, path, query, token, payload, editor_identity=None):
    if (method, path) == ("POST", "/api/login"):
        return login(db, payload)
    if editor_identity:
        db.execute(
            "INSERT OR IGNORE INTO accounts(username, role, password) VALUES (?, 'leader', ?)",
            (editor_identity, EXTERNAL_PASSWORD),
        )
        account = db.execute(
            "SELECT username, role FROM accounts WHERE username = ? AND enabled = 1",
            (editor_identity,),
        ).fetchone()
        if account is None:
            raise ServiceError(403, "Permission denied.")
    else:
        account = authenticate(db, token)
    if (method, path) == ("POST", "/api/logout"):
        db.execute("DELETE FROM tokens WHERE digest = ?", (token_digest(token),))
        return {}
    if (method, path) == ("GET", "/api/me"):
        return dict(account)
    if method == "GET" and account["role"] == "desktop" and path == "/api/library/songs":
        return [dict(row) for row in db.execute(
            "SELECT song_id AS id, max(revision) AS revision FROM song_revisions GROUP BY song_id ORDER BY song_id"
        )]
    library_song = path.removeprefix("/api/library/songs/")
    if method == "GET" and account["role"] == "desktop" and SONG_ID.fullmatch(library_song):
        revision = parse_qs(query).get("revision", [""])[0]
        if not revision.isdigit() or len(revision) > 15 or int(revision) <= 0:
            raise ValueError("Invalid song revision.")
        row = db.execute("""SELECT song_id AS id, revision, title, xml FROM song_revisions
                            WHERE song_id = ? AND revision = ?""", (library_song, int(revision))).fetchone()
        if row is None:
            raise ServiceError(404, "Song not found.")
        return dict(row)
    if path == "/api/bands" or path.startswith("/api/bands/"):
        require_role(account, "leader")
        if (method, path) == ("GET", "/api/bands"):
            return [dict(row) for row in db.execute(
                "SELECT id, name FROM bands ORDER BY id != 'default', name COLLATE NOCASE, id"
            )]
        if (method, path) == ("POST", "/api/bands"):
            return save_band(db, payload)
        if method == "PUT" and path.startswith("/api/bands/"):
            return save_band(db, payload, band_id(path.removeprefix("/api/bands/")))
    if path == "/api/songs" or path.startswith("/api/songs/"):
        require_role(account, "leader")
        if (method, path) == ("GET", "/api/songs"):
            return song_catalogue(db, parse_qs(query).get("q", [""])[0])
        song_id = path.removeprefix("/api/songs/").lower()
        if SONG_ID.fullmatch(song_id):
            if method == "GET":
                song = latest_song(db, song_id)
                if song is None:
                    raise ServiceError(404, "Song not found.")
                return dict(song)
            if method == "PUT":
                document = song_document(payload.get("xml"))
                if document[0] != song_id:
                    raise ValueError("XML song-id must match the request path.")
                return save_song(db, document, nonnegative_int(payload.get("expectedRevision")), account["username"])
    if (method, path) == ("PUT", "/api/playlists/draft"):
        require_role(account, "leader")
        return store_draft(db, payload, account)
    if (method, path) == ("POST", "/api/playlists/move"):
        require_role(account, "leader")
        return move_playlist(db, payload)
    if (method, path) == ("PUT", "/api/playlists/events"):
        require_role(account, "leader")
        day = playlist_date(payload.get("date"))
        name = payload.get("name")
        if date.fromisoformat(day).weekday() == 6 or not isinstance(name, str) or not 1 <= len(name.strip()) <= 120:
            raise ValueError("Vyberte mimonedělní datum a zadejte název akce o délce 1 až 120 znaků.")
        name = name.strip()
        db.execute(
            """INSERT INTO playlist_events VALUES (?, 'default', ?)
               ON CONFLICT (sunday, band_id) DO UPDATE SET name = excluded.name""",
            (day, name),
        )
        return {"date": day, "name": name}
    if (method, path) == ("GET", "/api/playlists/events"):
        require_role(account, "leader")
        filters = parse_qs(query)
        band = band_id(filters.get("band", ["default"])[0])
        events = {row["sunday"]: None for row in db.execute(
            """SELECT p.sunday FROM playlists p
               WHERE p.band_id = ? AND strftime('%w', p.sunday) != '0'
                 AND EXISTS (
                   SELECT 1 FROM playlist_versions v
                   WHERE v.playlist_id = p.id AND (
                     v.state = 'confirmed' OR (
                       v.state = 'draft' AND v.version = (
                         SELECT max(d.version) FROM playlist_versions d
                         WHERE d.playlist_id = p.id AND d.state = 'draft'
                       ) AND EXISTS (
                         SELECT 1 FROM playlist_items i
                         WHERE i.playlist_id = p.id AND i.version = v.version
                       )
                     )
                   )
                 )
               ORDER BY p.sunday""", (band,),
        )}
        events.update(db.execute("SELECT sunday, name FROM playlist_events WHERE band_id = ?", (band,)))
        if filters.get("view") == ["details"]:
            return [{"date": day, "name": events[day]} for day in sorted(events)]
        return sorted(events)
    if (method, path) == ("GET", "/api/playlists"):
        if account["role"] == "member":
            raise ServiceError(403, "Permission denied.")
        filters = parse_qs(query)
        if account["role"] == "desktop":
            allowed = desktop_band(db, account)
            band = band_id(filters.get("band", [allowed])[0])
            if band != allowed:
                raise ServiceError(403, "Permission denied.")
        else:
            band = band_id(filters.get("band", ["default"])[0])
        sunday = playlist_date(filters.get("sunday", [None])[0])
        state = "confirmed"
        if filters.get("state") == ["draft"]:
            require_role(account, "leader")
            state = "draft"
        if "onOrAfter" in filters:
            start = playlist_date(filters["onOrAfter"][0])
            if state != "confirmed" or start > sunday:
                raise ValueError("Invalid confirmed playlist date range.")
            playlist = db.execute(
                f"""SELECT p.* FROM playlists p WHERE p.band_id = ? AND p.sunday BETWEEN ? AND ?
                   AND {HAS_CONFIRMED_SONGS}
                   ORDER BY p.sunday LIMIT 1""", (band, start, sunday),
            ).fetchone()
        else:
            playlist = db.execute("SELECT * FROM playlists WHERE sunday = ? AND band_id = ?", (sunday, band)).fetchone()
        if playlist is None:
            raise ServiceError(404, "Playlist not found.")
        return playlist_view(db, playlist, state)
    match = re.fullmatch(r"/api/playlists/([0-9a-f-]{36})(/confirm|/reviews)?", path)
    if match:
        if method != "GET" or match[2]:
            require_role(account, "leader")
        playlist = db.execute("SELECT * FROM playlists WHERE id = ?", (match[1],)).fetchone()
        if account["role"] == "member" and not db.execute(
            "SELECT 1 FROM playlist_readers WHERE playlist_id = ? AND username = ?",
            (match[1], account["username"]),
        ).fetchone():
            raise ServiceError(404, "Playlist not found.")
        if playlist is None or (account["role"] == "desktop" and playlist["band_id"] != desktop_band(db, account)):
            raise ServiceError(404, "Playlist not found.")
        if method == "POST" and "expectedSunday" in payload and payload["expectedSunday"] != playlist["sunday"]:
            raise ServiceError(409, "Playlist se mezitím přesunul.")
        if method == "GET" and not match[2]:
            return playlist_view(db, playlist, "confirmed")
        if method == "POST" and match[2] == "/confirm":
            return confirm_playlist(db, playlist, payload, account)
        if match[2] == "/reviews":
            confirmed = playlist_version(db, playlist["id"], "confirmed")
            if confirmed is None:
                raise ServiceError(404, "Playlist not found.")
            if method == "GET":
                return playlist_reviews(db, playlist, confirmed)
            if method == "POST":
                return decide_review(db, playlist, confirmed, payload, account)
    raise ServiceError(404, "Endpoint not found.")


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def response(self, status, data=None):
        encoded = json.dumps(data, ensure_ascii=False).encode() if data is not None else b""
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Vary", "Origin")
        origin = self.headers.get("Origin")
        if origin and origin in self.server.origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Song-Editor, X-Song-Reader")
            self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS")
        self.end_headers()
        if encoded:
            self.wfile.write(encoded)

    def json_body(self):
        if self.headers.get("Transfer-Encoding") or self.headers.get_content_type() != "application/json":
            raise ServiceError(415, "Expected application/json with Content-Length.")
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= MAX_JSON:
            raise ServiceError(413, "Invalid request size.")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise ValueError("Incomplete request.")
        payload = json.loads(raw.decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("Expected a JSON object.")
        return payload

    def route(self):
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self.server.origins:
            return self.response(403, {"error": "Origin not allowed."})
        if self.command == "OPTIONS":
            return self.response(204)
        try:
            url = urlsplit(self.path)
            if url.path == "/api/songbook/events" or url.path.startswith("/api/songbook/events/"):
                scope = self.reader_scope()
                payload = self.json_body() if self.command == "POST" else {}
                if scope not in ("local", "events"):
                    raise ServiceError(401 if scope is None else 403, "Přístup k akcím musí povolit sborový web.")
                with database(self.server.db_path, write=self.command == "POST") as db:
                    data = dispatch_event(db, self.command, url.path, payload)
                return self.response(200, data)
            if url.path.startswith("/api/songbook/"):
                playback = re.fullmatch(r"/api/songbook/playlists/([0-9a-f-]{36})/playback/([0-9]{1,15})", url.path)
                if playback:
                    scope = self.reader_scope()
                    payload = self.json_body() if self.command == "POST" else {}
                    with database(self.server.db_path, write=self.command == "POST") as db:
                        data = dispatch_playlist_playback(db, self.command, *playback.groups(), scope, payload)
                    return self.response(200, data)
                with database(self.server.db_path) as db:
                    data = dispatch_songbook(db, self.command, url.path, self.reader_scope(), url.query)
                return self.response(200, data)
            bearer = re.fullmatch(r"Bearer ([A-Za-z0-9_-]{43})", self.headers.get("Authorization", ""), re.I)
            token = bearer[1] if bearer else ""
            identity = self.editor_identity() if not token else None
            expects_body = self.command == "PUT" or (
                self.command == "POST" and url.path != "/api/logout"
            )
            # Never keep a database lock while waiting for the request body.
            payload = self.json_body() if expects_body else {}
            with database(self.server.db_path, write=self.command != "GET" or identity is not None) as db:
                data = dispatch(db, self.command, url.path, url.query, token, payload, identity)
        except ServiceError as error:
            return self.response(error.status, {"error": str(error)})
        except (ValueError, RecursionError):
            return self.response(400, {"error": "Invalid request data."})
        except ZoneInfoNotFoundError:
            return self.response(503, {"error": "Chybí časová data. Nainstalujte balíček tzdata."})
        except sqlite3.Error:
            self.log_error("Database operation failed")
            return self.response(503, {"error": "Database unavailable."})
        return self.response(200, data)

    def local_access(self):
        return self.server.local_editor and self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def trusted_proxy(self):
        secret = self.headers.get("X-Song-Proxy-Secret", "").encode("utf-8")
        return self.server.proxy_secret and hmac.compare_digest(secret, self.server.proxy_secret)

    def reader_scope(self):
        if self.headers.get("X-Song-Reader") != "1":
            return None
        if self.local_access():
            return "local"
        if self.trusted_proxy():
            scope = self.headers.get("X-Song-Reader-Scope", "")
            if scope in ("catalogue", "upcoming", "events") or re.fullmatch(r"(?:playlist|upcoming):[0-9a-f-]{36}", scope):
                return scope
        return None

    def editor_identity(self):
        if self.headers.get("X-Song-Editor") != "1":
            return None
        if self.local_access():
            return "local:editor"
        if self.trusted_proxy():
            identity = self.headers.get("X-Song-Editor-User", "")
            if re.fullmatch(r"[a-zA-Z0-9._@-]{1,128}", identity):
                return "web:" + identity
        return None

    do_GET = do_PUT = do_POST = do_OPTIONS = route

    def log_request(self, code="-", size="-"):
        self.log_message("%s %s", self.command, code)


class Server(ThreadingHTTPServer):
    def __init__(self, path, port, origins, *, local_editor=False, proxy_secret=None):
        if proxy_secret is not None and not re.fullmatch(r"[A-Za-z0-9_-]{32,}", proxy_secret):
            raise ValueError("SONG_EDITOR_PROXY_SECRET must contain at least 32 URL-safe characters.")
        if local_editor and (proxy_secret is not None or any(
            not re.fullmatch(r"http://(?:127\.0\.0\.1|localhost):[0-9]+", origin) for origin in origins
        )):
            raise ValueError("Local editor mode supports only loopback origins and no proxy secret.")
        self.db_path = path
        self.origins = frozenset(origins)
        self.local_editor = local_editor
        self.proxy_secret = proxy_secret.encode() if proxy_secret else None
        super().__init__(("127.0.0.1", port), Handler)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=Path(".song-service/library.sqlite3"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("migrate")
    serve = commands.add_parser("serve")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--origin", action="append", default=["http://127.0.0.1:5173"])
    serve.add_argument("--local-editor", action="store_true", help="Allow the loopback editor without login.")
    account = commands.add_parser("account")
    account.add_argument("username")
    account.add_argument("role", choices=ROLES)
    for name in ("grant", "ungrant"):
        command = commands.add_parser(name)
        command.add_argument("username")
        command.add_argument("playlist_id")
    for name in ("revoke", "disable", "enable", "desktop-token"):
        commands.add_parser(name).add_argument("username")
    desktop = commands.add_parser("desktop-band")
    desktop.add_argument("username")
    desktop.add_argument("band_id")
    seed = commands.add_parser("import-library")
    seed.add_argument("folder", type=Path)
    seed.add_argument("--check", action="store_true")
    commands.add_parser("backup").add_argument("destination", type=Path)
    commands.add_parser("restore").add_argument("source", type=Path)
    args = parser.parse_args()
    try:
        run(args)
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"{error}\n")
    except KeyboardInterrupt:
        pass


def run(args):
    command = args.command
    if command in ("migrate", "serve"):
        args.db.parent.mkdir(parents=True, exist_ok=True)
        migrate(args.db)
        if command == "serve":
            with Server(args.db, args.port, args.origin, local_editor=args.local_editor,
                        proxy_secret=os.environ.get("SONG_EDITOR_PROXY_SECRET")) as server:
                print(f"Song service: http://127.0.0.1:{server.server_port}", flush=True)
                server.serve_forever()
    elif command == "import-library":
        added, unchanged = import_library(args.db, args.folder, check=args.check)
        print(f"{'Would add' if args.check else 'Added'}: {added}. Unchanged: {unchanged}.")
    elif command == "backup":
        copy_database(args.db, args.destination)
    elif command == "restore":
        args.db.parent.mkdir(parents=True, exist_ok=True)
        copy_database(args.source, args.db)
    else:
        manage_access(args)


def manage_access(args):
    password = None
    token = None
    if args.command == "account" and args.role != "desktop":
        password = getpass.getpass("Password: ")
        if password != getpass.getpass("Repeat password: "):
            raise ValueError("Passwords differ.")
    with database(args.db, write=True) as db:
        if args.command == "account":
            token = add_account(db, args.username, args.role, password)
        else:
            account = db.execute("SELECT role, enabled FROM accounts WHERE username = ?", (args.username,)).fetchone()
            if account is None:
                raise ValueError("Unknown account.")
            if args.command in ("disable", "enable"):
                db.execute("UPDATE accounts SET enabled = ? WHERE username = ?",
                           (args.command == "enable", args.username))
                if args.command == "disable":
                    db.execute("DELETE FROM tokens WHERE username = ?", (args.username,))
            elif args.command == "revoke":
                db.execute("DELETE FROM tokens WHERE username = ?", (args.username,))
            elif args.command == "desktop-token":
                if account["role"] != "desktop" or not account["enabled"]:
                    raise ValueError("Expected an enabled desktop account.")
                db.execute("DELETE FROM tokens WHERE username = ?", (args.username,))
                token = issue_token(db, args.username, None)
            elif args.command == "desktop-band":
                if account["role"] != "desktop":
                    raise ValueError("Expected a desktop account.")
                band = band_id(args.band_id)
                if not db.execute("SELECT 1 FROM bands WHERE id = ?", (band,)).fetchone():
                    raise ValueError("Band not found.")
                db.execute(
                    """INSERT INTO desktop_bands VALUES (?, ?)
                       ON CONFLICT(username) DO UPDATE SET band_id = excluded.band_id""",
                    (args.username, band),
                )
            elif args.command == "grant":
                if account["role"] != "member":
                    raise ValueError("Expected a band member account.")
                db.execute("INSERT OR IGNORE INTO playlist_readers VALUES (?, ?)", (args.playlist_id, args.username))
            elif args.command == "ungrant":
                db.execute("DELETE FROM playlist_readers WHERE playlist_id = ? AND username = ?",
                           (args.playlist_id, args.username))
    if token:
        print(token)


if __name__ == "__main__":
    main()
