"""Rules for sort-feedback sections: pure classification, family choice, setup."""
import unittest
from types import SimpleNamespace

try:
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from database import Base
    from models import User
    from services.card_sections import (
        CardPlacementFacts, SECTIONS, card_facts, classify, owner_name,
    )
    from services.family_sections import family_sections
    from services.sort_rules import (
        DEFAULT_RULES, SPECIAL_KINDS, SortRules, TYPE_SECTIONS,
        available_sections, effective_mark, normalize_options, pool,
        rules_from_options, rules_from_state, rules_of, rules_to_state,
        special_kind,
    )
    from services.sort_setup import (
        load_saved_sort_setup, normalize_sort_setup, save_sort_options,
        save_sort_setup,
    )
    from services.sort_state import new_sort_state, normalize_sort_state

    SORT_RULES_DEPS = True
except ModuleNotFoundError:
    SORT_RULES_DEPS = False


def make_card(name="Placeholder", **overrides):
    fields = {
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [],
        "pokedex_entry_ids": None,
        "tcg_card_id": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Common",
    }
    fields.update(overrides)
    return SimpleNamespace(**fields)


def all_kinds_rules(**overrides):
    values = {
        "special_on": True,
        "kinds": frozenset(SPECIAL_KINDS),
        "holo": True,
        "character": False,
        "regional": False,
    }
    values.update(overrides)
    return SortRules(**values)


@unittest.skipUnless(SORT_RULES_DEPS, "backend test dependencies are not installed")
class SortClassifyUnchangedTests(unittest.TestCase):
    def test_classify_one_card_per_section_matches_fixed_expectations(self):
        cases = [
            ("grass", make_card("Placeholder Grass", types=["Grass"])),
            ("fire", make_card("Placeholder Fire", types=["Fire"])),
            ("water", make_card("Placeholder Water", types=["Water"])),
            ("lightning", make_card("Placeholder Lightning", types=["Lightning"])),
            ("psychic", make_card("Placeholder Psychic", types=["Psychic"])),
            ("fighting", make_card("Placeholder Fighting", types=["Fighting"])),
            ("darkness", make_card("Placeholder Darkness", types=["Darkness"])),
            ("metal", make_card("Placeholder Metal", types=["Metal"])),
            ("dragon", make_card("Placeholder Dragon", types=["Dragon"])),
            ("colorless", make_card("Placeholder Colorless", types=["Colorless"])),
            ("ex", make_card("Placeholder ex", suffix="ex", rarity="Double rare")),
            ("supporters", make_card(
                "Placeholder Supporter", supertype="Trainer", trainer_type="Supporter",
                types=None,
            )),
            ("items", make_card(
                "Placeholder Item", supertype="Trainer", trainer_type="Item",
                types=None,
            )),
            ("tools", make_card(
                "Placeholder Tool", supertype="Trainer", trainer_type="Tool",
                types=None,
            )),
            ("stadiums", make_card(
                "Placeholder Stadium", supertype="Trainer", trainer_type="Stadium",
                types=None,
            )),
            ("energy", make_card(
                "Placeholder Energy", supertype="Energy", types=None,
            )),
        ]
        self.assertEqual({section for section, _card in cases}, set(SECTIONS[:16]))
        for section, card in cases:
            with self.subTest(section=section):
                self.assertEqual(
                    classify(card),
                    CardPlacementFacts(section, None, None, None, None),
                )


@unittest.skipUnless(SORT_RULES_DEPS, "backend test dependencies are not installed")
class SortSpecialKindTests(unittest.TestCase):
    ROWS = (
        ("art", "Illustration rare"),
        ("art", "Special illustration rare"),
        ("ace", "ACE SPEC Rare"),
        ("pikachu", "Pikachu Rare"),
        ("rare", "Double rare"),
        ("rare", "Triple Rare"),
        ("rare", "Ultra Rare"),
        ("rare", "Shiny Ultra Rare"),
        ("rare", "Secret Rare"),
        ("rare", "Hyper rare"),
        ("rare", "Mega Hyper Rare"),
        ("rare", "Mega Attack Rare"),
        ("rare", "Futuristic Rare"),
        ("rare", "Black White Rare"),
        ("rare", "RGB Rare"),
        ("rare", "Full Art Trainer"),
    )

    def test_every_kind_table_row_on_and_off(self):
        for kind, rarity in self.ROWS:
            card = make_card("Placeholder", rarity=rarity)
            with self.subTest(kind=kind, rarity=rarity, enabled=True):
                rules = all_kinds_rules(kinds=frozenset({kind}))
                self.assertEqual(special_kind(card, rules), kind)
            with self.subTest(kind=kind, rarity=rarity, enabled=False):
                others = frozenset(value for value in SPECIAL_KINDS if value != kind)
                rules = all_kinds_rules(kinds=others)
                self.assertIsNone(special_kind(card, rules))

    def test_mechanic_card_never_falls_through_to_rare(self):
        card = make_card("Placeholder ex", suffix="ex", rarity="Double rare")
        rare_only = all_kinds_rules(kinds=frozenset({"rare"}))
        self.assertIsNone(special_kind(card, rare_only))
        facts = card_facts(card, rare_only)
        self.assertEqual((facts.section, facts.special_kind), ("ex", None))
        ex_on = all_kinds_rules(kinds=frozenset({"ex"}))
        self.assertEqual(special_kind(card, ex_on), "ex")
        facts = card_facts(card, ex_on)
        self.assertEqual((facts.section, facts.special_kind), ("special", "ex"))

    def test_promo_cards_and_unknown_rarity(self):
        rules = all_kinds_rules()
        plain_promo = make_card("Placeholder", rarity="Promo")
        self.assertIsNone(special_kind(plain_promo, rules))
        self.assertEqual(card_facts(plain_promo, rules).section, "fire")

        v_promo = make_card("Placeholder V", rarity="Promo")
        self.assertEqual(special_kind(v_promo, rules), "ex")
        self.assertEqual(card_facts(v_promo, rules).special_kind, "ex")
        ex_off = all_kinds_rules(kinds=frozenset({"rare"}))
        self.assertIsNone(special_kind(v_promo, ex_off))
        self.assertEqual(card_facts(v_promo, ex_off).section, "ex")

        unknown = make_card("Placeholder", rarity="Mystery Rare")
        self.assertIsNone(special_kind(unknown, rules))
        self.assertEqual(card_facts(unknown, rules).section, "fire")

    def test_ace_spec_item_and_ultra_rare_supporter_missing_kind(self):
        rules = all_kinds_rules()
        ace_item = make_card(
            "Placeholder Item", supertype="Trainer", trainer_type="Item",
            types=None, rarity="ACE SPEC Rare",
        )
        self.assertEqual(special_kind(ace_item, rules), "ace")
        self.assertEqual(card_facts(ace_item, rules).section, "special")
        off = all_kinds_rules(special_on=False, kinds=frozenset(), holo=False)
        self.assertIsNone(special_kind(ace_item, off))
        self.assertEqual(card_facts(ace_item, off).section, "items")

        supporter = make_card(
            "Placeholder Supporter", supertype="Trainer", trainer_type=None,
            types=None, rarity="Ultra Rare",
        )
        facts = card_facts(supporter, rules)
        self.assertEqual((facts.section, facts.special_kind, facts.reason),
                         ("special", "rare", None))
        asked = card_facts(supporter, off)
        self.assertEqual((asked.section, asked.reason), (None, "trainer_kind"))


@unittest.skipUnless(SORT_RULES_DEPS, "backend test dependencies are not installed")
class SortOwnerNameTests(unittest.TestCase):
    def test_owner_names_in_english_and_japanese(self):
        cases = {
            "Hop's Zacian": "Hop",
            "Team Rocket\u2019s Mewtwo": "Team Rocket",
            "N's Zorua": "N",
            "Lt. Surge's Raichu": "Lt. Surge",
            "\u30db\u30c3\u30d7\u306e\u30b6\u30b7\u30a2\u30f3": "\u30db\u30c3\u30d7",
            "\u30ed\u30b1\u30c3\u30c8\u56e3\u306e\u30df\u30e5\u30a6\u30c4\u30fc": "\u30ed\u30b1\u30c3\u30c8\u56e3",
            "N\u306e\u30be\u30ed\u30a2": "N",
        }
        for name, expected in cases.items():
            with self.subTest(name=name):
                self.assertEqual(owner_name(name), expected)

    def test_controls_are_not_owners(self):
        for name in (
            "Farfetch'd",
            "Galarian Farfetch'd",
            "Sirfetch\u2019d",
            "Hop's Bag",
            "Professor's Research",
            "\u306a\u307f\u306e\u308a\u30d4\u30ab\u30c1\u30e5\u30a6",
            "\u30aa\u30fc\u30ac\u30dd\u30f3 \u307f\u3069\u308a\u306e\u3081\u3093",
            "Mr. Mime",
            "",
            None,
        ):
            with self.subTest(name=name):
                self.assertIsNone(owner_name(name))

    def test_character_and_mechanic_precedence(self):
        ex_card = make_card(
            "Hop's Zacian ex", suffix="ex", dex_ids=[888], rarity="Double rare",
        )
        with_ex = all_kinds_rules(kinds=frozenset({"ex"}))
        facts = card_facts(ex_card, with_ex)
        self.assertEqual((facts.section, facts.special_kind), ("special", "ex"))
        self.assertEqual((facts.line_id, facts.member_key), (None, None))

        special_off = all_kinds_rules(
            special_on=False, kinds=frozenset(), holo=False, character=True,
        )
        facts = card_facts(ex_card, special_off)
        self.assertEqual(facts.section, "ex")

        bag = make_card(
            "Hop's Bag", supertype="Trainer", trainer_type="Item", types=None,
        )
        self.assertEqual(card_facts(bag, special_off).section, "items")
        self.assertEqual(card_facts(bag, all_kinds_rules(character=True)).section, "items")
        self.assertEqual(card_facts(bag, all_kinds_rules()).section, "items")


@unittest.skipUnless(SORT_RULES_DEPS, "backend test dependencies are not installed")
class SortCardFactsTests(unittest.TestCase):
    def test_meloetta_uses_card_colour_and_never_line_section(self):
        card = make_card(
            "Meloetta", dex_ids=[648], types=["Psychic"], rarity="Rare",
        )
        # classify now shares card_facts, which reads the card colour.
        self.assertEqual(classify(card).section, "psychic")
        facts = card_facts(card)
        self.assertEqual((facts.section, facts.line_id, facts.member_key),
                         ("psychic", "648", "648"))
        untyped = make_card(
            "Meloetta", dex_ids=[648], types=None, rarity="Rare",
        )
        facts = card_facts(untyped)
        self.assertEqual(
            (facts.section, facts.line_id, facts.member_key, facts.reason),
            (None, "648", "648", "colour"),
        )

    def test_special_flag_pools_and_precedence(self):
        ordinary = make_card("Placeholder", types=["Fire"], rarity="Rare")
        special_on = all_kinds_rules(kinds=frozenset({"ex"}))
        facts = card_facts(ordinary, special_on, special=True)
        self.assertEqual((facts.section, facts.special_kind), ("special", "holo"))
        self.assertEqual(pool(facts), "special-printing")
        # Off: the special flag is ignored and ordinary facts return.
        facts = card_facts(ordinary, DEFAULT_RULES, special=True)
        self.assertEqual(facts.section, "fire")
        self.assertEqual(pool(facts), "ordinary")

        ex_facts = card_facts(
            make_card("Placeholder ex", suffix="ex", rarity="Double rare"),
            special_on,
        )
        self.assertEqual(pool(ex_facts), "special-name")
        rare_facts = card_facts(
            make_card("Placeholder", rarity="Ultra Rare"),
            all_kinds_rules(),
        )
        self.assertEqual(pool(rare_facts), "special-printing")

        character = make_card("Hop's Zacian", dex_ids=[888], types=["Metal"])
        character_on = all_kinds_rules(character=True)
        facts = card_facts(character, character_on)
        self.assertEqual((facts.section, facts.line_id, facts.member_key),
                         ("character", None, None))
        self.assertEqual(card_facts(character, all_kinds_rules()).section, "metal")


@unittest.skipUnless(SORT_RULES_DEPS, "backend test dependencies are not installed")
class SortRulesTests(unittest.TestCase):
    def test_options_round_trip_and_junk(self):
        options = normalize_options({
            "special": {
                "enabled": True, "ex": False, "rare": True, "art": False,
                "ace": True, "pikachu": False, "holo": False,
            },
            "character": True,
            "regional": True,
        })
        rules = rules_from_options(options)
        self.assertEqual(rules.kinds, frozenset({"rare", "ace"}))
        self.assertFalse(rules.holo)
        self.assertTrue(rules.character)
        self.assertTrue(rules.regional)
        state = rules_to_state(rules)
        self.assertEqual(state["kinds"], ["ace", "rare"])
        self.assertTrue(state["regional"])
        self.assertEqual(rules_from_state(state), rules)
        self.assertEqual(rules_from_state(rules_to_state(DEFAULT_RULES)), DEFAULT_RULES)
        # Older saved sort states have no regional key: default it off.
        legacy_state = {
            "special_on": True, "kinds": ["ex"], "holo": True, "character": True,
        }
        self.assertEqual(
            rules_from_state(legacy_state),
            SortRules(
                special_on=True, kinds=frozenset({"ex"}), holo=True,
                character=True, regional=False,
            ),
        )

        junk = normalize_options({
            "special": {"enabled": "yes", "ex": 1, "rare": False, "holo": None},
            "character": "true",
            "regional": "true",
        })
        self.assertEqual(junk["special"], {
            "enabled": False, "ex": True, "rare": False, "art": True,
            "ace": True, "pikachu": True, "holo": True,
        })
        self.assertFalse(junk["character"])
        self.assertFalse(junk["regional"])
        self.assertEqual(normalize_options(None), normalize_options({}))
        self.assertEqual(normalize_options(["bad"]), normalize_options({}))

        # Disabled special clears kinds and holo; character/regional stay independent.
        disabled = rules_from_options({
            "special": {"enabled": False, "ex": True, "holo": True},
            "character": True,
            "regional": True,
        })
        self.assertEqual(disabled.kinds, frozenset())
        self.assertFalse(disabled.holo)
        self.assertTrue(disabled.character)
        self.assertTrue(disabled.regional)

        for malformed in (
            None, {}, {"special_on": True}, {"special_on": True, "kinds": "ex",
            "holo": True, "character": False},
            {"special_on": True, "kinds": ["unknown"], "holo": True, "character": False},
            {"special_on": True, "kinds": ["ex"], "holo": 1, "character": False},
            {"special_on": True, "kinds": ["ex"], "holo": True,
             "character": False, "regional": 1},
        ):
            with self.subTest(malformed=malformed):
                self.assertEqual(rules_from_state(malformed), DEFAULT_RULES)
        self.assertEqual(rules_of({"rules": rules}), rules)
        self.assertEqual(rules_of({"rules": rules_to_state(rules)}), DEFAULT_RULES)
        self.assertEqual(rules_of(None), DEFAULT_RULES)

    def test_available_sections_marks_and_effective_mark(self):
        mark = lambda rules, marked=(): available_sections(rules, marked)
        default = mark(DEFAULT_RULES)
        self.assertNotIn("special", default)
        self.assertNotIn("character", default)
        self.assertNotIn("regional", default)
        self.assertIn("ex", default)
        self.assertEqual(
            default, [s for s in SECTIONS if s not in {"special", "character", "regional"}],
        )

        self.assertIn("special", mark(DEFAULT_RULES, ["special"]))
        self.assertIn("character", mark(DEFAULT_RULES, ["character"]))
        self.assertIn("regional", mark(DEFAULT_RULES, ["regional"]))
        special_on = all_kinds_rules(kinds=frozenset({"ex"}))
        self.assertIn("special", mark(special_on))
        self.assertNotIn("ex", mark(special_on))
        character_on = all_kinds_rules(character=True)
        self.assertIn("character", mark(character_on))
        regional_on = all_kinds_rules(regional=True)
        self.assertIn("regional", mark(regional_on))
        self.assertNotIn("character", mark(regional_on))
        self.assertIn("ex", mark(all_kinds_rules(kinds=frozenset({"rare"}))))

        self.assertEqual(effective_mark("ex", all_kinds_rules(kinds=frozenset({"ex"}))),
                         "special")
        self.assertEqual(effective_mark("ex", all_kinds_rules(kinds=frozenset({"rare"}))),
                         "ex")
        self.assertEqual(effective_mark("fire", all_kinds_rules(kinds=frozenset({"ex"}))),
                         "fire")
        self.assertEqual(effective_mark("special", DEFAULT_RULES), "special")

    def test_family_sections_rules(self):
        def member(key, section, name="Variant", card_id=1, line_id="1", lang="en"):
            return {
                "line_id": line_id, "lang": lang, "member_key": key,
                "section": section, "name": name, "card_id": card_id,
            }

        def anchor(section, binder_id=1, page=1, line_id="1", lang="en", copy_section=None):
            return {
                "line_id": line_id, "lang": lang, "section": section,
                "copy_section": section if copy_section is None else copy_section,
                "binder_id": binder_id, "page": page,
            }

        # Anchor beats an earlier stage; special/character anchors are ignored.
        members = [member("1", "fire"), member("2", "water")]
        result = family_sections(members, [anchor("water")])
        self.assertEqual(result[("1", "en")], "water")
        result = family_sections(members, [anchor("special"), anchor("character")])
        self.assertEqual(result[("1", "en")], "fire")
        # Most anchors wins; tie picks lowest (binder_id, page).
        result = family_sections(members, [
            anchor("water", 1, 1), anchor("fire", 2, 1),
        ])
        self.assertEqual(result[("1", "en")], "water")
        result = family_sections(members, [
            anchor("water", 1, 1), anchor("water", 1, 2), anchor("fire", 1, 1),
        ])
        self.assertEqual(result[("1", "en")], "water")

        # Earliest stage beats later; form keys use their base depth.
        self.assertEqual(
            family_sections([member("1", "fire"), member("2", "water")], [])[("1", "en")],
            "fire",
        )
        self.assertEqual(
            family_sections([
                member("1:alola", "fire"), member("2", "water"),
            ], [])[("1", "en")],
            "fire",
        )
        # Later colour is not borrowed; answer fills only a missing stage colour.
        self.assertIsNone(
            family_sections([member("1", None), member("2", "water")], [])[("1", "en")]
        )
        self.assertEqual(
            family_sections(
                [member("1", None), member("2", "water")],
                [],
                {("1", "en"): "fire"},
            )[("1", "en")],
            "fire",
        )
        self.assertEqual(
            family_sections(
                [member("1", "fire"), member("2", "water")],
                [],
                {("1", "en"): "water"},
            )[("1", "en")],
            "fire",
        )
        # Invalid answer sections are ignored like invalid anchors.
        self.assertIsNone(
            family_sections([member("1", None)], [], {("1", "en"): "special"})[("1", "en")]
        )
        # Languages stay separate.
        result = family_sections([
            member("1", "fire", lang="en"),
            member("1", "water", lang="ja"),
        ], [])
        self.assertEqual(result[("1", "en")], "fire")
        self.assertEqual(result[("1", "ja")], "water")

        # Among cards at the earliest depth: plain species name first, then id.
        result = family_sections([
            member("1", "water", name="Bulbasaur", card_id=5),
            member("1", "fire", name="Variant", card_id=2),
        ], [])
        self.assertEqual(result[("1", "en")], "water")
        result = family_sections([
            member("1", "fire", name="Variant", card_id=10),
            member("1", "water", name="Other", card_id=2),
        ], [])
        self.assertEqual(result[("1", "en")], "water")

        # A family of one follows the same rules.
        single = [member("648", "psychic", line_id="648")]
        self.assertEqual(family_sections(single, [])[("648", "en")], "psychic")
        colourless = [member("648", None, line_id="648")]
        self.assertIsNone(family_sections(colourless, [])[("648", "en")])

    def test_family_sections_anchor_needs_matching_printed_colour(self):
        def member(key, section, name="Variant", card_id=1, line_id="215:hisui", lang="en"):
            return {
                "line_id": line_id, "lang": lang, "member_key": key,
                "section": section, "name": name, "card_id": card_id,
            }

        def anchor(section, copy_section, binder_id=1, page=1, line_id="215:hisui", lang="en"):
            return {
                "line_id": line_id, "lang": lang, "section": section,
                "copy_section": copy_section,
                "binder_id": binder_id, "page": page,
            }

        # A Darkness copy on a Lightning page does not anchor its family.
        hisuian = [
            member("215:hisui", "darkness", name="Hisuian Sneasel"),
            member("903", "fighting", name="Sneasler", card_id=2),
        ]
        result = family_sections(
            hisuian, [anchor("lightning", "darkness")],
        )
        self.assertEqual(result[("215:hisui", "en")], "darkness")

        # A matching page still anchors a mixed-colour family.
        mixed = [
            member("1", "grass", name="Grass Basic", line_id="1"),
            member("2", "water", name="Water Evolution", card_id=2, line_id="1"),
        ]
        result = family_sections(
            mixed, [anchor("grass", "grass", line_id="1")],
        )
        self.assertEqual(result[("1", "en")], "grass")

        # A mismatched page mark falls back to the earliest owned stage.
        result = family_sections(
            mixed, [anchor("fire", "grass", line_id="1")],
        )
        self.assertEqual(result[("1", "en")], "grass")

    def test_regional_card_classification_priority_and_japanese(self):
        regional_only = all_kinds_rules(
            special_on=False, kinds=frozenset(), holo=False, regional=True,
        )
        vulpix = make_card("Alolan Vulpix", dex_ids=[37], types=["Water"])
        facts = card_facts(vulpix, regional_only)
        self.assertEqual(
            (facts.section, facts.line_id, facts.member_key),
            ("regional", None, None),
        )
        self.assertEqual(card_facts(vulpix, all_kinds_rules()).section, "water")
        self.assertEqual(card_facts(vulpix, DEFAULT_RULES).section, "water")
        for japanese in (
            "\u30a2\u30ed\u30fc\u30e9\u30ed\u30b3\u30f3",
            "\u30ac\u30e9\u30eb\u30b8\u30b0\u30b6\u30b0\u30de",
            "\u30d2\u30b9\u30a4\u30cf\u30ea\u30fc\u30bb\u30f3",
            "\u30d1\u30eb\u30c7\u30a2\u30a6\u30d1\u30fc",
        ):
            with self.subTest(japanese=japanese):
                card = make_card(japanese, dex_ids=[37], types=["Water"])
                self.assertEqual(card_facts(card, regional_only).section, "regional")
                self.assertEqual(card_facts(card, all_kinds_rules()).section, "water")
        # Evolutions with no region word are not regional.
        self.assertEqual(
            card_facts(
                make_card("Sneasler", dex_ids=[903], types=["Fighting"]),
                regional_only,
            ).section,
            "fighting",
        )
        self.assertEqual(
            card_facts(
                make_card("Obstagoon", dex_ids=[862], types=["Darkness"]),
                regional_only,
            ).section,
            "darkness",
        )
        # Special cards > Character Pokémon > Regional forms > colour.
        special = make_card(
            "Alolan Vulpix", dex_ids=[37], types=["Water"],
            rarity="Illustration rare",
        )
        special_rules = all_kinds_rules(
            kinds=frozenset({"art"}), regional=True, character=True,
        )
        self.assertEqual(card_facts(special, special_rules).section, "special")
        owned = make_card(
            "Hop's Galarian Zigzagoon", dex_ids=[263], types=["Darkness"],
        )
        self.assertEqual(
            card_facts(owned, all_kinds_rules(character=True, regional=True)).section,
            "character",
        )
        self.assertEqual(card_facts(owned, regional_only).section, "regional")
        self.assertEqual(card_facts(owned, all_kinds_rules()).section, "darkness")

    def test_state_and_setup_options(self):
        rules = all_kinds_rules(kinds=frozenset({"ace", "ex"}), holo=False,
                                character=True)
        state = new_sort_state(rules)
        self.assertEqual(state["rules"], rules_to_state(rules))
        self.assertEqual(state["rules"]["kinds"], ["ace", "ex"])
        self.assertEqual(normalize_sort_state(state)["rules"], rules_to_state(rules))
        old_state = new_sort_state()
        old_state.pop("rules")
        self.assertIsNone(normalize_sort_state(old_state)["rules"])
        self.assertEqual(normalize_sort_state({**old_state, "rules": "bad"})["rules"], None)
        self.assertEqual(new_sort_state()["rules"], rules_to_state(DEFAULT_RULES))

        engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(engine)
        Session = sessionmaker(bind=engine, autoflush=False)
        db = Session()
        try:
            user = User(username="rules-owner", hashed_password="x", is_active=True)
            db.add(user)
            db.flush()
            db.commit()
            self.assertIsNone(load_saved_sort_setup(db, user.id))
            created = save_sort_options(db, user.id, {
                "special": {"enabled": True, "ex": False},
                "character": True,
                "regional": True,
            })
            self.assertIsNone(created["holdBinderId"])
            self.assertTrue(created["special"]["enabled"])
            self.assertFalse(created["special"]["ex"])
            self.assertTrue(created["special"]["rare"])
            self.assertTrue(created["character"])
            self.assertTrue(created["regional"])
            saved_ids = save_sort_setup(db, user.id, {
                "holdBinderId": 3, "boxBinderId": 4, "variant": "Normal",
                "condition": "LP", "room": 8,
                "special": {"enabled": True}, "character": False,
            })
            changed = save_sort_options(db, user.id, {
                "special": {"enabled": False},
                "character": True,
                "regional": False,
            })
            self.assertEqual(changed["holdBinderId"], 3)
            self.assertEqual(changed["boxBinderId"], 4)
            self.assertEqual(changed["variant"], "Normal")
            self.assertEqual(changed["condition"], saved_ids["condition"])
            self.assertEqual(changed["room"], 8)
            self.assertFalse(changed["special"]["enabled"])
            self.assertTrue(changed["special"]["ex"])
            self.assertTrue(changed["character"])
            self.assertFalse(changed["regional"])
            self.assertEqual(load_saved_sort_setup(db, user.id), changed)
        finally:
            db.close()
            engine.dispose()
