"""运营侧案例审核（契约 ``docs/specs/2026-12-02-case-publish.md`` §3.2）。

- ``GET  /api/admin/case-submissions?status=&cursor=&size=`` 待审/全部列表
- ``POST /api/admin/case-submissions/{id}/approve``           通过（立刻出现在案例库）
- ``POST /api/admin/case-submissions/{id}/reject``  body ``{reason}``  驳回（作者能看到理由）

三条规矩：

1. **只有 pending 能审**。终态再点一次回 409 ``already_reviewed``，而不是"再写一遍"——
   并发两个运营同时点通过时，后一个必须知道结果已经定了（界面收到 409 要刷新列表）。
2. **审计与业务写同一个事务**：``record_manual_audit`` 在 ``commit`` 之前 flush，
   审计写失败则状态一起回滚，不会出现"通过了但没记录谁审的"。
3. **审核只改状态，不改内容**：通过/驳回都不动 ``workflow_json`` 与封面，
   要改内容必须作者重新发布（发布即回到 pending，重新排队）。
"""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import admin_listing, case_publish
from ..admin_actions import record_manual_audit
from ..db import get_session
from ..models import CaseSubmission, User
from .admin import require_admin

router = APIRouter(prefix="/api/admin/case-submissions", tags=["admin"])

#: 审计里的动作名（``case.`` 前缀让"最近操作"一次查询能筛出本页动作）
ACTION_APPROVE = "case.approve"
ACTION_REJECT = "case.reject"

#: 列表单页默认/上限
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


class RejectIn(BaseModel):
    """驳回理由。

    类型放宽的理由同作者侧：``invalid_reason`` 是我们自己的错误码，
    不能被 pydantic 的英文 422 列表替换掉。
    """

    reason: object = None


class ReviewOut(BaseModel):
    id: str
    status: str
    reviewed_at: str | None = None
    reject_reason: str = ""


def _not_found() -> HTTPException:
    return HTTPException(
        status_code=404,
        detail={"code": "not_found", "message": "找不到这条发布：作者可能已撤回"},
    )


def _load(session: Session, submission_id: str) -> CaseSubmission:
    try:
        parsed = uuid.UUID(submission_id)
    except (TypeError, ValueError, AttributeError):
        raise _not_found() from None
    row = session.get(CaseSubmission, parsed)
    if row is None:
        raise _not_found()
    return row


def _already_reviewed(row: CaseSubmission) -> HTTPException:
    label = "已通过" if row.status == case_publish.STATUS_APPROVED else "已驳回"
    return HTTPException(
        status_code=409,
        detail={
            "code": "already_reviewed",
            "message": f"这条发布已经审过了（当前{label}），作者重新发布后会重新排队",
        },
    )


def _products(session: Session, row: CaseSubmission) -> dict[str, str]:
    """这个画布第一个图片/视频节点的产物（封面与成片地址都从它来）。"""
    key = str(case_publish.canvas_uuid(row.canvas_id))
    return case_publish.canvas_products(session, [row.canvas_id]).get(key, {})


def _row_view(session: Session, row: CaseSubmission, account: str) -> dict:
    products = _products(session, row)
    return case_publish.submission_view(
        row,
        account=account,
        cover_url=case_publish.cover_url_of(session, row, products),
        final_output=case_publish.final_output_of(products),
    )


@router.get("")
def list_submissions(
    status: str | None = None,
    cursor: str | None = None,
    page: int = Query(1),
    size: int = Query(DEFAULT_PAGE_SIZE),
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """提交列表：默认全部，``status`` 可筛 ``pending``/``approved``/``rejected``。

    形状与任务/账本列表一致（``items`` + 有上限的 ``total`` + ``next_cursor``），
    后台的分页组件是同一个。
    """
    if status is not None and status not in case_publish.STATUSES:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_status",
                "message": f"未知状态：{status}；可选 {'/'.join(case_publish.STATUSES)}",
            },
        )
    conds = [CaseSubmission.status == status] if status else []
    total, capped = admin_listing.capped_count(session, CaseSubmission, conds)
    size = admin_listing.page_size(size, default=DEFAULT_PAGE_SIZE, maximum=MAX_PAGE_SIZE)

    ordered = select(CaseSubmission).where(*conds)
    cursor_cond = admin_listing.cursor_condition(
        session, CaseSubmission.created_at, CaseSubmission.id, cursor
    )
    probe = size + 1
    if cursor_cond is not None:
        rows = list(
            session.scalars(
                ordered.where(cursor_cond)
                .order_by(CaseSubmission.created_at.desc(), CaseSubmission.id.desc())
                .limit(probe)
            )
        )
        page = 1
    else:
        if page < 1:
            page = 1
        rows = list(
            session.scalars(
                ordered.order_by(CaseSubmission.created_at.desc(), CaseSubmission.id.desc())
                .offset((page - 1) * size)
                .limit(probe)
            )
        )
    has_more = len(rows) > size
    rows = rows[:size]

    accounts: dict[uuid.UUID, str] = {}
    if rows:
        for account_row in session.scalars(
            select(User).where(User.id.in_({row.owner_id for row in rows}))
        ).all():
            accounts[account_row.id] = account_row.account
    next_cursor = (
        admin_listing.encode_cursor(rows[-1].created_at, rows[-1].id)
        if has_more and rows
        else None
    )
    return {
        "items": [_row_view(session, row, accounts.get(row.owner_id, "")) for row in rows],
        "total": total,
        "total_capped": capped,
        "page": page,
        "size": size,
        "next_cursor": next_cursor,
        "status": status,
    }


@router.post("/{submission_id}/approve", response_model=ReviewOut)
def approve_submission(
    submission_id: str,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> ReviewOut:
    """通过：状态转 ``approved``，案例库下一次请求就能看到它。"""
    row = _load(session, submission_id)
    if row.status != case_publish.STATUS_PENDING:
        raise _already_reviewed(row)
    before = row.status
    row.status = case_publish.STATUS_APPROVED
    row.reject_reason = ""
    row.reviewed_at = case_publish.utcnow()
    row.reviewer_id = admin.id
    record_manual_audit(
        session,
        actor=admin,
        action=ACTION_APPROVE,
        summary=f"通过案例发布：{row.title}",
        changes=[
            {"target_id": str(row.id), "before": before, "after": row.status},
        ],
    )
    session.commit()
    session.refresh(row)
    return ReviewOut(
        id=str(row.id),
        status=row.status,
        reviewed_at=case_publish.iso_utc(row.reviewed_at),
        reject_reason=row.reject_reason or "",
    )


@router.post("/{submission_id}/reject", response_model=ReviewOut)
def reject_submission(
    submission_id: str,
    body: RejectIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> ReviewOut:
    """驳回：必须给理由（≤200 字），理由会原样显示给作者。"""
    reason = str(body.reason or "").strip()
    if not 1 <= len(reason) <= case_publish.REASON_MAX:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_reason",
                "message": f"驳回理由必填，最多 {case_publish.REASON_MAX} 个字",
            },
        )
    row = _load(session, submission_id)
    if row.status != case_publish.STATUS_PENDING:
        raise _already_reviewed(row)
    before = row.status
    row.status = case_publish.STATUS_REJECTED
    row.reject_reason = reason
    row.reviewed_at = case_publish.utcnow()
    row.reviewer_id = admin.id
    record_manual_audit(
        session,
        actor=admin,
        action=ACTION_REJECT,
        summary=f"驳回案例发布：{row.title}；理由：{reason}",
        changes=[
            {"target_id": str(row.id), "before": before, "after": row.status},
        ],
    )
    session.commit()
    session.refresh(row)
    return ReviewOut(
        id=str(row.id),
        status=row.status,
        reviewed_at=case_publish.iso_utc(row.reviewed_at),
        reject_reason=row.reject_reason or "",
    )
