#!/usr/bin/env python3
"""Measure the scanner and CollectorVision against the labelled scan corpus.

The corpus (``SCAN_CORPUS_DIR``, services/scan_corpus.py) keeps every reviewed
scan with the card the reviewer confirmed. This turns it into the numbers the
Live scan plan needs (docs/FORK_LIVE_CAPTURE_PLAN.md, phases 2-3):

* **scanner**: top pick right; the confirmed card anywhere among the
  candidates; where the confirmed card came from (scanner, camera, reviewer's
  pick, custom card);
* **CollectorVision at upload** (the straighten sidecar's answer) and **live**
  (the camera's answer when the card was captured), each mapped to one app card;
* **agreement**, the Auto-approved gate: how often the scanner's top pick and
  CollectorVision's upload answer name the same card, and how often that agreed
  card is right (precision), overall and by confidence;
* breakdowns by Live scan vs lab, phone vs desktop, card language and the
  scanner model that read the card (label v3 on), and the
  entries worth a look (agreed but confirmed as something else: perhaps a review
  slip; or the confirmed card never offered by the scanner).

Run inside the instance (it reads the catalogue and CollectorVision):

    ./scripts/instance.sh dev exec backend python -m scripts.scan_corpus_eval [--user 1] [--json out.json]

Read-only: it never changes the corpus or the database.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path


def _rate(hits: int, total: int) -> str:
    return f"{hits}/{total} ({hits / total:.0%})" if total else "0/0"


def _map(db, match: dict | None):
    from services import owned_cards

    if not match or not match.get("number"):
        return None
    card = owned_cards.map_match(db, match)
    return card.id if card else None


def evaluate(root: Path, *, user: int | None = None) -> dict:
    from database import SessionLocal
    from services import cv_crop

    rows = []
    with SessionLocal() as db:
        for label_path in sorted(root.glob("u*/*/label.json")):
            if user is not None and label_path.parent.parent.name != f"u{user}":
                continue
            label = json.loads(label_path.read_text())
            truth = (label.get("confirmed") or {}).get("id")
            matches = (label.get("scanner") or {}).get("matches") or []
            scanner_top = matches[0].get("id") if matches else None
            cv_upload = None
            cv_upload_score = None
            straighten = label_path.parent / "straighten.json"
            if straighten.is_file():
                identification = (json.loads(straighten.read_text()).get("identification") or {})
                if identification.get("id"):
                    cv_upload_score = identification.get("score")
                    cv_upload = _map(db, cv_crop.catalog_record(str(identification["id"])))
            identity = ((label.get("capture") or {}).get("identity")) or None
            cv_live = _map(db, identity) if identity else None
            capture = label.get("capture") or {}
            used = (((label.get("system") or {}).get("scanner") or {}).get("used")) or {}
            rows.append({
                "item": label.get("item"),
                "outcome": label.get("outcome"),
                "dismissReason": label.get("dismissReason"),
                "truth": truth,
                "truthName": (label.get("confirmed") or {}).get("name"),
                "lang": (label.get("confirmed") or {}).get("lang"),
                "scannerTop": scanner_top,
                "truthOffered": truth in {m.get("id") for m in matches} if truth else None,
                "truthSource": (label.get("review") or {}).get("candidateSource"),
                "cvUpload": cv_upload,
                "cvUploadScore": cv_upload_score,
                "cvLive": cv_live,
                "liveScore": (identity or {}).get("score"),
                "mode": (capture.get("session") or {}).get("mode") or "unknown",
                "device": {True: "phone", False: "desktop"}.get((capture.get("device") or {}).get("phone"), "unknown"),
                # Labels before v3 do not say which model read the card.
                "model": "/".join(filter(None, (used.get("provider"), used.get("model")))) or "unknown",
                # The verdict review grouped this scan by (recognized._agreement);
                # None before phase 2 recorded it.
                "autoApproved": (((label.get("scanner") or {}).get("recognized") or {}).get("_agreement") or {}).get("agrees"),
            })

    labelled = [row for row in rows if row["outcome"] == "confirmed" and row["truth"]]

    def summary(subset: list[dict]) -> dict:
        n = len(subset)
        agreed = [r for r in subset if r["scannerTop"] and r["scannerTop"] == r["cvUpload"]]
        by_score = defaultdict(lambda: [0, 0])
        for r in agreed:
            score = r["cvUploadScore"]
            band = "unknown" if score is None else ("≥0.85" if score >= 0.85 else "0.75–0.85" if score >= 0.75 else "<0.75")
            by_score[band][0] += r["scannerTop"] == r["truth"]
            by_score[band][1] += 1
        return {
            "labelled": n,
            "scannerTopRight": _rate(sum(r["scannerTop"] == r["truth"] for r in subset), n),
            "truthOffered": _rate(sum(bool(r["truthOffered"]) for r in subset), n),
            "cvUploadRight": _rate(sum(r["cvUpload"] == r["truth"] for r in subset), sum(r["cvUpload"] is not None for r in subset)),
            "cvLiveRight": _rate(sum(r["cvLive"] == r["truth"] for r in subset), sum(r["cvLive"] is not None for r in subset)),
            "agreed": _rate(len(agreed), n),
            "agreedRight": _rate(sum(r["scannerTop"] == r["truth"] for r in agreed), len(agreed)),
            "agreedRightByScore": {band: _rate(*value) for band, value in sorted(by_score.items())},
            # The stored verdict (phase 2 on): how often a scan was Auto-approved
            # and how often that card was the one confirmed. Phase 3's gate.
            "autoApproved": _rate(sum(r["autoApproved"] is True for r in subset), sum(r["autoApproved"] is not None for r in subset)),
            "autoApprovedRight": _rate(
                sum(r["autoApproved"] is True and r["scannerTop"] == r["truth"] for r in subset),
                sum(r["autoApproved"] is True for r in subset),
            ),
            "truthSource": dict(Counter(r["truthSource"] or "unknown" for r in subset)),
        }

    breakdowns = {}
    for key in ("mode", "device", "lang", "model"):
        groups = defaultdict(list)
        for row in labelled:
            groups[row[key] or "unknown"].append(row)
        breakdowns[key] = {value: summary(group) for value, group in sorted(groups.items())}

    look = [
        {**row, "why": why}
        for row in labelled
        for why in (
            ["agreed, confirmed as another card (review slip?)"] if row["scannerTop"] == row["cvUpload"] != row["truth"] and row["cvUpload"] else []
        ) + (["confirmed card was not offered by the scanner"] if row["truthOffered"] is False and row["truthSource"] != "custom" else [])
    ]
    return {
        "entries": len(rows),
        "outcomes": dict(Counter(row["outcome"] for row in rows)),
        "dismissReasons": dict(Counter(row["dismissReason"] or "unknown" for row in rows if row["outcome"] == "dismissed")),
        "overall": summary(labelled),
        "by": breakdowns,
        "lookAt": look,
        "rows": rows,
    }


def _print(result: dict) -> None:
    overall = result["overall"]
    print(f"Scan corpus: {result['entries']} entries {result['outcomes']}")
    if result["dismissReasons"]:
        print(f"  dismissed because: {result['dismissReasons']}")
    print(f"  labelled (confirmed): {overall['labelled']}")
    for key in ("scannerTopRight", "truthOffered", "cvUploadRight", "cvLiveRight", "agreed", "agreedRight", "autoApproved", "autoApprovedRight"):
        print(f"  {key:16} {overall[key]}")
    print(f"  agreedRightByScore {overall['agreedRightByScore']}")
    print(f"  truthSource      {overall['truthSource']}")
    for key, groups in result["by"].items():
        for value, stats in groups.items():
            print(f"  by {key}={value}: n={stats['labelled']} scanner {stats['scannerTopRight']} · agreed-right {stats['agreedRight']}")
    if result["lookAt"]:
        print("  worth a look:")
        for row in result["lookAt"]:
            print(f"    item {row['item']} {row['truthName']} ({row['truth']}): {row['why']}")


def main(argv: list[str] | None = None) -> int:
    from services.scan_corpus import corpus_root

    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", type=Path, default=None, help="corpus directory (default: SCAN_CORPUS_DIR)")
    parser.add_argument("--user", type=int, default=None, help="only this user's entries")
    parser.add_argument("--json", type=Path, default=None, help="also write the full result here")
    args = parser.parse_args(argv)
    root = args.root or corpus_root()
    if root is None or not root.is_dir():
        print("No scan corpus: set SCAN_CORPUS_DIR.", file=sys.stderr)
        return 1
    result = evaluate(root, user=args.user)
    _print(result)
    if args.json:
        args.json.write_text(json.dumps(result, indent=2, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
