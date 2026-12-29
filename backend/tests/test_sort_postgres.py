"""Opt-in PostgreSQL migration checks for sort new cards (run with BINDER_LAYOUTS_POSTGRES_TEST=1)."""
import os
import unittest
import uuid

try:
    from sqlalchemy import create_engine, inspect, text
    from sqlalchemy.orm import sessionmaker

    from database import Base, _run_migrations
    from models import Binder, BinderCard, BinderPlacement, Card, CollectionItem, User
    from services.binder_layout_schema import migrate_binder_layout_schema

    POSTGRES_DEPS = True
except ModuleNotFoundError:
    POSTGRES_DEPS = False

ENABLED = (
    POSTGRES_DEPS
    and os.getenv("BINDER_LAYOUTS_POSTGRES_TEST") == "1"
    and os.getenv("DATABASE_URL", "").startswith("postgresql")
)


@unittest.skipUnless(ENABLED, "requires an isolated PostgreSQL physical binder test database")
class SortPostgresMigrationTests(unittest.TestCase):
    def setUp(self):
        self.schema = "sort_cards_test_" + uuid.uuid4().hex
        self.admin_engine = create_engine(os.environ["DATABASE_URL"])
        with self.admin_engine.begin() as conn:
            conn.execute(text(f'CREATE SCHEMA "{self.schema}"'))
        self.engine = create_engine(
            os.environ["DATABASE_URL"],
            connect_args={"options": f"-csearch_path={self.schema}"},
        )
        Base.metadata.create_all(self.engine)

    def tearDown(self):
        self.engine.dispose()
        with self.admin_engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
        self.admin_engine.dispose()

    def test_legacy_postgres_schema_adds_columns_twice_and_keeps_marks_and_placements(self):
        with self.engine.begin() as conn:
            conn.execute(text("ALTER TABLE binders DROP COLUMN page_sections"))
            conn.execute(text("ALTER TABLE binders DROP COLUMN sort_protected"))
            conn.execute(text("ALTER TABLE scan_jobs DROP COLUMN sort_state"))
        self.assertNotIn("page_sections", {c["name"] for c in inspect(self.engine).get_columns("binders")})
        self.assertNotIn("sort_state", {c["name"] for c in inspect(self.engine).get_columns("scan_jobs")})
        migrate_binder_layout_schema(self.engine)
        with self.engine.connect() as conn:
            _run_migrations(conn)
        binder_columns = {c["name"] for c in inspect(self.engine).get_columns("binders")}
        self.assertIn("page_sections", binder_columns)
        self.assertIn("sort_protected", binder_columns)
        self.assertIn("sort_state", {c["name"] for c in inspect(self.engine).get_columns("scan_jobs")})
        Session = sessionmaker(bind=self.engine)
        db = Session()
        try:
            user = User(username="sort-pg-owner", hashed_password="x", is_active=True)
            card = Card(id="pg-sample-1_en", name="Placeholder", lang="en")
            db.add_all([user, card])
            db.flush()
            binder = Binder(
                name="Placeholder", user_id=user.id, binder_type="collection",
                layout_pages=2, layout_rows=3, layout_columns=3,
                page_sections={"1": "items"}, sort_protected=True,
            )
            item = CollectionItem(user_id=user.id, card_id=card.id, quantity=1, variant="Normal")
            db.add_all([binder, item])
            db.flush()
            entry = BinderCard(binder_id=binder.id, card_id=card.id, collection_item_id=item.id, required_quantity=1)
            db.add(entry)
            db.flush()
            db.add(BinderPlacement(
                id="55555555-5555-4555-8555-555555555555",
                binder_id=binder.id, binder_card_id=entry.id, page=1, slot=1,
            ))
            db.commit()
            binder_id = binder.id
            before = (
                db.get(Binder, binder_id).page_sections,
                db.get(Binder, binder_id).sort_protected,
                db.query(BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot).all(),
            )
        finally:
            db.close()
        migrate_binder_layout_schema(self.engine)
        with self.engine.connect() as conn:
            _run_migrations(conn)
        db = Session()
        try:
            after = (
                db.get(Binder, binder_id).page_sections,
                db.get(Binder, binder_id).sort_protected,
                db.query(BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot).all(),
            )
            self.assertEqual(after, before)
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
