"""SQL 持久队列：``Task`` 即队列。

为什么队列就是 ``tasks`` 表
--------------------------
入队、预扣、租约、阶段、远端 checkpoint 必须在**同一个事务**里落地，否则
"扣了钱没入队""入队了没扣钱""提交成功但 ID 丢了"就是一堆双写窗口。
把这些字段放在 ``tasks`` 上，这条路天然只有一次写。Redis / MQ 只能当未来的
唤醒层（把空转的 ``claim_next`` 叫醒），绝不能当事实源。

三条硬约束
----------
1. **短事务**：本模块所有函数都**不 commit、不开连接、不做网络**。调用方负责
   事务边界，绝不把数据库锁带到供应商请求上。
2. **owner fencing**：所有副作用写入都带 ``lease_owner`` + ``attempt`` + "租约未过期"
   作为条件，``rowcount != 1`` 一律 ``Fenced``。
   只看 ``attempt`` 不够：租约过期但还没人接管时，旧 owner 必须已经被判定为不可写；
   只看租约也不够：真正能挡住"接管后的旧 owner"的是 ``attempt``。
3. **不重置**：``attempt`` 只增不减，``deadline_at`` 入队时写死，回收/重领都不改。

阶段（``phase``）语义
--------------------
- ``queued``：已入队，尚未被任何 worker 领取。**可安全重新领取**（还没有外部调用）。
- ``claimed``：已被领取，正在准备参数/授权，**尚未发起外部调用**。租约过期可重新领取。
- ``submitting``：正在/已经向供应商发起创建请求。**从这里开始不可盲目重发**——
  进程若死在这里且没有 ``provider_task_id``，恢复只能"明确失败 + 幂等退款"。
- ``submitted``：远端已返回任务 ID 并 checkpoint 落库。恢复时**只 poll 原 ID**，
  不再 create，也不再走新任务的余额/免费日期授权。
- ``finalizing``：已有结果，正在写素材/结算/终态。

旧库衔接（本轮不做数据回填）
--------------------------
升级前的库只有 ``status``：``pending`` 行加列后 ``phase`` 默认 ``queued``，可正常入队；
旧 ``running`` 行的 ``phase`` 同样是默认 ``queued``，但新队列**永远不会**产生
``status='running' AND phase='queued'`` 这种组合（领取第一步就把 phase 改成
``claimed``）。所以这个组合就是"旧 worker 曾经在跑、没有 checkpoint"的判据，
``take_over`` 会把它明确失败并退款一次。
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import and_, case, or_, select, update
from sqlalchemy.orm import Session

from .config import settings
from .models import Task
from .providers import recovery
from .tx import ensure_write_transaction

# ---------------------------------------------------------------- 常量

STATUS_PENDING = "pending"
STATUS_RUNNING = "running"
STATUS_SUCCEEDED = "succeeded"
STATUS_FAILED = "failed"
TERMINAL_STATUSES: tuple[str, ...] = (STATUS_SUCCEEDED, STATUS_FAILED)
ACTIVE_STATUSES: tuple[str, ...] = (STATUS_PENDING, STATUS_RUNNING)

PHASE_QUEUED = "queued"
PHASE_CLAIMED = "claimed"
PHASE_SUBMITTING = "submitting"
PHASE_SUBMITTED = "submitted"
PHASE_FINALIZING = "finalizing"
PHASES: tuple[str, ...] = (
    PHASE_QUEUED,
    PHASE_CLAIMED,
    PHASE_SUBMITTING,
    PHASE_SUBMITTED,
    PHASE_FINALIZING,
)
#: 允许的推进方向：只能往前走，不能回退（回收除外，见 take_over）
_PHASE_ORDER = {name: index for index, name in enumerate(PHASES)}

#: 用户取消（``cancel_unsubmitted``）允许的阶段：**还没越过提交点**的三个。
#: ``submitted`` / ``finalizing`` 已经交给上游，取消只会造成"钱花了 ID 丢了"，
#: 一律拒绝（409），由正常结算收尾。
CANCELLABLE_PHASES: tuple[str, ...] = (PHASE_QUEUED, PHASE_CLAIMED, PHASE_SUBMITTING)

#: ``params_json`` 里以它开头的键都是**系统保留**（当前只有 ``_recovery``）。
#: 业务参数永远不带下划线前缀；需要"纯业务参数"的地方用 ``strip_reserved()`` 剥掉。
RESERVED_PARAM_PREFIX = "_"

DEFAULT_TOTAL_DEADLINE_SECONDS = 3600
DEFAULT_LEASE_SECONDS = 60
DEFAULT_HEARTBEAT_SECONDS = 15
DEFAULT_POLL_INTERVAL_SECONDS = 5.0

#: take_over 的判定结果
TAKEOVER_REQUEUED = "requeued"
TAKEOVER_FAIL_UNCERTAIN = "fail_submit_uncertain"
TAKEOVER_FAIL_DEADLINE = "fail_deadline"
TAKEOVER_SKIPPED = "skipped"


class QueueError(RuntimeError):
    """队列语义错误基类。"""


class Fenced(QueueError):
    """owner / attempt / 租约已失效（被回收或被别的 worker 接管）。"""


class TerminalTask(QueueError):
    """任务已是终态，拒绝再次领取或写入。"""


class StaleFingerprint(QueueError):
    """恢复时供应商适配器 / base_url / 账户与提交时不一致。"""


@dataclass(frozen=True)
class Lease:
    """一次领取的凭据：写任何副作用都要带上它。"""

    task_id: uuid.UUID
    owner: str
    attempt: int
    expires_at: datetime


@dataclass(frozen=True)
class StaleCandidate:
    """需要回收的任务及其原因。"""

    task_id: uuid.UUID
    reason: str  # 'deadline' | 'lease_expired' | 'orphaned'


# ---------------------------------------------------------------- 时间


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _utc(value: datetime | None) -> datetime | None:
    """统一成 aware UTC（SQLite 读回来是 naive，内存里可能是 aware）。"""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _db(value: datetime | None) -> datetime | None:
    """绑定到 SQL 的字面量：naive UTC（与库里的存储格式一致，避免混合比较）。"""
    normalized = _utc(value)
    return None if normalized is None else normalized.replace(tzinfo=None)


def _deadline_seconds(value: int | None) -> int:
    if value is not None:
        return max(1, int(value))
    return max(1, int(settings.job_total_deadline_seconds or DEFAULT_TOTAL_DEADLINE_SECONDS))


def _lease_seconds(value: int | None) -> int:
    if value is not None:
        return max(1, int(value))
    return max(1, int(settings.job_lease_seconds or DEFAULT_LEASE_SECONDS))


# ---------------------------------------------------------------- 入队


def enqueue(
    session: Session,
    task: Task,
    *,
    now: datetime | None = None,
    deadline_seconds: int | None = None,
) -> Task:
    """把刚插入的 pending 任务标记为"已入队"。

    必须与预扣在**同一个事务**里调用：调用方 commit 之前任何一步失败，
    任务和扣款一起回滚，不会留下"扣了钱没人执行"的行。

    - ``deadline_at`` 只在为空时写入：重新入队/回收**不重置**总截止。
    - 终态任务原样返回，绝不被"重新拉回队列"。
    """
    if task.status in TERMINAL_STATUSES:
        return task
    moment = _utc(now) or _now()
    if task.phase is None:
        task.phase = PHASE_QUEUED
    if task.attempt is None:
        task.attempt = 0
    if task.deadline_at is None:
        task.deadline_at = moment + timedelta(seconds=_deadline_seconds(deadline_seconds))
    if task.status != STATUS_RUNNING:
        task.status = STATUS_PENDING
    return task


# ---------------------------------------------------------------- 领取


def claimable_phase_condition():
    """**只有这些阶段允许被领取执行**——其余一律不许再发起任何外部调用。

    - ``queued`` 且 ``status='pending'``：还没开始，安全重跑。
    - ``claimed``：领过但没发起外部调用，安全重跑（含租约过期/回收回队）。
    - ``submitted`` 且**有**远端 ID：只允许续查原任务。

    刻意排除的三种，都是"可能已经花过钱"的：
    - ``submitting`` / ``finalizing``：请求可能已经发出去，重发就是重复付费；
    - 旧库遗留的 ``status='running' AND phase='queued'``（旧 worker 的 in-process
      执行留下的行）：没有 checkpoint，同样不能重发。

    这道闸必须在**领取**处，而不是只靠回收扫描——worker 先起、租约随后过期的那个
    窗口里，``claim_next`` 可能比 ``recover_stale`` 先跑到。执行器里另有一道同义
    硬闸（``worker._run_claimed``），两道都过不去才谈"重跑"。
    """
    return or_(
        and_(Task.phase == PHASE_QUEUED, Task.status == STATUS_PENDING),
        Task.phase == PHASE_CLAIMED,
        and_(Task.phase == PHASE_SUBMITTED, Task.provider_task_id.is_not(None)),
    )


def _claim_conditions(task_id: uuid.UUID, moment: datetime, attempt: int | None = None):
    conditions = [
        Task.id == task_id,
        Task.status.in_(ACTIVE_STATUSES),
        claimable_phase_condition(),
        or_(Task.lease_expires_at.is_(None), Task.lease_expires_at < _db(moment)),
        # 没有截止的任务一律不许领取：``deadline_at IS NULL`` 只可能来自升级前的旧行，
        # 而 NULL 截止会让"永远 pending 的供应商"永久占着额度与槽位。
        # 旧行由 ``materialize_deadlines`` 基于 created_at 补一次截止（不重置）。
        Task.deadline_at.is_not(None),
    ]
    if attempt is not None:
        conditions.append(Task.attempt == attempt)
    return conditions


def _apply_claim(
    session: Session,
    task_id: uuid.UUID,
    *,
    owner: str,
    moment: datetime,
    lease_seconds: int | None,
    attempt: int | None = None,
) -> Task | None:
    """一条条件 UPDATE 完成领取；抢不到返回 None。

    SQLite 的写锁是库级的，这条语句在写锁内原子完成，跨连接、跨进程都成立。
    PostgreSQL 下靠 ``FOR UPDATE SKIP LOCKED`` 让并发 worker 各拿各的。
    """
    ensure_write_transaction(session)
    if session.bind is not None and session.bind.dialect.name != "sqlite":
        session.execute(
            select(Task.id)
            .where(Task.id == task_id)
            .with_for_update(skip_locked=True)
        )
    expires = moment + timedelta(seconds=_lease_seconds(lease_seconds))
    claimed = session.execute(
        update(Task)
        .where(*_claim_conditions(task_id, moment, attempt))
        .values(
            status=STATUS_RUNNING,
            phase=case((Task.phase == PHASE_QUEUED, PHASE_CLAIMED), else_=Task.phase),
            attempt=Task.attempt + 1,
            lease_owner=owner,
            lease_expires_at=_db(expires),
            heartbeat_at=_db(moment),
            started_at=case((Task.started_at.is_(None), _db(moment)), else_=Task.started_at),
        )
        .execution_options(synchronize_session=False)
    ).rowcount
    if claimed != 1:
        return None
    session.expire_all()
    return session.get(Task, task_id)


def claim_task(
    session: Session,
    task_id: uuid.UUID,
    *,
    owner: str,
    now: datetime | None = None,
    lease_seconds: int | None = None,
) -> Task | None:
    """按 id 领取（单发入口 / 测试用）。不可领取返回 ``None``。"""
    task_id = task_id if isinstance(task_id, uuid.UUID) else uuid.UUID(str(task_id))
    moment = _utc(now) or _now()
    return _apply_claim(
        session, task_id, owner=owner, moment=moment, lease_seconds=lease_seconds
    )


def claim_next(
    session: Session,
    *,
    owner: str,
    now: datetime | None = None,
    lease_seconds: int | None = None,
) -> Task | None:
    """领取下一个可执行任务：租约缺失/过期，且总截止未到。

    先挑一行再对它做条件 UPDATE：真正保证"只有一个 owner"的是那条 UPDATE 里的
    ``attempt`` 条件，不是这里的 SELECT。
    """
    moment = _utc(now) or _now()
    candidate = session.scalar(
        select(Task.id)
        .where(*_claim_conditions_any(moment))
        .order_by(Task.created_at.asc(), Task.id.asc())
        .limit(1)
    )
    if candidate is None:
        return None
    attempt = session.scalar(select(Task.attempt).where(Task.id == candidate))
    return _apply_claim(
        session,
        candidate,
        owner=owner,
        moment=moment,
        lease_seconds=lease_seconds,
        attempt=attempt,
    )


def _claim_conditions_any(moment: datetime):
    return [
        Task.status.in_(ACTIVE_STATUSES),
        claimable_phase_condition(),
        or_(Task.lease_expires_at.is_(None), Task.lease_expires_at < _db(moment)),
        # 同上：没有截止的行先物化，绝不能进可领取集合
        Task.deadline_at.is_not(None),
        Task.deadline_at > _db(moment),
    ]


# ---------------------------------------------------------------- 租约 / fence


def current_lease(task: Task) -> Lease:
    """从一行任务构造它当前的租约凭据（调用方手里已有领取结果时用）。"""
    if task.lease_owner is None or task.lease_expires_at is None:
        raise Fenced(f"任务 {task.id} 没有有效租约")
    return Lease(
        task_id=task.id,
        owner=task.lease_owner,
        attempt=int(task.attempt or 0),
        expires_at=_utc(task.lease_expires_at),
    )


def renew(
    session: Session,
    lease: Lease,
    *,
    now: datetime | None = None,
    lease_seconds: int | None = None,
) -> Lease:
    """心跳续租。租约已过期或已被接管 → ``Fenced``。"""
    moment = _utc(now) or _now()
    ensure_write_transaction(session)
    expires = moment + timedelta(seconds=_lease_seconds(lease_seconds))
    changed = session.execute(
        update(Task)
        .where(
            Task.id == lease.task_id,
            Task.status == STATUS_RUNNING,
            Task.lease_owner == lease.owner,
            Task.attempt == lease.attempt,
            Task.lease_expires_at.is_not(None),
            Task.lease_expires_at > _db(moment),
        )
        .values(lease_expires_at=_db(expires), heartbeat_at=_db(moment))
        .execution_options(synchronize_session=False)
    ).rowcount
    if changed != 1:
        raise Fenced(
            f"续租失败：任务 {lease.task_id} 的租约已失效或被接管（attempt={lease.attempt}）"
        )
    return Lease(
        task_id=lease.task_id, owner=lease.owner, attempt=lease.attempt, expires_at=expires
    )


def check_owner(session: Session, lease: Lease, *, now: datetime | None = None) -> Task:
    """只读校验：owner、attempt、状态、租约都还得对得上。"""
    moment = _utc(now) or _now()
    task = session.get(Task, lease.task_id)
    if task is None:
        raise Fenced(f"任务 {lease.task_id} 不存在")
    if task.status in TERMINAL_STATUSES:
        raise TerminalTask(f"任务 {lease.task_id} 已是终态 {task.status}")
    if task.status != STATUS_RUNNING:
        raise Fenced(f"任务 {lease.task_id} 状态是 {task.status}，不是 running")
    if task.lease_owner != lease.owner or int(task.attempt or 0) != lease.attempt:
        raise Fenced(
            f"任务 {lease.task_id} 已属于 {task.lease_owner}#{task.attempt}，"
            f"不是 {lease.owner}#{lease.attempt}"
        )
    expires = _utc(task.lease_expires_at)
    if expires is None or expires <= moment:
        raise Fenced(f"任务 {lease.task_id} 的租约已过期")
    return task


def fenced_update(
    session: Session,
    lease: Lease,
    *,
    values: dict,
    now: datetime | None = None,
    require_phase: str | tuple[str, ...] | None = None,
) -> None:
    """**所有副作用写入的唯一入口**。

    条件里同时要求 ``attempt`` 与"租约未过期"：前者挡住被接管后的旧 owner，
    后者挡住"已经过期但还没人接管"的僵死写入。``rowcount != 1`` 一律 ``Fenced``，
    调用方必须立刻放弃（不写、不退、不发布素材）。
    """
    moment = _utc(now) or _now()
    ensure_write_transaction(session)
    conditions = [
        Task.id == lease.task_id,
        Task.status == STATUS_RUNNING,
        Task.lease_owner == lease.owner,
        Task.attempt == lease.attempt,
        Task.lease_expires_at.is_not(None),
        Task.lease_expires_at > _db(moment),
    ]
    if require_phase is not None:
        phases = (require_phase,) if isinstance(require_phase, str) else tuple(require_phase)
        conditions.append(Task.phase.in_(phases))
    changed = session.execute(
        update(Task)
        .where(*conditions)
        .values(**values)
        .execution_options(synchronize_session=False)
    ).rowcount
    if changed != 1:
        raise Fenced(
            f"写入被拒：任务 {lease.task_id} 的 owner/attempt/租约已失效"
            f"（{lease.owner}#{lease.attempt}）"
        )


def set_phase(
    session: Session,
    lease: Lease,
    phase: str,
    *,
    values: dict | None = None,
    now: datetime | None = None,
    allow_backwards: bool = False,
) -> None:
    """推进阶段。默认只能往前走（回收走 ``take_over``，不走这里）。"""
    if phase not in PHASES:
        raise QueueError(f"未知阶段：{phase}")
    task = session.get(Task, lease.task_id)
    if task is not None and task.phase in _PHASE_ORDER and not allow_backwards:
        if _PHASE_ORDER[phase] < _PHASE_ORDER[task.phase]:
            raise QueueError(f"阶段不能回退：{task.phase} -> {phase}")
    payload = dict(values or {})
    payload["phase"] = phase
    fenced_update(session, lease, values=payload, now=now)


def checkpoint(
    session: Session,
    lease: Lease,
    *,
    provider_task_id: str,
    provider_fingerprint: str,
    provider_key_ref: str | None,
    now: datetime | None = None,
) -> None:
    """提交成功 → 立即把这个远端 ID 落库（短事务，一次写完，立即 commit）。

    这是"不再重复付费"的唯一支点：ID 一旦落库，恢复路径只会 poll 原 ID。
    落库之前进程死掉的窗口无法消除，只能由 ``take_over`` 明确失败（见模块注释）。
    """
    if not provider_task_id:
        raise QueueError("checkpoint 需要 provider_task_id")
    moment = _utc(now) or _now()
    values: dict[str, Any] = {
        "phase": PHASE_SUBMITTED,
        "provider_task_id": str(provider_task_id)[:128],
        "provider_fingerprint": str(provider_fingerprint)[:64],
        "provider_key_ref": None if provider_key_ref is None else str(provider_key_ref)[:64],
        "submitted_at": _db(moment),
        "next_poll_at": None,
    }
    # 适配器在拿到上游 ID 时经 saveTaskData 交上来的恢复数据（Toonflow 语义）：
    # 与 provider_task_id **同一笔** fence 写入，一起提交。
    # 为什么不用新列：params_json 已有、且从不出现在任何 API 响应里
    # （TaskOut 是显式字段表，task_history_schemas 是白名单 DTO），
    # 加列要动 models.py + migrate.py 两处迁移，收益不成比例。
    payload = recovery.take_pending()
    if payload:
        try:
            existing = session.scalar(select(Task.params_json).where(Task.id == lease.task_id))
            current = json.loads(existing) if existing else {}
        except (TypeError, ValueError):
            current = {}
        if not isinstance(current, dict):
            current = {}
        merged = recovery.merge_into_params(current, recovery.build_record(payload, now=moment))
        values["params_json"] = json.dumps(merged, ensure_ascii=False)
    fenced_update(session, lease, values=values, now=moment)


def strip_reserved(params: dict | None) -> dict:
    """剥掉 ``params_json`` 里的系统保留键（``_`` 前缀），只留业务参数。

    给"要把参数交给下游构造请求/做哈希/复制到别处"的地方用：
    恢复数据里有上游 task_id 和可能的内网 URL，**不该跟着业务参数一起走**。
    """
    return {k: v for k, v in (params or {}).items() if not str(k).startswith(RESERVED_PARAM_PREFIX)}


def load_recovery(task: Task) -> dict | None:
    """读回接单时落下的恢复数据；没有就返回 ``None``。

    恢复路径把它塞进 ``PollRequest.data``，让需要"额外游标"的供应商能续查。
    只按 ID 就能续查的供应商直接忽略即可。
    """
    return recovery.load(task)


def finish(
    session: Session,
    lease: Lease,
    *,
    status: str,
    values: dict | None = None,
    now: datetime | None = None,
) -> None:
    """写终态并释放租约。终态必须走 fence——旧 owner 不许发布结果。"""
    if status not in TERMINAL_STATUSES:
        raise QueueError(f"finish 只接受终态，收到 {status}")
    moment = _utc(now) or _now()
    payload = dict(values or {})
    payload.update(
        status=status,
        lease_owner=None,
        lease_expires_at=None,
        heartbeat_at=None,
        next_poll_at=None,
        finished_at=payload.get("finished_at", _db(moment)),
    )
    fenced_update(session, lease, values=payload, now=moment)


def cancellable_condition():
    """**用户取消**的资格条件（可以安全取消的行）。

    三个条件缺一不可：

    - ``status IN (pending, running)``：终态一律不动——这是幂等的根（重复取消、
      并发双击都不会二次退款）；
    - ``phase IN CANCELLABLE_PHASES``：越过提交点的（submitted/finalizing）不碰；
    - ``provider_task_id IS NULL``：有远端 ID 说明上游已经接受，取消只会白花钱。
    """
    return and_(
        Task.status.in_(ACTIVE_STATUSES),
        Task.phase.in_(CANCELLABLE_PHASES),
        Task.provider_task_id.is_(None),
    )


def cancel_unsubmitted(
    session: Session,
    task_id: uuid.UUID,
    *,
    error_code: str = "cancelled_by_user",
    error_message: str = "已取消：本次未提交上游",
    now: datetime | None = None,
) -> bool:
    """把"还没交给上游"的任务直接写成 failed（用户主动取消）。返回是否真的改了此行。

    与 ``finish`` 的区别：**这里没有租约**。取消来自用户请求，不是 worker，所以
    没有 owner/attempt 可 fence，改成把"此刻仍然可取消"整件事写进 ``WHERE``：

    - 条件命中 → 一行更新成功，调用方负责退款（``rowcount==1`` 只可能有一次）；
    - 条件不命中（已被取消 / 已结算 / 已提交）→ ``False``，调用方按冲突处理，
      **一分钱都不许退**。

    同时清掉租约三件套（``lease_owner`` / ``lease_expires_at`` / ``heartbeat_at``）。
    这不是装饰：正在跑的 worker 之后任何一次 ``renew`` / ``set_phase`` /
    ``checkpoint`` / ``finish`` 都会因为 ``status != running`` 被 ``fenced_update``
    判成 ``Fenced``，于是它立刻放弃执行（见 ``worker._run_claimed`` 的
    ``except (Fenced, TerminalTask)`` 分支），绝不再碰上游、也绝不发布结果。
    """
    moment = _utc(now) or _now()
    ensure_write_transaction(session)
    changed = session.execute(
        update(Task)
        .where(Task.id == task_id, cancellable_condition())
        .values(
            status=STATUS_FAILED,
            error_code=error_code,
            error_message=(error_message or "")[:200],
            finished_at=_db(moment),
            lease_owner=None,
            lease_expires_at=None,
            heartbeat_at=None,
            next_poll_at=None,
        )
        .execution_options(synchronize_session=False)
    ).rowcount
    return changed == 1


def materialize_deadlines(
    session: Session, *, now: datetime | None = None, limit: int = 200
) -> list[uuid.UUID]:
    """给 ``deadline_at`` 为 NULL 的旧行补一次截止：``created_at + 总时限``。

    为什么必须补：升级前的行没有截止时间，而领取条件要求"有截止"。不补的话，
    这类行要么领不到（永远排队），要么被当成"永不到期"（供应商一直 pending 时
    心跳会一直续租，永久占额度）。补的规则刻意用 ``created_at`` 而不是 ``now``：
    **已经在队列里放太久的旧任务应当立刻过期，而不是每次重启重新获得一小时**。

    每条目单独一条条件 UPDATE（``WHERE deadline_at IS NULL``），可重入、可并发，
    绝不会覆盖别人已经写好的截止。返回本次真正补齐的行 id。
    """
    moment = _utc(now) or _now()
    total = timedelta(seconds=_deadline_seconds(None))
    rows = session.execute(
        select(Task.id, Task.created_at)
        .where(Task.deadline_at.is_(None), Task.status.in_(ACTIVE_STATUSES))
        .order_by(Task.created_at.asc(), Task.id.asc())
        .limit(max(1, int(limit)))
    ).all()
    if not rows:
        return []

    ensure_write_transaction(session)
    filled: list[uuid.UUID] = []
    for task_id, created_at in rows:
        base = _utc(created_at) or moment
        changed = session.execute(
            update(Task)
            .where(Task.id == task_id, Task.deadline_at.is_(None))
            .values(deadline_at=_db(base + total))
            .execution_options(synchronize_session=False)
        ).rowcount
        if changed == 1:
            filled.append(task_id)
    return filled


def deadline_passed(session: Session, task_id: uuid.UUID, *, now: datetime | None = None) -> bool:
    """只读判定：这个任务的总截止是不是已经过了（心跳靠它决定不再续租）。"""
    moment = _utc(now) or _now()
    due = session.scalar(select(Task.deadline_at).where(Task.id == task_id))
    normalized = _utc(due)
    return normalized is not None and normalized <= moment


# ---------------------------------------------------------------- 回收


def stale_candidates(
    session: Session, *, now: datetime | None = None, limit: int = 200
) -> list[StaleCandidate]:
    """需要回收的任务：总截止已过，或 running 但租约已过期/缺失。

    只挑"running 且没租约"的行；全新 ``pending`` 行不属于候选——它们本来就等着
    被 ``claim_next`` 领走，不该每轮回收都扫一遍。
    """
    moment = _utc(now) or _now()
    rows = session.execute(
        select(Task.id, Task.status, Task.phase, Task.deadline_at, Task.lease_expires_at)
        .where(
            Task.status.in_(ACTIVE_STATUSES),
            or_(
                Task.deadline_at.is_not(None) & (Task.deadline_at <= _db(moment)),
                (Task.status == STATUS_RUNNING)
                & or_(Task.lease_expires_at.is_(None), Task.lease_expires_at < _db(moment)),
            ),
        )
        .order_by(Task.created_at.asc(), Task.id.asc())
        .limit(max(1, int(limit)))
    ).all()

    candidates: list[StaleCandidate] = []
    for task_id, status, phase, deadline_at, lease_expires_at in rows:
        expires = _utc(lease_expires_at)
        due = _utc(deadline_at)
        if due is not None and due <= moment:
            reason = "deadline"
        elif status == STATUS_RUNNING and expires is None:
            reason = "orphaned"
        else:
            reason = "lease_expired"
        candidates.append(StaleCandidate(task_id=task_id, reason=reason))
    return candidates


def take_over(
    session: Session,
    *,
    candidate: StaleCandidate,
    now: datetime | None = None,
    owner: str | None = None,
    lease_seconds: int | None = None,
) -> str:
    """原子回收一个任务，返回 ``requeued`` / ``fail_submit_uncertain`` /
    ``fail_deadline`` / ``skipped``。

    判定顺序（先截止、再阶段）：

    - 总截止已过 → ``fail_deadline``（调用方补 error_code 并退款）
    - ``queued`` / ``claimed`` → ``requeued``：还没发起外部调用，安全重跑
    - ``submitted`` 且有远端 ID → ``requeued``（保持 phase=submitted，恢复只 poll）
    - ``submitting`` / ``finalizing`` 无远端 ID → ``fail_submit_uncertain``
    - 旧库遗留的 ``running + queued`` → ``fail_submit_uncertain``（见模块注释）
    - 其它（已被别人接管、已是终态）→ ``skipped``

    返回 fail_* 时，本函数会把任务**接管到自己名下**（attempt+1、写入租约），
    这样调用方可以拿到 ``current_lease(task)`` 继续做 fence 化的失败+退款；
    即使调用方随后崩溃，下一轮回收会重新判定，退款由账本唯一约束兜底只发生一次。
    """
    moment = _utc(now) or _now()
    task = session.get(Task, candidate.task_id)
    if task is None:
        return TAKEOVER_SKIPPED
    if task.status in TERMINAL_STATUSES:
        return TAKEOVER_SKIPPED

    observed_status = task.status
    observed_phase = task.phase or PHASE_QUEUED
    observed_attempt = int(task.attempt or 0)
    expires = _utc(task.lease_expires_at)
    due = _utc(task.deadline_at)
    # 租约还活着但**已经过了总截止**时照样要接管：执行线程可能卡在一个"一直滴答
    # 不断返回数据"的供应商请求里，心跳会一直续租，靠租约过期永远等不到。
    overdue = due is not None and due <= moment

    if not overdue:
        # **重新校验当下的回收资格**，不能只看调用方拿到的旧快照：
        # - 别人刚续上租约 → 不是 stale，跳过；
        # - 已经被人回收回队（status 变回 pending）→ 它在等正常领取，不是 stale，
        #   再宣告一次 requeued 就会让两个 session 对同一行都说"我回收了"（真实竞态）。
        # 只有"此刻确实卡在 running 且没有有效租约"的行才是本次的回收对象。
        # 逾期（overdue）不受这条限制：过期的 pending 行同样要判死退款。
        if observed_status != STATUS_RUNNING:
            return TAKEOVER_SKIPPED
        if expires is not None and expires > moment:
            return TAKEOVER_SKIPPED

    # 旧库遗留的"真的跑过"的行：旧实现领取时一定会写 ``started_at``，而新队列
    # 领取第一步就把 phase 改成 ``claimed``。所以 ``running + queued + started_at``
    # 这个组合只可能来自升级前那套 Web 进程内执行——它可能已经花过钱，只能失败退款。
    # 反过来 ``started_at`` 为空说明从来没真正开始，回队重跑是安全的。
    legacy_running = (
        observed_status == STATUS_RUNNING
        and observed_phase == PHASE_QUEUED
        and task.started_at is not None
        and task.provider_task_id is None
    )

    if due is not None and due <= moment:
        action = TAKEOVER_FAIL_DEADLINE
    elif legacy_running:
        action = TAKEOVER_FAIL_UNCERTAIN
    elif observed_phase in (PHASE_QUEUED, PHASE_CLAIMED):
        action = TAKEOVER_REQUEUED
    elif observed_phase == PHASE_SUBMITTED and task.provider_task_id:
        action = TAKEOVER_REQUEUED
    elif observed_phase in (PHASE_SUBMITTING, PHASE_FINALIZING):
        action = TAKEOVER_FAIL_UNCERTAIN
    else:
        action = TAKEOVER_SKIPPED

    if action == TAKEOVER_SKIPPED:
        return TAKEOVER_SKIPPED

    ensure_write_transaction(session)
    # 逾期时**不再要求租约已过期**：真正挡住"接管后的旧 owner"的是 attempt。
    # 租约还活着只说明执行线程还在跑（甚至还在被心跳续租），不代表它有权继续占预算。
    fence = [
        Task.id == candidate.task_id,
        Task.status == observed_status,
        Task.phase == observed_phase,
        Task.attempt == observed_attempt,
    ]
    if not overdue:
        fence.append(
            or_(Task.lease_expires_at.is_(None), Task.lease_expires_at <= _db(moment))
        )

    if action == TAKEOVER_REQUEUED:
        requeued_phase = PHASE_SUBMITTED if observed_phase == PHASE_SUBMITTED else PHASE_QUEUED
        changed = session.execute(
            update(Task)
            .where(*fence)
            .values(
                status=STATUS_PENDING,
                phase=requeued_phase,
                lease_owner=None,
                lease_expires_at=None,
                heartbeat_at=None,
                next_poll_at=None,
            )
            .execution_options(synchronize_session=False)
        ).rowcount
        if changed != 1:
            return TAKEOVER_SKIPPED
        session.expire_all()
        return TAKEOVER_REQUEUED

    # fail_*：接管到自己名下，让调用方能在 fence 保护下写终态 + 退款
    claim_owner = owner or f"recover-{uuid.uuid4().hex[:12]}"
    changed = session.execute(
        update(Task)
        .where(*fence)
        .values(
            status=STATUS_RUNNING,
            attempt=Task.attempt + 1,
            lease_owner=claim_owner,
            lease_expires_at=_db(moment + timedelta(seconds=_lease_seconds(lease_seconds))),
            heartbeat_at=_db(moment),
        )
        .execution_options(synchronize_session=False)
    ).rowcount
    if changed != 1:
        return TAKEOVER_SKIPPED
    session.expire_all()
    return action


def has_live_lease(session: Session, *, now: datetime | None = None) -> bool:
    """库里有未过期的租约吗？Web 进程不再靠它做清扫，只用于诊断/测试。"""
    moment = _utc(now) or _now()
    row = session.scalar(
        select(Task.id)
        .where(
            Task.status == STATUS_RUNNING,
            Task.lease_expires_at.is_not(None),
            Task.lease_expires_at > _db(moment),
        )
        .limit(1)
    )
    return row is not None


def fingerprint(
    *, adapter: str, base_url: str, key_ref: str | None, model: str, secret: str | None
) -> str:
    """恢复上下文指纹：**必须包含原实际凭据的不可逆摘要**。

    只存 ``key_ref``（``provider_keys.id``）不够：同一个 Key 行下的 ``api_key``
    可以被后台直接改写，id 不变、账号其实已经换了。所以这里把
    ``sha256(secret)`` 一起拌进指纹：

        sha256("adapter|base_url|key_ref|model|sha256(secret)")[:32]

    - 明文 secret 绝不进 Task 字段 / API / 日志；落库的只有 32 位十六进制摘要。
    - 恢复时用**当前**同一 ``key_ref``（没有 Key 行时退回 ``providers.api_key``
      或 .env 配置）重新算一遍：算不出来或算出来不一样，就说明凭据/地址/适配器
      被改过，只能"安全失败 + 退款"，绝不能用新凭据去 poll 别人的账号。
    """
    import hashlib

    digest = hashlib.sha256((secret or "").encode("utf-8")).hexdigest()
    raw = "|".join([adapter or "", base_url or "", key_ref or "", model or "", digest])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]
