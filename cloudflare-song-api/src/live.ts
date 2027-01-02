import { Database, identifier, integer, latestSong, requireThat, type Payload, type Song } from './db';
import { playlistById, versionOf } from './playlists';
import { normalize } from './songs';

type Lease = { controller: string | null; lease_until: number; part: number };
type Event = Lease & { id: string; name: string; active_entry: number | null };
type Playback = Lease & { position: number };
const nowSeconds = () => Date.now() / 1000;

function checkLease(session: Lease | null, body: Payload, now: number, busy: string, actions: string[]) {
  const { client, action } = body;
  requireThat(typeof client === 'string' && identifier.test(client), 422, 'Neplatné připojení.');
  requireThat(typeof action === 'string' && ['claim', 'renew', 'release', ...actions].includes(action), 422, 'Neplatná akce.');
  const occupied = !!session && session.lease_until > now;
  const owner = occupied && session.controller === client;
  if (action === 'claim') requireThat(!occupied || owner, 409, busy);
  else if (action !== 'release') requireThat(owner, 409, 'Přepínání už nemáte aktivní. Vyberte roli znovu.');
  return { client, action, expiry: now + 20 };
}

export async function events(db: Database, method: string, id: string | undefined, route: string | undefined, body: Payload) {
  if (!id) {
    if (method === 'GET') return db.all('SELECT id, name FROM live_events ORDER BY name_key');
    requireThat(method === 'POST' && typeof body.name === 'string', 422, 'Zadejte název akce.');
    const name = body.name.trim(), key = normalize(name);
    requireThat(key && name.length <= 120, 422, 'Zadejte název akce o délce 1 až 120 znaků.');
    requireThat(!await db.first('SELECT 1 FROM live_events WHERE name_key = ?', key), 409, 'Akce s tímto názvem už existuje.');
    id = crypto.randomUUID();
    db.write('INSERT INTO live_events (id, name, name_key) VALUES (?, ?, ?)', id, name, key);
    return { id, name };
  }
  const event = await db.first<Event>('SELECT * FROM live_events WHERE id = ?', id);
  requireThat(event, 404, 'Akce není dostupná.');
  const now = nowSeconds();
  if (!route && method === 'GET') {
    const queue = await db.all(`SELECT q.id AS entry, q.song_id AS id, q.revision, r.title,
      NULLIF(v.label, '') AS versionLabel FROM live_event_queue q
      JOIN song_revisions r ON (q.song_id, q.revision) = (r.song_id, r.revision)
      LEFT JOIN song_versions v ON v.song_id = q.song_id
      WHERE q.event_id = ? ORDER BY q.id`, id);
    return { id, name: event.name, queue, activeEntry: event.active_entry, part: event.part, controlled: event.lease_until > now };
  }
  if (route?.startsWith('songs/') && method === 'GET') {
    const entry = Number(route.slice(6));
    const song = await db.first<Song>(`SELECT q.song_id AS id, q.revision, r.title, r.xml FROM live_event_queue q
      JOIN song_revisions r ON (q.song_id, q.revision) = (r.song_id, r.revision) WHERE q.event_id = ? AND q.id = ?`, id, entry);
    requireThat(song, 404, 'Píseň ve frontě není dostupná.');
    return song;
  }
  requireThat(method === 'POST', 404, 'Akce není dostupná.');
  if (route === 'delete') {
    db.write('DELETE FROM live_event_queue WHERE event_id = ?', id);
    db.write('DELETE FROM live_events WHERE id = ?', id);
  } else if (route === 'queue') {
    const song = typeof body.song === 'string' && identifier.test(body.song) && await latestSong(db, body.song.toLowerCase());
    requireThat(song, 404, 'Píseň už v knihovně není dostupná.');
    const index = db.write('INSERT INTO live_event_queue(event_id, song_id, revision) VALUES (?, ?, ?) RETURNING id AS entry',
      id, song.id, song.revision);
    return (batch: D1Result[]) => batch[index].results[0];
  } else if (route === 'queue/remove') {
    requireThat(integer(body.entry, 1, 999999999999999), 422, 'Neplatná položka fronty.');
    db.write('DELETE FROM live_event_queue WHERE id = ? AND event_id = ?', body.entry, id);
    if (event.active_entry === body.entry) db.write(`UPDATE live_events SET active_entry = (
      SELECT coalesce(min(CASE WHEN id > ? THEN id END), max(id)) FROM live_event_queue WHERE event_id = ?
      ), part = 0 WHERE id = ?`, body.entry, id, id);
  } else if (route === 'control') {
    const { client, action, expiry } = checkLease(event, body, now, 'Někdo už v této akci přepíná.', ['select', 'part']);
    if (action === 'release') db.write('UPDATE live_events SET controller = NULL, lease_until = 0 WHERE id = ? AND controller = ?', id, client);
    else {
      let entry = event.active_entry, part = event.part;
      if (action === 'select') {
        requireThat(integer(body.entry, 1) && await db.first('SELECT 1 FROM live_event_queue WHERE event_id = ? AND id = ?', id, body.entry),
          422, 'Píseň není v této frontě.');
        requireThat(body.start === undefined || body.start === 'title' || body.start === 'end', 422, 'Neplatný začátek.');
        entry = body.entry;
        part = body.start === 'title' ? -1 : body.start === 'end' ? -2 : 0;
      } else if (action === 'part') {
        requireThat(entry !== null && body.entry === entry && integer(body.part, -1, 16384), 422, 'Aktuální píseň se mezitím změnila.');
        part = body.part;
      }
      db.write('UPDATE live_events SET controller = ?, lease_until = ?, active_entry = ?, part = ? WHERE id = ?',
        client, expiry, entry, part, id);
    }
  } else requireThat(false, 404, 'Akce není dostupná.');
  return { ok: true };
}

export async function playback(db: Database, method: string, id: string, version: number, scope: string, body: Payload) {
  const row = await playlistById(db, id);
  requireThat(row, 404, 'Playlist není dostupný.');
  const upcoming = row.band_id === 'default' ? 'upcoming' : 'upcoming:' + row.band_id;
  requireThat(['all', 'playlist:' + id, upcoming].includes(scope), 403, 'Přístup odepřen.');
  const current = await versionOf(db, id, 'confirmed');
  requireThat(current?.version === version, 409, 'Playlist se mezitím změnil. Otevřete termín znovu.');
  const state = await db.first<Playback>('SELECT * FROM playlist_playback WHERE playlist_id = ? AND version = ?', id, version);
  const now = nowSeconds();
  let position = state?.position ?? 0, part = state?.part ?? 0;
  if (method === 'GET') return { position, part, controlled: !!state && state.lease_until > now };
  requireThat(method === 'POST', 404, 'Playlist není dostupný.');
  const { client, action, expiry } = checkLease(state, body, now, 'Někdo už v tomto playlistu přepíná.', ['position']);
  if (action === 'release') db.write(`UPDATE playlist_playback SET controller = NULL, lease_until = 0
    WHERE playlist_id = ? AND version = ? AND controller = ?`, id, version, client);
  else {
    if (action === 'position') {
      requireThat(integer(body.position, 0, 99) && integer(body.part, -2, 16384) && await db.first(
        'SELECT 1 FROM playlist_items WHERE playlist_id = ? AND version = ? AND position = ?', id, version, body.position),
      422, 'Neplatná pozice přehrávání.');
      position = body.position;
      part = body.part;
    }
    db.write(`INSERT INTO playlist_playback(playlist_id, version, position, part, controller, lease_until)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(playlist_id, version) DO UPDATE SET position = excluded.position,
      part = excluded.part, controller = excluded.controller, lease_until = excluded.lease_until`,
    id, version, position, part, client, expiry);
  }
  return { ok: true };
}
