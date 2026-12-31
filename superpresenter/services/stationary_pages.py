"""Pure stationary pagination. All indexes are zero-based; ranges are half-open.

The caller resolves construct order and language before pagination. Each section
occurrence needs a persistent unique ID (including repeated occurrences).
Explicit pinned/repeated copies are ordinary capacity-consuming input rows.
"""
from dataclasses import dataclass, replace
from itertools import groupby
from .projection_limits import DEFAULT_HALL_ROWS, row_limits
from typing import Iterable
from urllib.parse import quote

from superpresenter.domain.song import SongVariant
from superpresenter.services.construct_parser import (
    Construct, RepeatGroup, InvalidPinError, check_expansion,
)


@dataclass(frozen=True)
class SourceLine:
    text: str
    section_id: str
    line_index: int
    pinned: bool = False
    repeated: bool = False

    def __post_init__(self):
        if not self.section_id or self.line_index < 0:
            raise ValueError('Source line needs a section ID and nonnegative index')
        if '\n' in self.text or '\r' in self.text:
            raise ValueError('One SourceLine must contain exactly one physical row')


@dataclass(frozen=True)
class LogicalSection:
    occurrence_id: str
    lines: tuple[SourceLine, ...]
    # An ordinary construct row selection may extend its own preceding verse.
    # Whole sections can also join consecutive whole occurrences of themselves.
    append_to_previous: bool = False
    whole_section: bool = False

    def __post_init__(self):
        object.__setattr__(self, 'lines', tuple(self.lines))
        if not self.occurrence_id:
            raise ValueError('Section occurrence ID must not be empty')


@dataclass(frozen=True)
class SourceRange:
    section_id: str
    start: int
    stop: int
    pinned: bool
    repeated: bool


@dataclass(frozen=True)
class HallPage:
    index: int
    lines: tuple[SourceLine, ...]
    repeat_count: int = 1


@dataclass(frozen=True)
class StreamPage:
    index: int
    hall_page_index: int
    hall_start: int
    lines: tuple[SourceLine, ...]


@dataclass(frozen=True)
class PresentationCue:
    step_index: int
    hall_page: HallPage
    stream_page: StreamPage
    occurrence_id: str
    source_ranges: tuple[SourceRange, ...]
    navigation_id: str


@dataclass(frozen=True)
class PresentationPlan:
    hall_pages: tuple[HallPage, ...]
    stream_pages: tuple[StreamPage, ...]
    cues: tuple[PresentationCue, ...]


def _source_ranges(lines: tuple[SourceLine, ...]) -> tuple[SourceRange, ...]:
    ranges = []
    for line in lines:
        current = SourceRange(line.section_id, line.line_index,
                              line.line_index + 1, line.pinned, line.repeated)
        if ranges:
            previous = ranges[-1]
            if (previous.section_id == current.section_id
                    and previous.stop == current.start
                    and previous.pinned == current.pinned
                    and previous.repeated == current.repeated):
                ranges[-1] = SourceRange(previous.section_id, previous.start,
                                         current.stop, current.pinned, current.repeated)
                continue
        ranges.append(current)
    return tuple(ranges)


def _compact_hall(sections, halls, owners_by_page, cues, capacity):
    def repeat_key(section):
        if section.whole_section and 0 < len(section.lines) <= capacity:
            return tuple((row.section_id, row.line_index, row.text) for row in section.lines)
        return None

    runs = {}
    owner_runs = {}
    for key, group in groupby(sections, repeat_key):
        occurrences = tuple(group)
        if key is not None and len(occurrences) > 1:
            first = occurrences[0]
            runs[first.occurrence_id] = (first.lines, len(occurrences))
            owner_runs.update((section.occurrence_id, first.occurrence_id) for section in occurrences)
    if not runs:
        return halls, cues

    # A mixed original page can contain a pin or an explicit selection. Keep
    # such runs expanded so every existing stream cue still has a hall page.
    page_runs, mixed = [], set()
    for owners in owners_by_page:
        keys = {owner_runs.get(occurrence) for occurrence, _ in owners}
        run = next(iter(keys)) if len(keys) == 1 else None
        if len(keys) > 1:
            mixed.update(keys - {None})
        page_runs.append(run)

    pages, page_by_original_index, compacted = [], [], {}
    for hall, run in zip(halls, page_runs):
        if run is None or run in mixed:
            page = replace(hall, index=len(pages))
            pages.append(page)
        elif run in compacted:
            page = compacted[run]
        else:
            lines, count = runs[run]
            marked = list(lines)
            marked[0] = replace(marked[0], text='//: ' + marked[0].text)
            suffix = ' ://' + (f' ×{count}' if count >= 3 else '')
            marked[-1] = replace(marked[-1], text=marked[-1].text + suffix)
            page = HallPage(len(pages), tuple(marked), count)
            compacted[run] = page
            pages.append(page)
        page_by_original_index.append(page)
    return pages, [replace(cue, hall_page=page_by_original_index[cue.hall_page.index]) for cue in cues]


def generate_pages(sections: Iterable[LogicalSection], hall_rows=DEFAULT_HALL_ROWS,
                   *, compact_hall_repeats=False) -> PresentationPlan:
    """Append same-section selections, whole repeats and pins when they fit.

    Empty sections produce no pages. Blank text rows count toward capacity.
    Navigation IDs survive unrelated section insertion and text-only edits;
    changing row order or count may change the meaning of an ID.
    """
    hall_rows, stream_rows = row_limits(hall_rows)
    halls, streams, cues, owners_by_page = [], [], [], []
    seen = set()
    blocks = []
    sections = tuple(sections)
    for section in sections:
        if section.occurrence_id in seen:
            raise ValueError('Duplicate section occurrence ID: ' + section.occurrence_id)
        seen.add(section.occurrence_id)
        if section.lines:
            blocks.append((section.lines, tuple((section.occurrence_id, i)
                                                for i in range(len(section.lines))),
                           section.append_to_previous, section.whole_section))
    # First collect each uninterrupted run of ordinary selections of the same
    # source section. Treat the entire run as one block so 5 + 4 stays 5 / 4,
    # rather than filling the first page with only three repeated copies.
    selected_blocks = []
    for rows, owners, append, whole in blocks:
        source_ids = {row.section_id for row in rows}
        if (append and selected_blocks and selected_blocks[-1][2]
                and len(source_ids) == 1
                and source_ids == {row.section_id for row in selected_blocks[-1][0]}):
            previous_rows, previous_owners, _, _ = selected_blocks[-1]
            selected_blocks[-1] = (previous_rows + rows, previous_owners + owners, True, False)
        else:
            selected_blocks.append((rows, owners, append, whole))
    blocks = []
    for rows, owners, append, whole in selected_blocks:
        source_ids = {row.section_id for row in rows}
        explicit_append = all(row.pinned for row in rows)
        automatic_append = ((append or (whole and blocks and blocks[-1][2]))
                            and blocks and len(source_ids) == 1
                            and source_ids == {row.section_id for row in blocks[-1][0]}
                            and not any(row.pinned for row in blocks[-1][0]))
        if (blocks and (explicit_append or automatic_append)
                and len(blocks[-1][0]) + len(rows) <= hall_rows):
            previous_rows, previous_owners, previous_whole = blocks[-1]
            blocks[-1] = (previous_rows + rows, previous_owners + owners,
                          whole and previous_whole)
        else:
            blocks.append((rows, owners, whole))
    for rows, owners, _ in blocks:
        for start in range(0, len(rows), hall_rows):
            hall = HallPage(len(halls), rows[start:start + hall_rows])
            halls.append(hall)
            owners_by_page.append(owners[start:start + hall_rows])
            for offset in range(0, len(hall.lines), stream_rows):
                stream = StreamPage(len(streams), hall.index, offset,
                                    hall.lines[offset:offset + stream_rows])
                streams.append(stream)
                occurrence_id, source_offset = owners[start + offset]
                cues.append(PresentationCue(
                    len(cues), hall, stream, occurrence_id,
                    _source_ranges(stream.lines),
                    f'{quote(occurrence_id, safe="")}:row:{source_offset}',
                ))
    if compact_hall_repeats:
        halls, cues = _compact_hall(sections, halls, owners_by_page, cues, hall_rows)
    return PresentationPlan(tuple(halls), tuple(streams), tuple(cues))


def presentation_lines(lines: Iterable[str]) -> tuple[str, ...]:
    """Legacy song display numbering: nonblank LF rows with outer space removed.

    Repository text is preserved; this is an explicit projection-only view.
    """
    return tuple(line.strip() for line in lines if line.strip())


def resolve_sections(construct: Construct, variant: SongVariant) -> Iterable[LogicalSection]:
    """Resolve one language and expand occurrences lazily, without text matching.

    Pinned steps are explicit extra occurrences, never implicit tail copies.
    IDs use instruction position and repeat path, not text or global page index.
    """
    sections = {}
    for section in variant.sections:
        if section.identifier in sections:
            raise ValueError('Duplicate section ID: ' + section.identifier)
        sections[section.identifier] = presentation_lines(section.lines)
    check_expansion(construct, {key: len(rows) for key, rows in sections.items()})
    pending = [(iter(construct.instructions), '', False)]
    while pending:
        nodes, path, repeated = pending[-1]
        node = next(nodes, None)
        if node is None:
            pending.pop()
            continue
        if isinstance(node, RepeatGroup):
            # A generator avoids allocating one entry per repetition.
            def children(group, parent_path, parent_repeated):
                for iteration in range(group.repeat):
                    yield (iter(group.children),
                           f'{parent_path}g{group.position}.{iteration}/',
                           parent_repeated or iteration > 0)
            # Process group iterations via a separate iterator frame.
            pending.append((iter(children(node, path, repeated)), path, repeated))
            continue
        if isinstance(node, tuple):
            pending.append(node)
            continue
        rows = sections[node.section]
        indices = (range(len(rows)) if node.start_line is None else
                   range(node.start_line - 1, (node.end_line or node.start_line)))
        if node.pinned and any(i < 0 or i >= len(rows) for i in indices):
            raise InvalidPinError('Připnutý řádek neexistuje ve vybrané variantě', node.position)
        selected = tuple(SourceLine(rows[i] if -len(rows) <= i < len(rows) else '',
                                    node.section, i if i >= 0 else max(len(rows) - 1, 0),
                                    node.pinned, node.pinned or repeated) for i in indices)
        yield LogicalSection(f'{path}s{node.position}', selected,
                             append_to_previous=node.start_line is not None and not node.pinned,
                             whole_section=node.start_line is None and not node.pinned)


def format_timeline(plan: PresentationPlan) -> str:
    """Human-readable diagnostics, with one-based display numbering."""
    first_stream = {}
    for page in plan.stream_pages:
        first_stream.setdefault(page.hall_page_index, page.index)
    return '\n'.join(
        f'cue {cue.step_index + 1} -> hall {cue.hall_page.index + 1} / '
        f'stream {cue.stream_page.hall_page_index + 1}.'
        f'{cue.stream_page.index - first_stream[cue.stream_page.hall_page_index] + 1}'
        f' [{cue.navigation_id}]'
        for cue in plan.cues
    )
