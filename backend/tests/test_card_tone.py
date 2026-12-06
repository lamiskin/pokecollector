"""Colour matching a card photo to its catalogue image (services/card_tone.py)."""

import unittest

try:
    # card_tone resizes with OpenCV, which only the Live scan image installs.
    import cv2  # noqa: F401
    import numpy as np
    from PIL import Image

    from services import card_tone
    from tests.test_card_register import _reference

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _dull(reference, gain=(0.75, 0.82, 0.95), lift=0.12):
    """A warm, hazy, low-contrast 'photo' of the same card."""
    pixels = reference.astype(np.float64) / 255.0
    pixels = pixels * np.array(gain) * (1 - lift) + lift
    return (np.clip(pixels, 0, 1) * 255 + 0.5).astype(np.uint8)


def _error(a, b):
    return float(np.abs(np.asarray(a, np.float64) - np.asarray(b, np.float64)).mean())


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class MatchToReferenceTests(unittest.TestCase):
    def test_a_cast_and_haze_are_corrected_towards_the_catalogue(self):
        reference = _reference()
        photo = _dull(reference)
        matched = card_tone.match_to_reference(Image.fromarray(photo), Image.fromarray(reference))
        self.assertIsNotNone(matched)
        self.assertEqual(matched.size, (photo.shape[1], photo.shape[0]))
        before, after = _error(photo, reference), _error(matched, reference)
        self.assertLess(after, before * 0.35)

    def test_works_at_a_different_size_from_the_reference(self):
        reference = _reference()
        photo = np.asarray(Image.fromarray(_dull(reference)).resize((420, 578)))
        matched = card_tone.match_to_reference(Image.fromarray(photo), Image.fromarray(reference))
        self.assertIsNotNone(matched)
        self.assertEqual(matched.size, (420, 578))

    def test_an_already_matching_photo_barely_changes(self):
        reference = _reference()
        matched = card_tone.match_to_reference(Image.fromarray(reference), Image.fromarray(reference))
        self.assertLess(_error(matched, reference), 3.0)

    def test_abstains_on_an_absurd_fit(self):
        reference = _reference()
        black = np.zeros_like(reference)
        self.assertIsNone(card_tone.match_to_reference(Image.fromarray(black), Image.fromarray(reference)))

    def test_never_raises(self):
        self.assertIsNone(card_tone.match_to_reference(None, None))


if __name__ == "__main__":
    unittest.main()
