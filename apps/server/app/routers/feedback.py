"""意见反馈：登录用户提交建议/问题，管理后台查看并标记处理状态。"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Feedback, User
from ..schemas import FeedbackIn, FeedbackOut, FeedbackUpdateIn
from .admin import require_admin

router = APIRouter(prefix="/api", tags=["feedback"])


def _iso(value: datetime | None) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


@router.post("/feedback", response_model=FeedbackOut, status_code=201)
def create_feedback(
    body: FeedbackIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> FeedbackOut:
    """提交一条意见反馈。联系方式缺省回填账号邮箱。"""
    content = body.content.strip()
    if not content:
        raise HTTPException(
            status_code=422, detail={"code": "empty_content", "message": "请填写反馈内容"}
        )
    contact = (body.contact or "").strip() or user.email or ""

    feedback = Feedback(user_id=user.id, content=content, contact=contact)
    session.add(feedback)
    session.commit()
    session.refresh(feedback)
    return FeedbackOut(
        id=feedback.id,
        content=feedback.content,
        contact=feedback.contact,
        status=feedback.status,
        created_at=_iso(feedback.created_at),
    )


@router.get("/admin/feedback")
def list_feedback(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """反馈列表（管理后台）：倒序，含提交人账号。"""
    rows = session.execute(
        select(Feedback, User.account)
        .join(User, User.id == Feedback.user_id)
        .order_by(Feedback.created_at.desc(), Feedback.id.desc())
    ).all()
    items = [
        {
            "id": str(f.id),
            "account": account,
            "content": f.content,
            "contact": f.contact,
            "status": f.status,
            "created_at": _iso(f.created_at),
        }
        for f, account in rows
    ]
    return {"items": items, "total": len(items)}


@router.put("/admin/feedback/{feedback_id}", response_model=FeedbackOut)
def update_feedback(
    feedback_id: uuid.UUID,
    body: FeedbackUpdateIn,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> FeedbackOut:
    """更新反馈处理状态（pending / resolved）。"""
    feedback = session.get(Feedback, feedback_id)
    if feedback is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "反馈不存在"})
    feedback.status = body.status
    session.commit()
    session.refresh(feedback)
    return FeedbackOut(
        id=feedback.id,
        content=feedback.content,
        contact=feedback.contact,
        status=feedback.status,
        created_at=_iso(feedback.created_at),
    )
