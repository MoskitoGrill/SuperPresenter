import { defaultBand, LibraryError, type Band, type Decision, type LibraryApi, type Playlist, type PlaylistEvent, type PlaylistItem, type PlaylistMove, type PlaylistReviews, type PlaylistSlot, type ReviewChange, type StoredSong } from '../io/libraryApi';
import { adjacentDates, dateLabel, dateValue, isSunday, shiftDate } from './playlistDates';
import { bindSongSearch, songSearchLabel } from './songSearch';
import { songVersionRows, versionedSongTitle } from './songVersions';
import { templateFileTypes } from '../io/files';

export type SundayEdit = {
  date: string; version: number; position: number | null; band: Band;
  playlistId?: string | null; confirmedVersion?: number; arrangement?: string; resumed?: boolean;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function upcomingSunday() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Prague', year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date());
  const part = (name: string) => Number(parts.find(item => item.type === name)?.value);
  const date = new Date(Date.UTC(part('year'), part('month') - 1, part('day')));
  date.setUTCDate(date.getUTCDate() + (7 - date.getUTCDay()) % 7);
  return date.toISOString().slice(0, 10);
}

function playlistSlot(draft?: Playlist, confirmed?: Playlist): PlaylistSlot {
  const id = (draft ?? confirmed)?.id;
  return id ? [id, draft?.version ?? 0, confirmed?.version ?? 0] : null;
}

export class SundayPlanner {
  date = upcomingSunday();
  private bands = [defaultBand];
  private events: PlaylistEvent[] = [];
  private eventsUnavailable = false;
  private pickingEvent = false;
  private eventDate = '';
  private eventName = '';
  private pickingMove = false;
  private moveDate = '';
  private moveTarget?: { slot: PlaylistSlot; occupied: boolean };
  choosing = false;
  private draft?: Playlist;
  private confirmed?: Playlist;
  private reviews?: PlaylistReviews;
  private root?: HTMLElement;
  private message = '';
  private attached = false;
  private busy = false;

  constructor(
    private api: LibraryApi,
    private edit: (record: StoredSong | undefined, context: SundayEdit, template?: File) => void,
    private error: (error: unknown) => string,
  ) {}

  mount(root: HTMLElement) {
    this.root = root;
    this.draft = this.confirmed = this.reviews = undefined;
    const success = this.attached ? 'Playlist uložen a potvrzen.' : '';
    this.attached = false;
    void this.run(() => this.reload(), success);
  }

  async loadBands() {
    this.bands = await this.api.bands();
  }

  bandName(arrangement: string) {
    return this.bands.find(band => 'band:' + band.id === arrangement)?.name;
  }

  async attach(context: SundayEdit, item: PlaylistItem, addNext: boolean) {
    const draft = await this.api.playlist(context.date, true, context.band.id);
    const resumedAppend = context.resumed && context.position === null;
    const wrongPlaylist = resumedAppend
      ? !!context.playlistId && draft?.id !== context.playlistId
      : context.playlistId !== undefined && (draft?.id ?? null) !== context.playlistId;
    if (wrongPlaylist || (!resumedAppend && (draft?.version ?? 0) !== context.version)) {
      throw new LibraryError(409, 'Píseň je uložena v knihovně. Playlist se mezitím změnil. Vraťte se k playlistu a vyberte píseň znovu.');
    }
    const items: PlaylistItem[] = [...(draft?.items ?? [])];
    if (context.position === null) items.push(item);
    else items[context.position] = item;
    const confirmedVersion = (resumedAppend ? undefined : context.confirmedVersion)
      ?? (await this.api.playlist(context.date, false, context.band.id))?.version ?? 0;
    const published = await this.api.savePlaylist(context.date, draft?.version ?? 0, items, context.band.id,
      draft?.id ?? null, confirmedVersion);
    if (published.sourceDraft == null) {
      throw new Error('Změna je uložená v návrhu. Potvrďte playlist ručně a pro automatické potvrzení aktualizujte a restartujte službu.');
    }
    this.date = context.date;
    this.choosing = addNext;
    this.attached = true;
  }

  private async reload() {
    const [draft, confirmed, events] = await Promise.all([
      this.api.playlist(this.date, true), this.api.playlist(this.date), this.api.events(defaultBand.id),
    ]);
    const reviews = confirmed ? await this.api.reviews(confirmed.id) : undefined;
    if (confirmed && reviews && confirmed.version !== reviews.version) {
      throw new LibraryError(409, 'Playlist se mezitím změnil. Načtěte neděli znovu.');
    }
    this.draft = draft; this.confirmed = confirmed; this.reviews = reviews;
    this.eventsUnavailable = events === undefined;
    this.events = events ?? [];
  }

  private async run(action: () => Promise<void>, success = '') {
    if (this.busy) return;
    this.busy = true; this.message = 'Načítám…'; this.render();
    try { await action(); this.message = success; }
    catch (error) { this.message = this.error(error); }
    finally { this.busy = false; this.render(); }
  }

  private button(text: string, action: () => void, disabled = false) {
    const button = el('button', text);
    button.type = 'button'; button.disabled = this.busy || disabled; button.onclick = action;
    return button;
  }

  private choose(id: string | undefined, position: number | null, template?: File) {
    const context = {
      date: this.date, version: this.draft?.version ?? 0, position, band: defaultBand,
      playlistId: this.draft?.id ?? null, confirmedVersion: this.confirmed?.version ?? 0,
      arrangement: position === null ? undefined : this.draft?.items[position]?.arrangement,
    };
    if (!id) {
      this.edit(undefined, context, template);
      return;
    }
    void this.run(async () => {
      const record = await this.api.song(id);
      if (this.root?.isConnected) this.edit(record, context);
    });
  }

  private modify(position: number, delta?: number) {
    if (this.busy) return;
    const draft = this.draft!;
    const confirmedVersion = this.confirmed?.version ?? 0;
    const positions = draft.items.map((_, index) => index);
    positions.splice(position, 1);
    if (delta !== undefined) positions.splice(position + delta, 0, position);
    const items = positions.map(index => draft.items[index]);
    this.draft = { ...draft, items };
    void this.run(async () => {
      let published: Playlist;
      try {
        published = await this.api.savePlaylist(this.date, draft.version,
          items, defaultBand.id, draft.id, confirmedVersion, positions);
      } catch (error) {
        this.draft = draft;
        throw error;
      }
      if (published.sourceDraft == null) {
        this.draft = published;
        throw new Error('Změna je uložená v návrhu. Potvrďte playlist ručně a pro automatické potvrzení aktualizujte a restartujte službu.');
      }
      this.draft = { ...draft, version: published.sourceDraft, items };
      this.confirmed = published;
      this.reviews = undefined;
      const reviews = await this.api.reviews(published.id);
      if (reviews.version === published.version) this.reviews = reviews;
      else await this.reload();
    }, 'Playlist uložen a potvrzen.');
  }

  private renderReview(change: ReviewChange, confirmed: Playlist, version: number) {
    const details = el('details');
    details.append(el('summary', `${change.position + 1}. ${change.title} · revize ${change.revision}`));
    if (change.titleBefore !== change.titleAfter) details.append(
      el('p', `Název písně: ${change.titleBefore} → ${change.titleAfter}`),
    );
    for (const text of change.text) {
      details.append(el('h3', `${text.language} · ${text.section}`),
        el('pre', `Potvrzený text\n${text.before ?? 'Část chybí'}\n\nNavržený text\n${text.after ?? 'Část chybí'}`));
    }
    if (change.orderBefore !== change.orderAfter) details.append(
      el('h3', 'Pořadí přehrávání'), el('pre', `Potvrzené\n${change.orderBefore}\n\nNavržené\n${change.orderAfter}`),
    );
    for (const warning of [...change.blockers, ...change.warnings]) {
      const line = el('p', warning); line.className = 'diagnostic'; details.append(line);
    }
    const field = el('fieldset'); field.append(el('legend', 'Schválení změny'));
    let decision: Decision = 'text';
    const reviewed = el('input'); reviewed.type = 'checkbox';
    const checkedLabel = el('label', 'Překontroloval(a) jsem označené výběry řádků'); checkedLabel.append(reviewed);
    const submit = this.button('Potvrdit rozhodnutí', () => void this.run(async () => {
      await this.api.decide(confirmed.id, version, change, decision, reviewed.checked, this.date);
      await this.reload();
    }, 'Rozhodnutí uloženo.'));
    const update = () => {
      checkedLabel.hidden = decision !== 'text' || !change.warnings.length || !!change.blockers.length;
      submit.disabled = this.busy || decision === 'text' && (!!change.blockers.length || (!!change.warnings.length && !reviewed.checked));
    };
    const options: [Decision, string][] = [
      ['text', 'Přijmout jen změny textu'], ['all', 'Přijmout celou změnu'], ['keep', 'Ponechat připravenou verzi'],
    ];
    for (const [value, text] of options) {
      const label = el('label', text), radio = el('input');
      radio.type = 'radio'; radio.name = `review-${change.position}`; radio.checked = value === decision;
      radio.disabled = this.busy; radio.onchange = () => { decision = value; update(); };
      label.append(radio); field.append(label);
    }
    reviewed.onchange = update; field.append(checkedLabel, submit); update();
    details.append(field);
    return details;
  }

  private resetDate(date: string) {
    this.date = date;
    this.pickingEvent = false;
    this.pickingMove = false;
    this.moveDate = '';
    this.moveTarget = undefined;
    this.choosing = false;
    this.draft = this.confirmed = this.reviews = undefined;
  }

  private selectDate(date: string) {
    this.resetDate(date);
    void this.run(() => this.reload());
  }

  private dateControls() {
    const controls = el('div');
    controls.className = 'sunday-date-controls';
    const { previous, next, previousTitle, nextTitle } = adjacentDates(this.date, this.events.map(event => event.date));
    const selected = el('time', dateLabel.format(dateValue(this.date)));
    selected.dateTime = this.date;
    selected.setAttribute('aria-live', 'polite');
    const previousButton = this.button('‹', () => this.selectDate(previous));
    const nextButton = this.button('›', () => this.selectDate(next));
    previousButton.setAttribute('aria-label', previousTitle);
    nextButton.setAttribute('aria-label', nextTitle);
    previousButton.title = previousTitle;
    nextButton.title = nextTitle;
    const stepper = el('div');
    stepper.className = 'sunday-stepper';
    stepper.append(previousButton, selected, nextButton);
    const events = this.button('Mimonedělní akce', () => {
      this.pickingEvent = !this.pickingEvent;
      this.pickingMove = false;
      this.choosing = false;
      this.eventDate = isSunday(this.date) ? '' : this.date;
      this.eventName = this.events.find(event => event.date === this.eventDate)?.name ?? '';
      this.render();
      if (this.pickingEvent) this.root?.querySelector<HTMLInputElement>('.sunday-event-form input[type=date]')?.focus({ preventScroll: true });
    });
    events.setAttribute('aria-expanded', String(this.pickingEvent));
    controls.append(stepper, events);
    const name = this.events.find(event => event.date === this.date)?.name;
    if (name) {
      const eventTitle = el('strong', name);
      eventTitle.className = 'sunday-event-name';
      controls.append(eventTitle);
    }
    if (this.pickingEvent) controls.append(this.eventForm());
    return controls;
  }

  private eventForm() {
    const form = el('form');
    form.className = 'sunday-event-form';
    const dateLabel = el('label', 'Datum mimonedělní akce');
    const date = el('input');
    date.type = 'date'; date.required = true; date.disabled = this.busy;
    date.value = this.eventDate;
    const nameLabel = el('label', 'Název akce');
    const name = el('input');
    name.type = 'text'; name.required = true; name.maxLength = 120; name.disabled = this.busy;
    name.value = this.eventName;
    date.oninput = () => {
      const previousName = this.events.find(event => event.date === this.eventDate)?.name;
      this.eventDate = date.value;
      date.setCustomValidity(isSunday(date.value) ? 'Pro neděli použijte týdenní přepínač.' : '');
      const existing = this.events.find(event => event.date === date.value)?.name;
      if (existing) name.value = this.eventName = existing;
      else if (previousName === name.value) name.value = this.eventName = '';
    };
    name.oninput = () => { this.eventName = name.value; name.setCustomValidity(''); };
    const save = el('button', 'Uložit akci');
    save.type = 'submit'; save.disabled = this.busy;
    form.onsubmit = event => {
      event.preventDefault();
      if (!name.value.trim()) {
        name.setCustomValidity('Zadejte název akce.');
        name.reportValidity();
        return;
      }
      void this.run(async () => {
        const saved = await this.api.saveEvent(date.value, name.value);
        this.resetDate(saved.date);
        await this.reload();
      }, 'Akce byla uložena.');
    };
    dateLabel.append(date);
    nameLabel.append(name);
    form.append(dateLabel, nameLabel, save);
    return form;
  }

  private checkMoveDate(date: string) {
    this.moveDate = date;
    this.moveTarget = undefined;
    void this.run(async () => {
      const [draft, confirmed] = await Promise.all([
        this.api.playlist(date, true), this.api.playlist(date),
      ]);
      if (draft && confirmed && draft.id !== confirmed.id) {
        throw new LibraryError(409, 'Cílový playlist se mezitím změnil. Zkuste termín načíst znovu.');
      }
      this.moveTarget = { slot: playlistSlot(draft, confirmed), occupied: !!(confirmed || draft?.items.length) };
    });
  }

  private moveControls() {
    const controls = el('div');
    controls.className = 'sunday-move';
    const toggle = this.button('Přesunout na jinou neděli', () => {
      this.pickingMove = !this.pickingMove;
      this.pickingEvent = false;
      if (this.pickingMove) this.checkMoveDate(shiftDate(this.date, 7 - dateValue(this.date).getUTCDay()));
      else {
        this.moveDate = '';
        this.moveTarget = undefined;
        this.render();
      }
    });
    toggle.setAttribute('aria-expanded', String(this.pickingMove));
    controls.append(toggle);
    if (!this.pickingMove) return controls;

    const step = (days: number) => {
      const nearby = shiftDate(this.moveDate, days);
      this.checkMoveDate(nearby === this.date ? shiftDate(nearby, days) : nearby);
    };
    const previous = this.button('‹', () => step(-7));
    const next = this.button('›', () => step(7));
    previous.setAttribute('aria-label', 'Předchozí cílová neděle');
    next.setAttribute('aria-label', 'Další cílová neděle');
    const selected = el('time', dateLabel.format(dateValue(this.moveDate)));
    selected.dateTime = this.moveDate;
    selected.setAttribute('aria-live', 'polite');
    const picker = el('div');
    picker.className = 'sunday-stepper sunday-move-picker';
    picker.setAttribute('role', 'group');
    picker.setAttribute('aria-label', 'Cílová neděle');
    picker.append(previous, selected, next);
    controls.append(picker);
    const target = this.moveTarget;
    if (!target) return controls;

    const apply = (mode: PlaylistMove) => {
      if (mode === 'replace' && !confirm('Smazat playlist cílové neděle včetně jeho potvrzené verze a nahradit ho tímto playlistem?')) return;
      void this.run(async () => {
        await this.api.movePlaylist(this.date, this.moveDate, mode, playlistSlot(this.draft, this.confirmed), target.slot);
        this.date = this.moveDate;
        this.moveDate = '';
        this.moveTarget = undefined;
        this.pickingMove = this.choosing = false;
        this.draft = this.confirmed = this.reviews = undefined;
        await this.reload();
      }, mode === 'swap' ? 'Playlisty byly prohozeny.' : 'Playlist byl přesunut.');
    };
    if (target.occupied) {
      controls.append(el('p', 'Na cílovou neděli už je připravený playlist.'),
        this.button('Prohodit playlisty', () => apply('swap')),
        this.button('Nahradit cílový playlist', () => apply('replace')));
    } else controls.append(this.button('Přesunout playlist', () => apply('move')));
    return controls;
  }

  private render() {
    const root = this.root;
    if (!root?.isConnected) return;
    root.replaceChildren();
    const status = el('p', this.message); status.setAttribute('role', 'status');
    root.append(this.dateControls());
    if (this.confirmed || this.draft?.items.length) root.append(this.moveControls());
    root.append(status);
    if (this.eventsUnavailable) root.append(el('p', 'Seznam mimonedělních akcí vyžaduje novější verzi služby. Restartujte místní službu z aktualizovaného projektu a načtěte stránku znovu.'));
    const draft = this.draft;
    root.append(el('h2', 'Playlist'));
    if (!draft?.items.length) root.append(el('p', 'Zatím bez písní.'));
    const rows = el('ol');
    rows.className = 'sunday-song-list';
    draft?.items.forEach((item, index) => {
      const row = el('li');
      row.append(this.button(versionedSongTitle(item), () => this.choose(item.id, index)),
        this.button('Nahoru', () => this.modify(index, -1), index === 0),
        this.button('Dolů', () => this.modify(index, 1), index === draft.items.length - 1),
        this.button('Odebrat', () => this.modify(index)));
      rows.append(row);
    });
    const actions = el('div');
    actions.className = 'sunday-song-actions';
    const add = this.button('Přidat píseň', () => {
      this.choosing = !this.choosing;
      this.pickingEvent = this.pickingMove = false;
      this.render();
    });
    add.setAttribute('aria-expanded', String(this.choosing));
    actions.append(add);
    if (draft?.items.length) root.append(rows);
    root.append(actions);
    if (draft && (draft.items.length || this.confirmed)) {
      const approve = this.button('Potvrdit playlist', () => {
        const prompt = this.confirmed && this.confirmed.sourceDraft !== draft.version
          ? 'Nahradit potvrzený playlist upraveným seznamem' : 'Potvrdit připravený seznam';
        if (!confirm(`${prompt} na ${dateLabel.format(dateValue(this.date))}?`)) return;
        void this.run(async () => {
          await this.api.confirmPlaylist(draft.id, draft.version, this.confirmed?.version ?? 0, this.date);
          await this.reload();
        }, 'Playlist potvrzen.');
      });
      approve.className = 'sunday-confirm';
      actions.append(approve);
    }
    if (this.choosing && !this.busy) this.renderPicker(root);
    const confirmed = this.confirmed;
    if (confirmed) {
      if (this.reviews?.items.length) {
        const { version, items } = this.reviews;
        for (const late of [true, false]) {
          const changes = items.filter(change => change.late === late);
          if (!changes.length) continue;
          const lateHeading = isSunday(this.date) ? 'Změny po sobotním termínu' : 'Změny po termínu akce';
          root.append(el('h2', late ? lateHeading : 'Změny ke schválení'));
          root.append(...changes.map(change => this.renderReview(change, confirmed, version)));
        }
      }
    }
  }

  private renderPicker(root: HTMLElement) {
    const picker = el('section');
    picker.append(el('h2', 'Vybrat píseň'));
    const label = el('label', songSearchLabel), search = el('input');
    search.type = 'search'; label.append(search);
    const results = el('ul'); results.className = 'library-results';
    const notice = el('p', 'Načítám knihovnu…'); notice.setAttribute('role', 'status');
    const controls = el('div');
    controls.className = 'sunday-song-actions';
    const template = el('input');
    template.type = 'file';
    template.hidden = true;
    template.accept = templateFileTypes;
    template.setAttribute('aria-label', 'Šablona TXT nebo Word');
    template.onchange = () => {
      const file = template.files?.[0];
      template.value = '';
      if (file) this.choose(undefined, null, file);
    };
    controls.append(this.button('Nová píseň', () => this.choose(undefined, null)),
      this.button('Vložit šablonu', () => template.click()), template);
    picker.append(controls, label, notice, results);
    root.append(picker);
    bindSongSearch(search, term => this.api.list(term), (entries, loading) => {
      notice.textContent = loading ? 'Hledám…' : entries.length ? '' : 'Žádné písně.';
      results.replaceChildren(...songVersionRows(entries, entry => this.choose(entry.id, null)));
    }, error => { notice.textContent = this.error(error); });
    search.focus();
  }
}
