import { Database, HttpError, identifier, latestSong, requireThat, type Account, type Payload } from './db';
import { events, playback } from './live';
import { bandId, confirm, dates, day, isSunday, move, nonemptyConfirmed, playlistAt, playlistById,
  playlistView, reviews, storeDraft, today, type PlaylistRow } from './playlists';
import { catalogue, saveSong } from './songs';

type Env = {
  DB: D1Database;
  ALLOWED_ORIGINS?: string;
  PAGES_ORIGIN?: string;
  PAGES_EDITOR_KEY?: string;
  PAGES_READER_KEY?: string;
  SONG_EDITOR_PROXY_SECRET?: string;
};
const encoder = new TextEncoder();
const validKey = /^[A-Za-z0-9_-]{32,128}$/;

function matches(value: string | null, expected: string | undefined) {
  if (!expected || !validKey.test(expected) || value?.length !== expected.length) return false;
  return crypto.subtle.timingSafeEqual(encoder.encode(value), encoder.encode(expected));
}

async function bearerAccount(db: Database, request: Request) {
  const token = request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  requireThat(token, 401, 'Přístup vyžaduje oprávnění.');
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const result = await db.first<Account>(`SELECT a.username, a.role FROM tokens t JOIN accounts a ON a.username = t.username
    WHERE t.digest = ? AND a.enabled = 1 AND (t.expires_at IS NULL OR t.expires_at > unixepoch())`, digest);
  requireThat(result, 401, 'Token není platný.');
  return result;
}

function pagesIdentity(request: Request, env: Env) {
  if (!env.PAGES_ORIGIN || request.headers.get('Origin') !== env.PAGES_ORIGIN) return;
  const key = request.headers.get('X-Song-Pages-Key');
  if (matches(key, env.PAGES_EDITOR_KEY)) return 'leader';
  if (matches(key, env.PAGES_READER_KEY)) return 'reader';
}

function readerScope(request: Request, env: Env) {
  requireThat(request.headers.get('X-Song-Reader') === '1', 401, 'Zpěvník vyžaduje oprávnění.');
  if (pagesIdentity(request, env)) return 'all';
  const scope = request.headers.get('X-Song-Reader-Scope') ?? '';
  requireThat(matches(request.headers.get('X-Song-Proxy-Secret'), env.SONG_EDITOR_PROXY_SECRET)
    && /^(?:catalogue|events|upcoming|(?:playlist|upcoming):[0-9a-f-]{36})$/.test(scope),
  401, 'Otevřete zpěvník z chráněného odkazu.');
  return scope;
}

async function editorAccount(db: Database, request: Request, env: Env, write: boolean): Promise<Account> {
  let username = '';
  if (request.headers.get('X-Song-Editor') === '1') {
    if (pagesIdentity(request, env) === 'leader') username = 'web:pages-editor';
    else if (matches(request.headers.get('X-Song-Proxy-Secret'), env.SONG_EDITOR_PROXY_SECRET)) {
      const identity = request.headers.get('X-Song-Editor-User') ?? '';
      if (/^[A-Za-z0-9._@-]{1,128}$/.test(identity)) username = 'web:' + identity;
    }
  }
  if (!username) return bearerAccount(db, request);
  const row = await db.first<Account & { enabled: number }>('SELECT username, role, enabled FROM accounts WHERE username = ?', username);
  if (row) {
    requireThat(row.enabled && row.role === 'leader', 403, 'Přístup odepřen.');
    return { username: row.username, role: row.role };
  }
  if (write) db.write("INSERT OR IGNORE INTO accounts(username, role, password) VALUES (?, 'leader', '@external')", username);
  return { username, role: 'leader' };
}

async function readSongbook(db: Database, request: Request, env: Env, url: URL, path: string, body: Payload) {
  const method = request.method, query = url.searchParams, scope = readerScope(request, env);
  const room = path.match(/^\/songbook\/events(?:\/([0-9a-f-]{36})(?:\/(queue(?:\/remove)?|control|delete|songs\/[0-9]{1,15}))?)?$/);
  if (room) {
    requireThat(scope === 'all' || scope === 'events', 403, 'Přístup odepřen.');
    return events(db, method, room[1], room[2], body);
  }
  const live = path.match(/^\/songbook\/playlists\/([0-9a-f-]{36})\/playback\/([0-9]{1,15})$/);
  if (live) return playback(db, method, live[1], Number(live[2]), scope, body);
  requireThat(method === 'GET', 403, 'Přístup odepřen.');
  if (path === '/songbook/playlists/upcoming') {
    const band = bandId(query.get('band') ?? 'default');
    requireThat(scope === 'all' || scope === (band === 'default' ? 'upcoming' : 'upcoming:' + band), 403, 'Přístup odepřen.');
    const currentDay = today();
    if (query.get('view') === 'schedule') {
      const eventDates = await dates(db, band, false);
      return { today: currentDay, events: eventDates.map(row => row.date),
        eventNames: Object.fromEntries(eventDates.filter(row => row.name !== null).map(row => [row.date, row.name])) };
    }
    const row = query.has('sunday') ? await playlistAt(db, day(query.get('sunday')), band)
      : await db.first<PlaylistRow>(`SELECT p.* FROM playlists p WHERE p.band_id = ? AND p.sunday >= ?
        AND ${nonemptyConfirmed} ORDER BY p.sunday LIMIT 1`, band, currentDay);
    return playlistView(db, row, 'confirmed');
  }
  const playlist = path.match(/^\/songbook\/playlists\/([0-9a-f-]{36})$/);
  if (playlist) {
    requireThat(scope === 'all' || scope === 'playlist:' + playlist[1], 403, 'Přístup odepřen.');
    return playlistView(db, await playlistById(db, playlist[1]), 'confirmed');
  }
  requireThat(scope === 'all' || scope === 'catalogue', 403, 'Přístup odepřen.');
  if (path === '/songbook/songs') return catalogue(db, query.get('q') ?? '');
  const song = path.match(/^\/songbook\/songs\/(.+)$/)?.[1];
  const row = song && identifier.test(song) && await latestSong(db, song.toLowerCase());
  requireThat(row, 404, 'Píseň není dostupná.');
  return row;
}

async function route(db: Database, request: Request, env: Env, url: URL, path: string, body: Payload) {
  const method = request.method, query = url.searchParams;
  if (path.startsWith('/songbook/')) return readSongbook(db, request, env, url, path, body);
  const user = await editorAccount(db, request, env, method !== 'GET');
  if (path === '/me' && method === 'GET') return user;
  if (method === 'GET' && user.role === 'desktop' && path === '/library/songs') {
    return db.all('SELECT song_id AS id, max(revision) AS revision FROM song_revisions GROUP BY song_id ORDER BY song_id');
  }
  const librarySong = path.match(/^\/library\/songs\/([^/]+)$/)?.[1];
  if (method === 'GET' && user.role === 'desktop' && librarySong && identifier.test(librarySong)) {
    const revision = Number(query.get('revision'));
    requireThat(Number.isSafeInteger(revision) && revision > 0, 422, 'Neplatná revize.');
    const record = await latestSong(db, librarySong, revision);
    requireThat(record, 404, 'Píseň není dostupná.');
    return record;
  }
  if (path === '/playlists' && method === 'GET') {
    requireThat(user.role !== 'member', 403, 'Přístup odepřen.');
    const desktopBand = user.role === 'desktop'
      ? (await db.first<{ band_id: string }>('SELECT band_id FROM desktop_bands WHERE username = ?', user.username))?.band_id ?? 'default'
      : null;
    const band = bandId(query.get('band') ?? desktopBand ?? 'default');
    requireThat(!desktopBand || band === desktopBand, 403, 'Přístup odepřen.');
    const sunday = day(query.get('sunday'));
    const draft = query.get('state') === 'draft';
    requireThat(!draft || user.role === 'leader', 403, 'Přístup odepřen.');
    let row: PlaylistRow | null;
    if (query.has('onOrAfter')) {
      const start = day(query.get('onOrAfter'));
      requireThat(!draft && start <= sunday, 422, 'Neplatný rozsah.');
      row = await db.first<PlaylistRow>(`SELECT p.* FROM playlists p WHERE p.band_id = ? AND p.sunday BETWEEN ? AND ?
        AND ${nonemptyConfirmed} ORDER BY p.sunday LIMIT 1`, band, start, sunday);
    } else row = await playlistAt(db, sunday, band);
    return playlistView(db, row, draft ? 'draft' : 'confirmed');
  }
  const playlist = path.match(/^\/playlists\/([0-9a-f-]{36})(?:\/(reviews|confirm))?$/);
  if (playlist && method === 'GET' && !playlist[2]) {
    const row = await playlistById(db, playlist[1]);
    requireThat(row, 404, 'Playlist není dostupný.');
    if (user.role === 'desktop') {
      const band = (await db.first<{ band_id: string }>('SELECT band_id FROM desktop_bands WHERE username = ?', user.username))?.band_id ?? 'default';
      requireThat(row.band_id === band, 404, 'Playlist není dostupný.');
    } else if (user.role === 'member') requireThat(
      await db.first('SELECT 1 FROM playlist_readers WHERE playlist_id = ? AND username = ?', row.id, user.username),
      404, 'Playlist není dostupný.');
    return playlistView(db, row, 'confirmed');
  }
  requireThat(user.role === 'leader', 403, 'Přístup odepřen.');
  if (path === '/songs' && method === 'GET') return catalogue(db, query.get('q') ?? '');
  const id = path.match(/^\/songs\/(.+)$/)?.[1]?.toLowerCase();
  if (id && identifier.test(id)) {
    if (method === 'PUT') return saveSong(db, id, body, user.username);
    if (method === 'GET') {
      const row = await latestSong(db, id);
      requireThat(row, 404, 'Píseň není dostupná.');
      return row;
    }
  }
  if (method === 'PUT' && path === '/playlists/draft') return storeDraft(db, body, user.username);
  if (method === 'POST' && path === '/playlists/move') return move(db, body);
  if (path === '/bands' && method === 'GET') return db.all("SELECT id, name FROM bands ORDER BY id != 'default', name COLLATE NOCASE, id");
  if ((path === '/bands' && method === 'POST') || (path.startsWith('/bands/') && method === 'PUT')) {
    const id = method === 'POST' ? crypto.randomUUID() : bandId(path.slice(7));
    requireThat(typeof body.name === 'string' && body.name.trim().length > 0 && body.name.trim().length <= 120,
      422, 'Zadejte název kapely.');
    const name = body.name.trim();
    if (method === 'POST') db.write('INSERT INTO bands VALUES (?, ?)', id, name);
    else {
      requireThat(await db.first('SELECT 1 FROM bands WHERE id = ?', id), 404, 'Kapela není dostupná.');
      db.write('UPDATE bands SET name = ? WHERE id = ?', name, id);
    }
    return { id, name };
  }
  if (path === '/playlists/events') {
    if (method === 'GET') {
      const rows = await dates(db, bandId(query.get('band') ?? 'default'), true);
      return query.get('view') === 'details' ? rows : rows.map(row => row.date);
    }
    if (method === 'PUT') {
      const date = day(body.date);
      requireThat(!isSunday(date) && typeof body.name === 'string' && body.name.trim().length > 0
        && body.name.trim().length <= 120, 422, 'Vyberte mimonedělní datum a zadejte název.');
      const name = body.name.trim();
      db.write(`INSERT INTO playlist_events VALUES (?, 'default', ?) ON CONFLICT(sunday, band_id) DO UPDATE SET name = excluded.name`,
        date, name);
      return { date, name };
    }
  }
  if (playlist) {
    const row = await playlistById(db, playlist[1]);
    requireThat(row, 404, 'Playlist není dostupný.');
    requireThat(!('expectedSunday' in body) || body.expectedSunday === row.sunday, 409, 'Playlist se mezitím přesunul.');
    if (playlist[2] === 'confirm' && method === 'POST') return confirm(db, row, body, user.username);
    if (playlist[2] === 'reviews' && (method === 'GET' || method === 'POST')) {
      return reviews(db, row, method === 'POST' ? body : undefined, user.username);
    }
  }
  throw new HttpError(404, 'Požadovaná cesta není dostupná.');
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = new Set((env.ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean));
    if (env.PAGES_ORIGIN) allowed.add(env.PAGES_ORIGIN);
    allowed.add(url.origin);
    const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' });
    const response = (data: unknown, status = 200) => Response.json(data, { headers, status });
    if (origin && !allowed.has(origin)) return response({ error: 'Origin not allowed.' }, 403);
    if (origin) headers.set('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Headers', 'X-Song-Editor, X-Song-Reader, X-Song-Pages-Key, Content-Type, Authorization');
      headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      return new Response(null, { status: 204, headers });
    }
    try {
      requireThat(url.pathname.startsWith('/api/'), 404, 'Požadovaná cesta není dostupná.');
      const write = request.method === 'PUT' || request.method === 'POST';
      let payload: Payload = {};
      if (write) {
        const limit = 6 * 1024 * 1024 + 1024;
        const reader = request.body?.getReader();
        requireThat(reader, 422, 'Chybí tělo požadavku.');
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let length = 0, text = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > limit) { await reader.cancel(); throw new HttpError(413, 'Požadavek je příliš velký.'); }
          text += decoder.decode(value, { stream: true });
        }
        try { payload = JSON.parse(text + decoder.decode()); }
        catch { throw new HttpError(422, 'Neplatné JSON.'); }
        requireThat(payload && typeof payload === 'object' && !Array.isArray(payload), 422, 'Očekáván JSON objekt.');
      }
      for (let attempt = 0; ; attempt++) {
        const db = new Database(env.DB);
        if (write) await db.begin();
        const result = await route(db, request, env, url, url.pathname.slice(4), payload);
        try {
          const batch = await db.commit();
          return response(typeof result === 'function' ? result(batch) : result);
        }
        catch (error) {
          if (!(error instanceof HttpError) || error.status !== 409 || attempt >= 2) throw error;
        }
      }
    } catch (error) {
      if (error instanceof HttpError) return response({ error: error.message }, error.status);
      console.error('Song API request failed', url.pathname, (error as Error).name);
      return response({ error: 'Služba knihovny žádost nedokončila.' }, 500);
    }
  },
};
