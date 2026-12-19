"""站内私信（R81）：管理员定向发给单个用户，用户在个人中心查看并标已读。

与公告的差别：公告广播给所有人、已读按 (user, announcement) 单独记；
私信一对一，已读状态直接落在消息行的 ``read_at``（可空 = 未读）。
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Message, User
from ..schemas import MessageIn, MessageOut
from .admin import require_admin

router = APIRouter(prefix="/api", tags=["messages"])


def _iso(value: datetime | None) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _message_item(m: Message) -> dict:
    return {
        "id": str(m.id),
        "title": m.title,
        "content": m.content,
        "read": m.read_at is not None,
        "created_at": _iso(m.created_at),
    }


@router.get("/me/messages")
def list_my_messages(
    user: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> dict:
    """当前用户的私信列表（倒序），带未读数。"""
    rows = session.execute(
        select(Message)
        .where(Message.recipient_id == user.id)
        .order_by(Message.created_at.desc(), Message.id.desc())
    ).scalars().all()

    items = [_message_item(m) for m in rows]
    return {
        "items": items,
        "total": len(items),
        "unread": sum(1 for i in items if not i["read"]),
    }


@router.post("/me/messages/{message_id}/read")
def mark_message_read(
    message_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """标记私信已读（幂等）。只能标记发给自己的信，不泄露他人消息的存在。"""
    message = session.get(Message, message_id)
    if message is None or message.recipient_id != user.id:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "私信不存在"})

    if message.read_at is None:
        message.read_at = datetime.now(timezone.utc)
        session.commit()
    return {"ok": True}


@router.get("/admin/messages")
def list_admin_messages(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """已发私信列表（管理后台）：倒序，附收信人账号。"""
    rows = session.execute(
        select(Message, User.account)
        .join(User, Message.recipient_id == User.id)
        .order_by(Message.created_at.desc(), Message.id.desc())
    ).all()

    items = [
        {**_message_item(m), "recipient_account": account}
        for m, account in rows
    ]
    return {"items": items, "total": len(items)}


@router.post("/admin/messages", response_model=MessageOut, status_code=201)
def create_message(
    body: MessageIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> MessageOut:
    """管理员给指定用户发私信（按账号）。"""
    recipient = session.execute(
        select(User).where(User.account == body.recipient_account.strip())
    ).scalar_one_or_none()
    if recipient is None:
        raise HTTPException(
            status_code=404, detail={"code": "recipient_not_found", "message": "该账号不存在"}
        )

    title = body.title.strip()
    content = body.content.strip()
    if not title or not content:
        raise HTTPException(
            status_code=422, detail={"code": "empty_field", "message": "标题和内容都不能为空"}
        )

    message = Message(
        sender_id=admin.id,
        recipient_id=recipient.id,
        title=title,
        content=content,
    )
    session.add(message)
    session.commit()
    session.refresh(message)
    return MessageOut(
        id=message.id,
        title=message.title,
        content=message.content,
        created_at=_iso(message.created_at),
    )


@router.delete("/admin/messages/{message_id}")
def delete_message(
    message_id: uuid.UUID,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """删除私信（管理后台治理）。"""
    message = session.get(Message, message_id)
    if message is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "私信不存在"})

    session.delete(message)
    session.commit()
    return {"ok": True}
