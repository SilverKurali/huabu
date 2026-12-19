"""管理后台「工作台」首页的决策级聚合接口。

这一层只读聚合，不写业务库、不改任何模型/表。设计口径（与 AGENTS.md「验证诚实」
一致）如下，前端可以照着这个口径解释每个数字：

1. **每个数字都带对比基准**：``prev`` 是同长度的上一个窗口（1d→昨日同一时段，
   7d→前 7 天，30d→前 30 天）；``delta_pct`` 是**百分比数值**（``12.5`` = +12.5%），
   ``prev == 0`` 时返回 ``null``——没有基准就不编造 100%。
2. **空窗口自动回落**：窗口内任务数为 0 时按 1d→7d→30d 往上找最近有数据的一档，
   在 ``window.fallback_from`` 写明原始请求值，并让 ``date_from/date_to/
   granularity/buckets`` 全部指向**真实生效**的那一档。绝不返回无解释的空图表。
3. **成本/毛利没有数据就不编**：``tasks`` 表没有记录每个任务的供应商成本
   （``models.cost_input/cost_output`` 只有单价、没有按任务归集），所以
   ``spend.cost_cny`` 恒为 ``null``、``cost_configured`` 恒为 ``false``，
   只给积分与按 ``settings.credit_cny`` 折算的人民币。
4. **性能**：所有任务/账本聚合都带 ``created_at`` 时间窗下界（模型里已有
   ``(created_at, id)`` / ``(status, created_at)`` 组合索引），逐行读回的查询一律加
   ``LIMIT`` 并在截断时标注 ``truncated``，排行表最多 20 行。
5. **榜单里的供应商给名字不给裸 UUID**：``Task.provider`` 存的是 Provider 主键字符串，
   接口额外用 ``providers`` 表（一次小表查询）补 ``provider_name/provider_id/adapter/
   enabled``；原 ``provider`` 裸值保留只为兼容，前端不要用它当显示文案。名字缺失时的
   回退规则见 :func:`_provider_meta`（``未命名供应商(前 8 位)`` / 历史 adapter 名原样）。

时间口径统一 Asia/Shanghai（``app.wallet.TZ``）；库里存 UTC，出参转本地时区 ISO。
"""

from __future__ import annotations

import math
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_session
from ..models import Ledger, Model, Provider, RechargeRequest, Task, User
from ..settings_store import get_setting, set_setting
from ..wallet import TZ
from .admin import _net_paid_usage, require_admin

router = APIRouter(prefix="/api/admin/dashboard", tags=["admin-dashboard"])

#: 待办忽略状态存放的 app_settings 键（不加新表、不加新列）。
DISMISS_SETTING_KEY = "dashboard_todos_dismissed"
#: 忽略多久后自动失效（天）。
DISMISS_TTL_DAYS = 7

#: 余额不足判定线（与旧 /overview 的 50 积分一致）。
LOW_BALANCE_THRESHOLD = 50
#: 卡死判定：运行态 + ``finished_at IS NULL`` + 创建超过 30 分钟。
STUCK_AFTER_MINUTES = 30
#: 卡死扫描的年龄下界（天）：给查询一个时间窗下界，避免全表扫。
#: 超过这个年龄的运行态任务已远超队列总时限（3600 秒），该被回收器处理掉。
STUCK_SCAN_DAYS = 90
#: 失败错误码至少出现多少次才升级成待办（偶发单次失败不给运营添噪音）。
ERROR_CODE_MIN_COUNT = 3

TOP_MODELS_LIMIT = 20
TOP_PROVIDERS_LIMIT = 10
#: 逐行读回的上限（series / 延迟分位 / 排行）。触顶时结果标注 ``truncated: true``。
ROW_LIMIT = 200_000

WINDOW_KINDS: tuple[str, ...] = ("1d", "7d", "30d")
#: 回落顺序：只有当更窄的窗口里一个任务都没有时才往上找。
_FALLBACK_CHAIN: dict[str, tuple[str, ...]] = {
    "1d": ("1d", "7d", "30d"),
    "7d": ("7d", "30d"),
    "30d": ("30d",),
}
#: 待办类别（key 稳定，前端「已忽略」抽屉按它列）。类别级忽略 = 整类隐藏。
TODO_KEYS: tuple[str, ...] = (
    "low_balance",
    "disabled_provider",
    "disabled_model",
    "pending_recharge",
    "provider_errors",
    "stuck_tasks",
)
#: 任务状态：``task_queue.ACTIVE_STATUSES`` 同义（不 import 队列模块，避免把
#: 供应商适配器一起拉起来）。源码只写这四个状态，没有 cancelled。
ACTIVE_STATUSES: tuple[str, ...] = ("pending", "running")


# ---------------------------------------------------------------- 时间工具


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime) -> datetime:
    """SQLite 读回的 DateTime(timezone=True) 可能丢 tzinfo，统一按 UTC 补齐。"""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _iso(value: datetime) -> str:
    return _aware(value).astimezone(TZ).isoformat()


def _db_time(value: datetime) -> datetime:
    """SQL 比较用的时刻。

    为什么必须显式转 UTC：SQLite 的 ``DATETIME`` 只存墙钟、不存偏移，绑定参数也是
    按 datetime 自己的墙钟写进 SQL 的。业务侧（``worker`` / ``generate``）写库用的都是
    UTC，所以任何带 ``+08:00`` 的窗口边界如果不先转 UTC，比较就会整体错位 8 小时
    （窗口边界歪掉、上一窗口的行被算进本窗口）。Postgres 上转 UTC 也是正确的。
    """
    return _aware(value).astimezone(timezone.utc)


def _window_bounds(kind: str, now: datetime) -> dict[str, Any]:
    """窗口的桶网格。1d = 最近 24 个整点小时桶（末桶是当前这个未满小时），
    7d/30d = 最近 7/30 个本地自然日（末桶是今天这个未满日）。桶数恒为 24/7/30。
    """
    local_now = _aware(now).astimezone(TZ)
    if kind == "1d":
        current_hour = local_now.replace(minute=0, second=0, microsecond=0)
        first = current_hour - timedelta(hours=23)
        return {
            "kind": "1d",
            "granularity": "hour",
            "start": first,
            "end": local_now,
            "step": timedelta(hours=1),
            "bucket_starts": [first + timedelta(hours=i) for i in range(24)],
        }
    days = 7 if kind == "7d" else 30
    today = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
    first = today - timedelta(days=days - 1)
    return {
        "kind": kind,
        "granularity": "day",
        "start": first,
        "end": local_now,
        "step": timedelta(days=1),
        "bucket_starts": [first + timedelta(days=i) for i in range(days)],
    }


def _previous_window(win: dict[str, Any]) -> dict[str, Any]:
    """紧邻窗口之前的同长度窗口（1d→昨日同 24 小时，7d→前 7 天，30d→前 30 天）。"""
    count = len(win["bucket_starts"])
    step = win["step"]
    start = win["start"] - step * count
    return {
        "kind": win["kind"],
        "granularity": win["granularity"],
        "start": start,
        "end": win["start"],
        "step": step,
        "bucket_starts": [start + step * i for i in range(count)],
    }


def _bucket_index(win: dict[str, Any], moment: datetime) -> int:
    ts = _aware(moment).astimezone(TZ)
    if win["granularity"] == "hour":
        return int((ts - win["start"]).total_seconds() // 3600)
    return (ts.date() - win["start"].date()).days


# ---------------------------------------------------------------- 数值工具


def _bucket_anchor(win: dict[str, Any], sample: datetime | None) -> datetime:
    """桶 0 的起点，用于 ``(时刻 - 锚点) // 步长`` 一次算出下标（省掉逐行 Python 调用）。

    SQLite 读回的 ``DateTime`` 是无时区的（见 ``tests/test_admin_dashboard.py`` 的注释），
    整批数据的 tzinfo 一致，因此按首行决定锚点是否去掉 tzinfo，循环里就不必再判。
    """
    starts = win["bucket_starts"]
    anchor = starts[0] if starts else win["start"]
    if sample is not None and sample.tzinfo is None:
        # 库里存的是 UTC 墙上时间，锚点必须同样换成 UTC 再掉 tzinfo（直接掉会差一个时区）
        return anchor.astimezone(timezone.utc).replace(tzinfo=None)
    return anchor


def _window_rows(session: Session, stmt, limit: int) -> tuple[list, bool]:
    """走 Core 连接取行（比 ``session.execute`` 少一层 ORM 加载），并做行数上限保护。

    实测 5 万行窗口：``session.execute(...).all()`` 75–126ms，Core 连接 58–65ms。
    """
    rows = session.connection().execute(stmt.limit(limit + 1)).all()
    if len(rows) > limit:
        return rows[:limit], True
    return rows, False


def _delta_pct(value: float, prev: float) -> float | None:
    """相对变化（百分比）。``prev == 0`` 返回 None，前端显示「—」。"""
    if not prev:
        return None
    return round((value - prev) / prev * 100, 2)


def _percentile(values: list[int], q: float) -> int | None:
    """最近秩法分位数（无插值，返回真实观测到的毫秒数）。空样本返回 None。"""
    if not values:
        return None
    ordered = sorted(values)
    index = math.ceil(q * len(ordered)) - 1
    index = max(0, min(len(ordered) - 1, index))
    return int(ordered[index])


def _rate(numerator: int, denominator: int) -> float | None:
    if denominator <= 0:
        return None
    return round(numerator / denominator, 4)


# ---------------------------------------------------------------- 查询工具


def _task_count(session: Session, start: datetime, end: datetime) -> int:
    start, end = _db_time(start), _db_time(end)
    stmt = select(func.count()).select_from(Task).where(
        Task.created_at >= start, Task.created_at < end
    )
    return int(session.scalar(stmt) or 0)




def _scan_window(
    session: Session,
    win: dict[str, Any],
    start: datetime,
    end: datetime,
    *,
    full: bool,
) -> dict[str, Any]:
    """一次扫描拿到窗口内的「分桶计数 + 状态计数 + 延迟 + 模型/供应商排行素材」。

    ``full=True`` 时额外聚合排行与延迟（只给当前窗口用；上一窗口只要分桶与状态计数）。

    为什么要合起来：窗口内逐行数据只该取一次。分开取（先 GROUP BY 状态、再取逐行）
    在 5 万行窗口上要多花 ~17ms，占端到端预算的 6%。

    为什么在 Python 里分桶：``strftime``/``date_trunc`` 是方言函数，SQLite 与 Postgres
    不同写法，历史上（见 ``admin.py`` 的 ``/trends``）就是因为这个踩过坑。

    小时粒度直接用「UTC 整点差」算下标，避免 50k 行逐行做时区换算（省 20ms+）；
    Asia/Shanghai 无夏令时，UTC 整点差与本地整点差一致。天粒度必须换成本地日期再取差
    （窗口边界是本地零点）。

    带 ``LIMIT ROW_LIMIT + 1``：超限时只聚合前 ROW_LIMIT 行并标注截断，
    避免超大窗口把进程内存和响应时间拖垮。
    """
    start_db, end_db = _db_time(start), _db_time(end)
    columns = [Task.created_at, Task.status]
    if full:
        columns += [Task.latency_ms, Task.model_id, Task.provider, Task.credit_cost]
    raw, truncated = _window_rows(
        session,
        select(*columns).where(Task.created_at >= start_db, Task.created_at < end_db),
        ROW_LIMIT,
    )

    buckets = _empty_buckets(len(win["bucket_starts"]))
    statuses: dict[str, int] = {}
    latencies: list[int] = []
    models: dict[tuple[str, str], dict[str, Any]] = {}
    providers: dict[str, dict[str, Any]] = {}
    n_buckets = len(buckets)
    anchor = _bucket_anchor(win, raw[0][0] if raw else None)
    step = win["step"]

    for row in raw:
        status = str(row[1])
        statuses[status] = statuses.get(status, 0) + 1
        if n_buckets:
            index = (row[0] - anchor) // step
            if 0 <= index < n_buckets:
                slot = buckets[index]
                if status == "succeeded":
                    slot["success"] += 1
                elif status == "failed":
                    slot["failed"] += 1
                elif status == "cancelled":
                    slot["cancelled"] += 1
                else:
                    slot["other"] += 1
        if full:
            latency = int(row[2] or 0)
            model_id, provider = str(row[3]), str(row[4])
            if status == "succeeded":
                cost = int(row[5] or 0)
            else:
                cost = 0
            if status == "succeeded" and latency > 0:
                latencies.append(latency)
            for table, key in ((models, (model_id, provider)), (providers, provider)):
                slot = table.get(key)
                if slot is None:
                    slot = table[key] = {
                        "tasks": 0,
                        "succeeded": 0,
                        "failed": 0,
                        "spend": 0,
                        "latencies": [],
                    }
                slot["tasks"] += 1
                if status == "succeeded":
                    slot["succeeded"] += 1
                    slot["spend"] += cost
                    if latency > 0:
                        slot["latencies"].append(latency)
                elif status == "failed":
                    slot["failed"] += 1

    return {
        "buckets": buckets,
        "statuses": statuses,
        "total": sum(statuses.values()),
        "latencies": latencies,
        "models": models,
        "providers": providers,
        "truncated": truncated,
    }


def _empty_buckets(count: int) -> list[dict[str, int]]:
    return [
        {"success": 0, "failed": 0, "cancelled": 0, "other": 0} for _ in range(count)
    ]


def _ledger_window(win: dict[str, Any], session: Session) -> dict[str, Any]:
    """窗口内的付费账本一次抓取，同时给出三样东西（原本要三次查询）：

    - ``series``：逐桶净消耗（积分，``-Σamount``：扣为负、退为正）；
    - ``total``：窗口净消耗（与 ``admin._net_paid_usage`` 同口径，可因退款为负）；
    - ``paid_tasks``：漏斗里的「付费实扣任务数」（窗口内被扣过费的去重任务）。

    只读一列金额和两个分类列，带 ``LIMIT`` 兜底。
    """
    start, end = _db_time(win["start"]), _db_time(win["end"])
    rows, truncated = _window_rows(
        session,
        select(
            Ledger.created_at, Ledger.amount, Ledger.ref_type, Ledger.kind, Ledger.ref_id
        ).where(
            Ledger.created_at >= start,
            Ledger.created_at < end,
            func.coalesce(Ledger.wallet, "paid") == "paid",
            Ledger.ref_type.in_(("task", "agent")),
            Ledger.kind.in_(("consume", "adjust", "refund")),
        ),
        ROW_LIMIT,
    )

    series = [0] * len(win["bucket_starts"])
    total = 0
    paid_refs: set[str] = set()
    anchor = _bucket_anchor(win, rows[0][0] if rows else None)
    step = win["step"]
    for created_at, amount, ref_type, kind, ref_id in rows:
        net = -int(amount or 0)
        total += net
        index = (created_at - anchor) // step
        if 0 <= index < len(series):
            series[index] += net
        if ref_type == "task" and kind in ("consume", "adjust") and ref_id:
            paid_refs.add(str(ref_id))

    return {
        "series": series,
        "total": total,
        "paid_tasks": len(paid_refs),
        "truncated": truncated,
    }


def _bucketed_recharge(
    win: dict[str, Any], session: Session
) -> tuple[int, int, list[int], list[int], bool]:
    """窗口内**提交且已通过**的充值工单：返回 (人民币元, 积分, 逐桶元, 逐桶积分, 截断)。"""
    start, end = _db_time(win["start"]), _db_time(win["end"])
    rows = session.execute(
        select(RechargeRequest.created_at, RechargeRequest.amount_cny, RechargeRequest.credits)
        .where(
            RechargeRequest.created_at >= start,
            RechargeRequest.created_at < end,
            RechargeRequest.status == "approved",
        )
        .limit(ROW_LIMIT + 1)
    ).all()
    truncated = len(rows) > ROW_LIMIT
    cny = [0] * len(win["bucket_starts"])
    credits = [0] * len(win["bucket_starts"])
    for created_at, amount_cny, grant in rows[:ROW_LIMIT]:
        index = _bucket_index(win, created_at)
        if 0 <= index < len(cny):
            cny[index] += int(amount_cny or 0)
            credits[index] += int(grant or 0)
    return sum(cny), sum(credits), cny, credits, truncated


def _recharge_total(session: Session, start: datetime, end: datetime) -> int:
    start, end = _db_time(start), _db_time(end)
    stmt = select(func.coalesce(func.sum(RechargeRequest.amount_cny), 0)).where(
        RechargeRequest.created_at >= start,
        RechargeRequest.created_at < end,
        RechargeRequest.status == "approved",
    )
    return int(session.scalar(stmt) or 0)


def _spend_total(session: Session, start: datetime, end: datetime) -> int:
    """付费净消耗积分。复用 ``admin._net_paid_usage``，保证与旧 /overview 同口径。"""
    return _net_paid_usage(session, since=_db_time(start), until=_db_time(end))


# ---------------------------------------------------------------- 待办


def _dismissed_raw(session: Session) -> dict[str, Any]:
    raw = get_setting(session, DISMISS_SETTING_KEY, {})
    if not isinstance(raw, dict):
        return {}
    return raw


def _active_dismissals(session: Session, now: datetime) -> dict[str, dict[str, Any]]:
    """仍生效的忽略条目（未到 until）。已过期的自动失效、不返回。"""
    out: dict[str, dict[str, Any]] = {}
    for key, meta in _dismissed_raw(session).items():
        if not isinstance(meta, dict):
            continue
        until_raw = meta.get("until")
        if not until_raw:
            continue
        try:
            until = _aware(datetime.fromisoformat(str(until_raw)))
        except (TypeError, ValueError):
            continue
        if until <= now:
            continue  # 7 天到期，自动失效
        out[str(key)] = {"until": until, "by": meta.get("by")}
    return out


def _todo_action(label: str, href: str) -> dict[str, str]:
    return {"label": label, "href": href}


def _build_todos(session: Session, win: dict[str, Any], now: datetime) -> list[dict[str, Any]]:
    """六类待办全部由真实数据算，命中才出条目；每条都带可点的跳转。"""
    items: list[dict[str, Any]] = []

    def _count(stmt) -> int:
        return int(session.scalar(stmt) or 0)

    # 1) 余额不足：status=active 的普通用户，credits < 50
    low_balance = _count(
        select(func.count())
        .select_from(User)
        .where(
            User.credits < LOW_BALANCE_THRESHOLD,
            User.role == "user",
            User.status == "active",
        )
    )
    if low_balance:
        items.append(
            {
                "key": "low_balance",
                "kind": "low_balance",
                "severity": "high" if low_balance >= 10 else "medium",
                "title": f"{low_balance} 个用户余额不足 {LOW_BALANCE_THRESHOLD} 积分",
                "impact": f"这些用户下次生成可能被拦（余额低于 {LOW_BALANCE_THRESHOLD}）",
                # users 表没有"余额跌破阈值"的时刻，如实给 null，不用假时间糊弄。
                "since": None,
                "action": _todo_action("去看用户", "#/users"),
            }
        )

    # 2) 被停用的供应商：全部停用等于整站不可用，权重升到 high
    provider_total = _count(select(func.count()).select_from(Provider))
    provider_disabled = _count(
        select(func.count()).select_from(Provider).where(Provider.enabled.is_(False))
    )
    if provider_disabled:
        all_down = provider_total > 0 and provider_disabled >= provider_total
        items.append(
            {
                "key": "disabled_provider",
                "kind": "disabled_provider",
                "severity": "high" if all_down else "medium",
                "title": (
                    "唯一的供应商已停用"
                    if all_down and provider_total == 1
                    else (
                        f"所有 {provider_total} 个供应商都已停用"
                        if all_down
                        else f"{provider_disabled} 个供应商被停用"
                    )
                ),
                "impact": (
                    "站内所有模型当前都无法调用"
                    if all_down
                    else f"挂在它们下面的模型会直接失败（共 {provider_total} 个供应商）"
                ),
                "since": None,
                "action": _todo_action("去启用", "#/providers"),
            }
        )

    # 3) 被停用的模型
    model_total = _count(select(func.count()).select_from(Model))
    model_disabled = _count(
        select(func.count()).select_from(Model).where(Model.enabled.is_(False))
    )
    if model_disabled:
        models_all_down = bool(model_total) and model_disabled >= model_total
        items.append(
            {
                "key": "disabled_model",
                "kind": "disabled_model",
                "severity": "high" if models_all_down else "low",
                "title": (
                    (
                        "唯一的模型已停用"
                        if model_total == 1
                        else f"所有 {model_total} 个模型都已停用"
                    )
                    if models_all_down
                    else f"{model_disabled} 个模型被停用"
                ),
                "impact": (
                    "用户在模型选择器里看不到任何模型，等于没东西可生成"
                    if models_all_down
                    else f"用户在模型选择器里看不到它们（在架 {model_total - model_disabled} 个）"
                ),
                "since": None,
                "action": _todo_action("去上架", "#/models"),
            }
        )

    # 4) 待核对充值工单
    pending_recharge = session.execute(
        select(func.count(), func.min(RechargeRequest.created_at)).where(
            RechargeRequest.status == "pending"
        )
    ).all()
    pending_count = int(pending_recharge[0][0] or 0) if pending_recharge else 0
    pending_since = pending_recharge[0][1] if pending_recharge else None
    if pending_count:
        items.append(
            {
                "key": "pending_recharge",
                "kind": "pending_recharge",
                "severity": "high",
                "title": f"{pending_count} 笔充值工单待核对",
                "impact": f"共 {pending_count} 笔工单未处理，用户充值还没到账",
                "since": _iso(pending_since) if pending_since else None,
                "action": _todo_action("去核对", "#/recharges"),
            }
        )

    # 5) 窗口内失败错误码 Top（>= ERROR_CODE_MIN_COUNT 次才报）
    error_rows = session.execute(
        select(Task.error_code, func.count().label("n"), func.min(Task.created_at))
        .where(
            Task.created_at >= _db_time(win["start"]),
            Task.created_at < _db_time(win["end"]),
            Task.status == "failed",
            Task.error_code.is_not(None),
        )
        .group_by(Task.error_code)
        .order_by(func.count().desc())
        .limit(3)
    ).all()
    failed_total = int(
        session.scalar(
            select(func.count())
            .select_from(Task)
            .where(
                Task.created_at >= _db_time(win["start"]),
                Task.created_at < _db_time(win["end"]),
                Task.status == "failed",
            )
        )
        or 0
    )
    if error_rows:
        top_code, top_count = str(error_rows[0][0]), int(error_rows[0][1] or 0)
        top_since = error_rows[0][2]
        if top_count >= ERROR_CODE_MIN_COUNT:
            share = f"{round(top_count / failed_total * 100)}%" if failed_total else "—"
            detail = ", ".join(f"{code}×{count}" for code, count, _ in error_rows)
            items.append(
                {
                    "key": "provider_errors",
                    "kind": "provider_errors",
                    "severity": "high" if top_count >= 10 else "medium",
                    "title": f"错误码 {top_code} 近窗口失败 {top_count} 次",
                    "impact": f"占窗口内全部失败任务 {share}（Top3：{detail}）",
                    # 「since」= 该错误码在窗口内第一次出现的时刻，不是窗口起点
                    "since": _iso(top_since) if top_since else None,
                    "action": _todo_action("看问题任务", "#/tasks?only_problem=1"),
                }
            )

    # 6) 卡死任务：运行态但没结束，且创建超过 30 分钟
    stuck_cut = now - timedelta(minutes=STUCK_AFTER_MINUTES)
    stuck_count, stuck_since = session.execute(
        select(func.count(), func.min(Task.created_at)).where(
            Task.status.in_(ACTIVE_STATUSES),
            Task.finished_at.is_(None),
            Task.created_at < stuck_cut,
            Task.created_at >= now - timedelta(days=STUCK_SCAN_DAYS),
        )
    ).one()
    stuck_count = int(stuck_count or 0)
    if stuck_count:
        items.append(
            {
                "key": "stuck_tasks",
                "kind": "stuck_tasks",
                "severity": "high",
                "title": f"{stuck_count} 个任务卡在运行态超过 {STUCK_AFTER_MINUTES} 分钟",
                "impact": "用户的画布会一直转圈，额度也被占着",
                "since": _iso(stuck_since) if stuck_since else None,
                "action": _todo_action("看问题任务", "#/tasks?only_problem=1"),
            }
        )

    severity_rank = {"high": 0, "medium": 1, "low": 2}
    items.sort(key=lambda item: severity_rank.get(item["severity"], 3))
    return items


# ---------------------------------------------------------------- 排行


def _rank(
    table: dict[Any, dict[str, Any]], key_name: str, limit: int
) -> list[dict[str, Any]]:
    """把扫描得到的聚合字典排成 Top N（按任务数降序，同数按 key 稳定排序）。"""
    ordered = sorted(table.items(), key=lambda item: (-item[1]["tasks"], str(item[0])))
    out: list[dict[str, Any]] = []
    for key, slot in ordered[:limit]:
        tasks = slot["tasks"]
        failed = slot["failed"]
        out.append(
            {
                key_name: key[0] if isinstance(key, tuple) else key,
                **({"provider": key[1]} if isinstance(key, tuple) else {}),
                "tasks": tasks,
                "succeeded": slot["succeeded"],
                "failed": failed,
                "fail_rate": _rate(failed, tasks),
                "p95_ms": _percentile(slot["latencies"], 0.95),
                "spend_credits": int(slot["spend"]),
            }
        )
    return out


def _unnamed_provider(raw: str) -> str:
    """供应商没有可读名字时给前端的兜底文案（别让前端自己截 UUID）。"""
    return f"未命名供应商({raw[:8]})"


def _looks_like_uuid(raw: str) -> bool:
    try:
        uuid.UUID(raw)
    except (TypeError, ValueError):
        return False
    return True


def _provider_lookup(session: Session) -> dict[str, dict[str, Any]]:
    """``providers`` 表的小快照，把榜单里的裸值解析成人能看懂的名字。

    ``Task.provider`` 存的是 ``str(model.provider_id or model.provider)``（见
    ``routers/generate.py``），所以绝大多数行是 **Provider 的 UUID 字符串**；
    ``provider_id`` 为空的历史行会落到 adapter 字符串（如 ``laozhang``）。
    因此 UUID / adapter / name 三种写法都登记成别名，指向同一行。
    """
    rows = session.connection().execute(
        select(Provider.id, Provider.name, Provider.adapter, Provider.enabled)
    ).all()
    aliases: dict[str, dict[str, Any]] = {}
    for provider_id, name, adapter, enabled in rows:
        raw_id = str(provider_id)
        clean_name = (name or "").strip()
        meta = {
            "provider_id": raw_id,
            "provider_name": clean_name or _unnamed_provider(raw_id),
            "adapter": adapter or None,
            "enabled": bool(enabled),
        }
        aliases[raw_id] = meta
        if adapter:
            # 同一个 adapter 有多个供应商时，按表内顺序取第一个命中的，够用来显示名字。
            aliases.setdefault(adapter, meta)
        if clean_name:
            aliases.setdefault(clean_name, meta)
    return aliases


def _provider_meta(raw: Any, lookup: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """解析榜单里的 ``provider`` 裸值 → ``{provider_id, provider_name, adapter, enabled}``。

    回退规则（写死在后端，前端不用猜）：
    1. 命中 ``providers`` 表 ⇒ 用表里的 ``name``；表里名字为空 ⇒ ``未命名供应商(前 8 位)``；
    2. 表里没有这一行（供应商被删了）且裸值是 UUID ⇒ ``未命名供应商(前 8 位)``，``provider_id`` 保留；
    3. 裸值不是 UUID（历史行存的 adapter 名）⇒ 原样展示这个词，``provider_id`` 为 ``null``；
    4. 裸值为空 ⇒ ``未知供应商``。
    """
    key = str(raw or "").strip()
    hit = lookup.get(key)
    if hit is not None:
        return dict(hit)
    if not key:
        return {
            "provider_id": None,
            "provider_name": "未知供应商",
            "adapter": None,
            "enabled": None,
        }
    if _looks_like_uuid(key):
        return {
            "provider_id": key,
            "provider_name": _unnamed_provider(key),
            "adapter": None,
            "enabled": None,
        }
    return {
        "provider_id": None,
        "provider_name": key,
        "adapter": None,
        "enabled": None,
    }


def _top_models(
    scanned: dict[str, Any],
    lookup: dict[str, dict[str, Any]],
    limit: int = TOP_MODELS_LIMIT,
) -> list[dict[str, Any]]:
    out = _rank(scanned["models"], "model_id", limit)
    for row in out:
        # ``provider`` 保留裸值以兼容旧前端；显示一律用 ``provider_name``。
        meta = _provider_meta(row.get("provider"), lookup)
        row["provider_id"] = meta["provider_id"]
        row["provider_name"] = meta["provider_name"]
    return out


def _top_providers(
    scanned: dict[str, Any],
    lookup: dict[str, dict[str, Any]],
    limit: int = TOP_PROVIDERS_LIMIT,
) -> list[dict[str, Any]]:
    out = _rank(scanned["providers"], "provider", limit)
    for row in out:
        row.update(_provider_meta(row.get("provider"), lookup))
    return out


# ---------------------------------------------------------------- 主接口


def _resolve_window(
    session: Session, requested: str, now: datetime
) -> tuple[dict[str, Any], str | None]:
    """按 1d→7d→30d 找第一个有任务的窗口；返回 (生效窗口, fallback_from)。"""
    win = _window_bounds(requested, now)
    if _task_count(session, win["start"], win["end"]) > 0:
        return win, None
    for candidate in _FALLBACK_CHAIN[requested][1:]:
        probe = _window_bounds(candidate, now)
        if _task_count(session, probe["start"], probe["end"]) > 0:
            return probe, requested
    # 所有候选都空（新装站/刚清库）：用最宽的一档，并说明是从哪一档回落来的。
    widest = _FALLBACK_CHAIN[requested][-1]
    return _window_bounds(widest, now), (requested if widest != requested else None)


@router.get("/summary")
def summary(
    window: Literal["1d", "7d", "30d"] = Query("1d", description="统计窗口：1d / 7d / 30d"),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """工作台首页所需的全部决策级数据（KPI 对比、趋势、漏斗、待办、排行）。"""
    now = _utcnow()
    win, fallback_from = _resolve_window(session, window, now)
    prev_win = _previous_window(win)

    # ---- 任务：窗口 + 上一窗口 ----
    scanned = _scan_window(session, win, win["start"], win["end"], full=True)
    # 上一窗口只用来算对比值：不需要它的延迟分位与排行素材
    prev_scanned = _scan_window(
        session, prev_win, prev_win["start"], prev_win["end"], full=False
    )
    counts = scanned["statuses"]
    prev_counts = prev_scanned["statuses"]
    total = scanned["total"]
    prev_total = prev_scanned["total"]
    buckets, latencies = scanned["buckets"], scanned["latencies"]
    prev_buckets = prev_scanned["buckets"]
    truncated, prev_truncated = scanned["truncated"], prev_scanned["truncated"]

    succeeded = counts.get("succeeded", 0)
    failed = counts.get("failed", 0)
    terminal = succeeded + failed
    prev_succeeded = prev_counts.get("succeeded", 0)
    prev_failed = prev_counts.get("failed", 0)
    prev_terminal = prev_succeeded + prev_failed
    # 窗口里一个已结算任务都没有时，成功率是「没有数据」而不是 0%：给 null，前端显示「—」
    success_rate = _rate(succeeded, terminal)
    prev_success_rate = _rate(prev_succeeded, prev_terminal)

    # ---- 钱：消耗（积分，按 credit_cny 折算）+ 充值 ----
    ledger_win = _ledger_window(win, session)
    spend_credits = ledger_win["total"]
    spend_series = ledger_win["series"]
    spend_truncated = ledger_win["truncated"]
    # 上一窗口只要一个净额：直接 SQL 求和，不抓逐行
    prev_spend_credits = _spend_total(session, prev_win["start"], prev_win["end"])

    recharge_cny, recharge_credits, recharge_series, _recharge_credit_series, recharge_trunc = (
        _bucketed_recharge(win, session)
    )
    prev_recharge_cny = _recharge_total(session, prev_win["start"], prev_win["end"])

    cny_rate = float(settings.credit_cny)

    # ---- 漏斗 ----
    submitted = total
    queued = int(
        session.scalar(
            select(func.count())
            .select_from(Task)
            .where(
                Task.created_at >= _db_time(win["start"]),
                Task.created_at < _db_time(win["end"]),
                Task.started_at.is_not(None),
            )
        )
        or 0
    )
    paid_tasks = ledger_win["paid_tasks"]
    funnel = [
        {"stage": "submitted", "label": "提交任务", "count": submitted},
        {"stage": "queued", "label": "已被 worker 领取", "count": queued},
        {"stage": "succeeded", "label": "生成成功", "count": succeeded},
        {"stage": "paid", "label": "付费实扣任务", "count": paid_tasks},
    ]

    # ---- 序列 ----
    points = [
        {
            "ts": _iso(bucket_start),
            "success": bucket["success"],
            "failed": bucket["failed"],
            "cancelled": bucket["cancelled"],
        }
        for bucket_start, bucket in zip(win["bucket_starts"], buckets)
    ]
    prev_points = [
        {
            "ts": _iso(bucket_start),
            "success": bucket["success"],
            "failed": bucket["failed"],
            "cancelled": bucket["cancelled"],
        }
        for bucket_start, bucket in zip(prev_win["bucket_starts"], prev_buckets)
    ]
    series: dict[str, Any] = {
        "granularity": win["granularity"],
        "points": points,
        "previous": prev_points,
        "truncated": truncated or prev_truncated,
    }
    if win["granularity"] == "hour":
        series["hourly"] = points
        series["yesterday_hourly"] = prev_points
    else:
        series["daily"] = points
        series["previous_daily"] = prev_points

    # ---- 待办（扣掉被忽略且未过期的） ----
    todos = _build_todos(session, win, now)
    dismissed = _active_dismissals(session, now)
    visible_todos = [item for item in todos if item["key"] not in dismissed]

    # ---- 排行（provider 裸值是 UUID，前端要的是名字：一次性取 providers 小表做映射） ----
    provider_names = _provider_lookup(session)
    top_models = _top_models(scanned, provider_names)
    top_providers = _top_providers(scanned, provider_names)

    return {
        "window": {
            "kind": win["kind"],
            "date_from": _iso(win["start"]),
            "date_to": _iso(win["end"]),
            "timezone": str(TZ),
            "updated_at": _iso(now),
            "fallback_from": fallback_from,
            "granularity": win["granularity"],
            "buckets": len(win["bucket_starts"]),
        },
        "updated_at": _iso(now),
        "kpis": {
            "tasks": {
                "value": total,
                "prev": prev_total,
                "delta_pct": _delta_pct(total, prev_total),
                "series": [
                    bucket["success"] + bucket["failed"] + bucket["cancelled"] + bucket["other"]
                    for bucket in buckets
                ],
            },
            "success_rate": {
                "value": success_rate,
                "prev": prev_success_rate if prev_terminal else None,
                "delta_pct": (
                    _delta_pct(success_rate, prev_success_rate)
                    if success_rate is not None and prev_success_rate is not None
                    else None
                ),
                "p50_ms": _percentile(latencies, 0.5),
                "p95_ms": _percentile(latencies, 0.95),
                "series": [
                    _rate(bucket["success"], bucket["success"] + bucket["failed"])
                    for bucket in buckets
                ],
            },
            "spend": {
                "value_credits": spend_credits,
                "value_cny": round(spend_credits * cny_rate, 2),
                "prev": prev_spend_credits,
                "delta_pct": _delta_pct(spend_credits, prev_spend_credits),
                "series": spend_series,
                # 任务表没有按任务归集的供应商成本 → 不折算毛利，如实给 null。
                "cost_cny": None,
                "cost_configured": False,
                "cny_rate": cny_rate,
                "truncated": spend_truncated,
            },
            "recharge": {
                "value_cny": recharge_cny,
                "value_credits": recharge_credits,
                "prev": prev_recharge_cny,
                "delta_pct": _delta_pct(recharge_cny, prev_recharge_cny),
                "series": recharge_series,
                "truncated": recharge_trunc,
            },
        },
        "series": series,
        "funnel": funnel,
        "todo": visible_todos,
        "top_models": top_models,
        "top_providers": top_providers,
    }


# ---------------------------------------------------------------- 待办忽略


class DismissBody(BaseModel):
    """``key`` 是待办类别键；``todo_id`` 是前端早期命名，二者等价（兼容）。"""

    key: str | None = None
    todo_id: str | None = None


def _resolve_key(body: DismissBody) -> str:
    key = (body.key or body.todo_id or "").strip()
    if not key:
        raise HTTPException(
            status_code=422, detail={"code": "missing_key", "message": "缺少待办 key"}
        )
    if len(key) > 64:
        raise HTTPException(
            status_code=422, detail={"code": "key_too_long", "message": "待办 key 过长"}
        )
    if key not in TODO_KEYS:
        # 挡住拼错的 key，别把 app_settings 里的忽略列表塞满垃圾
        raise HTTPException(
            status_code=422,
            detail={
                "code": "unknown_key",
                "message": "未知的待办 key",
                "allowed": list(TODO_KEYS),
            },
        )
    return key


@router.post("/todos/dismiss")
def dismiss_todo(
    body: DismissBody,
    user: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """忽略一条待办：写入 app_settings，默认 7 天后自动失效。不加表不加列。"""
    key = _resolve_key(body)
    now = _utcnow()
    until = now + timedelta(days=DISMISS_TTL_DAYS)
    store = _dismissed_raw(session)
    # 顺手清掉已过期条目，避免这个 JSON 无限长大。
    pruned: dict[str, Any] = {}
    for existing_key, meta in store.items():
        if not isinstance(meta, dict):
            continue
        try:
            existing_until = _aware(datetime.fromisoformat(str(meta.get("until"))))
        except (TypeError, ValueError):
            continue
        if existing_until > now:
            pruned[str(existing_key)] = meta
    pruned[key] = {"until": until.isoformat(), "by": user.account}
    set_setting(session, DISMISS_SETTING_KEY, pruned)
    return {
        "ok": True,
        "key": key,
        "until": _iso(until),
        "ttl_days": DISMISS_TTL_DAYS,
        "dismissed": sorted(pruned.keys()),
    }


@router.post("/todos/restore")
def restore_todo(
    body: DismissBody,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """恢复（撤销忽略）一条待办。"""
    key = _resolve_key(body)
    store = _dismissed_raw(session)
    restored = key in store
    if restored:
        store.pop(key, None)
        set_setting(session, DISMISS_SETTING_KEY, store)
    return {"ok": True, "key": key, "restored": restored}


@router.get("/todos/dismissed")
def list_dismissed(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """已忽略清单（前端「已忽略」抽屉用）。过期条目也会列出，``expired=true``。"""
    now = _utcnow()
    out: list[dict[str, Any]] = []
    for key, meta in _dismissed_raw(session).items():
        if not isinstance(meta, dict):
            continue
        until_raw = meta.get("until")
        until: datetime | None = None
        if until_raw:
            try:
                until = _aware(datetime.fromisoformat(str(until_raw)))
            except (TypeError, ValueError):
                until = None
        out.append(
            {
                "key": str(key),
                "until": _iso(until) if until else None,
                "by": meta.get("by"),
                "expired": bool(until is None or until <= now),
            }
        )
    out.sort(key=lambda item: item["until"] or "")
    return {"ttl_days": DISMISS_TTL_DAYS, "dismissed": out}
