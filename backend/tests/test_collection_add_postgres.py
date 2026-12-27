"""Opt-in checks for concurrent collection adds, which SQLite cannot exercise."""

import asyncio
import concurrent.futures
import io
import os
import threading
import unittest
import uuid

try:
    from fastapi import UploadFile

    from api.binders import import_binder_csv
    from api.collection import add_to_collection, import_collection_csv
    from database import SessionLocal, init_db
    from models import Binder, BinderCard, Card, CollectionItem, Set, User
    from schemas import CollectionItemCreate
    from services.binder_allocations import lock_user_card_allocations

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


POSTGRES_TEST_ENABLED = (
    DEPS_AVAILABLE
    and os.environ.get("COLLECTION_ADD_POSTGRES_TEST") == "1"
    and os.environ.get("DATABASE_URL", "").startswith("postgresql")
)


@unittest.skipUnless(POSTGRES_TEST_ENABLED, "requires an isolated PostgreSQL collection test database")
class CollectionAddPostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        init_db()

    def setUp(self):
        self.set_id = f"add{uuid.uuid4().hex[:12]}"
        self.card_id = f"{self.set_id}-1_en"
        with SessionLocal() as db:
            user = User(username=f"{self.set_id}-user", hashed_password="x", is_active=True)
            db.add_all([
                user,
                Set(id=f"{self.set_id}_en", tcg_set_id=self.set_id, name="Add Test", total=1, lang="en"),
                Card(
                    id=self.card_id, tcg_card_id=f"{self.set_id}-1", name="Add Test", set_id=self.set_id,
                    number="1", lang="en", variants_normal=True,
                ),
            ])
            db.commit()
            self.user_id = user.id

    def tearDown(self):
        with SessionLocal() as db:
            db.query(BinderCard).filter(BinderCard.card_id == self.card_id).delete()
            db.query(Binder).filter(Binder.user_id == self.user_id).delete()
            db.query(CollectionItem).filter(CollectionItem.user_id == self.user_id).delete()
            db.query(Card).filter(Card.id == self.card_id).delete()
            db.query(Set).filter(Set.id == f"{self.set_id}_en").delete()
            db.query(User).filter(User.id == self.user_id).delete()
            db.commit()

    def quantities(self):
        with SessionLocal() as db:
            return [row.quantity for row in db.query(CollectionItem).filter(CollectionItem.user_id == self.user_id)]

    def add_one(self, _index=None):
        with SessionLocal() as db:
            add_to_collection(
                CollectionItemCreate(card_id=self.card_id), current_user=db.get(User, self.user_id), db=db,
            )

    def test_simultaneous_adds_keep_every_copy_in_one_row(self):
        # The first add is part of the race, so this also covers two devices
        # each creating a row for a card the user does not own yet.
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(self.add_one, range(40)))
        self.assertEqual(self.quantities(), [40])

    def test_csv_import_waits_for_another_change_without_stalling_the_server(self):
        self.add_one()
        payload = (
            "set_code,number,quantity,condition,variant,lang,purchase_price\n"
            f"{self.set_id},1,3,NM,Normal,en,\n"
        ).encode()
        result = self.import_while_locked(import_collection_csv, payload)
        self.assertEqual((result.failed, result.errors), (0, []))
        self.assertEqual(self.quantities(), [4])

    def test_binder_import_waits_for_another_change_without_stalling_the_server(self):
        self.add_one()
        with SessionLocal() as db:
            binder = Binder(name="Import", user_id=self.user_id, binder_type="collection")
            db.add(binder)
            db.commit()
            binder_id = binder.id
        payload = f"set_code,number,required_quantity,lang\n{self.set_id},1,1,en\n".encode()
        result = self.import_while_locked(import_binder_csv, payload, binder_id=binder_id)
        self.assertEqual((result["added"], result["failed"], result["errors"]), (1, 0, []))

    def import_while_locked(self, handler, payload, **kwargs):
        holder = SessionLocal()
        lock_user_card_allocations(holder, self.user_id)
        # Runs outside the event loop, so a blocked loop fails the assertion
        # below instead of hanging the suite.
        released = threading.Event()

        def release():
            released.set()
            holder.rollback()

        safety = threading.Timer(5, release)
        safety.start()

        async def scenario():
            with SessionLocal() as db:
                task = asyncio.create_task(handler(
                    file=UploadFile(file=io.BytesIO(payload), filename="cards.csv"),
                    current_user=db.get(User, self.user_id), db=db, **kwargs,
                ))
                await asyncio.sleep(1)
                loop_was_free = not released.is_set()
                waited = not task.done()
                if loop_was_free:
                    safety.cancel()
                    release()
                return loop_was_free, waited, await task

        try:
            loop_was_free, waited, result = asyncio.run(scenario())
        finally:
            safety.cancel()
            holder.close()
        self.assertTrue(loop_was_free, "the import blocked the event loop while it waited")
        self.assertTrue(waited, "the import did not wait for the other change")
        return result


if __name__ == "__main__":
    unittest.main()
