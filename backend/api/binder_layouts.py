"""Owner-scoped physical layout endpoints; public reads live on api.public."""
from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import User
from schemas import BinderCopyRemoval, BinderLayoutPreview, BinderLayoutUpdate, BinderLayoutUndo, BinderPlacementMove, BinderSlotFill, BinderWishClear, BinderWishSet
from services import binder_layouts as layouts

router = APIRouter()


def _write(db, operation):
    try:
        return operation()
    except Exception:
        db.rollback()
        raise


@router.get("/{binder_id}/layout")
def get_binder_layout(binder_id: int, current_user: User = Depends(get_current_user), db: Session = Depends(get_db), response: Response = None):
    if response is not None:
        response.headers["Cache-Control"] = "no-store"
    return layouts.layout_state(db, layouts.owned_binder(db, current_user.id, binder_id))


@router.post("/{binder_id}/layout/preview")
def preview_binder_layout(binder_id: int, request: BinderLayoutPreview,
                          current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return layouts.preview_layout(db, layouts.owned_binder(db, current_user.id, binder_id), request)


@router.put("/{binder_id}/layout")
def update_binder_layout(binder_id: int, request: BinderLayoutUpdate,
                         current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.configure_layout(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/placements")
def move_binder_copy(binder_id: int, request: BinderPlacementMove,
                      current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.move_copy(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/placements/fill")
def fill_binder_slot(binder_id: int, request: BinderSlotFill,
                     current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.fill_slot(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/wishes")
def set_binder_wish(binder_id: int, request: BinderWishSet,
                    current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if request.card_id:
        from api.collection import ensure_card_exists
        # May fetch and commit a catalogue card, so it runs before any lock.
        layouts.owned_binder(db, current_user.id, binder_id)
        for card_id in (request.card_id, *request.alternate_card_ids):
            ensure_card_exists(db, card_id, user_id=current_user.id)
    return _write(db, lambda: layouts.set_wish(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/wishes/clear")
def clear_binder_wish(binder_id: int, request: BinderWishClear,
                      current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.clear_wish(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/copies/remove")
def remove_binder_copy(binder_id: int, request: BinderCopyRemoval,
                        current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.remove_copy(db, current_user.id, binder_id, request))


@router.post("/{binder_id}/layout/undo")
def undo_binder_layout(binder_id: int, request: BinderLayoutUndo,
                        current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return _write(db, lambda: layouts.undo_layout(db, current_user.id, binder_id, request.expected_revision))
