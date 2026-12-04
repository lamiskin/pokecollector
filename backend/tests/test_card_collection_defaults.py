"""Owner-scoped scan defaults derived from the most recently created collection row."""
import datetime
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from api.auth import get_current_user
from api.cards import router
from database import Base, get_db
from models import Card, CollectionItem, PrintingDetailTag, Set, User
from services.collection_defaults import suggestion_for_row
from services.printing_details import (
    normalize_printing_detail_name,
    printing_detail_normalized_key,
)


class CardCollectionDefaultsTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine)()
        self.owner = User(username="defaults-owner", hashed_password="x")
        self.other = User(username="defaults-other", hashed_password="x")
        self.db.add_all([self.owner, self.other])
        self.db.flush()
        self.db.add(Set(id="sv1_en", tcg_set_id="sv1", name="Set", lang="en"))
        self.db.add_all([
            Card(id="sv1-1_en", tcg_card_id="sv1-1", name="One", set_id="sv1_en", number="1", lang="en"),
            Card(id="sv1-2_en", tcg_card_id="sv1-2", name="Two", set_id="sv1_en", number="2", lang="en"),
            Card(id="sv1-3_en", tcg_card_id="sv1-3", name="Three", set_id="sv1_en", number="3", lang="en"),
        ])
        self.db.commit()

        self.current_user = self.owner
        app = FastAPI()
        app.include_router(router, prefix="/api/cards")
        app.dependency_overrides[get_current_user] = lambda: self.current_user
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()

    def _tag(self, user, name):
        normalized = normalize_printing_detail_name(name)
        tag = self.db.query(PrintingDetailTag).filter_by(
            user_id=user.id, normalized_name=normalized
        ).first()
        if tag is None:
            tag = PrintingDetailTag(
                user_id=user.id,
                name=name,
                normalized_name=normalized,
                normalized_key=printing_detail_normalized_key(normalized),
            )
            self.db.add(tag)
            self.db.flush()
        return tag

    def _add_item(
        self,
        user,
        card_id,
        *,
        added_at,
        condition="NM",
        variant="Normal",
        quantity=1,
        tags=(),
        lang="en",
    ):
        item = CollectionItem(
            user_id=user.id,
            card_id=card_id,
            quantity=quantity,
            condition=condition,
            variant=variant,
            lang=lang,
            added_at=added_at,
        )
        item.printing_detail_tags = [self._tag(user, name) for name in tags]
        self.db.add(item)
        self.db.commit()
        return item

    def test_one_owned_row_is_the_suggestion(self):
        item = self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 5, 12, 0),
            condition="LP",
            variant="Reverse Holo",
            quantity=2,
            tags=["Reverse Holo"],
        )

        response = self.client.get("/api/cards/sv1-1_en/collection-defaults")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        body = response.json()
        self.assertEqual(body["card_id"], "sv1-1_en")
        self.assertEqual(body["considered"], 1)
        self.assertEqual(
            body["suggestion"],
            {
                "condition": "LP",
                "variant": "Reverse Holo",
                "printing_details": ["Reverse Holo"],
                "lang": "en",
                "source": "most_recent_row",
                "source_row_id": item.id,
                "row_quantity": 2,
                "total_owned": 2,
                "row_created_at": "2026-01-05T12:00:00",
                "provenance": "unknown",
                "conflicts": {"variants": [], "conditions": [], "languages": []},
            },
        )

    def test_most_recent_added_row_wins(self):
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 1, 8, 0),
            condition="NM",
            variant="Normal",
        )
        newest = self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 2, 1, 8, 0),
            condition="HP",
            variant="Holo",
            tags=["Cosmos Holo"],
        )

        body = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()

        self.assertEqual(body["considered"], 2)
        self.assertEqual(body["suggestion"]["condition"], "HP")
        self.assertEqual(body["suggestion"]["variant"], "Holo")
        self.assertEqual(body["suggestion"]["printing_details"], ["Cosmos Holo"])
        self.assertEqual(body["suggestion"]["row_created_at"], "2026-02-01T08:00:00")
        self.assertEqual(body["suggestion"]["source"], "most_recent_row")
        self.assertEqual(body["suggestion"]["source_row_id"], newest.id)
        self.assertEqual(
            body["suggestion"]["conflicts"],
            {"variants": ["Normal", "Holo"], "conditions": ["HP", "NM"], "languages": []},
        )

    def test_equal_added_at_breaks_ties_by_newest_row_id(self):
        older = self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 3, 1, 9, 0),
            condition="NM",
        )
        newer = self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 3, 1, 9, 0),
            condition="LP",
        )
        self.assertGreater(newer.id, older.id)

        body = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()

        self.assertEqual(body["considered"], 2)
        self.assertEqual(body["suggestion"]["condition"], "LP")
        self.assertEqual(body["suggestion"]["source_row_id"], newer.id)

    def test_undated_legacy_row_does_not_outrank_a_dated_row(self):
        self._add_item(self.owner, "sv1-1_en", added_at=datetime.datetime(2026, 1, 1))
        legacy = self._add_item(self.owner, "sv1-1_en", added_at=None, condition="HP")
        # The column default fills added_at on insert, so force the legacy NULL
        # that a pre-timestamp migration could have left behind.
        legacy.added_at = None
        self.db.commit()

        body = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()

        self.assertEqual(body["considered"], 2)
        self.assertEqual(body["suggestion"]["condition"], "NM")

    def test_owning_none_is_a_normal_null_answer(self):
        response = self.client.get("/api/cards/sv1-1_en/collection-defaults")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(
            response.json(),
            {"card_id": "sv1-1_en", "suggestion": None, "considered": 0},
        )

    def test_another_users_rows_never_appear(self):
        self._add_item(
            self.other,
            "sv1-3_en",
            added_at=datetime.datetime(2026, 5, 1),
            condition="HP",
            variant="Holo",
        )
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 1),
            condition="NM",
        )
        self._add_item(
            self.other,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 6, 1),
            condition="HP",
            variant="Holo",
        )

        other_only = self.client.get("/api/cards/sv1-3_en/collection-defaults").json()
        self.assertEqual(other_only["suggestion"], None)
        self.assertEqual(other_only["considered"], 0)

        shared = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()
        self.assertEqual(shared["considered"], 1)
        self.assertEqual(shared["suggestion"]["condition"], "NM")
        self.assertEqual(shared["suggestion"]["variant"], "Normal")

    def test_row_without_tags_does_not_invent_a_finish(self):
        self._add_item(self.owner, "sv1-1_en", added_at=datetime.datetime(2026, 1, 1))

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertEqual(suggestion["variant"], "Normal")
        self.assertEqual(suggestion["printing_details"], [])

    def test_missing_recorded_condition_and_language_stay_null(self):
        item = self._add_item(self.owner, "sv1-1_en", added_at=datetime.datetime(2026, 1, 1))
        # condition and lang are nullable and the column defaults only fill on
        # insert, so an explicit NULL models a row that never recorded them.
        item.condition = None
        item.lang = None
        self.db.commit()

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertIsNone(suggestion["condition"])
        self.assertIsNone(suggestion["lang"])
        # The variant really was recorded, so it is still reported unchanged.
        self.assertEqual(suggestion["variant"], "Normal")

    def test_row_quantity_and_total_owned_are_separate_facts(self):
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 1),
            quantity=3,
        )
        newest = self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 2, 1),
            quantity=2,
        )

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertEqual(suggestion["row_quantity"], 2)
        self.assertEqual(suggestion["total_owned"], 5)
        self.assertEqual(suggestion["source_row_id"], newest.id)

    def test_conflicts_report_disagreeing_history(self):
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 1),
            condition="NM",
            variant="Holo",
            lang="en",
        )
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 2, 1),
            condition="LP",
            variant="Reverse Holo",
            lang="de",
        )

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertEqual(suggestion["variant"], "Reverse Holo")
        self.assertEqual(
            suggestion["conflicts"],
            {
                "variants": ["Holo", "Reverse Holo"],
                "conditions": ["LP", "NM"],
                "languages": ["de", "en"],
            },
        )

    def test_conflicts_are_empty_when_the_history_agrees(self):
        for added_at in (datetime.datetime(2026, 1, 1), datetime.datetime(2026, 2, 1)):
            self._add_item(
                self.owner,
                "sv1-1_en",
                added_at=added_at,
                condition="NM",
                variant="Holo",
                lang="en",
            )

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertEqual(
            suggestion["conflicts"],
            {"variants": [], "conditions": [], "languages": []},
        )

    def test_rows_report_unknown_provenance(self):
        self._add_item(self.owner, "sv1-1_en", added_at=datetime.datetime(2026, 1, 1))

        suggestion = self.client.get("/api/cards/sv1-1_en/collection-defaults").json()["suggestion"]

        self.assertEqual(suggestion["provenance"], "unknown")

    def test_unknown_card_is_404(self):
        response = self.client.get("/api/cards/not-a-card/collection-defaults")

        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_existing_catalogue_card_outside_configured_languages_still_answers(self):
        # 404 is reserved for ids with no card at all: a caller may name a card
        # from a sync language they have not enabled, and still gets a normal
        # null suggestion rather than a misleading 404.
        self.db.add(Card(id="sv2-1_ja", tcg_card_id="sv2-1", name="Japanese only", number="1", lang="ja"))
        self.db.commit()

        response = self.client.get("/api/cards/sv2-1_ja/collection-defaults")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["suggestion"], None)

    def test_private_custom_card_of_another_user_is_404(self):
        self.db.add(Card(
            id="custom-other_en",
            name="Other private",
            lang="en",
            is_custom=True,
            custom_owner_id=self.other.id,
        ))
        self.db.commit()

        response = self.client.get("/api/cards/custom-other_en/collection-defaults")

        self.assertEqual(response.status_code, 404)

    def test_batch_returns_a_map_keyed_by_card_id_and_reports_unknown_ids(self):
        self._add_item(
            self.owner,
            "sv1-1_en",
            added_at=datetime.datetime(2026, 1, 1),
            condition="LP",
            variant="Holo",
        )
        self._add_item(
            self.owner,
            "sv1-2_en",
            added_at=datetime.datetime(2026, 1, 2),
            condition="MP",
        )

        response = self.client.post(
            "/api/cards/collection-defaults",
            json={"card_ids": ["sv1-1_en", "not-a-card", "sv1-2_en"]},
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        body = response.json()
        self.assertEqual(list(body["results"].keys()), ["sv1-1_en", "sv1-2_en"])
        self.assertEqual(body["results"]["sv1-1_en"]["suggestion"]["variant"], "Holo")
        self.assertEqual(body["results"]["sv1-2_en"]["suggestion"]["condition"], "MP")
        self.assertEqual(
            body["missing"],
            [{"card_id": "not-a-card", "reason": "card_not_found"}],
        )

    def test_batch_is_owner_scoped(self):
        self._add_item(
            self.other,
            "sv1-3_en",
            added_at=datetime.datetime(2026, 5, 1),
            condition="HP",
            variant="Holo",
        )

        body = self.client.post(
            "/api/cards/collection-defaults",
            json={"card_ids": ["sv1-3_en"]},
        ).json()

        self.assertEqual(body["results"]["sv1-3_en"]["suggestion"], None)
        self.assertEqual(body["results"]["sv1-3_en"]["considered"], 0)
        self.assertEqual(body["missing"], [])

    def test_batch_deduplicates_ids_in_request_order(self):
        self._add_item(self.owner, "sv1-1_en", added_at=datetime.datetime(2026, 1, 1))

        body = self.client.post(
            "/api/cards/collection-defaults",
            json={"card_ids": ["sv1-1_en", "sv1-1_en", "sv1-2_en"]},
        ).json()

        self.assertEqual(list(body["results"].keys()), ["sv1-1_en", "sv1-2_en"])

    def test_batch_accepts_an_empty_list(self):
        response = self.client.post("/api/cards/collection-defaults", json={"card_ids": []})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"results": {}, "missing": []})

    def test_batch_caps_at_fifty_card_ids(self):
        accepted = self.client.post(
            "/api/cards/collection-defaults",
            json={"card_ids": [f"card-{index}" for index in range(50)]},
        )
        rejected = self.client.post(
            "/api/cards/collection-defaults",
            json={"card_ids": [f"card-{index}" for index in range(51)]},
        )

        self.assertEqual(accepted.status_code, 200, accepted.text)
        self.assertEqual(rejected.status_code, 422, rejected.text)


class SuggestionSerializationTests(unittest.TestCase):
    """Rows that never recorded a field must serialize it as null.

    ``CollectionItem.variant`` is NOT NULL with a Normal default, so a stored
    row cannot be missing it today; the serializer is still required not to
    invent one if a row reaches it blank (for example a future schema change or
    a row built before flush).
    """

    @staticmethod
    def _row(**overrides):
        values = {
            "card_id": "sv1-1_en",
            "quantity": 1,
            "condition": "NM",
            "variant": "Normal",
            "lang": "en",
            "added_at": None,
        }
        values.update(overrides)
        row = CollectionItem(**values)
        row.printing_detail_tags = []
        return row

    def test_unrecorded_variant_is_null_not_normal(self):
        row = self._row(variant=None)

        suggestion = suggestion_for_row(row, [row])

        self.assertIsNone(suggestion["variant"])
        self.assertEqual(suggestion["provenance"], "unknown")
        self.assertEqual(suggestion["source"], "most_recent_row")

    def test_blank_recorded_fields_are_null_not_defaults(self):
        row = self._row(condition="  ", variant="  ", lang="   ")

        suggestion = suggestion_for_row(row, [row])

        self.assertIsNone(suggestion["condition"])
        self.assertIsNone(suggestion["variant"])
        self.assertIsNone(suggestion["lang"])
        self.assertIsNone(suggestion["row_created_at"])

    def test_non_canonical_variant_is_not_coerced(self):
        row = self._row(variant="Alt Art")

        self.assertIsNone(suggestion_for_row(row, [row])["variant"])


if __name__ == "__main__":
    unittest.main()
