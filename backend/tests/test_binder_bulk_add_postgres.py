"""Opt-in concurrent bulk binder add checks against an isolated PostgreSQL schema.

Enable with BINDER_BULK_ADD_POSTGRES_TEST=1 and a PostgreSQL DATABASE_URL. The
tests create and drop only their own randomly named schema.
"""

import concurrent.futures
import os
import threading
import unittest
import uuid

try:
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from api.binders import bulk_add_binder_entries
    from database import Base
    from models import Binder, BinderCard, Card, CollectionItem, User
    from schemas import BinderBulkAddRequest

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


POSTGRES_TEST_ENABLED = (
    DEPS_AVAILABLE
    and os.environ.get("BINDER_BULK_ADD_POSTGRES_TEST") == "1"
    and os.environ.get("DATABASE_URL", "").startswith("postgresql")
)


@unittest.skipUnless(POSTGRES_TEST_ENABLED, "requires an isolated PostgreSQL binder bulk-add test database")
class BinderBulkAddPostgresTests(unittest.TestCase):
    def setUp(self):
        self.schema = "binder_bulk_add_test_" + uuid.uuid4().hex
        self.admin_engine = create_engine(os.environ["DATABASE_URL"])
        with self.admin_engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA "{self.schema}"'))
        self.engine = create_engine(
            os.environ["DATABASE_URL"],
            connect_args={"options": f"-csearch_path={self.schema}"},
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        with self.Session() as db:
            user = User(username=f"bulk-owner-{self.schema}", hashed_password="x", is_active=True)
            card = Card(id=f"{self.schema}_en", name="Concurrent card", lang="en")
            db.add_all([user, card])
            db.flush()
            item = CollectionItem(
                user_id=user.id, card_id=card.id, quantity=1,
                variant="Normal", condition="NM", lang="en",
            )
            first = Binder(name="First", user_id=user.id, binder_type="collection")
            second = Binder(name="Second", user_id=user.id, binder_type="collection")
            db.add_all([item, first, second])
            db.commit()
            self.user_id = user.id
            self.item_id = item.id
            self.first_binder_id = first.id
            self.second_binder_id = second.id

    def tearDown(self):
        self.engine.dispose()
        with self.admin_engine.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
        self.admin_engine.dispose()

    def _bulk_add(self, binder_id, quantity, start):
        start.wait(timeout=5)
        with self.Session() as db:
            return bulk_add_binder_entries(
                binder_id,
                BinderBulkAddRequest(items=[
                    {"collection_item_id": self.item_id, "quantity": quantity},
                ]),
                current_user=db.get(User, self.user_id),
                db=db,
            )

    def test_concurrent_bulk_adds_do_not_over_allocate_one_copy(self):
        start = threading.Barrier(2)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(self._bulk_add, binder_id, 1, start)
                for binder_id in (self.first_binder_id, self.second_binder_id)
            ]
            results = [future.result(timeout=10) for future in futures]

        self.assertEqual(sorted((result.added, len(result.failed)) for result in results), [(0, 1), (1, 0)])
        failed = next(result.failed[0] for result in results if result.failed)
        self.assertEqual(failed.detail, "Only 0 unallocated copies remain for this collection item")
        with self.Session() as db:
            allocated = sum(
                entry.required_quantity
                for entry in db.query(BinderCard).filter(BinderCard.collection_item_id == self.item_id)
            )
            self.assertEqual(allocated, 1)

    def test_concurrent_increments_on_one_entry_keep_both_adds(self):
        with self.Session() as db:
            item = db.get(CollectionItem, self.item_id)
            item.quantity = 3
            db.commit()
        start = threading.Barrier(2)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(self._bulk_add, self.first_binder_id, 1, start)
                for _ in range(2)
            ]
            results = [future.result(timeout=10) for future in futures]

        self.assertEqual(
            sorted((result.added, result.updated, len(result.failed)) for result in results),
            [(0, 1, 0), (1, 0, 0)],
        )
        with self.Session() as db:
            entries = db.query(BinderCard).filter(BinderCard.collection_item_id == self.item_id).all()
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0].required_quantity, 2)


if __name__ == "__main__":
    unittest.main()
