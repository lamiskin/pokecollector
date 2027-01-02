"""Wanted-pocket priority and whole-family sets outside ordered pages."""
import datetime
import json
import unittest
import uuid

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.sort_cards import router as sort_router
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        OpenWish, ScanJob, ScanJobItem, User, UserSetting, WishlistItem,
    )

    WANTED_DEPS = True
except ModuleNotFoundError:
    WANTED_DEPS = False


def card_fields(card_id, name, **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [4],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Common",
        "variants_normal": True,
        "variants_reverse": True,
        "variants_holo": True,
        "variants_first_edition": False,
    }
    fields.update(overrides)
    return fields


@unittest.skipUnless(WANTED_DEPS, "backend test dependencies are not installed")
class SortWantedFamilyTests(unittest.TestCase):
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
        self.user = User(username="wanted-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.red = Binder(
            name="Red Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=14, layout_rows=3, layout_columns=4,
            page_sections={
                **{str(page): "ordered" for page in range(1, 14)},
                "_ordered": {"dex": [1, 151], "label": "Demo Run"},
                "14": "fire",
            },
        )
        self.db.add_all([self.hold, self.box, self.red])
        self.db.flush()
        self.setup_value = {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": "Normal", "condition": "NM", "room": 4,
        }
        self._write_setup()
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(sort_router, prefix="/api/sort")
        self.app.include_router(organise_router, prefix="/api/sort/organise")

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

    def _write_setup(self, **overrides):
        value = {**self.setup_value, **overrides}
        self.setup_value = value
        row = (
            self.db.query(UserSetting)
            .filter(UserSetting.user_id == self.user.id, UserSetting.key == "sort_cards_setup")
            .first()
        )
        if row is None:
            self.db.add(UserSetting(
                user_id=self.user.id, key="sort_cards_setup", value=json.dumps(value),
            ))
        else:
            row.value = json.dumps(value)
        self.db.commit()

    def add_binder(self, name, pages=2, sections=None, show_wishes=True, rows=3, cols=4):
        binder = Binder(
            name=name, user_id=self.user.id, binder_type="collection",
            layout_pages=pages, layout_rows=rows if pages else None,
            layout_columns=cols if pages else None,
            page_sections=dict(sections or {}),
            show_wishes=show_wishes,
        )
        self.db.add(binder)
        self.db.commit()
        return binder

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.commit()
        return card

    def place_owned(self, card, *, binder, page=1, slots=(), variant="Normal",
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
        )
        self.db.add(entry)
        self.db.flush()
        placements = []
        for slot in slots:
            self._placement_seq += 1
            placement_row = BinderPlacement(
                id=f"10000000-0000-4000-8000-{self._placement_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            )
            self.db.add(placement_row)
            placements.append(placement_row)
        self.db.commit()
        return item, entry, placements

    def add_wish(self, binder, page, slot, **fields):
        wish = BinderWish(
            id=str(uuid.uuid4()), binder_id=binder.id, page=page, slot=slot,
            **fields,
        )
        self.db.add(wish)
        self.db.commit()
        return wish

    def make_job(self, specs, binder=None):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=(binder or self.hold).id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, spec in enumerate(specs):
            card = spec["card"]
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status="done", byte_size=100,
                matches=[{
                    "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
                }],
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults=spec.get(
                    "capture", {"variant": "Normal", "condition": "NM"},
                ),
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def mark_filed(self, items):
        for item in items:
            card_id = item.matches[0]["id"]
            card = self.db.query(Card).filter(Card.id == card_id).one()
            variant = item.capture_defaults.get("variant", "Normal")
            condition = item.capture_defaults.get("condition", "NM")
            existing = (
                self.db.query(CollectionItem)
                .filter(
                    CollectionItem.user_id == self.user.id,
                    CollectionItem.card_id == card.id,
                    CollectionItem.variant == variant,
                    CollectionItem.condition == condition,
                )
                .first()
            )
            created = False
            if existing is None:
                existing = CollectionItem(
                    user_id=self.user.id, card_id=card.id, quantity=1,
                    variant=variant, condition=condition, lang=card.lang,
                )
                self.db.add(existing)
                self.db.flush()
                created = True
            else:
                existing.quantity = int(existing.quantity or 0) + 1
                self.db.flush()
            allocation = (
                self.db.query(BinderCard)
                .filter(
                    BinderCard.binder_id == self.hold.id,
                    BinderCard.collection_item_id == existing.id,
                )
                .first()
            )
            if allocation is None:
                allocation = BinderCard(
                    binder_id=self.hold.id, card_id=card.id,
                    collection_item_id=existing.id, required_quantity=1,
                )
                self.db.add(allocation)
                self.db.flush()
            else:
                allocation.required_quantity = int(allocation.required_quantity or 1) + 1
            item.resolved = True
            item.confirmed_card_id = card.id
            item.review_outcome = {
                "result": "added", "group": "autoApproved", "cardId": card.id,
                "name": card.name, "options": {},
                "undo": {
                    "collection": {
                        "item_id": existing.id, "quantity": 1, "created": created,
                        "card_id": card.id, "variant": existing.variant,
                        "condition": existing.condition, "lang": existing.lang,
                        "purchase_price": None, "printing_details": [],
                    },
                    "binder": None,
                },
            }
        self.db.commit()

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def answer(self, job, view, choices):
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": choices},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def plan(self, job, unit_key=None):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": unit_key} if unit_key else {},
        )

    def tick(self, job, view, task_id, on):
        response = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": view["rev"]},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def close_sort(self, job):
        self.db.expire_all()
        stored = self.db.get(ScanJob, job.id)
        state = json.loads(json.dumps(stored.sort_state))
        state["status"] = "closed"
        stored.sort_state = state
        self.db.commit()

    def _wish_row(self, wish):
        return {
            "id": wish.id, "binder_id": wish.binder_id, "page": wish.page,
            "slot": wish.slot, "card_id": wish.card_id, "dex_id": wish.dex_id,
            "alternate_card_ids": list(wish.alternate_card_ids) if wish.alternate_card_ids else None,
            "rule": wish.rule, "variant": wish.variant, "condition": wish.condition,
        }

    def _physical_wishes(self):
        self.db.expire_all()
        return sorted(
            (
                row.id, row.binder_id, row.page, row.slot, row.card_id,
                row.dex_id, str(row.rule), row.variant, row.condition,
                tuple(row.alternate_card_ids or ()),
            )
            for row in self.db.query(BinderWish).all()
        )

    # ── A. Wanted-pocket priority ────────────────────────────────────────

    def test_wanted_pocket_in_unmarked_binder_is_filled_and_untick_restores_wish(self):
        card = self.add_card("want-1_en", "Torkoal", dex_ids=[324], types=["Fire"])
        alt = self.add_card("want-alt_en", "Dark Torkoal", dex_ids=[324], types=["Fire"])
        wish_binder = self.add_binder("Wishes", 2, {})
        wish = self.add_wish(
            wish_binder, 1, 5, card_id=card.id,
            alternate_card_ids=[alt.id], variant="Normal", condition="NM",
        )
        wish_id = wish.id
        wish_before = self._wish_row(wish)
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        item_id = str(items[0].id)
        record = view["verdicts"][item_id]
        self.assertIs(record.get("wanted"), True)
        self.assertEqual(
            (record["place"]["binder_id"], record["place"]["page"], record["place"]["slot"]),
            (wish_binder.id, 1, 5),
        )
        answer = next(entry for entry in view["answers"] if str(entry["item_id"]) == item_id)
        self.assertIs(answer["wanted"], True)
        self.assertIs(answer["staying"], False)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(
            entry for entry in plan_view["plan"]["tasks"]
            if str(entry.get("item_id")) == item_id
        )
        self.assertEqual(task["kind"], "put")
        self.assertIs(task.get("wanted"), True)
        self.assertEqual(task["to"], {
            "kind": "pocket", "binder_id": wish_binder.id, "page": 1, "slot": 5,
        })
        self.assertEqual(
            plan_view["verdicts"][item_id]["place"]["binder_id"], wish_binder.id,
        )
        ticked = self.tick(job, plan_view, task["id"], True)
        self.db.expire_all()
        placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == wish_binder.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 5,
        ).one()
        entry = self.db.get(BinderCard, placement.binder_card_id)
        self.assertEqual(entry.card_id, card.id)
        self.assertIsNone(self.db.get(BinderWish, wish_id))
        self.assertEqual(len(ticked["ticks"][task["id"]]["dropped_wishes"]), 1)
        unticked = self.tick(job, ticked, task["id"], False)
        self.db.expire_all()
        self.assertEqual(self._physical_wishes(), sorted([
            (
                wish_before["id"], wish_before["binder_id"], wish_before["page"],
                wish_before["slot"], wish_before["card_id"], wish_before["dex_id"],
                str(wish_before["rule"]), wish_before["variant"],
                wish_before["condition"], tuple(wish_before["alternate_card_ids"] or ()),
            ),
        ]))
        self.assertEqual(
            self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_id == wish_binder.id,
            ).count(),
            0,
        )
        self.assertTrue(unticked["ticks"] == {})

    def test_wanted_priority_ordered_before_wanted_and_deterministic_pockets(self):
        # Ordered slot for dex 4 is page 1 slot 4 in the red binder.
        ordered_card = self.add_card("ord-4_en", "Charmander", dex_ids=[4], types=["Fire"])
        wish_binder = self.add_binder("Wishes", 2, {})
        self.add_wish(wish_binder, 1, 2, card_id=ordered_card.id)
        job, items = self.make_job([{"card": ordered_card}])
        self.mark_filed(items)
        view = self.begin(job)
        item_id = str(items[0].id)
        record = view["verdicts"][item_id]
        self.assertIsNone(record.get("wanted"))
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        task = next(
            entry for entry in planned.json()["plan"]["tasks"]
            if str(entry.get("item_id")) == item_id
        )
        self.assertEqual(
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"]),
            (self.red.id, 1, 4),
        )
        self.assertNotEqual(task.get("wanted"), True)
        self.close_sort(job)

        # Deterministic when several want it: binder/page/slot order.
        first = self.add_card("tork-1_en", "Torkoal", dex_ids=[324], types=["Fire"])
        second = self.add_card("tork-2_en", "Dark Torkoal", dex_ids=[324], types=["Fire"])
        binder_a = self.add_binder("A Wishes", 2, {})
        binder_b = self.add_binder("B Wishes", 2, {})
        self.add_wish(binder_b, 1, 1, dex_id=324, rule="normal")
        self.add_wish(binder_a, 2, 4, dex_id=324, rule="normal")
        self.add_wish(binder_a, 1, 3, dex_id=324, rule="normal")
        job2, items2 = self.make_job([{"card": first}, {"card": second}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        self.assertEqual(
            view2["verdicts"][str(items2[0].id)]["place"]["binder_id"], binder_a.id,
        )
        self.assertEqual(
            (view2["verdicts"][str(items2[0].id)]["place"]["page"],
             view2["verdicts"][str(items2[0].id)]["place"]["slot"]),
            (1, 3),
        )
        self.assertIs(view2["verdicts"][str(items2[0].id)].get("wanted"), True)
        self.assertIs(view2["verdicts"][str(items2[1].id)].get("wanted"), True)
        self.assertEqual(
            (view2["verdicts"][str(items2[1].id)]["place"]["binder_id"],
             view2["verdicts"][str(items2[1].id)]["place"]["page"],
             view2["verdicts"][str(items2[1].id)]["place"]["slot"]),
            (binder_a.id, 2, 4),
        )
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        tasks2 = planned2.json()["plan"]["tasks"]
        self.assertTrue(all(task.get("wanted") is True for task in tasks2))

    def test_wanted_only_uses_show_wishes_binders_and_further_copies_continue_normally(self):
        first = self.add_card("tork-a_en", "Torkoal", dex_ids=[324], types=["Fire"])
        second = self.add_card("tork-b_en", "Dark Torkoal", dex_ids=[324], types=["Fire"])
        hidden = self.add_binder("Hidden Wishes", 2, {}, show_wishes=False)
        self.add_wish(hidden, 1, 1, dex_id=324, rule="normal")
        job, items = self.make_job([{"card": first}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertIsNone(record.get("wanted"))
        self.assertEqual(record["place"]["binder_id"], self.red.id)
        self.close_sort(job)

        # A visible wish takes the first copy; another copy files normally.
        visible = self.add_binder("Visible Wishes", 2, {})
        wish = self.add_wish(visible, 1, 2, dex_id=324, rule="normal")
        wish_id = wish.id
        job2, items2 = self.make_job([{"card": first}, {"card": second}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        first_record = view2["verdicts"][str(items2[0].id)]
        second_record = view2["verdicts"][str(items2[1].id)]
        self.assertIs(first_record.get("wanted"), True)
        self.assertEqual(
            (first_record["place"]["binder_id"], first_record["place"]["page"],
             first_record["place"]["slot"]),
            (visible.id, 1, 2),
        )
        self.assertIsNone(second_record.get("wanted"))
        self.assertEqual(second_record["place"]["binder_id"], self.red.id)
        planned = self.plan(job2)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(BinderWish, wish_id))

    def test_wanted_honours_variant_condition_alternate_and_rule(self):
        card = self.add_card(
            "var-card_en", "Torkoal", dex_ids=[324], types=["Fire"],
            set_id="set-a", variants_normal=True, variants_holo=True,
        )
        other = self.add_card(
            "rule-card_en", "Dark Torkoal", dex_ids=[324], types=["Fire"],
            set_id="set-a",
        )
        shown = self.add_card(
            "shown-set_en", "Shown Torkoal", dex_ids=[324], types=["Fire"],
            set_id="set-a",
        )
        binder = self.add_binder("Rules Wishes", 2, {})
        self.add_wish(binder, 1, 1, card_id=card.id, variant="Holo", condition="NM")
        self.add_wish(binder, 1, 2, card_id=shown.id, alternate_card_ids=[card.id])
        self.add_wish(binder, 1, 3, card_id=shown.id, rule="set")

        # Normal copy skips the Holo-only wish and fills the alternate wish.
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertIs(record.get("wanted"), True)
        self.assertEqual(
            (record["place"]["page"], record["place"]["slot"]), (1, 2),
        )
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        task = next(
            entry for entry in planned.json()["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        self.assertEqual(task["to"]["slot"], 2)
        self.close_sort(job)

        # A set-rule wish accepts a different printing of the same Pokémon set.
        job2, items2 = self.make_job([{"card": other}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertIs(record2.get("wanted"), True)
        self.assertEqual(record2["place"]["slot"], 3)
        self.close_sort(job2)

        # A condition worse than the wish minimum is refused, and a Holo copy
        # that passes is accepted into the Holo-only pocket.
        for leftover in self.db.query(BinderWish).filter(
            BinderWish.binder_id == binder.id,
        ).all():
            if leftover.slot != 1:
                self.db.delete(leftover)
        self.db.commit()
        job3, items3 = self.make_job([{"card": card, "capture": {
            "variant": "Holo", "condition": "LP",
        }}])
        self.mark_filed(items3)
        view3 = self.begin(job3)
        record3 = view3["verdicts"][str(items3[0].id)]
        self.assertIsNone(record3.get("wanted"))
        self.close_sort(job3)
        job4, items4 = self.make_job([{"card": card, "capture": {
            "variant": "Holo", "condition": "Mint",
        }}])
        self.mark_filed(items4)
        view4 = self.begin(job4)
        record4 = view4["verdicts"][str(items4[0].id)]
        self.assertIs(record4.get("wanted"), True)
        self.assertEqual(record4["place"]["slot"], 1)

    def test_surplus_and_duplicate_copies_fill_wanted_pockets_instead_of_hold(self):
        card = self.add_card("dup-want_en", "Torkoal", dex_ids=[324], types=["Fire"])
        self.place_owned(card, binder=self.box, variant="Normal", condition="NM")
        binder = self.add_binder("Dup Wishes", 2, {})
        self.add_wish(binder, 1, 1, card_id=card.id, variant="Normal", condition="NM")
        self.add_wish(binder, 1, 2, card_id=card.id, variant="Normal", condition="NM")
        job, items = self.make_job([
            {"card": card}, {"card": card}, {"card": card},
        ])
        self.mark_filed(items)
        view = self.begin(job)
        winner = view["verdicts"][str(items[0].id)]
        self.assertEqual(winner["reason"], "duplicate_owned")
        self.assertIs(winner.get("wanted"), True)
        wanted_records = [
            record for record in view["verdicts"].values()
            if record.get("wanted") is True
        ]
        self.assertEqual(len(wanted_records), 2)
        pockets = sorted(
            (record["place"]["page"], record["place"]["slot"], record["item_id"])
            for record in wanted_records
        )
        self.assertEqual([(1, 1), (1, 2)], [pocket[:2] for pocket in pockets])
        self.assertEqual({pocket[2] for pocket in pockets}, {
            items[0].id, items[1].id,
        })
        third = view["verdicts"][str(items[2].id)]
        self.assertIsNone(third.get("wanted"))
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        wanted_tasks = [
            task for task in planned.json()["plan"]["tasks"]
            if task.get("wanted") is True
        ]
        self.assertEqual(len(wanted_tasks), 2)
        self.assertTrue(all(
            task["to"]["binder_id"] == binder.id for task in wanted_tasks
        ))

    def test_wishlisted_record_without_wanted_pocket_and_preview_matches_tick(self):
        card = self.add_card("wl-1_en", "Torkoal", dex_ids=[324], types=["Fire"])
        self.db.add(WishlistItem(
            user_id=self.user.id, card_id=card.id, quantity=1,
        ))
        self.db.commit()
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertIs(record.get("wishlisted"), True)
        self.assertIsNone(record.get("wanted"))
        self.assertEqual(record["place"]["binder_id"], self.red.id)
        self.close_sort(job)
        # Without any wishlist entry there is no mark.
        other = self.add_card("wl-2_en", "Dark Torkoal", dex_ids=[324], types=["Fire"])
        job2, items2 = self.make_job([{"card": other}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        self.assertNotIn("wishlisted", view2["verdicts"][str(items2[0].id)])
        self.close_sort(job2)
        # An open wish outside binders also counts as the global wishlist.
        self.db.add(OpenWish(
            id=str(uuid.uuid4()), user_id=self.user.id, dex_id=324, rule="normal",
            created_at=datetime.datetime.utcnow(),
        ))
        self.db.commit()
        job3, items3 = self.make_job([{"card": other}])
        self.mark_filed(items3)
        view3 = self.begin(job3)
        self.assertIs(view3["verdicts"][str(items3[0].id)].get("wishlisted"), True)
        self.close_sort(job3)
        # With a wanted pocket the same card is wanted, not wishlisted.
        binder = self.add_binder("WL Wishes", 2, {})
        self.add_wish(binder, 1, 1, card_id=other.id)
        job4, items4 = self.make_job([{"card": other}])
        self.mark_filed(items4)
        view4 = self.begin(job4)
        record4 = view4["verdicts"][str(items4[0].id)]
        self.assertIs(record4.get("wanted"), True)
        self.assertNotIn("wishlisted", record4)

    def test_change_answer_replans_wanted_pocket_consistently(self):
        card = self.add_card("replan-want_en", "Torkoal", dex_ids=[324], types=["Fire"])
        fire_page = self.add_binder("Fire Page", 2, {"1": "fire"})
        wish_binder = self.add_binder("Replan Wishes", 2, {})
        wish = self.add_wish(wish_binder, 1, 4, card_id=card.id, condition="NM")
        wish_id = wish.id
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(entry for entry in plan_view["plan"]["tasks"] if entry.get("wanted"))
        self.assertEqual(task["to"]["binder_id"], wish_binder.id)
        changed = self.answer(job, plan_view, {
            str(items[0].id): {"condition": "MP"},
        })
        # The wish wants NM or better, so the new condition is no longer wanted.
        record = changed["verdicts"][str(items[0].id)]
        self.assertNotEqual(record.get("wanted"), True)
        self.assertEqual(record["place"]["binder_id"], self.red.id)
        self.assertEqual(record["place"]["page"], 14)
        new_tasks = [
            entry for entry in changed["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        ]
        self.assertEqual(len(new_tasks), 1)
        self.assertNotEqual(new_tasks[0].get("wanted"), True)
        self.assertEqual(new_tasks[0]["to"]["binder_id"], self.red.id)
        self.assertEqual(new_tasks[0]["to"]["page"], 14)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(BinderWish, wish_id))
        # Going back to NM restores the wanted pocket.
        back = self.answer(job, changed, {
            str(items[0].id): {"condition": "NM"},
        })
        record_back = back["verdicts"][str(items[0].id)]
        self.assertIs(record_back.get("wanted"), True)
        self.assertEqual(record_back["place"]["binder_id"], wish_binder.id)
        task_back = next(
            entry for entry in back["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        self.assertIs(task_back.get("wanted"), True)
        self.assertEqual(task_back["to"]["binder_id"], wish_binder.id)

    def test_annotate_marks_wanted_task_changed_when_wish_is_gone(self):
        card = self.add_card("gone-1_en", "Torkoal", dex_ids=[324], types=["Fire"])
        binder = self.add_binder("Gone Wishes", 2, {})
        wish = self.add_wish(binder, 1, 1, card_id=card.id)
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(entry for entry in plan_view["plan"]["tasks"] if entry.get("wanted"))
        self.assertFalse(task["changed"])
        self.db.delete(self.db.get(BinderWish, wish.id))
        self.db.commit()
        reloaded = self.client.get(f"/api/sort/jobs/{job.id}").json()
        task = next(entry for entry in reloaded["plan"]["tasks"] if entry.get("wanted"))
        self.assertTrue(task["changed"])
        self.assertEqual(task["changed_reason"], "wish")

    # ── B. Whole evolution families outside ordered pages ────────────────

    def test_whole_family_setting_defaults_off_and_round_trips(self):
        saved = self.client.get("/api/sort/setup").json()
        self.assertIs(saved["wholeFamilies"], False)
        binders = self.client.get("/api/sort/binders").json()
        self.assertIs(binders["options"]["wholeFamilies"], False)
        patched = self.client.patch(
            "/api/sort/setup/options", json={"wholeFamilies": True},
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        self.assertIs(patched.json()["wholeFamilies"], True)
        kept = self.client.put("/api/sort/setup", json={
            **self.setup_value, "variant": "Normal", "condition": "NM",
        }).json()
        self.assertIs(kept["wholeFamilies"], True)
        self._write_setup(wholeFamilies=False)

    def _seed_water_family_ordered(self):
        horsea = self.add_card(
            "horsea_en", "Horsea", dex_ids=[116], types=["Water"],
        )
        seadra = self.add_card(
            "seadra_en", "Seadra", dex_ids=[117], types=["Water"],
        )
        kingdra = self.add_card(
            "kingdra_en", "Kingdra", dex_ids=[230], types=["Water"],
        )
        self.red.page_sections = {
            **{str(page): "ordered" for page in range(1, 14)},
            "_ordered": {"dex": [1, 151], "label": "Demo Run"},
            "14": "water",
        }
        self.db.commit()
        # Ordered slots: dex 116 -> page 10 slot 8? and 117 -> page 10 slot 9.
        _, _, horsea_places = self.place_owned(
            horsea, binder=self.red, page=10, slots=(8,),
        )
        _, _, seadra_places = self.place_owned(
            seadra, binder=self.red, page=10, slots=(9,),
        )
        return horsea, seadra, kingdra, horsea_places[0], seadra_places[0]

    def test_outside_member_builds_whole_family_and_wishes_ordered_members(self):
        _, _, kingdra, horsea_place, seadra_place = self._seed_water_family_ordered()
        self._write_setup(wholeFamilies=True)
        job, items = self.make_job([{"card": kingdra}])
        self.mark_filed(items)
        view = self.begin(job)
        self.assertEqual(
            view["verdicts"][str(items[0].id)]["place"]["page"], 14,
        )
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(
            entry for entry in plan_view["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        self.assertEqual((task["to"]["page"], task["to"]["binder_id"]), (14, self.red.id))
        ticked = self.tick(job, plan_view, task["id"], True)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).filter(
            BinderWish.binder_id == self.red.id,
            BinderWish.page == 14,
        ).all()
        self.assertEqual(
            sorted(wish.dex_id for wish in wishes), [116, 117],
        )
        # Ordered copies never move.
        self.assertIsNotNone(self.db.get(BinderPlacement, horsea_place.id))
        self.assertIsNotNone(self.db.get(BinderPlacement, seadra_place.id))
        unit = task.get("unit") or {}
        self.assertEqual(sorted(int(slot) for slot in (unit.get("slots") or [])), [1, 5, 9])
        # Untick restores everything, including the created wishes.
        self.tick(job, ticked, task["id"], False)
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderWish).filter(BinderWish.binder_id == self.red.id).count(),
            0,
        )
        self.assertIsNotNone(self.db.get(BinderPlacement, horsea_place.id))
        self.assertIsNotNone(self.db.get(BinderPlacement, seadra_place.id))

    def test_first_spare_of_ordered_card_is_not_duplicate_to_trade(self):
        horsea, seadra, _, horsea_place, seadra_place = self._seed_water_family_ordered()
        self._write_setup(wholeFamilies=True)
        job, items = self.make_job([{"card": horsea}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "new")
        self.assertNotEqual(record["reason"], "duplicate_owned")
        self.assertEqual(record["place"]["page"], 14)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(
            entry for entry in plan_view["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        ticked = self.tick(job, plan_view, task["id"], True)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).filter(
            BinderWish.binder_id == self.red.id,
            BinderWish.page == 14,
        ).all()
        self.assertEqual(sorted(wish.dex_id for wish in wishes), [117, 230])
        self.assertIsNotNone(self.db.get(BinderPlacement, horsea_place.id))
        self.assertIsNotNone(self.db.get(BinderPlacement, seadra_place.id))
        self.close_sort(job)

        # Once the family set has that member, the next spare is a duplicate.
        job2, items2 = self.make_job([{"card": horsea}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        self.assertEqual(
            (view2["verdicts"][str(items2[0].id)]["verdict"],
             view2["verdicts"][str(items2[0].id)]["reason"]),
            ("same", "duplicate_owned"),
        )
        self._write_setup(wholeFamilies=False)

    def test_family_entirely_inside_ordered_range_is_unchanged(self):
        charmander = self.add_card(
            "inside-4_en", "Charmander", dex_ids=[4], types=["Fire"],
        )
        self.place_owned(charmander, binder=self.red, page=1, slots=(4,))
        self._write_setup(wholeFamilies=True)
        job, items = self.make_job([{"card": charmander}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(
            (record["verdict"], record["reason"]),
            ("same", "duplicate_owned"),
        )
        self.assertIsNone(record.get("wanted"))
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assertEqual(planned.json()["plan"]["tasks"], [])
        self._write_setup(wholeFamilies=False)

    def test_whole_family_off_keeps_outside_member_lone_and_no_wishes(self):
        _, _, kingdra, _, _ = self._seed_water_family_ordered()
        self._write_setup(wholeFamilies=False)
        job, items = self.make_job([{"card": kingdra}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["box_reason"], "lone")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        task = next(
            entry for entry in planned.json()["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        self.assertEqual(task["kind"], "box")
        self.tick(job, planned.json(), task["id"], True)
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderWish).filter(BinderWish.binder_id == self.red.id).count(),
            0,
        )

    def test_organise_applies_whole_family_and_wanted_pockets(self):
        _, _, kingdra, horsea_place, seadra_place = self._seed_water_family_ordered()
        source = self.add_binder("Source", 2, {})
        self.place_owned(kingdra, binder=source, page=1, slots=(1,))
        self._write_setup(wholeFamilies=True)
        body = {
            "binder_ids": [source.id],
            "sections": ["water"],
            "special_copy_ids": [],
            "answers": {},
            "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        view = started.json()
        task = next(
            entry for entry in view["tasks"]
            if (entry.get("copy") or {}).get("card_id") == kingdra.id
        )
        self.assertEqual((task["to"]["binder_id"], task["to"]["page"]), (self.red.id, 14))
        ticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": True, "rev": view["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).filter(
            BinderWish.binder_id == self.red.id,
            BinderWish.page == 14,
        ).all()
        self.assertEqual(sorted(wish.dex_id for wish in wishes), [116, 117])
        self.assertIsNotNone(self.db.get(BinderPlacement, horsea_place.id))
        self.assertIsNotNone(self.db.get(BinderPlacement, seadra_place.id))
        unticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": False, "rev": ticked.json()["rev"]},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderWish).filter(BinderWish.binder_id == self.red.id).count(),
            0,
        )
        self.client.post(
            "/api/sort/organise/finish", json={"rev": unticked.json()["rev"]},
        )
        self._write_setup(wholeFamilies=False)

        # Wanted pocket priority in Organise, including a preview page with no marks.
        card = self.add_card("org-want_en", "Torkoal", dex_ids=[324], types=["Fire"])
        source2 = self.add_binder("Source Two", 2, {})
        self.place_owned(card, binder=source2, page=1, slots=(1,))
        wanted = self.add_binder("Organise Wishes", 2, {})
        self.add_binder("Fire Page", 2, {"1": "fire"})
        wish = self.add_wish(wanted, 2, 3, card_id=card.id)
        wish_id = wish.id
        body2 = {
            "binder_ids": [source2.id],
            "sections": ["fire"],
            "special_copy_ids": [],
            "answers": {},
            "add_wishes": True,
        }
        preview2 = self.client.post("/api/sort/organise/preview", json=body2)
        self.assertEqual(preview2.status_code, 200, preview2.text)
        started2 = self.client.post("/api/sort/organise/start", json=body2)
        self.assertEqual(started2.status_code, 200, started2.text)
        view2 = started2.json()
        task2 = next(entry for entry in view2["tasks"] if entry.get("wanted") is True)
        self.assertEqual(
            (task2["to"]["binder_id"], task2["to"]["page"], task2["to"]["slot"]),
            (wanted.id, 2, 3),
        )
        ticked2 = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task2["id"], "on": True, "rev": view2["rev"]},
        )
        self.assertEqual(ticked2.status_code, 200, ticked2.text)
        self.db.expire_all()
        self.assertIsNone(self.db.get(BinderWish, wish_id))
        unticked2 = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task2["id"], "on": False, "rev": ticked2.json()["rev"]},
        )
        self.assertEqual(unticked2.status_code, 200, unticked2.text)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(BinderWish, wish.id))


if __name__ == "__main__":
    unittest.main()
