import http.client
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

from superpresenter.song_service import Server, add_account
from superpresenter.song_service_review import deadline_passed, review_snapshot
from superpresenter.song_service_store import MIGRATIONS, copy_database, database, import_library, migrate

SONG = "d706ac2a-0c28-4a81-b459-43428fb2569c"
PASSWORD = "local test password"
SUNDAY = "2026-12-13"
ORIGIN = "http://127.0.0.1:5173"


def xml(text):
    return (
        f'<slide song-id="{SONG}" name="Zkouška"><variant name="čeština">'
        f'<section name="v1">{text}</section></variant><variant name="English">'
        '<section name="v1">Verse</section></variant>'
        '<repetition name="default" main="true">(v1)*3</repetition></slide>'
    )


class SongServiceTest(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(temp, "library.sqlite3")
        migrate(self.path)
        migrate(self.path)
        with database(self.path, write=True) as db:
            add_account(db, "leader", "leader", PASSWORD)
            add_account(db, "member", "member", PASSWORD)
            self.desktop = add_account(db, "desktop", "desktop")
        self.start(self.path)

    def start(self, path, origins=(ORIGIN,), **settings):
        server = self.enterContext(Server(path, 0, origins, **settings))
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.port = server.server_port

    def request(self, status, method, path, *, token=None, body=None, origin=None, headers=None):
        headers = dict(headers or {})
        if token:
            headers["Authorization"] = "Bearer " + token
        if origin:
            headers["Origin"] = origin
        if body is not None:
            body = json.dumps(body)
            headers["Content-Type"] = "application/json"
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, "/api" + path, body=body, headers=headers)
            response = connection.getresponse()
            self.assertEqual(response.status, status)
            if origin == ORIGIN:
                self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
            if status == 204:
                return None
            return json.loads(response.read())
        finally:
            connection.close()

    def login(self, username, status=200, password=PASSWORD):
        return self.request(status, "POST", "/login", origin=ORIGIN,
                            body={"username": username, "password": password}).get("token")

    def test_chord_only_revision_is_detected_and_copied(self):
        source = xml("Text")
        before = source.replace('<section name="v1">Text', '<section name="v1" web-chords="(A)Text">Text')
        after = source.replace('<section name="v1">Text', '<section name="v1" web-chords="(B/C)Text">Text')
        differences, snapshot = review_snapshot(before, after, "default")
        self.assertEqual(differences["text"], [
            {"language": "čeština", "section": "v1", "before": "(A)Text", "after": "(B/C)Text"},
        ])
        self.assertIn('web-chords="(B/C)Text">Text', snapshot)

    def test_queue_migration_preserves_existing_event_and_entry(self):
        old_migrations = self.path.parent / "old-migrations"
        old_migrations.mkdir()
        for script in sorted(MIGRATIONS.glob("*.sql"))[:5]:
            (old_migrations / script.name).write_bytes(script.read_bytes())
        old_db = self.path.parent / "existing.sqlite3"
        with patch("superpresenter.song_service_store.MIGRATIONS", old_migrations):
            migrate(old_db)
        with database(old_db, write=True) as db:
            db.execute("INSERT INTO songs VALUES (?)", (SONG,))
            db.execute("INSERT INTO song_revisions(song_id, revision, title, xml) VALUES (?, 1, ?, ?)",
                       (SONG, "Zkouška", xml("Text")))
            db.execute("INSERT INTO live_events (id, name, name_key, active_entry) VALUES ('event', 'Akce', 'akce', 42)")
            db.execute("INSERT INTO live_event_queue VALUES (42, 'event', ?, 1)", (SONG,))
        migrate(old_db)
        with database(old_db, write=True) as db:
            self.assertEqual(db.execute("SELECT active_entry FROM live_events").fetchone()[0], 42)
            self.assertEqual(db.execute("SELECT song_id FROM live_event_queue WHERE id = 42").fetchone()[0], SONG)
            db.execute("DELETE FROM live_event_queue WHERE id = 42")
            entry = db.execute("INSERT INTO live_event_queue (event_id, song_id, revision) VALUES ('event', ?, 1)",
                               (SONG,)).lastrowid
            self.assertGreater(entry, 42)

    def test_live_events_keep_control_and_queues_separate(self):
        secret = "local_test_proxy_secret_with_32_characters"
        self.start(self.path, proxy_secret=secret)
        path = "/songbook/events"
        access = {"X-Song-Reader": "1", "X-Song-Reader-Scope": "events", "X-Song-Proxy-Secret": secret}
        catalogue = {**access, "X-Song-Reader-Scope": "catalogue"}
        self.request(401, "GET", path)
        self.request(403, "POST", path, headers=catalogue, body={"name": "Zakázaná"})
        first = self.request(200, "POST", path, headers=access, body={"name": "Pánská víkendovka"})
        self.request(409, "POST", path, headers=access, body={"name": "PANSKA VIKENDOVKA"})
        second = self.request(200, "POST", path, headers=access, body={"name": "Zkouška"})
        leader = self.login("leader")
        self.request(200, "PUT", f"/songs/{SONG}", token=leader,
                     body={"xml": xml("Původní verze"), "expectedRevision": 0})

        one = f"{path}/{first['id']}"
        two = f"{path}/{second['id']}"
        a = "083941fe-2a7f-4b79-b226-c31efbbc4170"
        b = "8d594eec-6791-4d01-a50a-ca19373dd444"
        entry = self.request(200, "POST", one + "/queue", headers=access, body={"song": SONG})["entry"]
        self.request(200, "POST", one + "/control", headers=access, body={"action": "claim", "client": a})
        self.request(409, "POST", one + "/control", headers=access, body={"action": "claim", "client": b})
        self.request(200, "POST", two + "/control", headers=access, body={"action": "claim", "client": b})
        self.request(422, "POST", two + "/control", headers=access,
                     body={"action": "select", "client": b, "entry": entry})
        self.request(200, "POST", one + "/control", headers=access,
                     body={"action": "select", "client": a, "entry": entry})
        self.request(200, "POST", one + "/control", headers=access,
                     body={"action": "part", "client": a, "entry": entry, "part": 1})
        state = self.request(200, "GET", one, headers=access)
        self.assertEqual((state["activeEntry"], state["part"], state["controlled"]), (entry, 1, True))
        self.assertNotIn("controller", state)
        self.assertEqual(self.request(200, "GET", two, headers=access)["queue"], [])
        self.request(404, "GET", two + f"/songs/{entry}", headers=access)
        self.request(200, "PUT", f"/songs/{SONG}", token=leader,
                     body={"xml": xml("Nová verze"), "expectedRevision": 1})
        self.assertIn("Původní verze", self.request(200, "GET", one + f"/songs/{entry}", headers=access)["xml"])
        with database(self.path, write=True) as db:
            db.execute("UPDATE live_events SET lease_until = 0 WHERE id = ?", (first["id"],))
        self.request(200, "POST", one + "/control", headers=access, body={"action": "claim", "client": b})
        self.request(409, "POST", one + "/control", headers=access, body={"action": "renew", "client": a})
        next_entry = self.request(200, "POST", one + "/queue", headers=access, body={"song": SONG})["entry"]
        self.request(200, "POST", one + "/control", headers=access,
                     body={"action": "select", "client": b, "entry": next_entry, "start": "title"})
        self.assertEqual(self.request(200, "GET", one, headers=access)["part"], -1)
        self.request(200, "POST", one + "/control", headers=access,
                     body={"action": "part", "client": b, "entry": next_entry, "part": 0})
        self.assertEqual(self.request(200, "GET", one, headers=access)["part"], 0)
        self.request(200, "POST", one + "/control", headers=access,
                     body={"action": "select", "client": b, "entry": entry, "start": "end"})
        self.assertEqual(self.request(200, "GET", one, headers=access)["part"], -2)
        self.request(200, "POST", two + "/queue/remove", headers=access, body={"entry": entry})
        self.assertEqual(self.request(200, "GET", one, headers=access)["activeEntry"], entry)
        self.request(200, "POST", one + "/queue/remove", headers=access, body={"entry": entry})
        state = self.request(200, "GET", one, headers=access)
        self.assertEqual((state["activeEntry"], state["part"]), (next_entry, 0))
        self.request(200, "POST", one + "/queue/remove", headers=access, body={"entry": next_entry})
        self.assertIsNone(self.request(200, "GET", one, headers=access)["activeEntry"])
        added_again = self.request(200, "POST", one + "/queue", headers=access, body={"song": SONG})["entry"]
        self.assertGreater(added_again, next_entry)
        self.request(403, "POST", one + "/delete", headers=catalogue, body={})
        self.request(200, "POST", one + "/delete", headers=access, body={})
        self.request(404, "GET", one, headers=access)
        self.request(200, "GET", two, headers=access)
        self.request(200, "GET", f"/songs/{SONG}", token=leader)
        with database(self.path) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM live_event_queue WHERE id = ?", (added_again,)).fetchone())

    def test_search_uses_latest_lyrics_in_editor_and_songbook(self):
        self.start(self.path, local_editor=True)
        editor = {"X-Song-Editor": "1"}
        reader = {"X-Song-Reader": "1"}
        source = xml("Čas pro zpěv,\npro nový den").replace("Verse", "Morning comes")
        self.request(200, "PUT", f"/songs/{SONG}", headers=editor,
                     body={"xml": source, "expectedRevision": 0})

        def find(term, path="/songs", headers=editor):
            return self.request(200, "GET", path + "?" + urlencode({"q": term}), headers=headers)

        original = [{"id": SONG, "title": "Zkouška", "revision": 1}]
        self.assertEqual(find("ZKOUSKA"), original)
        self.assertEqual(find("zpev pro novy"), [{**original[0], "excerpt": "Čas pro zpěv,\npro nový den"}])
        self.assertEqual(find("morning comes", "/songbook/songs", reader),
                         [{**original[0], "excerpt": "Morning comes"}])
        self.request(200, "PUT", f"/songs/{SONG}", headers=editor,
                     body={"xml": xml("Jiný refrén"), "expectedRevision": 1})
        self.assertEqual(find("zpev pro novy"), [])
        self.assertEqual(find("jiny refren", "/songbook/songs", reader),
                         [{"id": SONG, "title": "Zkouška", "revision": 2, "excerpt": "Jiný refrén"}])

    def test_band_playlists_share_text_and_survive_rename(self):
        leader = self.login("leader")
        self.request(403, "POST", "/bands", token=self.desktop, body={"name": "Zakázaná"})
        first = self.request(200, "POST", "/bands", token=leader, body={"name": "První kapela"})
        second = self.request(200, "POST", "/bands", token=leader, body={"name": "Druhá kapela"})
        self.request(422, "POST", "/bands", token=leader, body={"name": " PRVNÍ kapela "})
        day = (datetime.now(ZoneInfo("Europe/Prague")).date() + timedelta(days=1)).isoformat()
        song_path = f"/songs/{SONG}"
        initial = xml("Společný text")
        first_order = f'<repetition name="band:{first["id"]}">v1 v1</repetition>'
        primary = initial.replace("</slide>", first_order + "</slide>")
        self.request(200, "PUT", song_path, token=leader, body={"xml": primary, "expectedRevision": 0})

        def draft(band, revision):
            return self.request(200, "PUT", "/playlists/draft", token=leader, body={
                "sunday": day, "band": band["id"], "expectedVersion": 0,
                "items": [{"id": SONG, "revision": revision, "arrangement": "band:" + band["id"]}],
            })

        both = primary.replace("</slide>", f'<repetition name="band:{second["id"]}">v1</repetition></slide>')
        self.request(200, "PUT", song_path, token=leader, body={"xml": both, "expectedRevision": 1})
        with ThreadPoolExecutor(max_workers=2) as workers:
            first_draft = workers.submit(draft, first, 1)
            second_draft = workers.submit(draft, second, 2)
            a, b = first_draft.result(), second_draft.result()
        path_a = f"/playlists/{a['id']}"
        path_b = f"/playlists/{b['id']}"
        self.request(200, "POST", path_a + "/confirm", token=leader, body={"expectedVersion": a["version"]})
        self.request(200, "POST", path_b + "/confirm", token=leader, body={"expectedVersion": b["version"]})
        self.assertNotEqual(a["id"], b["id"])
        self.assertEqual(self.request(200, "GET", path_a + "/reviews", token=leader)["items"], [])
        self.request(200, "PUT", "/bands/" + first["id"], token=leader, body={"name": "Přejmenovaná kapela"})
        query = f"/playlists?sunday={day}&band={first['id']}"
        confirmed = self.request(200, "GET", query, token=leader)
        self.assertEqual(confirmed["id"], a["id"])
        self.assertEqual(confirmed["bandName"], "Přejmenovaná kapela")
        self.assertEqual(confirmed["items"][0]["arrangement"], "band:" + first["id"])
        self.request(403, "GET", query, token=self.desktop)
        with database(self.path, write=True) as db:
            db.execute("INSERT INTO desktop_bands VALUES ('desktop', ?)", (first["id"],))
        self.assertEqual(self.request(200, "GET", query, token=self.desktop)["id"], a["id"])
        self.request(404, "GET", path_b, token=self.desktop)

        secret = "local_test_proxy_secret_with_32_characters"
        self.start(self.path, proxy_secret=secret)
        headers = {"X-Song-Reader": "1", "X-Song-Reader-Scope": "upcoming:" + first["id"], "X-Song-Proxy-Secret": secret}
        link = "/songbook/playlists/upcoming?band="
        self.assertEqual(self.request(200, "GET", link + first["id"], headers=headers)["id"], a["id"])
        self.request(403, "GET", link + second["id"], headers=headers)

    def test_upcoming_link_skips_past_and_drafts_with_its_own_scope(self):
        secret = "local_test_proxy_secret_with_32_characters"
        self.start(self.path, proxy_secret=secret)
        leader = self.login("leader")
        self.request(200, "PUT", f"/songs/{SONG}", token=leader,
                     body={"xml": xml("Původní"), "expectedRevision": 0})
        today = datetime.now(ZoneInfo("Europe/Prague")).date()
        reader = {"X-Song-Reader": "1", "X-Song-Reader-Scope": "upcoming", "X-Song-Proxy-Secret": secret}
        path = "/songbook/playlists/upcoming"
        self.request(401, "GET", path)
        self.request(403, "GET", path, headers={**reader, "X-Song-Reader-Scope": "catalogue"})
        self.request(403, "POST", path, headers=reader)
        self.request(404, "GET", path, headers=reader)
        drafts = []
        for offset in (-1, 0, 1, 2):
            draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
                "sunday": (today + timedelta(days=offset)).isoformat(),
                "expectedVersion": 0, "items": [{"id": SONG, "revision": 1}],
            })
            drafts.append(draft)
            if offset != 0:
                self.request(200, "POST", f"/playlists/{draft['id']}/confirm", token=leader,
                             body={"expectedVersion": draft["version"]})
        self.assertEqual(self.request(200, "GET", path, headers=reader)["id"], drafts[2]["id"])
        self.request(403, "GET", f"/songbook/playlists/{drafts[2]['id']}", headers=reader)
        older_date = (today - timedelta(days=1)).isoformat()
        self.assertEqual(self.request(200, "GET", path + "?sunday=" + older_date, headers=reader)["id"], drafts[0]["id"])
        self.request(404, "GET", path + "?sunday=" + today.isoformat(), headers=reader)
        day = today + timedelta(days=3)
        if day.weekday() == 6:
            day += timedelta(days=1)
        named_event = day.isoformat()
        self.request(200, "PUT", "/playlists/events", token=leader,
                     body={"date": named_event, "name": "Večer chval"})
        schedule = self.request(200, "GET", path + "?view=schedule", headers=reader)
        expected_events = [(today + timedelta(days=offset)).isoformat()
                           for offset in (-1, 1, 2) if (today + timedelta(days=offset)).weekday() != 6]
        self.assertEqual(schedule, {"today": today.isoformat(), "events": expected_events + [named_event],
                                    "eventNames": {named_event: "Večer chval"}})
        self.request(404, "GET", path + "?sunday=" + named_event, headers=reader)
        self.request(403, "GET", path + "?view=schedule", headers={**reader, "X-Song-Reader-Scope": "catalogue"})
        self.request(200, "POST", f"/playlists/{drafts[1]['id']}/confirm", token=leader,
                     body={"expectedVersion": drafts[1]["version"]})
        self.assertEqual(self.request(200, "GET", path, headers=reader)["id"], drafts[1]["id"])

    def test_songbook_proxy_scopes_and_stable_confirmed_link(self):
        leader = self.login("leader")
        song_path = f"/songs/{SONG}"
        initial = xml("První text")
        self.request(200, "PUT", song_path, token=leader, body={"xml": initial, "expectedRevision": 0})
        draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            "sunday": SUNDAY, "expectedVersion": 0, "items": [{"id": SONG, "revision": 1}],
        })
        secret = "local_test_proxy_secret_with_32_characters"
        self.start(self.path, proxy_secret=secret)
        path = f"/songbook/playlists/{draft['id']}"
        reader = {"X-Song-Reader": "1", "X-Song-Reader-Scope": f"playlist:{draft['id']}"}
        self.request(401, "GET", path, headers=reader)
        reader["X-Song-Proxy-Secret"] = secret
        self.request(404, "GET", path, headers=reader)
        self.request(403, "GET", "/songbook/songs", headers=reader)
        self.request(403, "PUT", path, headers=reader)
        self.request(401, "GET", "/songs", headers=reader)
        catalogue = {**reader, "X-Song-Reader-Scope": "catalogue"}
        self.request(403, "GET", path, headers=catalogue)
        self.assertEqual(self.request(200, "GET", "/songbook/songs", headers=catalogue)[0]["id"], SONG)
        self.assertEqual(self.request(200, "GET", "/songbook" + song_path, headers=catalogue)["xml"], initial)
        editor_path = f"/playlists/{draft['id']}"
        confirmed = self.request(200, "POST", editor_path + "/confirm", token=leader,
                                 body={"expectedVersion": draft["version"]})
        playback = f"{path}/playback/{confirmed['version']}"
        upcoming = {**reader, "X-Song-Reader-Scope": "upcoming"}
        first, second = SONG, "a57b374b-7cae-4e20-8def-adaafb583483"
        self.request(401, "GET", playback)
        self.request(403, "POST", playback, headers=catalogue, body={"client": first, "action": "claim"})
        self.request(200, "POST", playback, headers=reader, body={"client": first, "action": "claim"})
        self.request(409, "POST", playback, headers=upcoming, body={"client": second, "action": "claim"})
        self.request(409, "POST", playback, headers=upcoming, body={
            "client": second, "action": "position", "position": 0, "part": 1,
        })
        self.request(422, "POST", playback, headers=reader, body={
            "client": first, "action": "position", "position": 1, "part": 1,
        })
        self.request(200, "POST", playback, headers=reader, body={
            "client": first, "action": "position", "position": 0, "part": 1,
        })
        self.assertEqual(self.request(200, "GET", playback, headers=upcoming),
                         {"position": 0, "part": 1, "controlled": True})
        self.request(200, "POST", playback, headers=reader, body={"client": first, "action": "release"})
        self.request(200, "POST", playback, headers=upcoming, body={"client": second, "action": "claim"})
        proposed = xml("Druhý text")
        self.request(200, "PUT", song_path, token=leader, body={"xml": proposed, "expectedRevision": 1})
        self.assertEqual(self.request(200, "GET", path, headers=reader)["items"][0]["xml"], initial)
        self.request(200, "POST", editor_path + "/reviews", token=leader, body={
            "position": 0, "revision": 2, "expectedVersion": confirmed["version"], "decision": "all",
        })
        self.assertEqual(self.request(200, "GET", path, headers=reader)["items"][0]["xml"], proposed)
        self.request(409, "GET", playback, headers=reader)

    def test_prague_sunday_starts_at_local_midnight_in_winter_and_summer(self):
        for sunday, before, after in (
            ("2026-03-29", "2026-03-28T22:59:59", "2026-03-28T23:00:00"),
            ("2026-07-12", "2026-07-11T21:59:59", "2026-07-11T22:00:00"),
        ):
            self.assertFalse(deadline_passed(sunday, datetime.fromisoformat(before).replace(tzinfo=timezone.utc)))
            self.assertTrue(deadline_passed(sunday, datetime.fromisoformat(after).replace(tzinfo=timezone.utc)))

    def test_late_text_all_and_keep_are_isolated_by_position(self):
        leader = self.login("leader")
        song_path = f"/songs/{SONG}"
        initial = xml("První\nDruhý").replace("(v1)*3", "(v1.1 @v1.1)*3").replace(
            ">Verse</section>", ">First\nSecond</section>",
        )
        self.request(200, "PUT", song_path, token=leader, body={"xml": initial, "expectedRevision": 0})
        draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            "sunday": "2026-03-29", "expectedVersion": 0, "items": [{"id": SONG, "revision": 1}] * 3,
        })
        path = f"/playlists/{draft['id']}"
        original = self.request(200, "POST", path + "/confirm", token=leader, body={"expectedVersion": draft["version"]})
        proposed = initial.replace("První\nDruhý", "Vložený\nPrvní\nDruhý").replace("(v1.1 @v1.1)*3", "v1").replace("Zkouška", "Nový název")
        self.request(200, "PUT", song_path, token=leader, body={"xml": proposed, "expectedRevision": 1})
        self.request(403, "GET", path + "/reviews", token=self.desktop)
        pending = self.request(200, "GET", path + "/reviews", token=leader)
        self.assertTrue(pending["late"])
        self.assertEqual(len(pending["items"]), 3)
        self.assertTrue(pending["items"][0]["warnings"])
        self.assertEqual(pending["items"][0]["orderAfter"], "v1")
        review = {"expectedVersion": original["version"], "position": 0, "revision": 2, "decision": "text"}
        self.request(422, "POST", path + "/reviews", token=leader, body=review)
        text_only = self.request(200, "POST", path + "/reviews", token=leader, body={**review, "checkedLines": True})
        self.assertIn("(v1.1 @v1.1)*3", text_only["items"][0]["xml"])
        self.assertIn("Vložený", text_only["items"][0]["xml"])
        self.assertEqual(text_only["items"][0]["title"], "Zkouška")
        self.request(409, "POST", path + "/reviews", token=leader, body={**review, "position": 1, "decision": "all"})
        whole = self.request(200, "POST", path + "/reviews", token=leader, body={
            **review, "expectedVersion": text_only["version"], "position": 1, "decision": "all",
        })
        kept = self.request(200, "POST", path + "/reviews", token=leader, body={
            **review, "expectedVersion": whole["version"], "position": 2, "decision": "keep",
        })
        self.assertEqual(kept["items"][1]["xml"], proposed)
        self.assertEqual(kept["items"][2]["xml"], initial)
        self.assertEqual(kept["sourceDraft"], draft["version"])
        self.assertEqual(self.request(200, "GET", path + "/reviews", token=leader)["items"], [])
        self.assertEqual(self.request(200, "GET", path, token=self.desktop), kept)

        update = {
            "sunday": draft["sunday"], "expectedVersion": draft["version"],
            "expectedPlaylistId": draft["id"],
            "items": [{"id": SONG, "revision": 1}] * 3 + [{"id": SONG, "revision": 2}],
        }
        self.request(409, "PUT", "/playlists/draft", token=leader, body={
            **update, "expectedConfirmedVersion": original["version"],
        })
        published = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            **update, "expectedConfirmedVersion": kept["version"],
        })
        self.assertEqual(published["items"][:3], kept["items"])
        self.assertEqual(published["items"][3]["xml"], proposed)
        self.assertEqual(self.request(200, "GET", path, token=self.desktop), published)
        self.assertEqual(self.request(200, "GET", path + "/reviews", token=leader)["items"], [])
        reordered = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            **update, "expectedVersion": published["sourceDraft"],
            "expectedConfirmedVersion": published["version"],
            "items": update["items"][:2], "previousPositions": [1, 0],
        })
        self.assertEqual(reordered["items"], [published["items"][1], published["items"][0]])
        empty = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            **update, "expectedVersion": reordered["sourceDraft"],
            "expectedConfirmedVersion": reordered["version"], "items": [], "previousPositions": [],
        })
        self.assertEqual(self.request(200, "GET", path, token=self.desktop), empty)
        self.assertEqual(empty["items"], [])

    def test_removing_section_blocks_text_only_acceptance(self):
        initial = xml("Text")
        proposed = initial.replace('<section name="v1">Text</section>', "")
        difference, _ = review_snapshot(initial, proposed, "default")
        self.assertTrue(difference["blockers"])

    def test_existing_site_grants_access_to_editor_requests(self):
        origin = "https://church.example"
        secret = "local_test_proxy_secret_with_32_characters"
        self.start(self.path, (origin,), proxy_secret=secret)
        proxy_headers = {"X-Song-Editor": "1", "X-Song-Editor-User": "leader-42"}
        song_path = f"/songs/{SONG}"
        initial = {"xml": xml("Původní"), "expectedRevision": 0}
        self.request(401, "GET", "/me", origin=origin, headers=proxy_headers)
        self.request(401, "PUT", song_path, origin=origin, headers=proxy_headers, body=initial)
        authenticated = {**proxy_headers, "X-Song-Proxy-Secret": secret}
        self.request(403, "OPTIONS", song_path, origin="https://other.example")
        identity = self.request(200, "GET", "/me", origin=origin, headers=authenticated)
        self.assertEqual(identity, {"role": "leader", "username": "web:leader-42"})
        self.request(200, "PUT", song_path, origin=origin, headers=authenticated, body=initial)
        self.request(401, "GET", song_path, origin=origin, headers=proxy_headers)
        self.request(401, "POST", "/login", origin=origin,
                     body={"username": "web:leader-42", "password": PASSWORD})

    def test_local_editor_requires_loopback_host_and_editor_header(self):
        self.start(self.path, local_editor=True)
        headers = {"X-Song-Editor": "1"}
        self.request(401, "GET", "/me", origin=ORIGIN)
        self.request(401, "GET", "/me", headers={**headers, "Host": "outside.example"})
        self.request(403, "GET", "/me", origin="https://outside.example", headers=headers)
        self.assertEqual(self.request(200, "GET", "/me", origin=ORIGIN, headers=headers)["username"], "local:editor")

    def test_role_permissions_and_pinned_snapshot_after_restore(self):
        leader = self.login("leader")
        member = self.login("member")
        self.login("leader", 401, "bad password")
        self.login("desktop", 401)
        self.request(204, "OPTIONS", "/songs", origin=ORIGIN)
        self.request(403, "OPTIONS", "/songs", origin="https://example.invalid")

        song_path = f"/songs/{SONG}"
        initial = {"xml": xml("Původní"), "expectedRevision": 0}
        self.request(401, "GET", "/songs")
        self.request(401, "PUT", song_path, body=initial)
        for token in (member, self.desktop):
            self.request(403, "GET", "/songs", token=token)
            self.request(403, "GET", song_path, token=token)
            self.request(403, "PUT", song_path, token=token, body=initial)
            self.request(403, "PUT", "/playlists/draft", token=token, body={})
        self.request(200, "PUT", song_path, token=leader, body=initial)
        self.assertEqual(self.request(200, "GET", song_path, token=leader)["xml"], initial["xml"])
        self.assertEqual(len(self.request(200, "GET", "/songs", token=leader)), 1)

        draft = self.request(200, "PUT", "/playlists/draft", token=leader, body={
            "sunday": SUNDAY, "expectedVersion": 0,
            "items": [{"id": SONG, "revision": 1}, {"id": SONG, "revision": 1}],
        })
        path = f"/playlists/{draft['id']}"
        by_date = f"/playlists?sunday={SUNDAY}"
        with database(self.path, write=True) as db:
            db.execute("INSERT INTO playlist_readers VALUES (?, 'member')", (draft["id"],))
        self.request(404, "GET", path, token=member)
        self.request(404, "GET", by_date, token=self.desktop)
        self.request(403, "GET", by_date + "&state=draft", token=self.desktop)
        self.request(403, "GET", by_date, token=member)
        self.request(200, "GET", by_date + "&state=draft", token=leader)
        confirm = {"expectedVersion": draft["version"]}
        for token in (member, self.desktop):
            self.request(403, "POST", path + "/confirm", token=token, body=confirm)
        self.request(200, "POST", path + "/confirm", token=leader, body=confirm)
        self.request(401, "GET", path)
        self.assertEqual(len(self.request(200, "GET", path, token=member)["items"]), 2)

        update = {"xml": xml("Opravená"), "expectedRevision": 1}
        self.request(200, "PUT", song_path, token=leader, body=update)
        self.request(409, "PUT", song_path, token=leader, body=update)
        self.assertEqual(self.request(200, "GET", song_path, token=leader)["revision"], 2)
        with database(self.path, write=True) as db:
            db.execute("DELETE FROM playlist_readers")
        self.request(404, "GET", path, token=member)
        self.request(200, "POST", "/logout", token=member)
        self.request(401, "GET", "/me", token=member)

        backup = self.path.with_name("backup.sqlite3")
        restored = self.path.with_name("restored.sqlite3")
        copy_database(self.path, backup)
        copy_database(backup, restored)
        with self.assertRaises(FileExistsError):
            copy_database(backup, restored)
        self.start(restored)
        version = self.request(200, "GET", by_date, token=self.desktop)
        self.assertEqual(version["id"], draft["id"])
        self.assertEqual([item["xml"] for item in version["items"]], [initial["xml"]] * 2)
        self.assertEqual(self.request(200, "GET", song_path, token=self.login("leader"))["xml"], update["xml"])

    def test_seed_conflict_keeps_previous_revision_and_is_atomic(self):
        folder = self.path.parent / "songs"
        folder.mkdir()
        legacy = folder / "legacy.xml"
        legacy.write_text(xml("Text").replace(f' song-id="{SONG}"', ""), encoding="utf-8")
        self.assertEqual(import_library(self.path, folder, check=True), (1, 0))
        self.assertEqual(import_library(self.path, folder), (1, 0))
        self.assertEqual(import_library(self.path, folder), (0, 1))
        (folder / "a-new.xml").write_text(xml("New"), encoding="utf-8")
        legacy.write_text(xml("Changed").replace(f' song-id="{SONG}"', ""), encoding="utf-8")
        with self.assertRaises(ValueError):
            import_library(self.path, folder)
        leader = self.login("leader")
        songs = self.request(200, "GET", "/songs", token=leader)
        self.assertEqual(len(songs), 1)
        saved = self.request(200, "GET", f"/songs/{songs[0]['id']}", token=leader)
        self.assertIn(f'song-id="{saved["id"]}"', saved["xml"])
        self.assertIn(">Text<", saved["xml"])
