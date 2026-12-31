import { SongDocument } from './song';
import { leaves, serializeEditedTree } from '../construct/tree';

export function duplicateSections(song: SongDocument) {
  const contents = new Map<string, [number, string][]>();
  song.variants.forEach((variant, index) => {
    for (const section of song.sections(variant)) {
      const id = section.getAttribute('name')!;
      const texts = contents.get(id) ?? [];
      texts.push([index, section.textContent ?? '']);
      contents.set(id, texts);
    }
  });
  const groups = new Map<string, string[]>();
  for (const [id, texts] of contents) {
    // Variant indices distinguish missing sections from sections with empty text.
    const key = JSON.stringify(texts);
    const group = groups.get(key);
    if (group) group.push(id); else groups.set(key, [id]);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

export function mergeSections(song: SongDocument, keep: string, remove: string) {
  if (keep === remove || !duplicateSections(song).some(group => group.includes(keep) && group.includes(remove))) {
    throw new Error('Části už nemají shodný text a dostupnost ve všech jazycích.');
  }
  const result = new SongDocument(song.xml.cloneNode(true) as XMLDocument);
  const impact: string[] = [];
  for (const [index, rep] of result.repetitions.entries()) {
    if (!rep.textContent?.trim()) continue;
    let tree;
    try { tree = result.tree(rep); } catch {
      throw new Error('Sloučení nelze zkontrolovat ve všech pořadích. Nejprve opravte nečitelný výraz.');
    }
    const replaced = leaves(tree).filter(step => step.section === remove);
    if (!replaced.length) continue;
    // Rewrite the leaves without expanding groups or dropping line selections.
    replaced.forEach(step => { step.section = keep; });
    rep.textContent = serializeEditedTree(tree);
    impact.push(`${index + 1}. ${rep.getAttribute('name')}: ${replaced.length} odkazů`);
  }
  for (const variant of result.variants) {
    result.sections(variant).find(section => section.getAttribute('name') === remove)?.remove();
  }
  return { song: result, impact };
}
