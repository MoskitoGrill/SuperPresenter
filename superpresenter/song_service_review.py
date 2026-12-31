"""Compare confirmed song snapshots and apply a text-only revision."""

from datetime import datetime
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo

from superpresenter.services.construct_parser import RepeatGroup, check_expansion, parse_construct
from superpresenter.services.presentation_session import clearEmpties


def deadline_passed(sunday, now=None):
    prague = ZoneInfo("Europe/Prague")
    current = datetime.now(prague) if now is None else now.astimezone(prague)
    return current.date().isoformat() >= sunday


def arrangements(root):
    return list(root.iter("repetition"))


def selected_order(root, name):
    orders = arrangements(root)
    exact = next((order for order in orders if order.get("name") == name), None)
    if exact is not None or name != "default":
        return exact
    return next((order for order in orders if order.get("main", "").lower() in ("1", "yes", "true")),
                orders[0] if orders else None)


def sections(root):
    return {(variant.get("name", ""), part.get("name", "")): part
            for variant in root.findall("variant") for part in variant.findall("section")}


def lines(text):
    return [cleaned for line in text.strip().splitlines() if (cleaned := clearEmpties(line))]


def steps(nodes):
    for node in nodes:
        if isinstance(node, RepeatGroup):
            yield from steps(node.children)
        else:
            yield node


def parse_order(order, parts):
    source = (order.text or "") if order is not None else ""
    guide = " ".join(line.strip() for line in source.splitlines() if line.strip())
    return parse_construct(guide, {key[1] for key in parts})


def validate_snapshot(xml, arrangement):
    root = ET.fromstring(xml)
    parts = sections(root)
    order = parse_order(selected_order(root, arrangement), parts)
    variants = [v.get("name", "") for v in root.findall("variant")]
    lengths = {key: len(lines(part.text or "")) for key, part in parts.items()}
    referenced = {step.section for step in steps(order.instructions)}
    for step in steps(order.instructions):
        end = step.end_line or step.start_line or 0
        if any(lengths.get((lang, step.section), -1) < end for lang in variants):
            raise ValueError(f"{step.section}: v některém jazyce chybí část nebo vybrané řádky.")
    costs = {sid: sum(lengths.get((lang, sid), 0) for lang in variants) for sid in referenced}
    check_expansion(order, costs, copies=len(variants))


def review_snapshot(approved_xml, proposed_xml, arrangement):
    parser = ET.XMLParser(target=ET.TreeBuilder(insert_comments=True, insert_pis=True))
    old_root = ET.fromstring(approved_xml, parser=parser)
    new_root = ET.fromstring(proposed_xml)
    old, new = sections(old_root), sections(new_root)
    text_changes = []
    for key in dict.fromkeys([*old, *new]):
        before = (old[key].text or "") if key in old else None
        after = (new[key].text or "") if key in new else None
        before_chords = old[key].get("web-chords") if key in old else None
        after_chords = new[key].get("web-chords") if key in new else None
        if before_chords != after_chords:
            before, after = before_chords or before, after_chords or after
        if before != after or before_chords != after_chords:
            text_changes.append(dict(language=key[0], section=key[1], before=before, after=after))

    old_order, new_order = selected_order(old_root, arrangement), selected_order(new_root, arrangement)
    before_order = (old_order.text or "") if old_order is not None else ""
    after_order = (new_order.text or "") if new_order is not None else ""
    blockers, warnings = [], []
    try:
        used = list(steps(parse_order(old_order, old).instructions))
    except ValueError:
        blockers.append("Potvrzené pořadí nelze bezpečně vyhodnotit.")
        used = []
    for (language, section), part in old.items():
        references = [step for step in used if step.section == section]
        proposed = new.get((language, section))
        if proposed is None:
            if references:
                blockers.append(f"{language}, {section}: část z potvrzeného pořadí v nové verzi chybí.")
            continue
        before, after = lines(part.text or ""), lines(proposed.text or "")
        for step in references:
            if step.start_line is None or step.start_line == 0:
                continue
            end = step.end_line or step.start_line
            location = f"{language}, {section}, řádky {step.start_line}–{end}"
            if len(after) < end:
                blockers.append(f"{location}: výběr přesahuje nový text.")
            elif before[:end] != after[:end]:
                warnings.append(f"{location}: zkontrolujte obsah a pozici vybraných řádků.")
        part.text = proposed.text
        if "web-chords" in proposed.attrib:
            part.set("web-chords", proposed.attrib["web-chords"])
        else:
            part.attrib.pop("web-chords", None)
    difference = {
        "titleBefore": old_root.get("name", ""),
        "titleAfter": new_root.get("name", ""),
        "text": text_changes,
        "orderBefore": before_order,
        "orderAfter": after_order,
        "warnings": list(dict.fromkeys(warnings)),
        "blockers": list(dict.fromkeys(blockers)),
    }
    return difference, ET.tostring(old_root, encoding="unicode").replace("\r", "&#13;")


def has_review_changes(difference):
    return bool(difference["text"]
                or difference["titleBefore"] != difference["titleAfter"]
                or difference["orderBefore"] != difference["orderAfter"])
