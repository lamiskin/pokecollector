"""Candidates the scanner did not offer: CollectorVision's answer and the reviewer's pick.

The scanner's candidates come from reading the card's text. When it misreads
(the 2026-12-03 Gumshoos read the Pokédex "No. 0735" as its card number), the
right card is never offered, and review could only take one of the wrong ones,
retry or dismiss. Two ways in:

* **CollectorVision's answer.** Every upload on an instance with CollectorVision
  already has its answer in the straighten sidecar. When that answer names
  exactly one app card the scanner did not offer, it joins the candidates
  (second place, ``_source: "cv"``). When the scanner did offer it, that
  candidate moves to second place unless it is already first. Either way the
  camera's card carries ``_camera: True``, so review can mark it, including on
  the scanner's own top pick. Done when recognition completes, and by
  ``backfill_cv_candidates`` for scans recognised before.
* **The reviewer's pick.** Review looks a card up by set and number
  (``lookup_cards``) and adds it in first place (``_source: "manual"``), after
  which the ordinary confirm/add flow takes it like any candidate.

Neither changes how the scanner itself ranks. Nothing here raises into the
caller's flow: a failure leaves the candidates as they were.

**Agreement** (``agreement_for_item``, docs/FORK_LIVE_CAPTURE_PLAN.md phase 2):
whether the scanner and CollectorVision name the same printing, stored on the
item as ``recognized._agreement`` when recognition completes. Review shows an
"agrees" badge and groups agreed scans as Auto-approved, for one "Add all" tap;
nothing is ever added without that tap.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from sqlalchemy.orm import Session

from models import Card, ScanJobItem, Set

logger = logging.getLogger(__name__)

MAX_LOOKUP_RESULTS = 12

# CollectorVision's upload answer must be at least this sure to count as an
# agreement. Its score alone says little: on 2026-12-05's confirmed scans the
# camera named the wrong card 29 times in 284 at 0.75 and above. Agreeing with
# the scanner's top candidate is what makes it safe: those agreements were
# right 254/254 at 0.75 and above and 17/17 at 0.70-0.75, with one case below
# 0.70, too few to go lower. scripts/scan_corpus_eval.py reports precision per
# band to revisit it.
AGREEMENT_MIN_CV_SCORE = 0.70


def candidate_from_card(db: Session, card: Card, source: str) -> dict[str, Any]:
    """A candidate shaped like the scanner's own, for one catalogue card."""
    set_row = (
        db.query(Set).filter(Set.tcg_set_id == card.set_id, Set.lang == card.lang).first()
        if card.set_id else None
    )
    return {
        "id": card.id,
        "tcg_card_id": card.tcg_card_id,
        "name": card.name,
        "card_type": card.supertype,
        "set": set_row.name if set_row else None,
        "set_id": card.set_id,
        "number": card.number,
        "image": card.images_small,
        "image_hd": card.images_large,
        "rarity": card.rarity,
        "lang": card.lang,
        "_lang": card.lang,
        "set_abbreviation": set_row.abbreviation if set_row else None,
        "printed_total": set_row.printed_total if set_row else None,
        "_source": source,
    }


def add_candidate(db: Session, item: ScanJobItem, card: Card, source: str, *, position: int = 0) -> bool:
    """Put ``card`` into the item's candidates at ``position``; False if it was there."""
    matches = [match for match in (item.matches or []) if isinstance(match, dict)]
    if any(str(match.get("id")) == card.id for match in matches):
        return False
    matches.insert(max(0, min(position, len(matches))), candidate_from_card(db, card, source))
    item.matches = matches
    return True


def lookup_cards(db: Session, set_id: str, number: str, lang: str) -> list[Card]:
    """Catalogue cards in one set with this printed number (leading zeros ignored)."""
    from services.owned_cards import number_core

    core = number_core(number)
    if not set_id or not core:
        return []
    cards = (
        db.query(Card)
        .filter(Card.set_id == set_id, Card.lang == lang)
        .filter((Card.is_custom.is_(False)) | (Card.is_custom.is_(None)))
        .all()
    )
    return [card for card in cards if number_core(card.number) == core][:MAX_LOOKUP_RESULTS]


def _sidecar_identification(item: ScanJobItem) -> dict | None:
    from services.scan_storage import resolve_scan_path, straighten_manifest_path

    if not item.image_path:
        return None
    path = straighten_manifest_path(resolve_scan_path(item.image_path))
    if not path.is_file():
        return None
    manifest = json.loads(path.read_text())
    identification = manifest.get("identification")
    return identification if isinstance(identification, dict) and identification.get("id") else None


def scan_language(item: ScanJobItem) -> str | None:
    """The card language this scan is in, as far as anyone said.

    The Live scan session's language comes first: the collector chose it. A
    gallery upload has none, so the scanner's own reading of the card is next.
    ``None`` when neither is known.
    """
    from services.scan_storage import resolve_scan_path, stored_capture_language

    if item.image_path:
        try:
            session_lang = stored_capture_language(resolve_scan_path(item.image_path))
        except Exception:  # noqa: BLE001 - a missing sidecar is just no session language
            session_lang = None
        if session_lang:
            return session_lang
    recognized = item.recognized if isinstance(item.recognized, dict) else {}
    lang = recognized.get("language")
    if not isinstance(lang, str):
        return None
    return lang.strip().lower() or None


def cv_card_for_item(db: Session, item: ScanJobItem) -> Card | None:
    """The one app card CollectorVision's upload answer names, or None."""
    from services import cv_crop, owned_cards

    identification = _sidecar_identification(item)
    if identification is None:
        return None
    record = cv_crop.catalog_record(str(identification["id"]))
    if record is None:
        return None
    return owned_cards.map_match(db, record)


def _session_language(item: ScanJobItem) -> str | None:
    """The language the collector chose for the Live scan session, if any."""
    from services.scan_storage import resolve_scan_path, stored_capture_language

    if not item.image_path:
        return None
    try:
        return stored_capture_language(resolve_scan_path(item.image_path))
    except Exception:  # noqa: BLE001 - a missing sidecar is just no session language
        return None


def drop_other_language_candidates(item: ScanJobItem) -> int:
    """Remove the scanner's candidates in another language than the session's.

    The scanner's search can add other-language printings of the card it read
    (an English Punk Helmet came with the German Punk-Helm). In a Live scan
    session the collector chose the language: across 444 English-session scans
    in the corpus (2026-12-05), 102 had such candidates, none was ever the
    card confirmed, and none was the scanner's top pick.

    Only with a session language, only when the scanner did not read the card
    as another language itself (then the collector may be scanning a card in
    another language, and both stay), and never when it would leave no
    candidate. Candidates whose language is unknown stay. Returns how many
    were removed. Never raises.
    """
    try:
        lang = _session_language(item)
        if not lang:
            return 0
        recognized = item.recognized if isinstance(item.recognized, dict) else {}
        read = str(recognized.get("language") or "").strip().lower()
        if read and read != lang:
            return 0
        matches = [match for match in (item.matches or []) if isinstance(match, dict)]

        def other(match: dict) -> bool:
            card_lang = str(match.get("lang") or match.get("_lang") or "").strip().lower()
            return bool(card_lang) and card_lang != lang

        kept = [match for match in matches if not other(match)]
        if not kept or len(kept) == len(matches):
            return 0
        item.matches = kept
        return len(matches) - len(kept)
    except Exception:  # noqa: BLE001 - filtering is a convenience; the list stays as it was
        logger.warning("scan item %s: other-language candidates not removed", getattr(item, "id", None), exc_info=True)
        return 0


def _other_language(item: ScanJobItem, card: Card) -> bool:
    """True when the camera's card is in a different language from the scan.

    An English card and its Japanese release share artwork, so CollectorVision
    can name the wrong one. That answer is never offered as a candidate and
    never counts as agreement.
    """
    lang = scan_language(item)
    return bool(lang and card.lang and str(card.lang).lower() != lang)


def _place_camera_candidate(db: Session, item: ScanJobItem, card: Card) -> bool:
    """Mark the camera's card and put it first or second; False if nothing changed.

    Second place: the scanner's own pick stays first, and the camera's
    different answer sits right beside it, whether the scanner listed it lower
    down or not at all. When the camera named the scanner's top pick, that
    candidate stays first and is only marked.
    """
    matches = [match for match in (item.matches or []) if isinstance(match, dict)]
    for index, match in enumerate(matches):
        if str(match.get("id")) != card.id:
            continue
        if match.get("_camera") and index <= 1:
            return False
        matches.pop(index)
        matches.insert(min(index, 1), {**match, "_camera": True})
        item.matches = matches
        return True
    candidate = {**candidate_from_card(db, card, "cv"), "_camera": True}
    matches.insert(min(1, len(matches)), candidate)
    item.matches = matches
    return True


def add_cv_candidate(db: Session, item: ScanJobItem) -> bool:
    """Offer or mark CollectorVision's answer among the candidates. Never raises."""
    try:
        card = cv_card_for_item(db, item)
        if card is None or _other_language(item, card):
            return False
        return _place_camera_candidate(db, item, card)
    except Exception:  # noqa: BLE001 - a missing camera answer must not fail recognition
        logger.warning("scan item %s: CollectorVision candidate not added", getattr(item, "id", None), exc_info=True)
        return False


def backfill_cv_candidates(db: Session, *, job_id: int | None = None) -> int:
    """Add CollectorVision's answer to unreviewed, recognised scans; the count added."""
    query = db.query(ScanJobItem).filter(
        ScanJobItem.resolved.is_(False), ScanJobItem.status == "done", ScanJobItem.image_path.isnot(None)
    )
    if job_id is not None:
        query = query.filter(ScanJobItem.job_id == job_id)
    added = 0
    for item in query.all():
        if add_cv_candidate(db, item):
            item.no_candidates = False
            added += 1
    db.commit()
    return added


def _read_number(recognized: dict) -> str:
    raw = recognized.get("number_local") or str(recognized.get("number") or "").split("/")[0]
    return str(raw or "").strip()


def apply_set_hint(db: Session, item: ScanJobItem) -> bool:
    """Put the hinted set's card first (Live scan's optional set hint).

    The collector said the cards are from one set (``capture_defaults.setId``).
    A candidate from that set moves to first place; when the scanner offered
    none but read a number, the card with that number in the set joins in first
    place (``_source: "set"``), exactly as "Find the card" would. Nothing
    happens without a hint, or when the set has no such card. Never raises.
    """
    try:
        hint = (item.capture_defaults or {}).get("setId") if isinstance(item.capture_defaults, dict) else None
        if not hint:
            return False
        matches = [match for match in (item.matches or []) if isinstance(match, dict)]
        ids = [str(match.get("id")) for match in matches if match.get("id")]
        set_of = dict(db.query(Card.id, Card.set_id).filter(Card.id.in_(ids)).all()) if ids else {}
        in_set = [index for index, match in enumerate(matches) if set_of.get(str(match.get("id"))) == hint]
        if in_set:
            if in_set[0] == 0:
                return False
            matches.insert(0, matches.pop(in_set[0]))
            item.matches = matches
            return True
        recognized = item.recognized if isinstance(item.recognized, dict) else {}
        number = _read_number(recognized)
        if not number:
            return False
        lang = next((str(m.get("lang") or m.get("_lang")) for m in matches if m.get("lang") or m.get("_lang")), None)
        lang = lang or str(recognized.get("language") or "en")
        cards = lookup_cards(db, hint, number, lang)
        if len(cards) != 1:
            return False
        return add_candidate(db, item, cards[0], "set", position=0)
    except Exception:  # noqa: BLE001 - a hint must never fail recognition
        logger.warning("scan item %s: set hint not applied", getattr(item, "id", None), exc_info=True)
        return False


def _number_core(value) -> str:
    from services.owned_cards import number_core

    return number_core(str(value or "")) or ""


def agreement_for_item(db: Session, item: ScanJobItem, *, scanner_confident: bool | None) -> dict[str, Any]:
    """Do the scanner and CollectorVision name the same printing?

    Agreement needs all of: the scanner was confident in its own reading (or unsure only
    because it misread the regulation mark, ``_sure_but_for_regulation``, which
    reports ``agree-regulation-misread``); its
    top candidate is the one app card CollectorVision's upload answer maps to
    (same set and number, so Base Set and Base Set 2 differ); that answer scored
    at least ``AGREEMENT_MIN_CV_SCORE``; it is in the scan's language
    (``camera-other-language`` otherwise); and no other candidate has the same name
    and number (a reprint the scanner could not tell apart; one whose printed set
    size contradicts the read total is told apart, ``_set_size_tells_apart``). Anything missing or
    ambiguous is not an agreement. Never raises.
    """
    verdict: dict[str, Any] = {"agrees": False, "cardId": None, "cvScore": None, "reason": None}
    try:
        matches = [match for match in (item.matches or []) if isinstance(match, dict)]
        top = matches[0] if matches else None
        # The camera's own candidate or the reviewer's pick in first place is
        # not the scanner's answer. One looked up from the set hint is: the
        # scanner read the number, the collector named the set.
        if top is None or top.get("_source") in {"cv", "manual"}:
            verdict["reason"] = "no-scanner-answer"
            return verdict
        identification = _sidecar_identification(item)
        if identification is None:
            verdict["reason"] = "no-camera-answer"
            return verdict
        score = identification.get("score")
        verdict["cvScore"] = round(float(score), 4) if isinstance(score, (int, float)) else None
        card = cv_card_for_item(db, item)
        if card is None:
            verdict["reason"] = "camera-answer-unmapped"
            return verdict
        verdict["cardId"] = card.id
        if _other_language(item, card):
            verdict["reason"] = "camera-other-language"
            return verdict
        if str(top.get("id")) != card.id:
            verdict["reason"] = "different-card"
            return verdict
        if verdict["cvScore"] is None or verdict["cvScore"] < AGREEMENT_MIN_CV_SCORE:
            verdict["reason"] = "camera-unsure"
            return verdict
        regulation_misread = False
        if scanner_confident is False:
            if not _sure_but_for_regulation(item, matches):
                verdict["reason"] = "scanner-unsure"
                return verdict
            regulation_misread = True
        name = str(top.get("name") or "").strip().lower()
        number = _number_core(top.get("number"))
        for other in matches[1:]:
            if str(other.get("name") or "").strip().lower() != name or _number_core(other.get("number")) != number:
                continue
            if _set_size_tells_apart(item, top, other):
                continue
            verdict["reason"] = "close-second"
            return verdict
        verdict["agrees"] = True
        verdict["reason"] = "agree-regulation-misread" if regulation_misread else "agree"
        return verdict
    except Exception:  # noqa: BLE001 - agreement is advisory and must not fail recognition
        logger.warning("scan item %s: agreement not computed", getattr(item, "id", None), exc_info=True)
        verdict["reason"] = "error"
        return verdict


def _set_size_tells_apart(item: ScanJobItem, top: dict, other: dict) -> bool:
    """Whether the printed set size the scanner read rules ``other`` out.

    A candidate with the top's name and number is only a close second when the
    scanner could not tell them apart. Sandile PFL 064/094 against Sandile DEX
    64/108: the read total 094 matches the first and contradicts the second.
    On the confirmed scans (2026-12-05), 23 of 25 close seconds were told apart
    this way, and the agreed card was right in all 23; the other 2 were real
    reprints with the same set size, which stay close seconds.
    """
    try:
        from api import recognize

        recognized = item.recognized if isinstance(item.recognized, dict) else {}
        total = 2  # recognize._candidate_rank_key's order: printed total
        return (
            recognize._candidate_rank_key(recognized, top)[total] == 0
            and recognize._candidate_rank_key(recognized, other)[total] == 2
        )
    except Exception:  # noqa: BLE001 - when unsure, it stays a close second
        logger.warning("scan item %s: set size check failed", getattr(item, "id", None), exc_info=True)
        return False


def _sure_but_for_regulation(item: ScanJobItem, matches: list[dict]) -> bool:
    """Whether the scanner was unsure only because it misread the regulation mark.

    The local model reads the small regulation letter badly: on 381 confirmed
    scans (2026-12-05), 31 were held back only by a regulation mark that
    contradicted the top candidate (read as "G", "EN", "E", "1" or "0" for an
    "I"), and the top candidate was right in all 31. Set and number already
    name one printing, which has one regulation mark, so the mark adds nothing
    once they match.

    True when the scanner's top candidate contradicts the read regulation mark
    and nothing else, its number and its set or printed total are confirmed,
    and the scanner's own decision, rerun without the regulation mark, is sure
    of that same candidate. Agreement still needs the camera to name it too.
    """
    try:
        from api import recognize

        recognized = item.recognized if isinstance(item.recognized, dict) else {}
        if not str(recognized.get("regulation_mark") or "").strip() or not matches:
            return False
        candidates = [{**match, "_lang": match.get("_lang") or match.get("lang")} for match in matches]
        top = candidates[0]
        key = recognize._candidate_rank_key(recognized, top)
        regulation = 4  # recognize._candidate_rank_key's order
        if key[regulation] != 2 or any(score == 2 for index, score in enumerate(key) if index != regulation):
            return False
        without = {name: value for name, value in recognized.items() if name != "regulation_mark"}
        signals = recognize._confirmed_identity_signals(without, top)
        if "number" not in signals or not signals.intersection({"set", "total"}):
            return False
        sure, _decision = recognize._metadata_decision(without, candidates)
        if not sure:
            return False
        ranked = sorted(candidates, key=lambda card: recognize._candidate_rank_key(without, card))
        return str(ranked[0].get("id")) == str(top.get("id"))
    except Exception:  # noqa: BLE001 - advisory: an error keeps the scan in review
        logger.warning("scan item %s: regulation check failed", getattr(item, "id", None), exc_info=True)
        return False


def record_agreement(db: Session, item: ScanJobItem, *, scanner_confident: bool | None) -> dict[str, Any]:
    """Store ``agreement_for_item`` on ``item.recognized`` as ``_agreement``."""
    verdict = agreement_for_item(db, item, scanner_confident=scanner_confident)
    recognized = dict(item.recognized) if isinstance(item.recognized, dict) else {}
    recognized["_agreement"] = verdict
    if scanner_confident is not None:
        recognized["_identity_confident"] = bool(scanner_confident)
    item.recognized = recognized
    return verdict


def backfill_agreement(db: Session, *, job_id: int | None = None) -> int:
    """Record agreement on unreviewed, recognised scans that predate it; the count agreeing."""
    query = db.query(ScanJobItem).filter(
        ScanJobItem.resolved.is_(False), ScanJobItem.status == "done", ScanJobItem.image_path.isnot(None)
    )
    if job_id is not None:
        query = query.filter(ScanJobItem.job_id == job_id)
    agreeing = 0
    for item in query.all():
        recognized = item.recognized if isinstance(item.recognized, dict) else {}
        verdict = record_agreement(db, item, scanner_confident=recognized.get("_identity_confident"))
        agreeing += bool(verdict.get("agrees"))
    db.commit()
    return agreeing


def reidentify_in_scan_language(db: Session, item: ScanJobItem) -> str:
    """Redo CollectorVision's upload answer within the scan's language.

    For scans uploaded before the upload-time match was limited to the Live
    scan session's language: when the stored answer is a card in another
    language, identify the stored photo again within the session's language,
    replace the answer's id, name and score in the straighten sidecar (keeping
    the old answer as ``previousIdentification``), drop the
    camera candidate it added, offer the new one and record agreement again.
    The crop and its orientation are left alone. Returns what happened:
    ``no-session-language``, ``no-camera-answer``, ``same-language`` or
    ``reidentified``. The caller commits.
    """
    from services import cv_crop
    from services.scan_storage import (
        _write_straighten_manifest,
        resolve_scan_path,
        straighten_manifest_path,
        stored_capture_language,
    )

    if not item.image_path:
        return "no-camera-answer"
    image_path = resolve_scan_path(item.image_path)
    lang = stored_capture_language(image_path)
    if not lang:
        return "no-session-language"
    manifest_path = straighten_manifest_path(image_path)
    if not manifest_path.is_file():
        return "no-camera-answer"
    manifest = json.loads(manifest_path.read_text())
    identification = manifest.get("identification")
    if not isinstance(identification, dict) or not identification.get("id"):
        return "no-camera-answer"
    record = cv_crop.catalog_record(str(identification["id"]))
    if record is not None and str(record.get("lang") or "").lower() == lang:
        return "same-language"

    from PIL import Image

    with Image.open(image_path) as opened:
        rgb = opened.convert("RGB")
    proposal = cv_crop.propose_with_collectorvision(rgb, languages=[lang])
    fresh = proposal.identification if proposal is not None else None
    # The answer it replaces stays in the sidecar, so the change is traceable.
    manifest["previousIdentification"] = identification
    manifest["identification"] = (
        {
            **identification,
            **fresh.as_dict(),
            "languages": [lang],
        }
        if fresh is not None
        else None
    )
    _write_straighten_manifest(image_path, manifest)

    item.matches = [
        {key: value for key, value in match.items() if key != "_camera"}
        for match in (item.matches or [])
        if isinstance(match, dict) and match.get("_source") != "cv"
    ]
    add_cv_candidate(db, item)
    recognized = item.recognized if isinstance(item.recognized, dict) else {}
    record_agreement(db, item, scanner_confident=recognized.get("_identity_confident"))
    return "reidentified"
