import { newSong, presentationLines, SongDocument } from '../domain/song';
import { exportXml, importXml } from '../xml/songXml';
import { leaves, removeReferences, serializeEditedTree, type Node, type Step } from '../construct/tree';
import { openFile, readUtf8, openDocx, download, templateFileTypes } from '../io/files';
import { exportTxt, parseTxt, songFromTxt, txtTemplate, updateLanguageFromTxt } from '../io/songTxt';
import { exportDocx, docxTemplate } from '../io/songDocx';
import './bjb-theme.css';
import './style.css';
import { orderBuilder } from './orderBuilder';
import { saveNamedOrder } from './namedOrder';
import { playlistLink, apiBase, bandArrangement, defaultBand, LibraryApi, LibraryError, type Account, type SongEntry } from '../io/libraryApi';
import { bindSongSearch, songSearchLabel } from './songSearch';
import { legacyVersionHint, songVersionRows, versionAssignment, versionSuggestions } from './songVersions';
import { textPreferences } from './textPreferences';
import { chordDisplay } from './chordDisplay';
import { duplicateSections, mergeSections } from '../domain/mergeSections';
import { SundayPlanner, type SundayEdit } from './sunday';
import { needsSaveChoice } from '../domain/songChanges';

const offline = new URLSearchParams(location.search).has('offline');
const offlineKey = 'superpresenter-song-draft-v1';
type Screen = 'home' | 'library' | 'editor' | 'sunday';
let screen: Screen = 'home';
let api: LibraryApi | undefined, account: Account | undefined;
let sunday: SundayPlanner | undefined, sundayEdit: SundayEdit | undefined;
let revision = 0, hasDraft = false, saving = false, editGeneration = 0;
let libraryEntries: SongEntry[] = [], libraryNotice = '', libraryQuery = '', libraryRequest = 0;
function emptySong() { const song = newSong(); song.selectedRepetition.textContent = ''; return song; }
let song = emptySong(), dirty = offline, variantIndex = 0, repetitionIndex = 0;
let savedXml: string | undefined;
let orderDraft!: Element, orderName = '';
function displayedOrderName(order?: Element) {
  const name = order?.getAttribute('name');
  return name === 'default' ? '' : name ?? '';
}
function resetOrder() {
  const source = song.repetitions[repetitionIndex] ?? song.selectedRepetition;
  orderDraft = source?.cloneNode(true) as Element ?? song.xml.createElement('repetition');
  orderName = displayedOrderName(source);
}
function currentSong() {
  if (!offline) {
    const source = song.repetitions[repetitionIndex];
    if (!source && !orderDraft.textContent && !orderName.trim()) return song;
    if (source && displayedOrderName(source) === orderName) {
      if (source.textContent === orderDraft.textContent) return song;
      const output = new SongDocument(song.xml.cloneNode(true) as XMLDocument);
      output.repetitions[repetitionIndex].textContent = orderDraft.textContent;
      return output;
    }
  }
  return saveNamedOrder(song, repetitionIndex, orderDraft, orderName, offline);
}
let original: { song: SongDocument; dirty: boolean } | undefined;
let lineSelections: Step[][] = [];
let storageKey = offlineKey;
let storedDraft: string | null = null;
let storageMessage = '', recoveryFailed = false;
let feedback = '';
let focusedControl: { name: string; index: number } | undefined;
function controlName(control: Element) {
  return control.getAttribute('aria-label')
    ?? control.closest('label')?.firstChild?.textContent
    ?? (control instanceof HTMLInputElement ? control.labels?.[0]?.textContent : null)
    ?? '';
}
function detailsKey(details: HTMLDetailsElement) {
  return `${details.closest('fieldset')?.dataset.orderPath ?? ''}:${details.querySelector('summary')?.textContent}`;
}
function sectionName(id: string) {
  const match = /^([vrb])(\d*)$/.exec(id);
  return match ? `${({ v: 'Sloka', r: 'Refrén', b: 'Bridge' } as Record<string, string>)[match[1]]}${match[2] ? ' ' + match[2] : ''}` : id;
}
function announce(message: string) {
  feedback = message;
  const area = document.querySelector('#feedback'); if (area) area.textContent = message;
}
function draftSnapshot() {
  const xml = (s: SongDocument) => new XMLSerializer().serializeToString(s.root).replace(/\r/g, '&#13;');
  return {
    version: 1, title: song.title, xml: xml(song), dirty, savedXml, revision, variantIndex, repetitionIndex, lineSelections,
    orderName, orderDraftGuide: orderDraft.textContent,
    sundayEdit,
    original: original && { xml: xml(original.song), dirty: original.dirty },
  };
}
function persist() {
  if (recoveryFailed) return;
  try {
    if (!offline && !hasChanges() && !original?.dirty) {
      removeStoredDraft();
      hasDraft = false;
      storageMessage = '';
      return;
    }
    const snapshot = JSON.stringify(draftSnapshot());
    localStorage.setItem(storageKey, snapshot);
    storedDraft = snapshot;
    hasDraft = true;
    storageMessage = '';
  } catch { storageMessage = 'Místní obnova není dostupná (úložiště je plné nebo zakázané). Stáhněte XML.'; }
}
function removeStoredDraft() {
  if (storedDraft !== null && localStorage.getItem(storageKey) === storedDraft) {
    localStorage.removeItem(storageKey);
  }
  storedDraft = null;
}
function restoreDraft() {
  song = emptySong(); dirty = offline; revision = 0; variantIndex = 0; repetitionIndex = 0;
  savedXml = undefined;
  original = undefined; lineSelections = []; feedback = ''; storageMessage = '';
  sundayEdit = undefined;
  hasDraft = recoveryFailed = false;
  storedDraft = null;
  resetOrder();
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return;
    storedDraft = raw;
    const saved = JSON.parse(raw);
    if (saved.version !== 1) throw new Error('Neznámá verze konceptu');
    const next = importXml(saved.xml), previous = saved.original && importXml(saved.original.xml);
    song = next; dirty = !!saved.dirty;
    if (Number.isSafeInteger(saved.revision) && saved.revision >= 0) revision = saved.revision;
    const context = saved.sundayEdit;
    if (!offline && context && typeof context.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(context.date)
      && Number.isSafeInteger(context.version) && context.version >= 0
      && (context.position === null || Number.isSafeInteger(context.position) && context.position >= 0)) {
      const band = context.band;
      sundayEdit = { ...context, band: band && typeof band.id === 'string' && typeof band.name === 'string' ? band : defaultBand };
    }
    if (Array.isArray(saved.lineSelections)) {
      lineSelections = saved.lineSelections.slice(0, 4096).filter((group: unknown): group is Step[] => Array.isArray(group) && group.length > 0 && group.length <= 4096 && group.every(s =>
        s && song.ids.includes(s.section) && Number.isInteger(s.start) && s.start >= 1 && s.start <= 4096 &&
        (s.end === undefined || (Number.isInteger(s.end) && s.end >= s.start && s.end <= 4096))
      )).map((group: Step[]) => group.map(s => ({ section: s.section, start: s.start, ...(s.end === undefined ? {} : { end: s.end }), pinned: false })));
    }
    variantIndex = Math.max(0, Math.min(Math.trunc(Number(saved.variantIndex)) || 0, song.variants.length - 1));
    repetitionIndex = Math.max(-1, Math.min(Math.trunc(Number(saved.repetitionIndex)) || 0, song.repetitions.length - 1));
    if (previous) original = { song: previous, dirty: !!saved.original.dirty };
    resetOrder();
    if (typeof saved.orderName === 'string' && typeof saved.orderDraftGuide === 'string' && saved.orderDraftGuide.length <= 16384) {
      orderName = saved.orderName; orderDraft.textContent = saved.orderDraftGuide;
    }
    if (typeof saved.savedXml === 'string') savedXml = saved.savedXml;
    else if (!dirty) rememberSavedSong();
    hasDraft = true;
  } catch {
    hasDraft = recoveryFailed = true;
    storageMessage = 'Uložený koncept nelze načíst. Nebyl přepsán; stáhněte zálohu tlačítkem níže.';
  }
}
const app = document.querySelector<HTMLElement>('#app')!;
const typography = textPreferences();
typography.hidden = true;
app.before(typography);
const playlistNavLink = document.querySelector<HTMLAnchorElement>('[data-playlist-link]')!;
playlistNavLink.href = playlistLink();
const screenSwitch = document.querySelector<HTMLButtonElement>('.bjb-screen-switch')!;
screenSwitch.onclick = async () => {
  if (!account || saving) return;
  if (screen === 'sunday') void loadLibrary();
  else if (await mayLeaveEditor()) openScreen('sunday');
};
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const e = document.createElement(tag); e.textContent = text; return e;
}
function button(text: string, action: () => void | Promise<void>, disabled = false) {
  const b = el('button', text); b.type = 'button'; b.disabled = disabled;
  b.onclick = () => {
    const index = Array.from(app.querySelectorAll('button')).filter(e => e.textContent === text).indexOf(b);
    const report = (error: unknown) => { alert(String((error as Error).message)); render(); };
    try { void Promise.resolve(action()).catch(report); } catch (error) { report(error); }
    if (!b.isConnected && document.activeElement === document.body) {
      const next = Array.from(app.querySelectorAll('button')).filter(e => e.textContent === text)[index];
      if (next && !next.disabled) next.focus({ preventScroll: true });
    }
  }; return b;
}
function field(caption: string, value: string, change: (value: string) => void, multiline = false) {
  const label = el('label', caption); const input = multiline ? el('textarea') : el('input');
  input.value = value; input.oninput = () => { change(input.value); dirty = true; status(); preview(); };
  label.append(input); return label;
}
function rememberSavedSong() {
  try { savedXml = exportXml(currentSong()); }
  catch { savedXml = undefined; }
}
function hasChanges() {
  if (!dirty) return false;
  if (revision === 0 && !song.title.trim()
    && !song.variants.some(variant => song.sections(variant).some(section => section.textContent?.trim()))) return false;
  if (savedXml === undefined) return true;
  try { return exportXml(currentSong()) !== savedXml; }
  catch { return true; }
}
function askChoice<T>(title: string, message: string, choices: [string, T][]) {
  return new Promise<T | undefined>(resolve => {
    const dialog = el('dialog');
    dialog.className = 'bjb-card';
    dialog.setAttribute('aria-label', title);
    const actions = el('div');
    actions.className = 'main-actions';
    let selected: T | undefined;
    for (const [label, value] of choices) actions.append(button(label, () => {
      selected = value;
      dialog.close();
    }));
    actions.append(button('Zrušit', () => dialog.close()));
    dialog.append(el('h2', title), el('p', message), actions);
    dialog.onclose = () => { dialog.remove(); resolve(selected); };
    document.body.append(dialog);
    dialog.showModal();
    actions.querySelector<HTMLButtonElement>('button:last-child')?.focus();
  });
}

function discardDraft() {
  try {
    removeStoredDraft();
  } catch {
    announce('Koncept se nepodařilo odstranit z úložiště prohlížeče.');
    return false;
  }
  hasDraft = recoveryFailed = dirty = false;
  original = undefined;
  return true;
}

async function mayReplace(discardOriginal = false) {
  if (saving) { announce('Počkejte na dokončení ukládání.'); return false; }
  if (!(hasChanges() || (discardOriginal && original?.dirty) || (!offline && recoveryFailed))) return true;
  if (offline) return confirm('Nahrazované koncepty obsahují změny, které nebyly staženy. Zahodit je a pokračovat?');
  if (screen !== 'editor') {
    const name = song.title.trim();
    const choice = await askChoice('Obnovit koncept po přerušení?', name
      ? 'Po přerušení zůstala rozpracovaná píseň „' + name + '“. Chcete pokračovat v úpravách?'
      : 'Po přerušení zůstala rozpracovaná píseň. Chcete pokračovat v úpravách?',
    [['Obnovit koncept', 'restore'], ['Zahodit koncept', 'discard']]);
    if (choice === 'restore') openRecoveredDraft();
    return choice === 'discard' && discardDraft();
  }
  const choice = await askChoice('Neuložené změny', 'Píseň má neuložené změny. Chcete ji před odchodem uložit?',
    [['Uložit a pokračovat', 'save'], ['Zahodit změny', 'discard']]);
  if (choice === 'discard') return discardDraft();
  if (choice === 'save') return (await saveToLibrary()) === true;
  return false;
}

function openRecoveredDraft() {
  if (sundayEdit?.position === null) sundayEdit.resumed = true;
  openScreen('editor');
}
function replace(next: SongDocument, changed: boolean, baseRevision = 0, template?: File) {
  editGeneration++;
  feedback = ''; lineSelections = []; song = next; dirty = changed; revision = baseRevision;
  const defaultOrder = song.repetitions.find(rep => rep.getAttribute('name') === 'default') ?? song.selectedRepetition;
  let order: Element | undefined = song.selectedRepetition;
  if (sundayEdit) {
    const arrangement = sundayEdit.arrangement ?? bandArrangement(sundayEdit.band.id);
    order = song.repetitions.find(rep => rep.getAttribute('name') === arrangement);
    if (!order && sundayEdit.band.id !== 'default') {
      order = song.addRepetition(arrangement);
      if (defaultOrder) order.textContent = defaultOrder.textContent;
    }
    order ??= defaultOrder;
  }
  variantIndex = 0; repetitionIndex = order ? song.repetitions.indexOf(order) : -1; resetOrder();
  savedXml = undefined;
  if (!changed) rememberSavedSong();
  render(template);
}
async function mayLeaveEditor() {
  if (screen !== 'editor') return true;
  return await mayReplace(true);
}
function openScreen(next: Screen, document?: SongDocument, baseRevision = 0, context?: SundayEdit, template?: File) {
  screen = next;
  typography.hidden = next !== 'editor';
  playlistNavLink.hidden = next !== 'sunday' || !account;
  screenSwitch.hidden = !account;
  screenSwitch.textContent = next === 'sunday' ? 'Editor písní' : 'Písně neděle';
  history.replaceState(null, '', location.pathname + location.search + (next === 'editor' ? '#editor' : ''));
  if (next === 'editor') {
    if (document) { sundayEdit = context; original = undefined; replace(document, false, baseRevision, template); }
    else render();
  } else renderPortal();
  app.querySelector('h1')?.focus();
}
async function connect() {
  const client = new LibraryApi();
  const identity = await client.me();
  if (identity.role !== 'leader') {
    throw new Error('K editoru písní potřebujete oprávnění na církevním webu.');
  }
  api = client; account = identity;
  sunday = new SundayPlanner(client, async (record, context, template) => {
    const document = record ? importXml(record.xml) : emptySong();
    if (await mayReplace(true)) openScreen('editor', document, record?.revision ?? 0, context, template);
  }, libraryError);
  void sunday.loadBands().catch(() => { /* The planner can retry when it opens. */ });
  storageKey = 'superpresenter-library-draft:' + JSON.stringify([apiBase, identity.username]);
  restoreDraft();
  persist();
}
function clearEditorAccess(message: string) {
  account = api = undefined;
  sunday = sundayEdit = undefined;
  storageKey = offlineKey;
  storedDraft = null;
  song = emptySong(); resetOrder(); original = undefined; lineSelections = []; dirty = false;
  libraryEntries = []; libraryNotice = message; libraryQuery = ''; hasDraft = false;
  openScreen('home');
}
function libraryError(error: unknown) {
  const message = (error as Error).message;
  if (error instanceof LibraryError && [401, 403].includes(error.status) && account) {
    if (screen === 'editor') persist();
    clearEditorAccess(message);
    return '';
  }
  return message;
}
function sameTitle(a: string, b: string) {
  return a.normalize('NFC').trim().toLocaleLowerCase('cs') === b.normalize('NFC').trim().toLocaleLowerCase('cs');
}
async function loadLibrary() {
  if (saving || !(await mayLeaveEditor())) return;
  const client = api!;
  const request = ++libraryRequest;
  libraryEntries = []; libraryNotice = 'Načítám knihovnu…';
  openScreen('library');
  try {
    const entries = await client.list();
    if (api !== client || screen !== 'library' || request !== libraryRequest) return;
    libraryEntries = entries;
    libraryNotice = '';
  } catch (error) {
    if (api !== client || screen !== 'library' || request !== libraryRequest) return;
    libraryNotice = libraryError(error);
  }
  const focused = document.activeElement?.matches('.library-panel input[type="search"]');
  renderPortal();
  if (focused) app.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
}
function renderPortal() {
  const heading = el('h1', { home: 'Chvály', library: 'Editor písní', sunday: 'Výběr písní na neděli', editor: '' }[screen]);
  heading.className = 'bjb-page-title';
  heading.tabIndex = -1;
  const panel = el('div'); panel.className = 'library-panel bjb-card';
  app.replaceChildren(heading, panel); delete app.dataset.songId;
  const notice = Object.assign(el('p', libraryNotice), { role: 'status' });
  if (!account) {
    const standalone = el('a', 'Otevřít editor místních souborů'); standalone.href = '?offline=1';
    panel.append(notice, button('Zkusit přístup znovu', () => void startPortal()), standalone);
    return;
  }
  if (screen === 'sunday') {
    const planner = el('div');
    planner.className = 'sunday-planner';
    panel.append(planner); sunday?.mount(planner);
    return;
  }
  panel.append(button('Nová píseň', async () => {
    if (await mayReplace(true)) openScreen('editor', emptySong());
  }));
  const filterLabel = el('label', songSearchLabel), filter = el('input');
  filter.type = 'search'; filter.value = libraryQuery; filterLabel.append(filter);
  const results = el('ul'); results.className = 'library-results';
  const count = Object.assign(el('p'), { role: 'status' });
  const updateResults = (matches: SongEntry[], loading: boolean) => {
    results.replaceChildren(...songVersionRows(matches, entry => {
      const client = api!;
      void client.song(entry.id).then(async record => {
        if (!results.isConnected || api !== client) return;
        const document = importXml(record.xml);
        if (await mayReplace(true)) openScreen('editor', document, record.revision);
      }).catch(error => {
        if (results.isConnected) notice.textContent = libraryError(error);
      });
    }));
    count.textContent = libraryNotice ? '' : loading ? 'Hledám…' : matches.length ? `Písní: ${matches.length}` : 'Žádné písně.';
  };
  filter.oninput = () => { libraryQuery = filter.value; };
  panel.append(filterLabel, notice, count, results);
  const client = api!;
  bindSongSearch(filter, term => term ? client.list(term) : Promise.resolve(libraryEntries), updateResults,
    error => { count.textContent = libraryError(error); });
  if (libraryNotice && libraryNotice !== 'Načítám knihovnu…') panel.append(button('Načíst znovu', () => void loadLibrary()));
}
async function chooseExistingSave(client: LibraryApi, output: SongDocument) {
  const baseline = savedXml ? importXml(savedXml) : importXml((await client.song(output.id)).xml);
  if (!needsSaveChoice(baseline, output)) return output;
  const choice = await askChoice('Jak uložit píseň?', 'Změnil se název nebo obsah písně.', [
    ['Uložit změny', 'update'],
    ['Uložit jako novou píseň', 'new'],
    ['Uložit jako novou verzi', 'version'],
  ]);
  if (choice === 'update') return output;
  if (!choice) return;
  const fork = output.copy(output.title);
  for (const attr of ['song-family', 'song-family-title', 'song-version', 'song-version-hint']) {
    fork.root.removeAttribute(attr);
  }
  if (choice === 'new') return fork;
  const entries = await client.list();
  const familyId = baseline.root.getAttribute('song-family') ?? baseline.id;
  const version = await versionAssignment(entries, [], fork, false, familyId);
  if (!version || version === 'separate') return;
  setSongVersion(fork, version.family, version.name);
  return fork;
}

async function saveToLibrary(action?: HTMLButtonElement, addNext = false) {
  const client = api;
  if (!client || saving) return;
  let savedCopy = false;
  try {
    let output = currentSong();
    if (!output.title.trim()) throw new Error('Zadejte název písně.');
    saving = true;
    if (action) action.disabled = true;
    if (revision > 0) {
      app.inert = true;
      const selected = await chooseExistingSave(client, output);
      if (!selected) { announce('Ukládání bylo zrušeno.'); return; }
      output = selected;
    } else if (!output.root.hasAttribute('song-family')) {
      announce('Hledám podobné písně…');
      app.inert = true;
      const entries = await client.list();
      const similar = await versionSuggestions(client, output, entries);
      if (similar.length) {
        const choice = await versionAssignment(entries, similar, output, true);
        if (!choice) { announce('Ukládání bylo zrušeno.'); return; }
        if (choice !== 'separate') {
          setSongVersion(song, choice.family, choice.name);
          output = currentSong();
        }
      }
      app.inert = false;
    }
    const xml = exportXml(output);
    const generation = editGeneration;
    const context = sundayEdit;
    const repetition = workingOrderIndex(output);
    const order = output.repetitions[repetition];
    const arrangement = order?.getAttribute('name') || output.selectedRepetition?.getAttribute('name') || 'default';
    const copied = output.id !== song.id;
    app.inert = !!context || copied;
    announce('Ukládám do knihovny…');
    const record = await client.save(output.id, xml, copied ? 0 : revision);
    if (api !== client || editGeneration !== generation) return;
    revision = record.revision;
    savedXml = xml;
    if (copied) {
      song = output;
      repetitionIndex = repetition;
      resetOrder();
      savedCopy = true;
    }
    // Typing may continue while the request is in flight.
    dirty = true;
    try { dirty = exportXml(currentSong()) !== xml; } catch { /* The newer draft can be corrected locally. */ }
    persist();
    if (context && !dirty) {
      await sunday!.attach(context, { id: record.id, revision: record.revision, arrangement }, addNext);
      sundayEdit = undefined;
      persist();
      openScreen('sunday');
      return true;
    }
    if (screen === 'editor') announce(dirty ? 'Revize uložena. Další změny čekají na uložení.' : `Uloženo do knihovny · revize ${revision}`);
    return !dirty;
  } catch (error) {
    if (api === client) announce(libraryError(error));
  } finally {
    saving = false; app.inert = false;
    if (action) action.disabled = false;
    if (action?.isConnected && sundayEdit) action.focus();
    app.querySelectorAll<HTMLButtonElement>('.save-to-library').forEach(current => { current.disabled = false; });
    if (savedCopy && screen === 'editor') render();
  }
}
function setSongVersion(document: SongDocument, family: SongEntry, name: string) {
  document.root.setAttribute('song-family', family.id);
  document.root.setAttribute('song-family-title', family.title);
  document.root.setAttribute('song-version', name);
  document.root.removeAttribute('song-version-hint');
}

async function assignSongVersion() {
  const client = api;
  if (!client || saving) return;
  const generation = editGeneration;
  try {
    const entries = await client.list();
    if (editGeneration !== generation || screen !== 'editor' || api !== client) return;
    const choice = await versionAssignment(entries, [], song, false);
    if (choice && choice !== 'separate' && editGeneration === generation && screen === 'editor') {
      setSongVersion(song, choice.family, choice.name);
      dirty = true;
      render();
    }
  } catch (error) { announce(libraryError(error)); }
}
function status() {
  persist();
  app.dataset.songId = song.id;
  document.querySelector('#recovery-status')!.textContent = storageMessage;
  updateMergeOptions();
}
function workingOrderIndex(document: SongDocument) {
  if (document === song || song.repetitions[repetitionIndex] && displayedOrderName(song.repetitions[repetitionIndex]) === orderName) {
    return repetitionIndex;
  }
  return document.repetitions.findIndex(rep => rep.getAttribute('name') === (orderName.trim() || 'default'));
}
function updateMergeOptions() {
  const area = app.querySelector<HTMLElement>('#merge-options');
  if (!area) return;
  const duplicates = duplicateSections(song);
  const signature = JSON.stringify(duplicates);
  if (area.dataset.groups === signature) return;
  area.dataset.groups = signature;
  area.replaceChildren();
  for (const [keep, ...others] of duplicates) {
    for (const remove of others) area.append(button(`Sloučit ${sectionName(remove)} do ${sectionName(keep)}`, () => {
      const current = currentSong();
      const selected = workingOrderIndex(current);
      const merged = mergeSections(current, keep, remove);
      const impact = merged.impact.length ? '\n' + merged.impact.join('\n') : '\nŽádné pořadí odstraňovanou část nepoužívá.';
      if (!confirm(`Sloučit ${remove} do ${keep} ve všech jazycích? Zůstane text a metadata části ${keep}. Přesměrované výskyty zůstanou na svém místě.${impact}`)) return;
      song = merged.song; repetitionIndex = selected; resetOrder();
      lineSelections = lineSelections.map(group => group.map(step => step.section === remove ? { ...step, section: keep } : step));
      dirty = true; render();
    }));
  }
}
function preview() {
  const area = document.querySelector('#preview')!; area.replaceChildren();
  const variant = song.variants[variantIndex];
  const rep = orderDraft;
  if (!rep) { area.append(el('p', 'Soubor nemá pořadí. Je zachován beze změny; můžete výslovně přidat nové pořadí.')); return; }
  if (!rep.textContent?.trim()) { area.append(el('p', 'Přidejte části do pořadí přehrávání.')); return; }
  const errors = song.diagnostics(rep);
  if (errors.length) { area.append(Object.assign(el('p', errors.join('\n')), { className: 'diagnostic' })); return; }
  const texts: { node: HTMLPreElement; text: string }[] = [];
  function draw() { for (const item of texts) chords.render(item.node, item.text); }
  const chords = chordDisplay(draw, true);
  area.append(chords.element);
  function show(nodes: Node[]) {
    for (const node of nodes) {
      if ('children' in node) { for (let i = 0; i < node.repeat; i++) show(node.children); }
      else {
        const section = song.sections(variant).find(s => s.getAttribute('name') === node.section)!;
        const text = node.start === undefined ? section.textContent ?? '' : presentationLines(section.textContent ?? '').slice(node.start - 1, node.end ?? node.start).join('\n');
        const nodeText = el('pre');
        texts.push({ node: nodeText, text });
        area.append(el('h3', sectionName(node.section) + (node.pinned ? ' — připojit k předchozímu bloku' : '')), nodeText);
      }
    }
  }
  show(song.tree(rep));
  chords.setSong(texts.map(item => item.text), 'editor:' + song.id);
  draw();
}
function render(template?: File) {
  const active = document.activeElement;
  focusedControl = active?.matches('input, select, textarea') ? {
    name: controlName(active),
    index: Array.from(app.querySelectorAll('input, select, textarea')).filter(e => controlName(e) === controlName(active)).indexOf(active),
  } : undefined;
  const expanded = new Map(Array.from(app.querySelectorAll('details')).map(d => [detailsKey(d), d.open]));
  const heading = el('h1', 'Editor písní');
  heading.className = 'bjb-page-title';
  heading.tabIndex = -1;
  app.replaceChildren(heading);
  const nav = el('nav');
  if (sundayEdit) {
    const save = button('Uložit', () => void saveToLibrary(save), saving);
    const next = button('Uložit a přidat další', () => void saveToLibrary(next, true), saving);
    save.className = next.className = 'save-to-library';
    nav.append(button('Zpět k playlistu', async () => {
      const date = sundayEdit?.date;
      if (!saving && sunday && date && await mayLeaveEditor()) {
        sunday.date = date;
        openScreen('sunday');
      }
    }), save, next);
    const reminder = el('p', revision === 0
      ? 'Překontroluj si po sobě chválu, že nic nechybí.' : 'Překontroluj chválu, že nic nechybí.');
    reminder.className = 'diagnostic';
    app.append(reminder);
    if (sundayEdit.band.id !== 'default') app.append(el('p', sundayEdit.band.name));
  } else if (!offline) {
    const save = button('Uložit do knihovny', () => void saveToLibrary(save), saving);
    save.className = 'save-to-library';
    nav.append(button('Knihovna', () => void loadLibrary()), save);
  }
  if (!sundayEdit) nav.append(button('Nová píseň', async () => { if (await mayReplace(true)) { original = undefined; replace(emptySong(), offline); } }));
  if (account) {
    const version = song.root.getAttribute('song-version');
    nav.append(button(version ? `Verze písně: ${version}` : 'Přiřadit jako verzi písně', () => void assignSongVersion(), saving));
  }
  const file = el('input'); file.type = 'file'; file.accept = '.xml,application/xml,text/xml'; file.setAttribute('aria-label', 'Otevřít XML');
  file.onchange = async () => {
    const selected = file.files?.[0]; file.value = ''; if (!selected) return;
    try {
      // Parsing is transactional: invalid input never replaces the current draft.
      const next = await openFile(selected);
      const hint = legacyVersionHint(selected.name);
      if (hint && !next.root.hasAttribute('song-version')) next.root.setAttribute('song-version-hint', hint);
      let baseRevision = 0;
      if (api) {
        const entries = await api.list();
        if (!file.isConnected) return;
        const existing = entries.find(entry => entry.id === next.id.toLowerCase());
        if (existing) {
          if (!confirm(`Píseň „${existing.title}“ už je v knihovně. Načíst XML jako úpravu její revize ${existing.revision}?`)) return;
          baseRevision = existing.revision;
        } else if (entries.some(entry => sameTitle(entry.title, next.title))) {
          const title = prompt('V knihovně je píseň se stejným názvem. Zadejte název pro samostatnou píseň s ID z importu:', next.title + ' (nová)');
          if (!title?.trim()) return;
          if (entries.some(entry => sameTitle(entry.title, title))) throw new Error('Zadejte název, který v knihovně ještě není.');
          next.title = title.trim();
        }
      }
      if (file.isConnected && await mayReplace(true)) { original = undefined; replace(next, true, baseRevision); }
    } catch (error) {
      if (file.isConnected) {
        if (offline) alert((error as Error).message);
        else announce(libraryError(error));
      }
    }
  };
  file.hidden = true;
  const open = button('Otevřít', () => file.click());
  const xmlDownload = button('XML', () => {
    downloads.open = false; downloads.querySelector('summary')?.focus();
    const output = currentSong();
    const warnings = output.repetitions.flatMap((r,i) => output.diagnostics(r).map(message => `${i+1}. ${r.getAttribute('name')}: ${message}`));
    if (warnings.length && !confirm('XML zachová problematická pořadí; jejich přehrání nemusí fungovat.\n' + warnings.join('\n') + '\nStáhnout beze změny těchto pořadí?')) return;
    download(exportXml(output), song.title);
    if (offline) {
      song = output; repetitionIndex = song.repetitions.indexOf(song.selectedRepetition); resetOrder(); dirty = false; rememberSavedSong(); render();
    }
    announce('XML předáno prohlížeči ke stažení. Původní soubor na disku se nezměnil.');
    app.querySelector<HTMLElement>('.export-menu > summary')?.focus({ preventScroll: true });
  });
  if (original && !sundayEdit) nav.append(button('Vrátit původní koncept', async () => {
    const saved = original!;
    if (!await mayReplace()) return;
    original = undefined; replace(saved.song, saved.dirty);
  }));
  if (!sundayEdit) nav.append(open, file);
  app.append(nav);
  nav.className = 'main-actions';
  app.append(Object.assign(el('p', feedback), { id: 'feedback', role: 'status' }), Object.assign(el('p'), { id: 'recovery-status', role: 'status' }));
  const transfers = el('div'); transfers.className = 'transfers'; app.append(transfers);
  const importArea = el('div'); importArea.id = 'import-area'; app.append(importArea);
  let importSequence = 0;
  const importers = {} as Record<'TXT' | 'DOCX', (selected: File, sequence: number) => Promise<void>>;
  const importFile = el('input'); importFile.type = 'file'; importFile.hidden = true;
  importFile.accept = templateFileTypes;
  importFile.setAttribute('aria-label', 'Importovat TXT nebo Word');
  importFile.onchange = async () => {
    const selected = importFile.files?.[0]; importFile.value = ''; if (!selected) return;
    await importTemplate(selected);
  };
  async function importTemplate(selected: File) {
    if (!/\.(txt|docx)$/i.test(selected.name)) { alert('Vyberte soubor TXT nebo Word (.docx).'); return; }
    importArea.querySelectorAll('section').forEach(s => s.replaceChildren());
    await importers[/\.docx$/i.test(selected.name) ? 'DOCX' : 'TXT'](selected, ++importSequence);
  }
  if (!sundayEdit) nav.append(button('Importovat', () => importFile.click()), importFile);
  const templates = el('details'); templates.className = 'template-menu';
  const templateOptions = el('div'); templateOptions.className = 'template-options';
  templates.append(el('summary', 'Stáhnout šablonu'), templateOptions); nav.append(templates);
  templates.onkeydown = event => {
    if (event.key === 'Escape') { templates.open = false; templates.querySelector('summary')?.focus(); }
  };
  const downloads = el('details'); downloads.className = 'template-menu export-menu';
  const downloadOptions = el('div'); downloadOptions.className = 'template-options';
  downloadOptions.append(xmlDownload);
  downloads.append(el('summary', 'Stáhnout'), downloadOptions); nav.append(downloads);
  downloads.onkeydown = event => {
    if (event.key === 'Escape') { downloads.open = false; downloads.querySelector('summary')?.focus(); }
  };
  for (const format of ['TXT', 'DOCX'] as const) {
    const txtPreview = el('section'); txtPreview.setAttribute('aria-label', `Náhled importu ${format}`);
    importArea.append(txtPreview);
    importers[format] = async (selected: File, sequence: number) => {
      txtPreview.replaceChildren();
      try {
        const converted = format === 'DOCX' ? await openDocx(selected) : { text: await readUtf8(selected), warnings: [] };
        const source = converted.text;
        const client = api;
        const entries = client ? await client.list() : [];
        const title = parseTxt(source).title;
        const stored = client ? await Promise.all(entries
          .filter(entry => sameTitle(entry.title, title)
            && (entry.id !== song.id.toLowerCase() || !sameTitle(song.title, title)))
          .map(async entry => {
            const record = await client.song(entry.id);
            return { document: importXml(record.xml), revision: record.revision, kind: 'library' as const };
          })) : [];
        if (!txtPreview.isConnected || api !== client || sequence !== importSequence) return;
        function show(resolve = false) {
          const p = parseTxt(source, resolve); txtPreview.replaceChildren(el('h2', `Náhled importu ${format}`), el('p', p.title));
          if (format === 'DOCX') txtPreview.append(el('p', 'Z Wordu se přenášejí texty a pořadí částí. Písma, barvy, styly a rozložení stránek se nepřenášejí.'));
          for (const warning of converted.warnings) txtPreview.append(el('p', warning));
          for (const s of p.sections) txtPreview.append(el('h3', s.id), el('pre', s.text));
          txtPreview.append(el('p', 'Pořadí: ' + p.order.join(' → ')));
          for (const problem of p.problems) txtPreview.append(el('p', problem));
          for (const conflict of p.conflicts) txtPreview.append(el('p', conflict + (resolve ? ' Vytvořena číslovaná varianta; následující prázdné odkazy míří na ni.' : ' Import je do vyřešení blokován.')));
          if (p.conflicts.length && !resolve) txtPreview.append(button('Vyřešit odlišné texty vytvořením variant', () => show(true)));
          const blocked = !!p.problems.length || (!!p.conflicts.length && !resolve);
          const known = [
            { document: song, revision, kind: 'current' as const },
            ...(original ? [{ document: original.song, revision: 0, kind: 'original' as const }] : []),
            ...stored,
          ];
          const matches = known.filter(item => sameTitle(item.document.title, p.title));
          txtPreview.append(el('p', matches.length ? 'Existuje píseň se stejným názvem. Vyberte jazyk k úpravě, nebo vytvořte samostatnou píseň s jiným názvem.' : 'Import vytvoří novou píseň.'));
          for (const { document: target, revision: targetRevision, kind } of matches) {
            if (kind === 'library') txtPreview.append(el('h3', `${target.title} · knihovna · revize ${targetRevision} · ${target.id.slice(0, 8)}`));
            const langLabel = el('label', 'Jazyk pro přepsání textů'), language = el('select');
            language.setAttribute('aria-label', kind === 'original' ? 'Jazyk původní písně pro přepsání' : 'Jazyk pro přepsání textů');
            target.variants.forEach((v, i) => { const o = el('option', v.getAttribute('name')!); o.value = String(i); language.append(o); });
            language.value = String(target === song ? variantIndex : 0); langLabel.append(language); txtPreview.append(langLabel);
            txtPreview.append(el('p', `Nahradí se texty odpovídajících částí pouze zvoleného jazyka. Ostatní jazyky, vynechané části, všechna původní pořadí, metadata i identita zůstanou zachované. Nové části mohou v jiných jazycích chybět. Změněné pořadí z ${format} se přidá jako nové pořadí ${format}; výchozí se nezmění.`));
            txtPreview.append(button(kind === 'original' ? 'Přepsat texty jazyka původní písně' : 'Přepsat texty vybraného jazyka', async () => {
              const index = Number(language.value);
              const targetDocument = target === song ? currentSong() : target;
              const result = updateLanguageFromTxt(targetDocument, p, index, targetDocument.repetitions.indexOf(targetDocument.selectedRepetition), format);
              if (!confirm(`Přepsat texty jazyka „${target.variants[index].getAttribute('name')}“ písně „${target.title}“?${result.addedOrder ? ` Pořadí z ${format} bude přidáno jako nové, původní pořadí zůstanou.` : ''}`)) return;
              if (!await mayReplace(true)) return;
              original = undefined; replace(result.song, true, target === song ? revision : targetRevision); variantIndex = index; render();
            }, blocked));
          }
          const newLanguageLabel = el('label', 'Jazyk nové písně'), newLanguage = el('input');
          newLanguage.setAttribute('aria-label', 'Jazyk nové písně'); newLanguage.value = 'čeština'; newLanguageLabel.append(newLanguage);
          txtPreview.append(newLanguageLabel, button(matches.length ? 'Vytvořit novou s jiným názvem' : 'Importovat jako novou píseň', async () => {
            let title = p.title;
            if (matches.length) {
              const answer = prompt('Název nové písně:', p.title + ' (nová)'); if (!answer?.trim()) return;
              title = answer.trim();
              if (known.some(item => sameTitle(item.document.title, title)) || entries.some(entry => sameTitle(entry.title, title))) {
                throw new Error('Zadejte název, který ještě nepoužívá jiná píseň.');
              }
            }
            const next = songFromTxt({ ...p, title, language: newLanguage.value.trim() });
            if (!await mayReplace(true)) return;
            original = undefined; replace(next, true);
          }, blocked), button(`Zrušit import ${format}`, () => txtPreview.replaceChildren()));
        }
        show();
        txtPreview.tabIndex = -1; txtPreview.focus();
      } catch (error) {
        if (txtPreview.isConnected && sequence === importSequence) {
          if (offline) alert((error as Error).message);
          else announce(libraryError(error));
        }
      }
    };
    const txtExport = el('dialog'); txtExport.className = 'export-dialog'; txtExport.setAttribute('aria-label', `Stažení ${format}`); transfers.append(txtExport);
    txtExport.onclose = () => downloads.querySelector('summary')?.focus();
    downloadOptions.append(button(format, () => {
      downloads.open = false;
      txtExport.replaceChildren(el('h2', `Stažení ${format}`));
      const language = el('select');
      language.setAttribute('aria-label', `Jazyk pro ${format}`);
      song.variants.forEach((v, i) => { const o = el('option', v.getAttribute('name')!); o.value = String(i); language.append(o); });
      language.value = String(variantIndex);
      const languageLabel = el('label', `Jazyk pro ${format}`); languageLabel.append(language);
      txtExport.append(languageLabel, el('p', `${format} obsahuje jen název, texty vybraného jazyka a právě sestavené jednoduché pořadí. Neobsahuje identitu, další jazyky a pořadí ani metadata. Plnou zálohu stáhněte jako XML. Pro návrat změn ponechte stejný název a otevřenou původní píseň.`));
      if (format === 'DOCX') txtExport.append(el('p', 'Ve Wordu upravujte běžné odstavce. Formátování se při návratu nepřebírá; nepoužívejte tabulky, textová pole ani automatické číslování nadpisů.'));
      txtExport.append(button(`Stáhnout vybraný jazyk do ${format}`, () => {
        const index = Number(language.value);
        const output = currentSong(), selected = output.repetitions.indexOf(output.selectedRepetition);
        const text = format === 'TXT' ? exportTxt(output, index, selected) : exportDocx(output, index, selected);
        download(text, song.title + ' - ' + song.variants[index].getAttribute('name'), format.toLowerCase()); txtExport.close(); txtExport.replaceChildren(); announce(`${format} předáno prohlížeči ke stažení. Úplnou zálohu uchovejte v XML.`);
      }), button(`Zrušit stažení ${format}`, () => txtExport.close()));
      txtExport.showModal();
    }));
    templateOptions.append(button(format === 'TXT' ? 'TXT' : 'Word', () => {
      download(format === 'TXT' ? txtTemplate : docxTemplate(), 'sablona-pisne', format.toLowerCase());
      templates.open = false; templates.querySelector('summary')?.focus();
    }));
  }
  const titleField = field('Název písně', song.title, value => { song.title = value; });
  titleField.querySelector('input')!.placeholder = 'Zadejte název písně'; app.append(titleField);
  if (recoveryFailed) app.append(button('Stáhnout zálohu konceptu', () => { download(localStorage.getItem(storageKey) ?? '', 'zaloha-konceptu', 'json'); }), button('Povolit nový místní koncept', () => { if (confirm('Přepsat nečitelnou zálohu? Nejprve ji stáhněte.')) { recoveryFailed = false; status(); } }));
  const vlabel = el('label', 'Jazyková varianta'); const vselect = el('select');
  vselect.setAttribute('aria-label', 'Jazyková varianta');
  song.variants.forEach((v,i) => { const opt = el('option', v.getAttribute('name')!); opt.value = String(i); vselect.append(opt); });
  vselect.value = String(variantIndex); vselect.onchange = () => { variantIndex = Number(vselect.value); render(); }; vlabel.append(vselect); app.append(vlabel);
  const variant = song.variants[variantIndex];
  app.append(button('Přejmenovat jazyk', () => {
    const name = prompt('Název jazyka:', variant.getAttribute('name') ?? ''); if (!name) return;
    if (!name.trim() || song.variants.some(v => v !== variant && v.getAttribute('name') === name)) throw new Error('Zadejte neprázdný jedinečný název.');
    variant.setAttribute('name', name); dirty = true; render();
  }));
  app.append(button('Přidat jazyk', () => { const name = prompt('Název nového jazyka (texty budou prázdné):'); if (!name) return; const v = song.addVariant(name); variantIndex = song.variants.indexOf(v); dirty = true; render(); }));
  app.append(button('Odebrat jazyk', () => {
    const nested = Array.from(variant.children).filter(e => e.tagName === 'repetition');
    const remainingIds = new Set(song.variants.filter(v => v !== variant).flatMap(v => song.sections(v).map(s => s.getAttribute('name'))));
    const lostIds = song.sections(variant).map(s => s.getAttribute('name')!).filter(id => !remainingIds.has(id));
    const warning = lostIds.length ? `\nČásti ${lostIds.join(', ')} nejsou v žádném jiném jazyce. Odkazy na ně zůstanou zachovány, ale příslušná pořadí budou uzamčena s chybou chybějící části.` : '';
    if (!confirm(`Odebrat jazyk „${variant.getAttribute('name')}“ a všech jeho ${song.sections(variant).length} textů? Ostatní jazyky zůstanou zachovány.\n${nested.length} pořadí uvnitř tohoto jazyka bude přesunuto ke společným pořadím; jejich obsah, vzájemné pořadí a výchozí označení se zachovají.${warning}\nPro zálohu textů nejprve stáhněte XML.`)) return;
    const selected = song.repetitions[repetitionIndex];
    song.removeVariant(variant);
    variantIndex = Math.min(variantIndex, song.variants.length - 1);
    repetitionIndex = song.repetitions.indexOf(selected);
    dirty = true; render();
  }, song.variants.length <= 1));
  app.append(el('p', 'Každý jazyk má vlastní text. Nový jazyk dostane stejné části s prázdnými texty. Názvy jazyků se automaticky nepřekládají.'));
  app.append(el('h2', 'Části — text se sdílí ve všech výskytech pořadí'));
  app.append(el('p', 'Pokud chcete přidat akordy napište je do závorky, třeba (A). Pokud máte více variant oddělte je lomítkem (A/C).'));
  const sections = song.sections(variant);
  sections.forEach(section => {
    const id = section.getAttribute('name')!; const card = el('section');
    card.className = 'text-card'; card.dataset.section = id;
    card.dataset.kind = /^v\d*$/.test(id) ? 'verse' : /^r\d*$/.test(id) ? 'refrain' : /^b\d*$/.test(id) ? 'bridge' : 'other';
    const header = el('div'); header.className = 'text-card-header';
    const remove = button('×', () => {
      if (orderDraft.textContent?.trim() && song.diagnostics(orderDraft).length) throw new Error('Mazání je blokováno: nejprve opravte uzamčené pořadí. Nelze bezpečně určit odkazy.');
      if (song.repetitions.some(r => r.textContent?.trim() && song.diagnostics(r).length)) throw new Error('Mazání je blokováno: nejprve opravte nebo nahraďte uzamčená pořadí. Nelze bezpečně určit všechny odkazy.');
      const impacts = song.repetitions.map((r,i) => `${i+1}. ${r.getAttribute('name')}: ${r.textContent?.trim() ? leaves(song.tree(r)).filter(s => s.section === id).length : 0} odkazů (uvnitř skupin se mohou opakovat)`).join('\n');
      if (confirm(`Odebrat ${id} ze všech ${song.variants.length} variant? Odstraní se odkazy a vyprázdněné skupiny:\n${impacts}`)) {
        const next = orderDraft.textContent?.trim() ? removeReferences(song.tree(orderDraft), id) : [];
        song.removeSection(id); orderDraft.textContent = serializeEditedTree(next); dirty = true; render();
      }
    });
    remove.setAttribute('aria-label', `Odebrat část: ${sectionName(id)}`);
    header.append(el('h3', sectionName(id)), remove);
    card.append(header, field(sectionName(id), section.textContent ?? '', value => { section.textContent = value; }, true));
    app.append(card);
  });
  for (const [label,prefix] of [['Sloka','v'],['Refrén','r'],['Bridge','b']]) app.append(button(label, () => {
    const id = song.addSection(prefix); dirty = true; render();
    app.querySelector<HTMLTextAreaElement>(`[data-section="${CSS.escape(id)}"] textarea`)?.focus();
  }));
  if (!offline) app.append(Object.assign(el('section'), { id: 'merge-options', ariaLabel: 'Shodné části' }));
  app.append(el('h2', 'Pořadí přehrávání'));
  const rep = orderDraft;
  const nameField = field('Název opakování (Pojmenuj podle vaší kapely aby to bylo vaše)', orderName, value => { orderName = value; });
  const nameInput = nameField.querySelector('input')!;
  nameInput.placeholder = 'default';
  nameInput.readOnly = (sundayEdit?.band.id ?? 'default') !== 'default' || orderName.startsWith('band:');
  if (orderName.startsWith('band:')) {
    nameInput.value = sundayEdit?.band.name || sunday?.bandName(orderName) || 'Pořadí kapely';
  }
  const orderNameControl = el('div');
  orderNameControl.className = 'order-name-control';
  nameInput.id = 'order-name';
  nameField.htmlFor = nameInput.id;
  const orderNameRow = el('div');
  orderNameRow.className = 'order-name-row';
  orderNameRow.append(nameInput);
  orderNameControl.append(nameField, orderNameRow);
  const canChooseOrder = !sundayEdit || sundayEdit.band.id === 'default';
  if (canChooseOrder && song.repetitions.length) {
    const dropdown = el('details');
    dropdown.className = 'template-menu order-name-dropdown';
    const toggle = el('summary');
    toggle.setAttribute('aria-label', 'Vybrat uložené opakování');
    toggle.title = 'Vybrat uložené opakování';
    const options = el('div');
    options.className = 'template-options';
    for (const [i, repetition] of song.repetitions.entries()) {
      const identifier = repetition.getAttribute('name') || '';
      const name = sunday?.bandName(identifier) || (identifier.startsWith('band:') ? 'Pořadí kapely' : identifier || 'Bez názvu');
      const option = button(name + (repetition === song.selectedRepetition ? ' (výchozí)' : ''), () => {
        song = currentSong(); repetitionIndex = i; resetOrder(); render();
        app.querySelector<HTMLElement>('.order-name-dropdown > summary')?.focus({ preventScroll: true });
      });
      if (i === repetitionIndex) option.setAttribute('aria-current', 'true');
      options.append(option);
    }
    dropdown.onkeydown = event => {
      if (event.key === 'Escape' && dropdown.open) { dropdown.open = false; toggle.focus(); }
    };
    dropdown.append(toggle, options);
    orderNameRow.append(dropdown);
  }
  if (!offline && canChooseOrder) {
    app.append(button('Přidat pořadí', () => {
      const name = prompt('Název nového pořadí:')?.trim();
      if (!name) return;
      const output = currentSong();
      const added = output.addRepetition(name);
      added.textContent = orderDraft.textContent;
      song = output; repetitionIndex = song.repetitions.indexOf(added); resetOrder();
      dirty = true; render();
    }));
    if (!sundayEdit) app.append(button('Nastavit jako výchozí', () => {
      const output = currentSong();
      const index = workingOrderIndex(output);
      output.setDefault(output.repetitions[index]);
      song = output; repetitionIndex = index; resetOrder(); dirty = true; render();
    }, !song.repetitions.length || song.repetitions[repetitionIndex] === song.selectedRepetition));
  }
  app.append(orderNameControl);
  const errors = rep.textContent?.trim() ? song.diagnostics(rep) : [];
  if (errors.length) {
    const diagnostic = el('p', 'Importované pořadí je uzamčené. Texty lze upravit a XML stáhnout se zachovaným původním pořadím. ' + errors.join('\n')); diagnostic.className = 'diagnostic';
    app.append(diagnostic, el('pre', rep.textContent ?? ''));
    app.append(button('Sestavit náhradní pořadí', () => {
      if (!confirm('Nahradit celé vybrané pořadí první částí? Původní výraz se tím z tohoto konceptu odstraní. Pro jeho uchování nejprve stáhněte XML.')) return;
      song.saveTree(rep, [{ section: song.ids[0], pinned: false }]); dirty = true; render();
    }, !song.ids.length));
  } else {
    const tree = rep.textContent?.trim() ? song.tree(rep) : [];
    app.append(orderBuilder(song, variant, tree, next => {
      if (next.length) song.saveTree(rep, next); else rep.textContent = '';
      dirty = true; render();
    }, lineSelections));
  }
  const result = el('details'); result.className = 'result'; result.id = 'result';
  result.append(el('summary', 'Náhled výsledného pořadí'), Object.assign(el('div'), { id: 'preview' }));
  app.append(result); arrange(expanded); status(); preview();
  if (template) void importTemplate(template);
}
function arrange(expanded: Map<string, boolean>) {
  const children = Array.from(app.children);
  const title = children.findIndex(e => e.tagName === 'LABEL' && e.textContent === 'Název písně');
  const order = children.findIndex(e => e.tagName === 'H2' && e.textContent === 'Pořadí přehrávání');
  const previewHeading = children.findIndex(e => e.id === 'result');
  if (title < 0 || order < 0) return;
  children[title].classList.add('song-title');
  const transfers = app.querySelector('.transfers');
  app.insertBefore(children[title], transfers);
  const workspace = el('div'); workspace.className = 'workspace';
  const writing = el('div'); writing.className = 'writing'; writing.id = 'writing';
  const sequence = el('div'); sequence.className = 'sequence'; sequence.id = 'sequence';
  for (const child of children.slice(title + 1, order)) writing.append(child);
  const boundary = previewHeading < 0 ? children.length - 1 : previewHeading;
  for (const child of children.slice(order, boundary)) sequence.append(child);
  for (const child of children.slice(boundary)) sequence.append(child);
  const languageTools = el('details'); languageTools.id = 'language-tools'; languageTools.append(el('summary', 'Správa jazyků'));
  const languageChildren = Array.from(writing.children);
  const languageStart = languageChildren.findIndex(e => e.tagName === 'BUTTON' && e.textContent === 'Přejmenovat jazyk');
  const languageEnd = languageChildren.findIndex(e => e.tagName === 'H2');
  if (languageStart >= 0 && languageEnd > languageStart) {
    writing.insertBefore(languageTools, languageChildren[languageStart]);
    for (const child of languageChildren.slice(languageStart, languageEnd)) languageTools.append(child);
  }
  workspace.append(writing, sequence); app.append(workspace);
  const footer = el('footer'); footer.className = 'page-footer';
  if (offline) footer.append(el('p', 'Písně v tomto režimu zpracovává prohlížeč. Pro přenos do SuperPresenteru stáhněte XML.'));
  const recovery = app.querySelector('#recovery-status'); if (recovery) footer.append(recovery);
  const languages = el('div'); languages.id = 'languages'; languages.className = 'languages';
  languages.append(el('h2', 'Jazyky'));
  const languageLabel = writing.querySelector('select[aria-label="Jazyková varianta"]')?.closest('label');
  if (languageLabel) languages.append(languageLabel);
  languages.append(languageTools); footer.append(languages); app.append(footer);
  app.querySelectorAll('details').forEach(d => { d.open = expanded.get(detailsKey(d)) ?? false; });
  if (focusedControl) {
    const { name, index } = focusedControl;
    const next = Array.from(app.querySelectorAll<HTMLElement>('input, select, textarea')).filter(e => controlName(e) === name)[index];
    next?.focus({ preventScroll: true });
  }
}
window.addEventListener('beforeunload', event => {
  if (screen === 'editor' && (hasChanges() || original?.dirty)) {
    event.preventDefault();
    event.returnValue = '';
  }
});
document.addEventListener('click', event => {
  app.querySelectorAll<HTMLDetailsElement>('.template-menu').forEach(menu => {
    if (menu.open && event.target instanceof globalThis.Node && !menu.contains(event.target)) menu.open = false;
  });
  if (offline || screen !== 'editor' || event.defaultPrevented || event.button !== 0
    || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>('.bjb-header a[href]');
  if (!link || link.target && link.target !== '_self') return;
  event.preventDefault();
  void mayLeaveEditor().then(leave => { if (leave) location.assign(link.href); });
});
async function startPortal() {
  const resume = location.hash === '#editor';
  const sunday = location.hash === '#sunday';
  app.replaceChildren(Object.assign(el('p', 'Ověřuji přístup ke knihovně…'), { role: 'status' }));
  try {
    await connect();
    if (sunday) openScreen('sunday');
    else if (resume && hasDraft) openRecoveredDraft();
    else await loadLibrary();
  } catch (error) {
    libraryNotice = (error as Error).message;
    renderPortal();
  }
}

if (offline) {
  restoreDraft();
  openScreen('editor');
} else void startPortal();
