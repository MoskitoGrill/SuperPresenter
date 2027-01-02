import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../.wrangler/contract/index.js';

// The same SQL runs on D1. The adapter runs each batch in one SQLite transaction.
function sqliteBinding() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../../superpresenter/song_service_migrations/', import.meta.url);
  for (const file of readdirSync(migrations).sort()) sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  return {
    sqlite,
    prepare(sql) {
      return { run: () => ({ results: sqlite.prepare(sql).all() }), bind(...args) {
        return {
          first: async () => sqlite.prepare(sql).get(...args) ?? null,
          all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
          run: () => ({ results: sqlite.prepare(sql).all(...args) }),
        };
      } };
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(statement => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
Object.defineProperty(crypto.subtle, 'timingSafeEqual', { value: timingSafeEqual, configurable: true });

test('Pages editor, protected reader and independent desktop token share the database', async () => {
  const desktop = 'A'.repeat(43);
  const editor = 'E'.repeat(43), reader = 'R'.repeat(43);
  const pages = 'https://pages.example';
  const DB = sqliteBinding();
  DB.sqlite.prepare("INSERT INTO accounts(username, role) VALUES ('sal', 'desktop')").run();
  DB.sqlite.prepare("INSERT INTO tokens VALUES (?, 'sal', NULL)").run(createHash('sha256').update(desktop).digest('hex'));
  const env = { DB, PAGES_ORIGIN: pages, PAGES_EDITOR_KEY: editor, PAGES_READER_KEY: reader };
  const service = process.env.CONTRACT_URL;
  const call = async (path, status, { role, method = 'GET', body, origin } = {}) => {
    const request = new Request(`${service ?? 'https://api.example'}/api${path}`, { method, headers: {
      ...(role === 'desktop' ? { Authorization: 'Bearer ' + desktop }
        : { Origin: origin ?? pages, 'X-Song-Reader': '1', 'X-Song-Editor': '1',
          ...(role ? { 'X-Song-Pages-Key': role === 'editor' ? editor : reader } : {}) }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const response = await (service ? fetch(request) : worker.fetch(request, env));
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
    return result;
  };

  const id = 'a57b374b-7cae-4e20-8def-adaafb583483';
  const second = 'b57b374b-7cae-4e20-8def-adaafb583483';
  const sunday = '2027-01-03';
  const text = '<section name="v1" web-chords="(A)První řádek">První řádek</section><section name="r1">Cesta domů</section>';
  const xml = (id, title, parts = text) => `<slide name="${title}" song-id="${id}"><variant name="čeština">${parts}</variant><repetition name="default" main="yes">v1</repetition><repetition name="kapela">r1 v1</repetition></slide>`;
  await call('/me', 401);
  await call('/me', 403, { role: 'editor', origin: 'https://elsewhere.example' });
  assert.equal((await call('/me', 200, { role: 'editor' })).role, 'leader');
  await call('/songs', 403, { role: 'desktop' });
  await call('/songs/' + id, 401, { role: 'reader', method: 'PUT', body: { xml: xml(id, 'Píseň'), expectedRevision: 0 } });
  for (const entry of [id, second]) await call('/songs/' + entry, 200, {
    role: 'editor', method: 'PUT', body: {
      xml: entry === id ? xml(entry, 'Píseň') : xml(entry, 'Jiný název').replace('<slide ',
        `<slide song-family="${id}" song-family-title="Píseň" song-version="Suchdol" `),
      expectedRevision: 0,
    },
  });
  assert.equal((await call('/songbook/songs?q=cesta%20domu', 200, { role: 'reader' }))[0].excerpt, 'Cesta domů');
  const grouped = await call('/songbook/songs?q=suchdol', 200, { role: 'reader' });
  assert.deepEqual(grouped.map(item => item.id), [second, id]);
  assert.equal(grouped[0].familyId, id);
  const created = await call('/playlists/draft', 200, { role: 'editor', method: 'PUT', body: {
    sunday, expectedVersion: 0, expectedPlaylistId: null, expectedConfirmedVersion: 0,
    items: [{ id, revision: 1, arrangement: 'kapela' }, { id: second, revision: 1, arrangement: 'default' }],
  } });
  const desktopPlaylist = await call('/playlists?sunday=' + sunday, 200, { role: 'desktop' });
  assert.equal(desktopPlaylist.state, 'confirmed');
  assert.equal(desktopPlaylist.items[0].arrangement, 'kapela');
  assert.equal(desktopPlaylist.items[0].versionLabel, 'Výchozí');
  assert.equal(desktopPlaylist.items[1].versionLabel, 'Suchdol');
  const manifest = await call('/library/songs', 200, { role: 'desktop' });
  assert.deepEqual(manifest, [{id, revision: 1}, {id: second, revision: 1}]);
  assert.match((await call('/library/songs/' + second + '?revision=1', 200, { role: 'desktop' })).xml, /song-version="Suchdol"/);
  assert.match(desktopPlaylist.items[0].xml, /web-chords/);
  assert.equal((await call('/songbook/playlists/upcoming?sunday=' + sunday, 200, { role: 'reader' })).id, created.id);

  const client = 'c57b374b-7cae-4e20-8def-adaafb583483';
  const competitor = 'd57b374b-7cae-4e20-8def-adaafb583483';
  const playback = `/songbook/playlists/${created.id}/playback/${created.version}`;
  const control = (path, status, body) => call(path, status, { role: 'reader', method: 'POST', body });
  await control(playback, 200, { client, action: 'claim' });
  await control(playback, 409, { client: competitor, action: 'claim' });
  await control(playback, 200, { client, action: 'position', position: 1, part: -1 });
  assert.deepEqual(await call(playback, 200, { role: 'reader' }), { position: 1, part: -1, controlled: true });

  const event = await control('/songbook/events', 200, { name: 'Zkušební setkání' });
  const room = '/songbook/events/' + event.id;
  const entry = await control(room + '/queue', 200, { song: id });
  const [competingEntry, otherEntry] = await Promise.all([
    control(room + '/queue', 200, { song: second }),
    control(room + '/queue', 200, { song: second }),
  ]);
  assert.notEqual(competingEntry.entry, otherEntry.entry);
  await control(room + '/control', 200, { client, action: 'claim' });
  await control(room + '/control', 200, { client, action: 'select', entry: entry.entry });
  assert.equal((await call(room, 200, { role: 'reader' })).activeEntry, entry.entry);
  await control(room + '/queue/remove', 200, entry);
  assert.equal((await call(room, 200, { role: 'reader' })).activeEntry, Math.min(competingEntry.entry, otherEntry.entry));

  await call('/songs/' + id, 200, { role: 'editor', method: 'PUT', body: {
    xml: xml(id, 'Píseň', text.replaceAll('(A)', '(B)')), expectedRevision: 1,
  } });
  const reviews = await call(`/playlists/${created.id}/reviews`, 200, { role: 'editor' });
  assert.equal(reviews.items[0].text[0].after, '(B)První řádek');
  const accepted = await call(`/playlists/${created.id}/reviews`, 200, { role: 'editor', method: 'POST', body: {
    expectedVersion: reviews.version, position: 0, revision: 2, decision: 'text', checkedLines: true,
  } });
  await call('/playlists/draft', 200, { role: 'editor', method: 'PUT', body: {
    sunday, expectedVersion: created.sourceDraft, expectedPlaylistId: created.id,
    expectedConfirmedVersion: accepted.version, previousPositions: [0],
    items: [{ id, revision: 1, arrangement: 'kapela' }],
  } });
  const updated = await call('/playlists?sunday=' + sunday, 200, { role: 'desktop' });
  assert.equal(updated.items.length, 1);
  assert.match(updated.items[0].xml, /\(B\)První řádek/);
  if (process.env.DESKTOP_FIXTURE) writeFileSync(process.env.DESKTOP_FIXTURE, JSON.stringify(updated));
  const target = '2027-01-10';
  await call('/playlists/move', 200, { role: 'editor', method: 'POST', body: {
    source: sunday, target, mode: 'move', expectedSource: [updated.id, updated.sourceDraft, updated.version], expectedTarget: null,
  } });
  await call('/playlists?sunday=' + sunday, 404, { role: 'desktop' });
  await call('/playlists?sunday=' + target, 200, { role: 'desktop' });
});
