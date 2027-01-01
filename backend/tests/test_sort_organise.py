"""Task 6: Organise my cards backend (preview, saved list, ticks and undo)."""
import datetime
import json
import time
import unittest

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.settings import router as settings_router
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        User, UserSetting,
    )

    ORGANISE_DEPS = True
except ModuleNotFoundError:
    ORGANISE_DEPS = False


def card_fields(card_id, name, **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Common",
    }
    fields.update(overrides)
    return fields


def _dt(value):
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


@unittest.skipUnless(ORGANISE_DEPS, "backend test dependencies are not installed")
class SortOrganiseTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(username="organise-owner", hashed_password="x", is_active=True)
        self.other = User(username="organise-other", hashed_password="x", is_active=True)
        self.db.add_all([self.user, self.other])
        self.db.flush()
        self.hold = Binder(
            name="Start Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.red = Binder(
            name="Red Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4, page_sections={},
        )
        self.black = Binder(
            name="Black Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4,
            page_sections={
                "1": "grass", "2": "fire", "3": "water", "4": "lightning",
            },
        )
        self.protected = Binder(
            name="Special Protected", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True, page_sections={"1": "special"},
        )
        self.unchosen = Binder(
            name="Unchosen Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4, page_sections={},
        )
        self.db.add_all([
            self.hold, self.box, self.red, self.black, self.protected, self.unchosen,
        ])
        self.db.flush()
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": "Normal", "condition": "NM", "room": 4,
                "special": {"enabled": True}, "character": False,
            }),
        ))
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(organise_router, prefix="/api/sort/organise")
        self.app.include_router(settings_router, prefix="/api/settings")

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        self.app.dependency_overrides[get_db] = session
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(self.app)
        self._placement_seq = 0

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()

    # ── helpers ──────────────────────────────────────────────────────────

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.commit()
        return card

    def place_owned(self, card, *, binder, slots=(), page=1, variant="Normal",
                    condition="NM", quantity=None):
        if quantity is None:
            quantity = max(len(slots), 1)
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=quantity,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(entry)
        self.db.flush()
        placements = []
        for slot in slots:
            self._placement_seq += 1
            placement = BinderPlacement(
                id=f"00000000-0000-4000-8000-{self._placement_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            )
            self.db.add(placement)
            placements.append(placement)
        self.db.commit()
        return item, entry, placements, placements and [p.id for p in placements]

    def _snapshot(self, include_settings=False):
        self.db.expire_all()
        data = {
            "binder_cards": sorted(
                (r.id, r.binder_id, r.card_id, r.collection_item_id,
                 r.required_quantity, r.required_variant, _dt(r.added_at))
                for r in self.db.query(BinderCard).order_by(BinderCard.id).all()
            ),
            "placements": sorted(
                (p.id, p.binder_id, p.binder_card_id, p.page, p.slot)
                for p in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all()
            ),
            "wishes": sorted(
                (w.id, w.binder_id, w.page, w.slot, w.card_id, w.dex_id, w.rule,
                 w.variant, w.condition)
                for w in self.db.query(BinderWish).order_by(BinderWish.id).all()
            ),
            "quantities": sorted(
                (c.id, c.quantity)
                for c in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
            ),
        }
        if include_settings:
            data["settings"] = sorted(
                (s.id, s.user_id, s.key, s.value)
                for s in self.db.query(UserSetting).order_by(UserSetting.id).all()
            )
        return data

    def _body(self, **overrides):
        body = {
            "binder_ids": [self.red.id],
            "sections": ["grass", "fire"],
            "special_copy_ids": [],
            "answers": {},
            "add_wishes": True,
        }
        body.update(overrides)
        return body

    def preview(self, expect=200, **overrides):
        response = self.client.post("/api/sort/organise/preview", json=self._body(**overrides))
        self.assertEqual(response.status_code, expect, response.text)
        return response.json()

    def start(self, expect=200, **overrides):
        response = self.client.post("/api/sort/organise/start", json=self._body(**overrides))
        self.assertEqual(response.status_code, expect, response.text)
        return response.json()

    def tick(self, task_id, on, rev, expect=200):
        response = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task_id, "on": on, "rev": rev},
        )
        self.assertEqual(response.status_code, expect, response.text)
        return response.json()

    def finish(self, rev, expect=200):
        response = self.client.post("/api/sort/organise/finish", json={"rev": rev})
        self.assertEqual(response.status_code, expect, response.text)
        return response.json()

    def overview(self):
        response = self.client.get("/api/sort/organise")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def family_cards(self):
        first = self.add_card(
            "org-fam-1_en", "Demo Sprout", dex_ids=[1], types=["Grass"], rarity="Common",
        )
        middle = self.add_card(
            "org-fam-2_en", "Demo Vine", dex_ids=[2], types=["Water"], rarity="Common",
        )
        last = self.add_card(
            "org-fam-3_en", "Demo Bloom", dex_ids=[3], types=["Grass"], rarity="Common",
        )
        return first, middle, last

    def state_rows(self):
        self.db.expire_all()
        return self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).all()

    # ── 1. preview writes nothing ────────────────────────────────────────

    def test_preview_writes_nothing_to_binder_tables_or_settings(self):
        first, middle, last = self.family_cards()
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(middle, binder=self.red, page=2, slots=(2,))
        self.place_owned(last, binder=self.red, page=3, slots=(3,))
        before = self._snapshot(include_settings=True)
        body = self.preview()
        self.assertEqual(body["counts"]["place"], 3, body)
        self.assertEqual(self._snapshot(include_settings=True), before)

    # ── 2. family, lone member and extra copy ────────────────────────────

    def test_family_to_black_column_lone_to_box_extra_to_starting_binder(self):
        first, middle, last = self.family_cards()
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        item_b, _entry, _p, _ids = self.place_owned(middle, binder=self.red, page=2, slots=(1,))
        self.place_owned(last, binder=self.red, page=3, slots=(1,))
        extra_b, _e2, _p2, _i2 = self.place_owned(
            middle, binder=self.red, page=4, slots=(1,),
        )
        lone = self.add_card(
            "org-lone_en", "Demo Ember", dex_ids=[4], types=["Fire"], rarity="Common",
        )
        self.place_owned(lone, binder=self.red, page=5, slots=(1,))
        body = self.preview()
        self.assertEqual(body["counts"], {"place": 3, "box": 1, "hold": 1, "left": 0})
        started = self.start()
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 5)
        family_tasks = [task for task in tasks if task.get("reason") is None and task["to"]["kind"] == "pocket"]
        self.assertEqual(len(family_tasks), 3)
        slots = set()
        for task in family_tasks:
            self.assertEqual(task["kind"], "move")
            self.assertTrue(task["id"].startswith("organise:"))
            self.assertIsNone(task["item_id"])
            self.assertEqual(task["to"]["binder_id"], self.black.id)
            self.assertEqual(task["to"]["page"], 1)
            self.assertEqual(task["section"], "grass")
            self.assertEqual(task["shape"], 3)
            self.assertEqual(task["from"]["binder_id"], self.red.id)
            self.assertEqual(task["from"]["kind"], "pocket")
            self.assertEqual(task["card"]["copy_id"], task["copy"]["copy_id"])
            self.assertTrue(task["make_wishes"])
            slots.add(task["to"]["slot"])
        self.assertEqual(len(slots), 3)
        lone_tasks = [task for task in tasks if task["to"]["kind"] == "box"]
        self.assertEqual(len(lone_tasks), 1)
        self.assertEqual(lone_tasks[0]["reason"], "lone")
        self.assertEqual(lone_tasks[0]["to"]["binder_id"], self.box.id)
        self.assertEqual(lone_tasks[0]["card_id"], lone.id)
        extra_tasks = [task for task in tasks if task["to"]["kind"] == "hold"]
        self.assertEqual(len(extra_tasks), 1)
        self.assertEqual(extra_tasks[0]["reason"], "extra")
        self.assertEqual(extra_tasks[0]["to"]["binder_id"], self.hold.id)
        self.assertEqual(extra_tasks[0]["copy"]["item_id"], extra_b.id)
        self.assertIn(
            body["sections"][0]["section"], {"grass", "fire"},
        )
        grass = next(section for section in body["sections"] if section["section"] == "grass")
        self.assertEqual(grass["cards"], 3)
        new_slots = [
            slot for page in grass["pages"] for slot in page["slots"]
            if slot["state"] == "new"
        ]
        self.assertEqual(len(new_slots), 3)

    # ── 3. special card and protected ordinary card ──────────────────────

    def test_special_card_goes_to_protected_special_page_and_protected_copy_is_left(self):
        first, middle, last = self.family_cards()
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(last, binder=self.red, page=2, slots=(1,))
        protected_copy, _e, _p, _ids = self.place_owned(
            middle, binder=self.protected, page=2, slots=(1,),
        )
        special_card = self.add_card(
            "org-art_en", "Demo Art", dex_ids=[], types=["Water"],
            rarity="Illustration rare",
        )
        special_item, _se, _sp, _sids = self.place_owned(
            special_card, binder=self.red, page=3, slots=(1,),
        )
        body = self.preview(sections=["special", "grass"])
        started = self.start(sections=["special", "grass"])
        tasks = started["tasks"]
        special_tasks = [task for task in tasks if task["section"] == "special"]
        self.assertEqual(len(special_tasks), 1)
        self.assertEqual(special_tasks[0]["to"]["kind"], "pocket")
        self.assertEqual(special_tasks[0]["to"]["binder_id"], self.protected.id)
        self.assertEqual(special_tasks[0]["to"]["page"], 1)
        family_tasks = [task for task in tasks if task["section"] == "grass"]
        self.assertEqual(len(family_tasks), 2)
        self.assertTrue(all(t["to"]["binder_id"] == self.black.id for t in family_tasks))
        self.assertTrue(all(t["to"]["page"] == 1 for t in family_tasks))
        self.assertNotIn(
            protected_copy.id,
            [task["copy"]["item_id"] for task in tasks if task.get("copy")],
        )
        self.assertEqual(body["counts"]["place"], 3)
        rev = started["rev"]
        for task in tasks:
            answer = self.tick(task["id"], True, rev)
            rev = answer["rev"]
        self.db.expire_all()
        protected_entry = self.db.query(BinderCard).filter(
            BinderCard.collection_item_id == protected_copy.id,
            BinderCard.binder_id == self.protected.id,
        ).one()
        placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_card_id == protected_entry.id,
        ).one()
        self.assertEqual((placement.page, placement.slot), (2, 1))
        special_entry = self.db.query(BinderCard).filter(
            BinderCard.collection_item_id == special_item.id,
            BinderCard.binder_id == self.protected.id,
        ).one()
        special_place = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_card_id == special_entry.id,
            BinderPlacement.binder_id == self.protected.id,
        ).one()
        self.assertEqual(special_place.page, 1)

    def test_hisuian_family_on_lightning_page_is_darkness_not_home(self):
        sneasel = self.add_card(
            "org-hisui-sneasel_en", "Hisuian Sneasel", dex_ids=[215],
            types=["Darkness"], rarity="Common",
        )
        sneasler = self.add_card(
            "org-sneasler_en", "Sneasler", dex_ids=[903],
            types=["Fighting"], rarity="Common",
        )
        black = self.db.get(Binder, self.black.id)
        black.page_sections = {**(black.page_sections or {}), "5": "darkness"}
        self.db.commit()
        self.place_owned(sneasel, binder=self.black, page=4, slots=(1,))
        self.place_owned(sneasler, binder=self.black, page=4, slots=(2,))

        # The Lightning page does not match the copies' printed colour: with
        # Lightning chosen the family is staying, not silently home.
        staying = self.preview(binder_ids=[self.black.id], sections=["lightning"])
        self.assertEqual(
            staying["counts"], {"place": 0, "box": 0, "hold": 0, "left": 2},
            staying,
        )
        staying_cards = [
            entry_card for group in staying["left"] for entry_card in group["cards"]
        ]
        self.assertEqual(
            sorted((entry_card["card_id"], entry_card["location"]["page"])
                   for entry_card in staying_cards),
            sorted([(sneasel.id, 4), (sneasler.id, 4)]),
        )

        # With Darkness chosen the family moves to its printed colour page.
        started = self.start(binder_ids=[self.black.id], sections=["darkness"])
        self.assertEqual(len(started["tasks"]), 2, started)
        self.assertEqual({task["kind"] for task in started["tasks"]}, {"move"})
        for task in started["tasks"]:
            self.assertEqual(task["section"], "darkness")
            self.assertEqual(task["to"]["binder_id"], self.black.id)
            self.assertEqual(task["to"]["page"], 5)
            self.assertEqual(task["from"]["page"], 4)

    def test_open_list_keeps_staying_cards_after_reload_and_old_states_without_left(self):
        sneasel = self.add_card(
            "org-stay-sneasel_en", "Hisuian Sneasel", dex_ids=[215],
            types=["Darkness"], rarity="Common",
        )
        black = self.db.get(Binder, self.black.id)
        black.page_sections = {**(black.page_sections or {}), "5": "darkness"}
        self.db.commit()
        self.place_owned(sneasel, binder=self.black, page=4, slots=(1,))

        started = self.start(binder_ids=[self.black.id], sections=["lightning"])
        self.assertEqual(started["tasks"], [])
        self.assertEqual(len(started["left"]), 1)
        self.assertEqual(
            started["left"][0]["cards"][0]["card_id"], sneasel.id,
        )

        fetched = self.overview()
        self.assertEqual(
            fetched["open"]["left"], started["left"],
        )
        rows = self.state_rows()
        stored = json.loads(rows[0].value)
        self.assertEqual(stored["left"], started["left"])

        # A saved list from before staying cards were kept still opens.
        legacy = {key: value for key, value in stored.items() if key != "left"}
        rows[0].value = json.dumps(legacy, separators=(",", ":"))
        self.db.commit()
        old = self.overview()["open"]
        self.assertEqual(old["left"], [])
        self.assertEqual(old["tasks"], [])

    def test_correctly_placed_mixed_colour_family_stays_put(self):
        basic, evolution, _last = self.family_cards()
        self.place_owned(basic, binder=self.black, page=1, slots=(1,))
        self.place_owned(evolution, binder=self.black, page=1, slots=(2,))
        body = self.preview(binder_ids=[self.black.id], sections=["grass"])
        self.assertEqual(
            body["counts"], {"place": 0, "box": 0, "hold": 0, "left": 0}, body,
        )
        self.assertEqual(body["left"], [])
        started = self.start(binder_ids=[self.black.id], sections=["grass"])
        self.assertEqual(started["tasks"], [])

    def test_regional_marked_page_is_home_only_while_option_is_on(self):
        vulpix = self.add_card(
            "org-alola-vulpix_en", "Alolan Vulpix", dex_ids=[37],
            types=["Water"], rarity="Common",
        )
        ninetales = self.add_card(
            "org-alola-ninetales_en", "Alolan Ninetales", dex_ids=[38],
            types=["Water"], rarity="Common",
        )
        black = self.db.get(Binder, self.black.id)
        black.page_sections = {**(black.page_sections or {}), "5": "regional"}
        self.db.commit()
        self.place_owned(vulpix, binder=self.black, page=5, slots=(1,))
        self.place_owned(ninetales, binder=self.black, page=5, slots=(2,))

        # Off: the regional page is not home; the family moves to Water.
        started = self.start(binder_ids=[self.black.id], sections=["water"])
        self.assertEqual(len(started["tasks"]), 2, started)
        self.assertEqual({task["section"] for task in started["tasks"]}, {"water"})
        self.assertEqual({task["to"]["binder_id"] for task in started["tasks"]}, {self.black.id})
        self.assertEqual({task["to"]["page"] for task in started["tasks"]}, {3})
        self.finish(started["rev"])

        # On: both copies are already home on the regional page.
        row = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_cards_setup",
        ).one()
        setup = json.loads(row.value)
        setup["regional"] = True
        row.value = json.dumps(setup)
        self.db.commit()
        preview = self.preview(binder_ids=[self.black.id], sections=["regional"])
        self.assertEqual(
            preview["counts"], {"place": 0, "box": 0, "hold": 0, "left": 0}, preview,
        )
        settled = self.start(binder_ids=[self.black.id], sections=["regional"])
        self.assertEqual(settled["tasks"], [])

    # ── 4. control: unchosen binder ──────────────────────────────────────

    def test_control_same_cards_in_an_unchosen_binder_do_not_move(self):
        first, middle, last = self.family_cards()
        self.place_owned(first, binder=self.unchosen, page=1, slots=(1,))
        self.place_owned(middle, binder=self.unchosen, page=2, slots=(1,))
        self.place_owned(last, binder=self.unchosen, page=3, slots=(1,))
        before = self._snapshot()
        body = self.preview()
        self.assertEqual(body["counts"], {"place": 0, "box": 0, "hold": 0, "left": 0})
        started = self.start()
        self.assertEqual(started["tasks"], [])
        self.assertEqual(self._snapshot(), before)

    # ── 5. control: protected source ─────────────────────────────────────

    def test_protected_source_is_refused_and_protected_after_start_refuses_tick(self):
        flame = self.add_card(
            "org-flame_en", "Demo Flame", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(flame, binder=self.red, page=1, slots=(1,))
        self.db.get(Binder, self.red.id).sort_protected = True
        self.db.commit()
        preview = self.client.post(
            "/api/sort/organise/preview", json=self._body(sections=["fire"]),
        )
        self.assertEqual(preview.status_code, 422, preview.text)
        start = self.client.post(
            "/api/sort/organise/start", json=self._body(sections=["fire"]),
        )
        self.assertEqual(start.status_code, 422, start.text)
        self.db.get(Binder, self.red.id).sort_protected = False
        self.db.commit()
        started = self.start(sections=["fire"])
        task = started["tasks"][0]
        self.db.get(Binder, self.red.id).sort_protected = True
        self.db.commit()
        before = self._snapshot(include_settings=True)
        refused = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": True, "rev": started["rev"]},
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_protected")
        self.assertEqual(self._snapshot(include_settings=True), before)

    # ── 6. no pages and not chosen ───────────────────────────────────────

    def test_no_pages_and_not_chosen_sections_stay_including_extras(self):
        mind = self.add_card(
            "org-mind_en", "Demo Mind", dex_ids=[], types=["Psychic"], rarity="Common",
        )
        self.place_owned(mind, binder=self.red, page=1, slots=(1,))
        bolt = self.add_card(
            "org-bolt_en", "Demo Bolt", dex_ids=[], types=["Lightning"], rarity="Common",
        )
        self.place_owned(bolt, binder=self.red, page=2, slots=(1,))
        self.place_owned(bolt, binder=self.red, page=3, slots=(1,))
        rejected = self.client.post(
            "/api/sort/organise/preview",
            json=self._body(sections=["psychic"]),
        )
        self.assertEqual(rejected.status_code, 422, rejected.text)
        body = self.preview()
        self.assertEqual(body["counts"], {"place": 0, "box": 0, "hold": 0, "left": 3})
        reasons = {group["reason"]: group["cards"] for group in body["left"]}
        self.assertEqual(len(reasons["no_pages"]), 1)
        self.assertEqual(reasons["no_pages"][0]["card_id"], mind.id)
        self.assertEqual(len(reasons["not_chosen"]), 2)
        self.assertTrue(all(card["card_id"] == bolt.id for card in reasons["not_chosen"]))
        self.assertTrue(all(card["location"]["binder_id"] == self.red.id for card in reasons["not_chosen"]))
        before = self._snapshot()
        started = self.start()
        self.assertEqual(started["tasks"], [])
        self.assertEqual(self._snapshot(), before)

    # ── 7. too few pages ─────────────────────────────────────────────────

    def test_too_few_pages_leaves_full_cards_home_without_shared_pockets(self):
        cards = []
        for index in range(14):
            card = self.add_card(
                f"org-fill-{index:02d}_en", f"Demo Fill {index:02d}",
                dex_ids=[], types=["Fire"], rarity="Common",
            )
            cards.append(card)
            page = index // 12 + 1
            slot = index % 12 + 1
            self.place_owned(card, binder=self.red, page=page, slots=(slot,))
        body = self.preview(sections=["fire"])
        self.assertEqual(body["counts"], {"place": 12, "box": 0, "hold": 0, "left": 2})
        full = next(group for group in body["left"] if group["reason"] == "full")
        self.assertEqual(len(full["cards"]), 2)
        self.assertTrue(all(card["location"]["binder_id"] == self.red.id for card in full["cards"]))
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 12)
        pockets = [
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks if task["to"]["kind"] == "pocket"
        ]
        self.assertEqual(len(set(pockets)), 12)
        self.assertTrue(all(binder == self.black.id and page == 2 for binder, page, _slot in pockets))

    # ── 8. settled copy versus better, same or worse mover ───────────────

    def test_settled_copy_against_better_mover_and_equal_or_worse_to_start(self):
        # Same name and pool as the settled copy, with a better finish.
        settled_compare = self.add_card(
            "org-settled-2_en", "Demo Compared", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(settled_compare, binder=self.black, page=2, slots=(2,))
        better_mover = self.add_card(
            "org-better-2_en", "Demo Compared", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(
            better_mover, binder=self.red, page=1, slots=(1,), variant="Holo",
        )
        equal_card = self.add_card(
            "org-equal_en", "Demo Equal", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(equal_card, binder=self.black, page=2, slots=(3,))
        self.place_owned(equal_card, binder=self.red, page=1, slots=(2,))
        worse_card = self.add_card(
            "org-worse_en", "Demo Worse", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(worse_card, binder=self.black, page=2, slots=(4,))
        self.place_owned(
            worse_card, binder=self.red, page=1, slots=(3,), condition="LP",
        )
        before = self._snapshot()
        body = self.preview(sections=["fire"])
        self.assertEqual(body["counts"], {"place": 0, "box": 0, "hold": 2, "left": 1})
        better_group = next(group for group in body["left"] if group["reason"] == "better")
        self.assertEqual(len(better_group["cards"]), 1)
        self.assertEqual(better_group["cards"][0]["card_id"], better_mover.id)
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        self.assertTrue(all(task["reason"] == "extra" for task in tasks))
        self.assertTrue(all(task["to"]["kind"] == "hold" for task in tasks))
        self.assertTrue(all(task["to"]["binder_id"] == self.hold.id for task in tasks))
        self.assertEqual(
            sorted(task["card_id"] for task in tasks),
            sorted([equal_card.id, worse_card.id]),
        )
        self.assertEqual(self._snapshot(), before)

    # ── 9. tick everything then untick in reverse ────────────────────────

    def test_tick_all_then_untick_reverse_restores_the_starting_snapshot(self):
        first, _middle, last = self.family_cards()
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(first, binder=self.red, page=4, slots=(1,))
        self.place_owned(last, binder=self.red, page=3, slots=(1,))
        lone = self.add_card(
            "org-lone-9_en", "Demo Ember", dex_ids=[4], types=["Fire"], rarity="Common",
        )
        self.place_owned(lone, binder=self.red, page=5, slots=(1,))
        special = self.add_card(
            "org-art-9_en", "Demo Art", dex_ids=[], types=["Water"],
            rarity="Illustration rare",
        )
        self.place_owned(special, binder=self.red, page=6, slots=(1,))
        flame = self.add_card(
            "org-flame-9_en", "Demo Flame", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(flame, binder=self.red, page=7, slots=(1,))
        started = self.start(sections=["grass", "fire", "special"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 6)
        self.assertEqual(
            started["source"]["sections"], ["grass", "fire", "special"],
        )
        before = self._snapshot()
        quantity_map = {
            item_id: quantity for item_id, quantity in before["quantities"]
        }
        rev = started["rev"]
        for task in tasks:
            answer = self.tick(task["id"], True, rev)
            rev = answer["rev"]
            self.db.expire_all()
            current_quantities = {
                item.id: item.quantity
                for item in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
            }
            self.assertEqual(current_quantities, quantity_map)
            self.assertEqual(
                len(self.db.query(CollectionItem).all()), len(quantity_map),
            )
        self.assertEqual(len(answer["ticks"]), len(tasks))
        for task in reversed(tasks):
            answer = self.tick(task["id"], False, rev)
            rev = answer["rev"]
        self.assertEqual(answer["ticks"], [])
        self.assertEqual(self._snapshot(), before)

    # ── 10. hand move after start ────────────────────────────────────────

    def test_hand_moved_card_tick_refuses_and_other_ticks_work(self):
        card_a = self.add_card(
            "org-hand-a_en", "Demo Hand A", dex_ids=[], types=["Fire"], rarity="Common",
        )
        card_b = self.add_card(
            "org-hand-b_en", "Demo Hand B", dex_ids=[], types=["Fire"], rarity="Common",
        )
        _ia, _ea, placements_a, _ = self.place_owned(card_a, binder=self.red, page=1, slots=(1,))
        self.place_owned(card_b, binder=self.red, page=1, slots=(2,))
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        task_a = next(task for task in tasks if task["card_id"] == card_a.id)
        task_b = next(task for task in tasks if task["card_id"] == card_b.id)
        placement = self.db.get(BinderPlacement, placements_a[0].id)
        placement.page = 7
        placement.slot = 1
        self.db.commit()
        after_hand_move = self._snapshot()
        refused = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task_a["id"], "on": True, "rev": started["rev"]},
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_location_changed")
        self.assertEqual(self._snapshot(), after_hand_move)
        answer = self.tick(task_b["id"], True, started["rev"])
        self.assertEqual(answer["ticks"], [task_b["id"]])
        self.assertIn(task_a["id"], answer["changed"])
        self.db.expire_all()
        moved = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.black.id, BinderCard.card_id == card_b.id,
        ).one()
        self.assertEqual(moved.required_quantity, 1)

    # ── 11. stop, fetch, continue, second start, finish ──────────────────

    def test_stop_fetch_continue_second_start_refuses_and_finish_keeps_moves(self):
        cards = []
        for index in range(3):
            card = self.add_card(
                f"org-stop-{index}_en", f"Demo Stop {index}",
                dex_ids=[], types=["Fire"], rarity="Common",
            )
            cards.append(card)
            self.place_owned(card, binder=self.red, page=index + 1, slots=(1,))
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 3)
        first_answer = self.tick(tasks[0]["id"], True, started["rev"])
        fetched = self.overview()
        self.assertIsNotNone(fetched["open"])
        open_view = fetched["open"]
        self.assertEqual(open_view["status"], "open")
        self.assertEqual(open_view["rev"], first_answer["rev"])
        self.assertEqual(open_view["ticks"], [tasks[0]["id"]])
        self.assertEqual(open_view["source"]["binder_ids"], [self.red.id])
        second_answer = self.tick(tasks[1]["id"], True, open_view["rev"])
        again = self.client.post(
            "/api/sort/organise/start", json=self._body(sections=["fire"]),
        )
        self.assertEqual(again.status_code, 409, again.text)
        self.assertEqual(again.json()["detail"]["code"], "organise_open_exists")
        finished = self.finish(second_answer["rev"])
        self.assertEqual(finished["status"], "finished")
        self.assertEqual(self.state_rows(), [])
        self.assertIsNone(self.overview()["open"])
        self.db.expire_all()
        for card in cards[:2]:
            row = self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.black.id, BinderCard.card_id == card.id,
            ).one()
            self.assertEqual(row.required_quantity, 1)
            placement = self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_card_id == row.id,
            ).one()
            self.assertEqual(placement.page, 2)
        third = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.red.id, BinderCard.card_id == cards[2].id,
        ).one()
        self.assertEqual(third.required_quantity, 1)

    # ── 12. stale rev ────────────────────────────────────────────────────

    def test_stale_rev_refuses_and_changes_nothing(self):
        cards = []
        for index in range(2):
            card = self.add_card(
                f"org-rev-{index}_en", f"Demo Rev {index}",
                dex_ids=[], types=["Fire"], rarity="Common",
            )
            cards.append(card)
            self.place_owned(card, binder=self.red, page=index + 1, slots=(1,))
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        first = self.tick(tasks[0]["id"], True, started["rev"])
        row_before = self.state_rows()[0].value
        stale_tick = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": tasks[1]["id"], "on": True, "rev": started["rev"]},
        )
        self.assertEqual(stale_tick.status_code, 409, stale_tick.text)
        self.assertEqual(stale_tick.json()["detail"]["code"], "stale_rev")
        self.assertEqual(self.state_rows()[0].value, row_before)
        stale_finish = self.client.post(
            "/api/sort/organise/finish", json={"rev": started["rev"]},
        )
        self.assertEqual(stale_finish.status_code, 409, stale_finish.text)
        self.assertEqual(stale_finish.json()["detail"]["code"], "stale_rev")
        self.assertEqual(self.state_rows()[0].value, row_before)
        self.assertEqual(self.overview()["open"]["rev"], first["rev"])

    # ── 13. add_wishes on and off ────────────────────────────────────────

    def test_add_wishes_on_creates_a_wish_for_the_missing_member_only(self):
        first = self.add_card(
            "org-wish-1_en", "Demo Sprout", dex_ids=[1], types=["Grass"], rarity="Common",
        )
        last = self.add_card(
            "org-wish-3_en", "Demo Bloom", dex_ids=[3], types=["Grass"], rarity="Common",
        )
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(last, binder=self.red, page=2, slots=(1,))
        started = self.start(sections=["grass"], add_wishes=True)
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        rev = started["rev"]
        answer = self.tick(tasks[0]["id"], True, rev)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).all()
        self.assertEqual(len(wishes), 1)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, self.black.id)
        self.assertEqual(wish.page, 1)
        self.assertEqual(int(wish.dex_id), 2)
        self.assertEqual(wish.rule, "normal")
        self.assertIsNone(wish.card_id)
        self.assertEqual(wish.slot, int(tasks[0]["unit"]["member_slots"]["2"]))
        rev = answer["rev"]
        answer = self.tick(tasks[1]["id"], True, rev)
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 1)
        self.assertEqual(self.db.query(BinderWish).one().id, wish.id)

    def test_add_wishes_off_creates_no_wishes(self):
        first = self.add_card(
            "org-nowish-1_en", "Demo Ember", dex_ids=[4], types=["Fire"], rarity="Common",
        )
        last = self.add_card(
            "org-nowish-3_en", "Demo Blaze", dex_ids=[6], types=["Fire"], rarity="Common",
        )
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(last, binder=self.red, page=2, slots=(1,))
        started = self.start(sections=["fire"], add_wishes=False)
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        self.assertTrue(all(task.get("make_wishes") is False for task in tasks))
        rev = started["rev"]
        for task in tasks:
            answer = self.tick(task["id"], True, rev)
            rev = answer["rev"]
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 0)

    # ── 14. two unplaced copies of one row ───────────────────────────────

    def test_two_unplaced_copies_of_one_row_give_two_tickable_tasks(self):
        card = self.add_card(
            "org-row_en", "Demo Row", dex_ids=[], types=["Fire"], rarity="Common",
        )
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=2,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=self.red.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=2,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(entry)
        self.db.commit()
        body = self.preview(sections=["fire"])
        self.assertEqual(body["counts"], {"place": 1, "box": 0, "hold": 1, "left": 0})
        started = self.start(sections=["fire"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        self.assertEqual(len({task["id"] for task in tasks}), 2)
        self.assertTrue(all(task["card_id"] == card.id for task in tasks))
        self.assertTrue(all(task["from"]["kind"] == "not_placed" for task in tasks))
        pocket_task = next(task for task in tasks if task["to"]["kind"] == "pocket")
        hold_task = next(task for task in tasks if task["to"]["kind"] == "hold")
        rev = started["rev"]
        rev = self.tick(pocket_task["id"], True, rev)["rev"]
        rev = self.tick(hold_task["id"], True, rev)["rev"]
        self.db.expire_all()
        red_rows = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.red.id, BinderCard.card_id == card.id,
        ).all()
        self.assertEqual(red_rows, [])
        black_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.black.id, BinderCard.card_id == card.id,
        ).one()
        self.assertEqual(black_row.required_quantity, 1)
        self.assertEqual(
            self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_card_id == black_row.id,
            ).count(),
            1,
        )
        hold_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.hold.id, BinderCard.card_id == card.id,
        ).one()
        self.assertEqual(hold_row.required_quantity, 1)
        self.assertEqual(self.db.query(CollectionItem).one().quantity, 2)

    # ── 15. settings isolation ───────────────────────────────────────────

    def test_settings_never_returns_or_writes_the_organise_state(self):
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_organise_state",
            value='{"secret":"ORGANISE-ROW"}',
        ))
        self.db.commit()
        settings = self.client.get("/api/settings/")
        self.assertEqual(settings.status_code, 200, settings.text)
        self.assertNotIn("sort_organise_state", settings.json())
        single = self.client.get("/api/settings/sort_organise_state")
        self.assertEqual(single.status_code, 404, single.text)
        post = self.client.post(
            "/api/settings/sort_organise_state", json={"value": "changed"},
        )
        self.assertEqual(post.status_code, 409, post.text)
        put = self.client.put(
            "/api/settings/", json={"sort_organise_state": "changed"},
        )
        self.assertEqual(put.status_code, 409, put.text)
        self.db.expire_all()
        stored = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).one()
        self.assertEqual(stored.value, '{"secret":"ORGANISE-ROW"}')

    # ── 16. another user's binder and copy ───────────────────────────────

    def test_other_users_binder_and_copy_ids_are_refused(self):
        other_binder = Binder(
            name="Other Binder", user_id=self.other.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4, page_sections={},
        )
        self.db.add(other_binder)
        self.db.flush()
        other_card = Card(**card_fields("org-other_en", "Demo Other"))
        self.db.add(other_card)
        self.db.flush()
        other_item = CollectionItem(
            user_id=self.other.id, card_id=other_card.id, quantity=1,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(other_item)
        self.db.flush()
        other_entry = BinderCard(
            binder_id=other_binder.id, card_id=other_card.id,
            collection_item_id=other_item.id, required_quantity=1,
        )
        self.db.add(other_entry)
        self.db.flush()
        self._placement_seq += 1
        other_placement = BinderPlacement(
            id=f"00000000-0000-4000-8000-{self._placement_seq:012d}",
            binder_id=other_binder.id, binder_card_id=other_entry.id,
            page=1, slot=1,
        )
        self.db.add(other_placement)
        self.db.commit()
        own_card = self.add_card(
            "org-own_en", "Demo Own", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(own_card, binder=self.red, page=1, slots=(1,))
        other_copy_id = f"placement:{other_placement.id}"
        refused_binder = self.preview(
            expect=404, binder_ids=[other_binder.id], sections=["fire"],
        )
        self.assertIn("detail", refused_binder)
        self.preview(
            expect=404, binder_ids=[self.red.id, other_binder.id], sections=["fire"],
        )
        self.preview(
            expect=422, binder_ids=[self.red.id], sections=["fire"],
            special_copy_ids=[other_copy_id],
        )
        self.preview(
            expect=422, binder_ids=[self.red.id], sections=["fire"],
            special_copy_ids=["placement:no-such-copy"],
        )
        self.preview(
            expect=422, binder_ids=[999999], sections=["fire"],
        )
        self.preview(
            expect=422, binder_ids=[self.protected.id], sections=["special"],
        )
        self.preview(
            expect=422, binder_ids=[self.hold.id], sections=["fire"],
        )
        self.preview(
            expect=422, binder_ids=[self.box.id], sections=["fire"],
        )
        self.preview(expect=422, binder_ids=[], sections=["fire"])
        self.preview(expect=422, binder_ids=[self.red.id], sections=[])
        extra = self.client.post(
            "/api/sort/organise/preview",
            json={**self._body(sections=["fire"]), "unknown": True},
        )
        self.assertEqual(extra.status_code, 422, extra.text)

    # ── 17. performance ──────────────────────────────────────────────────

    def test_six_hundred_cards_plan_under_five_seconds_on_sqlite(self):
        self.db.get(Binder, self.red.id).layout_pages = 60
        self.db.get(Binder, self.black.id).layout_pages = 60
        self.db.get(Binder, self.black.id).page_sections = {
            str(page): "fire" for page in range(1, 61)
        }
        self.db.commit()
        cards = []
        for index in range(600):
            card = Card(**card_fields(
                f"org-many-{index:03d}_en", f"Demo Many {index:03d}",
                types=["Fire"], rarity="Common",
            ))
            cards.append(card)
        self.db.add_all(cards)
        self.db.flush()
        items = []
        for index, card in enumerate(cards):
            item = CollectionItem(
                user_id=self.user.id, card_id=card.id, quantity=1,
                variant="Normal", condition="NM", lang="en",
            )
            items.append(item)
        self.db.add_all(items)
        self.db.flush()
        entries = []
        for index, (card, item) in enumerate(zip(cards, items)):
            entry = BinderCard(
                binder_id=self.red.id, card_id=card.id,
                collection_item_id=item.id, required_quantity=1,
                added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
            )
            entries.append(entry)
        self.db.add_all(entries)
        self.db.flush()
        placements = []
        for index, entry in enumerate(entries):
            page = index // 12 + 1
            slot = index % 12 + 1
            placements.append(BinderPlacement(
                id=f"10000000-0000-4000-8000-{index:012d}",
                binder_id=self.red.id, binder_card_id=entry.id,
                page=page, slot=slot,
            ))
        self.db.add_all(placements)
        self.db.commit()
        started_at = time.perf_counter()
        response = self.client.post(
            "/api/sort/organise/preview", json=self._body(sections=["fire"]),
        )
        elapsed = time.perf_counter() - started_at
        self.assertEqual(response.status_code, 200, response.text[:500])
        body = response.json()
        self.assertEqual(body["counts"]["place"], 600)
        self.assertLess(elapsed, 5.0, f"preview took {elapsed:.2f}s")

    # ── account deletion removes the saved row ───────────────────────────

    def test_account_deletion_removes_the_saved_organise_state(self):
        from api.auth import delete_user

        admin = User(
            username="organise-admin", hashed_password="x", is_active=True, role="admin",
        )
        self.db.add(admin)
        self.db.add(UserSetting(
            user_id=self.other.id, key="sort_organise_state",
            value='{"v":1,"status":"open"}',
        ))
        self.db.commit()
        result = delete_user(self.other.id, current_user=admin, db=self.db)
        self.assertEqual(result["message"], "User deleted")
        self.db.expire_all()
        rows = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.other.id,
            UserSetting.key == "sort_organise_state",
        ).all()
        self.assertEqual(rows, [])

    # ── extra safety controls ────────────────────────────────────────────

    def test_start_writes_only_the_saved_list_and_no_card_moves(self):
        card = self.add_card(
            "org-start_en", "Demo Start", dex_ids=[], types=["Fire"], rarity="Common",
        )
        self.place_owned(card, binder=self.red, page=1, slots=(1,))
        before = self._snapshot()
        started = self.start(sections=["fire"])
        self.assertEqual(len(started["tasks"]), 1)
        self.assertEqual(started["ticks"], [])
        self.assertEqual(self._snapshot(), before)
        rows = self.state_rows()
        self.assertEqual(len(rows), 1)
        stored = json.loads(rows[0].value)
        self.assertEqual(stored["status"], "open")
        self.assertEqual(stored["ticks"], {})
        self.assertEqual(stored["source"]["binder_ids"], [self.red.id])

    def test_family_member_in_singles_box_moves_and_is_in_moves_others(self):
        first, middle, last = self.family_cards()
        self.place_owned(first, binder=self.red, page=1, slots=(1,))
        self.place_owned(middle, binder=self.box)
        self.place_owned(last, binder=self.black, page=1, slots=(9,))
        body = self.preview(sections=["grass"])
        self.assertEqual(body["counts"]["place"], 2)
        self.assertEqual(len(body["moves_others"]), 1)
        move_other = body["moves_others"][0]
        self.assertEqual(move_other["name"], middle.name)
        self.assertEqual(move_other["location"]["kind"], "box")
        self.assertEqual(move_other["location"]["binder_id"], self.box.id)
        started = self.start(sections=["grass"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        relative = next(task for task in tasks if str(task["id"]).startswith("move:"))
        self.assertEqual(relative["from"]["kind"], "box")
        self.assertEqual(relative["to"]["kind"], "pocket")
        self.assertEqual(relative["to"]["binder_id"], self.black.id)
        self.assertEqual(relative["to"]["page"], 1)
        rev = started["rev"]
        for task in tasks:
            rev = self.tick(task["id"], True, rev)["rev"]
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard).filter(BinderCard.binder_id == self.box.id).count(),
            0,
        )
        placed = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.black.id,
            BinderCard.card_id == middle.id,
        ).one()
        self.assertEqual(placed.required_quantity, 1)

    def test_pocket_emptied_by_the_list_is_not_reused_until_a_second_run(self):
        self.db.get(Binder, self.red.id).page_sections = {"5": "water"}
        self.db.commit()
        fire_mover = self.add_card(
            "org-vacate_en", "Demo Vacate", dex_ids=[], types=["Fire"], rarity="Common",
        )
        fire_item, fire_entry, _fp, _fi = self.place_owned(
            fire_mover, binder=self.red, page=5, slots=(1,),
        )
        # The rest of the water page is full of settled water cards.
        for slot in range(2, 13):
            water = self.add_card(
                f"org-w-hold-{slot}_en", f"Demo Water Hold {slot}",
                dex_ids=[], types=["Water"], rarity="Common",
            )
            self.place_owned(water, binder=self.red, page=5, slots=(slot,))
        for slot in range(1, 13):
            water = self.add_card(
                f"org-w-black-{slot}_en", f"Demo Water Black {slot}",
                dex_ids=[], types=["Water"], rarity="Common",
            )
            self.place_owned(water, binder=self.black, page=3, slots=(slot,))
        waiting_water = self.add_card(
            "org-waiting_en", "Demo Waiting Water", dex_ids=[], types=["Water"],
            rarity="Common",
        )
        self.place_owned(waiting_water, binder=self.red, page=1, slots=(1,))
        before = self._snapshot()
        body = self.preview(sections=["fire", "water"])
        self.assertEqual(body["counts"]["left"], 1)
        full = next(group for group in body["left"] if group["reason"] == "full")
        self.assertEqual(full["cards"][0]["card_id"], waiting_water.id)
        started = self.start(sections=["fire", "water"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["card_id"], fire_mover.id)
        self.assertEqual(tasks[0]["to"]["binder_id"], self.black.id)
        self.assertEqual(tasks[0]["to"]["page"], 2)
        self.assertNotIn(
            (self.red.id, 5, 1),
            [
                (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
                for task in tasks if task["to"]["kind"] == "pocket"
            ],
        )
        answered = self.tick(tasks[0]["id"], True, started["rev"])
        self.finish(answered["rev"])
        second = self.start(sections=["fire", "water"])
        second_tasks = second["tasks"]
        self.assertEqual(len(second_tasks), 1)
        self.assertEqual(second_tasks[0]["card_id"], waiting_water.id)
        self.assertEqual(second_tasks[0]["to"]["binder_id"], self.red.id)
        self.assertEqual(second_tasks[0]["to"]["page"], 5)
        self.assertEqual(second_tasks[0]["to"]["slot"], 1)
        before_second = self._snapshot()
        self.assertNotEqual(before_second, before)

    def test_hold_target_marks_changed_when_the_starting_binder_is_gone(self):
        card = self.add_card(
            "org-hold-gone_en", "Demo Hold Gone", dex_ids=[], types=["Fire"],
            rarity="Common",
        )
        self.place_owned(card, binder=self.black, page=2, slots=(1,))
        self.place_owned(card, binder=self.red, page=1, slots=(1,))
        started = self.start(sections=["fire"])
        task = started["tasks"][0]
        self.assertEqual(task["reason"], "extra")
        self.assertEqual(task["to"]["kind"], "hold")
        before = next(
            entry for entry in self.overview()["open"]["tasks"]
            if entry["id"] == task["id"]
        )
        self.assertFalse(before["changed"])
        self.db.delete(self.db.get(Binder, self.hold.id))
        self.db.commit()
        after = next(
            entry for entry in self.overview()["open"]["tasks"]
            if entry["id"] == task["id"]
        )
        self.assertTrue(after["changed"])
