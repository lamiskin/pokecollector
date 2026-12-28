import datetime
import unittest
from unittest import mock

try:
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from database import Base
    from models import Card, CollectionItem, ImageCache, Set
    from services import artwork_backfill, pokemon_api

    DEPS = True
except ModuleNotFoundError:
    DEPS = False


def _days_ago(days: int) -> datetime.datetime:
    return datetime.datetime.utcnow() - datetime.timedelta(days=days)


def _brief(tcg_card_id: str, image: str | None = "https://assets.example.test/sv/1") -> dict:
    payload = {"id": tcg_card_id, "localId": tcg_card_id.rsplit("-", 1)[-1], "name": "Card"}
    if image:
        payload["image"] = image
    return payload


@unittest.skipUnless(DEPS, "Backend sync dependencies are not installed")
class ArtworkSweepTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        Session = sessionmaker(bind=engine, autoflush=False)
        self.db = Session()

    def tearDown(self):
        self.db.close()

    def test_partial_fallback_becomes_consistent_native_artwork(self):
        set_obj = self._add_set("sv1", lang="de")
        card = self._add_card("sv1", "1", lang="de", images_small="https://assets.example.test/en/low.webp",
                              image_source_lang="en", price_market=12.5)
        self.db.commit()
        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1", "https://assets.example.test/de/native")]):
            result = artwork_backfill.sweep_set(self.db, set_obj)
        self.assertEqual(result["cards_updated"], 1)
        self.db.refresh(card)
        self.assertEqual(card.images_small, "https://assets.example.test/de/native/low.webp")
        self.assertEqual(card.images_large, "https://assets.example.test/de/native/high.webp")
        self.assertIsNone(card.image_source_lang)
        self.assertEqual(card.price_market, 12.5)

    def test_status_matches_actual_run_and_reports_failed_sets(self):
        set_obj = self._add_set("sv1")
        self._add_card("sv1", "1")
        self.db.commit()
        with mock.patch.object(pokemon_api, "get_set_card_briefs", side_effect=RuntimeError("unavailable")):
            stats = artwork_backfill.run_artwork_sweep(self.db, limit=1)
        status = artwork_backfill.artwork_status(self.db)
        self.assertIn("run", status)
        self.assertEqual(status["run"]["state"], "partial")
        self.assertEqual(status["run"]["stats"], stats)
        self.assertTrue(status["run"]["id"])
        self.assertFalse(status["running"])

    # -- fixtures ---------------------------------------------------------

    def _add_set(self, set_id: str, *, lang: str = "en", attempts: int = 0,
                 checked_at: datetime.datetime | None = None) -> Set:
        set_obj = Set(
            id=f"{set_id}_{lang}",
            tcg_set_id=set_id,
            name=set_id,
            total=1,
            lang=lang,
            is_digital=False,
            artwork_checked_at=checked_at,
            artwork_check_attempts=attempts,
        )
        self.db.add(set_obj)
        self.db.flush()
        return set_obj

    def _add_card(self, set_id: str, number: str, *, lang: str = "en",
                  tcg_card_id: str | None = None, **kwargs) -> Card:
        card = Card(
            id=f"{set_id}-{number}_{lang}",
            tcg_card_id=tcg_card_id if tcg_card_id is not None else f"{set_id}-{number}",
            name=f"Card {number}",
            set_id=set_id,
            number=str(number),
            lang=lang,
            is_custom=False,
            **kwargs,
        )
        self.db.add(card)
        self.db.flush()
        return card

    def _sweep(self, set_obj: Set):
        briefs = [_brief(f"{set_obj.tcg_set_id}-1")]
        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=briefs
        ) as fetch:
            result = artwork_backfill.sweep_set(self.db, set_obj)
        return result, fetch

    # -- filling artwork --------------------------------------------------

    def test_fills_only_cards_with_missing_artwork(self):
        set_obj = self._add_set("sv1")
        missing = self._add_card("sv1", "1")
        existing = self._add_card(
            "sv1", "2",
            images_small="https://old.example.test/2/low.webp",
            images_large="https://old.example.test/2/high.webp",
        )
        self.db.commit()

        briefs = [
            _brief("sv1-1", "https://assets.example.test/sv1/1"),
            _brief("sv1-2", "https://assets.example.test/sv1/2"),
        ]
        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=briefs):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertFalse(result["failed"])
        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(missing.images_small, "https://assets.example.test/sv1/1/low.webp")
        self.assertEqual(missing.images_large, "https://assets.example.test/sv1/1/high.webp")
        # Existing artwork is never rewritten.
        self.assertEqual(existing.images_small, "https://old.example.test/2/low.webp")
        self.assertEqual(existing.images_large, "https://old.example.test/2/high.webp")

    def test_completes_matching_partial_art_without_replacing_existing_url(self):
        set_obj = self._add_set("sv1")
        card = self._add_card("sv1", "1", images_small="https://assets.example.test/sv/1/low.webp")
        self.db.commit()
        result, _ = self._sweep(set_obj)
        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(card.images_small, "https://assets.example.test/sv/1/low.webp")
        self.assertEqual(card.images_large, "https://assets.example.test/sv/1/high.webp")

    def test_clears_manual_artwork_and_custom_cache_when_real_art_lands(self):
        set_obj = self._add_set("sv1")
        card = self._add_card(
            "sv1", "1",
            custom_image_url="https://example.test/manual.webp",
            image_source_lang="de",
        )
        self.db.add_all([
            ImageCache(image_key=f"card:{card.id}:small:custom", data=b"small"),
            ImageCache(image_key=f"card:{card.id}:large:custom", data=b"large"),
            ImageCache(image_key=f"card:{card.id}:large:abcdef", data=b"official"),
        ])
        self.db.commit()

        self._sweep(set_obj)

        self.assertIsNone(card.custom_image_url)
        self.assertIsNone(card.image_source_lang)
        keys = {row.image_key for row in self.db.query(ImageCache).all()}
        self.assertEqual(keys, {f"card:{card.id}:large:abcdef"})

    def test_ignores_briefs_without_image(self):
        set_obj = self._add_set("sv1")
        card = self._add_card("sv1", "1")
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1", image=None)]
        ), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value=None
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 0)
        self.assertIsNone(card.images_small)
        self.assertIsNone(card.images_large)
        # The set was still checked, so it backoffs instead of being retried now.
        self.assertIsNotNone(set_obj.artwork_checked_at)
        self.assertEqual(set_obj.artwork_check_attempts, 1)

    def test_ignores_cards_missing_from_the_local_catalogue(self):
        set_obj = self._add_set("sv1")
        self._add_card("sv1", "1")
        custom = Card(
            id="custom-1_en",
            tcg_card_id="sv1-1",
            name="Custom",
            set_id="sv1",
            lang="en",
            is_custom=True,
        )
        self.db.add(custom)
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-404")]
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 0)
        self.assertIsNone(custom.images_large)

    def test_other_language_cards_are_not_filled(self):
        set_obj = self._add_set("sv1", lang="de")
        de_card = self._add_card("sv1", "1", lang="de")
        en_card = self._add_card("sv1", "1", lang="en")
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1")]
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertIsNotNone(de_card.images_large)
        self.assertIsNone(en_card.images_large)

    # -- artwork recovery from the asset CDN ------------------------------

    def test_recovers_artwork_when_brief_image_is_missing(self):
        set_obj = self._add_set("me06")
        card = self._add_card("me06", "088")
        self.db.add_all([
            ImageCache(image_key=f"card:{card.id}:small:custom", data=b"small"),
            ImageCache(image_key=f"card:{card.id}:large:custom", data=b"large"),
        ])
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-088", "localId": "088", "name": "Talonflame ex"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ) as metadata, mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertFalse(result["failed"])
        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(
            card.images_small,
            "https://assets.tcgdex.net/en/me/me06/088/low.webp",
        )
        self.assertEqual(
            card.images_large,
            "https://assets.tcgdex.net/en/me/me06/088/high.webp",
        )
        metadata.assert_called_once_with("me06", "en")
        verify.assert_called_once_with(card.images_small, card.images_large)
        self.assertEqual(self.db.query(ImageCache).count(), 0)

    def test_recovery_uses_set_language_and_brief_local_id(self):
        set_obj = self._add_set("me06", lang="de")
        card = self._add_card("me06", "088", lang="de")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            # The localId, not a split of the card id, must build the path.
            {"id": "me06-088", "localId": "088", "name": "Talonflame ex"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(
            card.images_small,
            "https://assets.tcgdex.net/de/me/me06/088/low.webp",
        )
        self.assertEqual(set_obj.artwork_check_attempts, 0)

    def test_recovery_rejects_an_unverified_asset_pair(self):
        set_obj = self._add_set("me06")
        card = self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-088", "localId": "088"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=False
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertFalse(result["failed"])
        self.assertEqual(result["cards_updated"], 0)
        self.assertIsNone(card.images_small)
        self.assertIsNone(card.images_large)
        self.assertEqual(set_obj.artwork_check_attempts, 1)

    def test_recovery_never_overwrites_existing_artwork(self):
        set_obj = self._add_set("me06")
        existing = self._add_card(
            "me06", "001",
            images_small="https://old.example.test/1/low.webp",
            images_large="https://old.example.test/1/high.webp",
        )
        missing = self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-001", "localId": "001"},
            {"id": "me06-088", "localId": "088"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(existing.images_small, "https://old.example.test/1/low.webp")
        self.assertEqual(existing.images_large, "https://old.example.test/1/high.webp")
        verify.assert_called_once_with(
            "https://assets.tcgdex.net/en/me/me06/088/low.webp",
            "https://assets.tcgdex.net/en/me/me06/088/high.webp",
        )
        self.assertIsNotNone(missing.images_large)

    def test_set_metadata_is_fetched_once_per_set(self):
        set_obj = self._add_set("me06")
        self._add_card("me06", "087")
        self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-087", "localId": "087"},
            {"id": "me06-088", "localId": "088"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ) as metadata, mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 2)
        metadata.assert_called_once_with("me06", "en")
        self.assertEqual(verify.call_count, 2)

    def test_recovery_probes_are_capped_per_set(self):
        set_obj = self._add_set("me06")
        briefs = []
        for number in range(5):
            local_id = f"{number:03d}"
            self._add_card("me06", local_id)
            briefs.append({"id": f"me06-{local_id}", "localId": local_id})
        self.db.commit()

        with mock.patch.object(artwork_backfill, "ARTWORK_RECOVERY_PROBE_LIMIT", 2), \
             mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=briefs), \
             mock.patch.object(pokemon_api, "get_set_serie_id", return_value="me"), \
             mock.patch.object(
                 pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
             ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 2)
        self.assertEqual(verify.call_count, 2)

    def test_capped_probes_rotate_between_set_checks(self):
        """A failing sample must not permanently hide later candidates."""
        set_obj = self._add_set("me06")
        briefs = []
        for number in range(5):
            local_id = f"{number:03d}"
            self._add_card("me06", local_id)
            briefs.append({"id": f"me06-{local_id}", "localId": local_id})
        self.db.commit()

        with mock.patch.object(artwork_backfill, "ARTWORK_RECOVERY_PROBE_LIMIT", 2), \
             mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=briefs), \
             mock.patch.object(pokemon_api, "get_set_serie_id", return_value="me"), \
             mock.patch.object(
                 pokemon_api, "verify_tcgdex_artwork_pair", return_value=False
             ) as verify:
            artwork_backfill.sweep_set(self.db, set_obj)
            first = [call.args[0] for call in verify.call_args_list]
            artwork_backfill.sweep_set(self.db, set_obj)
            second = [call.args[0] for call in verify.call_args_list[len(first):]]

        self.assertEqual(len(first), 2)
        self.assertEqual(len(second), 2)
        self.assertNotEqual(first, second)

    def test_capped_probes_cover_every_candidate_across_failed_sweeps(self):
        """Composite n/limit must not pin the sample to one residue class."""
        set_obj = self._add_set("me06")
        briefs = []
        expected = set()
        for number in range(20):
            local_id = f"{number:03d}"
            expected.add(local_id)
            self._add_card("me06", local_id)
            briefs.append({"id": f"me06-{local_id}", "localId": local_id})
        self.db.commit()

        covered = set()
        sweeps = 0
        with mock.patch.object(artwork_backfill, "ARTWORK_RECOVERY_PROBE_LIMIT", 10), \
             mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=briefs), \
             mock.patch.object(pokemon_api, "get_set_serie_id", return_value="me"), \
             mock.patch.object(
                 pokemon_api, "verify_tcgdex_artwork_pair", return_value=False
             ) as verify:
            for _ in range(20):
                artwork_backfill.sweep_set(self.db, set_obj)
                sweeps += 1
                covered = {
                    call.args[0].rsplit("/", 2)[-2]
                    for call in verify.call_args_list
                }
                if covered == expected:
                    break

        self.assertEqual(covered, expected)
        self.assertLessEqual(sweeps, 20)

    def test_duplicate_image_less_briefs_do_not_consume_probe_budget(self):
        set_obj = self._add_set("me06")
        duplicate = self._add_card("me06", "088")
        other = self._add_card("me06", "087")
        self.db.commit()

        def available(low_url, high_url):
            return "/087/" in low_url

        with mock.patch.object(artwork_backfill, "ARTWORK_RECOVERY_PROBE_LIMIT", 2), \
             mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
                 {"id": "me06-088", "localId": "088"},
                 {"id": "me06-088", "localId": "088"},
                 {"id": "me06-087", "localId": "087"},
             ]), \
             mock.patch.object(pokemon_api, "get_set_serie_id", return_value="me"), \
             mock.patch.object(
                 pokemon_api, "verify_tcgdex_artwork_pair", side_effect=available
             ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertIsNone(duplicate.images_small)
        self.assertIsNotNone(other.images_small)
        self.assertEqual(verify.call_count, 2)

    def test_missing_series_metadata_skips_recovery_safely(self):
        set_obj = self._add_set("me06")
        card = self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-088", "localId": "088"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value=None
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        verify.assert_not_called()
        self.assertEqual(result["cards_updated"], 0)
        self.assertIsNone(card.images_small)
        self.assertEqual(set_obj.artwork_check_attempts, 1)

    def test_metadata_failure_does_not_block_brief_image_updates(self):
        set_obj = self._add_set("me06")
        recoverable = self._add_card("me06", "087")
        brief_image = self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-087", "localId": "087"},
            _brief("me06-088", "https://assets.example.test/me/me06/088"),
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", side_effect=RuntimeError("metadata down")
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertFalse(result["failed"])
        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(
            brief_image.images_small,
            "https://assets.example.test/me/me06/088/low.webp",
        )
        self.assertIsNone(recoverable.images_small)
        verify.assert_not_called()

    def test_probe_exception_does_not_block_other_recoveries(self):
        set_obj = self._add_set("me06")
        first = self._add_card("me06", "087")
        second = self._add_card("me06", "088")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            {"id": "me06-087", "localId": "087"},
            {"id": "me06-088", "localId": "088"},
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="me"
        ), mock.patch.object(
            pokemon_api,
            "verify_tcgdex_artwork_pair",
            side_effect=[pokemon_api.httpx.TimeoutException("timeout"), True],
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertFalse(result["failed"])
        self.assertEqual(result["cards_updated"], 1)
        self.assertIsNone(first.images_small)
        self.assertIsNotNone(second.images_small)

    def test_recovery_holds_no_transaction_while_waiting_on_the_network(self):
        set_obj = self._add_set("me06")
        self._add_card("me06", "088")
        self.db.commit()
        open_transactions = []

        def metadata(*_args):
            open_transactions.append(self.db.in_transaction())
            return "me"

        def verify(*_args):
            open_transactions.append(self.db.in_transaction())
            return True

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            _brief("me06-088", image=None),
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", side_effect=metadata
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", side_effect=verify
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(open_transactions, [False, False])

    def test_recovery_leaves_partly_stored_artwork_alone(self):
        set_obj = self._add_set("me06")
        card = self._add_card("me06", "088", images_small="https://old.example.test/low.webp")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            _brief("me06-088", image=None),
        ]), mock.patch.object(pokemon_api, "get_set_serie_id") as metadata:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        metadata.assert_not_called()
        self.assertEqual(result["cards_updated"], 0)
        self.assertEqual(card.images_small, "https://old.example.test/low.webp")
        self.assertIsNone(card.images_large)

    def test_recovery_ignores_cards_of_a_similarly_named_set(self):
        """TCGdex's set filter is loose: asking for B2 also returns B2a cards."""
        set_obj = self._add_set("B2")
        self._add_set("B2a")
        own = self._add_card("B2", "001")
        other = self._add_card("B2a", "001")
        self.db.commit()

        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[
            _brief("B2a-001", image=None), _brief("B2-001", image=None),
        ]), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value="tcgp"
        ), mock.patch.object(
            pokemon_api, "verify_tcgdex_artwork_pair", return_value=True
        ) as verify:
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(verify.call_count, 1)
        self.assertEqual(own.images_small, "https://assets.tcgdex.net/en/tcgp/B2/001/low.webp")
        self.assertIsNone(other.images_small)
        self.assertIsNone(other.images_large)

    # -- backoff schedule -------------------------------------------------

    def test_not_yet_due_set_is_skipped_unless_forced(self):
        set_obj = self._add_set("sv1", attempts=0, checked_at=_days_ago(1))
        self._add_card("sv1", "1")
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1")]
        ) as fetch:
            skipped = artwork_backfill.run_artwork_sweep(self.db)

        self.assertEqual(skipped["sets_checked"], 0)
        self.assertEqual(skipped["remaining"], 0)
        fetch.assert_not_called()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1")]
        ):
            forced = artwork_backfill.run_artwork_sweep(self.db, force=True)

        self.assertEqual(forced["sets_checked"], 1)
        self.assertEqual(forced["cards_updated"], 1)

    def test_first_empty_check_waits_three_days_then_seven(self):
        set_obj = self._add_set("sv1")
        self._add_card("sv1", "1")
        self.db.commit()
        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[]):
            artwork_backfill.sweep_set(self.db, set_obj)
        self.assertEqual(artwork_backfill.backoff_days(set_obj.artwork_check_attempts), 3)
        set_obj.artwork_checked_at = _days_ago(4)
        self.assertTrue(artwork_backfill.is_set_due(set_obj))
        with mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[]):
            artwork_backfill.sweep_set(self.db, set_obj)
        self.assertEqual(artwork_backfill.backoff_days(set_obj.artwork_check_attempts), 7)

    def test_backoff_is_capped_at_ninety_days(self):
        set_obj = self._add_set("sv1", attempts=99, checked_at=_days_ago(89))
        self.assertFalse(artwork_backfill.is_set_due(set_obj))
        set_obj.artwork_checked_at = _days_ago(91)
        self.assertTrue(artwork_backfill.is_set_due(set_obj))
        self.assertEqual(artwork_backfill.backoff_days(99), 90)

    def test_successful_fill_resets_attempts(self):
        set_obj = self._add_set("sv1", attempts=5, checked_at=_days_ago(91))
        self._add_card("sv1", "1")
        self.db.commit()
        self.assertTrue(artwork_backfill.is_set_due(set_obj))

        result, _ = self._sweep(set_obj)

        self.assertEqual(result["cards_updated"], 1)
        self.assertEqual(set_obj.artwork_check_attempts, 0)

    def test_unsuccessful_check_increments_attempts(self):
        set_obj = self._add_set("sv1", attempts=2, checked_at=_days_ago(91))
        self._add_card("sv1", "1")
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1", image=None)]
        ), mock.patch.object(
            pokemon_api, "get_set_serie_id", return_value=None
        ):
            artwork_backfill.sweep_set(self.db, set_obj)

        self.assertEqual(set_obj.artwork_check_attempts, 3)

    def test_failed_check_keeps_set_due_for_the_next_sweep(self):
        """A failed fetch is not evidence of no new art; retry it next run."""
        set_obj = self._add_set("sv1", attempts=4, checked_at=_days_ago(91))
        card = self._add_card("sv1", "1")
        self.db.commit()
        original_checked_at = set_obj.artwork_checked_at
        self.assertTrue(artwork_backfill.is_set_due(set_obj))

        with mock.patch.object(
            pokemon_api,
            "get_set_card_briefs",
            side_effect=RuntimeError("tcgdex unavailable"),
        ):
            result = artwork_backfill.sweep_set(self.db, set_obj)

        self.assertTrue(result["failed"])
        # A 90-day backoff must not be applied for a check that never happened.
        self.assertEqual(set_obj.artwork_check_attempts, 4)
        self.assertEqual(set_obj.artwork_checked_at, original_checked_at)
        self.assertTrue(artwork_backfill.is_set_due(set_obj))

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[_brief("sv1-1")]
        ):
            stats = artwork_backfill.run_artwork_sweep(self.db)

        self.assertEqual(stats["sets_checked"], 1)
        self.assertEqual(stats["cards_updated"], 1)
        self.assertIsNotNone(card.images_large)

    # -- whole-sweep behaviour -------------------------------------------

    def test_rejects_unbounded_or_malformed_limits(self):
        self._add_set("sv1")
        self._add_card("sv1", "1")
        self.db.commit()
        for limit in (0, -1, True, 41, "2"):
            with self.subTest(limit=limit), mock.patch.object(pokemon_api, "get_set_card_briefs", return_value=[]):
                with self.assertRaises(ValueError):
                    artwork_backfill.run_artwork_sweep(self.db, limit=limit)

    def test_sweep_continues_past_a_failing_set(self):
        bad = self._add_set("aaa")
        good = self._add_set("bbb")
        self._add_card("aaa", "1")
        good_card = self._add_card("bbb", "1")
        self.db.commit()

        def fake_briefs(tcg_id, lang="en"):
            if tcg_id == "aaa":
                raise RuntimeError("tcgdex unavailable")
            return [_brief("bbb-1")]

        with mock.patch.object(pokemon_api, "get_set_card_briefs", side_effect=fake_briefs):
            stats = artwork_backfill.run_artwork_sweep(self.db)

        self.assertEqual(stats, {
            "sets_checked": 2,
            "sets_failed": 1,
            "cards_updated": 1,
            "remaining": 0,
        })
        self.assertIsNotNone(good_card.images_large)
        # The failed set keeps its schedule untouched so the next sweep retries it.
        self.assertEqual(bad.artwork_check_attempts, 0)
        self.assertIsNone(bad.artwork_checked_at)
        self.assertTrue(artwork_backfill.is_set_due(bad))

    def test_sweep_respects_limit_and_reports_remaining(self):
        for set_id in ("sv1", "sv2", "sv3"):
            self._add_set(set_id)
            self._add_card(set_id, "1")
        self.db.commit()

        with mock.patch.object(
            pokemon_api, "get_set_card_briefs", return_value=[]
        ) as fetch:
            stats = artwork_backfill.run_artwork_sweep(self.db, limit=2)

        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(stats["sets_checked"], 2)
        self.assertEqual(stats["remaining"], 1)

    def test_collection_and_wishlist_sets_are_swept_first(self):
        plain = self._add_set("aaa")
        owned = self._add_set("zzz")
        plain_card = self._add_card("aaa", "1")
        owned_card = self._add_card("zzz", "1")
        self.db.add(CollectionItem(card_id=owned_card.id, quantity=1, variant="Normal"))
        self.db.commit()

        order = [row.id for row in artwork_backfill._candidate_sets(self.db)]

        self.assertEqual(order, [owned.id, plain.id])
        self.assertIsNotNone(plain_card)
        self.assertIsNotNone(owned_card)

    def test_status_reports_artwork_gaps_and_last_sweep(self):
        set_obj = self._add_set("sv1")
        self._add_card("sv1", "1")
        self._add_card("sv1", "2", images_small="a", images_large="b")
        self.db.commit()

        before = artwork_backfill.artwork_status(self.db)
        self.assertEqual(before["imagelessCards"], 1)
        self.assertEqual(before["imagelessSets"], 1)
        self.assertEqual(before["dueSets"], 1)
        self.assertEqual(before["pendingSets"], 0)
        self.assertFalse(before["running"])

        self._sweep(set_obj)

        after = artwork_backfill.artwork_status(self.db)
        self.assertEqual(after["imagelessCards"], 0)
        self.assertEqual(after["imagelessSets"], 0)
        self.assertIsNotNone(after["lastSweepAt"])
        self.assertTrue(after["lastSweepAt"].endswith("Z"))


@unittest.skipUnless(DEPS, "Backend sync dependencies are not installed")
class SetCardBriefsTests(unittest.TestCase):
    def test_returns_list_payload(self):
        payload = [_brief("sv1-1")]
        client = mock.MagicMock()
        client.__enter__.return_value = client
        client.get.return_value.json.return_value = payload
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertEqual(pokemon_api.get_set_card_briefs("sv1", "de"), payload)

        args, kwargs = client.get.call_args
        self.assertTrue(args[0].endswith("/de/cards"))
        self.assertEqual(kwargs["params"], {"set": "sv1"})

    def test_rejects_non_list_payload_without_claiming_no_artwork(self):
        client = mock.MagicMock()
        client.__enter__.return_value = client
        client.get.return_value.json.return_value = {"message": "not a list"}
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            with self.assertRaises(ValueError):
                pokemon_api.get_set_card_briefs("sv1")


@unittest.skipUnless(DEPS, "Backend sync dependencies are not installed")
class TcgdexArtworkAssetTests(unittest.TestCase):
    def _response(self, status: int, content_type: str):
        response = mock.Mock()
        response.status_code = status
        response.headers = {"content-type": content_type}
        return response

    def _client(self, responses):
        client = mock.MagicMock()
        client.__enter__.return_value = client
        client.head.side_effect = responses
        return client

    def test_build_url_uses_fixed_origin_and_validated_segments(self):
        self.assertEqual(
            pokemon_api.build_tcgdex_artwork_url("en", "me", "me06", "088", "low"),
            "https://assets.tcgdex.net/en/me/me06/088/low.webp",
        )
        self.assertEqual(
            pokemon_api.build_tcgdex_artwork_url("zh-tw", "me", "me06", "088", "high"),
            "https://assets.tcgdex.net/zh-tw/me/me06/088/high.webp",
        )

    def test_build_url_rejects_unsafe_or_unknown_input(self):
        cases = [
            ("en", "..", "me06", "088", "low"),
            ("en", "me", "me06", "088/evil", "low"),
            ("en", "me", "me06", "", "low"),
            ("en", "me", "me06", "088", "thumb"),
            ("not-a-language", "me", "me06", "088", "low"),
        ]
        for args in cases:
            with self.subTest(args=args):
                self.assertIsNone(pokemon_api.build_tcgdex_artwork_url(*args))

    def test_pair_requires_two_image_responses(self):
        client = self._client([
            self._response(200, "image/webp"),
            self._response(200, "image/webp"),
        ])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertTrue(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/088/low.webp",
                "https://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))
        client.head.assert_has_calls([
            mock.call("https://assets.tcgdex.net/en/me/me06/088/low.webp"),
            mock.call("https://assets.tcgdex.net/en/me/me06/088/high.webp"),
        ])

    def test_pair_rejects_404_even_with_image_content_type(self):
        client = self._client([self._response(404, "image/webp")])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/999999/low.webp",
                "https://assets.tcgdex.net/en/me/me06/999999/high.webp",
            ))

    def test_pair_rejects_non_image_response(self):
        client = self._client([self._response(200, "text/html")])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/088/low.webp",
                "https://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))

    def test_pair_rejects_ambiguous_content_type(self):
        # The live CDN's 404 body advertises a comma-joined content type, so a
        # substring check is not enough; the status is 404 regardless.
        client = self._client([
            self._response(200, "text/html, image/webp"),
            self._response(200, "image/webp"),
        ])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/088/low.webp",
                "https://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))

    def test_pair_refuses_urls_outside_the_fixed_asset_origin(self):
        client = self._client([])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://evil.example.test/en/me/me06/088/low.webp",
                "https://evil.example.test/en/me/me06/088/high.webp",
            ))
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "http://assets.tcgdex.net/en/me/me06/088/low.webp",
                "http://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))
        client.head.assert_not_called()

    def test_pair_rejects_when_second_size_is_missing(self):
        client = self._client([
            self._response(200, "image/webp"),
            self._response(404, "image/webp"),
        ])
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/088/low.webp",
                "https://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))

    def test_pair_handles_timeout_as_unavailable(self):
        client = self._client(pokemon_api.httpx.TimeoutException("timeout"))
        with mock.patch.object(pokemon_api.httpx, "Client", return_value=client):
            self.assertFalse(pokemon_api.verify_tcgdex_artwork_pair(
                "https://assets.tcgdex.net/en/me/me06/088/low.webp",
                "https://assets.tcgdex.net/en/me/me06/088/high.webp",
            ))

    def test_set_serie_id_reads_set_metadata_once(self):
        with mock.patch.object(
            pokemon_api,
            "get_set_detail",
            return_value={"id": "me06", "serie": {"id": "me", "name": "Mega Evolution"}},
        ) as detail:
            self.assertEqual(pokemon_api.get_set_serie_id("me06", "de"), "me")
        detail.assert_called_once_with("me06", "de")

    def test_set_serie_id_is_none_when_metadata_is_unusable(self):
        for payload in (None, {}, {"serie": None}, {"serie": {}}, {"serie": {"id": ""}}):
            with self.subTest(payload=payload), mock.patch.object(
                pokemon_api, "get_set_detail", return_value=payload
            ):
                self.assertIsNone(pokemon_api.get_set_serie_id("me06"))


if __name__ == "__main__":
    unittest.main()
