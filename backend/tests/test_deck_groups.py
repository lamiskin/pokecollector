"""Explicit equivalent-print requirements, never implicit assignment."""
import unittest
from api import decks
from tests import test_decks_api as fixtures
from models import Card, Binder, BinderCard
from schemas import DeckEntryCreate


class DeckGroupTests(unittest.TestCase):
    setUp = fixtures.DeckApiTests.setUp
    tearDown = fixtures.DeckApiTests.tearDown
    _own = fixtures.DeckApiTests._own
    _create = fixtures.DeckApiTests._create

    def group(self, quantity=4):
        self.card.playable_fingerprint = 'identical-gameplay'
        self.db.add(Card(id='alternate_en', name=self.card.name, lang='en',
                         playable_fingerprint='identical-gameplay', variants_normal=True))
        self.db.commit()
        deck = self._create()
        result = decks.add_deck_entry(deck.id, DeckEntryCreate(
            card_id=self.card.id, required_quantity=quantity,
            requirement_mode='equivalent'), self.user, self.db)
        return result

    def test_group_counts_equivalents_without_assigning_or_changing_artwork(self):
        deck = self.group()
        self._own(self.card.id, 1, 'Holo')
        self._own('alternate_en', 3)
        result = decks.get_deck(deck.id, self.user, self.db)
        self.assertEqual(result.entries[0].requirement_mode, 'equivalent')
        self.assertEqual(result.entries[0].card_id, self.card.id)
        self.assertEqual(result.entries[0].available_quantity, 4)
        self.assertEqual(result.missing_copy_count, 0)
        self.assertEqual(sum(p.quantity for p in result.entries[0].available_prints), 4)
        self.assertEqual(self.db.query(BinderCard).filter(BinderCard.collection_item_id.isnot(None)).count(), 0)

    def test_exact_requirements_take_priority_and_groups_do_not_double_count(self):
        deck = self.group()
        self._own('alternate_en', 4)
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='alternate_en', required_quantity=2, variant='Normal'), self.user, self.db)
        result = decks.get_deck(deck.id, self.user, self.db)
        group = next(e for e in result.entries if e.requirement_mode == 'equivalent')
        self.assertEqual(group.available_quantity, 2)
        self.assertEqual(result.missing_copy_count, 2)
        self.assertEqual(decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'], [])

    def test_group_matching_excludes_other_languages_custom_and_different_gameplay(self):
        deck = self.group()
        alt = self.db.get(Card, 'alternate_en')
        item = self._own(alt.id, 4)
        for field, value in [('lang', 'de'), ('playable_fingerprint', 'different'), ('is_custom', True)]:
            previous = getattr(alt, field)
            setattr(alt, field, value)
            self.db.commit()
            self.assertEqual(decks.get_deck(deck.id, self.user, self.db).entries[0].available_quantity, 0)
            setattr(alt, field, previous)
        item.lang = 'de'
        self.db.commit()
        self.assertEqual(decks.get_deck(deck.id, self.user, self.db).entries[0].available_quantity, 0)

    def test_merge_limit_rejects_without_losing_copies(self):
        from fastapi import HTTPException
        deck = self.group(quantity=98)
        for mode, card_id in [('equivalent', 'alternate_en'), ('exact', self.card.id)]:
            if mode == 'exact':
                decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=card_id, required_quantity=98), self.user, self.db)
            with self.assertRaises(HTTPException) as error:
                decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=card_id, required_quantity=2, requirement_mode=mode), self.user, self.db)
            self.assertEqual(error.exception.status_code, 422)
            self.db.rollback()
            row = next(e for e in decks.get_deck(deck.id, self.user, self.db).entries if e.requirement_mode == mode)
            self.assertEqual(row.required_quantity, 98)
            result = decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=card_id, required_quantity=1, requirement_mode=mode), self.user, self.db)
            self.assertEqual(next(e for e in result.entries if e.requirement_mode == mode).required_quantity, 99)
        result = decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, required_quantity=2, variant='Normal', requirement_mode='equivalent'), self.user, self.db)
        self.assertEqual(len(result.entries), 3)

    def test_same_group_addition_merges_and_duplicate_preserves_mode(self):
        deck = self.group()
        result = decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='alternate_en', required_quantity=2, requirement_mode='equivalent'), self.user, self.db)
        self.assertEqual(len(result.entries), 1)
        self.assertEqual(result.entries[0].required_quantity, 6)
        copy = decks.duplicate_deck(deck.id, self.user, self.db)
        self.assertEqual(copy.entries[0].requirement_mode, 'equivalent')

    def test_stale_conversion_and_duplicate_copy_selection_leave_plan_unchanged(self):
        from fastapi import HTTPException
        from schemas import DeckConversionSelection
        deck = self.group()
        item = self._own('alternate_en', 4)
        payload = DeckConversionSelection(entries=[{'entry_id': deck.entries[0].id,
            'prints': [{'collection_item_id': item.id, 'quantity': 4}]}])
        item.quantity = 3
        self.db.commit()
        with self.assertRaises(HTTPException):
            decks.convert_deck_to_real(deck.id, self.user, self.db, payload)
        result = decks.get_deck(deck.id, self.user, self.db)
        self.assertEqual(result.binder_type, 'deck')
        self.assertEqual(result.entries[0].requirement_mode, 'equivalent')
        self.assertEqual(result.current_card_count, 4)
        self.assertEqual(self.db.query(BinderCard).filter(BinderCard.collection_item_id.isnot(None)).count(), 0)

    def test_group_csv_round_trip_and_exact_import_remain_distinct(self):
        import asyncio, csv, io
        from fastapi import UploadFile
        from api.binders import export_binder_csv, import_binder_csv
        from models import Set
        deck = self.group()
        self.db.add(Set(id='group_set', name='Group set', lang='en', abbreviation='GRP'))
        self.card.set_id = 'group_set'; self.card.number = '1'
        self.db.commit()
        async def body(response):
            return ''.join([part async for part in response.body_iterator])
        text = asyncio.run(body(export_binder_csv(deck.id, self.user, self.db)))
        self.assertEqual(list(csv.DictReader(io.StringIO(text)))[0]['requirement_mode'], 'equivalent')
        target = self._create()
        result = asyncio.run(import_binder_csv(target.id, UploadFile(filename='group.csv', file=io.BytesIO(text.encode())), self.user, self.db))
        self.assertEqual(result['added'], 1)
        self.assertEqual(decks.get_deck(target.id, self.user, self.db).entries[0].requirement_mode, 'equivalent')
        exact = text.replace('equivalent', 'exact')
        result = asyncio.run(import_binder_csv(target.id, UploadFile(filename='exact.csv', file=io.BytesIO(exact.encode())), self.user, self.db))
        self.assertEqual(result['added'], 1)
        self.assertEqual({e.requirement_mode for e in decks.get_deck(target.id, self.user, self.db).entries}, {'exact', 'equivalent'})

    def test_switching_exact_print_does_not_merge_into_group(self):
        from api.binders import switch_binder_entry_card
        from schemas import BinderCardSwitch
        deck = self.group()
        exact = decks.add_deck_entry(deck.id, DeckEntryCreate(card_id='alternate_en', required_quantity=1), self.user, self.db)
        entry = next(e for e in exact.entries if e.requirement_mode == 'exact')
        switch_binder_entry_card(deck.id, entry.id, BinderCardSwitch(card_id=self.card.id), self.user, self.db)
        result = decks.get_deck(deck.id, self.user, self.db)
        self.assertEqual(len(result.entries), 2)
        self.assertEqual({e.requirement_mode: e.required_quantity for e in result.entries}, {'exact': 1, 'equivalent': 4})

    def test_missing_group_wishlist_does_not_silently_pick_artwork(self):
        from api.binders import add_binder_cards_to_wishlist
        from fastapi import HTTPException
        deck = self.group()
        with self.assertRaises(HTTPException) as error:
            add_binder_cards_to_wishlist(deck.id, self.user, self.db)
        self.assertEqual(error.exception.status_code, 422)

    def test_exact_recommendation_never_merges_into_group_requirement(self):
        from schemas import DeckRecommendationApply
        deck = self.group(quantity=1)
        group_row = self.db.get(BinderCard, deck.entries[0].id)
        group_row.card_id = 'alternate_en'; group_row.required_variant = 'Normal'
        self.db.commit()
        self._own('alternate_en', 4)
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, required_quantity=2, variant='Normal'), self.user, self.db)
        proposal = decks.get_deck_recommendations(deck.id, self.user, self.db)['recommendations'][0]
        result = decks.apply_deck_recommendation(deck.id, DeckRecommendationApply(**proposal), self.user, self.db)
        self.assertEqual({e.requirement_mode: e.required_quantity for e in result.entries}, {'equivalent': 1, 'exact': 2})

    def test_exact_any_finish_does_not_hide_satisfiable_group_finish(self):
        deck = self.group(quantity=1)
        group_row = self.db.get(BinderCard, deck.entries[0].id)
        group_row.required_variant = 'Holo'; self.db.commit()
        self._own(self.card.id, 1, 'Holo')
        self._own(self.card.id, 1, 'Normal')
        decks.add_deck_entry(deck.id, DeckEntryCreate(card_id=self.card.id, required_quantity=1), self.user, self.db)
        result = decks.get_deck(deck.id, self.user, self.db)
        self.assertEqual(result.missing_copy_count, 0)
        self.assertEqual(sum(p.quantity for e in result.entries for p in e.available_prints), 2)

    def test_group_conversion_requires_review_and_accepts_explicit_owned_prints(self):
        from fastapi import HTTPException
        from schemas import DeckConversionSelection
        deck = self.group()
        original = self._own(self.card.id, 1, 'Holo')
        alternate = self._own('alternate_en', 3)
        with self.assertRaises(HTTPException) as error:
            decks.convert_deck_to_real(deck.id, self.user, self.db)
        self.assertEqual(error.exception.status_code, 409)
        options = decks.get_deck_conversion_options(deck.id, self.user, self.db)
        self.assertEqual(sum(p['quantity'] for e in options['entries'] for p in e['suggested']), 4)
        selected = DeckConversionSelection(entries=[{'entry_id': deck.entries[0].id,
            'prints': [{'collection_item_id': original.id, 'quantity': 1},
                       {'collection_item_id': alternate.id, 'quantity': 3}]}])
        real = decks.convert_deck_to_real(deck.id, self.user, self.db, selected)
        self.assertEqual(real.binder_type, 'physical_deck')
        self.assertEqual(real.current_card_count, 4)
        self.assertEqual(sum(e.allocated_quantity for e in real.entries), 4)
        self.assertEqual({e.card_id for e in real.entries}, {self.card.id, 'alternate_en'})
        self.assertTrue(all(e.requirement_mode == 'exact' for e in real.entries))
