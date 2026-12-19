"""任务日志的契约端点：``GET /api/admin/tasks``（列表）与 ``/summary``（窗口汇总）。

为什么不直接改 ``admin_console.list_tasks``：那个端点还被"用户详情抽屉"和 CSV 导出
在用（``page/size`` 语义），并且另一个成员正在改任务页的布局。这里的做法是
**新开一族端点、复用同一份筛选/窗口/游标实现**（``app.admin_listing``）：
老端点不动，新端点做对。

任务表比账本涨得更快（每次生成至少 1 行），所以三件事必须做：

1. **默认时间窗近 7 天**（Asia/Shanghai）：不传参数不再扫全表；
2. **游标分页**：``(created_at, id)`` 复合比较，翻到第 500 页和第 1 页同价；
3. **有上限的总数**：``count(*)`` 最多数 100001 行就停，返回 ``total_capped``，
   界面显示「≥100000」。

筛选口径（与前端 ``apps/admin/src/api.ts`` 的 ``ConsoleTaskQuery`` 一致）：
``q / status / wallet / model_id / provider / phase / only_problem / finished /
error_code / user_id`` + 时间窗。

``phase`` 的三个人话别名（"排队 / 运行 / 完成"）在这里展开成队列真实阶段常量
（见 ``app/task_queue.py`` 的 ``PHASE_*``），不自己编字符串：

- ``queued`` → ``phase='queued'``（排队等 worker）
- ``running`` → ``claimed / submitting / submitted``（worker 已接手、请求已发出）
- ``done`` → ``finalizing``（结果落库阶段）

``latency_ms`` 分位的口径写在 ``tasks_summary`` 的 docstring 里：
**对窗口内已结束任务做"最近 N 条"采样后排序取分位**，样本量随响应返回，
不假装是全量精确分位（sqlite 没有 ``percentile_cont``，全量排序在百万行上不值当）。
"""

from __future__ import annotations

import math
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import admin_listing, task_cancel
from ..admin_actions import record_manual_audit
from ..db import get_session
from ..deps import get_current_user
from ..models import Task, User

router = APIRouter(prefix="/api/admin/tasks", tags=["admin-tasks"])

MAX_PAGE_SIZE = 200
DEFAULT_PAGE_SIZE = 50

#: ``only_problem`` 里"慢"的阈值：默认 60s（图片/视频任务正常在 10–40s 之间）。
SLOW_LATENCY_MS = 60_000

#: ``phase`` 的人话别名 → ``app/task_queue.py`` 里的真实阶段常量。
PHASE_ALIASES: dict[str, tuple[str, ...]] = {
    "queued": ("queued",),
    "running": ("claimed", "submitting", "submitted"),
    "done": ("finalizing",),
    # 完整原名也接受，前端可以按需精确筛
    "claimed": ("claimed",),
    "submitting": ("submitting",),
    "submitted": ("submitted",),
    "finalizing": ("finalizing",),
}

#: 汇总接口的采样上限：最近 N 条已结束任务参与分位计算。
LATENCY_SAMPLE_CAP = 5_000

#: 汇总接口的模型/错误码 Top 条数。
MODEL_TOP_N = 20
ERROR_TOP_N = 10


def require_admin(user: User = Depends(get_current_user)) -> User:
    """与 ``admin_console.require_admin`` 同义（不跨文件依赖，免得跟着并发编辑漂）。"""
    if user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"}
        )
    return user


def _invalid(message: str) -> HTTPException:
    return HTTPException(
        status_code=400, detail={"code": "invalid_filter", "message": message}
    )


# --------------------------------------------------------------------------- #
# 筛选
# --------------------------------------------------------------------------- #


def _task_filters(
    session: Session,
    *,
    q: str | None,
    status: str | None,
    wallet: str | None,
    user_id: str | None,
    model_id: str | None,
    provider: str | None,
    phase: str | None,
    only_problem: int,
    finished: int | None,
    error_code: str | None,
    slow_ms: int,
    window: admin_listing.TimeWindow,
) -> list:
    """全部筛选条件（时间窗 + 各维度），列表与汇总共用。"""
    conds = admin_listing.window_conditions(session, Task.created_at, window)

    target_user = admin_listing.parse_uuid_or_400(user_id, "user_id")
    if target_user is not None:
        conds.append(Task.user_id == target_user)
    if status:
        conds.append(Task.status == status)
    if wallet:
        if wallet not in ("paid", "free"):
            raise _invalid("wallet 只能是 paid 或 free")
        conds.append(Task.wallet == wallet)
    if model_id:
        conds.append(Task.model_id == model_id)
    if provider:
        conds.append(Task.provider == provider)
    if error_code:
        conds.append(Task.error_code == error_code)
    if phase:
        key = phase.strip().lower()
        phases = PHASE_ALIASES.get(key)
        if phases is None:
            raise _invalid(
                "phase 只能是 queued / running / done（或 claimed / submitting / submitted / finalizing）"
            )
        if key == "done":
            # "完成"对用户的意思是"这一单结束了"，不只是队列相位到了 finalizing：
            # 终态任务（succeeded / failed）同样该被算进这一档，否则点了"完成"看到 0 条。
            conds.append(
                or_(Task.phase.in_(phases), Task.status.in_(("succeeded", "failed")))
            )
        else:
            conds.append(Task.phase.in_(phases))
    if only_problem:
        # "有问题"= 有错误码 / 失败 / 慢到不像正常。三个条件任一命中
        conds.append(
            or_(
                Task.error_code.is_not(None),
                Task.status == "failed",
                Task.latency_ms > slow_ms,
            )
        )
    if finished is not None:
        if finished not in (0, 1):
            raise _invalid("finished 只能是 0 或 1")
        conds.append(
            Task.finished_at.is_not(None) if finished == 1 else Task.finished_at.is_(None)
        )
    if q:
        needle = f"%{q.strip()}%"
        # 关键词只匹配"人能看到的东西"：账号、模型名、错误码/错误信息
        conds.append(
            or_(
                Task.model_id.ilike(needle),
                Task.error_code.ilike(needle),
                Task.error_message.ilike(needle),
                Task.user_id.in_(select(User.id).where(User.account.ilike(needle))),
            )
        )
    return conds


def _row_dict(task: Task, accounts: dict) -> dict:
    return {
        "id": str(task.id),
        "user_id": str(task.user_id),
        "account": accounts.get(task.user_id, "(已删除)"),
        "model_id": task.model_id,
        "model_uid": str(task.model_uid) if task.model_uid else None,
        "provider": getattr(task, "provider", None),
        "phase": getattr(task, "phase", None),
        "wallet": getattr(task, "wallet", "paid") or "paid",
        "status": task.status,
        "credit_cost": int(task.credit_cost or 0),
        "error_code": task.error_code,
        "error_message": task.error_message,
        "created_at": admin_listing.iso_utc(task.created_at),
        "finished_at": admin_listing.iso_utc(task.finished_at),
        "latency_ms": int(task.latency_ms or 0),
        "asset_id": str(task.asset_id) if task.asset_id else None,
    }


def _account_map(session: Session, user_ids: set) -> dict:
    if not user_ids:
        return {}
    return {
        user.id: user.account
        for user in session.scalars(select(User).where(User.id.in_(user_ids)))
    }


# --------------------------------------------------------------------------- #
# 列表
# --------------------------------------------------------------------------- #


@router.get("")
def list_tasks(
    q: str | None = None,
    status: str | None = None,
    wallet: str | None = None,
    user_id: str | None = None,
    model_id: str | None = None,
    provider: str | None = None,
    phase: str | None = None,
    only_problem: int = Query(0),
    finished: int | None = Query(None),
    error_code: str | None = None,
    slow_ms: int = Query(SLOW_LATENCY_MS),
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    cursor: str | None = None,
    page: int = Query(1),
    size: int = Query(DEFAULT_PAGE_SIZE),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """任务列表：默认近 7 天 + 游标翻页 + 有上限的总数（老端点保持原样不动）。"""
    effective = admin_listing.resolve_window(
        window=window, date_from=date_from, date_to=date_to
    )
    conds = _task_filters(
        session,
        q=q,
        status=status,
        wallet=wallet,
        user_id=user_id,
        model_id=model_id,
        provider=provider,
        phase=phase,
        only_problem=only_problem,
        finished=finished,
        error_code=error_code,
        slow_ms=slow_ms,
        window=effective,
    )

    total, capped = admin_listing.capped_count(session, Task, conds)
    size = admin_listing.page_size(size, default=DEFAULT_PAGE_SIZE, maximum=MAX_PAGE_SIZE)

    ordered = select(Task).where(*conds)
    cursor_cond = admin_listing.cursor_condition(
        session, Task.created_at, Task.id, cursor
    )
    # 多取一行当"还有没有下一页"的探针：否则最后一页刚好是满的时候，
    # 前端会多请求一次空页（白跑一个来回，还让"加载更多"闪一下空态）。
    probe = size + 1
    if cursor_cond is not None:
        rows = list(
            session.scalars(
                ordered.where(cursor_cond)
                .order_by(Task.created_at.desc(), Task.id.desc())
                .limit(probe)
            )
        )
        page = 1
    else:
        if page < 1:
            page = 1
        rows = list(
            session.scalars(
                ordered.order_by(Task.created_at.desc(), Task.id.desc())
                .offset((page - 1) * size)
                .limit(probe)
            )
        )
    has_more = len(rows) > size
    rows = rows[:size]

    accounts = _account_map(session, {task.user_id for task in rows})
    next_cursor = (
        admin_listing.encode_cursor(rows[-1].created_at, rows[-1].id)
        if has_more and rows
        else None
    )
    return {
        "items": [_row_dict(task, accounts) for task in rows],
        "total": total,
        "total_capped": capped,
        "page": page,
        "size": size,
        "next_cursor": next_cursor,
        **effective.payload(),
    }


# --------------------------------------------------------------------------- #
# 汇总
# --------------------------------------------------------------------------- #


def _percentile(values: list[int], ratio: float) -> int | None:
    """最近秩法（nearest-rank）：取第 ``ceil(ratio * n)`` 位，空样本返回 None。"""
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, min(len(ordered) - 1, math.ceil(ratio * len(ordered)) - 1))
    return int(ordered[index])


@router.get("/summary")
def tasks_summary(
    window: str | None = Query(None),
    date_from: str | None = None,
    date_to: str | None = None,
    slow_ms: int = Query(SLOW_LATENCY_MS),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """窗口汇总：状态分布 / 模型 Top20 / 失败错误码 Top10 / 延迟 P50-P95。

    口径（界面上也要按这个说）：

    - 前四段都只统计**本次时间窗内**的任务（默认近 7 天，Asia/Shanghai）；
    - ``status_counts``：按 ``tasks.status`` 分组计数（精确，状态只有个位数）；
    - ``model_counts``：按 ``tasks.model_id`` 分组，取 Top 20；
    - ``error_top``：``error_code IS NOT NULL`` 的分组，取 Top 10；
    - ``latency``：**采样** —— 取窗口内已结束（``finished_at IS NOT NULL``）、
      ``latency_ms > 0`` 的**最近 5000 条**，排序后取 P50/P95（最近秩法）。
      ``sample`` 是实际参与计算的条数；不是全量精确分位，数据量大了才有意义，
      所以界面上显示 "(采样 N 条)"。
    """
    effective = admin_listing.resolve_window(
        window=window, date_from=date_from, date_to=date_to
    )
    conds = admin_listing.window_conditions(session, Task.created_at, effective)

    status_counts = {
        str(name): int(count)
        for name, count in session.execute(
            select(Task.status, func.count()).where(*conds).group_by(Task.status)
        )
    }

    model_counts = [
        {"model_id": str(name or "(未知)"), "count": int(count)}
        for name, count in session.execute(
            select(Task.model_id, func.count())
            .where(*conds)
            .group_by(Task.model_id)
            .order_by(func.count().desc())
            .limit(MODEL_TOP_N)
        )
    ]

    error_top = [
        {"error_code": str(code), "count": int(count)}
        for code, count in session.execute(
            select(Task.error_code, func.count())
            .where(*conds, Task.error_code.is_not(None))
            .group_by(Task.error_code)
            .order_by(func.count().desc())
            .limit(ERROR_TOP_N)
        )
    ]

    latency_rows = session.scalars(
        select(Task.latency_ms)
        .where(
            *conds,
            Task.finished_at.is_not(None),
            Task.latency_ms > 0,
        )
        .order_by(Task.created_at.desc())
        .limit(LATENCY_SAMPLE_CAP)
    )
    samples = [int(value) for value in latency_rows if value]
    latency = {
        "p50_ms": _percentile(samples, 0.50),
        "p95_ms": _percentile(samples, 0.95),
        "sample": len(samples),
        "sample_cap": LATENCY_SAMPLE_CAP,
        "method": "nearest-rank，取窗口内最近 5000 条已结束任务",
        "slow_ms": slow_ms,
    }

    problem_total, problem_capped = admin_listing.capped_count(
        session,
        Task,
        list(conds)
        + [
            or_(
                Task.error_code.is_not(None),
                Task.status == "failed",
                Task.latency_ms > slow_ms,
            )
        ],
    )

    return {
        "status_counts": status_counts,
        "model_counts": model_counts,
        "error_top": error_top,
        "latency": latency,
        "problem_total": problem_total,
        "problem_capped": problem_capped,
        "window_total": sum(status_counts.values()),
        **effective.payload(),
    }


# --------------------------------------------------------------------------- #
# 运营取消
# --------------------------------------------------------------------------- #


@router.post("/{task_id}/cancel")
def cancel_task_as_admin(
    task_id: str,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
):
    """运营替用户取消一条**还没交给上游**的任务。

    为什么需要它：用户侧的 ``POST /api/tasks/{id}/cancel`` 只认"自己的"任务，
    运营在任务日志里看到某个用户卡住的排队任务时没有办法处理——只能等它超时。

    实现上**不重写一套取消逻辑**：先用运营权限把任务找出来，再拿**任务自己的
    ``user_id``** 去调 ``task_cancel.cancel_task``。这样归属校验、行锁、条件更新、
    退款路径（paid 回付费钱包、free 回原日期桶）全部与用户自助取消**同一份代码**，
    不存在"运营取消走另一条路导致钱退错"的可能。

    与用户侧的两点差异：
    - 别人的任务不再是 404：运营本来就该看见全量任务，找不到只可能是 id 不存在；
    - 每次成功取消都写一条人工审计（``source="manual"``，运营后台审计页可直接查）。

    失败语义与用户侧完全一致：已交给上游 409 ``task_already_submitted``
    （钱不退，因为远端可能已计费）、已终态 409 ``task_not_cancellable``。
    """
    try:
        tid = uuid.UUID(str(task_id))
    except ValueError:
        raise HTTPException(
            status_code=404, detail={"code": "not_found", "message": "任务不存在"}
        ) from None

    task = session.get(Task, tid)
    if task is None:
        raise HTTPException(
            status_code=404, detail={"code": "not_found", "message": "任务不存在"}
        )

    owner_id = task.user_id
    account = None
    result = task_cancel.cancel_task(session, task_id=tid, user_id=owner_id)

    if not result.cancelled:
        # 没有改动任何行，但行锁还在事务里 —— 显式回滚把它放掉再报错。
        session.rollback()
        if result.kind == task_cancel.NOT_FOUND:
            raise HTTPException(
                status_code=404, detail={"code": "not_found", "message": "任务不存在"}
            )
        if result.kind == task_cancel.TASK_ALREADY_SUBMITTED:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "task_already_submitted",
                    "message": "这条任务已经交给上游，取消无法中止；如已失败会在结算时退款",
                },
            )
        raise HTTPException(
            status_code=409,
            detail={"code": "task_not_cancellable", "message": "任务已经结束，不能取消"},
        )

    with session.no_autoflush:
        owner = session.get(User, owner_id)
        account = owner.account if owner is not None else None

    record_manual_audit(
        session,
        actor=admin,
        action="task.cancel",
        summary=f"替用户 {account or owner_id} 取消任务 {tid}"[:255],
        changes=[
            {
                "target": "task",
                "task_id": str(tid),
                "user_id": str(owner_id),
                "account": account,
                "refunded": result.refunded,
            }
        ],
    )
    session.commit()

    return {
        "ok": True,
        "task_id": str(tid),
        "user_id": str(owner_id),
        "account": account,
        "status": "failed",
        "error_code": task_cancel.CANCEL_ERROR_CODE,
        "refunded": result.refunded,
    }
