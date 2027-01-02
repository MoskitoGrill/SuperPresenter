"""Lazy, in-memory song search using the shared repository; no GUI dependencies."""
from dataclasses import dataclass, replace
import hashlib
import logging
import re
from pathlib import Path
import unicodedata
import uuid

from superpresenter.services.song_repository import SongRepository, SongRepositoryError
from superpresenter.services.song_versions import versioned_title

logger = logging.getLogger(__name__)


def normalize(text):
    # Strip accents only from Latin characters. Cyrillic й/ї stay distinct.
    result = []
    latin = False
    for char in unicodedata.normalize('NFD', text.casefold()):
        if not unicodedata.combining(char):
            latin = 'LATIN' in unicodedata.name(char, '')
        if not (latin and unicodedata.combining(char)):
            result.append(char)
    return ' '.join(unicodedata.normalize('NFC', ''.join(result)).split())


@dataclass(frozen=True)
class SearchField:
    location: str
    text: str
    normalized: str
    rank: int


@dataclass(frozen=True)
class IndexedSong:
    path: Path
    title: str
    fields: tuple[SearchField, ...]


@dataclass(frozen=True)
class SearchResult:
    path: Path
    title: str
    location: str
    snippet: str
    rank: int

    @property
    def display_title(self):
        """Preserve the hymnal number stored at the start of the filename."""
        match = re.match(r'^(\d+)\s*[-–—.]\s*', self.path.stem)
        if match and not re.match(r'^' + re.escape(match[1]) + r'(?:\s|[-–—.]|$)', self.title):
            return f'{match[1]} – {self.title}'
        return self.title


def excerpt(text, words, limit=150):
    """Return two original lines around the strongest query match."""
    lines = [' '.join(line.split()) for line in text.splitlines() if line.strip()]
    if not lines:
        return ''
    hits = [{word for word in words if word in normalize(line)} for line in lines]
    # Prefer a matching line and its successor; at the end use its predecessor.
    candidates = [min(i, max(0, len(lines) - 2)) for i, hit in enumerate(hits) if hit]
    phrase = re.compile(r'(?<!\w)' + r'\W+'.join(re.escape(word) for word in words) + r'(?!\w)') if words else None
    start = max(candidates, key=lambda i: (
        bool(phrase and phrase.search(normalize(' '.join(lines[i:i + 2])))),
        len(set().union(*hits[i:i + 2])))) if candidates else 0

    def shorten(line):
        if len(line) <= limit:
            return line
        offset = 0
        for word in line.split(' '):
            if any(token in normalize(word) for token in words):
                break
            offset += len(word) + 1
        else:
            offset = 0  # A context-only line should show its beginning.
        left = max(0, min(offset, len(line)) - 25)
        right = min(len(line), left + limit)
        return ('…' if left else '') + line[left:right] + ('…' if right < len(line) else '')

    return '\n'.join(shorten(line) for line in lines[start:start + 2])


class SongSearch:
    def __init__(self, root, repository=None, extra_paths=()):
        self.root = Path(root)
        self.repository = repository or SongRepository()
        self.songs = []
        self.failures = []
        self.extra_paths = extra_paths

    def rebuild(self):
        songs, failures = [], []
        family_ids, base_ids = set(), {}
        if not self.root.is_dir() and not self.extra_paths:
            raise OSError(f'Složka písní není dostupná: {self.root}')
        extra = set(self.extra_paths)
        remote_ids = set()
        local = sorted(self.root.rglob('*'), key=lambda p: str(p).casefold())
        for path in [*self.extra_paths, *local]:
            if not path.is_file() or path.suffix.lower() != '.xml' or path.name == '.xml':
                continue
            try:
                song = self.repository.load(path)
                if not song.title.strip():
                    raise ValueError('Prázdný název písně')
                identifier = song.attributes.get("song-id", "").lower()
                if path in extra:
                    remote_ids.add(identifier)
                elif not identifier and path.parent == self.root:
                    seed = hashlib.sha256(f"superpresenter:songs:{path.name}".encode()).digest()
                    identifier = str(uuid.UUID(bytes=seed[:16], version=4))
                if path not in extra and identifier in remote_ids:
                    continue
                title = versioned_title(song, path.name)
                if family := song.attributes.get("song-family"):
                    family_ids.add(family)
                elif identifier:
                    base_ids[len(songs)] = identifier
                fields = [('Název', title, 2), ('Soubor', path.name, 3)]
                fields.extend((f'{variant.name} / {section.identifier}', '\n'.join(section.lines), 4)
                              for variant in song.variants for section in variant.sections)
                songs.append(IndexedSong(path.resolve(), title, tuple(
                    SearchField(location, text, normalize(text), rank)
                    for location, text, rank in fields)))
            except (SongRepositoryError, OSError, ValueError) as exc:
                failures.append(path)
                logger.warning('Nelze indexovat píseň %s: %s', path, exc)
        for index, identifier in base_ids.items():
            if identifier in family_ids:
                entry = songs[index]
                title = f"{entry.title} (Výchozí)"
                songs[index] = replace(entry, title=title,
                    fields=(SearchField("Název", title, normalize(title), 2), *entry.fields[1:]))
        self.songs, self.failures = songs, failures

    def search(self, query):
        query = normalize(query)
        words = query.split()
        if not words:
            return []
        if re.fullmatch(r'[0-9]+', query):
            return self._search_number(query)
        phrase = re.compile(r'(?<!\w)' + r'\W+'.join(re.escape(word) for word in words) + r'(?!\w)')
        whole_words = [re.compile(r'(?<!\w)' + re.escape(word) + r'(?!\w)') for word in words]
        results = []
        for song in self.songs:
            matches = []
            for field in song.fields:
                if not all(word in field.normalized for word in words):
                    continue
                exact_phrase = phrase.search(field.normalized)
                # Titles, then lyrics, then filenames within each match quality.
                priority = {2: 0, 4: 1, 3: 2}[field.rank]
                if exact_phrase:
                    rank = 2 + priority
                    if field.rank == 2:
                        rank = 0 if field.normalized == query else 1 if exact_phrase.start() == 0 else 2
                elif all(pattern.search(field.normalized) for pattern in whole_words):
                    rank = 5 + priority
                else:
                    rank = 8 + priority
                matches.append((rank, field))
            if not matches:
                continue
            rank, field = min(matches, key=lambda item: item[0])
            snippet_field = field
            if field.rank < 4:
                sections = [item for item in song.fields if item.rank == 4 and item.text.strip()]
                if sections:
                    snippet_field = max(sections, key=lambda item: (
                        bool(phrase.search(item.normalized)),
                        sum(pattern.search(item.normalized) is not None for pattern in whole_words),
                        sum(word in item.normalized for word in words)))
            results.append(SearchResult(song.path, song.title, field.location,
                                        excerpt(snippet_field.text, words), rank))
        return sorted(results, key=lambda r: (r.rank, normalize(r.title), r.title, str(r.path)))

    def _search_number(self, query):
        """Match hymnal number prefixes and sort by number, not song title."""
        results = []
        for song in self.songs:
            match = re.match(r'^(\d+)(?:\s*[-–—.]\s*|$)', song.path.stem)
            if not match or not match[1].startswith(query):
                continue
            number = match[1]
            sections = [field for field in song.fields if field.rank == 4 and field.text.strip()]
            snippet = excerpt(sections[0].text, [query]) if sections else ''
            result = SearchResult(song.path, song.title, 'Soubor', snippet,
                                  0 if number == query else 1)
            results.append((int(number), result))
        return [result for _, result in sorted(results, key=lambda item: (
            item[1].rank, item[0], normalize(item[1].title), item[1].title, str(item[1].path)))]
