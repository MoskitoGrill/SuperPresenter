"""Prepare a reviewable D1 SQL import for version hints in legacy XML filenames."""

import argparse
import hashlib
import sys
import uuid
from pathlib import Path
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.export_d1_library import literal
from superpresenter.services.song_versions import version_hint
from superpresenter.song_service_store import SONG_ID


def main(folder, output):
    statements = []
    for path in sorted(folder.glob("*.xml")):
        hint = version_hint(path.name)
        if not hint:
            continue
        root = ElementTree.parse(path).getroot()
        fallback = uuid.UUID(bytes=hashlib.sha256(f"superpresenter:songs:{path.name}".encode()).digest()[:16], version=4)
        identifier = root.get("song-id", str(fallback)).lower()
        if not SONG_ID.fullmatch(identifier):
            raise ValueError(f"Invalid song-id in {path.name}")
        statements.append(
            f"INSERT INTO song_versions(song_id, label, source_hint) "
            f"SELECT id, '', {literal(hint)} FROM songs WHERE id = {literal(identifier)} "
            "ON CONFLICT(song_id) DO UPDATE SET source_hint=excluded.source_hint;\n"
        )
    with output.open("x", encoding="utf-8") as stream:
        stream.writelines(statements)
    print(f"Version hints prepared: {len(statements)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("songs", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    main(args.songs, args.output)
