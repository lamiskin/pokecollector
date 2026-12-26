import unittest
from types import SimpleNamespace

from services.card_mechanics import is_normal_card


def normal(name, suffix=None, stage="Basic"):
    return is_normal_card(SimpleNamespace(name=name, suffix=suffix, stage=stage))


class NormalCardTests(unittest.TestCase):
    def test_ordinary_cards(self):
        for name in ("Snorlax", "Hop's Snorlax", "Snorlax δ", "Calyrex", "Toxapex", "Irokex", "Sylveon",
                     "Unown V", "Unown [V]", "Omastar", "メガニウム", "かがやくリザードン", None):
            with self.subTest(name):
                self.assertTrue(normal(name))
        self.assertTrue(normal("Absol", suffix="Prime"))
        self.assertTrue(normal("Absol G", suffix="SP"))

    def test_labelled_special_cards(self):
        for suffix in ("ex", "EX", "GX", "V", "TAG TEAM-GX", "Legend"):
            with self.subTest(suffix):
                self.assertFalse(normal("Snorlax", suffix=suffix))
        for stage in ("VMAX", "VSTAR", "V-UNION", "MEGA", "BREAK", "TURBO", "LEVEL-UP"):
            with self.subTest(stage):
                self.assertFalse(normal("Snorlax", stage=stage))
        self.assertFalse(normal("Unown V", suffix="V"))

    def test_special_cards_known_only_by_name(self):
        for name in ("Pikachu GX", "Alolan Ninetales-GX", "Rayquaza ex", "Mega-Gengar-ex", "Arceus VSTAR",
                     "Snorlax LV.X", "モルペコV-UNION", "リザードンV", "Flygon Ex（デルタ種）", "メガリザードンXex", "ナッシーex[Exeggutor]"):
            with self.subTest(name):
                self.assertFalse(normal(name))


if __name__ == "__main__":
    unittest.main()
