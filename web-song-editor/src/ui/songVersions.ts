import { plainLyrics } from '../domain/chords';
import type { SongDocument } from '../domain/song';
import type { LibraryApi, SongEntry } from '../io/libraryApi';
import { importXml } from '../xml/songXml';
import { withSongExcerpt } from './songSearch';

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const defaultLabel = (entry: SongEntry) => entry.versionLabel || entry.versionHint || 'Výchozí';
export function legacyVersionHint(filename: string) {
  const marker = filename.match(/[_ ()-]+(suchdol|new)[_ ]+version\)?(?:\.xml)?$/i)?.[1]?.toLowerCase();
  return marker === 'suchdol' ? 'Suchdol' : marker === 'new' ? 'Nová verze' : '';
}
export const versionedSongTitle = (entry: SongEntry) => entry.versionLabel
  ? `${entry.familyTitle || entry.title} (${entry.versionLabel})`
  : entry.title || 'Píseň bez názvu';

export function groupSongs(entries: SongEntry[]) {
  const groups = new Map<string, SongEntry[]>();
  for (const entry of entries) {
    const key = entry.familyId ?? entry.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(entry);
  }
  return Array.from(groups, ([id, versions]) => ({
    title: (versions.find(entry => entry.id === id) ?? versions[0]).title || 'Píseň bez názvu',
    versions: [...versions].sort((a, b) => Number(b.id === id) - Number(a.id === id)),
  }));
}
type Group = ReturnType<typeof groupSongs>[number];

export function chooseSongVersion(group: Group, open: (entry: SongEntry) => void, trigger: HTMLElement) {
  if (group.versions.length === 1) { open(group.versions[0]); return; }
  const dialog = document.createElement('dialog');
  const heading = document.createElement('h2');
  heading.textContent = group.title;
  dialog.setAttribute('aria-label', 'Vybrat verzi písně');
  dialog.append(heading);
  for (const entry of group.versions) {
    const option = document.createElement('button');
    option.type = 'button';
    option.textContent = defaultLabel(entry);
    option.onclick = () => { dialog.close(); open(entry); };
    dialog.append(withSongExcerpt(option, entry));
  }
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Zrušit';
  cancel.onclick = () => dialog.close();
  dialog.append(cancel);
  dialog.addEventListener('close', () => { dialog.remove(); if (trigger.isConnected) trigger.focus(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

export function songVersionRows(entries: SongEntry[], open: (entry: SongEntry) => void) {
  return groupSongs(entries).map(group => {
    const row = document.createElement('li');
    const main = document.createElement('button');
    main.type = 'button';
    const only = group.versions.length === 1 ? group.versions[0] : undefined;
    main.textContent = group.title + (only?.versionHint ? ` (${only.versionHint})` : '');
    main.onclick = () => chooseSongVersion(group, open, main);
    const match = group.versions.find(entry => entry.excerpt) ?? group.versions[0];
    if (only) row.append(withSongExcerpt(main, match));
    if (!only) {
      const field = document.createElement('div');
      field.className = 'song-version-row';
      field.append(withSongExcerpt(main, match));
      const versions = document.createElement('span');
      versions.className = 'song-version-badges';
      for (const [index, entry] of group.versions.entries()) {
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.textContent = defaultLabel(entry);
        if (!entry.familyId) badge.classList.add('song-version-default');
        else badge.style.setProperty('--version-hue', String((149 + index * 137.5) % 360));
        badge.setAttribute('aria-label', `${group.title} – ${defaultLabel(entry)}`);
        badge.onclick = () => open(entry);
        versions.append(badge);
      }
      field.append(versions);
      row.append(field);
    }
    return row;
  });
}

function verses(song: SongDocument) {
  return new Set(song.variants.flatMap(variant => song.sections(variant)
    .filter(part => /^(?:v|sloka|verse)[\s._-]*\d*$/i.test(part.getAttribute('name') ?? ''))
    .map(part => normalize(plainLyrics(part.textContent ?? '')))
    .filter(text => text.length >= 12)));
}

export async function versionSuggestions(client: LibraryApi, song: SongDocument, library: SongEntry[]) {
  const text = verses(song);
  const sameTitle = new Set(library.filter(entry => entry.id !== song.id && normalize(entry.title) === normalize(song.title)).map(entry => entry.id));
  const matches = new Set(sameTitle);
  const searched = await Promise.all([...text].map(verse => client.list(verse.split(' ').slice(0, 7).join(' '))));
  const candidates = new Set(searched.flat().filter(entry => entry.id !== song.id && !matches.has(entry.id) && entry.excerpt).map(entry => entry.id));
  const records = await Promise.all([...candidates].map(id => client.song(id)));
  for (const record of records) {
    if ([...verses(importXml(record.xml))].some(verse => text.has(verse))) matches.add(record.id);
  }
  return library.filter(entry => matches.has(entry.id));
}

export function versionAssignment(library: SongEntry[], suggestions: SongEntry[], source: SongDocument,
  allowSeparate: boolean, preferredFamilyId?: string) {
  return new Promise<{ family: SongEntry; name: string } | 'separate' | undefined>(resolve => {
    const dialog = document.createElement('dialog');
    const heading = document.createElement('h2');
    heading.textContent = suggestions.length ? 'Podobná píseň už je v knihovně' : 'Přiřadit verzi písně';
    dialog.setAttribute('aria-label', heading.textContent);
    const note = document.createElement('p');
    note.textContent = suggestions.length
      ? 'Tyto písně mají stejný název nebo sloku: ' + [...new Set(suggestions.map(entry => entry.title))].join(', ') + '.'
      : 'Vyber píseň, ke které tahle verze patří.';
    const form = document.createElement('form');
    const selectLabel = document.createElement('label');
    selectLabel.append('Hlavní píseň');
    const select = document.createElement('select');
    select.required = true;
    select.append(new Option('Vyber píseň', ''));
    const roots = library.filter(entry => entry.id !== source.id && !entry.familyId);
    const suggestedRoots = new Set(suggestions.map(entry => entry.familyId ?? entry.id));
    for (const entry of [...roots].sort((a, b) => Number(suggestedRoots.has(b.id)) - Number(suggestedRoots.has(a.id)))) {
      select.append(new Option(entry.title + (entry.versionHint ? ` (${entry.versionHint})` : ''), entry.id));
    }
    select.value = preferredFamilyId ?? source.root.getAttribute('song-family')
      ?? roots.find(entry => suggestedRoots.has(entry.id))?.id ?? '';
    selectLabel.append(select);
    const inputLabel = document.createElement('label');
    inputLabel.append('Název verze');
    const input = document.createElement('input');
    input.required = true;
    input.maxLength = 80;
    input.value = source.root.getAttribute('song-version') || source.root.getAttribute('song-version-hint')
      || library.find(entry => entry.id === source.id)?.versionHint || '';
    inputLabel.append(input);
    const link = document.createElement('button');
    link.type = 'submit';
    link.textContent = 'Uložit jako verzi této písně';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Zrušit';
    cancel.onclick = () => dialog.close();
    form.append(selectLabel, inputLabel, link);
    if (allowSeparate) {
      const separate = document.createElement('button');
      separate.type = 'button';
      separate.textContent = 'Uložit jako samostatnou píseň';
      separate.onclick = () => { resolve('separate'); dialog.close(); };
      form.append(separate);
    }
    form.append(cancel);
    form.onsubmit = event => {
      event.preventDefault();
      const family = roots.find(entry => entry.id === select.value);
      const name = input.value.trim();
      if (!family || !name) return;
      if (normalize(name) === 'vychozi') {
        input.setCustomValidity('Název Výchozí se používá pro hlavní píseň.');
        input.reportValidity();
        return;
      }
      if (library.some(entry => entry.id !== source.id && entry.familyId === family.id && normalize(entry.versionLabel ?? '') === normalize(name))) {
        input.setCustomValidity('Tato píseň už má verzi se stejným názvem.');
        input.reportValidity();
        return;
      }
      resolve({ family, name });
      dialog.close();
    };
    input.oninput = select.onchange = () => input.setCustomValidity('');
    dialog.append(heading, note, form);
    dialog.addEventListener('close', () => { dialog.remove(); resolve(undefined); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}
