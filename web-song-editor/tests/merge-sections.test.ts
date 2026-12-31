import { expect, test } from 'vitest';
import { duplicateSections, mergeSections } from '../src/domain/mergeSections';
import { importXml, exportXml } from '../src/xml/songXml';

const source = `<slide name="Zkouška">
  <variant name="čeština"><section name="r1">A&#10;B</section><section name="r2">A&#10;B</section><section name="r3">A&#10;B</section></variant>
  <variant name="English"><section name="r1">C&#10;D</section><section name="r2">C&#10;D</section></variant>
  <repetition name="default" main="true">(r2.1:2 @r1.2 r2)*3 r2</repetition>
  <repetition name="short">r1   r1</repetition>
</slide>`;

test('sloučení respektuje dostupnost a přepíše pouze dotčená pořadí', () => {
  const song = importXml(source);
  expect(duplicateSections(song)).toEqual([['r1', 'r2']]);
  const { song: merged, impact } = mergeSections(song, 'r1', 'r2');
  expect(merged.ids).toEqual(['r1', 'r3']);
  expect(merged.repetitions.map(rep => rep.textContent)).toEqual(['(r1.1:2 @r1.2 r1)*3 r1', 'r1   r1']);
  expect(impact).toEqual(['1. default: 3 odkazů']);
  expect(merged.selectedRepetition.getAttribute('main')).toBe('true');
  expect(song.ids).toEqual(['r1', 'r2', 'r3']);
  expect(() => mergeSections(song, 'r1', 'r3')).toThrow();
});

test('nečitelné pořadí zablokuje sloučení bez změny zdrojového XML', () => {
  const song = importXml(source.replace('r1   r1', '(r2'));
  const before = exportXml(song);
  expect(() => mergeSections(song, 'r1', 'r2')).toThrow('nečitelný výraz');
  expect(exportXml(song)).toBe(before);
});
