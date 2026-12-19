"""站内公告：管理员发布广播公告，用户查看并标已读。"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Announcement, AnnouncementRead, User
from ..schemas import AnnouncementIn, AnnouncementOut
from .admin import require_admin

router = APIRouter(prefix="/api", tags=["announcements"])


def _iso(value: datetime | None) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


@router.get("/announcements")
def list_announcements(
    user: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> dict:
    """当前用户可见的公告列表（倒序），带已读状态与未读数。"""
    announcements = session.execute(
        select(Announcement).order_by(Announcement.created_at.desc(), Announcement.id.desc())
    ).scalars().all()

    read_ids: set[uuid.UUID] = set()
    if announcements:
        ids = [a.id for a in announcements]
        read_rows = session.execute(
            select(AnnouncementRead.announcement_id).where(
                AnnouncementRead.user_id == user.id,
                AnnouncementRead.announcement_id.in_(ids),
            )
        ).scalars().all()
        read_ids = set(read_rows)

    items = [
        {
            "id": str(a.id),
            "title": a.title,
            "content": a.content,
            "created_at": _iso(a.created_at),
            "read": a.id in read_ids,
        }
        for a in announcements
    ]
    return {"items": items, "total": len(items), "unread": sum(1 for i in items if not i["read"])}


@router.post("/announcements/{announcement_id}/read")
def mark_read(
    announcement_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """标记公告已读（幂等）。"""
    announcement = session.get(Announcement, announcement_id)
    if announcement is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "公告不存在"})

    existing = session.execute(
        select(AnnouncementRead.id).where(
            AnnouncementRead.user_id == user.id,
            AnnouncementRead.announcement_id == announcement_id,
        )
    ).scalar_one_or_none()
    if existing is None:
        session.add(AnnouncementRead(user_id=user.id, announcement_id=announcement_id))
        session.commit()
    return {"ok": True}


@router.get("/admin/announcements")
def list_admin_announcements(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """公告列表（管理后台）：倒序。"""
    rows = session.execute(
        select(Announcement).order_by(Announcement.created_at.desc(), Announcement.id.desc())
    ).scalars().all()
    return {
        "items": [
            {
                "id": str(a.id),
                "title": a.title,
                "content": a.content,
                "created_at": _iso(a.created_at),
            }
            for a in rows
        ],
        "total": len(rows),
    }


@router.post("/admin/announcements", response_model=AnnouncementOut, status_code=201)
def create_announcement(
    body: AnnouncementIn,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> AnnouncementOut:
    """发布公告（广播给所有用户）。"""
    title = body.title.strip()
    content = body.content.strip()
    if not title or not content:
        raise HTTPException(
            status_code=422, detail={"code": "empty_field", "message": "标题和内容都不能为空"}
        )

    announcement = Announcement(title=title, content=content)
    session.add(announcement)
    session.commit()
    session.refresh(announcement)
    return AnnouncementOut(
        id=announcement.id,
        title=announcement.title,
        content=announcement.content,
        created_at=_iso(announcement.created_at),
    )


@router.delete("/admin/announcements/{announcement_id}")
def delete_announcement(
    announcement_id: uuid.UUID,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """删除公告，并级联删除其已读记录。"""
    announcement = session.get(Announcement, announcement_id)
    if announcement is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "公告不存在"})

    session.execute(
        delete(AnnouncementRead).where(AnnouncementRead.announcement_id == announcement_id)
    )
    session.delete(announcement)
    session.commit()
    return {"ok": True}
