/// <reference types="vite/client" />

export type SongEntry = { id: string; title: string; revision: number; excerpt?: string;
  familyId?: string; familyTitle?: string; versionLabel?: string; versionHint?: string };
export type StoredSong = SongEntry & { xml: string };
export type LiveEvent = { id: string; name: string };
export type QueueSong = SongEntry & { entry: number };
export type LiveEventState = LiveEvent & { queue: QueueSong[]; activeEntry: number | null; part: number; controlled: boolean };
export type LiveControl = { action: 'claim' | 'renew' | 'release' }
  | { action: 'select'; entry: number; start?: 'title' | 'end' }
  | { action: 'part'; entry: number; part: number };
export type Account = { username: string; role: 'leader' | 'member' | 'desktop' };
export type Band = { id: string; name: string };
export const defaultBand: Band = { id: 'default', name: 'Výchozí kapela' };
export const bandArrangement = (id: string) => id === 'default' ? 'default' : 'band:' + id;
export type PlaylistItem = { id: string; revision: number; arrangement: string };
export type Playlist = {
  id: string; sunday: string; version: number; sourceDraft: number | null; bandName?: string; eventName?: string | null;
  items: (PlaylistItem & { title: string; xml: string })[];
};
export type PlaylistPosition = { position: number; part: number };
type PlaylistPlaybackCommand = { action: 'claim' | 'renew' | 'release' }
  | ({ action: 'position' } & PlaylistPosition);
export type ReviewChange = {
  position: number; title: string; revision: number; late: boolean; orderBefore: string; orderAfter: string;
  titleBefore: string; titleAfter: string;
  text: { language: string; section: string; before: string | null; after: string | null }[];
  warnings: string[]; blockers: string[];
};
export type PlaylistReviews = { version: number; late: boolean; items: ReviewChange[] };
export type Decision = 'text' | 'all' | 'keep';

const isLocal = ['127.0.0.1', 'localhost'].includes(location.hostname);
const configuredApi = import.meta.env.VITE_SONG_API_URL?.trim() || (isLocal ? 'http://127.0.0.1:8765' : location.origin);
export const apiBase = new URL(configuredApi, location.origin).href.replace(/\/+$/, '');

const pagesSession = 'superpresenter-pages-access:' + apiBase;
let pagesKey: string | null = null;
const usesCrossOriginApi = new URL(apiBase).origin !== location.origin;
if (usesCrossOriginApi) {
  const invite = new URLSearchParams(location.hash.slice(1)).get('access');
  if (invite !== null) {
    history.replaceState(null, '', location.pathname + location.search);
    if (/^[A-Za-z0-9_-]{32,128}$/.test(invite)) pagesKey = invite;
  }
  try {
    if (invite !== null) {
      if (pagesKey) sessionStorage.setItem(pagesSession, pagesKey);
      else sessionStorage.removeItem(pagesSession);
    } else pagesKey = sessionStorage.getItem(pagesSession);
  } catch { /* The invitation still works for the open page. */ }
}

export class LibraryError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function request<T>(path: string, method = 'GET', body?: unknown, keepalive = false): Promise<T> {
    const reading = path.startsWith('/songbook/');
    let response: Response;
    try {
      response = await fetch(apiBase + '/api' + path, {
        method, keepalive, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        headers: {
          [reading ? 'X-Song-Reader' : 'X-Song-Editor']: '1',
          ...(pagesKey ? { 'X-Song-Pages-Key': pagesKey } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error(isLocal
        ? 'Místní služba je nedostupná. Spusťte python -m superpresenter.song_service serve --local-editor.'
        : 'Služba knihovny je nedostupná. Zkontrolujte připojení a zkuste akci znovu.');
    }
    if (!response.ok) {
      const details: { error?: string } = await response.json().catch(() => ({}));
      if (response.status === 401 && !isLocal && usesCrossOriginApi) {
        throw new LibraryError(401, 'Otevřete platný soukromý odkaz pro přístup k této verzi webu.');
      }
      if ((path.startsWith('/songbook/events') || path.includes('/playback/'))
          && [404, 409, 422].includes(response.status) && details.error) {
        throw new LibraryError(response.status, details.error);
      }
      const message = {
        401: reading && !isLocal ? 'Přístup ověřuje sborový web. Otevřete odkaz ze stránky, ke které máte přístup.' : isLocal
          ? 'Pro místní editor spusťte službu s volbou --local-editor.'
          : 'Přístup k editoru ověřuje církevní web. Otevřete editor ze stránky, ke které máte přístup.',
        403: 'K této akci nemáte oprávnění.',
        404: path === '/playlists/move' ? 'Přesun playlistů vyžaduje novější verzi služby. Aktualizujte a restartujte ji.'
          : path === '/playlists/events' ? 'Služba zatím neposkytuje seznam mimonedělních akcí.'
          : path === '/songbook/playlists/upcoming' ? 'Zatím není potvrzený playlist na dnešek ani na další termín.'
          : path.startsWith('/playlists') || path.startsWith('/songbook/playlists/') ? 'Playlist není dostupný.'
          : path === '/me' ? 'Adresa služby knihovny zatím není zapojená.' : 'Píseň už v knihovně není dostupná.',
        409: path.startsWith('/playlists')
          ? 'Playlist nebo navrhovaná revize se mezitím změnily. Načtěte neděli znovu.'
          : 'V knihovně je novější revize. Koncept je stále otevřený. Stáhněte jej jako XML nebo otevřete aktuální revizi v knihovně.',
        413: 'Píseň je pro uložení příliš velká.',
        422: details.error ?? 'Zkontrolujte výběry řádků.',
        503: path.endsWith('/reviews') && details.error?.includes('tzdata')
          ? 'V prostředí služby chybí časová data. Nainstalujte tzdata.' : 'Služba knihovny je dočasně nedostupná.',
      }[response.status] ?? 'Služba knihovny žádost nedokončila.';
      throw new LibraryError(response.status, message);
    }
    return response.json();
}

function songQuery(term: string) {
  return term ? '?' + new URLSearchParams({ q: term }) : '';
}

export const songbookApi = {
  list: (term = '') => request<SongEntry[]>('/songbook/songs' + songQuery(term)),
  song: (id: string) => request<StoredSong>('/songbook/songs/' + encodeURIComponent(id)),
  playlist: (id: string) => request<Playlist>('/songbook/playlists/' + encodeURIComponent(id)),
  schedule: (band: string) => request<{ today: string; events: string[]; eventNames?: Record<string, string> }>(
    '/songbook/playlists/upcoming?' + new URLSearchParams({ band, view: 'schedule' }),
  ),
  async upcoming(band: string, sunday?: string) {
    const query = new URLSearchParams({ band });
    if (sunday) query.set('sunday', sunday);
    try { return await request<Playlist>('/songbook/playlists/upcoming?' + query); }
    catch (error) {
      if (error instanceof LibraryError && error.status === 404) return undefined;
      throw error;
    }
  },
};

export function playlistPlaybackApi(playlist: Playlist) {
  const path = '/songbook/playlists/' + encodeURIComponent(playlist.id) + '/playback/' + playlist.version;
  return {
    state: () => request<PlaylistPosition & { controlled: boolean }>(path),
    control: (client: string, command: PlaylistPlaybackCommand) =>
      request<{ ok: boolean }>(path, 'POST', { ...command, client }, command.action === 'release'),
  };
}

const eventsPath = '/songbook/events';
export const liveEventApi = {
  list: () => request<LiveEvent[]>(eventsPath),
  create: (name: string) => request<LiveEvent>(eventsPath, 'POST', { name }),
  deleteEvent: (id: string) => request<{ ok: boolean }>(eventsPath + '/' + id + '/delete', 'POST', {}),
  state: (id: string) => request<LiveEventState>(eventsPath + '/' + id),
  enqueue: (id: string, song: string) => request<{ entry: number }>(eventsPath + '/' + id + '/queue', 'POST', { song }),
  remove: (id: string, entry: number) => request<{ ok: boolean }>(eventsPath + '/' + id + '/queue/remove', 'POST', { entry }),
  song: (id: string, entry: number) => request<StoredSong>(eventsPath + '/' + id + '/songs/' + entry),
  control: (id: string, client: string, command: LiveControl) =>
    request<{ ok: boolean }>(eventsPath + '/' + id + '/control', 'POST', { ...command, client }, command.action === 'release'),
};

export function playlistLink() {
  const link = new URL(import.meta.env.VITE_SONGBOOK_URL || './songbook.html', location.href);
  link.searchParams.set('playlist', 'nejblizsi');
  return link.href;
}

export type PlaylistSlot = [id: string, draftVersion: number, confirmedVersion: number] | null;
export type PlaylistMove = 'move' | 'swap' | 'replace';
export type PlaylistEvent = { date: string; name: string | null };

export class LibraryApi {
  private request = request;

  me() { return this.request<Account>('/me'); }
  async bands() {
    try { return await this.request<Band[]>('/bands'); }
    catch (error) {
      if (error instanceof LibraryError && error.status === 404) return [defaultBand];
      throw error;
    }
  }
  saveBand(name: string, id?: string) {
    return this.request<Band>(id ? '/bands/' + encodeURIComponent(id) : '/bands', id ? 'PUT' : 'POST', { name });
  }
  list(term = '') { return this.request<SongEntry[]>('/songs' + songQuery(term)); }
  song(id: string) { return this.request<StoredSong>('/songs/' + encodeURIComponent(id)); }
  save(id: string, xml: string, expectedRevision: number) {
    return this.request<StoredSong>('/songs/' + encodeURIComponent(id), 'PUT', { xml, expectedRevision });
  }
  async playlist(sunday: string, draft = false, band = 'default') {
    try { return await this.request<Playlist>('/playlists?' + new URLSearchParams({ sunday, band, state: draft ? 'draft' : 'confirmed' })); }
    catch (error) {
      if (error instanceof LibraryError && error.status === 404) return undefined;
      throw error;
    }
  }
  async events(band: string) {
    try {
      const events = await this.request<(PlaylistEvent | string)[]>('/playlists/events?' + new URLSearchParams({ band, view: 'details' }));
      return events.map(event => typeof event === 'string' ? { date: event, name: null } : event);
    }
    catch (error) {
      if (error instanceof LibraryError && error.status === 404) return undefined;
      throw error;
    }
  }
  saveEvent(date: string, name: string) {
    return this.request<PlaylistEvent>('/playlists/events', 'PUT', { date, name });
  }
  savePlaylist(sunday: string, expectedVersion: number, items: PlaylistItem[], band = 'default',
    expectedPlaylistId?: string | null, expectedConfirmedVersion?: number, previousPositions?: number[]) {
    return this.request<Playlist>('/playlists/draft', 'PUT', {
      sunday, band, expectedVersion, expectedPlaylistId, expectedConfirmedVersion, previousPositions,
      items: items.map(({ id, revision, arrangement }) => ({ id, revision, arrangement })),
    });
  }
  movePlaylist(source: string, target: string, mode: PlaylistMove, expectedSource: PlaylistSlot, expectedTarget: PlaylistSlot) {
    return this.request<{ sunday: string }>('/playlists/move', 'POST', { source, target, mode, expectedSource, expectedTarget });
  }
  confirmPlaylist(id: string, expectedVersion: number, expectedConfirmedVersion: number, expectedSunday: string) {
    return this.request<Playlist>(`/playlists/${id}/confirm`, 'POST', { expectedVersion, expectedConfirmedVersion, expectedSunday });
  }
  reviews(id: string) { return this.request<PlaylistReviews>(`/playlists/${id}/reviews`); }
  decide(id: string, expectedVersion: number, change: ReviewChange, decision: Decision, checkedLines: boolean, expectedSunday: string) {
    return this.request<Playlist>(`/playlists/${id}/reviews`, 'POST', {
      expectedVersion, expectedSunday, position: change.position, revision: change.revision, decision, checkedLines,
    });
  }
}
