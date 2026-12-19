"""用户主动取消「还没交给上游」的生成任务。

为什么单独一个模块
------------------
取消既不是"入队"也不是"worker 收尾"：它由**用户请求**触发，没有租约可 fence，
却要同时改动"任务状态 + 钱包 + 节点状态"。放这里能让三条事实集中在一处：

1. **状态**：不虚构 ``cancelled`` 状态。仓库只有四个真实状态
   （``pending/running/succeeded/failed``，见 ``task_history.STATUSES``），
   取消记成 ``failed`` + ``error_code='cancelled_by_user'``，
   这样历史、结算、后台统计、客户端都**不需要**认识一个新状态。
2. **钱**：预扣多少退多少，退的**钱包与路径跟既有失败退款完全一致**——
   直接复用 ``worker.refund_task``：``paid`` 进付费钱包（``ledger.refund``），
   ``free`` 只回**原日期桶**（``wallet.refund_free``）。这里不发明任何新规则。
   幂等由账本唯一约束 ``uq_ledger_ref_kind`` 兜底：同一任务同一 kind 只会有一行。
3. **并发**：先 ``SELECT ... FOR UPDATE`` 把行锁住（PG 上真正生效；SQLite 上
   SQLAlchemy 直接省略该子句，靠 ``BEGIN IMMEDIATE`` 的写锁串行化），
   再走 ``task_queue.cancel_unsubmitted`` 的**条件更新**——"仍然可取消"写在
   ``WHERE`` 里，所以并发双击只有一个能成功，另一个拿到 409，绝不会二次退款。

不变的部分（硬约束）
--------------------
``GET /api/tasks/{id}``、任务历史、结算/退款既有行为一律不动：取消只是走了
一条"更早失败"的路径，收尾动作与 worker 的失败收尾（``_fail_task``）同款：
写终态 → 退款 → ``settlement.mark_failed_refunded`` → 节点状态 failed。
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from . import settlement, task_queue
from .models import CanvasNode, Task
from .worker import refund_task

#: 取消成功后落在 ``Task.error_code`` 上的标记（历史接口按它翻中文文案）。
CANCEL_ERROR_CODE = "cancelled_by_user"
#: 任务行自己的错误信息。**故意不提"积分已退回"**：完整承诺只出现在
#: ``task_history.SAFE_ERROR_MESSAGES`` 那一条（这条路径一定退过款才写）。
CANCEL_ERROR_MESSAGE = "已取消：本次未提交上游"

#: ``CancelResult.kind`` 的取值，同时也是返回给客户端的错误码。
CANCELLED = "cancelled"
NOT_FOUND = "not_found"
TASK_ALREADY_SUBMITTED = "task_already_submitted"
TASK_NOT_CANCELLABLE = "task_not_cancellable"


@dataclass(frozen=True)
class CancelResult:
    """一次取消请求的结论。``kind`` 不是 ``cancelled`` 时一律不能退款。"""

    kind: str
    task: Task | None = None
    refunded: int = 0

    @property
    def cancelled(self) -> bool:
        return self.kind == CANCELLED


def _lock_task(session: Session, task_id: uuid.UUID, user_id: uuid.UUID) -> Task | None:
    """锁住"**属于这个用户**"的任务行。

    归属条件直接写进查询：别人的任务与不存在的任务走同一条 return，
    调用方一律 404，不泄漏"这个 id 存在但不是你的"。
    """
    return session.scalar(
        select(Task)
        .where(Task.id == task_id, Task.user_id == user_id)
        .with_for_update()
    )


def cancel_task(
    session: Session,
    *,
    task_id: uuid.UUID,
    user_id: uuid.UUID,
    now: datetime | None = None,
) -> CancelResult:
    """尝试取消一个任务。**不 commit**——事务边界归调用方（路由）。"""
    task = _lock_task(session, task_id, user_id)
    if task is None:
        return CancelResult(NOT_FOUND)

    # 终态优先判定：重复取消、并发双击、取消后又结算完毕，都落在这里。
    # 返回 409 而不是 200，更不会走到退款（幂等的第二条防线在账本唯一约束）。
    if task.status in task_queue.TERMINAL_STATUSES:
        return CancelResult(TASK_NOT_CANCELLABLE, task)

    # 已交给上游：远端可能已经计费，取消等于"钱花了、ID 丢了"。
    if task.provider_task_id or task.phase in (
        task_queue.PHASE_SUBMITTED,
        task_queue.PHASE_FINALIZING,
    ):
        return CancelResult(TASK_ALREADY_SUBMITTED, task)

    if not task_queue.cancel_unsubmitted(
        session, task.id, error_code=CANCEL_ERROR_CODE, error_message=CANCEL_ERROR_MESSAGE, now=now
    ):
        # 行锁之外还有并发窗口（另一个进程刚好抢先取消/结算）：条件更新失败就认输。
        session.refresh(task)
        kind = (
            TASK_NOT_CANCELLABLE
            if task.status in task_queue.TERMINAL_STATUSES
            else TASK_ALREADY_SUBMITTED
        )
        return CancelResult(kind, task)

    session.refresh(task)
    refunded = int(task.credit_cost or 0)
    refund_task(session, task, refunded)
    settlement.mark_failed_refunded(task, refunded)

    node = session.get(CanvasNode, task.node_id)
    if node is not None and node.status in ("queued", "running"):
        node.status = "failed"
    return CancelResult(CANCELLED, task, refunded)
