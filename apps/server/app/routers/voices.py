"""音色收藏：把常用音色固定下来跨项目复用。

音色来自模型的 voices（动态），这里只做收藏快照（voice_label 冗余存储，
模型下架也能显示名字）。纯工程、可验证。
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import User, VoiceFavorite
from ..schemas import VoiceFavoriteIn, VoiceFavoriteOut

router = APIRouter(prefix="/api/voices", tags=["voices"])


def _iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


@router.post("/favorites", status_code=201)
def favorite_voice(
    body: VoiceFavoriteIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """收藏音色（幂等：已收藏返回已有）。"""
    voice_id = body.voice_id.strip()
    if not voice_id:
        raise HTTPException(
            status_code=422, detail={"code": "invalid_voice", "message": "音色 ID 不能为空"}
        )
    existing = session.scalar(
        select(VoiceFavorite).where(
            VoiceFavorite.user_id == user.id, VoiceFavorite.voice_id == voice_id
        )
    )
    if existing is not None:
        return {"voice_id": existing.voice_id}
    fav = VoiceFavorite(user_id=user.id, voice_id=voice_id, voice_label=body.voice_label.strip())
    session.add(fav)
    session.commit()
    return {"voice_id": fav.voice_id}


@router.delete("/favorites/{voice_id}", status_code=204)
def unfavorite_voice(
    voice_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """取消收藏（未收藏 404）。"""
    existing = session.scalar(
        select(VoiceFavorite).where(
            VoiceFavorite.user_id == user.id, VoiceFavorite.voice_id == voice_id
        )
    )
    if existing is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "未收藏该音色"})
    session.delete(existing)
    session.commit()


@router.get("/favorites", response_model=list[VoiceFavoriteOut])
def list_favorites(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[VoiceFavoriteOut]:
    """我的收藏列表（倒序）。"""
    rows = session.scalars(
        select(VoiceFavorite)
        .where(VoiceFavorite.user_id == user.id)
        .order_by(VoiceFavorite.created_at.desc())
    ).all()
    return [
        VoiceFavoriteOut(voice_id=f.voice_id, voice_label=f.voice_label, created_at=_iso(f.created_at))
        for f in rows
    ]
