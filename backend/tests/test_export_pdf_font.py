import os
import unittest

try:
    from api import export
except ImportError:  # reportlab / FastAPI not installed
    export = None


@unittest.skipIf(export is None, "backend dependencies are not installed")
class PdfFontTests(unittest.TestCase):
    def test_windows_1252_text_keeps_the_default_font(self):
        for text in ("Pikachu", "Pokémon Électrique", "Œuf €5"):
            self.assertIsNone(export._pdf_font(text, "en"), text)

    def test_asian_text_keeps_the_asian_fonts(self):
        self.assertEqual(export._pdf_font("ピカチュウ", "ja"), "HeiseiKakuGo-W5")
        self.assertEqual(export._pdf_font("Nidoran♀", "en"), "HeiseiKakuGo-W5")

    @unittest.skipUnless(
        export is not None and os.path.isfile(export._LATIN_FONT_PATH),
        "DejaVu font is not installed",
    )
    def test_other_letters_get_a_font_that_holds_them(self):
        from reportlab.pdfbase import pdfmetrics

        for text in ("Łódź", "Győző", "Čeština", "Pokémon δ"):
            font = export._pdf_font(text, "pl")
            self.assertEqual(font, "DejaVuSans", text)
            glyphs = pdfmetrics.getFont(font).face.charToGlyph
            self.assertTrue(all(ord(char) in glyphs for char in text), text)


if __name__ == "__main__":
    unittest.main()
