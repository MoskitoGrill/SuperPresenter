import { describe, expect, it } from 'vitest';
import { newSong, type SongDocument } from '../src/domain/song';
import { needsSaveChoice } from '../src/domain/songChanges';

function original() {
  const song = newSong();
  song.title = 'Zkušební píseň';
  song.addSection('v');
  const [first, second] = song.sections();
  first.textContent = 'Malý potok teče pomalu';
  second.textContent = 'Vítr žene mraky dál';
  return song;
}

describe('volba způsobu uložení písně', () => {
  function prompts(edit: (draft: SongDocument) => void) {
    const saved = original();
    const draft = saved.copy(saved.title);
    edit(draft);
    return needsSaveChoice(saved, draft);
  }

  it('nabídne volbu při přejmenování, vložení či odebrání sloky', () => {
    expect(prompts(song => { song.title = 'Jiný název'; })).toBe(true);
    expect(prompts(song => { song.addSection('v'); })).toBe(true);
    expect(prompts(song => { song.removeSection('v2'); })).toBe(true);
  });

  it('přehlédne drobné opravy rozložené mezi sloky a samotné změny pořadí', () => {
    expect(prompts(song => {
      song.sections()[0].textContent = 'Malý potůček teče pomalu.';
      song.sections()[1].textContent = 'Vítr žene mráčky dál!';
      song.selectedRepetition.textContent = 'v2 v1';
    })).toBe(false);
    expect(prompts(song => {
      song.addRepetition('Kapela').textContent = '(v2 v1)*2';
    })).toBe(false);
  });

  it('rozpozná přepsanou sloku i větší zásah rozložený mezi sloky', () => {
    expect(prompts(song => { song.sections()[0].textContent = 'Za lesem vychází slunce'; })).toBe(true);
    expect(prompts(song => {
      song.sections()[0].textContent = 'Velká řeka teče pomalu';
      song.sections()[1].textContent = 'Déšť přivádí mraky dál';
    })).toBe(true);
  });
});
