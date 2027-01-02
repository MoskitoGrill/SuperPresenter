import { LibraryError, liveEventApi, songbookApi, type LiveControl, type LiveEvent,
  type LiveEventState, type QueueSong, type SongEntry } from '../io/libraryApi';
import { bindSongSearch, songSearchLabel } from './songSearch';
import { chooseSongVersion, groupSongs, songVersionRows, versionedSongTitle } from './songVersions';
import { LAST_PART, TITLE_SLIDE, playSong, refreshSongChords, showSong, type PerformanceNavigation, type PerformanceView } from './songPlayback';
import { eventShare } from './sharing';

type Role = 'controller' | 'listener' | 'none';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function button(text: string, action: () => void) {
  const element = el('button', text);
  element.type = 'button';
  element.onclick = action;
  return element;
}

function card() {
  const section = el('section');
  section.className = 'bjb-card';
  return section;
}

function eventLink(event: LiveEvent) {
  const link = el('a', event.name);
  link.href = '?akce=' + encodeURIComponent(event.id);
  return link;
}

function key(name: string) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('cs')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

async function showEventList(root: HTMLElement, heading: HTMLElement) {
  let events = await liveEventApi.list();
  const list = el('ul');
  list.className = 'live-event-list';
  const empty = el('p', 'Zatím není založená žádná akce.');
  const listStatus = el('p');
  listStatus.setAttribute('role', 'status');
  function showList() {
    list.replaceChildren(...events.map(event => {
      const row = el('li');
      const remove = button('×', async () => {
        if (!confirm(`Smazat akci „${event.name}“ včetně její fronty?`)) return;
        remove.disabled = true;
        listStatus.textContent = '';
        try {
          await liveEventApi.deleteEvent(event.id);
          events = events.filter(item => item.id !== event.id);
          showList();
          showSimilar();
          listStatus.textContent = `Akce „${event.name}“ byla smazána.`;
        } catch (error) {
          listStatus.textContent = (error as Error).message;
        } finally { remove.disabled = false; }
      });
      remove.className = 'live-queue-remove';
      remove.setAttribute('aria-label', `Smazat akci: ${event.name}`);
      row.append(eventLink(event), remove);
      return row;
    }));
    empty.hidden = events.length > 0;
  }
  showList();

  const create = el('details');
  create.append(el('summary', 'Vytvořit akci'));
  const form = el('form');
  const label = el('label', 'Název akce');
  const name = el('input');
  name.required = true;
  name.maxLength = 120;
  label.append(name);
  const similar = el('div');
  const checkLabel = el('label', 'Zkontroloval(a) jsem podobné akce a chci založit novou.');
  const check = el('input');
  check.type = 'checkbox';
  checkLabel.prepend(check, ' ');
  checkLabel.hidden = true;
  const submit = el('button', 'Založit akci');
  submit.type = 'submit';
  const status = el('p');
  status.setAttribute('role', 'status');
  function showSimilar() {
    const term = key(name.value);
    const matches = term.length >= 4 ? events.filter(event => {
      const existing = key(event.name);
      return existing === term || (existing.length >= 4 && (existing.includes(term) || term.includes(existing)));
    }) : [];
    similar.replaceChildren();
    check.checked = false;
    check.required = matches.length > 0;
    checkLabel.hidden = !matches.length;
    if (matches.length) {
      const candidates = el('ul');
      for (const match of matches) {
        const row = el('li');
        row.append(eventLink(match));
        candidates.append(row);
      }
      similar.append(el('p', 'Podobné akce'), candidates);
    }
  }
  name.oninput = showSimilar;
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const result = await liveEventApi.create(name.value);
      location.assign(eventLink(result).href);
    } catch (error) {
      status.textContent = (error as Error).message;
      if (error instanceof LibraryError && error.status === 409) {
        try { events = await liveEventApi.list(); showList(); showSimilar(); }
        catch { /* The original error stays visible. */ }
      }
    } finally { submit.disabled = false; }
  };
  form.append(el('p', 'Před založením zkontrolujte seznam. Pro opakovanou akci použijte její stávající název.'), label, similar, checkLabel, submit, status);
  create.append(form);
  const listing = card();
  listing.append(empty, list, listStatus, create);
  root.replaceChildren(heading, listing);
}

async function showRoom(root: HTMLElement, heading: HTMLElement, id: string) {
  let state = await liveEventApi.state(id);
  let role: Role = 'none';
  let rolePending = false;
  let refreshing = 0;
  let pendingWrites = 0;
  let writes = Promise.resolve();
  let lastRenewed = 0;
  let entry: number | null = null;
  let failedEntry = false;
  let localPart = 0;
  let loadGeneration = 0;
  let performance: PerformanceView | undefined;
  let setPart: ((part: number | null) => void) | undefined;
  let currentTitle = '';
  let chordKey: string | undefined;
  let currentBlocks: string[][] = [];
  let queueRenderKey = '';
  let stopped = false;
  const client = crypto.randomUUID();

  heading.textContent = state.name;
  const status = el('p');
  status.setAttribute('role', 'status');
  const roleText = el('p');
  const connection = el('p');
  connection.setAttribute('role', 'status');
  const roles = el('div');
  roles.className = 'live-controls';
  const controller = button('Přepínající', () => void changeRole('controller'));
  const listener = button('Poslouchající', () => void changeRole('listener'));
  roles.append(controller, listener);

  const queue = el('details');
  queue.className = 'bjb-card live-queue-panel';
  const queueTitle = el('summary', 'Fronta písní');
  const queueList = el('ol');
  queueList.className = 'live-queue';
  const queueEmpty = el('p', 'Fronta je zatím prázdná.');
  let searchReady = false;
  const addSong = button('Přidat píseň', () => {
    catalogue.showModal();
    if (!searchReady) { startSongSearch(); searchReady = true; }
    filter.focus();
  });
  addSong.className = 'live-add-song';
  addSong.setAttribute('aria-haspopup', 'dialog');
  const earlier = button('Předchozí píseň', () => moveSong(-1));
  const later = button('Další píseň', () => moveSong(1));
  const queueNav = el('div');
  queueNav.className = 'live-controls';
  queueNav.append(earlier, later);
  queue.append(queueTitle, addSong, queueEmpty, queueList);
  const queueSection = el('section');
  queueSection.append(queue, queueNav);
  const song = el('article');
  song.className = 'bjb-card live-current-song';
  song.hidden = true;

  const catalogue = el('dialog');
  catalogue.className = 'bjb-card live-song-picker';
  const title = el('h2', 'Vybrat píseň');
  title.id = 'live-song-picker-title';
  catalogue.setAttribute('aria-labelledby', title.id);
  const pickerHeader = el('header');
  const pickerActions = el('div');
  pickerActions.className = 'live-picker-actions';
  let matches: ReturnType<typeof groupSongs> = [];
  const random = button('Náhodně', () => {
    const candidate = matches[Math.floor(Math.random() * matches.length)];
    if (candidate) chooseSongVersion(candidate, entry => void openPreview(entry.id), random);
  });
  random.disabled = true;
  pickerActions.append(random, button('Zavřít výběr', () => catalogue.close()));
  pickerHeader.append(title, pickerActions);
  const filterLabel = el('label', songSearchLabel);
  const filter = el('input');
  filter.type = 'search';
  filterLabel.append(filter);
  const catalogueStatus = el('p');
  catalogueStatus.setAttribute('role', 'status');
  const results = el('ul');
  const preview = el('article');
  catalogue.append(pickerHeader, filterLabel, catalogueStatus, results, preview);
  const actions = el('section');
  actions.className = 'live-room-actions';
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('akce', id);
  actions.append(roles, roleText, status, connection);
  const playing = el('div');
  playing.className = 'live-room-grid';
  playing.append(queueSection, song);
  const sharing = eventShare(url.href);
  document.querySelector('[data-event-share]')?.replaceWith(sharing);
  root.replaceChildren(heading, actions, playing, catalogue);

  function changePart(part: number) {
    if (role === 'none') {
      localPart = part;
      showPart();
    } else if (role === 'controller' && entry !== null) send({ action: 'part', entry, part });
  }

  function navigation(part: number): PerformanceNavigation {
    if (role === 'listener' || !setPart) return { part, chordKey, turn: null };
    const index = state.queue.findIndex(item => item.entry === entry);
    const previous = index > 0 ? state.queue[index - 1] : undefined;
    const next = index >= 0 ? state.queue[index + 1] : undefined;
    return {
      part, chordKey, turn: changePart,
      before: previous ? () => {
        if (pendingWrites) return;
        if (part === TITLE_SLIDE) selectSong(previous, 'end');
        else changePart(TITLE_SLIDE);
      } : undefined,
      after: next ? () => { if (!pendingWrites) selectSong(next, 'title'); } : undefined,
    };
  }

  function showPart() {
    const part = role === 'none' ? localPart : state.part;
    const visiblePart = part === LAST_PART ? currentBlocks.length - 1 : part;
    setPart?.(role === 'none' || visiblePart < 0 ? null : visiblePart);
    performance?.update(currentTitle, currentBlocks, navigation(part));
  }

  async function showEntry(wanted: number | null, localStart = 0) {
    if (entry === wanted && !failedEntry) return;
    const generation = ++loadGeneration;
    failedEntry = false;
    entry = wanted;
    localPart = localStart;
    setPart = undefined;
    song.hidden = wanted === null;
    song.replaceChildren();
    if (wanted === null) {
      performance?.close();
      currentBlocks = [];
      return;
    }
    const current = state.queue.find(item => item.entry === wanted);
    currentTitle = current ? versionedSongTitle(current) : 'Píseň';
    chordKey = state.queue.find(item => item.entry === wanted)?.id;
    currentBlocks = [['Načítám píseň…']];
    showPart();
    song.append(el('p', 'Načítám píseň…'));
    try {
      const record = await liveEventApi.song(id, wanted);
      if (generation !== loadGeneration || stopped) return;
      setPart = showSong(song, record, record.xml, undefined, false, {
        open(name, blocks, trigger) {
          performance = playSong(name, blocks, trigger, navigation(role === 'none' ? localPart : state.part),
            () => { performance = undefined; refreshSongChords(song); });
        },
        changed(name, blocks) {
          currentTitle = name;
          currentBlocks = blocks;
          showPart();
        },
      });
      showPart();
    } catch (error) {
      if (generation !== loadGeneration || stopped) return;
      failedEntry = true;
      performance?.close();
      song.replaceChildren(el('p', (error as Error).message), button('Zkusit znovu', () => void showEntry(wanted, localStart)));
    }
  }

  function selectSong(item: QueueSong, start?: 'title' | 'end') {
    if (role === 'controller') send({ action: 'select', entry: item.entry, start });
    else if (role === 'none') {
      void showEntry(item.entry, start === 'title' ? TITLE_SLIDE : start === 'end' ? LAST_PART : 0);
      renderControls();
    }
  }

  function moveSong(direction: number) {
    const index = state.queue.findIndex(item => item.entry === state.activeEntry);
    const item = state.queue[index + direction];
    if (item) selectSong(item);
  }

  function renderControls() {
    controller.disabled = listener.disabled = rolePending;
    controller.setAttribute('aria-pressed', String(role === 'controller'));
    listener.setAttribute('aria-pressed', String(role === 'listener'));
    roleText.textContent = role === 'controller' ? 'Přepínáte pro ostatní.'
      : role === 'listener' ? state.controlled ? 'Sledujete přepínajícího.' : 'Čekáte na přepínajícího.'
      : state.controlled ? 'Někdo už v akci přepíná. Můžete se připojit jako poslouchající.' : 'Písně si prohlížíte samostatně.';
    queueEmpty.hidden = state.queue.length > 0;
    const caption = state.queue.length ? `Fronta písní (${state.queue.length})` : 'Fronta písní';
    if (queueTitle.textContent !== caption) queueTitle.textContent = caption;
    queueNav.hidden = role !== 'controller';
    const activeIndex = state.queue.findIndex(item => item.entry === state.activeEntry);
    earlier.disabled = pendingWrites > 0 || activeIndex <= 0;
    later.disabled = pendingWrites > 0 || activeIndex >= state.queue.length - 1;
    const selected = role === 'none' ? entry : state.activeEntry;
    const signature = JSON.stringify([role, selected, state.queue]);
    if (signature === queueRenderKey) return;
    queueRenderKey = signature;
    queueList.replaceChildren(...state.queue.map(item => {
      const row = el('li');
      const controls = el('div');
      controls.className = 'live-queue-entry';
      const choice = button(versionedSongTitle(item), () => selectSong(item));
      choice.disabled = role === 'listener';
      if (selected === item.entry) choice.setAttribute('aria-current', 'true');
      const remove = button('×', async () => {
        remove.disabled = true;
        try {
          await liveEventApi.remove(id, item.entry);
          await refresh();
        } catch (error) {
          status.textContent = (error as Error).message;
        } finally { remove.disabled = false; }
      });
      remove.className = 'live-queue-remove';
      remove.setAttribute('aria-label', `Odebrat z fronty: ${item.title}`);
      controls.append(choice, remove);
      row.append(controls);
      return row;
    }));
  }

  function sync() {
    if (pendingWrites === 0) {
      if (role !== 'none' && entry !== state.activeEntry) void showEntry(state.activeEntry);
      else showPart();
    }
    renderControls();
  }

  async function refresh() {
    const request = ++refreshing;
    try {
      const updated = await liveEventApi.state(id);
      if (request !== refreshing || stopped) return;
      state = updated;
      connection.textContent = '';
      sync();
    } catch (error) {
      if (request !== refreshing || stopped) return;
      connection.textContent = (error as Error).message;
      if (error instanceof LibraryError && error.status === 404) {
        stopped = true;
        role = 'none';
        performance?.close();
        catalogue.close();
        sharing.remove();
        root.replaceChildren(heading, connection);
      }
    }
  }

  function send(command: LiveControl) {
    pendingWrites++;
    renderControls();
    writes = writes.then(async () => {
      if (role !== 'controller' || rolePending || stopped) return;
      await liveEventApi.control(id, client, command);
      lastRenewed = Date.now();
    }).catch(error => {
      if (error instanceof LibraryError && error.status === 409) role = 'none';
      status.textContent = (error as Error).message;
      showPart();
    }).finally(() => {
      pendingWrites--;
      if (!pendingWrites && !stopped) void refresh();
    });
  }

  async function changeRole(choice: Exclude<Role, 'none'>) {
    if (rolePending) return;
    rolePending = true;
    renderControls();
    const next = choice === role ? 'none' : choice;
    status.textContent = '';
    try {
      await writes;
      if (next === 'controller') {
        await liveEventApi.control(id, client, { action: 'claim' });
        lastRenewed = Date.now();
      } else if (role === 'controller') {
        await liveEventApi.control(id, client, { action: 'release' });
      }
      if (next === 'none') localPart = state.part;
      role = next;
      showPart();
      await refresh();
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally {
      rolePending = false;
      renderControls();
    }
  }

  let previewRequest = 0;
  async function openPreview(songId: string) {
    const request = ++previewRequest;
    preview.replaceChildren(el('p', 'Načítám píseň…'));
    try {
      const record = await songbookApi.song(songId);
      if (request === previewRequest) {
        showSong(preview, record, record.xml, undefined, true, false);
        preview.prepend(addToQueue(songId, preview.querySelector('h2')?.textContent || record.title));
      }
    } catch (error) {
      if (request === previewRequest) preview.replaceChildren(el('p', (error as Error).message));
    }
  }

  function addToQueue(songId: string, title: string) {
    const add = button('Přidat do fronty', async () => {
      if (add.disabled) return;
      add.disabled = true;
      try {
        await liveEventApi.enqueue(id, songId);
        status.textContent = `Do fronty přidáno: ${title}`;
        catalogue.close();
        preview.replaceChildren();
        await refresh();
      } catch (error) { catalogueStatus.textContent = (error as Error).message; }
      finally { add.disabled = false; }
    });
    add.setAttribute('aria-label', `Přidat do fronty: ${title}`);
    return add;
  }

  function startSongSearch() {
    bindSongSearch(filter, songbookApi.list, (entries, loading) => {
      matches = groupSongs(entries);
      random.disabled = loading || !matches.length;
      catalogueStatus.textContent = loading ? 'Hledám…' : entries.length ? '' : 'Žádné písně.';
      results.replaceChildren(...songVersionRows(entries, item => void openPreview(item.id)));
    }, error => { catalogueStatus.textContent = (error as Error).message; });
  }

  async function poll() {
    if (stopped) return;
    if (role === 'controller' && !rolePending && !pendingWrites && Date.now() - lastRenewed >= 6000) {
      send({ action: 'renew' });
    } else await refresh();
    if (!stopped) setTimeout(() => void poll(), 1000);
  }

  window.addEventListener('pagehide', () => {
    stopped = true;
    if (role === 'controller') void liveEventApi.control(id, client, { action: 'release' }).catch(() => {});
  }, { once: true });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  sync();
  setTimeout(() => void poll(), 1000);
}

export async function showLiveEvents(root: HTMLElement, id: string, heading: HTMLElement) {
  root.classList.add('live-events');
  if (!id) await showEventList(root, heading);
  else {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Odkaz na akci není platný.');
    await showRoom(root, heading, id.toLowerCase());
  }
}
