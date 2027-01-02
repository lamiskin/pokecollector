"""Seeded end-to-end invariants for the card sorting workflow.

Each seed builds a random collection and binder world, drives the real sort
APIs through questions, planning, ticks, reloads and replans, and asserts the
same destination and conservation rules at every step. The Organise workflow
gets the same treatment through its own real endpoints.
"""
from __future__ import annotations

import copy
import datetime
import json
import os
import random
import tempfile
import unittest
import uuid
from collections import defaultdict
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event, func, text
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import router as scan_router
    from api.settings import router as settings_router
    from api.sort_cards import router as sort_router
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.binder_layout_schema import migrate_binder_layout_schema
    from services.sort_plan import order_plan_tasks

    INVARIANT_DEPS = True
except ModuleNotFoundError:
    INVARIANT_DEPS = False

# Fixed fast set in the normal suite; a large run uses SORT_INVARIANT_SEEDS.
FAST_SEEDS = int(os.environ.get("SORT_INVARIANT_SEEDS", "60"))
USE_POSTGRES = (
    os.environ.get("SORT_INVARIANTS_POSTGRES") == "1"
    and os.environ.get("DATABASE_URL", "").startswith(("postgresql://", "postgres://"))
)


def card_fields(card_id, name, **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Common",
        "variants_normal": True,
        "variants_reverse": False,
        "variants_holo": False,
        "variants_first_edition": False,
    }
    fields.update(overrides)
    return fields


def task_destination(task):
    to = task.get("to") if isinstance(task.get("to"), dict) else {}
    kind = to.get("kind")
    if kind == "pocket":
        return ("pocket", int(to["binder_id"]), int(to["page"]), int(to["slot"]))
    if kind in {"box", "not_placed", "hold"}:
        return (kind, int(to["binder_id"]))
    return (kind, to.get("binder_id"))


def _pocket_key_dict(location):
    if not isinstance(location, dict) or location.get("kind") != "pocket":
        return None
    try:
        return (
            int(location["binder_id"]),
            int(location["page"]),
            int(location["slot"]),
        )
    except (KeyError, TypeError, ValueError):
        return None


def displayed_destination(record, setup):
    """Where the preview/check screens say the card will go.

    Mirrors the fields the UI reads: a pocket place, a swap location, or a
    box with its reason. Staying records have no destination.
    """
    place = record.get("place") if isinstance(record.get("place"), dict) else None
    if place:
        if place.get("source") == "swap":
            location = place.get("location") if isinstance(place.get("location"), dict) else {}
            kind = location.get("kind")
            if kind == "pocket":
                return ("pocket", int(location["binder_id"]), int(location["page"]), int(location["slot"]))
            if kind in {"box", "not_placed", "hold"}:
                return (kind, int(location["binder_id"]))
            if kind == "none":
                return None
            return (kind, location.get("binder_id"))
        if place.get("binder_id") is not None and place.get("page") is not None:
            slot = place.get("slot")
            if slot is None:
                slots = place.get("slots") or []
                slot = slots[0] if slots else None
            return ("pocket", int(place["binder_id"]), int(place["page"]), int(slot))
    if record.get("box_reason"):
        binder_id = record.get("box_binder_id") or setup.get("boxBinderId")
        return ("box", int(binder_id))
    return None


def is_staying_record(record):
    if record.get("wanted") is True:
        return False
    if record.get("verdict") in {"keep", "same", "stay", "missing"}:
        return True
    if record.get("reason") in {"duplicate", "duplicate_owned", "duplicate_other"} and record.get("verdict") == "stay":
        return True
    if record.get("verdict") == "same":
        return True
    if record.get("verdict") == "keep_both" and record.get("question") == "keep_both":
        return False
    ordered = record.get("ordered") if isinstance(record.get("ordered"), dict) else {}
    if ordered.get("action") == "hold":
        return True
    return False


@unittest.skipUnless(INVARIANT_DEPS, "backend test dependencies are not installed")
class SortInvariantCases(unittest.TestCase):
    """Shared harness; the SQLite and PostgreSQL suites only pick the engine."""

    maxDiff = None

    # SQLite suite runs when USE_POSTGRES is false; PG suite inherits separately.
    requires_postgres = False

    def _engine_spec(self):
        if self.requires_postgres:
            return "postgres"
        return "sqlite"

    def setUp(self):
        if self.requires_postgres and not USE_POSTGRES:
            self.skipTest("requires an isolated PostgreSQL database and SORT_INVARIANTS_POSTGRES=1")
        if not self.requires_postgres and USE_POSTGRES:
            self.skipTest("set SORT_INVARIANTS_POSTGRES=1 for the PostgreSQL suite")
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "SCAN_UPLOAD_DIR": self.temp_dir.name,
            "SCAN_STRAIGHTEN": "off",
            "SCAN_TRACE_DIR": "",
            "SCAN_CORPUS_DIR": "",
        })
        self.env.start()
        self.schema = None
        if self._engine_spec() == "postgres":
            self.schema = "sort_inv_" + uuid.uuid4().hex
            self.admin_engine = create_engine(os.environ["DATABASE_URL"])
            with self.admin_engine.begin() as conn:
                conn.execute(text(f'CREATE SCHEMA "{self.schema}"'))
            self.engine = create_engine(
                os.environ["DATABASE_URL"],
                connect_args={"options": f"-csearch_path={self.schema}"},
            )
        else:
            self.engine = create_engine(
                "sqlite:///:memory:", connect_args={"check_same_thread": False},
                poolclass=StaticPool,
            )

            @event.listens_for(self.engine, "connect")
            def foreign_keys(conn, _record):
                conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(self.engine)
        if self._engine_spec() == "postgres":
            migrate_binder_layout_schema(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(
            username=f"inv-{uuid.uuid4().hex[:8]}", hashed_password="x",
            is_active=True, role="admin",
        )
        self.db.add(self.user)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.db.add_all([self.hold, self.box])
        self.db.flush()
        self.setup_value = {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": None, "condition": "NM", "room": 4,
            "special": {"enabled": True}, "character": True,
        }
        self._write_setup()
        self.app = FastAPI()
        self.app.include_router(sort_router, prefix="/api/sort")
        self.app.include_router(organise_router, prefix="/api/sort/organise")
        self.app.include_router(scan_router, prefix="/api/cards")
        self.app.include_router(settings_router, prefix="/api/settings")

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        self.app.dependency_overrides[get_db] = session
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(self.app)
        self._place_seq = 0
        self._card_seq = 0
        self.binder_seq = 0

    def tearDown(self):
        if getattr(self, "client", None) is not None:
            self.client.close()
        if getattr(self, "db", None) is not None:
            self.db.close()
        if getattr(self, "engine", None) is not None:
            self.engine.dispose()
        if getattr(self, "admin_engine", None) is not None:
            if self.schema:
                with self.admin_engine.begin() as conn:
                    conn.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
            self.admin_engine.dispose()
        if getattr(self, "env", None) is not None:
            self.env.stop()
        if getattr(self, "temp_dir", None) is not None:
            self.temp_dir.cleanup()

    def _write_setup(self):
        row = (
            self.db.query(UserSetting)
            .filter(UserSetting.user_id == self.user.id, UserSetting.key == "sort_cards_setup")
            .first()
        )
        value = json.dumps(self.setup_value)
        if row is None:
            self.db.add(UserSetting(
                user_id=self.user.id, key="sort_cards_setup", value=value,
            ))
        else:
            row.value = value
        self.db.commit()

    # ── world builders ───────────────────────────────────────────────────

    def add_card(self, name, **overrides):
        self._card_seq += 1
        card_id = overrides.pop(
            "id", f"inv-{self._card_seq}-{uuid.uuid4().hex[:6]}_en",
        )
        values = card_fields(card_id, name, **overrides)
        card = Card(**values)
        self.db.add(card)
        self.db.commit()
        return card

    def add_binder(self, name, pages=4, sections=None, protected=False, rows=3, cols=4):
        self.binder_seq += 1
        binder = Binder(
            name=name, user_id=self.user.id, binder_type="collection",
            layout_pages=pages, layout_rows=rows if pages else None,
            layout_columns=cols if pages else None,
            page_sections=dict(sections or {}),
            sort_protected=protected,
        )
        self.db.add(binder)
        self.db.commit()
        return binder

    def place_owned(self, card, binder=None, page=None, slot=None,
                    variant="Normal", condition="NM", quantity=None, slots=()):
        if quantity is None:
            quantity = max(len(slots), 1) if slots else 1
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry = None
        if binder is not None:
            entry = BinderCard(
                binder_id=binder.id, card_id=card.id,
                collection_item_id=item.id, required_quantity=quantity,
                added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
            )
            self.db.add(entry)
            self.db.flush()
            for placement_slot in (slots or ([slot] if slot is not None else [])):
                self._place_seq += 1
                self.db.add(BinderPlacement(
                    id=f"90000000-0000-4000-8000-{self._place_seq:012d}",
                    binder_id=binder.id, binder_card_id=entry.id,
                    page=page or 1, slot=placement_slot,
                ))
        self.db.commit()
        return item, entry

    def make_job(self, cards, captures=None):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=self.hold.id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, card in enumerate(cards):
            capture = (captures or {}).get(position, {"variant": "Normal", "condition": "NM"})
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status="done", byte_size=100,
                matches=[{"id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name}],
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults=capture,
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    # ── API wrappers ─────────────────────────────────────────────────────

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def choose(self, job, view, choices):
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": choices},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def file_pile(self, job, view):
        for item in view["items"]:
            if item["resolved"]:
                continue
            record = view["verdicts"][str(item["id"])]
            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item['id']}/resolve-and-add",
                json={
                    "card_id": record["card_id"],
                    "confirmed_card_id": record["tcg_card_id"],
                    "quantity": 1,
                    "condition": record["condition"],
                    "variant": record["variant"] or "Normal",
                    "printing_details": [],
                    "lang": record["lang"],
                    "binder_id": self.hold.id,
                    "review_group": "autoApproved",
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()
        return self.reload(job)

    def reload(self, job):
        response = self.client.get(f"/api/sort/jobs/{job.id}")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def plan(self, job, unit=None):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": unit} if unit else {},
        )

    def tick(self, job, task_id, on, rev, expect=200):
        response = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": rev},
        )
        self.assertEqual(response.status_code, expect, response.text)
        return response.json()

    # ── every offered decision is accepted and consistent ────────────────

    def _job_state_snapshot(self, job):
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        marks = {
            binder.id: copy.deepcopy(binder.page_sections)
            for binder in self.db.query(Binder).all()
        }
        return copy.deepcopy(row.sort_state), marks

    def _restore_job_state(self, job, snapshot):
        state, marks = snapshot
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        row.sort_state = copy.deepcopy(state)
        for binder in self.db.query(Binder).all():
            binder.page_sections = copy.deepcopy(marks.get(binder.id))
        self.db.commit()
        self.db.expire_all()

    def _offered_decisions_for(self, view, record):
        copies = record.get("copies") or []
        movable = [entry for entry in copies if entry.get("movable") is True]
        ordered = any(
            (entry.get("location") or {}).get("reason") == "ordered"
            for entry in copies
        )
        answer = (view.get("choices") or {}).get(str(record.get("item_id")), {})
        ordered_upgrade = (record.get("ordered") or {}).get("upgrade") is True
        if ordered_upgrade:
            options = [
                {"decision": "keep_both"}, {"decision": "keep"},
            ]
        else:
            can_swap = (
                len(movable) == 1
                or (len(movable) > 1 and bool(answer.get("copy_id")))
                or ordered
            )
            options = []
            if can_swap:
                options.append({"decision": "swap"})
            options.extend([{"decision": "keep_both"}, {"decision": "keep"}])
        if answer.get("copy_id"):
            for option in options:
                if option["decision"] == "swap":
                    option["copy_id"] = answer["copy_id"]
        return options

    def _audit_offered_decisions(self, seed, job, view):
        setup = self.setup_value
        for record in (view.get("verdicts") or {}).values():
            if record.get("reason") in {"duplicate", "duplicate_owned", "duplicate_other"}:
                continue
            if record.get("question") in {"finish", "duplicate"}:
                continue
            copies = record.get("copies") or []
            if not copies and record.get("verdict") not in {"swap", "keep", "same", "keep_both"}:
                continue
            for option in self._offered_decisions_for(view, record):
                snapshot = self._job_state_snapshot(job)
                try:
                    choice = {"decision": option["decision"]}
                    if option.get("copy_id"):
                        choice["copy_id"] = option["copy_id"]
                    response = self.client.put(
                        f"/api/sort/jobs/{job.id}/choices",
                        json={
                            "rev": view["rev"],
                            "choices": {str(record["item_id"]): choice},
                        },
                    )
                    self.assertEqual(
                        response.status_code, 200,
                        f"seed {seed}: offered decision {option} for item "
                        f"{record.get('item_id')} was rejected: {response.text}",
                    )
                    answered = response.json()
                    planned = self.plan(job)
                    self.assertEqual(
                        planned.status_code, 200,
                        f"seed {seed}: plan after offered decision {option} for item "
                        f"{record.get('item_id')} failed: {planned.text}",
                    )
                    plan_view = planned.json()
                    self._assert_preview_matches_plan_destinations(
                        seed, answered, plan_view, setup,
                    )
                    self.assert_plan_view_invariants(
                        seed, f"decision {option}", plan_view, setup,
                    )
                finally:
                    self._restore_job_state(job, snapshot)

    # ── deterministic question answering ─────────────────────────────────

    def settle_questions(self, job, view, rnd, seed):
        sections = ["fire", "grass", "water", "lightning", "colorless", "fighting", "darkness", "metal"]
        for _ in range(80):
            questions = [
                question for question in (view.get("questions") or [])
                if isinstance(question, dict) and question.get("blocking", True) is not False
            ]
            if not questions:
                return view
            question = questions.pop(0)
            qtype = question.get("type")
            item_id = str(question.get("item_id"))
            if qtype == "duplicate":
                answer = {"duplicate_winner": rnd.choice(question["options"])["item_id"]}
                choices = {item_id: answer}
            elif qtype == "spare":
                choices = {item_id: {"accept_spare": rnd.random() < 0.65}}
            elif qtype == "choose_copy":
                movable_options = [
                    option for option in question["options"] if option.get("movable", True)
                ]
                option = rnd.choice(question["options"])
                decisions = ["keep", "keep_both"]
                if movable_options:
                    decisions.append("swap")
                decision = rnd.choice(decisions)
                answer = {"decision": decision}
                if decision == "swap":
                    answer["copy_id"] = rnd.choice(movable_options)["copy_id"]
                choices = {item_id: answer}
            elif qtype in {"keep_both", "compare"}:
                record = (view.get("verdicts") or {}).get(item_id) or {}
                movable = any(copy_item.get("movable") for copy_item in (record.get("copies") or []))
                decisions = ["keep", "keep_both"]
                if movable:
                    decisions.append("swap")
                choices = {item_id: {"decision": rnd.choice(decisions)}}
            elif qtype == "finish":
                variants = [opt["variant"] for opt in (question.get("options") or [])]
                choices = {item_id: {"variant": rnd.choice(variants or ["Normal"])}}
            elif qtype == "holo":
                choices = {
                    str(entry): {"special": rnd.random() < 0.5}
                    for entry in (question.get("item_ids") or [question["item_id"]])
                }
            elif qtype in {"colour", "trainer_kind", "unknown"}:
                options = question.get("sections") or sections
                choices = {item_id: {"section": rnd.choice(options)}}
            elif qtype == "ordered_slot":
                row_ids = [
                    str(row.get("item_id")) for row in (question.get("rows") or [])
                    if row.get("item_id") is not None
                ] or [item_id]
                choices = {
                    key: {"ordered_action": rnd.choice(["hold", "after", "skip"])}
                    for key in row_ids
                }
            else:
                self.fail(f"seed {seed}: unexpected sort question {question}")
            view = self.choose(job, view, choices)
        self.fail(f"seed {seed}: sort questions did not settle")

    # ── snapshots and physical invariants ────────────────────────────────

    def physical_snapshot(self):
        self.db.expire_all()
        items = sorted(
            (row.id, row.card_id, row.quantity, row.variant, row.condition, row.lang)
            for row in self.db.query(CollectionItem).filter(CollectionItem.user_id == self.user.id).all()
        )
        entries = sorted(
            (row.id, row.binder_id, row.card_id, row.collection_item_id,
             row.required_quantity, row.required_variant, str(row.added_at))
            for row in self.db.query(BinderCard).order_by(BinderCard.id).all()
        )
        placements = sorted(
            (row.id, row.binder_id, row.binder_card_id, row.page, row.slot)
            for row in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all()
        )
        wishes = sorted(
            (row.id, row.binder_id, row.page, row.slot, str(row.card_id),
             str(row.dex_id), str(row.rule))
            for row in self.db.query(BinderWish).order_by(BinderWish.id).all()
        )
        totals = (
            sum(int(row[2] or 0) for row in items),
            sum(int(row[4] or 0) for row in entries),
        )
        return {
            "items": items, "entries": entries,
            "placements": placements, "wishes": wishes,
            "collections_total": totals[0], "allocated_total": totals[1],
        }

    def _assert_no_duplicate_pockets(self, seed, stage):
        self.db.expire_all()
        duplicates = (
            self.db.query(
                BinderPlacement.binder_id, BinderPlacement.page,
                BinderPlacement.slot, func.count(BinderPlacement.id),
            )
            .group_by(BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot)
            .having(func.count(BinderPlacement.id) > 1)
            .all()
        )
        self.assertEqual(duplicates, [], f"seed {seed} {stage}: duplicate pocket placements")
        orphans = (
            self.db.query(BinderPlacement.id)
            .join(BinderCard, BinderCard.id == BinderPlacement.binder_card_id)
            .filter(BinderPlacement.binder_id != BinderCard.binder_id)
            .all()
        )
        self.assertEqual(orphans, [], f"seed {seed} {stage}: placement in wrong binder")

    def _assert_physical_conserved(self, seed, stage, before, after):
        self.assertEqual(
            after["collections_total"], before["collections_total"],
            f"seed {seed} {stage}: collection quantity changed",
        )
        self.assertEqual(
            after["allocated_total"], before["allocated_total"],
            f"seed {seed} {stage}: allocated quantity changed",
        )
        self._assert_no_duplicate_pockets(seed, stage)

    def _assert_answer_change_kept_allocations(self, seed, before, after):
        """An answer change may update the filed copy's finish, not move cards."""
        self.assertEqual(
            after["collections_total"], before["collections_total"],
            f"seed {seed}: changing an answer changed the owned quantity",
        )
        self.assertEqual(
            after["allocated_total"], before["allocated_total"],
            f"seed {seed}: changing an answer changed the allocated quantity",
        )
        self.assertEqual(
            after["placements"], before["placements"],
            f"seed {seed}: changing an answer moved a placed card",
        )
        self.assertEqual(
            after["wishes"], before["wishes"],
            f"seed {seed}: changing an answer changed a pocket wish",
        )

        def per_binder(snapshot):
            totals = defaultdict(int)
            for row in snapshot["entries"]:
                totals[row[1]] += int(row[4] or 0)
            return dict(totals)

        self.assertEqual(
            per_binder(after), per_binder(before),
            f"seed {seed}: changing an answer moved a card to another binder",
        )
        self._assert_no_duplicate_pockets(seed, "answer change")

    def _assert_snapshots_equal(self, seed, label, before, after):
        self.assertEqual(
            after, before,
            f"seed {seed}: {label} did not restore the starting state",
        )

    def _collection_item_id_for_scan_item(self, scan_item_id):
        self.db.expire_all()
        item = self.db.get(ScanJobItem, int(scan_item_id))
        if item is None:
            return None
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        undo = outcome.get("undo") if isinstance(outcome.get("undo"), dict) else {}
        collection = undo.get("collection") if isinstance(undo.get("collection"), dict) else {}
        return collection.get("item_id")

    def _task_item_id(self, task):
        if task.get("kind") == "move":
            copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
            return copy_snapshot.get("item_id")
        if task.get("item_id") is not None:
            return self._collection_item_id_for_scan_item(task["item_id"])
        copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
        return copy_snapshot.get("item_id")

    def _copy_id_for_item(self, item_id):
        self.db.expire_all()
        rows = self.db.query(BinderCard).filter(
            BinderCard.collection_item_id == item_id,
        ).order_by(BinderCard.id).all()
        for row in rows:
            placement = self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_card_id == row.id,
            ).order_by(BinderPlacement.id).first()
            if placement is not None:
                return f"placement:{placement.id}"
        if rows:
            return f"binder-card:{rows[0].id}:unplaced:1"
        return None

    def _unplaced_count(self, binder_id, item_id):
        self.db.expire_all()
        rows = (
            self.db.query(BinderCard)
            .filter(
                BinderCard.binder_id == int(binder_id),
                BinderCard.collection_item_id == int(item_id),
            )
            .all()
        )
        if not rows:
            return 0
        placed = (
            self.db.query(func.count(BinderPlacement.id))
            .filter(BinderPlacement.binder_card_id.in_([row.id for row in rows]))
            .scalar()
            or 0
        )
        return sum(int(row.required_quantity or 0) for row in rows) - int(placed)

    def _binder_allocated_count(self, binder_id, item_id):
        self.db.expire_all()
        rows = (
            self.db.query(BinderCard)
            .filter(
                BinderCard.binder_id == int(binder_id),
                BinderCard.collection_item_id == int(item_id),
            )
            .all()
        )
        return sum(int(row.required_quantity or 0) for row in rows)

    def _assert_no_wish_on_occupied_pocket(self, seed, stage):
        self.db.expire_all()
        occupied = (
            self.db.query(BinderWish.id)
            .join(
                BinderPlacement,
                (BinderPlacement.binder_id == BinderWish.binder_id)
                & (BinderPlacement.page == BinderWish.page)
                & (BinderPlacement.slot == BinderWish.slot),
            )
            .all()
        )
        self.assertEqual(occupied, [], f"seed {seed} {stage}: wish shares a pocket with a card")

    def _wish_rows(self):
        self.db.expire_all()
        return {
            row.id: {
                "id": row.id, "binder_id": row.binder_id, "page": row.page,
                "slot": row.slot, "card_id": row.card_id, "dex_id": row.dex_id,
                "rule": row.rule,
            }
            for row in self.db.query(BinderWish).all()
        }

    def _assert_wish_ops(self, seed, stage, task, tick_record):
        created = tick_record.get("created_wishes") or []
        dropped = tick_record.get("dropped_wishes") or []
        target = task.get("to") if isinstance(task.get("to"), dict) else {}
        if task.get("kind") == "box" or target.get("kind") != "pocket":
            self.assertEqual(created, [], f"seed {seed} {stage}: non-pocket task created a wish")
            self.assertEqual(dropped, [], f"seed {seed} {stage}: non-pocket task dropped a wish")
        unit = task.get("unit") if isinstance(task.get("unit"), dict) else {}
        member_slots = unit.get("member_slots") if isinstance(unit.get("member_slots"), dict) else {}
        present = {str(key) for key in (unit.get("present_members") or [])}
        slot_to_member = {int(slot): str(key) for key, slot in member_slots.items()}
        for wish in created:
            self.db.expire_all()
            row = self.db.get(BinderWish, wish.get("id"))
            self.assertIsNotNone(row, f"seed {seed} {stage}: created wish missing")
            self.assertEqual(wish.get("binder_id"), (task.get("to") or {}).get("binder_id"))
            self.assertEqual(wish.get("page"), (task.get("to") or {}).get("page"))
            member = slot_to_member.get(int(wish.get("slot"))) if wish.get("slot") is not None else None
            self.assertIsNotNone(member, f"seed {seed} {stage}: wish is not in a reserved member pocket")
            self.assertNotIn(member, present, f"seed {seed} {stage}: wish created for a present member")
            placement = (
                self.db.query(BinderPlacement)
                .filter(
                    BinderPlacement.binder_id == int(wish["binder_id"]),
                    BinderPlacement.page == int(wish["page"]),
                    BinderPlacement.slot == int(wish["slot"]),
                )
                .first()
            )
            self.assertIsNone(placement, f"seed {seed} {stage}: created wish pocket is occupied")
        for wish in dropped:
            self.db.expire_all()
            self.assertIsNone(
                self.db.get(BinderWish, wish.get("id")),
                f"seed {seed} {stage}: dropped wish still exists",
            )
            target = task.get("to") or {}
            if target.get("kind") == "pocket":
                self.assertEqual(
                    (wish.get("binder_id"), wish.get("page"), wish.get("slot")),
                    (target.get("binder_id"), target.get("page"), target.get("slot")),
                    f"seed {seed} {stage}: dropped wish was not in the target pocket",
                )
        self._assert_no_wish_on_occupied_pocket(seed, stage)

    def _wanted_identity(self, wish):
        def number(value):
            try:
                return int(value)
            except (TypeError, ValueError):
                return None
        card_id = wish.get("card_id")
        return (
            number(wish.get("binder_id")),
            number(wish.get("page")),
            number(wish.get("slot")),
            str(card_id) if card_id is not None else None,
            number(wish.get("dex_id")),
        )

    def _planned_wish_identities(self, tasks):
        identities = []
        for task in tasks or []:
            for wish in task.get("planned_wishes") or []:
                if isinstance(wish, dict):
                    identities.append(self._wanted_identity(wish))
        return sorted(identities, key=str)

    def _assert_wanted_plan_matches_created(self, seed, planned, created):
        def identities(items):
            found = []
            for item in items or []:
                if isinstance(item, tuple):
                    found.append(item)
                elif isinstance(item, dict):
                    found.append(self._wanted_identity(item))
            return sorted(set(found), key=str)
        planned_ids = identities(planned)
        created_ids = identities(created)
        self.assertEqual(
            planned_ids, created_ids,
            f"seed {seed}: shown wanted pockets {planned_ids} differ from "
            f"created wishes {created_ids}",
        )

    def _assert_actual_task_destination(self, seed, task, before_unplaced):
        destination = task_destination(task)
        self.db.expire_all()
        if destination[0] == "pocket":
            _, binder_id, page, slot = destination
            placement = (
                self.db.query(BinderPlacement)
                .filter(
                    BinderPlacement.binder_id == int(binder_id),
                    BinderPlacement.page == int(page),
                    BinderPlacement.slot == int(slot),
                )
                .one_or_none()
            )
            self.assertIsNotNone(
                placement, f"seed {seed}: no card at planned pocket {destination} for {task['id']}",
            )
            entry = self.db.get(BinderCard, placement.binder_card_id)
            self.assertEqual(
                entry.card_id, task.get("card_id"),
                f"seed {seed}: wrong card at planned pocket {destination} for {task['id']}",
            )
            if task.get("kind") == "swap" and task.get("item_id") is None:
                card_snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
                self.assertEqual(
                    entry.collection_item_id, card_snapshot.get("item_id"),
                    f"seed {seed}: wrong incoming copy at planned pocket for {task['id']}",
                )
            return
        if task.get("kind") == "swap" and task.get("item_id") is None:
            old_to = task.get("old_to") if isinstance(task.get("old_to"), dict) else {}
            old_binder = old_to.get("binder_id")
            old_item = self._task_item_id(task)
            if old_binder is not None and old_item is not None:
                after = self._unplaced_count(old_binder, old_item)
                before = before_unplaced.get((task["id"], old_binder), 0)
                self.assertGreaterEqual(
                    after, before + 1,
                    f"seed {seed}: swap task {task['id']} did not send the old copy to {old_to}",
                )
        if destination[0] in {"box", "not_placed", "hold"}:
            target_binder = destination[1]
            item_id = self._task_item_id(task)
            self.assertIsNotNone(item_id, f"seed {seed}: task has no copy item")
            after = self._unplaced_count(target_binder, item_id)
            before = before_unplaced.get((task["id"], target_binder), 0)
            self.assertGreaterEqual(
                after, before + 1,
                f"seed {seed}: task {task['id']} did not arrive in {destination}",
            )
            return
        self.fail(f"seed {seed}: unsupported task destination {destination}")

    # ── destination and order invariants ─────────────────────────────────

    def _assert_after_dependencies(self, seed, stage, tasks):
        task_ids = {str(task.get("id")) for task in tasks}
        source_tasks = defaultdict(list)
        for task in tasks:
            key = _pocket_key_dict(task.get("from"))
            if key is not None:
                source_tasks[key].append(str(task.get("id")))
        for task in tasks:
            raw_after = task.get("after")
            if isinstance(raw_after, list):
                actual = sorted(str(value) for value in raw_after)
            elif isinstance(raw_after, str) and raw_after:
                actual = [raw_after]
            else:
                actual = []
            for dependency in actual:
                self.assertIn(
                    dependency, task_ids,
                    f"seed {seed} {stage}: task {task.get('id')} waits for an unknown task {dependency}",
                )
            target = _pocket_key_dict(task.get("to"))
            expected = []
            if target is not None:
                expected = sorted({
                    source_id for source_id in source_tasks.get(target, [])
                    if source_id != str(task.get("id"))
                })
            self.assertEqual(
                actual, expected,
                f"seed {seed} {stage}: task {task.get('id')} after={actual} should be {expected}",
            )

    def _assert_spare_answers_honored(self, seed, stage, view):
        choices = view.get("choices") if isinstance(view.get("choices"), dict) else {}
        places = view.get("places") if isinstance(view.get("places"), dict) else {}
        tasks = [
            task for task in ((view.get("plan") or {}).get("tasks") or [])
            if isinstance(task, dict)
        ]
        tasks_by_item = defaultdict(list)
        for task in tasks:
            if task.get("item_id") is not None:
                tasks_by_item[str(task.get("item_id"))].append(task)
        for record in (view.get("verdicts") or {}).values():
            if not isinstance(record, dict):
                continue
            choice = choices.get(str(record.get("item_id")))
            if not isinstance(choice, dict) or choice.get("accept_spare") is not True:
                continue
            if record.get("reason") in {"duplicate", "duplicate_owned", "duplicate_other"}:
                continue
            if record.get("box_reason") not in {"full", "declined"}:
                continue
            unit_result = places.get(record.get("unit_key")) or {}
            if unit_result.get("duplicate_spare") or unit_result.get("lone"):
                continue
            if record.get("box_reason") == "declined":
                self.fail(
                    f"seed {seed} {stage}: accepted spare answer {choice} was declined for "
                    f"item {record.get('item_id')}",
                )
            if unit_result.get("full") and unit_result.get("spare"):
                tasks_for_item = tasks_by_item.get(str(record.get("item_id"))) or []
                if any(task.get("kind") == "box" for task in tasks_for_item) or not tasks_for_item:
                    self.fail(
                        f"seed {seed} {stage}: accepted spare answer was not used for "
                        f"item {record.get('item_id')}: {tasks_for_item}",
                    )

    def _assert_task_order(self, seed, tasks):
        ordered_ids = [str(task.get("id")) for task in order_plan_tasks(copy.deepcopy(tasks))]
        self.assertEqual(
            [str(task.get("id")) for task in tasks], ordered_ids,
            f"seed {seed}: plan tasks are not in production order",
        )
        keys = []
        for task in tasks:
            if task.get("kind") in {"move", "swap"}:
                continue
            to = task.get("to") or {}
            keys.append((
                int(to.get("binder_id") or 10**9),
                int(to.get("page") or 0),
                int(to.get("slot") or 0),
                str(task.get("id")),
            ))
        self.assertEqual(keys, sorted(keys), f"seed {seed}: non-move tasks out of binder/page/pocket order")

    def assert_scan_order(self, seed, view):
        positions = [item.get("position") for item in view.get("items") or []]
        self.assertEqual(
            positions, sorted(positions),
            f"seed {seed}: scan items are not in scan position order",
        )
        by_id = {str(item["id"]): item for item in view.get("items") or []}
        for question in view.get("questions") or []:
            item_ids = question.get("item_ids") or [question.get("item_id")]
            for entry in item_ids:
                self.assertIn(str(entry), by_id, f"seed {seed}: question names an unknown item")
            self.assertEqual(
                len(item_ids), len(set(item_ids)),
                f"seed {seed}: question repeats an item",
            )
        # Pile screens show cards top-of-pile first (reverse scan order);
        # that rendering order is asserted by the shared frontend sorting tests.

    def _assert_duplicate_question_invariants(self, seed, stage, view):
        questions = [
            question for question in (view.get("questions") or [])
            if isinstance(question, dict) and question.get("type") == "duplicate"
        ]
        if not questions:
            return
        records = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
        choices = view.get("choices") if isinstance(view.get("choices"), dict) else {}
        for question in questions:
            options = question.get("options") if isinstance(question.get("options"), list) else []
            self.assertGreaterEqual(
                len(options), 2,
                f"seed {seed} {stage}: duplicate question has one option: {question}",
            )
            option_ids = []
            option_by_item = {}
            same_key = {}
            for option in options:
                item_ids = option.get("item_ids") if isinstance(option.get("item_ids"), list) else [option.get("item_id")]
                self.assertTrue(item_ids, f"seed {seed} {stage}: option has no items")
                option_ids.extend(item_ids)
                key = (
                    str(option.get("card_id") or ""),
                    str(option.get("variant") or "Normal"),
                    str(option.get("condition") or "NM"),
                )
                for item_id in item_ids:
                    option_by_item[item_id] = option
                    same_key[item_id] = key
            self.assertEqual(
                len(option_ids), len(set(option_ids)),
                f"seed {seed} {stage}: duplicate option items repeat",
            )
            self.assertEqual(
                sorted(option_ids), sorted(question.get("item_ids") or []),
                f"seed {seed} {stage}: duplicate options do not cover every item",
            )
            winner_id = None
            for item_id in question.get("item_ids") or []:
                choice = choices.get(str(item_id))
                winner = choice.get("duplicate_winner") if isinstance(choice, dict) else None
                if winner in option_ids:
                    winner_id = winner
            if question.get("blocking"):
                self.assertIsNone(
                    winner_id,
                    f"seed {seed} {stage}: blocking duplicate question already has a winner",
                )
                self.assertIsNone(
                    question.get("recommended_item_id"),
                    f"seed {seed} {stage}: blocking duplicate question recommends an option",
                )
                continue
            recommended = question.get("recommended_item_id")
            if recommended is not None:
                self.assertIn(
                    recommended, option_ids,
                    f"seed {seed} {stage}: recommended duplicate option is not listed",
                )
            if winner_id is None:
                self.assertIsNotNone(
                    recommended,
                    f"seed {seed} {stage}: non-blocking duplicate question has no recommended option",
                )
                winner_id = recommended
            if winner_id is None:
                continue
            winner_record = records.get(str(winner_id)) if isinstance(records, dict) else None
            if not isinstance(winner_record, dict):
                continue
            for item_id in question.get("item_ids") or []:
                if item_id == winner_id:
                    continue
                loser = records.get(str(item_id))
                if not isinstance(loser, dict):
                    continue
                expected_reason = (
                    "duplicate" if same_key.get(item_id) == same_key.get(winner_id)
                    else "duplicate_other"
                )
                self.assertEqual(
                    (loser.get("verdict"), loser.get("reason")),
                    ("stay", expected_reason),
                    f"seed {seed} {stage}: loser {item_id} is not labelled {expected_reason}",
                )

    def _assert_wanted_tasks_consistent(self, seed, stage, view):
        tasks = [
            task for task in ((view.get("plan") or {}).get("tasks") or [])
            if isinstance(task, dict)
        ]
        verdicts = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
        self.db.expire_all()
        binder_rows = {int(row.id): row for row in self.db.query(Binder).all()}
        wanted_task_items = set()
        for task in tasks:
            if task.get("wanted") is not True:
                continue
            to = task.get("to") if isinstance(task.get("to"), dict) else {}
            self.assertEqual(
                to.get("kind"), "pocket",
                f"seed {seed} {stage}: wanted task {task.get('id')} does not target a pocket",
            )
            binder = binder_rows.get(int(to.get("binder_id")))
            self.assertIsNotNone(binder, f"seed {seed} {stage}: wanted task binder missing")
            self.assertIsNot(binder.show_wishes is False, True,
                             f"seed {seed} {stage}: wanted task targets a hidden-wishes binder")
            marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
            mark = marks.get(str(to.get("page")))
            if mark is None:
                mark = marks.get(to.get("page"))
            self.assertNotEqual(
                mark, "ordered",
                f"seed {seed} {stage}: wanted task targets an ordered page",
            )
            if task.get("item_id") is not None:
                record = verdicts.get(str(task.get("item_id")))
                self.assertIsInstance(
                    record, dict,
                    f"seed {seed} {stage}: wanted task {task.get('id')} has no record",
                )
                self.assertIs(
                    record.get("wanted"), True,
                    f"seed {seed} {stage}: wanted task {task.get('id')} record is not marked wanted",
                )
                wanted_task_items.add(str(task.get("item_id")))
        for key, record in verdicts.items():
            if isinstance(record, dict) and record.get("wanted") is True:
                self.assertIn(
                    str(record.get("item_id")), wanted_task_items,
                    f"seed {seed} {stage}: wanted record {key} has no wanted task",
                )

    def assert_plan_view_invariants(self, seed, stage, view, setup):
        self._assert_duplicate_question_invariants(seed, stage, view)
        self._assert_wanted_tasks_consistent(seed, stage, view)
        plan = view.get("plan") if isinstance(view.get("plan"), dict) else {}
        tasks = plan.get("tasks") if isinstance(plan.get("tasks"), list) else []
        self._assert_task_order(seed, tasks)
        self._assert_after_dependencies(seed, stage, tasks)
        self._assert_spare_answers_honored(seed, stage, view)
        if view.get("plan") is not None:
            for key, record in (view.get("verdicts") or {}).items():
                if isinstance(record, dict) and record.get("question"):
                    self.fail(
                        f"seed {seed} {stage}: plan has unresolved question "
                        f"{record.get('question')} for item {key}: {record}",
                    )
        tasks_by_item = defaultdict(list)
        for task in tasks:
            if task.get("item_id") is not None:
                tasks_by_item[str(task.get("item_id"))].append(task)
        pocket_targets = defaultdict(list)
        self.db.expire_all()
        protected_ids = {
            int(row.id) for row in self.db.query(Binder).filter(Binder.sort_protected.is_(True)).all()
        }
        for task in tasks:
            destination = task_destination(task)
            if destination[0] == "pocket":
                pocket_targets[destination].append(task)
            if task.get("kind") == "move":
                source = task.get("from") if isinstance(task.get("from"), dict) else {}
                self.assertNotIn(
                    source.get("binder_id"), protected_ids,
                    f"seed {seed} {stage}: move touches a protected binder",
                )
                self.assertNotEqual(
                    source.get("reason"), "ordered",
                    f"seed {seed} {stage}: move touches an ordered pocket",
                )
            if task.get("kind") == "swap":
                copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                location = copy_snapshot.get("location") if isinstance(copy_snapshot.get("location"), dict) else {}
                self.assertNotIn(
                    location.get("binder_id"), protected_ids,
                    f"seed {seed} {stage}: swap touches a protected binder",
                )
                if location.get("reason") == "ordered":
                    ordered_meta = task.get("ordered") if isinstance(task.get("ordered"), dict) else {}
                    self.assertIs(
                        ordered_meta.get("upgrade"), True,
                        f"seed {seed} {stage}: swap touches an ordered pocket without an upgrade task",
                    )
        for destination, group in pocket_targets.items():
            self.assertEqual(
                len(group), 1,
                f"seed {seed} {stage}: two tasks place into one pocket {destination}: {group}",
            )

        def _card_identity(task, *, old_side=False):
            kind = task.get("kind")
            if kind == "swap" and old_side:
                snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                return ("copy", str(snapshot.get("copy_id") or snapshot.get("item_id") or ""))
            if kind == "move":
                snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                return ("copy", str(snapshot.get("copy_id") or snapshot.get("item_id") or ""))
            if kind == "swap":
                snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
                return ("new", str(task.get("item_id") or snapshot.get("item_id") or snapshot.get("card_id") or ""))
            if kind in {"put", "box"}:
                snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
                return ("new", str(task.get("item_id") or snapshot.get("item_id") or snapshot.get("card_id") or ""))
            return None

        into_pocket = defaultdict(list)
        out_of_pocket = defaultdict(list)
        for task in tasks:
            kind = task.get("kind")
            to = task.get("to") if isinstance(task.get("to"), dict) else {}
            source = task.get("from") if isinstance(task.get("from"), dict) else {}
            to_key = _pocket_key_dict(to)
            from_key = _pocket_key_dict(source)
            if kind in {"move", "put", "swap"} and to_key is not None:
                identity = _card_identity(task)
                if identity is not None:
                    into_pocket[(identity, to_key)].append(str(task.get("id")))
            if kind in {"move", "swap"} and from_key is not None:
                identity = _card_identity(task, old_side=True)
                if identity is not None:
                    out_of_pocket[(identity, from_key)].append(str(task.get("id")))
        for (identity, pocket), entering in into_pocket.items():
            leaving = out_of_pocket.get((identity, pocket))
            if not leaving:
                continue
            if any(
                in_id != out_id
                for in_id in entering
                for out_id in leaving
            ):
                self.fail(
                    f"seed {seed} {stage}: card {identity} is moved into pocket {pocket} "
                    f"only to be moved out again ({entering} -> {leaving})"
                )
        moved_items = set()
        for item_key, record in (view.get("verdicts") or {}).items():
            if record.get("question"):
                continue
            record_tasks = tasks_by_item.get(str(record.get("item_id"))) or []
            displayed = displayed_destination(record, setup)
            if len(record_tasks) > 1:
                self.fail(f"seed {seed} {stage}: record {item_key} has {len(record_tasks)} tasks: {record_tasks}")
            if record_tasks:
                task = record_tasks[0]
                if not (
                    record.get("wanted") is True
                    and record.get("verdict") in {"keep", "same", "stay"}
                    and task.get("wanted") is True
                ):
                    self.assertNotIn(
                        record.get("verdict"), {"keep", "same", "stay", "missing"},
                        f"seed {seed} {stage}: staying record {item_key} has a task {task}",
                    )
                self.assertIsNone(
                    record.get("box_reason") if task.get("kind") == "put" else None,
                    f"seed {seed} {stage}: put record {item_key} has box reason",
                )
                planned = task_destination(task)
                self.assertEqual(
                    displayed, planned,
                    f"seed {seed} {stage}: shown {displayed} != planned {planned} for {item_key} {record} vs {task}",
                )
                if task.get("kind") == "box" or (planned and planned[0] == "box"):
                    self.assertEqual(
                        record.get("box_reason"), task.get("reason"),
                        f"seed {seed} {stage}: box reason differs for {item_key}",
                    )
                moved_items.add(item_key)
            else:
                ordered = record.get("ordered") if isinstance(record.get("ordered"), dict) else {}
                if record.get("verdict") in {"new", "swap", "keep_both"} and ordered.get("action") != "hold":
                    self.fail(
                        f"seed {seed} {stage}: moving record {item_key} has no task: {record}",
                    )
                self.assertIsNone(
                    displayed,
                    f"seed {seed} {stage}: staying record {item_key} shows destination {displayed}",
                )
        for item_key in tasks_by_item:
            record = (view.get("verdicts") or {}).get(str(item_key))
            self.assertIsNotNone(record, f"seed {seed} {stage}: task item {item_key} has no verdict record")
        return moved_items

    def _record_destinations(self, view, setup):
        return {
            str(record.get("item_id")): displayed_destination(record, setup)
            for record in (view.get("verdicts") or {}).values()
        }

    def _assert_preview_matches_plan_destinations(self, seed, before_plan, plan_view, setup):
        preview = self._record_destinations(before_plan, setup)
        planned = self._record_destinations(plan_view, setup)
        self.assertEqual(
            preview, planned,
            f"seed {seed}: preview destinations differ from frozen plan view",
        )

    def _tick_all_with_invariants(self, seed, job, plan_view, setup):
        current = plan_view
        tasks = list(plan_view["plan"]["tasks"])
        planned_wishes = self._planned_wish_identities(tasks)
        created_wishes = []
        before_all = self.physical_snapshot()
        before_plan_snapshot = before_all
        for task in tasks:
            before = self.physical_snapshot()
            before_unplaced = {}
            if task_destination(task)[0] in {"box", "not_placed", "hold"}:
                item_id = self._task_item_id(task)
                if item_id is not None:
                    before_unplaced[(task["id"], task_destination(task)[1])] = (
                        self._unplaced_count(task_destination(task)[1], item_id)
                    )
            source_copy_item = None
            source_binder = None
            source_slot = None
            before_source_allocated = None
            if task.get("kind") == "move":
                copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                source_copy_item = copy_snapshot.get("item_id")
                source = task.get("from") if isinstance(task.get("from"), dict) else {}
                if source.get("kind") == "box" and source_copy_item is not None:
                    source_binder = int(source.get("binder_id"))
                    before_source_allocated = self._binder_allocated_count(
                        source_binder, source_copy_item,
                    )
                elif source.get("kind") == "pocket":
                    source_slot = (
                        int(source["binder_id"]), int(source["page"]), int(source["slot"]),
                    )
            tick_view = self.tick(job, task["id"], True, current["rev"])
            tick_record = (tick_view.get("ticks") or {}).get(task["id"]) or {}
            created_wishes.extend(tick_record.get("created_wishes") or [])
            self._assert_wish_ops(seed, f"tick {task['id']}", task, tick_record)
            if before_source_allocated is not None:
                after_source = self._binder_allocated_count(source_binder, source_copy_item)
                self.assertLess(
                    after_source, before_source_allocated,
                    f"seed {seed} tick {task['id']}: card did not leave the Singles box",
                )
            if source_slot is not None:
                destination = task_destination(task)
                if destination != ("pocket", *source_slot):
                    placement = (
                        self.db.query(BinderPlacement)
                        .filter(
                            BinderPlacement.binder_id == source_slot[0],
                            BinderPlacement.page == source_slot[1],
                            BinderPlacement.slot == source_slot[2],
                        )
                        .first()
                    )
                    self.assertIsNone(
                        placement,
                        f"seed {seed} tick {task['id']}: old pocket was not freed",
                    )
            current = tick_view
            after = self.physical_snapshot()
            self._assert_physical_conserved(seed, f"tick {task['id']}", before, after)
            self._assert_actual_task_destination(seed, task, before_unplaced)
            self.db.expire_all()
            # Saved frozen view and a fresh reload keep the same destinations.
            loaded = self.reload(job)
            self.assert_plan_view_invariants(seed, f"after tick {task['id']}", loaded, setup)
            self.assertEqual(
                self._record_destinations(loaded, setup),
                self._record_destinations(plan_view, setup),
                f"seed {seed}: reloaded destinations drifted after ticking {task['id']}",
            )
        after_all = self.physical_snapshot()
        self._assert_physical_conserved(seed, "all ticks", before_all, after_all)
        self._assert_wanted_plan_matches_created(seed, planned_wishes, created_wishes)
        current = self.reload(job)
        self.assert_plan_view_invariants(seed, "all ticks reload", current, setup)
        return current, before_plan_snapshot

    def _untick_all_and_restore(self, seed, job, current, before_plan_snapshot):
        tasks = list(current["plan"]["tasks"])
        for task in reversed(tasks):
            before = self.physical_snapshot()
            current = self.tick(job, task["id"], False, current["rev"])
            after = self.physical_snapshot()
            self._assert_physical_conserved(seed, f"untick {task['id']}", before, after)
            loaded = self.reload(job)
            self.assert_plan_view_invariants(seed, f"after untick {task['id']}", loaded,
                                             self._setup_from_view())
        after_untick = self.physical_snapshot()
        self._assert_snapshots_equal(
            seed, "unticking everything", before_plan_snapshot, after_untick,
        )

    def _setup_from_view(self):
        return self.setup_value

    def _plan_and_check(self, seed, job, view, setup, allow_replan=False, rnd=None):
        before_plan = view
        response = self.plan(job)
        self.assertEqual(response.status_code, 200, f"seed {seed}: {response.text}")
        plan_view = response.json()
        self._assert_preview_matches_plan_destinations(seed, before_plan, plan_view, setup)
        self.assert_plan_view_invariants(seed, "after plan", plan_view, setup)
        self._assert_no_duplicate_pockets(seed, "plan")
        if allow_replan and rnd is not None:
            replan_units = []
            for task in plan_view["plan"]["tasks"]:
                unit_key = task.get("unit_key")
                if (
                    unit_key
                    and not str(unit_key).startswith("move:")
                    and unit_key not in replan_units
                    and not any(
                        other.get("unit_key") == unit_key and other.get("kind") == "move"
                        for other in plan_view["plan"]["tasks"]
                    )
                ):
                    replan_units.append(unit_key)
            if replan_units:
                unit_key = rnd.choice(replan_units)
                replanned = self.plan(job, unit_key)
                self.assertEqual(replanned.status_code, 200, f"seed {seed}: replan {replanned.text}")
                plan_view = replanned.json()
                loaded = self.reload(job)
                self.assert_plan_view_invariants(seed, f"after replan {unit_key}", loaded, setup)
                self.assert_plan_view_invariants(seed, "replan response", plan_view, setup)
                self.assertEqual(
                    self._record_destinations(loaded, setup),
                    self._record_destinations(plan_view, setup),
                    f"seed {seed}: plans destinations differ after replan",
                )
                self._assert_no_duplicate_pockets(seed, "replan")
        return plan_view

    # ── generated sort job ───────────────────────────────────────────────

    def _generate_world(self, rnd, seed):
        """Create binders and owned copies; returns (binders, families, pile_specs)."""
        families = {
            "fire": [
                [("Charmander", 4), ("Charmeleon", 5), ("Charizard", 6)],
                [("Vulpix", 37), ("Ninetales", 38)],
                [("Torkoal", 324)],
            ],
            "lightning": [
                [("Pikachu", 25), ("Raichu", 26)],
                [("Voltorb", 100), ("Electrode", 101)],
            ],
            "colorless": [
                [("Eevee", 133), ("Vaporeon", 134), ("Jolteon", 135)],
                [("Tauros", 128)],
            ],
            "fighting": [
                [("Tyrunt", 696), ("Tyrantrum", 697)],
            ],
            "water": [
                [("Squirtle", 7), ("Wartortle", 8), ("Blastoise", 9)],
            ],
            "grass": [
                [("Bulbasaur", 1), ("Ivysaur", 2), ("Venusaur", 3)],
            ],
        }
        types = {
            "fire": ["Fire"], "lightning": ["Lightning"],
            "colorless": ["Colorless"], "fighting": ["Fighting"],
            "water": ["Water"], "grass": ["Grass"],
        }
        sections = list(families)
        binders = []
        # Main marked binder, occasionally with an ordered section.
        page_count = rnd.randint(2, 4)
        marks = {}
        for page in range(1, page_count + 1):
            if rnd.random() < 0.8:
                marks[str(page)] = rnd.choice(sections + ["special"])
        ordered = False
        if rnd.random() < 0.45:
            marks["1"] = "ordered"
            marks["2"] = "ordered"
            marks["_ordered"] = {"dex": [1, 151], "label": "Kanto 1–151"}
            ordered = True
        main = self.add_binder("Invariant Main", page_count, marks)
        binders.append(main)
        if rnd.random() < 0.7:
            count = rnd.randint(1, 3)
            extra = self.add_binder(
                f"Invariant Extra {seed}", count,
                {str(page): rnd.choice(sections + ["special"])
                 for page in range(1, count + 1)},
                protected=rnd.random() < 0.3,
            )
            binders.append(extra)
        protected = self.add_binder(
            "Invariant Protected", 2, {"1": rnd.choice(sections)},
            protected=True,
        )
        unmarked = self.add_binder("Invariant Unmarked", 2, {})
        if rnd.random() < 0.5:
            spare_binder = self.add_binder("Invariant Spare", 3, {})
            binders.append(spare_binder)
        used_slots = set()
        def random_slot(binder, page):
            for _ in range(40):
                slot = rnd.randint(1, 12)
                if (binder.id, page, slot) not in used_slots:
                    used_slots.add((binder.id, page, slot))
                    return slot
            return None
        all_species = [
            (section, name, dex)
            for section, fams in families.items()
            for family in fams for name, dex in family
        ]
        rarities = ["Common", "Rare", "Ultra Rare", "Illustration rare"]
        def place_random(card, *, allow_quantity=False):
            choice = rnd.random()
            quantity = rnd.choice([1, 1, 2, 3]) if allow_quantity and rnd.random() < 0.35 else 1
            if choice < 0.6:
                binder = rnd.choice(binders)
                page = rnd.randint(1, binder.layout_pages)
                slot = random_slot(binder, page)
                if slot is not None:
                    self.place_owned(
                        card, binder, page=page, slots=(slot,),
                        variant=rnd.choice(["Normal", "Holo"]),
                        condition=rnd.choice(["NM", "LP", "MP"]),
                        quantity=quantity,
                    )
                    return
            if choice < 0.75:
                self.place_owned(
                    card, self.box, variant=rnd.choice(["Normal", "Holo"]),
                    condition=rnd.choice(["NM", "LP"]), quantity=quantity,
                )
                return
            if choice < 0.85:
                slot = random_slot(protected, 1)
                if slot is not None:
                    self.place_owned(card, protected, page=1, slots=(slot,), quantity=quantity)
                    return
            if choice < 0.92:
                slot = random_slot(unmarked, 1)
                if slot is not None:
                    self.place_owned(card, unmarked, page=1, slots=(slot,), quantity=quantity)
                    return
            if choice < 0.96:
                binder = rnd.choice(binders)
                self.place_owned(card, binder, quantity=quantity)
                return
            self.place_owned(card, quantity=quantity)
        for _ in range(rnd.randint(4, 12)):
            section, name, dex = rnd.choice(all_species)
            card = self.add_card(
                name if rnd.random() < 0.75 else f"Dark {name}",
                dex_ids=[dex], types=types[section], rarity=rnd.choice(rarities),
            )
            place_random(card, allow_quantity=True)
        for _ in range(rnd.randint(0, 2)):
            name = rnd.choice(["Jaw Fossil", "Antique Jaw Fossil", "Armor Fossil"])
            card = self.add_card(
                name, supertype="Trainer", trainer_type="Item", types=None,
                dex_ids=[], rarity="Common",
            )
            place_random(card)
        # A quantity > 1 owned row that will merge with a scanned copy.
        merged_section, merged_name, merged_dex = rnd.choice(all_species)
        merged_card = self.add_card(
            f"{merged_name} Merge", dex_ids=[merged_dex],
            types=types[merged_section], rarity="Common",
        )
        self.place_owned(
            merged_card, self.box, variant="Normal", condition="NM", quantity=2,
        )
        pile_specs = []
        for section in rnd.sample(sections, rnd.randint(1, 3)):
            for family in families[section]:
                for name, dex in family:
                    if rnd.random() < 0.5:
                        pile_specs.append((
                            self.add_card(
                                name if rnd.random() < 0.8 else f"Dark {name}",
                                dex_ids=[dex], types=types[section],
                                rarity=rnd.choice(rarities),
                                variants_reverse=rnd.random() < 0.4,
                                variants_holo=rnd.random() < 0.4,
                            ),
                            {"variant": rnd.choice(["Normal", "Reverse Holo", "Holo"]),
                             "condition": rnd.choice(["NM", "LP", "MP", "Mint"])},
                        ))
        for _ in range(rnd.randint(0, 2)):
            name = rnd.choice(["Jaw Fossil", "Antique Jaw Fossil", "Armor Fossil"])
            pile_specs.append((
                self.add_card(
                    name, supertype="Trainer", trainer_type="Item", types=None,
                    dex_ids=[], rarity="Common",
                ),
                {"variant": "Normal", "condition": rnd.choice(["NM", "LP"])},
            ))
        # Exact duplicate of an owned box copy, and a pile pair with same card.
        pile_specs.append((
            merged_card,
            {"variant": "Normal", "condition": "NM"},
        ))
        if rnd.random() < 0.7:
            dup_section, dup_name, dup_dex = rnd.choice(all_species)
            dup_card = self.add_card(
                f"{dup_name} Pile Dup", dex_ids=[dup_dex],
                types=types[dup_section], rarity="Common",
            )
            pile_specs.append((dup_card, {"variant": "Normal", "condition": "NM"}))
            if rnd.random() < 0.6:
                pile_specs.append((dup_card, {"variant": "Normal", "condition": "MP"}))
        # A swap candidate: better condition copy of an owned marked-pocket card.
        swap_section, swap_name, swap_dex = rnd.choice(all_species)
        swap_old = self.add_card(
            f"{swap_name} Swap", dex_ids=[swap_dex], types=types[swap_section],
            rarity="Common",
        )
        swap_binder = rnd.choice(binders)
        swap_page = rnd.randint(1, swap_binder.layout_pages)
        swap_slot = random_slot(swap_binder, swap_page)
        if swap_slot is not None:
            self.place_owned(
                swap_old, swap_binder, page=swap_page, slots=(swap_slot,),
                variant="Normal", condition="LP",
            )
            pile_specs.append((
                swap_old, {"variant": "Normal", "condition": "NM"},
            ))
        if not pile_specs:
            fallback = self.add_card("Torkoal", dex_ids=[324], types=["Fire"])
            pile_specs.append((fallback, {"variant": "Normal", "condition": "NM"}))
        rnd.shuffle(pile_specs)
        return binders, families, pile_specs

    def _run_prior_sorts(self, rnd, seed, count):
        for index in range(count):
            card = self.add_card(
                "Pikachu", dex_ids=[25], types=["Lightning"], rarity="Common",
            )
            job, _ = self.make_job([card])
            view = self.begin(job)
            view = self.settle_questions(job, view, rnd, seed)
            view = self.file_pile(job, view)
            planned = self.plan(job)
            if planned.status_code != 200:
                continue
            plan_view = planned.json()
            current = plan_view
            for task in plan_view["plan"]["tasks"]:
                current = self.tick(job, task["id"], True, current["rev"])
            close = self.client.post(f"/api/sort/jobs/{job.id}/close")
            self.assertEqual(close.status_code, 200, f"seed {seed} prior sort close: {close.text}")

    def _assert_ticked_tasks_preserved(self, seed, before_view, after_view):
        before_ticks = before_view.get("ticks") if isinstance(before_view.get("ticks"), dict) else {}
        after_ticks = after_view.get("ticks") if isinstance(after_view.get("ticks"), dict) else {}
        ticked_ids = {str(key) for key in before_ticks}
        self.assertEqual(
            after_ticks, before_ticks,
            f"seed {seed}: tick records changed after changing an answer",
        )
        before_tasks = {
            str(task.get("id")): task
            for task in (before_view.get("plan") or {}).get("tasks") or []
            if isinstance(task, dict) and str(task.get("id")) in ticked_ids
        }
        after_tasks = {
            str(task.get("id")): task
            for task in (after_view.get("plan") or {}).get("tasks") or []
            if isinstance(task, dict) and str(task.get("id")) in ticked_ids
        }
        self.assertEqual(
            set(after_tasks), set(before_tasks),
            f"seed {seed}: a ticked task disappeared after changing an answer",
        )
        for task_id, task in before_tasks.items():
            self.assertEqual(
                after_tasks.get(task_id), task,
                f"seed {seed}: ticked task {task_id} changed after changing an answer",
            )

    def _exercise_answer_change_with_ticked_task(self, seed, job, plan_view, current, setup):
        ticks = current.get("ticks") if isinstance(current.get("ticks"), dict) else {}
        ticked_ids = {str(key) for key in ticks}
        plan_tasks = [
            task for task in (current.get("plan") or {}).get("tasks") or []
            if isinstance(task, dict)
        ]
        ticked_tasks = [task for task in plan_tasks if str(task.get("id")) in ticked_ids]
        protected_units = {
            str(task.get("unit_key")) for task in ticked_tasks if task.get("unit_key")
        }
        protected_items = {
            int(task["item_id"]) for task in ticked_tasks if task.get("item_id") is not None
        }
        verdicts = current.get("verdicts") if isinstance(current.get("verdicts"), dict) else {}
        for record in verdicts.values():
            if isinstance(record, dict) and record.get("unit_key") \
                    and str(record["unit_key"]) in protected_units \
                    and record.get("item_id") is not None:
                protected_items.add(int(record["item_id"]))
        candidate = None
        unticked_tasks = {
            str(task.get("item_id")): task for task in plan_tasks
            if task.get("item_id") is not None and str(task.get("id")) not in ticked_ids
            and task.get("kind") == "put"
        }
        for record in sorted(verdicts.values(), key=lambda entry: str(entry.get("item_id"))):
            if not isinstance(record, dict):
                continue
            item_id = record.get("item_id")
            if item_id is None:
                continue
            item_id = int(item_id)
            if item_id in protected_items:
                continue
            if str(item_id) not in unticked_tasks:
                continue
            if record.get("reason") in {"duplicate", "duplicate_other", "duplicate_owned"}:
                continue
            if record.get("question") == "duplicate":
                continue
            unit_key = str(record.get("unit_key") or "")
            if unit_key and unit_key in protected_units:
                continue
            candidate = (item_id, record)
            break
        if candidate is None:
            return current
        item_id, record = candidate
        new_variant = "Normal" if (record.get("variant") or "Normal") != "Normal" else "Reverse Holo"
        before_physical = self.physical_snapshot()
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": current["rev"], "choices": {str(item_id): {"variant": new_variant}}},
        )
        if response.status_code == 409 and \
                response.json().get("detail", {}).get("code") == "sort_answer_needs_question":
            # A change that would open a new question is refused (bug 5);
            # nothing may have moved or changed.
            self.assertEqual(self.physical_snapshot(), before_physical)
            unchanged = self.reload(job)
            self.assertEqual(unchanged["rev"], current["rev"])
            self._assert_ticked_tasks_preserved(seed, current, unchanged)
            return current
        self.assertEqual(
            response.status_code, 200,
            f"seed {seed}: changing an unticked card's answer failed: {response.text}",
        )
        changed = response.json()
        self._assert_ticked_tasks_preserved(seed, current, changed)
        self._assert_answer_change_kept_allocations(
            seed, before_physical, self.physical_snapshot(),
        )
        self.assertEqual(
            changed["verdicts"][str(item_id)]["variant"],
            new_variant,
            f"seed {seed}: changed answer did not reach the frozen view",
        )
        self.assert_plan_view_invariants(seed, "after answer change", changed, setup)
        reloaded = self.reload(job)
        self._assert_ticked_tasks_preserved(seed, current, reloaded)
        self.assert_plan_view_invariants(seed, "answer change reload", reloaded, setup)

        # Negative control: mutating a ticked task after an answer change is caught.
        broken = copy.deepcopy(changed)
        for task in broken["plan"]["tasks"]:
            if str(task.get("id")) in ticked_ids:
                task["kind"] = "broken-control"
                break
        with self.assertRaises(AssertionError):
            self._assert_ticked_tasks_preserved(0, current, broken)
        return changed

    def run_sort_guide_seed(self, seed):
        rnd = random.Random(seed)
        self._write_setup()
        if seed % 3 == 0:
            self._run_prior_sorts(rnd, seed, 1 + (seed % 2))
        binders, families, pile_specs = self._generate_world(rnd, seed)
        cards = [spec[0] for spec in pile_specs]
        captures = {index: spec[1] for index, spec in enumerate(pile_specs)}
        job, items = self.make_job(cards, captures)
        view = self.begin(job)
        view = self.settle_questions(job, view, rnd, seed)
        view = self.file_pile(job, view)
        view = self.reload(job)
        view = self.settle_questions(job, view, rnd, seed)
        self.assert_scan_order(seed, view)
        if seed in {0, 1}:
            self._audit_offered_decisions(seed, job, view)
        setup = self.setup_value
        before_plan = view
        allow_replan = seed % 4 == 0
        plan_view = self._plan_and_check(
            seed, job, view, setup, allow_replan=allow_replan, rnd=rnd,
        )
        # The optional pile checklist stage persists after the list is made.
        plan_tasks_before_stage = copy.deepcopy(plan_view["plan"]["tasks"])
        stage_response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": plan_view["rev"], "choices": {"_stage": "piles"}},
        )
        self.assertEqual(stage_response.status_code, 200, stage_response.text)
        stage_view = stage_response.json()
        self.assertEqual(stage_view["choices"]["_stage"], "piles")
        self.assertEqual(stage_view["plan"]["tasks"], plan_tasks_before_stage)
        self.assertEqual(self.reload(job)["choices"]["_stage"], "piles")
        plan_view = stage_view
        frozen_destinations = self._record_destinations(plan_view, setup)
        # Preview before plan and frozen plan agree card for card.
        self._assert_preview_matches_plan_destinations(seed, before_plan, plan_view, setup)
        current, before_ticks = self._tick_all_with_invariants(seed, job, plan_view, setup)
        self._assert_preview_matches_plan_destinations(
            seed, before_plan, self.reload(job), setup,
        )
        self.assertEqual(
            self._record_destinations(self.reload(job), setup), frozen_destinations,
            f"seed {seed}: destinations changed after ticking",
        )
        self._untick_all_and_restore(seed, job, current, before_ticks)
        # Reload after restoring still shows the same plan view.
        restored = self.reload(job)
        self.assert_plan_view_invariants(seed, "restored reload", restored, setup)
        self.assertEqual(
            self._record_destinations(restored, setup), frozen_destinations,
            f"seed {seed}: destinations changed after untick",
        )
        self._assert_no_duplicate_pockets(seed, "restored")

        # Changing an unticked answer after the list is made, with one task
        # ticked: the ticked task and its undo stay exact.
        restored_tasks = restored.get("plan", {}).get("tasks") or []
        if restored_tasks:
            physical_before = self.physical_snapshot()
            first_task = restored_tasks[0]
            ticked = self.tick(job, first_task["id"], True, restored["rev"])
            ticked_before = copy.deepcopy(ticked)
            changed = self._exercise_answer_change_with_ticked_task(
                seed, job, restored, ticked, setup,
            )
            if changed is not ticked:
                self._assert_ticked_tasks_preserved(seed, ticked_before, changed)
                self.tick(job, first_task["id"], False, changed["rev"])
                # The answer change may have updated the filed copy's finish
                # and split its collection row, so only allocations, places
                # and totals must match the pre-tick state.
                self._assert_answer_change_kept_allocations(
                    seed, physical_before, self.physical_snapshot(),
                )

    # ── generated organise job ───────────────────────────────────────────

    def _ordered_placement_rows(self):
        self.db.expire_all()
        ordered_pages = {}
        for binder in self.db.query(Binder).all():
            marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
            pages = set()
            for raw_page, mark in marks.items():
                if mark != "ordered":
                    continue
                try:
                    pages.add(int(raw_page))
                except (TypeError, ValueError):
                    continue
            if pages:
                ordered_pages[int(binder.id)] = pages
        rows = []
        for placement in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all():
            pages = ordered_pages.get(int(placement.binder_id))
            if pages and int(placement.page) in pages:
                rows.append((
                    placement.id, placement.binder_id, placement.binder_card_id,
                    placement.page, placement.slot,
                ))
        return sorted(rows)

    def _assert_ordered_placements_unchanged(
        self, seed, stage, before, after, allowed_pockets=(),
    ):
        allowed = set(allowed_pockets or ())
        after_set = set(after)
        missing = [
            row for row in before
            if row not in after_set
            and (int(row[1]), int(row[3]), int(row[4])) not in allowed
        ]
        self.assertEqual(
            missing, [],
            f"seed {seed} {stage}: an existing ordered-section placement changed",
        )

    def _assert_organise_ordered_offers(self, seed, preview, tasks):
        offers = preview.get("ordered_offers")
        self.assertIsInstance(offers, list, f"seed {seed}: ordered_offers must be a list")
        seen_copy_ids = set()
        seen_slots = set()
        left_ordered_ids = {
            str(card.get("card_id"))
            for group in preview.get("left") or []
            if group.get("reason") == "ordered"
            for card in group.get("cards") or []
        }
        swap_offer_ids = set()
        for offer in offers:
            copy_id = str(offer.get("copy_id") or "")
            self.assertTrue(copy_id, f"seed {seed}: offer has no copy_id")
            self.assertNotIn(copy_id, seen_copy_ids, f"seed {seed}: duplicate offer")
            seen_copy_ids.add(copy_id)
            card = offer.get("card") if isinstance(offer.get("card"), dict) else {}
            occupant = offer.get("copy") if isinstance(offer.get("copy"), dict) else {}
            self.assertEqual(
                str(card.get("copy_id") or ""), copy_id,
                f"seed {seed}: offer card snapshot copy mismatch",
            )
            self.assertIsNotNone(card.get("item_id"), f"seed {seed}: offer card has no item")
            self.assertIsNotNone(occupant.get("item_id"), f"seed {seed}: offer occupant has no item")
            to = offer.get("to") if isinstance(offer.get("to"), dict) else {}
            self.assertEqual(to.get("kind"), "pocket", f"seed {seed}: offer target is not a pocket")
            slot_key = (to.get("binder_id"), to.get("page"), to.get("slot"))
            self.assertNotIn(slot_key, seen_slots, f"seed {seed}: two offers for one pocket")
            seen_slots.add(slot_key)
            choice = offer.get("choice")
            self.assertIn(choice, {None, "swap", "keep"}, f"seed {seed}: invalid offer choice")
            matching = [
                task for task in tasks
                if str((task.get("card") or {}).get("copy_id") or "") == copy_id
            ]
            if choice == "swap":
                self.assertEqual(
                    len(matching), 1,
                    f"seed {seed}: accepted offer has no single swap task: {matching}",
                )
                task = matching[0]
                self.assertEqual(task.get("kind"), "swap", f"seed {seed}: offer task is not a swap")
                self.assertEqual(task.get("to"), to, f"seed {seed}: offer task target differs")
                self.assertTrue(
                    (task.get("ordered") or {}).get("upgrade"),
                    f"seed {seed}: ordered swap task is not an upgrade",
                )
                self.assertEqual(task.get("card_id"), offer.get("card_id"))
                self.assertEqual((task.get("old_to") or {}).get("kind"), "hold")
                swap_offer_ids.add(copy_id)
            else:
                self.assertEqual(
                    matching, [],
                    f"seed {seed}: unanswered or kept offer has a task: {matching}",
                )
                if choice in {None, "keep"}:
                    self.assertIn(
                        str(offer.get("card_id")), left_ordered_ids,
                        f"seed {seed}: staying ordered offer is not in the left list",
                    )
        for task in tasks:
            if task.get("kind") != "swap":
                continue
            copy_id = str((task.get("card") or {}).get("copy_id") or "")
            self.assertIn(
                copy_id, swap_offer_ids,
                f"seed {seed}: swap task without an accepted offer: {task}",
            )

    def _assert_organise_preview_matches_tasks(self, seed, preview, tasks):
        self.assertEqual(
            preview["counts"]["place"],
            sum(1 for task in tasks if task_destination(task)[0] == "pocket"),
            f"seed {seed}: preview place count differs from tasks",
        )
        self.assertEqual(
            preview["counts"]["box"],
            sum(1 for task in tasks if task_destination(task)[0] == "box"),
            f"seed {seed}: preview box count differs from tasks",
        )
        self.assertEqual(
            preview["counts"]["hold"],
            sum(1 for task in tasks if task_destination(task)[0] == "hold"),
            f"seed {seed}: preview hold count differs from tasks",
        )
        preview_slots = {}
        for section in preview.get("sections") or []:
            for page in section.get("pages") or []:
                for slot in page.get("slots") or []:
                    if slot.get("state") == "new":
                        key = (page["binder_id"], page["page"], slot["slot"])
                        preview_slots[key] = (slot.get("card_id"), section.get("section"))
        task_slots = {}
        for task in tasks:
            destination = task_destination(task)
            if destination[0] == "pocket":
                key = destination[1:]
                task_slots[key] = (task.get("card_id"), task.get("section"))
        self.assertEqual(
            preview_slots, task_slots,
            f"seed {seed}: preview section pockets differ from organise tasks; "
            f"preview={preview} tasks={tasks}",
        )
        copy_ids = [
            str((task.get("copy") or {}).get("copy_id"))
            for task in tasks if isinstance(task.get("copy"), dict)
        ]
        self.assertEqual(len(copy_ids), len(set(copy_ids)), f"seed {seed}: duplicate copy task")
        pocket_keys = [
            task_destination(task)[1:] for task in tasks
            if task_destination(task)[0] == "pocket"
        ]
        self.assertEqual(len(pocket_keys), len(set(pocket_keys)), f"seed {seed}: duplicate pocket task")
        self.assertEqual(
            len(tasks),
            sum(int(preview["counts"].get(key, 0)) for key in ("place", "box", "hold")),
            f"seed {seed}: preview counts do not match the organise task count",
        )
        left_card_count = sum(
            len(group.get("cards") or [])
            for group in preview.get("left") or []
            if isinstance(group, dict)
        )
        self.assertEqual(
            int(preview["counts"].get("left", 0)), left_card_count,
            f"seed {seed}: preview left count does not match the left list",
        )
        def location_key(location):
            location = location if isinstance(location, dict) else {}
            return (
                str(location.get("kind") or ""), location.get("binder_id"),
                location.get("page"), location.get("slot"),
                location.get("binder_card_id"), location.get("placement_id"),
            )
        left_keys = {
            (card.get("copy_id"), card.get("card_id"), location_key(card.get("location")))
            for group in preview.get("left") or []
            for card in group.get("cards") or []
        }
        for task in tasks:
            if task.get("kind") == "swap":
                snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
                source_location = snapshot.get("location") or task.get("from")
                copy_id = snapshot.get("copy_id")
            else:
                snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                source_location = snapshot.get("location") or task.get("from")
                copy_id = snapshot.get("copy_id")
            key = (
                copy_id,
                task.get("card_id") or snapshot.get("card_id"),
                location_key(source_location),
            )
            self.assertNotIn(
                key, left_keys,
                f"seed {seed}: a card is both staying and moving: {task}",
            )
        def source_key(task):
            location = task.get("from") if isinstance(task.get("from"), dict) else {}
            not_placed = 1 if location.get("kind") in {"not_placed", "none"} else 0
            def number(key):
                value = location.get(key)
                try:
                    return int(value) if value is not None else 10**9
                except (TypeError, ValueError):
                    return 10**9
            return (not_placed, number("binder_id"), number("page"), number("slot"), str(task.get("id")))
        self.assertEqual(
            [str(task.get("id")) for task in tasks],
            [str(task.get("id")) for task in sorted(tasks, key=source_key)],
            f"seed {seed}: organise tasks are not in source binder/page/pocket order",
        )

    def run_organise_seed(self, seed):
        rnd = random.Random(seed * 1000 + 7)
        binders, families, _pile_specs = self._generate_world(rnd, seed)
        # Clear any generated ordered marks so the single ordered target below
        # owns the dex-10 ordered pocket for every seed.
        for binder in self.db.query(Binder).filter(Binder.user_id == self.user.id).all():
            marks = binder.page_sections if isinstance(binder.page_sections, dict) else None
            if not marks:
                continue
            cleaned = {
                key: value for key, value in marks.items()
                if value != "ordered" and not str(key).startswith("_")
            }
            if len(cleaned) != len(marks):
                binder.page_sections = cleaned
        self.db.commit()
        # Ensure every Organise seed exercises one ordered B2 offer, with
        # accepted, declined and unanswered choices across the fixed seeds.
        ordered_source = self.add_binder(f"Invariant Ordered Source {seed}", 2, {})
        ordered_target = self.add_binder(
            f"Invariant Ordered Target {seed}", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        ordered_card = self.add_card(
            "Caterpie", id=f"ordered-swap-{seed}-{uuid.uuid4().hex[:6]}_en",
            dex_ids=[10], types=["Grass"], rarity="Common",
        )
        ordered_occupant_item, _ = self.place_owned(
            ordered_card, ordered_target, page=1, slots=(10,), condition="MP",
        )
        ordered_source_item, _ = self.place_owned(
            ordered_card, ordered_source, page=1, slots=(1,), condition="NM",
        )
        ordered_source_copy_id = self._copy_id_for_item(ordered_source_item.id)
        ordered_occupant_copy_id = self._copy_id_for_item(ordered_occupant_item.id)
        binders = [*binders, ordered_source]
        chosen = [binder for binder in binders if not binder.sort_protected]
        if not chosen:
            chosen = binders
        rest = [binder for binder in chosen if binder.id != ordered_source.id]
        extra_count = min(len(rest), rnd.randint(0, 1))
        target_binders = [ordered_source, *rnd.sample(rest, extra_count)]
        chosen_binder_ids = [binder.id for binder in target_binders]
        def sections_of(binders):
            found = set()
            for binder in binders:
                for value in (binder.page_sections or {}).values():
                    if isinstance(value, str) and value and value != "ordered":
                        found.add(value)
            return found
        available_sections = sections_of(target_binders)
        if not available_sections:
            target_binders[0].page_sections = {"1": "fire"}
            self.db.commit()
            available_sections = {"fire"}
        global_sections = sections_of(
            self.db.query(Binder).filter(
                Binder.user_id == self.user.id,
                Binder.layout_pages.isnot(None),
            ).all()
        )
        chosen_sections = sorted(rnd.sample(
            sorted(available_sections),
            rnd.randint(1, min(len(available_sections), 3)),
        ))
        if "grass" not in chosen_sections:
            chosen_sections.append("grass")
        if "special" in global_sections and rnd.random() < 0.5:
            chosen_sections.append("special")
        ordered_swaps = {}
        if seed % 3 == 1:
            ordered_swaps[ordered_source_copy_id] = "keep"
        elif seed % 3 == 2:
            ordered_swaps[ordered_source_copy_id] = "swap"
        special_ids = []
        placement_ids = [row.id for row in self.db.query(BinderPlacement.id).all()]
        for placement_id in placement_ids:
            copy_id = f"placement:{placement_id}"
            if copy_id in {ordered_source_copy_id, ordered_occupant_copy_id}:
                continue
            if rnd.random() < 0.15:
                special_ids.append(copy_id)
        body = {
            "binder_ids": chosen_binder_ids,
            "sections": chosen_sections,
            "special_copy_ids": special_ids,
            "answers": {},
            "ordered_swaps": ordered_swaps,
            "add_wishes": rnd.random() < 0.5,
        }
        preview_response = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(
            preview_response.status_code, 200,
            f"seed {seed}: sections={body['sections']} binders={body['binder_ids']} {preview_response.text}",
        )
        preview = preview_response.json()
        preview_offer_ids = {
            str(offer.get("copy_id")) for offer in preview.get("ordered_offers") or []
        }
        self.assertIn(
            ordered_source_copy_id, preview_offer_ids,
            f"seed {seed}: ordered B2 fixture was not offered",
        )
        before_start = self.physical_snapshot()
        start_response = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(start_response.status_code, 200, f"seed {seed}: {start_response.text}")
        started = start_response.json()
        tasks = started["tasks"]
        setup = self.setup_value
        self._assert_organise_preview_matches_tasks(seed, preview, tasks)
        self._assert_organise_ordered_offers(seed, preview, tasks)
        # Task order within the frozen list follows production source order.
        self.setup_value = setup
        self._assert_no_duplicate_pockets(seed, "organise start")
        rev = started["rev"]
        before_ticks = self.physical_snapshot()
        ordered_before = self._ordered_placement_rows()
        accepted_ordered_pockets = {
            task_destination(task)[1:]
            for task in tasks
            if task.get("kind") == "swap" and task.get("item_id") is None
            and task_destination(task)[0] == "pocket"
        }
        self.assertEqual(before_ticks, before_start, f"seed {seed}: start moved cards")
        self._assert_ordered_placements_unchanged(
            seed, "organise start", ordered_before, self._ordered_placement_rows(),
            allowed_pockets=accepted_ordered_pockets,
        )
        planned_wishes = self._planned_wish_identities(tasks)
        created_wishes = []
        for task in tasks:
            before = self.physical_snapshot()
            before_unplaced = {}
            destination = task_destination(task)
            if destination[0] in {"box", "not_placed", "hold"}:
                item_id = self._task_item_id(task)
                if item_id is not None:
                    before_unplaced[(task["id"], destination[1])] = (
                        self._unplaced_count(destination[1], item_id)
                    )
            old_to = task.get("old_to") if isinstance(task.get("old_to"), dict) else {}
            if task.get("kind") == "swap" and old_to.get("binder_id") is not None:
                old_item = self._task_item_id(task)
                if old_item is not None:
                    before_unplaced[(task["id"], int(old_to["binder_id"]))] = (
                        self._unplaced_count(int(old_to["binder_id"]), old_item)
                    )
            before_wishes = self._wish_rows()
            source_binder = None
            source_item = None
            before_source_allocated = None
            source = task.get("from") if isinstance(task.get("from"), dict) else {}
            if source.get("kind") == "box":
                copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
                source_item = copy_snapshot.get("item_id")
                if source_item is not None:
                    source_binder = int(source["binder_id"])
                    before_source_allocated = self._binder_allocated_count(
                        source_binder, source_item,
                    )
            response = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": True, "rev": rev},
            )
            self.assertEqual(response.status_code, 200, f"seed {seed} tick {task['id']}: {response.text}")
            rev = response.json()["rev"]
            after_wishes = self._wish_rows()
            created = [
                entry for wish_id, entry in after_wishes.items()
                if wish_id not in before_wishes
            ]
            created_wishes.extend(created)
            dropped = [
                entry for wish_id, entry in before_wishes.items()
                if wish_id not in after_wishes
            ]
            self._assert_wish_ops(
                seed, f"organise tick {task['id']}", task,
                {"created_wishes": created, "dropped_wishes": dropped},
            )
            if before_source_allocated is not None:
                after_source = self._binder_allocated_count(source_binder, source_item)
                self.assertLess(
                    after_source, before_source_allocated,
                    f"seed {seed}: organise card did not leave the Singles box",
                )
            after = self.physical_snapshot()
            self._assert_physical_conserved(seed, f"organise tick {task['id']}", before, after)
            self._assert_actual_task_destination(seed, task, before_unplaced)
            self._assert_ordered_placements_unchanged(
                seed, f"organise tick {task['id']}", ordered_before,
                self._ordered_placement_rows(),
                allowed_pockets=accepted_ordered_pockets,
            )
            overview = self.client.get("/api/sort/organise").json()
            self.assertIn(task["id"], overview["open"]["ticks"], f"seed {seed}: tick lost after reload")
            self.assertEqual(
                [
                    (entry["id"], entry["to"], entry.get("card_id"))
                    for entry in overview["open"]["tasks"]
                ],
                [
                    (entry["id"], entry["to"], entry.get("card_id"))
                    for entry in started["tasks"]
                ],
                f"seed {seed}: list destinations changed after reload",
            )
        self._assert_wanted_plan_matches_created(seed, planned_wishes, created_wishes)
        for task in reversed(tasks):
            before = self.physical_snapshot()
            response = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": False, "rev": rev},
            )
            self.assertEqual(response.status_code, 200, f"seed {seed} untick {task['id']}: {response.text}")
            rev = response.json()["rev"]
            after = self.physical_snapshot()
            self._assert_physical_conserved(seed, f"organise untick {task['id']}", before, after)
        restored = self.physical_snapshot()
        self._assert_snapshots_equal(
            seed, "organise untick", before_ticks, restored,
        )
        self._assert_ordered_placements_unchanged(
            seed, "organise untick", ordered_before, self._ordered_placement_rows(),
            allowed_pockets=accepted_ordered_pockets,
        )
        finish = self.client.post("/api/sort/organise/finish", json={"rev": rev})
        self.assertEqual(finish.status_code, 200, f"seed {seed}: {finish.text}")


class SortInvariantsSqliteTests(SortInvariantCases):
    requires_postgres = False

    def test_scan_missed_card_appends_to_same_open_sort_job(self):
        from unittest.mock import AsyncMock, patch
        from tests.test_scan_jobs_api import _jpeg_bytes

        card = self.add_card("Appended Card")
        job, items = self.make_job([card])
        view = self.begin(job)
        with patch("api.recognize.get_gemini_key", return_value="secret-key"), \
                patch("api.scan_jobs.drain_scan_queue", new=AsyncMock(return_value=0)):
            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items",
                files=[("files", ("missed.jpg", _jpeg_bytes(), "image/jpeg"))],
            )
        self.assertEqual(response.status_code, 200, response.text)
        appended = response.json()["appended"]
        self.assertEqual(len(appended), 1)
        self.assertEqual(appended[0]["position"], 1)

        # The open sort picks the new photo up from the same job without a state reset.
        reloaded = self.reload(job)
        self.assertEqual(reloaded["rev"], view["rev"])
        by_id = {item["id"]: item for item in reloaded["items"]}
        new_item = by_id[appended[0]["id"]]
        self.assertEqual(new_item["status"], "pending")
        self.assertIsNone(reloaded["verdicts"].get(str(appended[0]["id"])))

        # Once recognised, the new item participates in the sort view and its answers validate.
        stored = self.db.get(ScanJobItem, appended[0]["id"])
        stored.status = "done"
        stored.matches = [{
            "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
        }]
        stored.recognized = {"_agreement": {"agrees": True, "cardId": card.id}}
        self.db.commit()
        recognised = self.reload(job)
        record = recognised["verdicts"][str(appended[0]["id"])]
        self.assertEqual(record["card_id"], card.id)
        chosen = self.choose(job, recognised, {
            str(appended[0]["id"]): {"card_id": card.id},
        })
        self.assertEqual(chosen["verdicts"][str(appended[0]["id"])]["card_id"], card.id)

    def test_frozen_plan_persists_piles_stage_and_still_rejects_answer_changes(self):
        card = self.add_card("Pile Stage Card")
        job, items = self.make_job([card])
        view = self.begin(job)
        filed = self.file_pile(job, view)
        planned_response = self.plan(job)
        self.assertEqual(planned_response.status_code, 200, planned_response.text)
        planned = planned_response.json()
        self.assertTrue(planned["plan"]["tasks"])

        moved = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": planned["rev"], "choices": {"_stage": "piles"}},
        )
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(moved.json()["choices"]["_stage"], "piles")
        self.assertEqual(self.reload(job)["choices"]["_stage"], "piles")

        unknown = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": moved.json()["rev"], "choices": {"_stage": "somewhere"}},
        )
        self.assertEqual(unknown.status_code, 422, unknown.text)
        before = self.physical_snapshot()
        changed = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": moved.json()["rev"],
                "choices": {str(items[0].id): {"variant": "Holo"}},
            },
        )
        # This change would raise a new question and leave the card without a
        # task, so it is refused and nothing changes (bug 5).
        self.assertEqual(changed.status_code, 409, changed.text)
        self.assertEqual(
            changed.json()["detail"]["code"], "sort_answer_needs_question",
        )
        self.assertEqual(self.physical_snapshot(), before)
        reloaded = self.reload(job)
        self.assertEqual(reloaded["choices"]["_stage"], "piles")
        self.assertEqual(reloaded["plan"], planned["plan"])
        # A change that does not need another answer is still accepted and keeps
        # the saved piles stage.
        accepted = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": reloaded["rev"],
                "choices": {str(items[0].id): {"condition": "LP"}},
            },
        )
        self.assertEqual(accepted.status_code, 200, accepted.text)
        self.assertEqual(accepted.json()["choices"]["_stage"], "piles")
        self.assertEqual(accepted.json()["verdicts"][str(items[0].id)]["condition"], "LP")
        self.assertEqual(self.reload(job)["choices"]["_stage"], "piles")

    def test_seeded_sort_guide_invariants(self):
        for seed in range(FAST_SEEDS):
            if seed:
                self.tearDown()
                self.setUp()
            with self.subTest(seed=seed):
                self.run_sort_guide_seed(seed)

    def test_seeded_organise_invariants(self):
        for seed in range(FAST_SEEDS):
            if seed:
                self.tearDown()
                self.setUp()
            with self.subTest(seed=seed):
                self.run_organise_seed(seed)

    # ── wanted pockets and whole families outside ordered pages ──────────

    def test_wanted_pocket_scenario_and_untick_restores_wish(self):
        card = self.add_card("Torkoal", id="inv-wanted_en", dex_ids=[324], types=["Fire"])
        wish_binder = self.add_binder("Invariant Wishes", 2, {})
        wish = BinderWish(
            id="44444444-4444-4444-8444-444444444444",
            binder_id=wish_binder.id, page=1, slot=2, card_id=card.id,
            variant="Normal", condition="NM",
        )
        self.db.add(wish)
        self.db.commit()
        wish_id = wish.id
        job, items = self.make_job([card])
        view = self.begin(job)
        view = self.file_pile(job, view)
        self.db.expire_all()
        self.assertEqual(self._wish_rows()[wish_id]["slot"], 2)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(entry for entry in plan_view["plan"]["tasks"] if entry.get("wanted"))
        self.assertEqual(task["to"]["binder_id"], wish_binder.id)
        self.assert_plan_view_invariants(0, "wanted plan", plan_view, self.setup_value)
        before = self.physical_snapshot()
        current = self.tick(job, task["id"], True, plan_view["rev"])
        tick_record = current["ticks"][task["id"]]
        self._assert_wish_ops(0, "wanted tick", task, tick_record)
        self.assertNotIn(wish_id, self._wish_rows())
        unticked = self.tick(job, task["id"], False, current["rev"])
        self._assert_snapshots_equal(0, "wanted untick", before, self.physical_snapshot())
        self.assertIn(wish_id, self._wish_rows())
        self.assertFalse(unticked["ticks"])

    def test_whole_family_outside_ordered_scenario(self):
        horsea = self.add_card("Horsea", id="inv-116_en", dex_ids=[116], types=["Water"])
        seadra = self.add_card("Seadra", id="inv-117_en", dex_ids=[117], types=["Water"])
        kingdra = self.add_card("Kingdra", id="inv-230_en", dex_ids=[230], types=["Water"])
        ordered = self.add_binder("Invariant Ordered", 14, {
            **{str(page): "ordered" for page in range(1, 14)},
            "_ordered": {"dex": [1, 151], "label": "Demo Run"},
            "14": "water",
        })
        self.place_owned(horsea, ordered, page=10, slots=(8,))
        self.place_owned(seadra, ordered, page=10, slots=(9,))
        self.setup_value = {**self.setup_value, "wholeFamilies": True}
        self._write_setup()
        ordered_before = self._ordered_placement_rows()
        job, items = self.make_job([kingdra])
        view = self.begin(job)
        view = self.file_pile(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(
            entry for entry in plan_view["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items[0].id)
        )
        self.assertEqual((task["to"]["binder_id"], task["to"]["page"]), (ordered.id, 14))
        self.assert_plan_view_invariants(0, "whole family plan", plan_view, self.setup_value)
        before = self.physical_snapshot()
        ticked = self.tick(job, task["id"], True, plan_view["rev"])
        tick_record = ticked["ticks"][task["id"]]
        self._assert_wish_ops(0, "whole family tick", task, tick_record)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).filter(
            BinderWish.binder_id == ordered.id, BinderWish.page == 14,
        ).all()
        self.assertEqual(sorted(wish.dex_id for wish in wishes), [116, 117])
        self._assert_ordered_placements_unchanged(
            0, "whole family tick", ordered_before, self._ordered_placement_rows(),
        )
        self.tick(job, task["id"], False, ticked["rev"])
        self._assert_snapshots_equal(0, "whole family untick", before, self.physical_snapshot())
        self._assert_ordered_placements_unchanged(
            0, "whole family untick", ordered_before, self._ordered_placement_rows(),
        )

        close = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(close.status_code, 200, close.text)
        # Setting off: the same outside member stays lone in the Singles box.
        self.setup_value = {**self.setup_value, "wholeFamilies": False}
        self._write_setup()
        job2, items2 = self.make_job([kingdra])
        view2 = self.begin(job2)
        view2 = self.file_pile(job2, view2)
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        task2 = next(
            entry for entry in planned2.json()["plan"]["tasks"]
            if str(entry.get("item_id")) == str(items2[0].id)
        )
        self.assertEqual(task2["kind"], "box")
        self.assertEqual(task2["reason"], "lone")
        self._assert_ordered_placements_unchanged(
            0, "whole family off", ordered_before, self._ordered_placement_rows(),
        )

    # ── negative controls: every invariant rejects a broken version ──────

    def test_negative_controls_each_invariant_catches_a_broken_case(self):
        setup = {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
        }
        movers = [
            {
                "item_id": 1, "verdict": "new", "question": None, "section": "fire",
                "place": {"binder_id": 10, "page": 1, "slot": 2},
            },
        ]
        good_task = [{
            "id": "put:1", "kind": "put", "item_id": 1, "card_id": "card-1",
            "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
        }]
        good_view = {
            "plan": {"tasks": good_task}, "verdicts": {"1": movers[0]},
        }
        self.assert_plan_view_invariants(0, "control", good_view, setup)

        # Destination mismatch: preview shows one pocket, plan another.
        broken_view = copy.deepcopy(good_view)
        broken_view["plan"]["tasks"][0]["to"]["slot"] = 3
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", broken_view, setup)

        # Staying card with a task.
        stay_view = copy.deepcopy(good_view)
        stay_view["verdicts"]["2"] = {
            "item_id": 2, "verdict": "keep", "question": None,
            "place": None, "section": "fire",
        }
        stay_view["plan"]["tasks"].append({
            "id": "put:2", "kind": "put", "item_id": 2, "card_id": "card-2",
            "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 4},
        })
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", stay_view, setup)

        # Moving card with no task.
        missing_task = copy.deepcopy(good_view)
        missing_task["plan"]["tasks"] = []
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", missing_task, setup)

        # Two plans/tasks naming the same pocket.
        duplicate_view = copy.deepcopy(good_view)
        duplicate_view["verdicts"]["2"] = {
            "item_id": 2, "verdict": "new", "question": None, "section": "fire",
            "place": {"binder_id": 10, "page": 1, "slot": 2},
        }
        duplicate_view["plan"]["tasks"].append({
            "id": "put:2", "kind": "put", "item_id": 2, "card_id": "card-2",
            "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
        })
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", duplicate_view, setup)

        # A card moved into a pocket and then moved out again by another task.
        move_through_view = {
            "verdicts": {},
            "plan": {"tasks": [
                {
                    "id": "move:a", "kind": "move", "unit_key": "line:1:en",
                    "copy": {"copy_id": "copy-a"},
                    "from": {"kind": "box", "binder_id": self.box.id},
                    "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
                },
                {
                    "id": "move:b", "kind": "move", "unit_key": "line:2:en",
                    "copy": {"copy_id": "copy-a"},
                    "from": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
                    "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 3},
                },
            ]},
        }
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", move_through_view, setup)

        # A family move followed by a swap into the same pocket is refused.
        move_then_swap_view = copy.deepcopy(good_view)
        move_then_swap_view["verdicts"]["1"] = {
            "item_id": 1, "verdict": "swap", "question": None, "section": "fire",
            "place": {
                "source": "swap",
                "location": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
            },
        }
        move_then_swap_view["plan"]["tasks"] = [
            {
                "id": "move:a", "kind": "move", "unit_key": "line:1:en",
                "copy": {"copy_id": "copy-a"},
                "from": {"kind": "box", "binder_id": self.box.id},
                "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
            },
            {
                "id": "swap:1", "kind": "swap", "unit_key": "line:1:en", "item_id": 1,
                "card": {"card_id": "card-1"},
                "copy": {"copy_id": "copy-a"},
                "from": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
                "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 2},
            },
        ]
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", move_then_swap_view, setup)

        # A task that enters a pocket another task empties must wait for it.
        missing_after = [
            {"id": "move:1", "kind": "move", "from": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 1},
             "to": {"kind": "pocket", "binder_id": 10, "page": 2, "slot": 1}},
            {"id": "put:2", "kind": "put", "from": {"kind": "none"},
             "to": {"kind": "pocket", "binder_id": 10, "page": 1, "slot": 1}},
        ]
        with self.assertRaises(AssertionError):
            self._assert_after_dependencies(0, "control", missing_after)
        self._assert_after_dependencies(0, "control", [
            {**missing_after[0], "after": []},
            {**missing_after[1], "after": ["move:1"]},
        ])
        # A plan view may not hide an unresolved question (bug 5).
        questioned = copy.deepcopy(good_view)
        questioned["verdicts"]["1"] = {
            "item_id": 1, "verdict": "ask", "question": "holo", "section": "fire",
        }
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", questioned, setup)
        # Accepting a spare page cannot still leave the card in the box.
        spare_view = copy.deepcopy(good_view)
        spare_view["choices"] = {"1": {"accept_spare": True}}
        spare_view["places"] = {"u:1": {"full": True, "spare": {"binder_id": 10, "page": 2}}}
        spare_view["verdicts"]["1"]["verdict"] = "new"
        spare_view["verdicts"]["1"]["section"] = "fire"
        spare_view["verdicts"]["1"]["unit_key"] = "u:1"
        spare_view["verdicts"]["1"]["place"] = None
        spare_view["verdicts"]["1"]["box_reason"] = "full"
        spare_view["verdicts"]["1"]["box_binder_id"] = self.box.id
        spare_view["plan"]["tasks"] = [{
            "id": "box:1", "kind": "box", "item_id": 1, "card_id": "card-1", "unit_key": "u:1",
            "to": {"kind": "box", "binder_id": self.box.id}, "reason": "full",
        }]
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", spare_view, setup)

        # Task order: out of binder/page/pocket order.
        bad_order = [
            {"id": "put:2", "kind": "put", "to": {"binder_id": 10, "page": 2, "slot": 1}},
            {"id": "put:1", "kind": "put", "to": {"binder_id": 10, "page": 1, "slot": 1}},
        ]
        with self.assertRaises(AssertionError):
            self._assert_task_order(0, bad_order)

        # Physical conservation: lost collection copy and duplicate pocket.
        before = self.physical_snapshot()
        broken_conservation = copy.deepcopy(before)
        broken_conservation["collections_total"] += 1
        with self.assertRaises(AssertionError):
            self._assert_physical_conserved(0, "control", before, broken_conservation)
        # Actual duplicate pocket is refused by the database invariant.
        card = self.add_card("Control Pocket", dex_ids=[4], types=["Fire"])
        item, entry = self.place_owned(card, self.binders_first(), page=1, slot=1)
        with self.assertRaises(Exception):
            self.db.add(BinderPlacement(
                id=str(uuid.uuid4()), binder_id=entry.binder_id,
                binder_card_id=entry.id, page=1, slot=1,
            ))
            self.db.commit()
        self.db.rollback()
        # A placement whose binder disagrees with its row is rejected.
        self.db.add(BinderCard(
            binder_id=self.box.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=1,
        ))
        self.db.commit()
        entry_row = self.db.query(BinderCard).filter_by(
            collection_item_id=item.id, binder_id=self.box.id,
        ).one()
        self.db.add(BinderPlacement(
            id=str(uuid.uuid4()), binder_id=self.hold.id,
            binder_card_id=entry_row.id, page=1, slot=2,
        ))
        self.db.commit()
        with self.assertRaises(AssertionError):
            self._assert_no_duplicate_pockets(0, "control")

        # A card never compares against itself: break the production filter
        # that keeps this job's scanned copies out of its owned comparisons
        # and show the resulting self-match verdict.
        from api import sort_cards as sort_cards_module

        broken_card = self.add_card("Control Self", dex_ids=[14], types=["Fire"])
        job, _ = self.make_job([broken_card], {0: {"variant": "Normal", "condition": "NM"}})
        view = self.begin(job)
        view = self.file_pile(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = plan_view["plan"]["tasks"][0]
        current = self.tick(job, task["id"], True, plan_view["rev"])
        self.db.expire_all()
        job_row = self.db.get(ScanJob, job.id)
        from services.sort_state import normalize_sort_state
        state = normalize_sort_state(job_row.sort_state)
        setup_for_view = self._setup_from_view()
        with patch.object(
            sort_cards_module, "without_job_scanned_copies",
            lambda copies, *_args, **_kwargs: list(copies),
        ):
            live_state = copy.deepcopy(state)
            live_state["plan"] = None
            live_state.pop("frozen_view", None)
            broken_view = sort_cards_module._sort_view(
                self.db, self.user, job_row, live_state, setup_for_view,
            )
        # The control job has one scan item; under the broken filter its own
        # moved copy becomes an owned duplicate comparison.
        broken_record = broken_view["verdicts"][next(iter(broken_view["verdicts"]))]
        self.assertEqual(broken_record["reason"], "duplicate_owned")

        # Wish invariants reject a wish for a present member and a wish on an
        # occupied pocket.
        neg_binder = self.add_binder("Neg Wish", 2, {"1": "fire"})
        card = self.add_card("Neg Wish Card", dex_ids=[4], types=["Fire"])
        item, entry = self.place_owned(card, neg_binder, page=1, slot=2)
        self.db.add(BinderWish(
            id="22222222-2222-4222-8222-222222222222",
            binder_id=neg_binder.id, page=1, slot=1, dex_id=4, rule="normal",
        ))
        self.db.add(BinderWish(
            id="33333333-3333-4333-8333-333333333333",
            binder_id=neg_binder.id, page=1, slot=2, dex_id=4, rule="normal",
        ))
        self.db.commit()
        bad_wish_task = {
            "kind": "move", "to": {"kind": "pocket", "binder_id": neg_binder.id, "page": 1, "slot": 1},
            "unit": {"member_slots": {"4": 1}, "present_members": ["4"]},
        }
        bad_wish = {
            "id": "22222222-2222-4222-8222-222222222222",
            "binder_id": neg_binder.id, "page": 1, "slot": 1,
        }
        with self.assertRaises(AssertionError):
            self._assert_wish_ops(0, "control", bad_wish_task, {"created_wishes": [bad_wish]})
        with self.assertRaises(AssertionError):
            self._assert_no_wish_on_occupied_pocket(0, "control")

        # Untick restore rejects a snapshot with one wish or placement changed.
        before_restore = self.physical_snapshot()
        broken_restore = copy.deepcopy(before_restore)
        broken_restore["wishes"] = broken_restore["wishes"][:-1]
        with self.assertRaises(AssertionError):
            self._assert_snapshots_equal(0, "control restore", before_restore, broken_restore)

        # An Organise preview that omits an ordered destination named by a task
        # is rejected by the preview/task consistency invariant.
        ordered_task = {
            "id": "organise:control-ordered",
            "kind": "move",
            "card_id": "control-ordered_en",
            "card": {"copy_id": "placement:control-ordered"},
            "copy": {
                "copy_id": "placement:control-ordered",
                "location": {"kind": "pocket", "binder_id": 1, "page": 1, "slot": 1},
            },
            "from": {"kind": "pocket", "binder_id": 1, "page": 1, "slot": 1},
            "to": {"kind": "pocket", "binder_id": 2, "page": 1, "slot": 1},
            "section": "ordered",
        }
        missing_ordered_preview = {
            "counts": {"place": 1, "box": 0, "hold": 0, "left": 0},
            "left": [], "sections": [],
        }
        with self.assertRaises(AssertionError):
            self._assert_organise_preview_matches_tasks(
                0, missing_ordered_preview, [ordered_task],
            )

        # A changed existing ordered placement is rejected unless an accepted
        # ordered swap owns that pocket.
        with self.assertRaises(AssertionError):
            self._assert_ordered_placements_unchanged(
                0, "control ordered", [("placement:ordered", 1, 2, 1, 1)], [],
            )
        self._assert_ordered_placements_unchanged(
            0, "control ordered allowed", [("placement:ordered", 1, 2, 1, 1)], [],
            allowed_pockets={(1, 1, 1)},
        )

        control_offer = {
            "copy_id": "placement:control-new",
            "card_id": "control-card",
            "card": {"copy_id": "placement:control-new", "item_id": 10},
            "copy": {"copy_id": "placement:control-old", "item_id": 20},
            "to": {"kind": "pocket", "binder_id": 2, "page": 1, "slot": 1},
            "ordered": {"dex": 4, "label": "Demo Run"},
            "choice": "swap",
        }
        control_swap_task = {
            "id": "organise:placement:control-new",
            "kind": "swap",
            "item_id": None,
            "card_id": "control-card",
            "card": {"copy_id": "placement:control-new", "item_id": 10},
            "copy": {"copy_id": "placement:control-old", "item_id": 20},
            "to": control_offer["to"],
            "ordered": {"dex": 4, "label": "Demo Run", "upgrade": True},
            "old_to": {"kind": "hold", "binder_id": 1},
        }
        good_offer_preview = {"ordered_offers": [control_offer], "left": []}
        self._assert_organise_ordered_offers(0, good_offer_preview, [control_swap_task])
        # Accepted offer without its swap task is rejected.
        with self.assertRaises(AssertionError):
            self._assert_organise_ordered_offers(0, good_offer_preview, [])
        # A keep answer with a swap task is rejected.
        keep_offer = {**control_offer, "choice": "keep"}
        keep_preview = {
            "ordered_offers": [keep_offer],
            "left": [{"reason": "ordered", "cards": [{"card_id": "control-card"}]}],
        }
        self._assert_organise_ordered_offers(0, keep_preview, [])
        with self.assertRaises(AssertionError):
            self._assert_organise_ordered_offers(
                0, keep_preview, [control_swap_task],
            )
        # Two offers for one pocket (or one copy) are rejected.
        with self.assertRaises(AssertionError):
            self._assert_organise_ordered_offers(
                0,
                {"ordered_offers": [keep_offer, {**control_offer, "choice": None}],
                 "left": keep_preview["left"]},
                [],
            )
        # A swap task without an accepted offer is rejected.
        no_offer_preview = {"ordered_offers": [], "left": []}
        with self.assertRaises(AssertionError):
            self._assert_organise_ordered_offers(
                0, no_offer_preview, [control_swap_task],
            )

        # Wanted-task invariants reject a task in a hidden-wishes binder, an
        # ordered page, or a record without the wanted mark.
        control_binder = self.add_binder("Wanted Control", 2, {})
        hidden_binder = self.add_binder("Hidden Control", 2, {})
        hidden_binder.show_wishes = False
        self.db.commit()
        wanted_card = self.add_card("Wanted Control Card", dex_ids=[324], types=["Fire"])
        wanted_record = {
            "item_id": 1, "verdict": "new", "wanted": True,
            "place": {"binder_id": control_binder.id, "page": 1, "slot": 1},
        }
        good_wanted_view = {
            "verdicts": {"1": wanted_record},
            "plan": {"tasks": [{
                "id": "put:1", "kind": "put", "item_id": 1,
                "wanted": True, "card_id": wanted_card.id,
                "to": {"kind": "pocket", "binder_id": control_binder.id, "page": 1, "slot": 1},
            }]},
        }
        self._assert_wanted_tasks_consistent(0, "control", good_wanted_view)
        hidden_view = copy.deepcopy(good_wanted_view)
        hidden_view["plan"]["tasks"][0]["to"]["binder_id"] = hidden_binder.id
        with self.assertRaises(AssertionError):
            self._assert_wanted_tasks_consistent(0, "control", hidden_view)
        unmarked_record_view = copy.deepcopy(good_wanted_view)
        unmarked_record_view["verdicts"]["1"].pop("wanted")
        with self.assertRaises(AssertionError):
            self._assert_wanted_tasks_consistent(0, "control", unmarked_record_view)
        missing_task_view = copy.deepcopy(good_wanted_view)
        missing_task_view["plan"]["tasks"] = []
        with self.assertRaises(AssertionError):
            self._assert_wanted_tasks_consistent(0, "control", missing_task_view)

        # Wanted pockets shown on the spread must match the wishes ticking creates.
        good_wanted = [{
            "binder_id": 9, "page": 1, "slot": 2,
            "card_id": "card-wanted", "dex_id": None,
        }]
        good_created = [{
            "binder_id": 9, "page": 1, "slot": 2,
            "card_id": "card-wanted", "dex_id": None,
        }]
        self._assert_wanted_plan_matches_created(0, good_wanted, good_created)
        with self.assertRaises(AssertionError):
            self._assert_wanted_plan_matches_created(0, good_wanted, [])
        with self.assertRaises(AssertionError):
            self._assert_wanted_plan_matches_created(0, [], good_created)
        wrong_wanted = [{**good_wanted[0], "slot": 3}]
        with self.assertRaises(AssertionError):
            self._assert_wanted_plan_matches_created(0, wrong_wanted, good_created)
        wrong_card = [{**good_wanted[0], "card_id": "card-other"}]
        with self.assertRaises(AssertionError):
            self._assert_wanted_plan_matches_created(0, wrong_card, good_created)

        # Competing new-copy questions: every option is listed, a blocking
        # question has no recommended option, and losers carry the right label.
        good_duplicate_question = {
            "questions": [{
                "id": "duplicate:1", "type": "duplicate",
                "item_id": 1, "item_ids": [1, 2],
                "blocking": False, "recommended_item_id": 1,
                "options": [
                    {"item_id": 1, "item_ids": [1], "card_id": "card-a",
                     "variant": "Normal", "condition": "NM"},
                    {"item_id": 2, "item_ids": [2], "card_id": "card-b",
                     "variant": "Normal", "condition": "NM"},
                ],
            }],
            "choices": {},
            "verdicts": {
                "1": {"verdict": "new", "reason": None},
                "2": {"verdict": "stay", "reason": "duplicate_other"},
            },
        }
        self._assert_duplicate_question_invariants(0, "control", good_duplicate_question)
        single_option = copy.deepcopy(good_duplicate_question)
        single_option["questions"][0]["options"] = single_option["questions"][0]["options"][:1]
        with self.assertRaises(AssertionError):
            self._assert_duplicate_question_invariants(0, "control", single_option)
        blocking_recommended = copy.deepcopy(good_duplicate_question)
        blocking_recommended["questions"][0]["blocking"] = True
        with self.assertRaises(AssertionError):
            self._assert_duplicate_question_invariants(0, "control", blocking_recommended)
        wrong_label = copy.deepcopy(good_duplicate_question)
        wrong_label["verdicts"]["2"]["reason"] = "duplicate"
        with self.assertRaises(AssertionError):
            self._assert_duplicate_question_invariants(0, "control", wrong_label)

        # A box destination with a reason that disagrees with the preview text
        # is rejected by the consistency invariant.
        box_view = {
            "plan": {"tasks": [{
                "id": "box:1", "kind": "box", "item_id": 1, "card_id": broken_card.id,
                "to": {"kind": "box", "binder_id": self.box.id}, "reason": "full",
            }]},
            "verdicts": {"1": {
                "item_id": 1, "verdict": "new", "question": None, "section": "fire",
                "place": None, "box_reason": "declined",
                "box_binder_id": self.box.id,
            }},
        }
        with self.assertRaises(AssertionError):
            self.assert_plan_view_invariants(0, "control", box_view, setup)

    def binders_first(self):
        return self.add_binder("Control Binder", 2, {"1": "fire"})


@unittest.skipUnless(INVARIANT_DEPS, "backend test dependencies are not installed")
class SortInvariantsPostgresTests(SortInvariantCases):
    requires_postgres = True

    def test_seeded_sort_guide_invariants_postgres(self):
        seeds = int(os.environ.get("SORT_INVARIANT_PG_SEEDS", "2"))
        for seed in range(seeds):
            if seed:
                self.tearDown()
                self.setUp()
            with self.subTest(seed=seed):
                self.run_sort_guide_seed(seed)

    def test_seeded_organise_invariants_postgres(self):
        seeds = int(os.environ.get("SORT_INVARIANT_PG_SEEDS", "2"))
        for seed in range(seeds):
            if seed:
                self.tearDown()
                self.setUp()
            with self.subTest(seed=seed):
                self.run_organise_seed(seed)


if __name__ == "__main__":
    unittest.main()
