import { chordMarkers, chordVariants, plainLyrics } from '../domain/chords';

const storageKey = 'superpresenter-show-chords';
const choicesBySong = new Map<string, number>();
let showChords = false;
try { showChords = localStorage.getItem(storageKey) === '1'; } catch { /* Optional preference. */ }

export function chordDisplay(changed: () => void, editor = false) {
  const element = document.createElement('div');
  element.className = 'chord-controls';
  const toggleLabel = document.createElement('label');
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggleLabel.append(toggle, ' Akordy');
  const variantLabel = document.createElement('label');
  variantLabel.textContent = 'Varianta akordů';
  const variant = document.createElement('select');
  variantLabel.append(variant);
  if (!editor) element.append(toggleLabel);
  element.append(variantLabel);
  let key = '';
  let count = 0;
  let onTitle = false;

  function refresh() {
    toggle.checked = showChords;
    const selected = choicesBySong.get(key) ?? 0;
    variant.value = String(selected < count ? selected : 0);
    variantLabel.hidden = count < 2 || !(editor || showChords);
    element.hidden = onTitle || count < (editor ? 2 : 1);
  }
  toggle.onchange = () => {
    showChords = toggle.checked;
    try { localStorage.setItem(storageKey, showChords ? '1' : '0'); } catch { /* Keep it for this session. */ }
    refresh();
    changed();
  };
  variant.onchange = () => { choicesBySong.set(key, Number(variant.value)); changed(); };
  return {
    element,
    setSong(texts: string[], id: string) {
      key = id;
      const variants = chordVariants(texts);
      count = variants.length;
      variant.replaceChildren(...variants.map((label, index) => new Option(label, String(index))));
      refresh();
    },
    showTitle(value: boolean) { if (onTitle !== value) { onTitle = value; refresh(); } },
    refresh,
    render(target: HTMLElement, text: string) {
      if (!editor && !showChords) { target.textContent = plainLyrics(text); return; }
      const index = Number(variant.value) || 0;
      const markers = chordMarkers(text);
      const content = document.createDocumentFragment();
      let cursor = 0;
      markers.forEach((marker, i) => {
        content.append(text.slice(cursor, marker.start));
        const chord = marker.choices[index] ?? marker.choices[0];
        cursor = marker.end;
        if (!chord) return;
        const note = document.createElement('span');
        note.className = 'chord-symbol';
        note.textContent = chord;
        const following = text.slice(marker.end, markers[i + 1]?.start);
        const word = following.match(/^\S+/u)?.[0];
        if (word) {
          const anchor = document.createElement('span');
          anchor.className = 'chord-anchor';
          anchor.append(note, word);
          content.append(anchor);
        } else content.append(note);
        cursor = marker.end + (word?.length ?? 0);
      });
      content.append(text.slice(cursor));
      target.replaceChildren(content);
    },
  };
}
