"""Behavioural tests for the review-study trial ledger.

The whole point of the ledger is that the schedule is fixed before the study
starts: same seed → same file, exact stratum counts per block, and the removal
hold split balanced across the corpus. These are asserted directly rather than
on a string snapshot.
"""

import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path

from scripts import make_trial_ledger as ledger

FULL_TABLE = {
    "easy": 8,
    "sleeved_glare": 8,
    "rotated": 8,
    "dim_shadow": 8,
    "removal": 4,
    "replacement": 2,
    "neighbour": 2,
}
SHORT_TABLE = {"easy": 4, "sleeved_glare": 4, "rotated": 4, "dim_shadow": 4,
               "removal": 4, "replacement": 2, "neighbour": 2}


def _strata_per_block(payload):
    counts = {}
    for row in payload["trials"]:
        block = row["block"]
        counts.setdefault(block, Counter())[row["stratum"]] += 1
    return {block: dict(counter) for block, counter in counts.items()}


class TrialLedgerTests(unittest.TestCase):
    def test_same_seed_is_byte_identical(self):
        first = ledger.build_schedule(seed=20261129, blocks=3, per_block=40)
        second = ledger.build_schedule(seed=20261129, blocks=3, per_block=40)
        self.assertEqual(
            json.dumps(first, sort_keys=True),
            json.dumps(second, sort_keys=True),
        )

    def test_a_different_seed_orders_the_schedule_differently(self):
        first = ledger.build_schedule(seed=1, blocks=3)
        second = ledger.build_schedule(seed=2, blocks=3)
        self.assertNotEqual(
            [row["stratum"] for row in first["trials"]],
            [row["stratum"] for row in second["trials"]],
        )

    def test_full_schedule_has_120_presentations_with_the_stratum_counts(self):
        payload = ledger.build_schedule(seed=7, blocks=3, per_block=40)

        self.assertEqual(payload["trial_count"], 120)
        self.assertEqual(payload["blocks"], 3)
        self.assertEqual(payload["per_block"], 40)
        self.assertEqual(payload["mode"], "full")
        self.assertEqual(len(payload["trials"]), 120)
        self.assertEqual(payload["strata_per_block"], FULL_TABLE)

        per_block = _strata_per_block(payload)
        self.assertEqual(sorted(per_block), [1, 2, 3])
        for counts in per_block.values():
            self.assertEqual(counts, FULL_TABLE)

        # Every row carries the analysis shape, empty until the run fills it.
        for row in payload["trials"]:
            self.assertEqual(row["intended_card_id"], "")
            self.assertEqual(row["start_event_id"], "")
            self.assertEqual(row["end_event_id"], "")
            self.assertEqual(row["staged_item_ids"], [])
            self.assertEqual(row["protocol_deviation"], "")

    def test_trial_ids_follow_the_presentation_order_within_each_block(self):
        payload = ledger.build_schedule(seed=11, blocks=3)

        self.assertEqual(len({row["trial_id"] for row in payload["trials"]}), 120)
        for block in (1, 2, 3):
            rows = sorted(
                (row for row in payload["trials"] if row["block"] == block),
                key=lambda row: row["order"],
            )
            self.assertEqual([row["order"] for row in rows], list(range(1, 41)))
            for row in rows:
                self.assertEqual(row["trial_id"], f"B{block}-{row['order']:03d}")

    def test_removal_holds_are_six_of_each_across_the_corpus(self):
        payload = ledger.build_schedule(seed=99, blocks=3)
        removal_rows = [row for row in payload["trials"] if row["stratum"] == "removal"]

        self.assertEqual(len(removal_rows), 12)
        holds = Counter(row["challenge_action"]["hold_ms"] for row in removal_rows)
        self.assertEqual(holds, {200: 6, 350: 6})
        self.assertEqual(payload["removal_holds"], {"200": 6, "350": 6})
        # No other stratum carries a challenge action.
        for row in payload["trials"]:
            if row["stratum"] != "removal":
                self.assertEqual(row["challenge_action"], {})

    def test_short_schedule_is_24_presentations(self):
        payload = ledger.build_schedule(seed=5, blocks=1, per_block=None, short=True)

        self.assertEqual(payload["trial_count"], 24)
        self.assertEqual(payload["per_block"], 24)
        self.assertEqual(payload["mode"], "short")
        self.assertEqual(payload["strata_per_block"], SHORT_TABLE)
        self.assertEqual(dict(_strata_per_block(payload)[1]), SHORT_TABLE)
        removal_holds = Counter(
            row["challenge_action"]["hold_ms"]
            for row in payload["trials"]
            if row["stratum"] == "removal"
        )
        self.assertEqual(removal_holds, {200: 2, 350: 2})

    def test_short_mode_respects_an_explicit_block_count(self):
        payload = ledger.build_schedule(seed=5, blocks=2, short=True)
        self.assertEqual(payload["trial_count"], 48)
        self.assertEqual(_strata_per_block(payload)[2], SHORT_TABLE)
        self.assertEqual(payload["removal_holds"], {"200": 4, "350": 4})

    def test_per_block_must_match_the_table(self):
        with self.assertRaises(ValueError):
            ledger.build_schedule(seed=1, blocks=3, per_block=41)
        with self.assertRaises(ValueError):
            ledger.build_schedule(seed=1, blocks=3, per_block=40, short=True)
        with self.assertRaises(ValueError):
            ledger.build_schedule(seed=1, blocks=0)

    def test_cli_writes_json_and_short_defaults_to_one_block(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "nested" / "trials.json"
            code = ledger.main(["--seed", "42", "--short", "--out", str(out)])
            self.assertEqual(code, 0)
            payload = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(payload["trial_count"], 24)
            self.assertEqual(payload["blocks"], 1)
            self.assertEqual(payload["mode"], "short")

            # Writing the same seed again produces the identical file.
            first = out.read_bytes()
            ledger.main(["--seed", "42", "--short", "--out", str(out)])
            self.assertEqual(out.read_bytes(), first)

    def test_cli_rejects_a_mismatched_per_block(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "trials.json"
            code = ledger.main(["--seed", "42", "--per-block", "39", "--out", str(out)])
            self.assertEqual(code, 2)
            self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
