"""Explicit equivalent-print recommendations; no implicit substitutions."""
import unittest
from api import decks
from tests import test_decks_api as fixtures
from models import Card, BinderCard
from schemas import DeckEntryCreate


class DeckRecommendationTests(unittest.TestCase):
    setUp = fixtures.DeckApiTests.setUp
    tearDown = fixtures.DeckApiTests.tearDown
    _own = fixtures.DeckApiTests._own
    _create = fixtures.DeckApiTests._create

    def _proposal(self, source_quantity=4, variant='Normal'):
        deck = self._create()
        self.card.playable_fingerprint = 'game'
        self.db.add(Card(id='alt_en', name=self.card.name, lang='en', set_id='alt',
                         playable_fingerprint='game', variants_normal=True, variants_reverse=True))
        self.db.commit()
        self._own('alt_en', 6)
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, variant=variant, required_quantity=source_quantity), self.user, self.db)
        return deck, decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]

    def test_stale_stock_does_not_change_plan(self):
        from fastapi import HTTPException
        from schemas import DeckRecommendationApply
        from models import CollectionItem
        deck, rec = self._proposal()
        self.db.query(CollectionItem).filter_by(card_id='alt_en').one().quantity = 1
        self.db.commit()
        with self.assertRaises(HTTPException) as error:
            decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**rec), self.user, self.db)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual([(r.card_id, r.required_quantity) for r in decks.get_deck(deck.id, self.user, self.db).entries], [(self.card.id, 4)])

    def test_owner_and_planned_type_are_required(self):
        from fastapi import HTTPException
        from schemas import DeckRecommendationApply
        from models import Binder
        deck, rec = self._proposal()
        for action in (lambda: decks.get_deck_recommendations(deck.id, self.other_user, self.db),
                       lambda: decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**rec), self.other_user, self.db)):
            with self.assertRaises(HTTPException) as error:
                action()
            self.assertEqual(error.exception.status_code, 404)
        self.db.get(Binder, deck.id).binder_type = 'physical_deck'
        self.db.commit()
        with self.assertRaises(HTTPException) as error:
            decks.get_deck_recommendations(deck.id, self.user, self.db)
        self.assertEqual(error.exception.status_code, 400)

    def test_allocated_copies_are_not_recommended(self):
        from models import Binder, CollectionItem
        deck, _ = self._proposal()
        physical = Binder(name='Physical binder', binder_type='collection', user_id=self.user.id)
        self.db.add(physical)
        self.db.flush()
        item = self.db.query(CollectionItem).filter_by(card_id='alt_en').one()
        self.db.add(BinderCard(binder_id=physical.id, card_id=item.card_id, collection_item_id=item.id, required_quantity=5))
        self.db.commit()
        result = decks.get_deck_recommendations(deck.id, self.user, self.db)
        self.assertEqual(result['recommendations'][0]['replacements'][0]['quantity'], 1)

    def test_no_name_only_cross_language_or_custom_matches(self):
        deck, _ = self._proposal()
        alt = self.db.get(Card, 'alt_en')
        for changes in ({'playable_fingerprint': None}, {'playable_fingerprint': 'different'},
                        {'playable_fingerprint': 'game', 'lang': 'de'}, {'lang': 'en', 'is_custom': True}):
            for key, value in changes.items():
                setattr(alt, key, value)
            self.db.commit()
            self.assertEqual(decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'], [])

    def test_any_finish_plan_proposes_exact_owned_finish(self):
        from schemas import DeckRecommendationApply
        from models import CollectionItem
        deck, _ = self._proposal(source_quantity=2, variant=None)
        self.db.query(CollectionItem).filter_by(card_id='alt_en').one().variant = 'Reverse Holo'
        self.db.commit()
        rec = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]
        self.assertEqual(rec['replacements'], [{'card_id': 'alt_en', 'variant': 'Reverse Holo', 'quantity': 2}])
        result = decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**rec), self.user, self.db)
        self.assertEqual([(r.card_id, r.variant, r.required_quantity) for r in result.entries], [('alt_en', 'Reverse Holo', 2)])
        self.assertEqual(result.missing_copy_count, 0)
        real = decks.convert_deck_to_real(deck.id, self.user, self.db)
        self.assertEqual(real.binder_type, 'physical_deck')
        self.assertEqual(real.entries[0].allocated_quantity, 2)

    def test_target_merge_limit_does_not_offer_unusable_recommendation(self):
        deck, _ = self._proposal()
        from models import CollectionItem
        self.db.query(CollectionItem).filter_by(card_id='alt_en').one().quantity = 110
        self.db.commit()
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='alt_en', variant='Normal', required_quantity=98), self.user, self.db)
        rec = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]
        self.assertEqual(rec['replacements'][0]['quantity'], 1)

    def test_competing_entries_cannot_recommend_the_same_copy_twice(self):
        deck, _ = self._proposal()
        self.db.add(Card(id='second_en', name=self.card.name, lang='en', set_id='alt', playable_fingerprint='game'))
        self.db.commit()
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='second_en', variant='Normal', required_quantity=4), self.user, self.db)
        recs = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations']
        self.assertEqual([sum(item['quantity'] for item in rec['replacements']) for rec in recs], [4, 2])

    def test_accept_merges_target_and_replay_is_rejected(self):
        from fastapi import HTTPException
        from schemas import DeckRecommendationApply
        deck, _ = self._proposal()
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='alt_en', variant='Normal', required_quantity=1), self.user, self.db)
        rec = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]
        wrong = {**rec, 'replacements': [{**rec['replacements'][0], 'variant': 'Reverse Holo'}]}
        with self.assertRaises(HTTPException) as error:
            decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**wrong), self.user, self.db)
        self.assertEqual(error.exception.status_code, 409)
        accepted = decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**rec), self.user, self.db)
        self.assertEqual([(r.card_id, r.variant, r.required_quantity) for r in accepted.entries], [('alt_en', 'Normal', 5)])
        with self.assertRaises(HTTPException) as error:
            decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**rec), self.user, self.db)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(decks.get_deck(deck.id, self.user, self.db).current_card_count, 5)

    def test_accept_splits_only_reviewed_missing_copies(self):
        from schemas import DeckRecommendationApply
        deck = self._create()
        self.card.playable_fingerprint = 'game'
        self.db.add(Card(id='alt_en', name=self.card.name, lang='en', set_id='alt',
                         playable_fingerprint='game', variants_normal=True))
        self.db.commit()
        self._own(self.card.id, 1)
        self._own('alt_en', 2)
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, variant='Normal', required_quantity=4), self.user, self.db)
        rec = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]
        payload = DeckRecommendationApply(**rec)
        result = decks.apply_deck_recommendation(deck.id, payload, self.user, self.db)
        self.assertEqual(result.current_card_count, 4)
        self.assertEqual({(r.card_id, r.variant): r.required_quantity for r in result.entries},
                         {(self.card.id, 'Normal'): 2, ('alt_en', 'Normal'): 2})
        self.assertEqual(result.missing_copy_count, 1)
        self.assertEqual(decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'], [])

    def test_preview_reserves_exact_demand_and_preserves_finish_without_writing(self):
        deck = self._create()
        self.card.playable_fingerprint = 'same-gameplay'
        alternate = Card(id='alt_en', name=self.card.name, lang='en', set_id='alt',
                         playable_fingerprint='same-gameplay', variants_normal=True,
                         variants_reverse=True)
        self.db.add(alternate)
        self.db.commit()
        self._own(self.card.id, 1)
        self._own(alternate.id, 3)
        self._own(alternate.id, 5, 'Reverse Holo')
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, variant='Normal', required_quantity=4), self.user, self.db)
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=alternate.id, variant='Normal', required_quantity=1), self.user, self.db)
        before = [(r.id, r.card_id, r.required_quantity, r.required_variant) for r in self.db.query(BinderCard).all()]
        result = decks.get_deck_recommendations(deck.id, self.user, self.db)
        self.assertEqual(len(result['recommendations']), 1)
        recommendation = result['recommendations'][0]
        self.assertEqual(recommendation['missing_quantity'], 3)
        self.assertEqual(recommendation['replacements'], [{'card_id': alternate.id, 'variant': 'Normal', 'quantity': 2}])
        self.assertEqual(before, [(r.id, r.card_id, r.required_quantity, r.required_variant) for r in self.db.query(BinderCard).all()])
