import { songbookApi, type Playlist, type SongEntry } from '../io/libraryApi';
import { LAST_PART, TITLE_SLIDE, playSong, refreshSongChords, showSong, type PerformanceNavigation, type PerformanceView } from './songPlayback';
import { showLiveEvents } from './liveEvents';
import { copyLink } from './sharing';
import { adjacentDates, dateLabel, dateValue, shiftDate } from './playlistDates';
import { bindSongSearch, songSearchLabel, withSongExcerpt } from './songSearch';
import { textPreferences } from './textPreferences';
import { playlistPlayback } from './playlistPlayback';
import './bjb-theme.css';
import './songbook.css';

const root = document.querySelector<HTMLElement>('#songbook')!;
const params = new URLSearchParams(location.search);
const liveEventId = params.get('akce');
if (liveEventId !== '') root.before(textPreferences());
const playlistId = params.get('playlist');
const bandId = params.get('band') ?? 'default';
if (liveEventId !== null) document.querySelector('a[href$="?akce"]')?.setAttribute('aria-current', 'page');
else if (playlistId !== null) {
  const back = document.querySelector<HTMLAnchorElement>('a[href$="?akce"]')!;
  back.href = './index.html#sunday';
  back.textContent = 'Písně neděle';
  if (playlistId === 'nejblizsi') document.querySelector('[data-playlist-share]')?.replaceWith(playlistShare());
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function button(text: string, action: () => void) {
  const control = el('button', text);
  control.type = 'button';
  control.onclick = action;
  return control;
}

function titleOf(entry: SongEntry) { return entry.title || 'Píseň bez názvu'; }

function showPlaylist(playlist: Playlist, target = root) {
  const date = new Date(playlist.sunday + 'T00:00:00Z');
  const heading = el('h1', playlist.eventName || (date.getUTCDay() === 0 ? 'Nedělní playlist' : 'Playlist mimonedělní akce'));
  heading.className = 'bjb-page-title';
  const day = new Intl.DateTimeFormat('cs', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
  const song = el('article');
  song.className = 'bjb-card playlist-current-song';
  const list = el('ol');
  const nav = el('nav');
  nav.className = 'song-navigation';
  nav.setAttribute('aria-label', 'Přechod mezi písněmi');
  const previous = button('Předchozí', () => move(index - 1, 0, true));
  const next = button('Další', () => move(index + 1, 0, true));
  const position = el('span');
  position.setAttribute('aria-live', 'polite');
  nav.append(previous, position, next);
  let index = 0;
  let part = 0;
  let blocks: string[][] = [];
  let performance: PerformanceView | undefined;
  let markPart: ((part: number | null) => void) | undefined;
  const controls = playlist.items.map((item, i) => button(titleOf(item), () => move(i, 0, true)));
  for (const control of controls) {
    const row = el('li');
    row.append(control);
    list.append(row);
  }
  function navigation(): PerformanceNavigation {
    return {
      part, chordKey: playlist.items[index].id,
      turn: sharing.following() ? null : nextPart => move(index, nextPart),
      before: index > 0 ? () => {
        if (part === TITLE_SLIDE) move(index - 1, LAST_PART);
        else move(index, TITLE_SLIDE);
      } : undefined,
      after: index < playlist.items.length - 1 ? () => move(index + 1, TITLE_SLIDE) : undefined,
    };
  }
  const unavailable = [['Pro tuto píseň nejsou dostupné části k přehrání.']];
  function updatePerformance() {
    markPart?.(sharing.shared() && part !== TITLE_SLIDE
      ? (part === LAST_PART ? Math.max(blocks.length - 1, 0) : part) : null);
    performance?.update(titleOf(playlist.items[index]), blocks.length ? blocks : unavailable, navigation());
  }
  function apply(selected: number, start: number, focus = false) {
    if (selected !== index) select(selected, focus, start);
    else if (start !== part) {
      part = start;
      updatePerformance();
    }
  }
  function move(selected: number, start: number, focus = false) {
    if (sharing.following()) return;
    apply(selected, start, focus);
    sharing.publish();
  }
  function updateControls() {
    const following = sharing.following();
    controls.forEach(control => { control.disabled = following; });
    previous.disabled = following || index === 0;
    next.disabled = following || index === playlist.items.length - 1;
    updatePerformance();
  }
  function select(selected: number, focus = false, start = 0) {
    index = selected;
    part = start;
    blocks = [];
    markPart = undefined;
    const item = playlist.items[index];
    controls.forEach((control, i) => control.setAttribute('aria-current', i === index ? 'true' : 'false'));
    position.textContent = `${index + 1} / ${playlist.items.length}`;
    try {
      markPart = showSong(song, item, item.xml, item.arrangement, focus, {
        open: (title, slides, trigger) => {
          if (sharing.shared()) openPerformance(trigger);
          else playSong(title, slides, trigger, { chordKey: item.id }, () => refreshSongChords(song));
        },
        changed: (_, slides) => { blocks = slides; updatePerformance(); },
      });
    } catch (error) {
      song.replaceChildren(el('p', (error as Error).message));
    }
    updateControls();
  }
  const selection = el('div');
  selection.className = 'bjb-card';
  if (target === root) {
    selection.append(el('p', playlist.bandName ? `${day} · ${playlist.bandName}` : day));
  } else if (bandId !== 'default' && playlist.bandName) selection.append(el('p', playlist.bandName));
  target.replaceChildren(...(target === root ? [heading, selection] : [selection]));
  if (!playlist.items.length) { selection.append(el('p', 'Playlist je prázdný.')); return; }
  const sharing = playlistPlayback(playlist, () => ({ position: index, part }),
    state => apply(state.position, state.part), updateControls);
  function openPerformance(trigger: HTMLButtonElement) {
    performance = playSong(titleOf(playlist.items[index]), blocks.length ? blocks : unavailable,
      trigger, navigation(), () => { performance = undefined; refreshSongChords(song); });
  }
  const playAll = button('Přehrát playlist', () => {
    if (!sharing.shared()) apply(0, 0);
    openPerformance(playAll);
  });
  playAll.className = 'play-whole-playlist';
  sharing.element.prepend(playAll);
  selection.append(sharing.element, list);
  target.append(nav, song);
  select(0);
  return () => { sharing.stop(); performance?.close(); };
}

function playlistShare() {
  const link = new URL(location.href);
  link.hash = '';
  return copyLink(link.href, 'Stálý odkaz na playlist', { buttonClass: 'bjb-screen-switch' });
}

async function showSchedule() {
  const [schedule, upcoming] = await Promise.all([songbookApi.schedule(bandId), songbookApi.upcoming(bandId)]);
  const heading = el('h1');
  heading.className = 'bjb-page-title';
  const stepper = el('div');
  stepper.className = 'sunday-stepper reader-date-stepper';
  stepper.setAttribute('role', 'group');
  stepper.setAttribute('aria-label', 'Termín playlistu');
  const selected = el('time');
  selected.setAttribute('aria-live', 'polite');
  const previous = button('‹', () => void load(neighbors.previous));
  const next = button('›', () => void load(neighbors.next));
  stepper.append(previous, selected, next);
  const content = el('div');
  const status = el('p');
  status.setAttribute('role', 'status');
  let neighbors: ReturnType<typeof adjacentDates>;
  let request = 0;
  let closePlaylist: (() => void) | undefined;

  function showDate(day: string) {
    const date = dateValue(day);
    heading.textContent = schedule.eventNames?.[day] ?? (date.getUTCDay() === 0 ? 'Nedělní playlist' : 'Playlist mimonedělní akce');
    selected.textContent = dateLabel.format(date);
    selected.dateTime = day;
    neighbors = adjacentDates(day, schedule.events);
    previous.setAttribute('aria-label', neighbors.previousTitle);
    previous.title = neighbors.previousTitle;
    next.setAttribute('aria-label', neighbors.nextTitle);
    next.title = neighbors.nextTitle;
  }
  function showResult(playlist?: Playlist, empty = 'Na tento termín zatím není potvrzený playlist.') {
    status.textContent = playlist ? '' : empty;
    status.hidden = !!playlist;
    if (playlist) {
      if (playlist.eventName) heading.textContent = playlist.eventName;
      closePlaylist = showPlaylist(playlist, content);
    }
  }
  async function load(day: string) {
    const pending = ++request;
    showDate(day);
    closePlaylist?.();
    closePlaylist = undefined;
    content.replaceChildren();
    status.hidden = false;
    status.textContent = 'Načítám…';
    try {
      const playlist = await songbookApi.upcoming(bandId, day);
      if (request === pending) showResult(playlist);
    } catch (error) {
      if (request !== pending) return;
      status.textContent = (error as Error).message;
      content.append(button('Zkusit znovu', () => void load(day)));
    }
  }

  root.replaceChildren(heading, stepper, status, content);
  const weekday = dateValue(schedule.today).getUTCDay();
  const sunday = shiftDate(schedule.today, (7 - weekday) % 7);
  const eventBeforeSunday = schedule.events.find(day => day >= schedule.today && day < sunday);
  showDate(upcoming?.sunday ?? eventBeforeSunday ?? sunday);
  showResult(upcoming, 'Zatím není potvrzený playlist na žádný nadcházející termín.');
}

function showCatalogue() {
  const label = el('label', songSearchLabel);
  const search = el('input');
  search.type = 'search';
  label.append(search);
  const list = el('ul');
  const song = el('article');
  song.className = 'bjb-card';
  const notice = el('p');
  notice.setAttribute('role', 'status');
  let openRequest = 0;
  const update = (matches: SongEntry[], loading: boolean) => {
    list.replaceChildren(...matches.map(entry => {
      const row = el('li');
      const action = button(titleOf(entry), async () => {
        const request = ++openRequest;
        try {
          const record = await songbookApi.song(entry.id);
          if (request === openRequest) showSong(song, record, record.xml, undefined, true);
        } catch (error) {
          if (request === openRequest) song.replaceChildren(el('p', (error as Error).message));
        }
      });
      row.append(withSongExcerpt(action, entry));
      return row;
    }));
    notice.textContent = loading ? 'Hledám…' : matches.length ? `Písní: ${matches.length}` : 'Žádné písně.';
  };
  const heading = el('h1', 'Zpěvník');
  heading.className = 'bjb-page-title';
  const selection = el('div');
  selection.className = 'bjb-card';
  selection.append(label, notice, list);
  root.replaceChildren(heading, selection, song);
  bindSongSearch(search, songbookApi.list, update, error => { notice.textContent = (error as Error).message; });
}

async function start() {
  const heading = el('h1', liveEventId !== null ? 'Akce'
    : playlistId === null ? 'Zpěvník' : playlistId === 'nejblizsi' ? 'Nejbližší playlist' : 'Nedělní playlist');
  heading.className = 'bjb-page-title';
  const notice = el('p', 'Načítám…');
  root.replaceChildren(heading, notice);
  try {
    if (liveEventId !== null) await showLiveEvents(root, liveEventId, heading);
    else if (playlistId === null) showCatalogue();
    else if (playlistId === 'nejblizsi') await showSchedule();
    else {
      if (!/^[0-9a-f-]{36}$/i.test(playlistId)) throw new Error('Odkaz na playlist není platný.');
      showPlaylist(await songbookApi.playlist(playlistId.toLowerCase()));
    }
  } catch (error) {
    notice.textContent = (error as Error).message;
    root.append(button('Zkusit znovu', () => void start()));
  }
}

void start();
