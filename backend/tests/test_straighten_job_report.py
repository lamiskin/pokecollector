"""The straighten report must tell captures from derived files beside them."""

import tempfile
import unittest
from pathlib import Path

try:
    from scripts.straighten_job_report import collect_pairs

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "report dependencies are not installed")
class StraightenJobReportTests(unittest.TestCase):
    def test_derived_crop_cache_and_artifacts_are_not_skipped_captures(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            job_dir = Path(temp_dir)
            stem = "a" * 32
            (job_dir / f"{stem}.jpg").write_bytes(b"capture")
            (job_dir / f"{stem}.geometry.json").write_text("{}")
            (job_dir / f"{stem}.straight-cv1-0123456789abcdef.jpg").write_bytes(b"crop")
            (job_dir / f"{stem}.crop-{'b' * 64}.jpg").write_bytes(b"full")
            (job_dir / f"{stem}.crop-{'b' * 64}.thumb.jpg").write_bytes(b"thumb")
            (job_dir / f"{stem}.crop-{'b' * 64}.json").write_text("{}")
            # Negative control: a real capture with no geometry sidecar is still
            # reported as skipped.
            stray = job_dir / "stray.jpg"
            stray.write_bytes(b"capture")

            pairs, skipped = collect_pairs(job_dir)

        self.assertEqual([pair[0] for pair in pairs], [stem])
        self.assertEqual(skipped, [stray])


if __name__ == "__main__":
    unittest.main()
