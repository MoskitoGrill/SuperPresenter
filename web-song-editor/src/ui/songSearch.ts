import type { SongEntry } from '../io/libraryApi';

export const songSearchLabel = 'Hledat podle názvu nebo textu písně';

export function withSongExcerpt(button: HTMLButtonElement, entry: SongEntry) {
  if (!entry.excerpt) return button;
  const snippet = document.createElement('span');
  snippet.className = 'song-search-excerpt';
  snippet.id = 'song-search-excerpt-' + entry.id;
  snippet.textContent = entry.excerpt;
  button.setAttribute('aria-label', button.textContent ?? '');
  button.setAttribute('aria-describedby', snippet.id);
  button.append(snippet);
  return button;
}

export function bindSongSearch(
  input: HTMLInputElement,
  search: (term: string) => Promise<SongEntry[]>,
  render: (entries: SongEntry[], loading: boolean) => void,
  failed: (error: unknown) => void,
) {
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;
  function update(delay: number) {
    clearTimeout(timer);
    const request = ++generation;
    const term = input.value.trim();
    const isCurrent = () => input.isConnected && request === generation;
    render([], true);
    timer = setTimeout(async () => {
      if (!isCurrent()) return;
      try {
        const entries = await search(term);
        if (isCurrent()) render(entries, false);
      } catch (error) {
        if (isCurrent()) failed(error);
      }
    }, delay);
  }
  input.addEventListener('input', () => update(200));
  update(0);
}
