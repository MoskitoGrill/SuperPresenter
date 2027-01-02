import { DOMParser, XMLSerializer, type Element } from '@xmldom/xmldom';
import { budget, leaves, parseTree } from '../../web-song-editor/src/construct/tree';
import { Database, HttpError, identifier, integer, latestSong, requireThat, type Payload, type Song } from './db';

const children = (element: Element, tag: string) => Array.from(element.childNodes)
  .filter((node): node is Element => node.nodeType === 1 && (node as Element).tagName === tag);
const value = (element: Element | undefined) => element?.textContent ?? '';
const name = (element: Element) => element.getAttribute('name') ?? '';
const lines = (text: string) => text.split(/\r\n|[\r\n]/).map(line => line.trim()).filter(Boolean);
export const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function document(xml: string) {
  requireThat(!/<!DOCTYPE/i.test(xml), 422, 'DTD není podporováno.');
  let invalid = false;
  let parsed;
  try { parsed = new DOMParser({ onError: () => { invalid = true; } }).parseFromString(xml, 'application/xml'); }
  catch { throw new HttpError(422, 'Neplatné XML písně.'); }
  const root = parsed.documentElement;
  requireThat(!invalid && root?.tagName === 'slide' && !root.namespaceURI, 422, 'Neplatné XML písně.');
  return parsed;
}
export const snapshotTitle = (xml: string) => name(document(xml).documentElement!);
export function pinnedVersion(xml: string) {
  if (!xml.includes('song-version=')) return {};
  const root = document(xml).documentElement!;
  const versionLabel = root.getAttribute('song-version');
  return versionLabel ? { versionLabel, familyTitle: root.getAttribute('song-family-title') || name(root) } : {};
}

function excerptAtMatch(text: string, words: string[]) {
  const line = text.replace(/\s+/gu, ' ').trim();
  const match = Array.from(line.matchAll(/[\p{L}\p{M}\p{N}]+/gu))
    .find(word => words.some(term => normalize(word[0]).includes(term)));
  const start = Math.max(0, (match?.index ?? 0) - 25);
  const end = start + 88;
  return (start ? '…' : '') + line.slice(start, end).trim() + (end < line.length ? '…' : '');
}

function songParts(root: Element) {
  return children(root, 'variant').flatMap(variant => children(variant, 'section').map(section => ({
    language: name(variant), section: name(section), element: section,
  })));
}

function arrangement(root: Element, selected: string) {
  const orders = Array.from(root.getElementsByTagName('repetition'));
  return orders.find(order => name(order) === selected) ?? (selected === 'default'
    ? orders.find(order => /^(1|true|yes)$/i.test(order.getAttribute('main') ?? '')) ?? orders[0]
    : undefined);
}

export function validateArrangement(xml: string, selected: string) {
  const root = document(xml).documentElement!;
  const variants = children(root, 'variant');
  const parts = songParts(root);
  const nodes = parseTree(value(arrangement(root, selected)), parts.map(part => part.section));
  const costs = new Map<string, number>();
  for (const step of leaves(nodes)) {
    let length = 0;
    for (const variant of variants) {
      const part = parts.find(p => p.language === name(variant) && p.section === step.section);
      const size = part ? lines(value(part.element)).length : -1;
      requireThat(size >= (step.end ?? step.start ?? 0), 422,
        `${step.section}: v některém jazyce chybí část nebo vybrané řádky.`);
      length += size;
    }
    costs.set(step.section, length);
  }
  budget(nodes, costs, variants.length);
}

export async function saveSong(db: Database, id: string, body: Payload, username: string) {
  const { xml, expectedRevision } = body;
  requireThat(typeof xml === 'string' && integer(expectedRevision), 422, 'Zadejte XML a očekávanou revizi.');
  requireThat(new TextEncoder().encode(xml).length <= 1024 * 1024, 413, 'XML je větší než 1 MiB.');
  const root = document(xml).documentElement!;
  requireThat(root.getAttribute('song-id')?.toLowerCase() === id && identifier.test(id), 422, 'Neplatné ID písně.');
  const title = name(root);
  const variants = children(root, 'variant');
  requireThat(title.trim() && variants.length, 422, 'Chybí název nebo jazyk písně.');
  const keys = new Set<string>();
  for (const variant of variants) {
    const language = name(variant);
    requireThat(language.trim() && !keys.has(language), 422, 'Neplatné nebo duplicitní jméno jazyka.');
    keys.add(language);
    const sections = children(variant, 'section');
    const names = sections.map(name);
    requireThat(new Set(names).size === names.length && names.every(section => section.trim())
      && sections.every(section => !Array.from(section.childNodes).some(node => node.nodeType === 1)),
    422, 'Neplatné části písně.');
  }
  const current = await latestSong(db, id);
  requireThat((current?.revision ?? 0) === expectedRevision, 409, 'Píseň má novější revizi.');
  if (current?.xml === xml) return current;
  const revision = expectedRevision + 1;
  const family = root.getAttribute('song-family') || null;
  const label = root.getAttribute('song-version')?.trim() || '';
  if (family) {
    requireThat(identifier.test(family) && family !== id && label && label.length <= 80
      && await db.first('SELECT 1 FROM songs WHERE id = ?', family)
      && !await db.first('SELECT 1 FROM song_versions WHERE (song_id = ? AND family_id IS NOT NULL) OR family_id = ?', family, id),
    422, 'Vyberte existující hlavní píseň a název verze.');
  } else requireThat(!label, 422, 'Pojmenovaná verze musí mít hlavní píseň.');
  db.write('INSERT OR IGNORE INTO songs VALUES (?)', id);
  const hint = root.getAttribute('song-version-hint')?.trim().slice(0, 80) || null;
  db.write(`INSERT INTO song_versions(song_id, family_id, label, source_hint) VALUES (?, ?, ?, ?)
    ON CONFLICT(song_id) DO UPDATE SET family_id=excluded.family_id, label=excluded.label,
      source_hint=coalesce(excluded.source_hint, song_versions.source_hint)`, id, family, label, hint);
  db.write('INSERT INTO song_revisions(song_id, revision, title, xml, created_by) VALUES (?, ?, ?, ?, ?)',
    id, revision, title, xml, username);
  const sections = songParts(root).map(part => value(part.element));
  db.write(`INSERT INTO worker_song_search VALUES (?, ?, ?, ?) ON CONFLICT(song_id) DO UPDATE SET
    title_key = excluded.title_key, lyrics_key = excluded.lyrics_key, sections = excluded.sections`,
  id, normalize(title), normalize(sections.join(' ')), JSON.stringify(sections));
  return { id, revision, title, xml };
}

type Entry = Omit<Song, 'xml'> & { familyId: string | null; versionLabel: string | null; versionHint: string | null };
const catalogueSql = `SELECT r.song_id AS id, r.title, r.revision, v.family_id AS familyId,
    nullif(v.label, '') AS versionLabel, CASE WHEN v.family_id IS NULL THEN v.source_hint END AS versionHint,
    s.title_key, s.sections FROM song_revisions r LEFT JOIN worker_song_search s ON s.song_id = r.song_id
    LEFT JOIN song_versions v ON v.song_id = r.song_id
    WHERE r.revision = (SELECT max(revision) FROM song_revisions WHERE song_id = r.song_id)`;
const displayEntry = ({ id, title, revision, familyId, versionLabel, versionHint }: Entry) => ({
  id, title, revision, ...(familyId ? { familyId, versionLabel } : {}), ...(versionHint ? { versionHint } : {}),
});

export async function catalogue(db: Database, query: string) {
  const phrase = normalize(query.slice(0, 240));
  const words = phrase.split(' ').slice(0, 32);
  const rows = await db.all<Entry & { title_key: string | null; sections: string | null }>(`
    ${catalogueSql}
    ${phrase ? `AND ${words.map(() => "(instr(coalesce(s.title_key, lower(r.title)), ?) OR instr(coalesce(s.lyrics_key, ''), ?) OR instr(lower(coalesce(v.label,'') || ' ' || coalesce(v.source_hint,'')), ?))").join(' AND ')}` : ''}
    ORDER BY r.title COLLATE NOCASE, r.song_id`, ...(phrase ? words.flatMap(word => [word, word, word]) : []));
  if (!phrase) return rows.map(displayEntry);
  const found = rows.flatMap(row => {
    const { title, title_key, sections } = row;
    const key = [title_key ?? normalize(title), normalize(row.versionLabel ?? ''), normalize(row.versionHint ?? '')].filter(Boolean).join(' ');
    const parts = (JSON.parse(sections ?? '[]') as string[]).map(text => ({ text, key: normalize(text) }));
    const exact = parts.find(part => part.key.includes(phrase));
    const match = exact ?? parts.find(part => words.every(word => part.key.includes(word)));
    const rank = key === phrase ? 0 : key.startsWith(phrase) ? 1 : key.includes(phrase) ? 2
      : exact ? 3 : words.every(word => key.includes(word)) ? 4 : match ? 5 : -1;
    if (rank < 0) return [];
    return [{ ...displayEntry(row), rank, excerpt: match ? excerptAtMatch(match.text, words) : undefined }];
  }).sort((a, b) => a.rank - b.rank).map(({ rank, ...row }) => row);
  if (!found.length) return found;
  const families = [...new Set(found.map(entry => entry.familyId ?? entry.id))];
  const related = await db.all<Entry>(`${catalogueSql}
    AND coalesce(v.family_id, r.song_id) IN (SELECT value FROM json_each(?))
    AND r.song_id NOT IN (SELECT value FROM json_each(?))`, JSON.stringify(families), JSON.stringify(found.map(entry => entry.id)));
  return [...found, ...related.map(displayEntry)];
}

export function compareSongs(beforeXml: string, afterXml: string, order: string) {
  const old = document(beforeXml);
  const before = old.documentElement!;
  const after = document(afterXml).documentElement!;
  const sectionKey = (part: { language: string; section: string }) => JSON.stringify([part.language, part.section]);
  const oldParts = new Map(songParts(before).map(part => [sectionKey(part), part]));
  const newParts = new Map(songParts(after).map(part => [sectionKey(part), part]));
  const orderBefore = value(arrangement(before, order)), orderAfter = value(arrangement(after, order));
  const blockers = new Set<string>(), warnings = new Set<string>();
  let references: ReturnType<typeof leaves> = [];
  try { references = leaves(parseTree(orderBefore, Array.from(oldParts.values(), part => part.section))); }
  catch { blockers.add('Potvrzené pořadí nelze bezpečně vyhodnotit.'); }
  const text = [];
  for (const key of new Set([...oldParts.keys(), ...newParts.keys()])) {
    const previous = oldParts.get(key), next = newParts.get(key);
    const { language, section } = (previous ?? next)!;
    const oldText = previous ? value(previous.element) : null, newText = next ? value(next.element) : null;
    const oldChords = previous?.element.getAttribute('web-chords'), newChords = next?.element.getAttribute('web-chords');
    if (oldText !== newText || oldChords !== newChords) text.push({ language, section,
      before: oldChords !== newChords ? oldChords ?? oldText : oldText,
      after: oldChords !== newChords ? newChords ?? newText : newText });
    if (!previous) continue;
    for (const step of references.filter(step => step.section === section)) {
      if (!next) blockers.add(`${language}, ${section}: část z potvrzeného pořadí v nové verzi chybí.`);
      else if (step.start) {
        const end = step.end ?? step.start;
        const location = `${language}, ${section}, řádky ${step.start}–${end}`;
        const afterLines = lines(newText!);
        if (afterLines.length < end) blockers.add(`${location}: výběr přesahuje nový text.`);
        else if (lines(oldText!).slice(0, end).join('\n') !== afterLines.slice(0, end).join('\n')) {
          warnings.add(`${location}: zkontrolujte obsah a pozici vybraných řádků.`);
        }
      }
    }
    if (next) {
      previous.element.textContent = newText;
      if (newChords != null) previous.element.setAttribute('web-chords', newChords);
      else previous.element.removeAttribute('web-chords');
    }
  }
  return { difference: { titleBefore: name(before), titleAfter: name(after), orderBefore, orderAfter,
    text, blockers: [...blockers], warnings: [...warnings] },
  merged: new XMLSerializer().serializeToString(before).replaceAll('\r', '&#13;') };
}
