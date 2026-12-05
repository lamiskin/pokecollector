"""Redo CollectorVision's upload answers on pending scans within the scan's language.

Before 2026-12-05 the upload-time match searched every CollectorVision
catalogue, so an English Live scan could be answered with the Japanese release
of the same artwork. That answer showed up as a Japanese candidate and blocked
agreement (Auto-approved). This re-identifies unreviewed scans whose stored
answer is in a different language from their Live scan session, and reports
how agreement changed. Scans without a session language are left alone.

    ./scripts/instance.sh dev exec backend python -m scripts.reidentify_scan_language [--job N]
"""

from __future__ import annotations

import argparse
import collections

from database import SessionLocal
from models import ScanJobItem
from services.scan_candidates import reidentify_in_scan_language


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--job", type=int, default=None, help="only this scan job")
    args = parser.parse_args()

    db = SessionLocal()
    try:
        query = db.query(ScanJobItem).filter(
            ScanJobItem.resolved.is_(False),
            ScanJobItem.status == "done",
            ScanJobItem.image_path.isnot(None),
        )
        if args.job is not None:
            query = query.filter(ScanJobItem.job_id == args.job)
        outcomes: collections.Counter[str] = collections.Counter()
        before = after = 0
        for item in query.order_by(ScanJobItem.id).all():
            agreed = bool(((item.recognized or {}).get("_agreement") or {}).get("agrees"))
            outcome = reidentify_in_scan_language(db, item)
            outcomes[outcome] += 1
            if outcome == "reidentified":
                now = bool(((item.recognized or {}).get("_agreement") or {}).get("agrees"))
                before += agreed
                after += now
                print(f"job {item.job_id} photo {item.position + 1}: agrees {agreed} -> {now}")
        db.commit()
        print(dict(outcomes))
        print(f"re-identified scans agreeing: {before} before, {after} after")
    finally:
        db.close()


if __name__ == "__main__":
    main()
