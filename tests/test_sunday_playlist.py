import json
import os
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo
from tkinter import messagebox

from superpresenter.services.presentation_session import WidgetSource
from superpresenter.services.sunday_playlist import SundayError, SundayLibrary, automatic_due, next_sunday
from superpresenter.ui.sunday_sync import SundaySync
import test_song_service as service_test
import test_release_stability as release_test


def playlist_xml(title="Zkouška"):
    return service_test.xml("Původní").replace("Zkouška", title).replace(
        "</slide>", '<repetition name="sál" main="yes">v1</repetition></slide>',
    )


class SundayScheduleTests(unittest.TestCase):
    def test_schedule_and_early_manual_download(self):
        zone = ZoneInfo("Europe/Prague")
        for day in ("2026-03-29", "2026-07-12"):
            before = datetime.fromisoformat(day + "T07:59:59").replace(tzinfo=zone)
            due = before.replace(hour=8, minute=0, second=0)
            self.assertFalse(automatic_due(before, None))
            self.assertTrue(automatic_due(due.replace(hour=10), None))
            self.assertTrue(automatic_due(due, {"sunday": day, "downloadedAt": before.isoformat()}))
            self.assertFalse(automatic_due(due, {"sunday": day, "downloadedAt": due.isoformat()}))
        monday = datetime.fromisoformat("2026-12-14T09:00:00").replace(tzinfo=zone)
        self.assertFalse(automatic_due(monday, None))
        self.assertEqual(next_sunday(monday).isoformat(), "2026-12-20")


class SundayDownloadTests(unittest.TestCase):
    setUp = service_test.SongServiceTest.setUp
    start = service_test.SongServiceTest.start
    request = service_test.SongServiceTest.request
    login = service_test.SongServiceTest.login
    destroy = release_test.ReleaseTests.destroy

    def test_real_service_refresh_then_offline_cache(self):
        leader = self.login("leader")
        song_id = service_test.SONG
        song_path = f"/songs/{song_id}"
        initial = playlist_xml()
        self.request(200, "PUT", song_path, token=leader, body={"xml": initial, "expectedRevision": 0})
        day = "2026-12-13"
        draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            "sunday": day, "expectedVersion": 0, "items": [{"id": song_id, "revision": 1}] * 2,
        })
        path = f"/playlists/{draft['id']}"
        confirmed = self.request(200, "POST", path + "/confirm", token=leader, body={"expectedVersion": draft["version"]})
        directory = Path(self.path.parent, "desktop")
        directory.mkdir()
        library = SundayLibrary(directory)
        library.config_path.write_text(json.dumps({
            "apiUrl": f"http://127.0.0.1:{self.port}", "token": self.desktop,
        }), encoding="utf-8")
        with patch.dict(os.environ, {"SUPERPRESENTER_SONG_API_URL": f"http://127.0.0.1:{self.port}",
                                     "SUPERPRESENTER_SONG_API_TOKEN": self.desktop}):
            cached = library.fetch(day)
            self.assertEqual(cached["version"], confirmed["version"])
            paths = library.materialize(cached)
            self.assertEqual(len(paths), 2)
            sources = [WidgetSource(str(path)) for path in paths]
            self.assertEqual([source.song.title for source in sources], ["Zkouška", "Zkouška"])
            self.assertEqual(sources[0].repetitions, "(v1)*3")
            self.assertEqual(sources[0].song.main_repetition, "default")
            self.assertEqual(library.sync_song_library(), 1)
            self.assertEqual(library.sync_song_library(), 0)
            cached_song = library.cached_song_paths()[0]
            update = initial.replace("Původní", "Opravená")
            self.request(200, "PUT", song_path, token=leader, body={"xml": update, "expectedRevision": 1})
            self.request(200, "POST", path + "/reviews", token=leader, body={
                "expectedVersion": confirmed["version"], "position": 0, "revision": 2, "decision": "all",
            })
            updated = library.fetch(day)
            self.assertGreater(updated["version"], cached["version"])
            self.assertIn("Opravená", updated["items"][0]["xml"])
            self.assertIn("Původní", paths[0].read_text(encoding="utf-8"))
            self.assertEqual(library.sync_song_library(), 1)
            self.assertNotEqual(cached_song, library.cached_song_paths()[0])
            self.assertIn("Opravená", library.cached_song_paths()[0].read_text(encoding="utf-8"))
            self.assertIn("Původní", cached_song.read_text(encoding="utf-8"))
            with self.assertRaisesRegex(SundayError, "zatím není potvrzený"):
                library.fetch("2026-12-20")
            self.assertEqual(library.cached(), updated)
        with patch.dict(os.environ, {"SUPERPRESENTER_SONG_API_URL": "http://127.0.0.1:1",
                                     "SUPERPRESENTER_SONG_API_TOKEN": self.desktop}):
            with self.assertRaises(SundayError):
                library.fetch(day)
            self.assertEqual(updated, library.cached())

    def test_existing_tuesday_button_inserts_confirmed_event_before_sunday(self):
        release_test.ReleaseTests.setUp(self)
        gui = self.gui
        leader = self.login("leader")
        song_id = service_test.SONG
        day, sunday = "2026-12-15", "2026-12-20"
        self.request(200, "PUT", "/playlists/events", token=leader,
                     body={"date": day, "name": "Úterní setkání"})
        for revision, term, title in ((1, day, "Úterní píseň"), (2, sunday, "Nedělní píseň")):
            self.request(200, "PUT", f"/songs/{song_id}", token=leader,
                         body={"xml": playlist_xml(title), "expectedRevision": revision - 1})
            draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
                "sunday": term, "expectedVersion": 0, "items": [{"id": song_id, "revision": revision}],
            })
            self.request(200, "POST", f"/playlists/{draft['id']}/confirm", token=leader,
                         body={"expectedVersion": draft["version"]})
        self.request(200, "PUT", "/playlists/draft", token=leader, body={
            "sunday": "2026-12-14", "expectedVersion": 0, "items": [{"id": song_id, "revision": 1}],
        })
        library = SundayLibrary(Path(self.path.parent, "event-desktop"))
        with patch.dict(os.environ, {"SUPERPRESENTER_SONG_API_URL": f"http://127.0.0.1:{self.port}",
                                     "SUPERPRESENTER_SONG_API_TOKEN": self.desktop}):
            preview = library.fetch(sunday, on_or_after="2026-12-14")
            self.assertEqual((preview["sunday"], preview["eventName"]), (day, "Úterní setkání"))
            self.assertEqual(library.fetch(sunday, on_or_after="2026-12-16")["sunday"], sunday)
            gui.sunday_sync.close()
            gui.sunday_sync = SundaySync(gui.win, gui._update_sunday_status, gui._offer_sunday_playlist, library)
            self.addCleanup(gui.sunday_sync.close)
            now = datetime.fromisoformat(day + "T18:00:00").replace(tzinfo=ZoneInfo("Europe/Prague"))
            with (
                patch("superpresenter.ui.sunday_sync.prague_now", return_value=now),
                patch.object(messagebox, "askyesno", return_value=True) as confirm,
            ):
                gui.openSongSearch()
                window = gui._song_search_window
                self.assertEqual(window.sunday_button.cget("text"), "Chvály na neděli")
                previous = list(gui.sourceList)
                window.sunday_button.invoke()
                deadline = time.monotonic() + 10
                while len(gui.sourceList) == len(previous) and time.monotonic() < deadline:
                    gui.win.update()
                    time.sleep(.025)
                self.assertEqual(gui.sourceList[:len(previous)], previous)
                self.assertEqual([gui.sources[index].song.title for index in gui.sourceList[len(previous):]], ["Úterní píseň"])
                confirm.assert_called_once()
                self.assertIn("Úterní setkání", confirm.call_args.args[1])
                self.assertEqual(library.cached()["sunday"], day)
            self.error.assert_not_called()
