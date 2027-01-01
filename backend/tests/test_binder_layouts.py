"""Physical-copy integrity and API regressions, without external services."""
import datetime
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from api.binder_layouts import clear_binder_wish, fill_binder_slot, get_binder_layout, move_binder_copy, remove_binder_copy, set_binder_wish, update_binder_layout, undo_binder_layout
from api.binders import (
    convert_collection_binder_to_wishlist, delete_binder, remove_binder_entry,
    remove_card_from_binder, switch_binder_entry_card, update_binder_entry,
)
from api.collection import remove_from_collection, update_collection_item
from api.public import get_public_binder_layout, get_public_card_locations
from database import Base
from models import Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionCardPhoto, CollectionItem, ProductCard, ProductPurchase, User, Setting, WishlistItem
from schemas import BinderCardUpdate, BinderCardSwitch, BinderCopyRemoval, BinderLayoutPreview, BinderLayoutUpdate, BinderLayoutUndo, BinderPlacementMove, BinderSlotFill, BinderUpdate, BinderWishClear, BinderWishSet, CollectionItemUpdate
from services.binder_layout_schema import migrate_binder_layout_schema
from services.binder_layouts import card_locations, layout_state, preview_layout, require_unplaced
from services.card_list_removal import remove_card_list_entries


class BinderLayoutTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        @event.listens_for(self.engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine, autoflush=False)()
        self.user = User(username="binder-owner", hashed_password="x", is_active=True,
                         is_profile_public=True, public_handle="binder-owner")
        self.other = User(username="other-owner", hashed_password="x", is_active=True)
        self.a = Card(id="example-1_en", name="Pikachu", lang="en", playable_fingerprint="same", images_small="https://example.com/card.png")
        self.b = Card(id="example-2_en", name="Raichu", lang="en", playable_fingerprint="same")
        self.db.add_all([self.user, self.other, self.a, self.b])
        self.db.flush()
        self.binder = Binder(name="Example Binder", user_id=self.user.id, binder_type="collection", is_public=True)
        self.item = CollectionItem(user_id=self.user.id, card_id=self.a.id, quantity=3, variant="Normal", condition="NM")
        self.second_item = CollectionItem(user_id=self.user.id, card_id=self.b.id, quantity=2, variant="Holo", condition="LP")
        self.db.add_all([self.binder, self.item, self.second_item])
        self.db.flush()
        self.entry = BinderCard(binder_id=self.binder.id, card_id=self.a.id, collection_item_id=self.item.id, required_quantity=3)
        self.second = BinderCard(binder_id=self.binder.id, card_id=self.b.id, collection_item_id=self.second_item.id, required_quantity=2)
        self.db.add_all([self.entry, self.second, Setting(key="public_profiles_enabled", value="true")])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def state(self):
        return get_binder_layout(self.binder.id, current_user=self.user, db=self.db)

    def configure(self, pages=2, columns=3, confirmed=None, revision=None, first_page_single=False):
        return update_binder_layout(self.binder.id, BinderLayoutUpdate(
            page_count=pages, columns=columns, first_page_single=first_page_single,
            expected_revision=revision or self.state()["revision"],
            confirmed_unplace_ids=confirmed or [],
        ), current_user=self.user, db=self.db)

    def move(self, entry=None, source=None, page=1, slot=1, confirm=False, revision=None):
        return move_binder_copy(self.binder.id, BinderPlacementMove(
            binder_card_id=(entry or self.entry).id, placement_id=source, page=page, slot=slot,
            confirm_occupied=confirm, expected_revision=revision or self.state()["revision"],
        ), current_user=self.user, db=self.db)

    def undo(self, revision=None):
        return undo_binder_layout(self.binder.id, BinderLayoutUndo(expected_revision=revision or self.state()["revision"]),
                                 current_user=self.user, db=self.db)

    def remove(self, entry=None, placement=None, owned=False, revision=None, no_revision=False):
        body = {
            "binder_card_id": (entry or self.entry).id, "placement_id": placement,
            "remove_owned_copy": owned,
        }
        if not no_revision:
            body["expected_revision"] = revision or self.state()["revision"]
        return remove_binder_copy(self.binder.id, BinderCopyRemoval(**body),
                                  current_user=self.user, db=self.db)

    def assert_conflict(self, operation, status=409):
        with self.assertRaises(HTTPException) as caught:
            operation()
        self.assertEqual(caught.exception.status_code, status)
        self.db.rollback()

    def test_enabling_never_infers_gallery_order_or_changes_allocations(self):
        state = self.configure(20)
        self.assertEqual(state["layout"], {"page_count": 20, "rows": 3, "columns": 3, "first_page_single": False})
        self.assertEqual((state["placed_count"], state["unplaced_count"]), (0, 5))
        self.assertEqual(self.item.quantity, 3)
        self.assertEqual(self.entry.required_quantity, 3)

    def test_tray_lists_entries_in_the_order_they_joined_the_binder(self):
        import datetime
        # The second entry was scanned first (an entry is dated by its scan).
        self.entry.added_at = datetime.datetime(2026, 12, 5, 8, 0, 0)
        self.second.added_at = datetime.datetime(2026, 12, 5, 7, 0, 0)
        self.db.commit()
        revision = self.state()["revision"]
        self.assertEqual([e["binder_card_id"] for e in self.state()["entries"]], [self.second.id, self.entry.id])
        self.second.added_at = datetime.datetime(2026, 12, 5, 9, 0, 0)
        self.db.commit()
        self.assertEqual([e["binder_card_id"] for e in self.state()["entries"]], [self.entry.id, self.second.id])
        self.assertEqual(self.state()["revision"], revision, "ordering never changes the layout revision")

    def test_three_duplicates_two_pages_tray_search_swap_and_undo(self):
        self.configure()
        self.move(slot=7)
        state = self.move(page=2, slot=3)
        placements = state["placements"]
        locations = card_locations(self.db, self.user.id, self.a.id)["locations"]
        self.assertEqual([(r["page"], r["slot"], r["quantity"]) for r in locations], [(1, 7, 1), (2, 3, 1), (None, None, 1)])
        state = self.move(entry=self.second, slot=1)
        before = state["placements"]
        self.assert_conflict(lambda: self.move(source=placements[0]["id"], slot=1))
        self.assertEqual(self.state()["placements"], before)
        swapped = self.move(source=placements[0]["id"], slot=1, confirm=True)
        self.assertEqual(next(p["slot"] for p in swapped["placements"] if p["binder_card_id"] == self.second.id), 7)
        restored = self.undo()
        self.assertEqual(restored["placements"], before)
        self.assertFalse(restored["can_undo"])
        self.assertEqual(self.item.quantity, 3)

    def test_tray_replace_displaces_exactly_one_and_undo_restores_identity(self):
        self.configure()
        before = self.move()["placements"]
        result = self.move(entry=self.second, confirm=True)
        self.assertEqual(result["placed_count"], 1)
        self.assertEqual(next(e["unplaced_quantity"] for e in result["entries"] if e["binder_card_id"] == self.entry.id), 3)
        self.assertEqual(self.undo()["placements"], before)

    def test_return_to_tray_preserves_membership_and_copy_count(self):
        self.configure()
        p = self.move()["placements"][0]
        state = self.move(source=p["id"], page=None, slot=None)
        self.assertEqual((state["placed_count"], state["unplaced_count"]), (0, 5))
        self.assertIsNotNone(self.db.get(BinderCard, self.entry.id))
        self.assertEqual(self.undo()["placements"], [p])

    def test_removing_a_placed_copy_frees_its_pocket_and_decrements_membership(self):
        self.configure()
        p = self.move()["placements"][0]
        move_revision = self.state()["revision"]
        state = self.remove(placement=p["id"])
        self.assertEqual(state["placed_count"], 0)
        self.assertNotIn(p["id"], [row["id"] for row in state["placements"]])
        row = next(e for e in state["entries"] if e["binder_card_id"] == self.entry.id)
        self.assertEqual((row["quantity"], row["unplaced_quantity"], row["owned_quantity"]), (2, 2, 3))
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 2)
        self.assertEqual(self.db.get(CollectionItem, self.item.id).quantity, 3)
        self.assertTrue(state["can_undo"])
        self.assert_conflict(lambda: self.undo(revision=move_revision))
        self.assertEqual(self.undo()["placements"], [p])
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 3)

    def test_removing_the_only_copy_deletes_the_entry_and_pocket(self):
        self.second.required_quantity = 1
        self.db.commit()
        self.configure()
        p = self.move(entry=self.second)["placements"][0]
        state = self.remove(entry=self.second, placement=p["id"])
        self.assertIsNone(self.db.get(BinderCard, self.second.id))
        self.assertEqual(self.db.query(BinderPlacement).filter_by(binder_card_id=self.second.id).count(), 0)
        self.assertNotIn(self.second.id, [e["binder_card_id"] for e in state["entries"]])
        self.assertEqual(self.db.get(CollectionItem, self.second_item.id).quantity, 2)

    def test_remove_owned_copy_decrements_then_deletes_item_and_its_photo(self):
        self.db.add_all([
            CollectionCardPhoto(user_id=self.user.id, card_id=self.a.id, data=b"jpeg"),
            CollectionCardPhoto(user_id=self.user.id, card_id=self.b.id, data=b"jpeg"),
        ])
        self.db.commit()
        self.configure()
        p = self.move()["placements"][0]
        state = self.remove(placement=p["id"], owned=True)
        self.assertEqual(self.db.get(CollectionItem, self.item.id).quantity, 2)
        row = next(e for e in state["entries"] if e["binder_card_id"] == self.entry.id)
        self.assertEqual((row["quantity"], row["owned_quantity"]), (2, 2))
        self.remove(owned=True)
        self.remove(owned=True)
        self.assertIsNone(self.db.get(CollectionItem, self.item.id))
        self.assertIsNone(self.db.get(BinderCard, self.entry.id))
        self.assertIsNone(self.db.query(CollectionCardPhoto).filter_by(user_id=self.user.id, card_id=self.a.id).first())
        self.assertEqual(self.db.get(CollectionItem, self.second_item.id).quantity, 2)
        self.assertIsNotNone(self.db.query(CollectionCardPhoto).filter_by(user_id=self.user.id, card_id=self.b.id).first())

    def test_last_owned_copy_linked_to_a_product_is_refused_unchanged(self):
        self.item.quantity = 1
        self.entry.required_quantity = 1
        purchase = ProductPurchase(product_name="Booster box", user_id=self.user.id, purchase_price=100.0,
                                   purchase_date=datetime.date(2026, 1, 1))
        self.db.add(purchase)
        self.db.flush()
        self.db.add(ProductCard(product_id=purchase.id, user_id=self.user.id, card_id=self.a.id,
                                collection_item_id=self.item.id, initial_quantity=1, active_quantity=1))
        self.db.commit()
        self.configure()
        p = self.move()["placements"][0]
        before = self.state()
        self.assert_conflict(lambda: self.remove(placement=p["id"], owned=True))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.db.get(CollectionItem, self.item.id).quantity, 1)
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 1)
        self.assertEqual(self.db.query(BinderPlacement).count(), 1)

    def test_owned_removal_never_orphans_a_surviving_binder_entry(self):
        # Legacy overallocation: the owned row holds fewer copies than the binder
        # reserves. Deleting the row would leave membership pointing at nothing.
        self.item.quantity = 1
        self.entry.required_quantity = 2
        self.db.commit()
        self.configure()
        before = self.state()
        self.assert_conflict(lambda: self.remove(owned=True))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.db.get(CollectionItem, self.item.id).quantity, 1)
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 2)

    def test_stale_revision_leaves_copy_removal_unchanged(self):
        self.configure()
        p = self.move()["placements"][0]
        stale = self.state()["revision"]
        self.move(slot=2)
        before = self.state()
        self.assert_conflict(lambda: self.remove(placement=p["id"], revision=stale))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 3)

    def test_explicit_placed_copy_removal_needs_no_layout_revision(self):
        self.configure()
        p = self.move()["placements"][0]
        state = self.remove(placement=p["id"], no_revision=True)
        self.assertEqual((state["placed_count"], state["unplaced_count"]), (0, 4))
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 2)
        self.assertEqual(self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_card_id == self.entry.id,
        ).count(), 0)

    def test_unversioned_copy_removal_rejects_a_placement_that_moved(self):
        self.configure()
        p = self.move()["placements"][0]
        # Return to the tray, then place a copy again: the old placement is gone
        # and the new one has a different identity.
        self.move(source=p["id"], page=None, slot=None)
        self.move(slot=3)
        before = self.state()
        self.assert_conflict(lambda: self.remove(placement=p["id"], no_revision=True))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 3)

    def test_copy_removal_is_owner_scoped_and_clears_legacy_entries(self):
        self.configure()
        self.assert_conflict(lambda: remove_binder_copy(self.binder.id, BinderCopyRemoval(
            binder_card_id=self.entry.id, expected_revision=self.state()["revision"],
        ), current_user=self.other, db=self.db), 404)
        self.entry.collection_item_id = None
        self.db.commit()
        state = self.remove()
        row = next(e for e in state["entries"] if e["binder_card_id"] == self.entry.id)
        self.assertEqual((row["quantity"], row["owned_quantity"], row["unresolved"]), (2, None, True))
        self.assert_conflict(lambda: self.remove(owned=True))
        self.assertEqual(self.db.get(BinderCard, self.entry.id).required_quantity, 2)

    def test_outside_bounds_and_exhausted_tray_leave_original_state(self):
        self.configure(1)
        self.assert_conflict(lambda: self.move(page=2), 422)
        self.assert_conflict(lambda: self.move(slot=10), 422)
        for slot in range(1, 4):
            self.move(slot=slot)
        before = self.state()
        self.assert_conflict(lambda: self.move(slot=4))
        self.assertEqual(self.state(), before)

    def test_four_column_layout_has_twelve_stable_slots(self):
        self.configure(2, columns=4)
        self.move(slot=12)
        self.assert_conflict(lambda: self.move(page=3), 422)
        self.assertEqual(self.state()["placements"][0]["slot"], 12)

    def test_stale_move_and_undo_cannot_overwrite_intervening_change(self):
        self.configure()
        revision = self.state()["revision"]
        state = self.move()
        self.assert_conflict(lambda: self.move(slot=2, revision=revision))
        self.move(slot=2)
        self.assert_conflict(lambda: self.undo(revision=state["revision"]))
        self.assertEqual(self.state()["placed_count"], 2)

    def test_gallery_membership_change_invalidates_undo(self):
        self.configure()
        revision = self.move()["revision"]
        update_binder_entry(self.binder.id, self.entry.id, BinderCardUpdate(required_quantity=2), current_user=self.user, db=self.db)
        self.assertFalse(self.state()["can_undo"])
        self.assert_conflict(lambda: self.undo(revision=revision))

    def test_growth_preserves_locations_shrink_requires_exact_preview(self):
        self.configure(3)
        self.move(page=3, slot=8)
        original = self.state()["placements"]
        self.configure(4)
        self.assertEqual(self.state()["placements"], original)
        preview = preview_layout(self.db, self.binder, BinderLayoutPreview(page_count=2))
        self.assertEqual([p["id"] for p in preview["affected"]], [original[0]["id"]])
        self.assert_conflict(lambda: self.configure(2))
        self.configure(2, confirmed=[original[0]["id"]])
        self.assertEqual(self.state()["placed_count"], 0)
        self.assertEqual(self.undo()["placements"], original)

    def test_geometry_change_returns_all_copies_not_reinterprets_slots(self):
        self.configure()
        p = self.move(slot=1)["placements"][0]
        preview = preview_layout(self.db, self.binder, BinderLayoutPreview(page_count=2, columns=4))
        self.assertEqual(len(preview["affected"]), 1)
        self.assert_conflict(lambda: self.configure(columns=4))
        self.assertEqual(self.configure(columns=4, confirmed=[p["id"]])["placed_count"], 0)

    def test_disable_requires_preview_and_undo_restores_layout(self):
        self.configure()
        p = self.move()["placements"][0]
        self.assert_conflict(lambda: self.configure(None))
        result = self.configure(None, confirmed=[p["id"]])
        self.assertIsNone(result["layout"])
        self.assertEqual(result["unplaced_count"], 5)
        self.assertEqual(self.undo()["placements"], [p])

    def test_owner_isolation_and_planned_lists_and_decks_unchanged(self):
        self.assert_conflict(lambda: get_binder_layout(self.binder.id, current_user=self.other, db=self.db), 404)
        for kind in ("wishlist", "deck", "physical_deck"):
            binder = Binder(name=kind, binder_type=kind, user_id=self.user.id)
            self.db.add(binder)
            self.db.commit()
            self.assert_conflict(lambda: get_binder_layout(binder.id, current_user=self.user, db=self.db))

    def test_legacy_unresolved_entries_visible_but_never_invent_owned_links(self):
        self.entry.collection_item_id = None
        self.db.commit()
        state = self.configure()
        row = next(e for e in state["entries"] if e["binder_card_id"] == self.entry.id)
        self.assertTrue(row["unresolved"])
        self.assertIsNone(row["collection_item_id"])
        self.assert_conflict(lambda: self.move())

    def test_foreign_inventory_link_never_placeable_or_exposes_attributes(self):
        self.item.user_id = self.other.id
        self.db.commit()
        row = self.configure()["entries"][0]
        self.assertTrue(row["unresolved"])
        self.assertIsNone(row["condition"])
        self.assert_conflict(lambda: self.move())

    def test_quantity_reduction_deletion_bulk_remove_and_conversion_require_chosen_unplacement(self):
        self.configure()
        self.move()
        operations = [
            lambda: update_binder_entry(self.binder.id, self.entry.id, BinderCardUpdate(required_quantity=1), current_user=self.user, db=self.db),
            lambda: remove_binder_entry(self.binder.id, self.entry.id, current_user=self.user, db=self.db),
            lambda: remove_card_from_binder(self.binder.id, self.a.id, current_user=self.user, db=self.db),
            lambda: delete_binder(self.binder.id, current_user=self.user, db=self.db),
            lambda: convert_collection_binder_to_wishlist(self.binder.id, current_user=self.user, db=self.db),
            lambda: remove_card_list_entries(self.db, self.user.id, self.binder.id, [self.entry.id], deck=False),
        ]
        # One placed copy still fits a reduced quantity of one; the tray alone is
        # reduced. Two placed copies require an explicit choice before reduction.
        self.move(slot=2)
        for operation in operations:
            self.assert_conflict(operation)
            self.assertEqual(self.state()["placed_count"], 2)

    def refusal(self, operation):
        with self.assertRaises(HTTPException) as caught:
            operation(None)
        self.assertEqual(caught.exception.status_code, 409)
        self.db.rollback()
        return caught.exception.detail

    def fill(self, item=None, page=1, slot=1, revision=None, user=None):
        return fill_binder_slot(self.binder.id, BinderSlotFill(
            collection_item_id=(item or self.item).id, page=page, slot=slot,
            expected_revision=revision or self.state()["revision"],
        ), current_user=user or self.user, db=self.db)

    def test_confirmed_reduction_gives_up_only_the_last_slots(self):
        self.configure()
        self.move(slot=7)
        self.move(page=2, slot=3)
        self.move(slot=2)
        def reduce(token):
            return update_binder_entry(self.binder.id, self.entry.id, BinderCardUpdate(required_quantity=2),
                                       current_user=self.user, db=self.db, release_placed=token)
        detail = self.refusal(reduce)
        self.assertEqual([(l["page"], l["slot"]) for l in detail["locations"]], [(2, 3)])
        reduce(detail["release_token"])
        state = self.state()
        self.assertEqual([(p["page"], p["slot"]) for p in state["placements"]], [(1, 2), (1, 7)])
        self.assertEqual(state["entries"][0]["quantity"], 2)

    def test_confirmation_is_only_good_for_the_slots_it_named(self):
        self.configure()
        placed = self.move()["placements"][0]
        def drop(token):
            return remove_binder_entry(self.binder.id, self.entry.id, current_user=self.user, db=self.db, release_placed=token)
        token = self.refusal(drop)["release_token"]
        self.move(source=placed["id"], slot=5)
        self.assert_conflict(lambda: drop(token))
        self.assertEqual(self.state()["placed_count"], 1)
        drop(self.refusal(drop)["release_token"])
        self.assertEqual(self.state()["placed_count"], 0)
        self.assertIsNone(self.db.get(BinderCard, self.entry.id))

    def test_every_confirmable_action_completes_with_its_token(self):
        from schemas import ReleaseAssignmentsRequest
        from services.collection_removal_conflicts import release_confirmed_assignments
        args = dict(current_user=self.user, db=self.db)
        def release(token):
            return release_confirmed_assignments(self.db, self.user, ReleaseAssignmentsRequest(
                item_ids=[self.item.id], assignments=[{"assignment_id": self.entry.id, "list_id": self.binder.id,
                                                       "item_id": self.item.id, "quantity": 3}]), release_placed=token)
        def switch(token):
            with patch("api.binders._ensure_card_gameplay_data", side_effect=lambda db, card: card):
                return switch_binder_entry_card(self.binder.id, self.entry.id,
                    BinderCardSwitch(collection_item_id=self.second_item.id), **args, release_placed=token)
        actions = {
            "card": lambda t: remove_card_from_binder(self.binder.id, self.a.id, **args, release_placed=t),
            "bulk": lambda t: remove_card_list_entries(self.db, self.user.id, self.binder.id, [self.entry.id], deck=False, release_placed=t),
            "release": release, "switch": switch,
            "convert": lambda t: convert_collection_binder_to_wishlist(self.binder.id, **args, release_placed=t),
            "delete": lambda t: delete_binder(self.binder.id, **args, release_placed=t),
        }
        for name in actions:
            with self.subTest(name):
                self.tearDown(); self.setUp()
                args.update(current_user=self.user, db=self.db)
                self.second_item.quantity = 9
                self.db.commit()
                self.configure()
                self.move()
                self.move(entry=self.second, slot=2)
                detail = self.refusal(actions[name])
                self.assertEqual(detail["code"], "placed_copies")
                self.assertEqual(detail["count"], 2 if name in ("convert", "delete") else 1)
                actions[name](detail["release_token"])
                left = self.db.query(BinderPlacement).all()
                self.assertEqual([p.slot for p in left], [] if name in ("convert", "delete") else [2])

    def test_optimizer_frees_only_the_slots_of_entries_it_switches(self):
        from api.binders import apply_binder_print_optimization
        third = CollectionItem(user_id=self.user.id, card_id=self.b.id, quantity=3, variant="Normal", condition="NM")
        self.db.add(third)
        self.db.commit()
        self.configure()
        self.move()
        self.move(entry=self.second, slot=2)
        # The second recommendation has no suitable target, so it is skipped.
        preview = {"recommendations": [
            {"binder_card_id": self.entry.id, "suggested": {"collection_item_id": third.id}, "total_savings": 1},
            {"binder_card_id": self.second.id, "suggested": {"collection_item_id": None}, "total_savings": 1},
        ]}
        with patch("api.binders._build_print_optimization_preview", return_value=preview):
            def apply(token):
                return apply_binder_print_optimization(self.binder.id, current_user=self.user, db=self.db, release_placed=token)
            apply(self.refusal(apply)["release_token"])
        self.assertEqual([(p["binder_card_id"], p["slot"]) for p in self.state()["placements"]], [(self.second.id, 2)])

    def test_filling_a_slot_adds_and_places_one_copy_and_undoes_both(self):
        extra = CollectionItem(user_id=self.user.id, card_id=self.b.id, quantity=2, variant="Normal", condition="NM")
        self.db.add(extra)
        self.db.commit()
        self.configure()
        first = self.fill(extra, page=2, slot=4)
        placed = first["placements"][0]
        self.assertEqual((placed["page"], placed["slot"], self.db.get(BinderCard, placed["binder_card_id"]).collection_item_id), (2, 4, extra.id))
        second = self.fill(extra, slot=1)
        self.assertEqual(self.db.get(BinderCard, placed["binder_card_id"]).required_quantity, 2)
        self.assertEqual(second["placed_count"], 2)
        self.assertEqual(self.undo()["placements"], [placed])
        self.assertEqual(self.db.get(BinderCard, placed["binder_card_id"]).required_quantity, 1)
        # Undoing the first fill of a card takes its entry out again.
        filled = self.db.get(BinderCard, placed["binder_card_id"])
        self.move(entry=filled, source=placed["id"], page=None, slot=None)
        self.remove(entry=filled)
        self.fill(extra, slot=3)
        self.assertEqual(self.undo()["placed_count"], 0)
        self.assertEqual(self.db.query(BinderCard).filter_by(collection_item_id=extra.id).count(), 0)

    def test_filling_a_slot_refuses_used_foreign_occupied_and_stale(self):
        extra = CollectionItem(user_id=self.user.id, card_id=self.b.id, quantity=5, variant="Normal", condition="NM")
        foreign = CollectionItem(user_id=self.other.id, card_id=self.b.id, quantity=5, variant="Normal")
        self.db.add_all([extra, foreign])
        self.db.commit()
        self.assert_conflict(lambda: self.fill(extra))  # no pages yet
        stale = self.configure()["revision"]
        self.assert_conflict(lambda: self.fill(self.item))  # all three copies already here
        self.assert_conflict(lambda: self.fill(foreign), 404)
        self.assert_conflict(lambda: self.fill(extra, page=3), 422)
        self.assert_conflict(lambda: self.fill(extra, user=self.other), 404)
        self.fill(extra)
        self.assert_conflict(lambda: self.fill(extra))
        self.assert_conflict(lambda: self.fill(extra, slot=2, revision=stale))
        self.assertEqual(self.state()["placed_count"], 1)

    def test_undoing_removal_restores_a_deleted_entry_with_its_identity(self):
        self.second.required_quantity = 1
        self.db.commit()
        self.configure()
        placed = self.move(entry=self.second)["placements"][0]
        entry_id, added_at = self.second.id, self.second.added_at
        self.remove(entry=self.second, placement=placed["id"])
        self.assertEqual(self.undo()["placements"], [placed])
        self.db.expire_all()
        restored = self.db.get(BinderCard, entry_id)
        self.assertEqual((restored.collection_item_id, restored.required_quantity, restored.added_at),
                         (self.second_item.id, 1, added_at))

    def test_undoing_removal_refuses_when_the_copy_was_used_elsewhere(self):
        self.configure()
        placed = self.move()["placements"][0]
        self.remove(placement=placed["id"])
        elsewhere = Binder(name="Elsewhere", user_id=self.user.id, binder_type="collection")
        self.db.add(elsewhere)
        self.db.flush()
        self.db.add(BinderCard(binder_id=elsewhere.id, card_id=self.a.id, collection_item_id=self.item.id, required_quantity=1))
        self.db.commit()
        self.assert_conflict(self.undo)
        self.assertEqual((self.state()["placed_count"], self.db.get(BinderCard, self.entry.id).required_quantity), (0, 2))

    def test_deleting_the_owned_copy_cannot_be_undone(self):
        self.configure()
        placed = self.move()["placements"][0]
        self.assertFalse(self.remove(placement=placed["id"], owned=True)["can_undo"])

    def wish(self, page=1, slot=1, revision=None, user=None, **target):
        return set_binder_wish(self.binder.id, BinderWishSet(
            page=page, slot=slot, expected_revision=revision or self.state()["revision"], **target,
        ), current_user=user or self.user, db=self.db)

    def unwish(self, page=1, slot=1):
        return clear_binder_wish(self.binder.id, BinderWishClear(
            page=page, slot=slot, expected_revision=self.state()["revision"]), current_user=self.user, db=self.db)

    def own(self, card_id, quantity=1, variant="Normal", condition="NM", user=None, **card):
        if card:
            self.db.add(Card(id=card_id, lang="en", **card))
        item = CollectionItem(user_id=(user or self.user).id, card_id=card_id, quantity=quantity, variant=variant, condition=condition)
        self.db.add(item)
        self.db.commit()
        return item

    def matched(self, state, slot=1):
        return [m["collection_item_id"] for m in next(w for w in state["wishes"] if w["slot"] == slot)["matches"]]

    def test_a_wish_reserves_a_slot_without_counting_as_a_card(self):
        self.configure()
        state = self.wish(card_id=self.b.id, variant="Holo", condition="LP", slot=4)
        self.assertEqual((state["placed_count"], state["unplaced_count"]), (0, 5))
        self.assertEqual([(w["page"], w["slot"], w["name"], w["variant"], w["condition"]) for w in state["wishes"]],
                         [(1, 4, "Raichu", "Holo", "LP")])
        # Saving again replaces the wish; clearing leaves the wishlist card.
        self.assertEqual([w["name"] for w in self.wish(dex_id=6, slot=4)["wishes"]], ["Charizard"])
        self.assertEqual(self.unwish(slot=4)["wishes"], [])
        self.assert_conflict(lambda: self.unwish(slot=4), 404)
        self.assertEqual([i.card_id for i in self.db.query(WishlistItem)], [self.b.id])

    def test_a_card_wish_joins_the_wishlist_once_and_undo_takes_it_back(self):
        self.configure()
        self.wish(card_id=self.a.id)
        self.assertEqual(self.undo()["wishes"], [])
        self.assertEqual(self.db.query(WishlistItem).count(), 0)
        self.db.add(WishlistItem(user_id=self.user.id, card_id=self.a.id, quantity=1))
        self.db.commit()
        self.wish(card_id=self.a.id)
        self.undo()
        self.assertEqual(self.db.query(WishlistItem).one().quantity, 1)
        # A price alert set since then keeps the wishlist card.
        self.wish(card_id=self.b.id)
        self.db.query(WishlistItem).filter_by(card_id=self.b.id).one().price_alert_below = 5
        self.db.commit()
        self.undo()
        self.assertEqual(self.db.query(WishlistItem).count(), 2)

    def test_matches_follow_card_finish_and_minimum_condition(self):
        played = self.own("example-9_en", name="Snorlax", dex_ids=[143], condition="LP")
        mint = self.own("example-9_en", variant="Holo", condition="Mint")
        self.own("example-9_en", user=self.other, variant="Holo", condition="Mint")
        self.configure()
        for wanted, expected in [({}, [played, mint]), ({"variant": "Holo"}, [mint]), ({"condition": "NM"}, [mint]),
                                 ({"condition": "LP"}, [played, mint]), ({"variant": "Normal", "condition": "NM"}, [])]:
            with self.subTest(wanted):
                self.assertEqual(self.matched(self.wish(card_id="example-9_en", **wanted)), [i.id for i in expected])
        self.assertEqual(self.matched(self.wish(card_id=self.b.id)), [self.second_item.id])

    def test_species_wish_matches_every_card_of_that_pokemon(self):
        dark = self.own("example-6_en", name="Dark Charizard", dex_ids=[6])
        team = self.own("example-7_en", name="Reshiram & Charizard GX", dex_ids=[643, 6])
        self.own("example-8_en", name="Charmander", dex_ids=[4])
        self.own("custom-1", name="My Charizard", dex_ids=[6], is_custom=True, custom_owner_id=self.user.id)
        self.configure()
        self.assertEqual(self.matched(self.wish(dex_id=6)), [dark.id, team.id])
        self.assertEqual(self.db.query(WishlistItem).count(), 0)
        # A copy that is placed is no longer free for another wish.
        self.wish(dex_id=6, slot=2)
        state = self.fill(dark, slot=1)
        self.assertEqual([w["slot"] for w in state["wishes"]], [2])
        self.assertEqual(self.matched(state, 2), [team.id])

    def test_matches_prefer_copies_waiting_in_this_binder(self):
        self.configure()
        match = self.wish(card_id=self.a.id)["wishes"][0]["matches"]
        self.assertEqual(match, [{"binder_card_id": self.entry.id, "collection_item_id": self.item.id}])

    def test_placing_any_card_clears_the_wish_and_undo_restores_it(self):
        extra = self.own("example-9_en", name="Snorlax", dex_ids=[143])
        self.configure()
        wish = self.wish(dex_id=143, variant="Normal")["wishes"][0]
        self.assertEqual(self.fill(extra)["wishes"], [])
        self.assertEqual(self.undo()["wishes"], [wish])
        self.assertEqual(self.move()["wishes"], [])
        self.assertEqual(self.undo()["wishes"], [wish])

    def test_wish_refuses_occupied_outside_foreign_stale_and_unknown(self):
        self.assert_conflict(lambda: self.wish(dex_id=6))  # no pages yet
        stale = self.configure()["revision"]
        self.move()
        self.assert_conflict(lambda: self.wish(dex_id=6))
        self.assert_conflict(lambda: self.wish(dex_id=6, page=3), 422)
        self.assert_conflict(lambda: self.wish(dex_id=6, slot=10), 422)
        self.assert_conflict(lambda: self.wish(dex_id=6, slot=2, user=self.other), 404)
        self.assert_conflict(lambda: self.wish(card_id=self.a.id, slot=2, user=self.other), 404)
        self.assert_conflict(lambda: self.wish(dex_id=6, slot=2, revision=stale))
        self.assertEqual(self.db.query(BinderWish).count(), 0)
        for target in ({}, {"card_id": self.a.id, "dex_id": 6}, {"dex_id": 1026}, {"dex_id": 6, "variant": "Shiny"}):
            with self.subTest(target), self.assertRaises(ValidationError):
                BinderWishSet(page=1, slot=1, expected_revision="0" * 64, **target)

    def test_layout_change_confirms_the_wishes_it_clears(self):
        self.configure()
        self.wish(dex_id=6)
        self.wish(dex_id=25, page=2)
        def preview(**layout):
            return preview_layout(self.db, self.binder, BinderLayoutPreview(**layout))["affected_wishes"]
        self.assertEqual([w["name"] for w in preview(page_count=1)], ["Pikachu"])
        self.assertEqual(len(preview(page_count=2, columns=4)), 2)
        self.assertEqual(len(preview(page_count=None)), 2)
        self.assert_conflict(lambda: self.configure(pages=1))
        state = update_binder_layout(self.binder.id, BinderLayoutUpdate(
            page_count=1, expected_revision=self.state()["revision"],
            confirmed_wish_ids=[w["id"] for w in preview(page_count=1)]), current_user=self.user, db=self.db)
        self.assertEqual([w["name"] for w in state["wishes"]], ["Charizard"])
        self.assertEqual(len(self.undo()["wishes"]), 2)

    def test_the_owner_sees_the_details_of_a_wanted_card(self):
        self.b.rarity, self.b.price_trend = "Rare", 3.5
        self.db.commit()
        self.configure()
        wish = self.wish(card_id=self.b.id)["wishes"][0]
        self.assertEqual((wish["rarity"], wish["price_trend"]), ("Rare", 3.5))
        self.assertIn("release_date", wish)

    def test_public_binder_shows_wishes_unless_hidden(self):
        from api.binders import update_binder
        self.own("custom-1", name="Private card", is_custom=True, custom_owner_id=self.user.id)
        self.configure()
        self.wish(dex_id=6, condition="NM")
        self.wish(card_id=self.b.id, slot=2)
        self.wish(card_id="custom-1", slot=3)
        public = lambda: get_public_binder_layout("binder-owner", self.binder.id, db=self.db)["wishes"]
        self.assertEqual([w["name"] for w in public()], ["Charizard", "Raichu"])
        self.assertFalse({"id", "matches"} & {key for w in public() for key in w})
        self.assertFalse({"price_trend", "manual_value_override"} & {key for w in public() for key in w})
        result = update_binder(self.binder.id, BinderUpdate(show_wishes=False), current_user=self.user, db=self.db)
        self.assertFalse(result.show_wishes)
        self.assertEqual(public(), [])
        self.assertEqual(len(self.state()["wishes"]), 3)

    def test_species_wish_can_be_limited_to_normal_or_special_cards(self):
        plain = self.own("example-6_en", name="Dark Charizard", dex_ids=[6], stage="Stage2")
        special = [self.own("example-7_en", name="Charizard ex", suffix="ex", dex_ids=[6]).id,
                   self.own("example-8_en", name="Charizard VMAX", stage="VMAX", dex_ids=[6]).id,
                   self.own("example-9_en", name="Charizard GX", dex_ids=[6]).id]
        self.own("example-10_en", name="Pikachu ex", suffix="ex", dex_ids=[25])
        self.configure()
        state = self.wish(dex_id=6, rule="normal")
        self.assertEqual(self.matched(state), [plain.id])
        self.assertEqual(state["wishes"][0]["rule"], "normal")
        self.assertEqual(get_public_binder_layout("binder-owner", self.binder.id, db=self.db)["wishes"][0]["rule"], "normal")
        self.unwish()
        self.assertEqual(self.undo()["wishes"], state["wishes"])
        self.assertEqual(self.matched(self.wish(dex_id=6, rule="special")), special)
        everything = self.wish(dex_id=6)
        self.assertEqual(self.matched(everything), [plain.id, *special])
        self.assertNotIn("rule", everything["wishes"][0])

    def test_a_card_wish_can_accept_every_card_with_its_name(self):
        same = self.own("example-6_en", name="hop\u2019s snorlax ", dex_ids=[143], set_id="one")
        self.own("example-7_en", name="Snorlax", dex_ids=[143], set_id="one")
        self.own("example-8_en", name="Hop's Snorlax ex", dex_ids=[143], set_id="one")
        self.own("custom-9", name="Hop's Snorlax", is_custom=True, custom_owner_id=self.user.id)
        self.db.add(Card(id="example-5_en", lang="en", name="Hop's Snorlax", dex_ids=[143], set_id="two"))
        self.db.add(Card(id="example-5_de", lang="de", name="Hop's Snorlax", dex_ids=[143], set_id="two"))
        self.db.commit()
        german = self.own("example-5_de")
        self.configure()
        state = self.wish(card_id="example-5_en", rule="name")
        self.assertEqual(self.matched(state), [same.id])
        self.assertNotIn(german.id, self.matched(state))
        # Open-ended, so the shown card is not listed as if it alone were wanted.
        self.assertEqual(self.db.query(WishlistItem).count(), 0)
        # A printing that appears after the wish was saved fits too.
        later = self.own("example-11_en", name="Hop's Snorlax", dex_ids=[143], set_id="three")
        self.assertEqual(self.matched(self.state()), [same.id, later.id])
        self.assertEqual(self.matched(self.wish(card_id="example-5_en")), [])

    def test_a_card_wish_can_accept_its_pokemon_from_the_same_set(self):
        fits = [self.own("example-6_en", name="Snorlax ex", dex_ids=[143], set_id="one").id,
                self.own("example-7_en", name="Hop's Snorlax", dex_ids=[143], set_id="one").id]
        self.own("example-8_en", name="Snorlax", dex_ids=[143], set_id="two")
        self.own("example-9_en", name="Eevee", dex_ids=[133], set_id="one")
        self.own("example-6_de", user=None, name="Relaxo")
        self.db.add(Card(id="example-5_en", lang="en", name="Snorlax", dex_ids=[143], set_id="one"))
        self.db.add(Card(id="example-4_en", lang="en", name="Potion", set_id="one"))
        self.db.commit()
        self.configure()
        state = self.wish(card_id="example-5_en", rule="set")
        self.assertEqual(self.matched(state), fits)
        self.assertEqual(state["wishes"][0]["species_name"], "Snorlax")
        self.assert_conflict(lambda: self.wish(card_id="example-4_en", rule="set"), 422)
        self.assertEqual(self.state()["wishes"], state["wishes"])

    def test_a_rule_must_fit_its_target(self):
        for target in ({"card_id": self.a.id, "rule": "normal"}, {"card_id": self.a.id, "rule": "special"},
                       {"dex_id": 6, "rule": "name"}, {"dex_id": 6, "rule": "set"}, {"dex_id": 6, "rule": "other"},
                       {"card_id": self.a.id, "alternate_card_ids": [self.b.id], "rule": "name"}):
            with self.subTest(target), self.assertRaises(ValueError):
                BinderWishSet(page=1, slot=1, expected_revision="0" * 64, **target)

    def test_a_wish_can_accept_a_choice_of_cards(self):
        third = self.own("example-3_en", name="Pikachu")
        self.own("example-4_en", name="Pikachu")
        self.configure()
        before = self.state()["revision"]
        wish = self.wish(card_id=self.b.id, alternate_card_ids=["example-3_en", self.b.id, "example-3_en"])["wishes"][0]
        self.assertEqual((wish["card_id"], [c["card_id"] for c in wish["alternates"]]), (self.b.id, ["example-3_en"]))
        self.assertEqual(self.matched(self.state()), [self.second_item.id, third.id])
        # One thing to look for, so no single card joins the wishlist.
        self.assertEqual(self.db.query(WishlistItem).count(), 0)
        self.assertNotEqual(before, self.state()["revision"])
        self.assertEqual(self.fill(third)["wishes"], [])
        self.assertEqual(self.undo()["wishes"], [wish])
        # The finish applies to every card in the choice.
        self.assertEqual(self.matched(self.wish(card_id=self.b.id, alternate_card_ids=["example-3_en"], variant="Normal")), [third.id])
        self.assertNotIn("alternates", self.wish(card_id=self.b.id)["wishes"][0])

    def test_a_choice_of_cards_is_validated(self):
        self.own("custom-2", user=self.other, name="Not yours", is_custom=True, custom_owner_id=self.other.id)
        self.configure()
        self.assert_conflict(lambda: self.wish(card_id=self.a.id, alternate_card_ids=["custom-2"]), 404)
        self.assertEqual(self.db.query(BinderWish).count(), 0)
        for target in ({"dex_id": 6, "alternate_card_ids": [self.a.id]},
                       {"card_id": self.a.id, "alternate_card_ids": [f"x-{n}" for n in range(60)]}):
            with self.subTest(target), self.assertRaises(ValueError):
                BinderWishSet(page=1, slot=1, expected_revision="0" * 64, **target)

    def test_a_choice_keeps_its_other_cards_when_one_goes(self):
        from services.binder_wishes import forget_card, reassign_card
        for n in (1, 2):
            self.db.add(Card(id=f"custom-{n}", name="Manual", lang="en", is_custom=True, custom_owner_id=self.user.id))
        self.db.commit()
        self.configure()
        ids = lambda: [[w["card_id"], *[c["card_id"] for c in w.get("alternates", [])]] for w in self.state()["wishes"]]
        self.wish(card_id="custom-1", alternate_card_ids=[self.a.id, "custom-2"])
        # Visitors see the catalogue card only, never the manual ones.
        public = get_public_binder_layout("binder-owner", self.binder.id, db=self.db)["wishes"]
        self.assertEqual([w["card_id"] for w in public], [self.a.id])
        self.assertNotIn("custom-", str(public))
        reassign_card(self.db, "custom-2", self.b.id); self.db.commit()
        self.assertEqual(ids(), [["custom-1", self.a.id, self.b.id]])
        self.unwish()
        forget_card(self.db, "custom-1"); self.db.delete(self.db.get(Card, "custom-1")); self.db.commit()
        self.undo()
        self.assertEqual(ids(), [[self.a.id, self.b.id]])
        forget_card(self.db, self.a.id); self.db.commit()
        self.assertEqual(ids(), [[self.b.id]])
        forget_card(self.db, self.b.id); self.db.commit()
        self.assertEqual(ids(), [])

    def test_other_wishes_keep_their_stored_shape(self):
        # An undo token issued before choices existed must still be accepted.
        from services.binder_wishes import wish_values
        self.configure()
        self.wish(card_id=self.a.id)
        self.assertEqual(set(wish_values(self.db.query(BinderWish).one())),
                         {"id", "page", "slot", "card_id", "dex_id", "variant", "condition"})

    def test_wishes_never_block_deleting_or_converting_a_binder(self):
        for action in (delete_binder, convert_collection_binder_to_wishlist):
            with self.subTest(action.__name__):
                self.tearDown(); self.setUp()
                self.configure()
                self.wish(dex_id=6)
                action(self.binder.id, current_user=self.user, db=self.db)
                self.assertEqual(self.db.query(BinderWish).count(), 0)

    def test_wishlist_page_lists_slot_wishes_of_the_owner_only(self):
        from api.wishlist import get_binder_wishes
        self.own("example-6_en", name="Dark Charizard", dex_ids=[6])
        self.configure()
        self.wish(dex_id=6)
        rows = get_binder_wishes(current_user=self.user, db=self.db)
        self.assertEqual([(r["name"], r["binder_name"], r["page"], r["slot"], r["match_count"]) for r in rows],
                         [("Charizard", "Example Binder", 1, 1, 1)])
        self.assertEqual(get_binder_wishes(current_user=self.other, db=self.db), [])

    def test_a_newly_added_copy_is_offered_to_the_slot_that_wants_it(self):
        from api.wishlist import get_binder_wishes
        self.configure()
        self.wish(card_id=self.b.id, variant="Reverse Holo")
        offered = lambda: get_binder_wishes(current_user=self.user, db=self.db)[0]["matches"]
        self.own(self.b.id, variant="Normal")
        self.assertEqual(offered(), [])
        added = self.own(self.b.id, variant="Reverse Holo")
        self.assertEqual(offered(), [{"binder_card_id": None, "collection_item_id": added.id}])
        self.assertEqual(self.fill(added)["wishes"], [])
        self.assertEqual(get_binder_wishes(current_user=self.user, db=self.db), [])

    def test_bulk_add_names_the_rows_its_copies_went_into(self):
        from api.collection import bulk_add_to_collection
        from schemas import BulkCollectionAddRequest
        result = bulk_add_to_collection(BulkCollectionAddRequest(items=[
            {"card_id": self.b.id, "variant": "Reverse Holo", "quantity": 2, "lang": "en"},
        ]), current_user=self.user, db=self.db)
        self.assertEqual(result.failed, 0, result.errors)
        row = result.items[0]
        self.assertEqual((row.card_id, row.name, row.quantity), (self.b.id, self.b.name, 2))
        self.assertEqual(self.db.get(CollectionItem, row.id).variant, "Reverse Holo")

    def test_printing_switch_and_merge_require_explicit_return_to_tray(self):
        self.configure()
        self.move()
        with patch("api.binders._ensure_card_gameplay_data", side_effect=lambda db, card: card):
            self.assert_conflict(lambda: switch_binder_entry_card(
                self.binder.id, self.entry.id, BinderCardSwitch(collection_item_id=self.second_item.id), current_user=self.user, db=self.db))

    def test_collection_removal_and_reduction_cannot_lose_reserved_copies(self):
        self.configure()
        self.move()
        self.assert_conflict(lambda: remove_from_collection(self.item.id, current_user=self.user, db=self.db))
        self.assert_conflict(lambda: update_collection_item(self.item.id, CollectionItemUpdate(quantity=2), current_user=self.user, db=self.db))

    def test_collection_release_custom_delete_and_optimizer_do_not_discard_locations(self):
        from api.cards import delete_custom_card
        from api.binders import apply_binder_print_optimization
        from schemas import ReleaseAssignmentsRequest
        from services.collection_removal_conflicts import release_confirmed_assignments
        self.a.is_custom = True
        self.a.custom_owner_id = self.user.id
        self.db.commit()
        self.configure()
        self.move()
        request = ReleaseAssignmentsRequest(item_ids=[self.item.id], assignments=[{
            "assignment_id": self.entry.id, "list_id": self.binder.id,
            "item_id": self.item.id, "quantity": self.entry.required_quantity,
        }])
        self.assert_conflict(lambda: release_confirmed_assignments(self.db, self.user, request))
        self.assert_conflict(lambda: delete_custom_card(self.a.id, current_user=self.user, db=self.db))
        with patch("api.binders._build_print_optimization_preview", return_value={"recommendations": [{"binder_card_id": self.entry.id}]}):
            self.assert_conflict(lambda: apply_binder_print_optimization(self.binder.id, current_user=self.user, db=self.db))
        self.assertEqual(self.state()["placed_count"], 1)

    def test_full_binder_can_still_have_unplaced_copies(self):
        self.entry.required_quantity = 10
        self.item.quantity = 10
        self.db.commit()
        self.configure(1)
        for slot in range(1, 10):
            self.move(slot=slot)
        self.assertEqual((self.state()["placed_count"], self.state()["unplaced_count"]), (9, 3))

    def test_location_lookup_has_multiple_binders_and_exact_item_filter(self):
        other = Binder(name="Other binder", user_id=self.user.id, binder_type="collection")
        self.db.add(other)
        self.db.flush()
        self.db.add(BinderCard(binder_id=other.id, card_id=self.a.id, collection_item_id=None, required_quantity=1))
        self.db.commit()
        locations = card_locations(self.db, self.user.id, self.a.id)["locations"]
        self.assertEqual(len(locations), 2)
        self.assertEqual(card_locations(self.db, self.other.id, self.a.id)["locations"], [])
        self.assertEqual(len(card_locations(self.db, self.user.id, self.a.id, collection_item_id=self.item.id)["locations"]), 1)

    def test_public_layout_and_locations_are_sanitized_and_visibility_gated(self):
        self.configure()
        self.move()
        state = get_public_binder_layout("binder-owner", self.binder.id, db=self.db)
        self.assertNotIn("revision", state)
        self.assertNotIn("can_undo", state)
        row = state["entries"][0]
        self.assertNotIn("condition", row)
        self.assertNotIn("collection_item_id", row)
        self.assertNotIn("owned_quantity", row)
        self.assertNotIn("example.com", row["images_small"])
        self.assertEqual(len(get_public_card_locations("binder-owner", self.a.id, db=self.db)["locations"]), 2)
        self.binder.is_public = False
        self.db.commit()
        self.assert_conflict(lambda: get_public_binder_layout("binder-owner", self.binder.id, db=self.db), 404)
        self.assertEqual(get_public_card_locations("binder-owner", self.a.id, db=self.db)["locations"], [])
        self.user.is_profile_public = False
        self.db.commit()
        self.assert_conflict(lambda: get_public_card_locations("binder-owner", self.a.id, db=self.db), 404)

    def test_layout_validation_and_unique_pocket_constraint(self):
        for data in ({"page_count": 0}, {"page_count": 501}, {"rows": 4}, {"columns": 2}):
            with self.assertRaises(ValidationError):
                BinderLayoutPreview(**data)
        self.configure()
        self.move()
        self.db.add(BinderPlacement(id="invalid-duplicate", binder_id=self.binder.id, binder_card_id=self.second.id, page=1, slot=1))
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()
        self.assertEqual(self.state()["placed_count"], 1)

    def test_first_page_single_round_trips_and_undo_restores(self):
        self.configure()
        self.assertFalse(self.state()["layout"]["first_page_single"])
        enabled = self.configure(first_page_single=True)
        self.assertTrue(enabled["layout"]["first_page_single"])
        self.assertTrue(self.state()["layout"]["first_page_single"])
        self.assertTrue(self.db.get(Binder, self.binder.id).layout_first_page_single)
        self.assertFalse(self.undo()["layout"]["first_page_single"])
        self.assertFalse(self.state()["layout"]["first_page_single"])

    def test_first_page_single_toggle_changes_revision_and_rejects_stale_move(self):
        stale_revision = self.configure()["revision"]
        toggled = self.configure(first_page_single=True)
        self.assertNotEqual(toggled["revision"], stale_revision)
        self.assert_conflict(lambda: self.move(revision=stale_revision))
        self.assertEqual(self.move()["placed_count"], 1)

    def test_first_page_single_toggle_keeps_placements_and_affected(self):
        self.configure()
        self.move()
        self.move(entry=self.second, slot=2)
        before = self.state()["placements"]
        preview = preview_layout(self.db, self.binder, BinderLayoutPreview(page_count=2, first_page_single=True))
        self.assertEqual(preview["affected"], [])
        self.assertEqual(self.configure(first_page_single=True)["placements"], before)

    def test_disabling_layout_clears_first_page_single(self):
        self.configure(1, first_page_single=True)
        result = self.configure(None)
        self.assertIsNone(result["layout"])
        self.assertFalse(self.db.get(Binder, self.binder.id).layout_first_page_single)
        self.assertFalse(self.configure()["layout"]["first_page_single"])

    def test_scan_photo_presence_is_owner_scoped_and_never_public(self):
        state = self.configure()
        self.assertTrue(all(row["has_scan_photo"] is False for row in state["entries"]))
        self.db.add(CollectionCardPhoto(user_id=self.user.id, card_id=self.a.id, data=b"jpeg"))
        self.db.commit()
        presence = {row["card_id"]: row["has_scan_photo"] for row in self.state()["entries"]}
        self.assertEqual(presence, {self.a.id: True, self.b.id: False})
        public = get_public_binder_layout("binder-owner", self.binder.id, db=self.db)
        self.assertTrue(all("has_scan_photo" not in row for row in public["entries"]))

    def test_catalogue_identity_reaches_the_pocket_for_holo_effects(self):
        # The foil overlay resolves its map from tcg_card_id, so the pocket needs
        # the catalogue identity in both the private and shared payloads.
        self.a.tcg_card_id = "sv-1"
        self.b.tcg_card_id = "sv-2"
        self.db.commit()
        state = self.configure()
        self.assertEqual({row["card_id"]: row["tcg_card_id"] for row in state["entries"]},
                         {self.a.id: "sv-1", self.b.id: "sv-2"})
        public = get_public_binder_layout("binder-owner", self.binder.id, db=self.db)
        self.assertEqual({row["card_id"]: row["tcg_card_id"] for row in public["entries"]},
                         {self.a.id: "sv-1", self.b.id: "sv-2"})

    def test_migration_rerun_preserves_contents_and_placements(self):
        self.configure()
        self.move()
        before = self.state()
        self.db.close()
        migrate_binder_layout_schema(self.engine)
        migrate_binder_layout_schema(self.engine)
        self.assertEqual(self.state(), before)

    def test_failed_save_rolls_back_entire_swap(self):
        self.configure()
        first = self.move()["placements"][0]
        self.move(entry=self.second, slot=2)
        before = self.state()
        with patch.object(self.db, "commit", side_effect=RuntimeError("save failed")):
            with self.assertRaisesRegex(RuntimeError, "save failed"):
                self.move(source=first["id"], slot=2, confirm=True)
        self.assertEqual(self.state(), before)

    def test_http_contract_owner_auth_validation_and_public_readonly(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from api.auth import get_current_user
        from api.binders import router as binders_router
        from api.cards import router as cards_router
        from api.public import router as public_router
        from database import get_db
        app = FastAPI()
        app.include_router(binders_router, prefix="/api/binders")
        app.include_router(cards_router, prefix="/api/cards")
        app.include_router(public_router, prefix="/api/public")
        app.dependency_overrides[get_db] = lambda: self.db
        app.dependency_overrides[get_current_user] = lambda: self.user
        client = TestClient(app)
        url = f"/api/binders/{self.binder.id}/layout"
        state = client.get(url).json()
        self.assertEqual(client.get(url).headers["cache-control"], "no-store")
        self.assertEqual(client.put(url, json={"page_count": 2}).status_code, 422)
        result = client.put(url, json={"page_count": 2, "expected_revision": state["revision"]})
        self.assertEqual(result.status_code, 200)
        move = client.post(f"/api/binders/{self.binder.id}/placements", json={
            "binder_card_id": self.entry.id, "page": 2, "slot": 4, "expected_revision": result.json()["revision"],
        })
        self.assertEqual(move.status_code, 200)
        locations = client.get(f"/api/cards/{self.a.id}/locations").json()["locations"]
        self.assertEqual([(r["page"], r["slot"]) for r in locations], [(2, 4), (None, None)])
        shared = f"/api/public/profiles/binder-owner/binders/{self.binder.id}/layout"
        self.assertEqual(client.get(shared).status_code, 200)
        self.assertEqual(client.post(shared, json={}).status_code, 405)
        app.dependency_overrides[get_current_user] = lambda: self.other
        self.assertEqual(client.get(url).status_code, 404)
        self.assertEqual(client.post(f"/api/binders/{self.binder.id}/placements", json={
            "binder_card_id": self.entry.id, "page": 1, "slot": 1, "expected_revision": move.json()["revision"],
        }).status_code, 404)
        app.dependency_overrides[get_current_user] = lambda: self.user
        current = client.get(url).json()
        removed = client.post(f"/api/binders/{self.binder.id}/copies/remove", json={
            "binder_card_id": self.entry.id, "placement_id": None, "remove_owned_copy": False,
            "expected_revision": current["revision"],
        })
        self.assertEqual(removed.status_code, 200)
        self.assertEqual(removed.json()["entries"][0]["quantity"], 2)
        self.assertTrue(removed.json()["can_undo"])
        # The refusal names the slots and its token repeats the same request.
        entry_url = f"/api/binders/{self.binder.id}/entries/{self.entry.id}"
        refused = client.delete(entry_url)
        self.assertEqual(refused.status_code, 409)
        detail = refused.json()["detail"]
        self.assertEqual((detail["code"], detail["count"]), ("placed_copies", 1))
        self.assertEqual(detail["locations"], [{"binder_name": "Example Binder", "page": 2, "slot": 4}])
        self.assertEqual(client.delete(entry_url, params={"release_placed": detail["release_token"]}).status_code, 200)

    def test_a_copy_can_leave_a_binder_without_pages(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from api.auth import get_current_user
        from api.binders import router as binders_router
        from database import get_db
        app = FastAPI()
        app.include_router(binders_router, prefix="/api/binders")
        app.dependency_overrides[get_db] = lambda: self.db
        app.dependency_overrides[get_current_user] = lambda: self.user
        client = TestClient(app)
        url = f"/api/binders/{self.binder.id}"
        state = client.get(f"{url}/layout").json()
        self.assertIsNone(state["layout"])
        removed = client.post(f"{url}/copies/remove", json={
            "binder_card_id": self.entry.id, "placement_id": None, "remove_owned_copy": False,
        })
        self.assertEqual(removed.status_code, 200)
        self.assertEqual(removed.json()["entries"][0]["quantity"], 2)
        undone = client.post(f"{url}/layout/undo", json={"expected_revision": removed.json()["revision"]})
        self.assertEqual(undone.status_code, 200)
        self.assertEqual(undone.json()["entries"][0]["quantity"], 3)
        self.assertIsNone(undone.json()["layout"])

    def test_explicit_account_erasure_cleans_only_that_owners_locations(self):
        from api.auth import delete_user
        self.configure()
        self.move()
        self.wish(dex_id=6, slot=2)
        target_id = self.user.id
        self.other.role = "admin"
        self.db.commit()
        with patch("api.auth.ensure_admin_transition_keeps_usable_admin"), patch("services.scan_trace.revoke_user_traces"):
            result = delete_user(target_id, current_user=self.other, db=self.db)
        self.assertEqual(result, {"message": "User deleted"})
        self.assertEqual(self.db.query(BinderPlacement).count(), 0)
        self.assertEqual(self.db.query(BinderWish).count(), 0)
        self.assertIsNotNone(self.db.get(User, self.other.id))


if __name__ == "__main__":
    unittest.main()
