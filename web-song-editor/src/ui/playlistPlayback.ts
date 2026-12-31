import { LibraryError, playlistPlaybackApi, type Playlist, type PlaylistPosition } from '../io/libraryApi';

type Role = 'controller' | 'listener' | 'none';

export function playlistPlayback(
  playlist: Playlist,
  getPosition: () => PlaylistPosition,
  applyPosition: (position: PlaylistPosition) => void,
  onRoleChange: () => void,
) {
  const api = playlistPlaybackApi(playlist);
  const client = crypto.randomUUID();
  const element = document.createElement('div');
  element.className = 'live-controls playlist-playback-controls';
  const controller = document.createElement('button');
  const listener = document.createElement('button');
  const status = document.createElement('p');
  controller.type = listener.type = 'button';
  controller.textContent = 'Přepínající';
  listener.textContent = 'Poslouchající';
  status.setAttribute('role', 'status');
  element.append(controller, listener, status);
  let role: Role = 'none';
  let pending = false;
  let stopped = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout>;
  let writes = Promise.resolve();

  function render() {
    controller.disabled = listener.disabled = pending;
    controller.setAttribute('aria-pressed', String(role === 'controller'));
    listener.setAttribute('aria-pressed', String(role === 'listener'));
    onRoleChange();
  }

  function report(error: unknown) {
    status.textContent = (error as Error).message;
    if (error instanceof LibraryError && error.status === 409) {
      role = 'none';
      render();
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener('pagehide', stop);
    const controlled = role === 'controller';
    role = 'none';
    if (controlled) void api.control(client, { action: 'release' }).catch(() => {});
  }

  function publish() {
    if (role !== 'controller') return;
    const position = getPosition();
    writes = writes.then(async () => {
      if (stopped || role !== 'controller') return;
      try {
        await api.control(client, { action: 'position', ...position });
        if (!pending) status.textContent = '';
      } catch (error) { if (!stopped) report(error); }
    });
  }

  async function poll() {
    const current = role;
    const request = generation;
    const active = () => !stopped && !pending && role === current && generation === request;
    try {
      if (current === 'controller') {
        await writes;
        if (active()) await api.control(client, { action: 'renew' });
      } else if (current === 'listener') {
        const state = await api.state();
        if (active()) {
          applyPosition(state);
          status.textContent = state.controlled ? '' : 'Čekám na přepínajícího.';
        }
      }
    } catch (error) {
      if (active()) report(error);
    } finally {
      if (active() && role !== 'none') {
        timer = setTimeout(poll, role === 'controller' ? 5000 : 800);
      }
    }
  }

  async function change(choice: Exclude<Role, 'none'>) {
    if (pending || stopped) return;
    const next = role === choice ? 'none' : choice;
    generation++;
    pending = true;
    clearTimeout(timer);
    status.textContent = '';
    render();
    try {
      await writes;
      if (role === 'controller') {
        await api.control(client, { action: 'release' });
        role = 'none';
      }
      if (stopped) return;
      if (next === 'controller') {
        await api.control(client, { action: 'claim' });
        if (stopped) {
          await api.control(client, { action: 'release' });
          return;
        }
      }
      role = next;
      if (role === 'controller') publish();
    } catch (error) { if (!stopped) report(error); }
    finally {
      if (!stopped) {
        pending = false;
        render();
        if (role !== 'none') timer = setTimeout(poll, 0);
      }
    }
  }

  controller.onclick = () => void change('controller');
  listener.onclick = () => void change('listener');
  controller.setAttribute('aria-pressed', 'false');
  listener.setAttribute('aria-pressed', 'false');
  window.addEventListener('pagehide', stop);
  return { element, publish, stop, following: () => role === 'listener', shared: () => role !== 'none' };
}
