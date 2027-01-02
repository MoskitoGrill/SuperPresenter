"""SQLite persistence and import for the private song service."""

import hashlib
import re
import sqlite3
import uuid
from contextlib import contextmanager
from pathlib import Path
from xml.parsers import expat

from superpresenter.services.song_repository import SongLoadError, SongRepository
from superpresenter.services.song_versions import version_hint
from xml.etree import ElementTree as ET

MIGRATIONS = Path(__file__).with_name("song_service_migrations")
MAX_XML = 1024 * 1024
SONG_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I)


class ServiceError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


@contextmanager
def database(path, *, write=False, create=False):
    mode = "rwc" if create else "rw"
    connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode={mode}", uri=True)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        with connection:
            yield connection
    finally:
        connection.close()


def migrate(path):
    migrations = sorted(MIGRATIONS.glob("*.sql"))
    with database(path, write=True, create=True) as db:
        current = db.execute("PRAGMA user_version").fetchone()[0]
        if current > len(migrations):
            raise ValueError("Database schema is newer than this service.")
        for version, migration in enumerate(migrations, 1):
            if not migration.name.startswith(f"{version:03d}_"):
                raise ValueError("Migration versions must be consecutive.")
            if version <= current:
                continue
            statement = ""
            for line in migration.read_text(encoding="utf-8").splitlines(keepends=True):
                statement += line
                if sqlite3.complete_statement(statement):
                    db.execute(statement)
                    statement = ""
            if statement.strip():
                raise ValueError(f"Incomplete migration: {migration.name}")
            db.execute(f"PRAGMA user_version = {version}")


def copy_database(source, destination):
    source = source.resolve()
    if not source.is_file():
        raise ValueError("Source database does not exist.")
    with destination.open("xb"):
        pass
    try:
        with database(source) as original, database(destination, write=True) as copy:
            if original.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Source database failed integrity check.")
            copy.rollback()
            original.backup(copy)
    except Exception:
        destination.unlink()
        raise


def song_document(xml, legacy_id=None):
    """Validate using the desktop loader while retaining the original XML text."""
    if not isinstance(xml, str) or not xml or len(xml.encode("utf-8")) > MAX_XML:
        raise ValueError("Expected song XML up to 1 MiB.")
    declaration = re.match(r'^\ufeff?<\?xml\s+[^?]*encoding\s*=\s*[\'"]([^\'"]+)', xml, re.I)
    if declaration and declaration[1].lower() not in ("utf-8", "utf8"):
        raise ValueError("Song XML must use UTF-8.")

    parser = expat.ParserCreate()
    depth = count = 0
    root_offset = None

    def start(name, attrs):
        nonlocal depth, count, root_offset
        depth += 1
        count += 1
        if depth > 64 or count > 10_000:
            raise ValueError("Song XML exceeds the structural limits.")
        if depth == 1:
            root_offset = parser.CurrentByteIndex

    def end(name):
        nonlocal depth
        depth -= 1

    def doctype(*args):
        raise ValueError("DTD declarations are not supported.")

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.StartDoctypeDeclHandler = doctype
    encoded = xml.encode("utf-8")
    try:
        parser.Parse(encoded, True)
        song = SongRepository().loads(encoded)
    except (expat.ExpatError, SongLoadError) as error:
        raise ValueError("Unsupported or malformed song XML.") from error
    song_id = song.attributes.get("song-id")
    if song_id is None and legacy_id:
        offset = root_offset + len(b"<slide")
        xml = (encoded[:offset] + f' song-id="{legacy_id}"'.encode() + encoded[offset:]).decode()
        song_id = legacy_id
    if not song_id or not SONG_ID.fullmatch(song_id):
        raise ValueError("Expected a valid version 4 UUID in song-id.")
    return song_id.lower(), song.title, xml


def latest_song(db, song_id):
    return db.execute(
        """SELECT song_id AS id, revision, title, xml, created_at FROM song_revisions
           WHERE song_id = ? ORDER BY revision DESC LIMIT 1""", (song_id,),
    ).fetchone()


def save_song(db, document, expected, username=None):
    song_id, title, xml = document
    current = latest_song(db, song_id)
    revision = current["revision"] if current else 0
    if expected != revision:
        raise ServiceError(409, "Song revision has changed.")
    if current and current["xml"] == xml:
        return dict(current)
    db.execute("INSERT OR IGNORE INTO songs VALUES (?)", (song_id,))
    root = ET.fromstring(xml)
    family = root.get("song-family")
    label = root.get("song-version", "").strip()
    if family:
        if (family == song_id or not label or len(label) > 80
                or not db.execute("SELECT 1 FROM songs WHERE id = ?", (family,)).fetchone()
                or db.execute("""SELECT 1 FROM song_versions WHERE
                    (song_id = ? AND family_id IS NOT NULL) OR family_id = ?""", (family, song_id)).fetchone()):
            raise ServiceError(422, "Vyberte existující hlavní píseň a název verze.")
    elif label:
        raise ServiceError(422, "Pojmenovaná verze musí mít hlavní píseň.")
    hint = root.get("song-version-hint", "").strip()[:80] or None
    db.execute("""INSERT INTO song_versions(song_id, family_id, label, source_hint) VALUES (?, ?, ?, ?)
                  ON CONFLICT(song_id) DO UPDATE SET family_id=excluded.family_id, label=excluded.label,
                    source_hint=coalesce(excluded.source_hint, song_versions.source_hint)""",
               (song_id, family, label, hint))
    db.execute(
        """INSERT INTO song_revisions(song_id, revision, title, xml, created_by)
           VALUES (?, ?, ?, ?, ?)""",
        (song_id, revision + 1, title, xml, username),
    )
    return dict(latest_song(db, song_id))


def import_library(path, folder, *, check=False):
    files = sorted(file for file in folder.glob("*.xml") if file.is_file())
    if not files:
        raise ValueError("No XML songs found.")
    documents = {}
    for file in files:
        # Stable across re-runs and machines, independent of title and edits.
        seed = hashlib.sha256(f"superpresenter:songs:{file.name}".encode()).digest()
        fallback = str(uuid.UUID(bytes=seed[:16], version=4))
        try:
            with file.open("rb") as stream:
                document = song_document(stream.read(MAX_XML + 1).decode("utf-8"), fallback)
        except ValueError as error:
            raise ValueError(f"{file.name}: {error}") from error
        song_id = document[0]
        if song_id in documents:
            raise ValueError(f"Duplicate song-id in {documents[song_id][0]} and {file.name}.")
        documents[song_id] = (file.name, document)

    added = unchanged = 0
    with database(path, write=not check) as db:
        for song_id, (filename, document) in sorted(
            documents.items(), key=lambda entry: bool(ET.fromstring(entry[1][1][2]).get("song-family")),
        ):
            current = latest_song(db, song_id)
            if current:
                if current["xml"] != document[2]:
                    raise ValueError(f"{filename}: song-id already exists with different content.")
                unchanged += 1
            else:
                if not check:
                    save_song(db, document, 0)
                added += 1
            hint = version_hint(filename)
            if hint and not check:
                db.execute("""INSERT INTO song_versions(song_id, label, source_hint) VALUES (?, '', ?)
                              ON CONFLICT(song_id) DO UPDATE SET source_hint=excluded.source_hint""", (song_id, hint))
    return added, unchanged
