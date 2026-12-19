"""活动 / 比赛：浏览、详情、投稿、投稿列表。

对标 LibTV 的 /events/*（AI 视频节、动漫大赛、导演挑战）。活动由管理后台/种子
创建，客户端只做「浏览 + 详情 + 投稿」；投稿 = 关联一个自己的项目。
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Event, EventEntry, Project, User
from ..schemas import EventEntryIn, EventEntryOut, EventOut

router = APIRouter(prefix="/api/events", tags=["events"])

_STATUS_ORDER = {"ongoing": 0, "upcoming": 1, "ended": 2}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _status(event: Event) -> str:
    now = _now()
    start = event.start_at
    end = event.end_at
    if start.tzinfo is None:
        start = start.replace(tzinfo=timezone.utc)
    if end.tzinfo is None:
        end = end.replace(tzinfo=timezone.utc)
    if now < start:
        return "upcoming"
    if now > end:
        return "ended"
    return "ongoing"


def _iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _entry_counts(session: Session, event_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    if not event_ids:
        return {}
    rows = session.execute(
        select(EventEntry.event_id, func.count())
        .where(EventEntry.event_id.in_(event_ids))
        .group_by(EventEntry.event_id)
    ).all()
    return {r[0]: int(r[1]) for r in rows}


def _event_out(event: Event, entry_count: int = 0) -> EventOut:
    return EventOut(
        id=event.id,
        name=event.name,
        description=event.description,
        cover_asset_id=event.cover_asset_id,
        start_at=_iso(event.start_at),
        end_at=_iso(event.end_at),
        status=_status(event),
        entry_count=entry_count,
    )


@router.get("", response_model=list[EventOut])
def list_events(session: Session = Depends(get_session)) -> list[EventOut]:
    """活动列表（公开）：进行中 / 未开始在前，已结束在后。"""
    events = session.scalars(select(Event).order_by(Event.start_at.desc())).all()
    counts = _entry_counts(session, [e.id for e in events])
    items = [_event_out(e, counts.get(e.id, 0)) for e in events]
    items.sort(key=lambda x: _STATUS_ORDER.get(x.status, 3))
    return items


@router.get("/{event_id}", response_model=EventOut)
def get_event(event_id: uuid.UUID, session: Session = Depends(get_session)) -> EventOut:
    event = session.get(Event, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "活动不存在"})
    count = session.scalar(
        select(func.count()).select_from(EventEntry).where(EventEntry.event_id == event.id)
    ) or 0
    return _event_out(event, int(count))


@router.post("/{event_id}/enter", response_model=EventEntryOut, status_code=201)
def enter_event(
    event_id: uuid.UUID,
    body: EventEntryIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> EventEntryOut:
    event = session.get(Event, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "活动不存在"})
    if _status(event) == "ended":
        raise HTTPException(status_code=400, detail={"code": "event_ended", "message": "活动已结束，不能再投稿"})

    project = session.scalar(
        select(Project).where(
            Project.id == body.project_id, Project.deleted_at.is_(None)
        )
    )
    if project is None:
        raise HTTPException(status_code=404, detail={"code": "project_not_found", "message": "项目不存在"})
    if project.owner_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "只能投稿自己的项目"})

    existing = session.scalar(
        select(EventEntry).where(
            EventEntry.event_id == event.id, EventEntry.project_id == project.id
        )
    )
    if existing is not None:
        raise HTTPException(status_code=409, detail={"code": "already_entered", "message": "这个项目已经投过稿了"})

    entry = EventEntry(event_id=event.id, project_id=project.id, user_id=user.id)
    session.add(entry)
    session.commit()
    session.refresh(entry)
    return EventEntryOut(
        id=entry.id,
        project_id=entry.project_id,
        project_name=project.name,
        author=user.account,
        created_at=_iso(entry.created_at),
    )


@router.get("/{event_id}/entries", response_model=list[EventEntryOut])
def list_entries(
    event_id: uuid.UUID, session: Session = Depends(get_session)
) -> list[EventEntryOut]:
    event = session.get(Event, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "活动不存在"})

    rows = session.execute(
        select(EventEntry, Project.name, User.account)
        .join(Project, Project.id == EventEntry.project_id)
        .join(User, User.id == EventEntry.user_id)
        .where(EventEntry.event_id == event.id)
        .order_by(EventEntry.created_at.desc())
    ).all()
    return [
        EventEntryOut(
            id=e.id,
            project_id=e.project_id,
            project_name=name,
            author=account,
            created_at=_iso(e.created_at),
        )
        for e, name, account in rows
    ]
