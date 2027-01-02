"""Export an existing SQLite library into a new, migrated D1 database."""

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from superpresenter.services.song_search import normalize


TABLES = (
    "accounts", "tokens", "songs", "song_revisions", "bands", "playlists", "playlist_readers",
    "playlist_versions", "playlist_items", "playlist_review_dismissals", "desktop_bands",
    "playlist_events", "live_events", "live_event_queue", "song_versions",
)


def literal(value):
    if value is None:
        return "NULL"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        return "'" + value.replace("'", "''") + "'"
    raise TypeError("Unexpected value in the SQLite library.")


def search_key(text):
    return " ".join(re.findall(r"[^\W_]+", normalize(text)))


def insert(table, row):
    columns = ", ".join(f'"{column}"' for column in row.keys())
    values = ", ".join(map(literal, row))
    return f'INSERT INTO "{table}" ({columns}) VALUES ({values});'


def export(source, output):
    with sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        statements = []
        for table in TABLES:
            for row in db.execute(f'SELECT * FROM "{table}"'):
                if table == "bands" and row["id"] == "default":
                    statements.append("UPDATE bands SET name = " + literal(row["name"]) + " WHERE id = 'default';")
                elif table == "live_events":
                    statements.append(f"INSERT INTO live_events (id, name, name_key, active_entry, part) "
                                      f"VALUES ({', '.join(map(literal, tuple(row)[:5]))});")
                else:
                    statements.append(insert(table, row))
        latest = db.execute("""SELECT song_id, title, xml FROM song_revisions r
            WHERE revision = (SELECT max(revision) FROM song_revisions WHERE song_id = r.song_id)""")
        for song_id, title, xml in latest:
            sections = [section.text or "" for section in ElementTree.fromstring(xml).findall("variant/section")]
            values = [song_id, search_key(title), search_key(" ".join(sections)), json.dumps(sections, ensure_ascii=False)]
            statements.append(f"INSERT INTO worker_song_search VALUES ({', '.join(map(literal, values))});")
    if any(len(statement.encode("utf-8")) > 100_000 for statement in statements):
        raise ValueError("A statement exceeds D1's 100 KB limit. Import the large revision via the live API instead.")
    with output.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write("\n".join(statements) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    export(args.source, args.output)
