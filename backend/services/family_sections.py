"""Choose one binder section for an evolution family.

Pure functions over the bundled evolution lines; no database queries. A copy
anchors its family to a page only when the page mark equals that copy's own
printed colour section. A family keeps the section it is anchored on,
otherwise it takes the colour of the earliest evolution stage owned, and only
asks when that stage has no colour.
"""
from __future__ import annotations

from functools import lru_cache

from services.card_sections import (
    evolution_lines_by_id,
    is_fossil_member_key,
    plain_species_name,
)
from services.sort_rules import TYPE_SECTIONS

_TYPE_SECTIONS = frozenset(TYPE_SECTIONS)


def _line_depths(line: dict | None) -> dict[str, int]:
    if not isinstance(line, dict):
        return {}
    parents: dict[str, str | None] = {}
    for member in line.get("members") or []:
        if not isinstance(member, (list, tuple)) or len(member) != 2:
            continue
        key = str(member[0])
        parent = member[1]
        parents[key] = None if parent is None else str(parent)
    depths: dict[str, int] = {}
    for key in parents:
        depth = 0
        current = key
        seen: set[str] = set()
        while True:
            if current in seen:
                depth = 0
                break
            seen.add(current)
            parent = parents.get(current)
            if parent is None:
                break
            depth += 1
            current = parent
        depths[key] = depth
    return depths


@lru_cache(maxsize=None)
def _depths_for_line(line_id: str) -> dict[str, int]:
    return _line_depths(evolution_lines_by_id().get(str(line_id)))


def _member_depth(member_key, depths: dict[str, int]) -> int:
    if not member_key:
        return 0
    text = str(member_key)
    if text in depths:
        return depths[text]
    if ":" in text:
        base = text.split(":", 1)[0]
        if base in depths:
            return depths[base]
    return 0


def _number_key(value):
    if isinstance(value, bool):
        return (1, str(value))
    if isinstance(value, int):
        return (0, value)
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return (0, int(text))
    return (1, str(value))


def _anchor_section(anchors) -> str | None:
    by_section: dict[str, dict] = {}
    for anchor in anchors:
        section = anchor.get("section")
        if section not in _TYPE_SECTIONS:
            continue
        if anchor.get("copy_section") != section:
            continue
        order = (_number_key(anchor.get("binder_id")), _number_key(anchor.get("page")))
        bucket = by_section.get(section)
        if bucket is None:
            by_section[section] = {"count": 1, "first": order}
        else:
            bucket["count"] += 1
            if order < bucket["first"]:
                bucket["first"] = order
    if not by_section:
        return None
    ranked = sorted(
        by_section.items(),
        key=lambda item: (-item[1]["count"], item[1]["first"]),
    )
    return ranked[0][0]


def _answer(answer_map, family: tuple[str, str]) -> str | None:
    section = answer_map.get(family)
    return section if section in _TYPE_SECTIONS else None


def _section_for_family(
    family: tuple[str, str],
    members,
    anchors,
    answer_map,
) -> str | None:
    anchored = _anchor_section(anchors)
    if anchored is not None:
        return anchored
    line_id, lang = family
    depths = _depths_for_line(line_id)
    earliest_depth = None
    for member in members:
        if is_fossil_member_key(member.get("member_key")):
            continue
        depth = _member_depth(member.get("member_key"), depths)
        if earliest_depth is None or depth < earliest_depth:
            earliest_depth = depth
    if earliest_depth is None:
        return _answer(answer_map, family)
    earliest = [
        member for member in members
        if not is_fossil_member_key(member.get("member_key"))
        and _member_depth(member.get("member_key"), depths) == earliest_depth
    ]
    coloured = [
        member for member in earliest
        if member.get("section") in _TYPE_SECTIONS
    ]
    if not coloured:
        return _answer(answer_map, family)

    def preference(member):
        plain = plain_species_name(member.get("member_key"), member.get("lang") or lang)
        name = member.get("name")
        is_plain = (
            name is not None and plain is not None
            and str(name).strip().casefold() == str(plain).strip().casefold()
        )
        return (0 if is_plain else 1, _number_key(member.get("card_id")))

    chosen = min(coloured, key=preference)
    return chosen.get("section")


def family_sections(members, anchors, answers=None) -> dict[tuple[str, str], str | None]:
    """One section (or None when the caller must ask) per family."""
    answer_map = answers if isinstance(answers, dict) else {}
    grouped_members: dict[tuple[str, str], list] = {}
    for member in members or ():
        family = (str(member.get("line_id")), str(member.get("lang")))
        grouped_members.setdefault(family, []).append(member)
    grouped_anchors: dict[tuple[str, str], list] = {}
    for anchor in anchors or ():
        if anchor.get("section") not in _TYPE_SECTIONS:
            continue
        family = (str(anchor.get("line_id")), str(anchor.get("lang")))
        grouped_anchors.setdefault(family, []).append(anchor)
    result: dict[tuple[str, str], str | None] = {}
    for family, family_members in grouped_members.items():
        result[family] = _section_for_family(
            family,
            family_members,
            grouped_anchors.get(family, ()),
            answer_map,
        )
    return result
