"""Printing-level duplicates and the owner-only loose copy count."""
import unittest

from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from api.analytics import get_duplicates
from api.cards import get_card_locations
from database import Base
from models import (
    Binder, BinderCard, Card, CollectionItem, Setting, User,
)
from services.binder_layouts import card_locations


class DuplicateAndLocationTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine('sqlite://', connect_args={'check_same_thread': False}, poolclass=StaticPool)

        @event.listens_for(self.engine, 'connect')
        def foreign_keys(connection, _record):
            connection.execute('PRAGMA foreign_keys=ON')

        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine, autoflush=False)()
        self.user = User(username='duplicate-owner', hashed_password='x', role='admin', is_active=True)
        self.other = User(username='duplicate-other', hashed_password='x', role='admin', is_active=True)
        self.db.add_all([
            self.user, self.other,
            Setting(key='tcgdex_sync_languages', value='en'),
            Setting(key='tcgdex_digital_sets_enabled', value='true'),
        ])
        self.db.flush()
        self.card = Card(
            id='duplicate-1_en', tcg_card_id='duplicate-1', name='Split Printing', lang='en',
            is_custom=False, price_trend=5.0, price_market=5.0, price_trend_holo=2.0,
        )
        self.second_card = Card(
            id='duplicate-2_en', tcg_card_id='duplicate-2', name='Loose Printing', lang='en',
            is_custom=False, price_trend=3.0, price_market=3.0,
        )
        self.binder = Binder(name='Duplicate Binder', user_id=self.user.id, binder_type='collection', is_public=True)
        self.deck = Binder(name='Duplicate Deck', user_id=self.user.id, binder_type='physical_deck')
        self.wishlist = Binder(name='Wishlist', user_id=self.user.id, binder_type='wishlist')
        self.planned_deck = Binder(name='Planned Deck', user_id=self.user.id, binder_type='deck')
        self.db.add_all([self.card, self.second_card, self.binder, self.deck, self.wishlist, self.planned_deck])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def add_item(self, card, quantity, variant='Normal', *, user=None):
        item = CollectionItem(
            user_id=(user or self.user).id, card_id=card.id, quantity=quantity,
            variant=variant, condition='NM', lang='en',
        )
        self.db.add(item)
        self.db.flush()
        return item

    def allocate(self, binder, item, quantity=1):
        row = BinderCard(binder_id=binder.id, card_id=item.card_id,
                         collection_item_id=item.id, required_quantity=quantity)
        self.db.add(row)
        self.db.flush()
        return row

    def duplicates(self, user=None):
        return get_duplicates(price_field='price_trend', db=self.db, current_user=user or self.user)

    def test_split_rows_of_one_printing_are_one_duplicate_with_own_finish_prices(self):
        normal = self.add_item(self.card, 1, 'Normal')
        reverse = self.add_item(self.card, 1, 'Reverse Holo')
        single = self.add_item(self.second_card, 1, 'Normal')
        self.db.commit()

        result = self.duplicates()

        self.assertEqual([row['card_id'] for row in result], [self.card.id])
        row = result[0]
        self.assertEqual(row['id'], normal.id)
        self.assertEqual(row['quantity'], 2)
        # Normal and Reverse Holo use different price columns; each row keeps
        # its own finish price instead of reusing the first row's price.
        self.assertEqual(row['price_market'], 3.5)
        self.assertEqual((row['price_min'], row['price_max']), (2.0, 5.0))
        self.assertEqual(row['total_value'], 7.0)
        self.assertEqual(row['loose_copies'], 2)
        self.assertEqual(row['locations'], [])
        self.assertIsNotNone(reverse.id)
        self.assertIsNotNone(single.id)

    def test_duplicate_locations_include_physical_lists_only_and_count_loose_copies(self):
        first = self.add_item(self.card, 2, 'Normal')
        second = self.add_item(self.card, 1, 'Reverse Holo')
        self.allocate(self.binder, first, 2)
        self.allocate(self.deck, second, 1)
        self.allocate(self.wishlist, second, 1)
        self.allocate(self.planned_deck, second, 1)
        self.db.commit()

        row = next(r for r in self.duplicates() if r['card_id'] == self.card.id)

        self.assertEqual(row['quantity'], 3)
        self.assertEqual(row['loose_copies'], 0)
        self.assertEqual(
            [(loc['list_name'], loc['list_type'], loc['quantity']) for loc in row['locations']],
            [('Duplicate Binder', 'collection', 2), ('Duplicate Deck', 'physical_deck', 1)],
        )
        self.assertEqual(row['total_value'], 12.0)
        self.assertEqual((row['price_min'], row['price_max']), (2.0, 5.0))

    def test_partly_allocated_duplicate_reports_remaining_loose_copies(self):
        first = self.add_item(self.card, 2)
        self.allocate(self.binder, first, 1)
        self.db.commit()

        row = self.duplicates()[0]

        self.assertEqual(row['quantity'], 2)
        self.assertEqual(row['loose_copies'], 1)
        self.assertEqual(row['locations'][0]['quantity'], 1)

    def test_owner_loose_count_matches_scope_and_public_never_exposes_it(self):
        first = self.add_item(self.card, 3, 'Normal')
        second = self.add_item(self.card, 2, 'Holo')
        foreign = self.add_item(self.card, 9, user=self.other)
        self.allocate(self.binder, first, 1)
        self.allocate(self.deck, second, 1)
        self.allocate(self.wishlist, second, 1)
        self.db.add(BinderCard(binder_id=self.binder.id, card_id=self.card.id,
                               collection_item_id=foreign.id, required_quantity=1))
        self.db.commit()

        owner = card_locations(self.db, self.user.id, self.card.id)
        self.assertEqual(owner['loose_copies'], 3)  # first: 2 loose, second: 1 loose
        scoped = card_locations(self.db, self.user.id, self.card.id, collection_item_id=first.id)
        self.assertEqual(scoped['loose_copies'], 2)
        self.assertEqual(card_locations(self.db, self.user.id, self.card.id,
                                        collection_item_id=second.id)['loose_copies'], 1)
        self.assertEqual(card_locations(self.db, self.user.id, self.card.id,
                                        collection_item_id=foreign.id)['loose_copies'], 0)
        self.assertEqual(card_locations(self.db, self.other.id, self.card.id)['loose_copies'], 9)

        public = card_locations(self.db, self.user.id, self.card.id, public=True)
        self.assertNotIn('loose_copies', public)
        self.assertTrue(public['locations'])

        endpoint = get_card_locations(self.card.id, collection_item_id=None, db=self.db, current_user=self.user)
        self.assertEqual(endpoint['loose_copies'], 3)
        self.assertEqual(endpoint, owner)


if __name__ == '__main__':
    unittest.main()
