import { Database, HttpError, identifier, integer, requireThat, type Payload, type Song } from './db';
import { compareSongs, pinnedVersion, snapshotTitle, validateArrangement } from './songs';

type State = 'draft' | 'confirmed';
type Version = { version: number; source_draft: number | null };
export type PlaylistRow = { id: string; sunday: string; band_id: string };
type Item = Song & { position: number; arrangement: string; snapshot_xml: string | null; is_base?: number };
type Pin = Pick<Item, 'id' | 'revision' | 'arrangement' | 'snapshot_xml'>;
type Dismissal = { position: number; song_id: string; base_revision: number; proposed_revision: number };
const changed = 'Playlist se mezitím změnil. Načtěte termín znovu.';

export function day(value: unknown): string {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 422, 'Neplatné datum.');
  const parsed = new Date(value + 'T00:00:00Z');
  requireThat(!isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value, 422, 'Neplatné datum.');
  return value;
}
export const isSunday = (value: string) => new Date(value + 'T00:00:00Z').getUTCDay() === 0;
export function today(at = new Date()) {
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: 'Europe/Prague',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at).map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}
export function bandId(value: unknown) {
  requireThat(typeof value === 'string' && (value === 'default' || identifier.test(value)), 422, 'Neplatná kapela.');
  return value;
}

export const playlistAt = (db: Database, date: string, band: string) =>
  db.first<PlaylistRow>('SELECT * FROM playlists WHERE sunday = ? AND band_id = ?', date, band);
export const playlistById = (db: Database, id: string) =>
  db.first<PlaylistRow>('SELECT * FROM playlists WHERE id = ?', id);
export const versionOf = (db: Database, id: string, state: State) => db.first<Version>(
  'SELECT version, source_draft FROM playlist_versions WHERE playlist_id = ? AND state = ? ORDER BY version DESC LIMIT 1', id, state);

async function sourceOf(db: Database, id: string, confirmed: Version) {
  return confirmed.source_draft ?? (await db.first<{ source: number | null }>(`
    SELECT max(version) AS source FROM playlist_versions WHERE playlist_id = ? AND state = 'draft' AND version < ?`,
  id, confirmed.version))!.source;
}

function itemsOf(db: Database, id: string, version: number) {
  return db.all<Item>(`SELECT i.position, i.song_id AS id, i.song_revision AS revision, i.arrangement, r.title,
    coalesce(i.snapshot_xml, r.xml) AS xml, i.snapshot_xml,
    EXISTS(SELECT 1 FROM song_versions v WHERE v.family_id = i.song_id) AS is_base FROM playlist_items i JOIN song_revisions r
    ON (r.song_id, r.revision) = (i.song_id, i.song_revision) WHERE i.playlist_id = ? AND i.version = ? ORDER BY i.position`,
  id, version);
}

export async function playlistView(db: Database, row: PlaylistRow | null, state: State) {
  requireThat(row, 404, 'Playlist není dostupný.');
  const current = await versionOf(db, row.id, state);
  requireThat(current, 404, 'Playlist není dostupný.');
  const [items, sourceDraft, labels] = await Promise.all([
    itemsOf(db, row.id, current.version), state === 'confirmed' ? sourceOf(db, row.id, current) : null,
    db.first<{ bandName: string; eventName: string | null }>(`SELECT b.name AS bandName, e.name AS eventName
      FROM bands b LEFT JOIN playlist_events e ON (e.band_id, e.sunday) = (b.id, ?) WHERE b.id = ?`, row.sunday, row.band_id),
  ]);
  return { ...row, ...labels, state, sourceDraft, version: current.version,
    items: items.map(({ snapshot_xml, position, is_base, ...item }) => ({
      ...item, ...(snapshot_xml ? { title: snapshotTitle(snapshot_xml) } : {}),
      ...(is_base ? { versionLabel: 'Výchozí' } : {}), ...pinnedVersion(item.xml),
    })) };
}

const nextVersion = async (db: Database, id: string) =>
  (await db.first<{ version: number }>('SELECT coalesce(max(version), 0) + 1 AS version FROM playlist_versions WHERE playlist_id = ?', id))!.version;

function writeVersion(db: Database, id: string, version: number, state: State, user: string, pins: Pin[], source: number | null = null) {
  db.write('INSERT INTO playlist_versions(playlist_id, version, state, created_by, source_draft) VALUES (?, ?, ?, ?, ?)',
    id, version, state, user, source);
  const sql = `INSERT INTO playlist_items(playlist_id, version, position, song_id, song_revision, arrangement, snapshot_xml)
    SELECT ?, ?, json_extract(value, '$.position'), json_extract(value, '$.id'), json_extract(value, '$.revision'),
           json_extract(value, '$.arrangement'), json_extract(value, '$.snapshot_xml') FROM json_each(?)`;
  const ordinary = [];
  for (const [position, { id: songId, revision, arrangement, snapshot_xml }] of pins.entries()) {
    const pin = { position, id: songId, revision, arrangement, snapshot_xml };
    if (snapshot_xml !== null) {
      // Keep large snapshots out of the shared JSON parameter and avoid JSON-escaping their XML.
      db.write('INSERT INTO playlist_items VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, version, position, songId, revision, arrangement, snapshot_xml);
    } else ordinary.push(pin);
  }
  if (ordinary.length) db.write(sql, id, version, JSON.stringify(ordinary));
}

function verifySong(item: Item) {
  try { validateArrangement(item.xml, item.arrangement); }
  catch (error) { throw new HttpError(422, `${item.title}: ${(error as Error).message}`); }
}

async function carryReviews(db: Database, id: string, current: Version, next: Item[], draft: number, positions?: number[]) {
  const source = await sourceOf(db, id, current);
  if (source === null) return { pins: next, dismissals: [] };
  const known = draft === source && positions !== undefined;
  const [old, approved, dismissed] = await Promise.all([
    itemsOf(db, id, source), itemsOf(db, id, current.version),
    db.all<Dismissal>('SELECT * FROM playlist_review_dismissals WHERE playlist_id = ?', id),
  ]);
  const keys = new Map<string, Item[]>();
  const key = (item: Item, position?: number) => JSON.stringify([item.id, item.revision, item.arrangement, known ? position : null]);
  for (const item of old) {
    const stored = approved[item.position];
    if (!stored || stored.id !== item.id || stored.arrangement !== item.arrangement) continue;
    const entry = key(item, item.position);
    if (!keys.has(entry)) keys.set(entry, []);
    keys.get(entry)!.push(stored);
  }
  const dismissals: Dismissal[] = [];
  const pins = next.map((item, position) => {
    const stored = keys.get(key(item, positions?.[position]))?.shift();
    if (!stored) return item;
    for (const decision of dismissed) {
      if (decision.position === stored.position && decision.song_id === stored.id && decision.base_revision === stored.revision) {
        dismissals.push({ ...decision, position });
      }
    }
    return stored;
  });
  return { pins, dismissals };
}

export async function storeDraft(db: Database, body: Payload, user: string) {
  const sunday = day(body.sunday), band = bandId(body.band ?? 'default');
  const supplied = body.items;
  requireThat(integer(body.expectedVersion) && Array.isArray(supplied) && supplied.length <= 100, 422, 'Neplatný playlist.');
  requireThat(await db.first('SELECT 1 FROM bands WHERE id = ?', band), 404, 'Kapela není dostupná.');
  for (const item of supplied) {
    requireThat(item && typeof item.id === 'string' && identifier.test(item.id) && integer(item.revision, 1)
      && typeof (item.arrangement ?? 'default') === 'string'
      && !!(item.arrangement ?? 'default').trim() && (item.arrangement ?? 'default').length <= 256
      && (band === 'default' || item.arrangement === 'band:' + band), 422, 'Neplatná položka playlistu.');
  }
  const found = await db.all<Item>(`SELECT j.key AS position, r.song_id AS id, r.revision, r.title, r.xml,
    coalesce(json_extract(j.value, '$.arrangement'), 'default') AS arrangement, NULL AS snapshot_xml
    FROM json_each(?) j JOIN song_revisions r
    ON r.song_id = lower(json_extract(j.value, '$.id')) AND r.revision = json_extract(j.value, '$.revision')
    ORDER BY j.key`, JSON.stringify(supplied));
  requireThat(found.length === supplied.length, 404, 'Některá revize písně není dostupná.');
  let row = await playlistAt(db, sunday, band);
  requireThat(!('expectedPlaylistId' in body) || body.expectedPlaylistId === (row?.id ?? null), 409, changed);
  if (!row) {
    row = { id: crypto.randomUUID(), sunday, band_id: band };
    db.write('INSERT INTO playlists VALUES (?, ?, ?)', row.id, sunday, band);
  }
  const id = row.id;
  const draft = await versionOf(db, id, 'draft');
  requireThat(body.expectedVersion === (draft?.version ?? 0), 409, changed);
  const version = await nextVersion(db, id);
  writeVersion(db, id, version, 'draft', user, found);
  if (!('expectedConfirmedVersion' in body)) return { ...row, version, sourceDraft: null, state: 'draft', items: found };
  const confirmed = await versionOf(db, id, 'confirmed');
  requireThat(body.expectedConfirmedVersion === (confirmed?.version ?? 0), 409, changed);
  const positions = body.previousPositions;
  requireThat(positions === undefined || Array.isArray(positions) && positions.length === supplied.length
    && positions.every(p => integer(p, 0, 99)) && new Set(positions).size === positions.length, 422, 'Neplatné předchozí pozice.');
  const { pins, dismissals } = confirmed ? await carryReviews(db, id, confirmed, found, draft?.version ?? 0, positions)
    : { pins: found, dismissals: [] };
  pins.filter((item, i) => item === found[i]).forEach(verifySong);
  writeVersion(db, id, version + 1, 'confirmed', user, pins, version);
  db.write('DELETE FROM playlist_review_dismissals WHERE playlist_id = ?', id);
  for (const d of dismissals) db.write('INSERT INTO playlist_review_dismissals VALUES (?, ?, ?, ?, ?)',
    id, d.position, d.song_id, d.base_revision, d.proposed_revision);
  return { ...row, version: version + 1, sourceDraft: version, state: 'confirmed', items: pins };
}

export async function confirm(db: Database, row: PlaylistRow, body: Payload, user: string) {
  const [draft, confirmed] = await Promise.all([versionOf(db, row.id, 'draft'), versionOf(db, row.id, 'confirmed')]);
  requireThat(draft && draft.version === body.expectedVersion
    && (!('expectedConfirmedVersion' in body) || body.expectedConfirmedVersion === (confirmed?.version ?? 0)), 409, changed);
  if (confirmed && await sourceOf(db, row.id, confirmed) === draft.version) return playlistView(db, row, 'confirmed');
  const items = await itemsOf(db, row.id, draft.version);
  items.forEach(verifySong);
  const version = await nextVersion(db, row.id);
  writeVersion(db, row.id, version, 'confirmed', user, items, draft.version);
  db.write('DELETE FROM playlist_review_dismissals WHERE playlist_id = ?', row.id);
  return { ...row, version, sourceDraft: draft.version, state: 'confirmed', items };
}

export async function move(db: Database, body: Payload) {
  const source = day(body.source), target = day(body.target);
  requireThat(source !== target && isSunday(target)
    && ['move', 'swap', 'replace'].includes(String(body.mode)), 422, 'Neplatný přesun playlistu.');
  async function slot(sunday: string) {
    const row = await playlistAt(db, sunday, 'default');
    if (!row) return { values: null, occupied: false };
    const [draft, confirmed] = await Promise.all([versionOf(db, row.id, 'draft'), versionOf(db, row.id, 'confirmed')]);
    return { values: [row.id, draft?.version ?? 0, confirmed?.version ?? 0] as const,
      occupied: !!confirmed || !!draft && !!await db.first(
        'SELECT 1 FROM playlist_items WHERE playlist_id = ? AND version = ? LIMIT 1', row.id, draft.version) };
  }
  const [from, to] = await Promise.all([slot(source), slot(target)]);
  requireThat(from.occupied && from.values && JSON.stringify(from.values) === JSON.stringify(body.expectedSource)
    && JSON.stringify(to.values) === JSON.stringify(body.expectedTarget) && to.occupied === (body.mode !== 'move'), 409, changed);
  const targetId = to.values?.[0];
  if (targetId && body.mode === 'replace') {
    for (const table of ['playlist_review_dismissals', 'playlist_readers', 'playlist_items', 'playlist_versions', 'playlists']) {
      db.write(`DELETE FROM ${table} WHERE ${table === 'playlists' ? 'id' : 'playlist_id'} = ?`, targetId);
    }
  } else if (targetId) db.write('UPDATE playlists SET sunday = ? WHERE id = ?', crypto.randomUUID(), targetId);
  db.write('UPDATE playlists SET sunday = ? WHERE id = ?', target, from.values[0]);
  if (targetId && body.mode !== 'replace') db.write('UPDATE playlists SET sunday = ? WHERE id = ?', source, targetId);
  return { sunday: target };
}

export async function reviews(db: Database, row: PlaylistRow, body: Payload | undefined, user: string) {
  const confirmed = await versionOf(db, row.id, 'confirmed');
  requireThat(confirmed, 404, 'Playlist není dostupný.');
  const { version } = confirmed;
  const late = today() >= row.sunday;
  const candidates = await db.all<Item & { approved_xml: string; created_at: string }>(`SELECT i.position, r.song_id AS id, r.revision, r.title, r.xml, i.arrangement, r.created_at,
    NULL AS snapshot_xml, coalesce(i.snapshot_xml, old.xml) AS approved_xml
    FROM playlist_items i JOIN song_revisions old ON (old.song_id, old.revision) = (i.song_id, i.song_revision)
    JOIN song_revisions r ON r.song_id = i.song_id WHERE i.playlist_id = ? AND i.version = ?
    AND r.revision > i.song_revision AND r.revision = (SELECT max(revision) FROM song_revisions WHERE song_id = i.song_id)
    AND NOT EXISTS (SELECT 1 FROM playlist_review_dismissals d
      WHERE (d.playlist_id, d.position, d.song_id, d.base_revision, d.proposed_revision)
        = (i.playlist_id, i.position, i.song_id, i.song_revision, r.revision)) ORDER BY i.position`, row.id, version);
  if (!body) {
    return { version, late, items: candidates.flatMap(item => {
      const { difference } = compareSongs(item.approved_xml, item.xml, item.arrangement);
      return difference.text.length || difference.orderBefore !== difference.orderAfter || difference.titleBefore !== difference.titleAfter
        ? [{ ...difference, late: today(new Date(item.created_at.replace(' ', 'T') + 'Z')) >= row.sunday,
          position: item.position, title: item.title, revision: item.revision }] : [];
    }) };
  }
  requireThat(body.expectedVersion === version, 409, changed);
  const candidate = candidates.find(item => item.position === body.position && item.revision === body.revision);
  requireThat(candidate, 409, 'Navrhovaná revize se mezitím změnila.');
  const items = await itemsOf(db, row.id, version);
  if (body.decision === 'keep') {
    db.write('INSERT INTO playlist_review_dismissals VALUES (?, ?, ?, ?, ?)',
      row.id, candidate.position, candidate.id, items[candidate.position].revision, candidate.revision);
    return { ...row, version };
  }
  requireThat(body.decision === 'text' || body.decision === 'all', 422, 'Neplatné rozhodnutí.');
  if (body.decision === 'text') {
    const { difference, merged } = compareSongs(candidate.approved_xml, candidate.xml, candidate.arrangement);
    requireThat(!difference.blockers.length && (!difference.warnings.length || body.checkedLines === true),
      422, 'Zkontrolujte výběry řádků.');
    candidate.xml = candidate.snapshot_xml = merged;
  }
  verifySong(candidate);
  items[candidate.position] = candidate;
  const next = await nextVersion(db, row.id);
  writeVersion(db, row.id, next, 'confirmed', user, items, await sourceOf(db, row.id, confirmed));
  return { ...row, version: next };
}

export const nonemptyConfirmed = `EXISTS (SELECT 1 FROM playlist_items i WHERE i.playlist_id = p.id AND i.version =
  (SELECT max(v.version) FROM playlist_versions v WHERE v.playlist_id = p.id AND v.state = 'confirmed'))`;

export async function dates(db: Database, band: string, draft: boolean) {
  const rows = await db.all<{ date: string; name: string | null }>(`
    SELECT p.sunday AS date, NULL AS name FROM playlists p WHERE p.band_id = ? AND strftime('%w', p.sunday) != '0'
      AND EXISTS (SELECT 1 FROM playlist_versions v WHERE v.playlist_id = p.id AND (v.state = 'confirmed'
      ${draft ? "OR (v.state = 'draft' AND v.version = (SELECT max(d.version) FROM playlist_versions d WHERE d.playlist_id = p.id AND d.state = 'draft') AND EXISTS (SELECT 1 FROM playlist_items i WHERE i.playlist_id = p.id AND i.version = v.version))" : ''}))
    UNION ALL SELECT sunday AS date, name FROM playlist_events WHERE band_id = ?`, band, band);
  const names = new Map(rows.map(row => [row.date, row.name]));
  return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([date, name]) => ({ date, name }));
}
