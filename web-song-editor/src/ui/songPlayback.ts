import { budget, type Node } from '../construct/tree';
import { presentationLines, type SongDocument } from '../domain/song';
import type { SongEntry } from '../io/libraryApi';
import { parseSongXml } from '../xml/songXml';
import { chordDisplay } from './chordDisplay';
import { versionedSongTitle } from './songVersions';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function button(text: string, action: () => void) {
  const control = el('button', text);
  control.type = 'button';
  control.onclick = action;
  return control;
}

export const TITLE_SLIDE = -1;
export const LAST_PART = -2;
export type PerformanceNavigation = {
  part?: number;
  chordKey?: string;
  turn?: ((index: number) => void) | null;
  before?: () => void;
  after?: () => void;
};
export type PerformanceView = {
  update(title: string, blocks: string[][], navigation: PerformanceNavigation): void;
  close(): void;
};

export function playSong(title: string, blocks: string[][], trigger: HTMLButtonElement,
  navigation: PerformanceNavigation = {}, onClose?: () => void): PerformanceView {
  const dialog = el('dialog');
  dialog.className = 'performance';
  dialog.setAttribute('aria-label', title);
  const header = el('header');
  const heading = el('h2', title);
  const position = el('span');
  position.setAttribute('aria-live', 'polite');
  const close = button('Zavřít', () => dialog.close());
  header.append(heading, position, close);

  const stage = el('div');
  stage.className = 'performance-stage';
  const verse = el('p');
  verse.className = 'performance-verse';
  verse.setAttribute('aria-live', 'polite');
  const previous = button('‹', () => move(-1));
  const next = button('›', () => move(1));
  previous.setAttribute('aria-label', 'Předchozí část');
  next.setAttribute('aria-label', 'Další část');
  previous.className = 'performance-turn performance-previous';
  next.className = 'performance-turn performance-next';
  stage.append(verse, previous, next);
  const chords = chordDisplay(() => draw(index));
  header.append(chords.element);
  dialog.append(header, stage);

  let index = 0;
  chords.setSong(blocks.flat(), navigation.chordKey ?? title);
  function draw(target: number) {
    if (target === TITLE_SLIDE) verse.textContent = title;
    else chords.render(verse, blocks[target]?.join('\n') ?? '');
  }
  function move(delta: number) {
    if (navigation.turn === null) return;
    const target = index + delta;
    if (delta < 0 && index <= 0) { navigation.before?.(); return; }
    if (target >= blocks.length) { navigation.after?.(); return; }
    show(target);
    navigation.turn?.(target);
  }
  function show(part: number, resetScroll = false) {
    const target = part === TITLE_SLIDE ? TITLE_SLIDE
      : Math.max(0, Math.min(part === LAST_PART ? blocks.length - 1 : part, blocks.length - 1));
    const titleSlide = target === TITLE_SLIDE;
    if (index !== target || resetScroll) {
      stage.scrollTop = 0;
      draw(target);
      verse.classList.toggle('performance-title', titleSlide);
      position.textContent = !titleSlide && blocks.length ? `${target + 1} / ${blocks.length}` : '';
      heading.style.visibility = titleSlide ? 'hidden' : '';
    }
    index = target;
    chords.showTitle(titleSlide);
    previous.hidden = next.hidden = navigation.turn === null;
    previous.disabled = index <= 0 && !navigation.before;
    const atEnd = !titleSlide && index >= blocks.length - 1;
    next.disabled = atEnd && !navigation.after;
    next.setAttribute('aria-label', atEnd && navigation.after ? 'Další píseň' : 'Další část');
    if (document.activeElement === previous && previous.disabled ||
        document.activeElement === next && next.disabled) close.focus({ preventScroll: true });
  }
  dialog.addEventListener('keydown', event => {
    if (!(event.target instanceof HTMLSelectElement) &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'PageUp' || event.key === 'PageDown')) {
      event.preventDefault();
      move(event.key === 'ArrowLeft' || event.key === 'PageUp' ? -1 : 1);
    }
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose?.();
  }, { once: true });
  show(navigation.part ?? 0, true);
  document.body.append(dialog);
  dialog.showModal();
  close.focus({ preventScroll: true });
  return {
    update(nextTitle, nextBlocks, nextNavigation) {
      const changed = blocks !== nextBlocks || title !== nextTitle || navigation.chordKey !== nextNavigation.chordKey;
      blocks = nextBlocks;
      navigation = nextNavigation;
      if (changed) chords.setSong(blocks.flat(), navigation.chordKey ?? nextTitle);
      if (title !== nextTitle) {
        title = nextTitle;
        heading.textContent = nextTitle;
        dialog.setAttribute('aria-label', nextTitle);
      }
      show(navigation.part ?? 0, changed);
    },
    close: () => dialog.close(),
  };
}

function textBlocks(song: SongDocument, variant: Element, arrangement?: string) {
  const parts = new Map(song.sections(variant).map(section =>
    [section.getAttribute('name') ?? '', presentationLines(section.textContent ?? '')]));
  const rawOrder = song.repetitions.find(rep => rep.getAttribute('name') === arrangement);
  const order = rawOrder ?? (arrangement === undefined || arrangement === 'default' ? song.selectedRepetition : undefined);
  if (!order) throw new Error('Zvolené pořadí není dostupné.');
  const tree = song.tree(order);
  budget(tree, new Map(Array.from(parts, ([id, lines]) => [id, lines.length])));
  const blocks: string[][] = [];
  function collect(nodes: Node[]) {
    for (const node of nodes) {
      if ('children' in node) {
        for (let occurrence = 0; occurrence < node.repeat; occurrence++) collect(node.children);
      } else {
        const lines = parts.get(node.section);
        if (!lines || (node.end ?? node.start ?? 0) > lines.length) throw new Error('V jazyce chybí část nebo vybrané řádky.');
        const selection = node.start === undefined ? lines
          : node.start === 0 ? lines.slice(-1).concat(lines.slice(0, node.end ?? 0))
          : lines.slice(node.start - 1, node.end ?? node.start);
        if (node.pinned && blocks.length) blocks[blocks.length - 1].push(...selection);
        else blocks.push([...selection]);
      }
    }
  }
  collect(tree);
  return blocks;
}

type SongPlayback = {
  open(title: string, blocks: string[][], trigger: HTMLButtonElement): void;
  changed(title: string, blocks: string[][]): void;
};
const songChordRefresh = new WeakMap<HTMLElement, () => void>();
export function refreshSongChords(target: HTMLElement) { songChordRefresh.get(target)?.(); }

export function showSong(target: HTMLElement, entry: SongEntry, xml: string, arrangement?: string, focus = false, playback?: SongPlayback | false) {
  const song = parseSongXml(xml);
  const displayTitle = versionedSongTitle({
    ...entry,
    familyTitle: entry.familyTitle || song.root.getAttribute('song-family-title') || undefined,
    versionLabel: entry.versionLabel || song.root.getAttribute('song-version') || undefined,
  });
  const title = el('h2', displayTitle);
  title.tabIndex = -1;
  target.replaceChildren(title);
  if (focus) title.focus();
  if (!song.variants.length) throw new Error('Píseň nemá dostupný text.');
  const language = el('select');
  song.variants.forEach((variant, index) => {
    const option = el('option', variant.getAttribute('name') || `Jazyk ${index + 1}`);
    option.value = String(index);
    language.append(option);
  });
  const text = el('div');
  text.className = 'lyrics';
  let slides: string[][] = [];
  let paragraphs: { node: HTMLParagraphElement; text: string }[] = [];
  function draw() {
    for (const paragraph of paragraphs) chords.render(paragraph.node, paragraph.text);
  }
  const chords = chordDisplay(draw);
  songChordRefresh.set(target, () => { chords.refresh(); draw(); });
  const play = button('▶ Přehrát', () => {
    if (playback) playback.open(displayTitle, slides, play);
    else playSong(displayTitle, slides, play, { chordKey: entry.id }, () => refreshSongChords(target));
  });
  let active: number | null = null;
  function setPart(part: number | null) {
    active = part;
    const index = Math.min(part ?? 0, slides.length - 1);
    for (const [i, line] of Array.from(text.querySelectorAll('p')).entries()) {
      if (part !== null && i === index) line.setAttribute('aria-current', 'true');
      else line.removeAttribute('aria-current');
    }
  }
  const render = () => {
    const variant = song.variants[Number(language.value)];
    paragraphs = [];
    function appendText(lines: string[]) {
      for (const value of lines) {
        const node = el('p');
        paragraphs.push({ node, text: value });
        text.append(node);
      }
    }
    try {
      slides = textBlocks(song, variant, arrangement);
      text.replaceChildren();
      appendText(slides.map(lines => lines.join('\n')));
    } catch (error) {
      slides = [];
      text.replaceChildren(el('p', (error as Error).message));
      if (arrangement === undefined) {
        slides = song.sections(variant).map(section => presentationLines(section.textContent ?? ''));
        text.append(el('h3', 'Text po částech'));
        appendText(song.sections(variant).map(section => section.textContent ?? ''));
      }
    }
    slides = slides.filter(lines => lines.length > 0);
    chords.setSong(paragraphs.map(paragraph => paragraph.text), entry.id);
    draw();
    play.disabled = slides.length === 0;
    if (playback) playback.changed(displayTitle, slides);
    setPart(active);
  };
  if (song.variants.length > 1) {
    const label = el('label', 'Jazyk');
    label.append(language);
    target.append(label);
  }
  target.append(chords.element);
  if (playback !== false) target.append(play);
  target.append(text);
  language.onchange = render;
  render();
  return setPart;
}

