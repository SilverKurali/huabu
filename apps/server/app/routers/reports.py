"""举报：内容治理。用户举报不当作品，管理后台可见并可处理。"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Project, Report, User
from ..schemas import ReportIn, ReportOut

router = APIRouter(prefix="/api", tags=["reports"])


def _require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"}
        )
    return user


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


@router.post("/reports", response_model=ReportOut, status_code=201)
def create_report(
    body: ReportIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ReportOut:
    """举报一个已分享的作品（project）。同一用户对同一作品只记一次。"""
    if body.target_type != "project":
        raise HTTPException(
            status_code=422, detail={"code": "invalid_target", "message": "只支持举报 project"}
        )
    reason = body.reason.strip()
    if not reason:
        raise HTTPException(
            status_code=422, detail={"code": "empty_reason", "message": "请填写举报原因"}
        )

    project = session.scalar(
        select(Project).where(
            Project.id == body.target_id,
            Project.deleted_at.is_(None),
            Project.share_token.is_not(None),
        )
    )
    if project is None:
        raise HTTPException(
            status_code=404, detail={"code": "not_found", "message": "作品不存在或未公开"}
        )

    existing = session.scalar(
        select(Report).where(
            Report.target_type == body.target_type,
            Report.target_id == body.target_id,
            Report.reporter_id == user.id,
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=409, detail={"code": "already_reported", "message": "你已经举报过这个作品了"}
        )

    report = Report(
        target_type=body.target_type, target_id=body.target_id, reporter_id=user.id, reason=reason
    )
    session.add(report)
    session.commit()
    session.refresh(report)
    return ReportOut(id=report.id, status=report.status)


@router.get("/admin/reports")
def list_reports(
    _: User = Depends(_require_admin), session: Session = Depends(get_session)
) -> dict:
    """举报列表（管理后台）：倒序，含作品名、举报人账号和有效公开分享令牌。"""
    rows = session.execute(
        select(Report, Project.name, Project.share_token, Project.deleted_at, User.account)
        .join(Project, Project.id == Report.target_id, isouter=True)
        .join(User, User.id == Report.reporter_id)
        .order_by(Report.created_at.desc(), Report.id.desc())
    ).all()
    items = [
        {
            "id": str(r.id),
            "target_type": r.target_type,
            "target_id": str(r.target_id),
            "project_name": name or "(已删除)",
            "reporter": account,
            "reason": r.reason,
            "status": r.status,
            "created_at": _iso(r.created_at),
            "share_token": share_token if share_token and deleted_at is None else None,
        }
        for r, name, share_token, deleted_at, account in rows
    ]
    return {"items": items, "total": len(items)}


@router.post("/admin/reports/{report_id}/resolve", response_model=ReportOut)
def resolve_report(
    report_id: uuid.UUID,
    _: User = Depends(_require_admin),
    session: Session = Depends(get_session),
) -> ReportOut:
    """标记举报为已处理。"""
    report = session.get(Report, report_id)
    if report is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "举报不存在"})
    report.status = "resolved"
    session.commit()
    session.refresh(report)
    return ReportOut(id=report.id, status=report.status)
