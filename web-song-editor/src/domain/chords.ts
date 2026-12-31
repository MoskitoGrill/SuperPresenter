const chordName = /^[A-H][#b♯♭]?(?:(?:maj|min|dim|aug|sus|add|no|m|M|Δ|ø|°|[+\-]|\d+)[#b♯♭]?)*$/u;

export type ChordMarker = { start: number; end: number; choices: string[] };

export function chordMarkers(text: string): ChordMarker[] {
  const markers: ChordMarker[] = [];
  for (const match of text.matchAll(/\(([^()\r\n]+)\)/gu)) {
    const choices = match[1].split('/').map(value => value.trim());
    if (choices.some(Boolean) && choices.every(choice => !choice || chordName.test(choice))) {
      markers.push({ start: match.index, end: match.index + match[0].length, choices });
    }
  }
  return markers;
}

export function plainLyrics(text: string) {
  if (!text.includes('(')) return text;
  let plain = '', cursor = 0;
  for (const { start, end } of chordMarkers(text)) {
    plain += text.slice(cursor, start);
    cursor = end;
  }
  return plain + text.slice(cursor);
}

export function chordVariants(texts: string[]) {
  const markers = texts.flatMap(chordMarkers);
  const count = markers.reduce((max, marker) => Math.max(max, marker.choices.length), 0);
  return Array.from({ length: count }, (_, index) => {
    const chords = markers.map(marker => marker.choices[index] ?? marker.choices[0]).filter(Boolean);
    return chords.slice(0, 8).join(' ') + (chords.length > 8 ? ' …' : '') || 'Bez akordů';
  });
}
