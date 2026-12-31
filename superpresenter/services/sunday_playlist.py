"""Download and retain the last complete, confirmed Sunday playlist."""

import json
import os
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile, mkdtemp
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zoneinfo import ZoneInfo

from superpresenter.services.projection_config import user_config_dir
from superpresenter.services.song_repository import SongLoadError, SongRepository, SongSaveError
from superpresenter.song_service_review import validate_snapshot

MAX_DOWNLOAD = 128 * 1024 * 1024


class SundayError(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def prague_now():
    return datetime.now(ZoneInfo("Europe/Prague"))


def next_sunday(now):
    day = now.date()
    return day + timedelta(days=(6 - day.weekday()) % 7)


def automatic_due(now, cached):
    if now.weekday() != 6 or now.hour < 8:
        return False
    if cached and cached["sunday"] == now.date().isoformat():
        downloaded = datetime.fromisoformat(cached["downloadedAt"])
        return downloaded < now.replace(hour=8, minute=0, second=0, microsecond=0)
    return True


class SundayLibrary:
    def __init__(self, directory=None):
        self.directory = Path(directory) if directory is not None else user_config_dir()
        self.config_path = self.directory / "sunday-playlist.json"
        self.cache_path = self.directory / "sunday-playlist-cache.json"

    def settings(self):
        try:
            config = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            config = {}
        except (ValueError, OSError) as exc:
            raise SundayError("Nastavení nedělního playlistu nelze načíst.") from exc
        if not isinstance(config, dict):
            raise SundayError("Nastavení nedělního playlistu musí být objekt JSON.")
        return config

    def configured_band(self, config):
        band = os.environ.get("SUPERPRESENTER_SONG_BAND_ID", config.get("bandId", "default"))
        if not isinstance(band, str) or not re.fullmatch(r"default|[0-9a-f-]{36}", band):
            raise SundayError("Identifikátor kapely v nastavení není platný.")
        return band

    def configuration(self):
        config = self.settings()
        url = os.environ.get("SUPERPRESENTER_SONG_API_URL", config.get("apiUrl", ""))
        token = os.environ.get("SUPERPRESENTER_SONG_API_TOKEN", config.get("token", ""))
        if not isinstance(url, str) or not url.strip() or not isinstance(token, str) or not token.strip():
            raise SundayError(f"Nastavte adresu a desktopový token v {self.config_path}.")
        try:
            base = urlsplit(url.strip())
            local = base.hostname in ("localhost", "127.0.0.1", "::1")
        except ValueError as exc:
            raise SundayError("Adresa služby je neplatná.") from exc
        if (not base.hostname or base.query or base.fragment or base.username is not None
                or not (base.scheme == "https" or (local and base.scheme == "http"))):
            raise SundayError("Služba musí používat HTTPS nebo místní adresu.")
        return url.strip().rstrip("/"), token.strip(), local, self.configured_band(config)

    def cache_for_band(self, band):
        return self.cache_path if band == "default" else self.directory / f"sunday-playlist-cache-{band}.json"

    def cached(self):
        try:
            band = self.configured_band(self.settings())
            with self.cache_for_band(band).open("rb") as stream:
                cached = read_json(stream)
            prepare_songs(cached, cached["sunday"], band)
            if datetime.fromisoformat(cached["downloadedAt"]).tzinfo is None:
                return None
            return cached
        except (KeyError, OSError, TypeError, ValueError):
            return None

    def fetch(self, sunday, *, on_or_after=None):
        base, token, local, band = self.configuration()
        handlers = [NoRedirect()]
        if local:
            handlers.append(ProxyHandler({}))
        query = {"sunday": sunday}
        if on_or_after is not None:
            query["onOrAfter"] = on_or_after
        if band != "default":
            query["band"] = band
        request = Request(base + "/api/playlists?" + urlencode(query),
                          headers={"Authorization": "Bearer " + token, "Accept": "application/json"})
        try:
            with build_opener(*handlers).open(request, timeout=8) as response:
                playlist = read_json(response)
        except HTTPError as exc:
            exc.close()
            message = {
                401: "Desktopový token není platný.",
                403: "Desktop nemá přístup k playlistu.",
                404: "Do nejbližší neděle zatím není potvrzený playlist." if on_or_after else
                     "Pro tento termín zatím není potvrzený playlist.",
            }.get(exc.code, f"Služba vrátila HTTP {exc.code}.")
            raise SundayError(message) from exc
        except (OSError, URLError) as exc:
            raise SundayError("Služba nedělních playlistů je nedostupná.") from exc
        day = sunday
        if on_or_after is not None:
            day = playlist.get("sunday") if isinstance(playlist, dict) else None
            if not isinstance(day, str) or not on_or_after <= day <= sunday:
                raise SundayError("Služba nevrátila playlist pro požadované období.")
        prepare_songs(playlist, day, band)
        playlist["downloadedAt"] = datetime.now(timezone.utc).isoformat()
        self.store(playlist, band)
        return playlist

    def store(self, playlist, band="default"):
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.directory, delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(playlist, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(self.cache_for_band(band))
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def materialize(self, playlist):
        songs = prepare_songs(playlist, playlist["sunday"], self.configured_band(self.settings()))
        if not songs:
            return []
        parent = self.directory / "nedelni-pisne"
        parent.mkdir(parents=True, exist_ok=True)
        folder = Path(mkdtemp(prefix=playlist["sunday"] + "-", dir=parent))
        repo = SongRepository()
        paths = []
        try:
            for position, song in enumerate(songs, 1):
                path = folder / f"{position:02d}.xml"
                repo.save(song, path)
                paths.append(path)
        except SongSaveError as exc:
            for path in paths:
                path.unlink()
            folder.rmdir()
            raise SundayError("Pracovní kopie písní se nepodařilo uložit.") from exc
        return paths


def read_json(stream):
    body = stream.read(MAX_DOWNLOAD + 1)
    if len(body) > MAX_DOWNLOAD:
        raise SundayError("Nedělní playlist je příliš velký.")
    try:
        return json.loads(body)
    except (ValueError, RecursionError) as exc:
        raise SundayError("Služba nevrátila platná data playlistu.") from exc


def prepare_songs(playlist, sunday, band="default"):
    if (not isinstance(playlist, dict) or playlist.get("state") != "confirmed"
            or playlist.get("band_id") != band or playlist.get("sunday") != sunday
            or type(playlist.get("version")) is not int or playlist["version"] < 1
            or not isinstance(playlist.get("items"), list) or len(playlist["items"]) > 100):
        raise SundayError("Služba nevrátila potvrzený playlist pro zvolené datum.")
    try:
        day = date.fromisoformat(sunday)
        if day.isoformat() != sunday:
            raise ValueError
    except (TypeError, ValueError) as exc:
        raise SundayError("Datum playlistu není platné.") from exc
    songs = []
    repo = SongRepository()
    for position, item in enumerate(playlist["items"], 1):
        try:
            xml, name = item["xml"], item["arrangement"]
            if not isinstance(xml, str) or not isinstance(name, str) or not name:
                raise ValueError
            song = repo.loads(xml.encode("utf-8"))
            if not song.attributes.get("song-id") or song.attributes["song-id"].lower() != item["id"]:
                raise ValueError
            validate_snapshot(xml, name)
            selected = next((order for order in song.repetitions if order.name == name), song.selected_repetition)
            for order in song.repetitions:
                order.is_main = order is selected
        except (KeyError, TypeError, ValueError, SongLoadError) as exc:
            raise SundayError(f"Položku {position} nedělního playlistu nelze načíst.") from exc
        songs.append(song)
    return songs
