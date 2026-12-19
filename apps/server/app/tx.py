"""提交占位与事务原语。

这里只解决一件事：**同一节点同一时刻只能有一个未完成任务**。

为什么不是"先查再插"：两个连接都在自己事务的快照里看不到对方，都能通过检查，
于是重复建任务、重复扣费。也刻意没有用进程内锁——多进程部署下完全失效。

SQLite 没有行锁，所以真正起作用的是把"检查 + 插入"压进**一条语句**：
``INSERT ... SELECT ... WHERE NOT EXISTS (活跃任务)``。SQLite 的写锁是库级的，
这条语句在写锁内原子完成，跨连接、跨进程都成立。

PostgreSQL 下这条语句的可见性受 READ COMMITTED 快照影响，因此额外先对画布节点行
``SELECT ... FOR UPDATE``（SQLite 方言不会真的渲染 FOR UPDATE，是无害空操作）：
同一节点的并发提交会在行锁上排队，后来的语句能看到前一个事务已提交的任务。
PG 分支**没有在真实 PostgreSQL 上验证**；要在 PG 上拿到硬保证，最终仍应加
``(node_id) WHERE status IN ('pending','running')`` 的部分唯一索引（需要迁移，本轮不做）。
"""

import json
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import exists, insert, literal, select
from sqlalchemy.orm import Session

from .models import Canvas, CanvasNode, Project, Task, User

#: 视为"节点还在忙"的任务状态。终态（succeeded/failed）允许再次提交。
ACTIVE_TASK_STATUSES = ("pending", "running")


def ensure_write_transaction(session: Session) -> None:
    """在 SQLite 上保证"真的有一个事务"再开 SAVEPOINT。

    pysqlite 传统模式下 BEGIN 是驱动在第一条 DML 之前隐式发出的。
    如果调用方只做了 SELECT，SQLAlchemy 的 ``begin_nested()`` 会让 SAVEPOINT
    成为事务里的第一条语句：它自己开启事务，``RELEASE`` 时**直接提交**，
    之后 ``session.rollback()`` 再也撤不回来（余额被扣、流水还在）。

    因此这里在嵌套之前显式开一个**写**事务（IMMEDIATE）：
    - SAVEPOINT 变成真正的子事务，rollback 能连扣款一起撤掉；
    - 先拿到写锁，避免"两个连接都持有共享锁、再同时升级写锁"的死锁。

    作用范围只有账本这一小段短事务，读多写少的请求仍走默认的隐式事务，
    不会因为显式 BEGIN 而在长耗时调用（例如模型对话）期间占着锁不放。
    """
    connection = session.connection()
    if connection.dialect.name != "sqlite":
        return
    dbapi_connection = connection.connection.dbapi_connection
    if dbapi_connection is None or getattr(dbapi_connection, "in_transaction", False):
        return
    connection.exec_driver_sql("BEGIN IMMEDIATE")


def _now() -> datetime:
    return datetime.now(timezone.utc)


class TargetGone(RuntimeError):
    """提交目标（节点/画布/项目）在"归属检查"之后、占槽之前消失了。

    必须在**占槽的同一写事务里**从数据库权威重验，否则会出现：

    - 请求 A 通过了 ``_owned_canvas`` 的归属检查；
    - 请求 B 在这个间隙里 ``delete_project`` 成功（软删画布/项目）；
    - A 继续 ``claim_submission``，只查"节点有没有活跃任务"，于是照建任务、照扣费。

    结果就是"已删除项目里凭空多了一个已扣款任务"。这里把两种情况分开：
    目标被删 → 404 ``not_found``；节点被移走/替换（同一 id 换了画布或类型）→ 409。
    """

    def __init__(self, message: str, *, status_code: int = 404, code: str = "not_found") -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


class AccountInDebt(RuntimeError):
    """账户处于欠款（负余额）：暂停一切新的生成/算子/对话请求。"""

    def __init__(self, balance: int):
        super().__init__(f"账户欠 {-balance} 积分")
        self.balance = balance


def assert_not_in_debt(session: Session, user_id: uuid.UUID) -> int:
    """读**数据库**里的真实余额，欠款就抛 AccountInDebt。

    不读调用方手里的 ORM 对象：并发补扣后它可能还是旧值。
    PostgreSQL 上顺带锁用户行，让"检查 + 提交"对同一用户串行；
    SQLite 没有行锁，由调用方在同一短写事务里执行来保证。
    """
    if session.bind is not None and session.bind.dialect.name != "sqlite":
        session.execute(select(User.id).where(User.id == user_id).with_for_update())
    balance = session.scalar(select(User.credits).where(User.id == user_id))
    if balance is not None and balance < 0:
        raise AccountInDebt(int(balance))
    return 0 if balance is None else int(balance)


def active_task(session: Session, node_id: str) -> Task | None:
    """该节点当前未完成的任务（没有则 None）。"""
    return session.scalar(
        select(Task)
        .where(Task.node_id == node_id, Task.status.in_(ACTIVE_TASK_STATUSES))
        .order_by(Task.created_at.desc(), Task.id.desc())
        .limit(1)
    )


def _task_values(
    *,
    node: CanvasNode,
    user_id: uuid.UUID,
    model_id: str,
    model_uid: uuid.UUID | None,
    provider: str,
    credit_cost: int,
    params: dict[str, Any],
    wallet: str = "paid",
) -> dict[str, Any]:
    return {
        "id": uuid.uuid4(),
        "node_id": node.id,
        "canvas_id": node.canvas_id,
        "user_id": user_id,
        "model_id": model_id,
        "model_uid": model_uid,
        "provider": provider,
        "wallet": wallet,
        "params_json": _dumps(params),
        "status": "pending",
        "provider_task_id": None,
        "credit_cost": credit_cost,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "latency_ms": 0,
        "asset_id": None,
        "error_code": None,
        "error_message": None,
        "created_at": _now(),
        "started_at": None,
        "finished_at": None,
        # 持久队列字段：入队时由 task_queue.enqueue() 写 deadline_at，
        # 其余保持"未领取/未提交"的空态。这里必须给全，否则下面缺字段检查会炸。
        "phase": "queued",
        "attempt": 0,
        "lease_owner": None,
        "lease_expires_at": None,
        "heartbeat_at": None,
        "deadline_at": None,
        "next_poll_at": None,
        "submitted_at": None,
        "provider_key_ref": None,
        "provider_fingerprint": None,
    }


def _dumps(params: dict[str, Any]) -> str:
    return json.dumps(params, ensure_ascii=False)


def _revalidate_submit_target(session: Session, node: CanvasNode) -> None:
    """在写事务内用数据库当前状态复核目标；不信任调用方手里的 ORM 缓存。

    三条判定（顺序有讲究）：
    1. 节点行不存在 → 404（被删了）；
    2. 节点被移到别的画布 / 类型被替换 → 409（同一个 id 已经不是原来那个节点）；
    3. 节点所在画布或其项目已软删 → 404（``DELETE /projects|canvases`` 是软删，
       节点行还在，只有 ``deleted_at`` 变了）。

    验证边界：**SQLite 已实测**（本函数运行在 ``BEGIN IMMEDIATE`` 里，检查与插入
    之间没有别的写者，真实文件库 + 两连接交错用例为证）。PostgreSQL 分支
    **未验证**：本轮没有真实 PG 环境，也没有为它加行锁/隔离级实现，所以不能声称
    "PG 下同样原子"。要在 PG 上拿到硬保证，需要单独的锁/索引设计与真实验证。
    """
    current = session.execute(
        select(CanvasNode.canvas_id, CanvasNode.kind).where(CanvasNode.id == node.id)
    ).first()
    if current is None:
        raise TargetGone("目标节点已不存在，请刷新画布后重试")
    if current.canvas_id != node.canvas_id:
        raise TargetGone(
            "目标节点已被移动到其它画布，请刷新画布后重试",
            status_code=409,
            code="target_moved",
        )
    if current.kind != node.kind:
        raise TargetGone(
            "目标节点的类型已变更，请刷新画布后重试",
            status_code=409,
            code="target_changed",
        )
    alive = session.execute(
        select(Canvas.id)
        .join(Project, Project.id == Canvas.project_id)
        .where(
            Canvas.id == current.canvas_id,
            Canvas.deleted_at.is_(None),
            Project.deleted_at.is_(None),
        )
    ).first()
    if alive is None:
        raise TargetGone("画布或项目已被删除，请刷新后重试")


def claim_submission(
    session: Session,
    *,
    node: CanvasNode,
    user_id: uuid.UUID,
    model_id: str,
    model_uid: uuid.UUID | None,
    provider: str,
    credit_cost: int,
    params: dict[str, Any],
    wallet: str = "paid",
) -> Task | None:
    """原子占位：抢占该节点的提交槽位。

    返回插入的 ``Task``；若该节点已有 pending/running 任务，返回 ``None``
    （调用方应回滚并回 409）。写在这个函数里但不提交，调用方负责 commit，
    因此后续扣费失败会连任务一起回滚，不留占位。
    """
    # 先在短写事务里做欠款检查：SQLite 用 BEGIN IMMEDIATE 把"检查 + 插入"串起来，
    # PG 用用户行锁；读的是数据库余额，不看可能过期的 ORM 对象。
    ensure_write_transaction(session)
    # 目标权威复核：必须在同一写事务里、在扣费与插入之前。
    # 否则"归属检查通过 → 别的请求把画布删了 → 这里照建任务照扣费"。
    _revalidate_submit_target(session, node)
    if wallet == "paid":
        assert_not_in_debt(session, user_id)

    if session.bind is not None and session.bind.dialect.name != "sqlite":
        # PG：先锁住节点行，让同一节点的并发提交排队（SQLite 方言会忽略 FOR UPDATE）
        session.execute(
            select(CanvasNode.id).where(CanvasNode.id == node.id).with_for_update()
        )

    values = _task_values(
        node=node,
        user_id=user_id,
        model_id=model_id,
        model_uid=model_uid,
        provider=provider,
        credit_cost=credit_cost,
        params=params,
        wallet=wallet,
    )
    table = Task.__table__
    columns = [column.name for column in table.columns]
    missing = set(columns) - set(values)
    if missing:  # 模型加了列却忘了在这里补值：宁可炸，也不要插半条任务
        raise RuntimeError(f"claim_submission 缺少字段：{sorted(missing)}")

    selection = select(
        *[literal(values[name], type_=table.c[name].type) for name in columns]
    ).where(
        ~exists().where(
            (Task.node_id == node.id) & (Task.status.in_(ACTIVE_TASK_STATUSES))
        )
    )
    # PG + psycopg3 对无 RETURNING 的 INSERT ... SELECT 返回 rowcount == -1；
    # 直接 RETURNING Task.id（SQLite 3.35+ 与 PG 均支持），拿不到即抢槽失败。
    inserted_id = session.scalar(
        insert(Task).from_select(columns, selection).returning(Task.id)
    )
    if inserted_id is None:
        return None
    return session.get(Task, inserted_id)
