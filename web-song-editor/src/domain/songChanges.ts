import { plainLyrics } from './chords';
import type { SongDocument } from './song';

const words = (text: string) => plainLyrics(text).normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const title = (song: SongDocument) => song.title.normalize('NFC').trim().replace(/\s+/gu, ' ');

function parts(song: SongDocument) {
  const texts = new Map<string, string[]>();
  for (const variant of song.variants) {
    for (const section of song.sections(variant)) {
      const key = JSON.stringify([variant.getAttribute('name'), section.getAttribute('name')]);
      texts.set(key, words(section.textContent ?? ''));
    }
  }
  return texts;
}

// Count insertions, deletions and substitutions only up to the number that can trigger the dialog.
function wordEdits(before: string[], after: string[], limit: number) {
  if (Math.abs(before.length - after.length) >= limit) return limit;
  let previous = new Map(Array.from({ length: Math.min(after.length, limit) + 1 }, (_, j) => [j, j]));
  for (let i = 1; i <= before.length; i++) {
    const row = new Map<number, number>();
    for (let j = Math.max(0, i - limit); j <= Math.min(after.length, i + limit); j++) {
      row.set(j, Math.min(
        (previous.get(j) ?? limit) + 1,
        (row.get(j - 1) ?? limit) + 1,
        j === 0 ? i : (previous.get(j - 1) ?? limit) + Number(before[i - 1] !== after[j - 1]),
      ));
    }
    previous = row;
  }
  return Math.min(previous.get(after.length) ?? limit, limit);
}

export function needsSaveChoice(before: SongDocument, after: SongDocument) {
  if (title(before) !== title(after)) return true;
  const original = parts(before), changed = parts(after);
  if (original.size !== changed.size) return true;
  let remaining = 4;
  for (const [part, text] of original) {
    const next = changed.get(part);
    if (!next) return true;
    remaining -= wordEdits(text, next, remaining);
    if (remaining === 0) return true;
  }
  return false;
}
