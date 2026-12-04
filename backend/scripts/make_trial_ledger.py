"""Generate the review-study trial ledger.

The study compares two review defaults — the processed crop and the original
upload — on a fixed mixture of capture challenges. The schedule is written once
per seed, before any presentation is staged, so the strata counts cannot drift
while the study runs. Every row is a presentation that must be accounted for,
including one that ends up staging nothing.

Strata and counts (per block, full study)::

    easy           8
    sleeved_glare  8
    rotated        8
    dim_shadow     8
    removal        4
    replacement    2
    neighbour      2
    ----------------
    total         40

Three blocks by default (120 presentations). ``--short`` uses the 24-presentation
schedule (4/4/4/4/4/2/2) and one block unless ``--blocks`` is given explicitly.

``removal`` presentations carry a ``challenge_action`` hold of 200 ms or 350 ms.
The split is balanced across the corpus (six of each at 120 rows, two of each at
the short 24) and the assignment is shuffled, so neither hold is confounded with
stratum order or block.

Usage::

    python -m scripts.make_trial_ledger --seed 20261129 \
        --blocks 3 --per-block 40 --out trials.json

    python -m scripts.make_trial_ledger --seed 20261129 --short --out trials.json

The output is deterministic for a seed: the same arguments always produce a
byte-identical file, and nothing time-dependent is written into it.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path

SCHEMA = "capture-review-trials/1"

# Order matters only for readability of the source table; rows are shuffled
# before they are numbered.
STRATA = (
    "easy",
    "sleeved_glare",
    "rotated",
    "dim_shadow",
    "removal",
    "replacement",
    "neighbour",
)

FULL_PER_BLOCK = {
    "easy": 8,
    "sleeved_glare": 8,
    "rotated": 8,
    "dim_shadow": 8,
    "removal": 4,
    "replacement": 2,
    "neighbour": 2,
}

SHORT_PER_BLOCK = {
    "easy": 4,
    "sleeved_glare": 4,
    "rotated": 4,
    "dim_shadow": 4,
    "removal": 4,
    "replacement": 2,
    "neighbour": 2,
}

DEFAULT_BLOCKS = 3
SHORT_BLOCKS = 1
HOLD_OPTIONS_MS = (200, 350)

# Fields a later stage fills in. They are present and empty on every row so the
# ledger, the event log and the analysis join on one fixed shape.
EMPTY_ROW_FIELDS = {
    "intended_card_id": "",
    "start_event_id": "",
    "end_event_id": "",
    "staged_item_ids": [],
    "protocol_deviation": "",
}


def _table(short: bool) -> dict:
    return dict(SHORT_PER_BLOCK if short else FULL_PER_BLOCK)


def _block_rng(seed: int, block: int) -> random.Random:
    # A string seed is hashed deterministically by CPython (sha512), and gives
    # each block an independent stream: adding a block cannot reshuffle the
    # earlier ones.
    return random.Random(f"{seed}:block:{block}")


def _balanced_holds(count: int) -> list[int]:
    """200 ms and 350 ms as evenly as possible, with 200 taking the odd one."""
    if count <= 0:
        return []
    low = (count + 1) // 2
    return [HOLD_OPTIONS_MS[0]] * low + [HOLD_OPTIONS_MS[1]] * (count - low)


def build_schedule(seed: int, blocks: int = DEFAULT_BLOCKS, per_block=None, short: bool = False) -> dict:
    """Build the ledger payload. Pure: no clock, no filesystem."""
    if blocks < 1:
        raise ValueError("--blocks must be at least 1")
    table = _table(short)
    expected = sum(table.values())
    if per_block is not None and per_block != expected:
        raise ValueError(
            f"--per-block {per_block} does not match the "
            f"{'short' if short else 'full'} stratum table ({expected})"
        )

    # Rows are collected per block first, then the removal holds are assigned
    # across the whole corpus so the 200/350 split is balanced globally rather
    # than per block.
    per_block_rows: list[list[dict]] = []
    for block in range(1, blocks + 1):
        strata = [
            stratum
            for stratum in STRATA
            for _ in range(table[stratum])
        ]
        _block_rng(seed, block).shuffle(strata)
        rows = []
        for order, stratum in enumerate(strata, start=1):
            rows.append({
                "trial_id": f"B{block}-{order:03d}",
                "block": block,
                "stratum": stratum,
                "order": order,
                "intended_card_id": EMPTY_ROW_FIELDS["intended_card_id"],
                "challenge_action": {},
                "start_event_id": EMPTY_ROW_FIELDS["start_event_id"],
                "end_event_id": EMPTY_ROW_FIELDS["end_event_id"],
                "staged_item_ids": list(EMPTY_ROW_FIELDS["staged_item_ids"]),
                "protocol_deviation": EMPTY_ROW_FIELDS["protocol_deviation"],
            })
        per_block_rows.append(rows)

    removal_rows = [
        row
        for rows in per_block_rows
        for row in rows
        if row["stratum"] == "removal"
    ]
    holds = _balanced_holds(len(removal_rows))
    random.Random(f"{seed}:removal-holds").shuffle(holds)
    for row, hold_ms in zip(removal_rows, holds):
        row["challenge_action"] = {"hold_ms": hold_ms}

    trials = [row for rows in per_block_rows for row in rows]
    return {
        "schema": SCHEMA,
        "seed": seed,
        "blocks": blocks,
        "per_block": expected,
        "mode": "short" if short else "full",
        "strata_per_block": table,
        "trial_count": len(trials),
        "removal_holds": {
            str(hold): sum(
                1 for row in removal_rows
                if row["challenge_action"].get("hold_ms") == hold
            )
            for hold in HOLD_OPTIONS_MS
        },
        "trials": trials,
    }


def write_ledger(payload: dict, path: Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def summarise(payload: dict) -> str:
    counts = {}
    for row in payload["trials"]:
        counts[row["stratum"]] = counts.get(row["stratum"], 0) + 1
    strata = ", ".join(f"{name} {counts.get(name, 0)}" for name in STRATA)
    holds = ", ".join(
        f"{hold} ms × {count}"
        for hold, count in payload["removal_holds"].items()
    )
    return (
        f"{payload['trial_count']} trials "
        f"({payload['blocks']} block(s) × {payload['per_block']}); "
        f"{strata}; removal holds {holds}"
    )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, required=True, help="schedule seed (reproducible)")
    parser.add_argument(
        "--blocks",
        type=int,
        default=None,
        help=f"number of blocks (default {DEFAULT_BLOCKS}; {SHORT_BLOCKS} with --short)",
    )
    parser.add_argument(
        "--per-block",
        type=int,
        default=None,
        help="presentations per block; must match the stratum table",
    )
    parser.add_argument(
        "--short",
        action="store_true",
        help="use the 24-presentation stratum table (4/4/4/4/4/2/2)",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("trials.json"),
        help="output path (default ./trials.json)",
    )
    args = parser.parse_args(argv)

    blocks = args.blocks if args.blocks is not None else (SHORT_BLOCKS if args.short else DEFAULT_BLOCKS)
    try:
        payload = build_schedule(
            seed=args.seed,
            blocks=blocks,
            per_block=args.per_block,
            short=args.short,
        )
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2

    path = write_ledger(payload, args.out)
    print(f"wrote {path}: {summarise(payload)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
