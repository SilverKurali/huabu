"""管理控制台只读查询：任务、账本、Agent 操作记录。

与 ``routers/admin.py`` 分开的理由：那个文件由钱包/计费会话维护，本轮不要抢改。
这里只读，不写任何业务状态，也不引入新表。

三条与钱包会话的边界：
- 任务/账本的钱包维度用 ``Task.wallet`` / ``Ledger.wallet|bucket``，由钱包会话加列；
- **不做**取消/重试（服务端没有这些能力，界面也不该出现这些按钮）；
- 账本页面是"对账"用的，所以原样暴露 ``ref_type/ref_id/balance_after``，
  不美化、不聚合——运营要能看到"这一笔是谁、为什么"。
"""

import csv
import io
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import admin_listing
from ..admin_control_models import AdminActionAudit
from ..db import get_session
from ..deps import get_current_user
from ..models import Ledger, Task, User

router = APIRouter(prefix="/api/admin/console", tags=["admin-console"])

#: 一页最多 200 条。不做 422 拒绝，直接夹住——运营手滑输个 100000 不该看到报错。
MAX_PAGE_SIZE = 200
DEFAULT_PAGE_SIZE = 20


def require_admin(user: User = Depends(get_current_user)) -> User:
    """与 ``routers/admin.require_admin`` 同义。

    这里重复四行而不是 import，是因为 ``routers/admin.py`` 由另一个会话在改；
    管理控制台的权限判定不该跟着那个文件的并发编辑一起漂。
    """
    if user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"}
        )
    return user


def _page(page: int, size: int) -> tuple[int, int]:
    if page < 1:
        page = 1
    if size < 1:
        size = DEFAULT_PAGE_SIZE
    return page, min(size, MAX_PAGE_SIZE)


def _parse_uuid(raw: str | None, field: str) -> uuid.UUID | None:
    if not raw:
        return None
    try:
        return uuid.UUID(raw)
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=400, detail={"code": "invalid_filter", "message": f"{field} 不是合法的编号"}
        )


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:  # SQLite 取回来是 naive UTC
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _account_map(session: Session, user_ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not user_ids:
        return {}
    rows = session.scalars(select(User).where(User.id.in_(user_ids)))
    return {u.id: u.account for u in rows}


def _task_conds(q: str | None, status: str | None, wallet: str | None) -> list:
    conds = []
    if status:
        conds.append(Task.status == status)
    if wallet:
        if wallet not in ("paid", "free"):
            raise HTTPException(
                status_code=400, detail={"code": "invalid_filter", "message": "wallet 只能是 paid 或 free"}
            )
        conds.append(Task.wallet == wallet)
    if q:
        needle = f"%{q.strip()}%"
        # 关键词只匹配"人能看到的东西"：账号、模型名、错误码。不匹配 id（uuid 搜不出意义）
        conds.append(
            or_(
                Task.model_id.ilike(needle),
                Task.error_code.ilike(needle),
                Task.error_message.ilike(needle),
                Task.user_id.in_(select(User.id).where(User.account.ilike(needle))),
            )
        )
    return conds


def _ledger_conds(q: str | None, wallet: str | None, kind: str | None, user_id: str | None) -> list:
    conds = []
    target_user = _parse_uuid(user_id, "user_id")
    if target_user is not None:
        conds.append(Ledger.user_id == target_user)
    if wallet:
        if wallet not in ("paid", "free"):
            raise HTTPException(
                status_code=400, detail={"code": "invalid_filter", "message": "wallet 只能是 paid 或 free"}
            )
        conds.append(Ledger.wallet == wallet)
    if kind:
        conds.append(Ledger.kind == kind)
    if q:
        needle = f"%{q.strip()}%"
        conds.append(
            or_(
                Ledger.ref_id.ilike(needle),
                Ledger.note.ilike(needle),
                Ledger.ref_type.ilike(needle),
                Ledger.user_id.in_(select(User.id).where(User.account.ilike(needle))),
            )
        )
    return conds


#: CSV 导出行数上限：防止误点把整库打进一个请求（运营导出都是对账/排错，万行足够）
EXPORT_MAX_ROWS = 10000


def _csv_response(filename: str, header: list[str], rows: list[list[str]]) -> StreamingResponse:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(header)
    writer.writerows(rows)
    # BOM：Excel 打开 UTF-8 CSV 不乱码
    data = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return StreamingResponse(
        iter([data]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------- 任务 ----------


@router.get("/tasks")
def list_tasks(
    q: str | None = None,
    status: str | None = None,
    wallet: str | None = None,
    page: int = Query(1),
    size: int = Query(DEFAULT_PAGE_SIZE),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    page, size = _page(page, size)
    stmt = select(Task)
    count_stmt = select(func.count()).select_from(Task)

    conds = _task_conds(q, status, wallet)
    for cond in conds:
        stmt = stmt.where(cond)
        count_stmt = count_stmt.where(cond)

    total = session.scalar(count_stmt) or 0
    rows = list(
        session.scalars(
            stmt.order_by(Task.created_at.desc(), Task.id.desc())
            .offset((page - 1) * size)
            .limit(size)
        )
    )
    accounts = _account_map(session, {t.user_id for t in rows})

    items = [
        {
            "id": str(t.id),
            "user_id": str(t.user_id),
            "account": accounts.get(t.user_id, "(已删除)"),
            "model_id": t.model_id,
            "model_uid": str(t.model_uid) if t.model_uid else None,
            "wallet": getattr(t, "wallet", "paid") or "paid",
            "status": t.status,
            "credit_cost": int(t.credit_cost or 0),
            "error_code": t.error_code,
            "error_message": t.error_message,
            "created_at": _iso(t.created_at),
            "finished_at": _iso(t.finished_at),
            "latency_ms": int(t.latency_ms or 0),
            "asset_id": str(t.asset_id) if t.asset_id else None,
        }
        for t in rows
    ]
    return {"items": items, "total": total, "page": page, "size": size}


@router.get("/tasks/export")
def export_tasks(
    q: str | None = None,
    status: str | None = None,
    wallet: str | None = None,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """任务列表导出 CSV：与列表同一套筛选，不分页（上限 EXPORT_MAX_ROWS）。"""
    conds = _task_conds(q, status, wallet)
    rows = list(
        session.scalars(
            select(Task)
            .where(*conds)
            .order_by(Task.created_at.desc(), Task.id.desc())
            .limit(EXPORT_MAX_ROWS)
        )
    )
    accounts = _account_map(session, {t.user_id for t in rows})
    header = ["ID", "用户", "模型", "钱包", "状态", "积分", "错误码", "错误信息", "创建时间", "完成时间", "耗时ms"]
    data = [
        [
            str(t.id),
            accounts.get(t.user_id, ""),
            t.model_id,
            getattr(t, "wallet", "paid") or "paid",
            t.status,
            str(int(t.credit_cost or 0)),
            t.error_code or "",
            t.error_message or "",
            _iso(t.created_at) or "",
            _iso(t.finished_at) or "",
            str(int(t.latency_ms or 0)),
        ]
        for t in rows
    ]
    return _csv_response("tasks.csv", header, data)


# ---------- 账本 ----------


@router.get("/ledger")
def list_ledger(
    q: str | None = None,
    wallet: str | None = None,
    kind: str | None = None,
    user_id: str | None = None,
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    cursor: str | None = None,
    page: int = Query(1),
    size: int = Query(DEFAULT_PAGE_SIZE),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """账本流水（对账用）：时间窗 + 游标翻页 + 有上限的总数。

    为什么不保留"无参数就扫全表"：账本 1.1 万行/天，``ORDER BY created_at DESC``
    再 ``COUNT(*)`` 是每次开页面全表走一遍。现在的默认口径是**近 7 天（Asia/Shanghai）**，
    响应里回显实际生效的窗口；要全量就显式 ``window=all``。

    向后兼容：``page`` / ``size`` / OFFSET 语义原样保留（不传 cursor 就是老行为），
    额外多出 ``cursor`` / ``next_cursor`` / ``total_capped`` 与窗口字段。
    """
    effective = admin_listing.resolve_window(
        window=window, date_from=date_from, date_to=date_to
    )
    if q and effective.is_all:
        # 关键词是 ilike '%q%'，全时间窗等于全表扫描 —— 拒绝比悄悄慢下去诚实
        raise HTTPException(
            status_code=400,
            detail={
                "code": "keyword_requires_window",
                "message": "关键词检索需要时间窗（默认近 7 天已满足，请勿选「全部时间」）",
            },
        )

    conds = admin_listing.window_conditions(session, Ledger.created_at, effective)
    conds.extend(_ledger_conds(q, wallet, kind, user_id))

    total, capped = admin_listing.capped_count(session, Ledger, conds)
    page, size = _page(page, size)

    ordered = select(Ledger).where(*conds)
    cursor_cond = admin_listing.cursor_condition(
        session, Ledger.created_at, Ledger.id, cursor
    )
    # 多取一行当"还有没有下一页"的探针，避免最后一页刚好满时前端多请求一次空页
    probe = size + 1
    if cursor_cond is not None:
        # 游标优先：OFFSET 在 10 万行以后每翻一页都要重走前面的行
        rows = list(
            session.scalars(
                ordered.where(cursor_cond)
                .order_by(Ledger.created_at.desc(), Ledger.id.desc())
                .limit(probe)
            )
        )
        page = 1
    else:
        rows = list(
            session.scalars(
                ordered.order_by(Ledger.created_at.desc(), Ledger.id.desc())
                .offset((page - 1) * size)
                .limit(probe)
            )
        )
    has_more = len(rows) > size
    rows = rows[:size]
    next_cursor = (
        admin_listing.encode_cursor(rows[-1].created_at, rows[-1].id)
        if has_more and rows
        else None
    )
    accounts = _account_map(session, {r.user_id for r in rows})

    items = [
        {
            "id": str(r.id),
            "user_id": str(r.user_id),
            "account": accounts.get(r.user_id, "(已删除)"),
            "wallet": getattr(r, "wallet", "paid") or "paid",
            "bucket": getattr(r, "bucket", None),
            "kind": r.kind,
            "amount": int(r.amount),
            "balance_after": int(r.balance_after),
            "ref_type": r.ref_type,
            "ref_id": r.ref_id,
            "operator_id": str(r.operator_id) if r.operator_id else None,
            "note": r.note,
            "created_at": _iso(r.created_at),
        }
        for r in rows
    ]
    return {
        "items": items,
        "total": total,
        "total_capped": capped,
        "page": page,
        "size": size,
        "next_cursor": next_cursor,
        **effective.payload(),
    }


@router.get("/ledger/export")
def export_ledger(
    q: str | None = None,
    wallet: str | None = None,
    kind: str | None = None,
    user_id: str | None = None,
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """账本导出 CSV：与列表同一套筛选，不分页（上限 EXPORT_MAX_ROWS 保持不变）。

    时间窗是**可选**的：一个都不传 = 老行为（导出全部匹配流水，上限 1 万行），
    这样既不会让既有的"导出全部"悄悄缩水，又允许界面把当前窗口一起带下来。
    """
    conds = _ledger_conds(q, wallet, kind, user_id)
    if window or date_from or date_to:
        effective = admin_listing.resolve_window(
            window=window, date_from=date_from, date_to=date_to
        )
        conds = admin_listing.window_conditions(
            session, Ledger.created_at, effective
        ) + conds
    rows = list(
        session.scalars(
            select(Ledger)
            .where(*conds)
            .order_by(Ledger.created_at.desc(), Ledger.id.desc())
            .limit(EXPORT_MAX_ROWS)
        )
    )
    accounts = _account_map(session, {r.user_id for r in rows})
    header = ["ID", "用户", "钱包", "日期桶", "类型", "金额", "结余", "引用类型", "引用ID", "备注", "时间"]
    data = [
        [
            str(r.id),
            accounts.get(r.user_id, ""),
            getattr(r, "wallet", "paid") or "paid",
            getattr(r, "bucket", None) or "",
            r.kind,
            str(int(r.amount)),
            str(int(r.balance_after)),
            r.ref_type,
            r.ref_id,
            r.note or "",
            _iso(r.created_at) or "",
        ]
        for r in rows
    ]
    return _csv_response("ledger.csv", header, data)


# ---------- Agent 操作记录 ----------


@router.get("/audit")
def list_audit(
    page: int = Query(1),
    size: int = Query(DEFAULT_PAGE_SIZE),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """**只覆盖管理 Agent 经提案确认执行的动作**。

    现有 ``routers/admin.py`` 的人工改价/改设置没有审计，接口也不假装有——
    前端这一页的标题是「Agent 操作记录」，不是「操作审计」。
    """
    page, size = _page(page, size)
    total = session.scalar(select(func.count()).select_from(AdminActionAudit)) or 0
    rows = list(
        session.scalars(
            select(AdminActionAudit)
            .order_by(AdminActionAudit.created_at.desc(), AdminActionAudit.id.desc())
            .offset((page - 1) * size)
            .limit(size)
        )
    )
    items = [
        {
            "id": str(r.id),
            "actor_id": str(r.actor_id),
            "actor_account": r.actor_account,
            "source": r.source,
            "action": r.action,
            "summary": r.summary,
            "changes": r.changes_json,
            "status": r.status,
            "created_at": _iso(r.created_at),
            "proposal_id": str(r.proposal_id) if r.proposal_id else None,
        }
        for r in rows
    ]
    return {"items": items, "total": total, "page": page, "size": size}
