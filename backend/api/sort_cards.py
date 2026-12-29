"""Sort new cards: binder page marks and swap protection (step 1)."""
import datetime

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import Binder, BinderPlacement, BinderWish, User
from schemas import SortBinderPatch
from services.card_sections import SECTION_SET

router = APIRouter()


def _is_collection(binder: Binder) -> bool:
    return (binder.binder_type or "collection") == "collection"


def _layout_payload(binder: Binder):
    if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
        return None
    return {
        "page_count": binder.layout_pages,
        "rows": binder.layout_rows,
        "columns": binder.layout_columns,
    }


def _page_counts(db: Session, user_id: int, binder_ids: list[int]):
    placed = {}
    wished = {}
    if not binder_ids:
        return placed, wished
    for binder_id, page, count in (
        db.query(BinderPlacement.binder_id, BinderPlacement.page, func.count(BinderPlacement.id))
        .join(Binder, Binder.id == BinderPlacement.binder_id)
        .filter(Binder.user_id == user_id, BinderPlacement.binder_id.in_(binder_ids))
        .group_by(BinderPlacement.binder_id, BinderPlacement.page)
        .all()
    ):
        placed[(binder_id, page)] = count
    for binder_id, page, count in (
        db.query(BinderWish.binder_id, BinderWish.page, func.count(BinderWish.id))
        .join(Binder, Binder.id == BinderWish.binder_id)
        .filter(Binder.user_id == user_id, BinderWish.binder_id.in_(binder_ids))
        .group_by(BinderWish.binder_id, BinderWish.page)
        .all()
    ):
        wished[(binder_id, page)] = count
    return placed, wished


def _marks(binder: Binder) -> dict:
    return binder.page_sections if isinstance(binder.page_sections, dict) else {}


def _marked_section(binder: Binder, page: int):
    marks = _marks(binder)
    section = marks.get(str(page))
    if section is None:
        section = marks.get(page)
    return section


def _binder_payload(binder: Binder, placed: dict, wished: dict) -> dict:
    layout = _layout_payload(binder)
    pages = []
    if layout is not None:
        for page in range(1, layout["page_count"] + 1):
            pages.append({
                "page": page,
                "section": _marked_section(binder, page),
                "placed": placed.get((binder.id, page), 0),
                "wished": wished.get((binder.id, page), 0),
            })
    return {
        "id": binder.id,
        "name": binder.name,
        "color": binder.color,
        "layout": layout,
        "protected": bool(binder.sort_protected),
        "pages": pages,
    }


@router.get("/binders")
def get_sort_binders(
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    binders = (
        db.query(Binder)
        .filter(
            Binder.user_id == current_user.id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id)
        .all()
    )
    placed, wished = _page_counts(db, current_user.id, [binder.id for binder in binders])
    return {"binders": [_binder_payload(binder, placed, wished) for binder in binders]}


@router.patch("/binders/{binder_id}")
def patch_sort_binder(
    binder_id: int,
    update: SortBinderPatch,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    binder = (
        db.query(Binder)
        .filter(Binder.id == binder_id, Binder.user_id == current_user.id)
        .with_for_update(of=Binder)
        .first()
    )
    if not binder:
        raise HTTPException(status_code=404, detail="Binder not found")
    if not _is_collection(binder):
        raise HTTPException(status_code=409, detail="Only collection binders can be marked")

    page_changes = {}
    if update.pages is not None:
        layout = _layout_payload(binder)
        if layout is None:
            raise HTTPException(status_code=409, detail="Pages are off for this binder")
        for raw_page, raw_section in update.pages.items():
            try:
                page = int(str(raw_page))
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=422, detail="Invalid page number") from exc
            if str(raw_page).strip() != str(page) or page < 1 or page > layout["page_count"]:
                raise HTTPException(status_code=422, detail="Page is outside this binder")
            if raw_section is not None and raw_section not in SECTION_SET:
                raise HTTPException(status_code=422, detail="Unknown section")
            page_changes[page] = raw_section

    if page_changes:
        merged = dict(_marks(binder))
        for page, section in page_changes.items():
            key = str(page)
            if section is None:
                merged.pop(key, None)
            else:
                merged[key] = section
        binder.page_sections = merged
    if update.protected is not None:
        binder.sort_protected = bool(update.protected)
    binder.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(binder)
    placed, wished = _page_counts(db, current_user.id, [binder.id])
    return _binder_payload(binder, placed, wished)
