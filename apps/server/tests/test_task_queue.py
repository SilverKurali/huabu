"""队列契约测试（红）：`app/task_queue.py` 的租约 / fence / 回收语义。

本文件是 `docs/specs/2026-10-31-work5-queue-contract.md` 第 2 节的**可执行版本**：
只断言契约写明的事实，不修改任何 app 代码。实现尚未落地时收集阶段直接
`ImportError: cannot import name ... from 'app.task_queue'`，这是预期结果。

四条硬规矩：

1. 时间一律显式传 `now=`，绝不 `sleep`、绝不读真实时钟；
2. 用临时**文件** SQLite + 两个独立 Session 验证跨连接原子性。`sqlite://` 内存库配
   StaticPool 时两个 Session 共用同一条 DBAPI 连接，"并发"退化成同一条连接上的
   顺序语句，`rollback()` 还会互相污染，断言就失去了意义（`tests/test_concurrency.py`
   也为同样的理由改用文件库）；
3. 每个用例自带 engine / sessionmaker 与建表，**不依赖** `tests/conftest.py` 的
   `session_factory`（那个 fixture 会由主会话改动）；
4. 契约允许"返回 None"或"抛 TerminalTask"两种拒绝方式的地方，用 `_reclaim()` 统一，
   两种都算通过；
5. 契约**没**写死的收尾方式（take_over 返回 fail_* 时，是把任务直接写成 failed，
   还是先接管到自己名下、再由调用方在 fence 里补终态＋退款）两种都接受，但
   "既不落终态、又没给调用方一个可用租约"的模糊态不允许——那样任务会永久占额度。
"""

import dataclasses
import threading
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.orm import sessionmaker

from app.ledger import consume
from app.models import Base, Canvas, CanvasNode, Ledger, Project, Task, User
from app.task_queue import (
    DEFAULT_HEARTBEAT_SECONDS,
    DEFAULT_LEASE_SECONDS,
    DEFAULT_POLL_INTERVAL_SECONDS,
    DEFAULT_TOTAL_DEADLINE_SECONDS,
    PHASES,
    Fenced,
    Lease,
    QueueError,
    StaleCandidate,
    StaleFingerprint,
    TerminalTask,
    check_owner,
    checkpoint,
    claim_next,
    claim_task,
    enqueue,
    fenced_update,
    finish,
    has_live_lease,
    renew,
    set_phase,
    stale_candidates,
    take_over,
)

#: 所有用例共用的基准时刻（naive UTC，与库列一致）。相对时间一律用 `at()` 派生。
T0 = datetime(2026, 10, 31, 0, 0, 0)


class _Bag:
    """轻量容器：装 env / 预置数据 / 行快照，避免到处拼 SimpleNamespace。"""

    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)


def at(seconds: float) -> datetime:
    """基准时刻之后第 seconds 秒。"""
    return T0 + timedelta(seconds=seconds)


def naive_utc(value: datetime | None) -> datetime | None:
    """把 aware 归一成 naive UTC，便于与 `at()` 直接比。"""
    if value is None:
        return None
    if value.tzinfo is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


def same_moment(actual: datetime | None, expected: datetime | None, *, seconds: float = 1e-6) -> bool:
    left, right = naive_utc(actual), naive_utc(expected)
    if left is None or right is None:
        return left is right
    return abs((left - right).total_seconds()) < seconds


@pytest.fixture()
def queue_env(tmp_path):
    """临时文件库 + 独立 sessionmaker：两个 Session 就是两个真实连接。

    文件库（而非内存库）是刻意的：契约里每一条都是"跨连接才成立"的事实。
    """
    db_path = tmp_path / "queue" / "queue.db"
    db_path.parent.mkdir(parents=True)
    engine = create_engine(
        f"sqlite:///{db_path}",
        connect_args={"check_same_thread": False, "timeout": 15},
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    try:
        yield _Bag(engine=engine, factory=factory, db_path=db_path)
    finally:
        engine.dispose()


def provision(env) -> _Bag:
    """建用户 / 项目 / 画布 / 节点，返回可复用的 id（每个用例各自一个干净库）。"""
    with env.factory() as session:
        user = User(account=f"alice-{uuid.uuid4().hex[:8]}", password_hash="x", credits=100)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="C")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id="image-1", canvas_id=canvas.id, kind="image", title="主图"))
        session.commit()
        return _Bag(user_id=user.id, canvas_id=canvas.id)


def make_task(env, data, *, status: str = "pending", credit_cost: int = 0) -> uuid.UUID:
    """按生产路径建一条任务：先落行、再 enqueue（写 phase/deadline），最后提交。"""
    with env.factory() as session:
        task = Task(
            node_id="image-1",
            canvas_id=data.canvas_id,
            user_id=data.user_id,
            model_id="mock-image",
            provider="mock",
            status=status,
            credit_cost=credit_cost,
            params_json='{"prompt": "画图"}',
        )
        session.add(task)
        session.flush()
        enqueue(session, task, now=T0, deadline_seconds=DEFAULT_TOTAL_DEADLINE_SECONDS)
        session.commit()
        return task.id


_FIELDS = (
    "status",
    "phase",
    "attempt",
    "lease_owner",
    "lease_expires_at",
    "heartbeat_at",
    "deadline_at",
    "next_poll_at",
    "submitted_at",
    "provider_task_id",
    "provider_fingerprint",
    "provider_key_ref",
    "error_code",
    "finished_at",
)


def snapshot(env, task_id: uuid.UUID) -> _Bag:
    """读回一行的全部队列字段（缺列时这里就是 AttributeError，正好暴露迁移没做）。"""
    with env.factory() as session:
        task = session.get(Task, task_id)
        assert task is not None, f"任务 {task_id} 不见了"
        return _Bag(**{name: getattr(task, name) for name in _FIELDS})


def row_counts(env) -> _Bag:
    with env.factory() as session:
        return _Bag(
            tasks=session.scalar(select(func.count()).select_from(Task)),
            ledgers=session.scalar(select(func.count()).select_from(Ledger)),
        )


def lease_of(task: Task, owner: str) -> Lease:
    """按契约的 Lease 结构复述一次领取结果（expires_at 原样透传，不做归一）。"""
    return Lease(
        task_id=task.id,
        owner=owner,
        attempt=task.attempt,
        expires_at=task.lease_expires_at,
    )


def _reclaim(call):
    """契约允许两种拒绝：返回 None，或抛 TerminalTask。两者都算"拿不到"。"""
    try:
        return call()
    except TerminalTask:
        return None


def _race(n: int, body) -> list:
    """n 个线程在同一条起跑线上执行 body(index)，线程里的异常带回主线程断言。"""
    barrier = threading.Barrier(n)
    results: list = []
    errors: list[BaseException] = []
    lock = threading.Lock()

    def one(index: int) -> None:
        try:
            barrier.wait(timeout=20)
            outcome = body(index)
            with lock:
                results.append(outcome)
        except BaseException as exc:  # noqa: BLE001 - 线程里的异常必须带回主线程
            with lock:
                errors.append(exc)

    threads = [threading.Thread(target=one, args=(index,)) for index in range(n)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert not errors, errors
    return results


# --------------------------------------------------------------------------- #
# 契约常量与异常层级
# --------------------------------------------------------------------------- #


def test_public_contract_surface_is_exact():
    """常量和异常层级是"事实源"的一部分：worker 靠它们算退避，不许漂。"""
    assert PHASES == ("queued", "claimed", "submitting", "submitted", "finalizing")
    assert DEFAULT_TOTAL_DEADLINE_SECONDS == 3600
    assert DEFAULT_LEASE_SECONDS == 60
    assert DEFAULT_HEARTBEAT_SECONDS == 15
    assert DEFAULT_POLL_INTERVAL_SECONDS == 5.0

    for exc in (Fenced, TerminalTask, StaleFingerprint):
        assert issubclass(exc, QueueError), f"{exc.__name__} 必须继承 QueueError"
    assert not issubclass(Fenced, TerminalTask), "Fenced 与 TerminalTask 必须是不同失败语义"

    assert dataclasses.is_dataclass(Lease), "Lease 必须是 dataclass"
    assert Lease.__dataclass_params__.frozen, "Lease 必须不可变（frozen）"
    assert dataclasses.is_dataclass(StaleCandidate), "StaleCandidate 必须是 dataclass"


# --------------------------------------------------------------------------- #
# 1. enqueue 与预扣同事务可回滚
# --------------------------------------------------------------------------- #


def test_enqueue_rolls_back_together_with_the_charge(queue_env):
    """enqueue 必须能挂在"预扣"那条事务里：回滚后任务行、流水、余额一起消失。"""
    data = provision(queue_env)
    with queue_env.factory() as session:
        task = Task(
            node_id="image-1",
            canvas_id=data.canvas_id,
            user_id=data.user_id,
            model_id="mock-image",
            provider="mock",
            status="pending",
            wallet="paid",
            credit_cost=15,
            params_json='{"prompt": "画图"}',
        )
        session.add(task)
        session.flush()
        user = session.get(User, data.user_id)
        consume(session, user, 15, "task", str(task.id))
        enqueued = enqueue(session, task, now=T0, deadline_seconds=DEFAULT_TOTAL_DEADLINE_SECONDS)
        assert enqueued is task, "enqueue 必须返回同一个 Task 实例，方便链式调用"
        assert task.phase == "queued", f"enqueue 后 phase 应为 queued，实际 {task.phase}"
        assert same_moment(task.deadline_at, at(3600)), (
            f"deadline_at 应为 now+3600，实际 {task.deadline_at}"
        )
        session.flush()
        task_id = task.id
        # 注意：这里必须在**同一个事务里**读（另开连接看不到未提交的行）
        assert session.scalar(select(func.count()).select_from(Task)) == 1, "回滚前任务行必须已写进事务"
        assert session.scalar(select(func.count()).select_from(Ledger)) == 1, "回滚前流水必须已写进事务"
        session.rollback()

    after = row_counts(queue_env)
    assert after.tasks == 0, "回滚后不得留下任务行"
    assert after.ledgers == 0, "回滚后不得留下预扣流水"
    with queue_env.factory() as session:
        assert session.get(Task, task_id) is None, "回滚后按 id 也查不到任务"
        assert session.scalar(select(User.credits).where(User.id == data.user_id)) == 100, (
            "回滚后余额必须回到 100"
        )


# --------------------------------------------------------------------------- #
# 2. 两个 worker 只有一个 owner
# --------------------------------------------------------------------------- #


def test_two_workers_only_one_owns_the_task(queue_env):
    """两个独立连接同时 claim_next：同一任务只能被一方领到，attempt 恰好 +1。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    def work(index: int):
        owner = f"worker-{index}"
        with queue_env.factory() as session:
            claimed = claim_next(session, owner=owner, now=T0)
            outcome = (
                owner,
                None if claimed is None else claimed.id,
                None if claimed is None else claimed.attempt,
            )
            session.commit()
        return outcome

    results = _race(2, work)
    winners = [row for row in results if row[1] is not None]
    losers = [row for row in results if row[1] is None]
    assert len(winners) == 1, f"同一个任务被多个 worker 领到：{results}"
    assert len(losers) == 1, f"必须恰好一方拿 None，实际 {results}"
    assert winners[0][1] == task_id, "领到的必须是唯一那条 pending 任务"
    assert winners[0][2] == 1, f"返回的 Task 必须带本次 attempt，实际 {winners[0][2]}"

    snap = snapshot(queue_env, task_id)
    assert snap.attempt == 1, f"attempt 必须恰好 +1，实际 {snap.attempt}"
    assert snap.status == "running", f"领取后 status 应为 running，实际 {snap.status}"
    assert snap.phase == "claimed", f"queued → claimed，实际 {snap.phase}"
    assert snap.lease_owner == winners[0][0], f"owner 必须是赢的那一方，实际 {snap.lease_owner}"
    assert snap.lease_expires_at is not None, "领取必须写租约"
    assert snap.heartbeat_at is not None, "领取必须写心跳"
    assert snap.deadline_at is not None, "enqueue 写死的 deadline 不能被领取流程清掉"


# --------------------------------------------------------------------------- #
# 3. 租约与心跳
# --------------------------------------------------------------------------- #


def test_lease_expiry_renew_and_takeover(queue_env):
    """租约未过期别人领不到；renew 延长；越过租约后换人领取且 attempt 再 +1。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        first = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60)
        session.commit()
    assert first is not None, "首次领取必须成功"
    snap = snapshot(queue_env, task_id)
    assert same_moment(snap.lease_expires_at, at(60)), (
        f"lease_expires_at 应为 now+60=at(60)，实际 {snap.lease_expires_at}"
    )
    assert same_moment(snap.heartbeat_at, at(0)), f"heartbeat_at 应为 at(0)，实际 {snap.heartbeat_at}"
    assert snap.attempt == 1

    # 未过期：另一个 owner 拿不到
    with queue_env.factory() as session:
        assert claim_next(session, owner="B", now=at(30)) is None, "租约未过期时不得被领取"
        assert claim_task(session, task_id, owner="B", now=at(30)) is None, "按 id 领取同样受租约限制"
        session.commit()

    # renew 延长到 at(50)+60=at(110)
    lease = lease_of(first, "A")
    with queue_env.factory() as session:
        renewed = renew(session, lease, now=at(50), lease_seconds=60)
        session.commit()
    assert renewed.owner == "A" and renewed.attempt == 1, "renew 不改 owner/attempt"
    assert same_moment(renewed.expires_at, at(110)), (
        f"renew 后租约应为 at(110)，实际 {renewed.expires_at}"
    )
    snap = snapshot(queue_env, task_id)
    assert same_moment(snap.lease_expires_at, at(110)), "renew 必须落库"
    assert same_moment(snap.heartbeat_at, at(50)), f"renew 必须刷新心跳，实际 {snap.heartbeat_at}"

    # 已越过原始租约（at(60)），但 renew 过了 → 还是领不到
    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="B", now=at(100)) is None, "续租之后必须继续挡住别人"
        session.commit()

    # 越过 renew 后的租约：B 能领到，attempt 再 +1
    with queue_env.factory() as session:
        taken = claim_task(session, task_id, owner="B", now=at(111), lease_seconds=60)
        session.commit()
    assert taken is not None, "租约过期后必须能被另一个 owner 领取"
    snap = snapshot(queue_env, task_id)
    assert snap.attempt == 2, f"重新领取必须 attempt+1，实际 {snap.attempt}"
    assert snap.lease_owner == "B", f"owner 应换成 B，实际 {snap.lease_owner}"
    assert same_moment(snap.lease_expires_at, at(171)), (
        f"新租约应为 at(111)+60=at(171)，实际 {snap.lease_expires_at}"
    )
    assert snap.status == "running"


# --------------------------------------------------------------------------- #
# 4. 过期旧 owner 的写入被拒
# --------------------------------------------------------------------------- #


def test_expired_owner_writes_are_all_fenced(queue_env):
    """A 租约过期、B 接管之后，A 的每种写入口都必须抛 Fenced 且库里纹丝不动。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        first = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60)
        session.commit()
    assert first is not None
    stale_lease = lease_of(first, "A")

    with queue_env.factory() as session:
        taken = claim_task(session, task_id, owner="B", now=at(61), lease_seconds=60)
        session.commit()
    assert taken is not None, "租约过期后 B 必须能接管"

    before = snapshot(queue_env, task_id)
    assert before.attempt == 2 and before.lease_owner == "B", f"接管后状态不对：{before.__dict__}"
    rows_before = row_counts(queue_env)

    attempts = {
        "renew": lambda session: renew(session, stale_lease, now=at(62)),
        "check_owner": lambda session: check_owner(session, stale_lease, now=at(62)),
        "fenced_update": lambda session: fenced_update(
            session, stale_lease, values={"latency_ms": 999}, now=at(62)
        ),
        "set_phase": lambda session: set_phase(session, stale_lease, "submitting", now=at(62)),
        "checkpoint": lambda session: checkpoint(
            session,
            stale_lease,
            provider_task_id="remote-stale",
            provider_fingerprint="f" * 32,
            provider_key_ref="pk-stale",
            now=at(62),
        ),
        # 显式 now：这个 lease 是 at(0) 领的（租约到 at(60)），
        # 不传 now 就会用真实时钟——跑在 T0 之后必然被判过期，
        # 于是"因为租约过期被拒"冒充了"因为 fence 被拒"。
        "finish": lambda session: finish(session, stale_lease, status="succeeded", now=at(62)),
    }
    for name, call in attempts.items():
        with queue_env.factory() as session:
            with pytest.raises(Fenced):
                call(session)
            session.rollback()

    after = snapshot(queue_env, task_id)
    for name in _FIELDS:
        assert getattr(after, name) == getattr(before, name), (
            f"被 fence 掉的 {name} 不得改动：{getattr(before, name)!r} → {getattr(after, name)!r}"
        )
    rows_after = row_counts(queue_env)
    assert rows_after.tasks == rows_before.tasks == 1, "fence 失败不得插行"
    assert rows_after.ledgers == rows_before.ledgers == 0, "fence 失败不得写流水"


# --------------------------------------------------------------------------- #
# 5. 阶段推进与 checkpoint
# --------------------------------------------------------------------------- #


def test_phase_progress_follows_the_documented_order(queue_env):
    """claimed → submitting → submitted → finalizing 必须走得通且逐段落库。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        claimed = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=600)
        session.commit()
    assert claimed is not None
    assert snapshot(queue_env, task_id).phase == "claimed", "claim 必须把 queued 推到 claimed"
    lease = lease_of(claimed, "A")

    for step, moment in (("submitting", at(1)), ("submitted", at(2)), ("finalizing", at(3))):
        with queue_env.factory() as session:
            set_phase(session, lease, step, now=moment)
            session.commit()
        snap = snapshot(queue_env, task_id)
        assert snap.phase == step, f"set_phase({step}) 之后库里应为 {step}，实际 {snap.phase}"
        assert snap.attempt == 1, "阶段推进不得改 fence token"
        assert snap.lease_owner == "A", "阶段推进不得改 owner"
        assert same_moment(snap.deadline_at, at(3600)), "阶段推进不得动总截止"


def test_illegal_phase_regression_never_takes_effect(queue_env):
    """非法回退（哪怕实现选择"忽略"而不抛错）绝对不能写进库。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        claimed = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=600)
        session.commit()
    assert claimed is not None
    lease = lease_of(claimed, "A")
    for step, moment in (("submitting", at(1)), ("submitted", at(2)), ("finalizing", at(3))):
        with queue_env.factory() as session:
            set_phase(session, lease, step, now=moment)
            session.commit()
    assert snapshot(queue_env, task_id).phase == "finalizing"

    for illegal in ("submitted", "submitting", "claimed", "queued", "not-a-phase"):
        raised = None
        try:
            with queue_env.factory() as session:
                set_phase(session, lease, illegal, now=at(10))
                session.commit()
        except QueueError as exc:  # "抛错"是契约允许的一种明确行为
            raised = exc
        snap = snapshot(queue_env, task_id)
        assert snap.phase == "finalizing", (
            f"非法推进 finalizing→{illegal} 已经写进库了（raised={raised!r}）：阶段只能前进"
        )
        assert snap.attempt == 1 and snap.lease_owner == "A"


def test_checkpoint_writes_all_submission_fields_once(queue_env):
    """checkpoint 一次短事务写齐远端 ID / 指纹 / key 句柄 / 时间，并把 phase 推到 submitted。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        claimed = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=600)
        session.commit()
    assert claimed is not None
    lease = lease_of(claimed, "A")
    with queue_env.factory() as session:
        set_phase(session, lease, "submitting", now=at(1))
        session.commit()

    with queue_env.factory() as session:
        checkpoint(
            session,
            lease,
            provider_task_id="remote-42",
            provider_fingerprint="a" * 32,
            provider_key_ref="pk-7",
            now=at(2),
        )
        session.commit()

    snap = snapshot(queue_env, task_id)
    assert snap.phase == "submitted", f"checkpoint 后 phase 必须是 submitted，实际 {snap.phase}"
    assert snap.provider_task_id == "remote-42", "provider_task_id 必须落库（恢复时靠它找回远端任务）"
    assert snap.provider_fingerprint == "a" * 32, "provider_fingerprint 必须落库（检测漂移）"
    assert snap.provider_key_ref == "pk-7", "provider_key_ref 必须落库（凭据冻结）"
    assert same_moment(snap.submitted_at, at(2)), f"submitted_at 应为 at(2)，实际 {snap.submitted_at}"
    assert snap.status == "running", "提交成功还不是终态，status 保持 running"
    assert snap.error_code is None


# --------------------------------------------------------------------------- #
# 6. 终态重放无副作用
# --------------------------------------------------------------------------- #


def test_terminal_task_is_not_reclaimable_and_finish_twice_is_fenced(queue_env):
    """已是终态的任务不能再被领取；重复 finish 抛 Fenced 且不留任何新行。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data, credit_cost=10)

    with queue_env.factory() as session:
        claimed = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60)
        session.commit()
    assert claimed is not None
    lease = lease_of(claimed, "A")

    with queue_env.factory() as session:
        finish(session, lease, status="succeeded", values={"latency_ms": 1234}, now=at(30))
        session.commit()

    done = snapshot(queue_env, task_id)
    assert done.status == "succeeded", f"finish 必须落终态，实际 {done.status}"
    assert done.lease_owner is None and done.lease_expires_at is None, "终态必须清空租约"
    assert done.finished_at is not None, "终态必须写 finished_at"

    with queue_env.factory() as session:
        assert _reclaim(lambda: claim_next(session, owner="B", now=at(10))) is None, (
            "终态任务不得被 claim_next 领到"
        )
        assert _reclaim(lambda: claim_task(session, task_id, owner="B", now=at(10))) is None, (
            "终态任务不得被 claim_task 领到"
        )
        session.commit()

    with queue_env.factory() as session:
        with pytest.raises(Fenced):
            # 显式 now（仍在 at(0) 领的租约窗口内）：拒绝原因必须是"已是终态"，
            # 不能靠真实时钟把租约跑过期来制造 Fenced。
            finish(session, lease, status="succeeded", now=at(30))
        session.rollback()

    again = snapshot(queue_env, task_id)
    for name in _FIELDS:
        assert getattr(again, name) == getattr(done, name), (
            f"重复 finish 不得改动 {name}：{getattr(done, name)!r} → {getattr(again, name)!r}"
        )
    rows = row_counts(queue_env)
    assert rows.tasks == 1, f"终态重放不得插行，实际 {rows.tasks} 行"
    assert rows.ledgers == 0, "队列层不写流水（退款由调用方按幂等 ref 做）"


# --------------------------------------------------------------------------- #
# 7. 总截止不重置
# --------------------------------------------------------------------------- #


def test_total_deadline_is_never_reset(queue_env):
    """deadline_at 创建时写死：重复 enqueue、被回收回队都不改；过期即 fail_deadline。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)
    deadline = snapshot(queue_env, task_id).deadline_at
    assert same_moment(deadline, at(3600)), f"enqueue 应写 now+3600，实际 {deadline}"

    # 再 enqueue 一次（模拟重启后重新入队）不得覆盖
    with queue_env.factory() as session:
        enqueue(
            session,
            session.get(Task, task_id),
            now=at(200),
            deadline_seconds=DEFAULT_TOTAL_DEADLINE_SECONDS,
        )
        session.commit()
    assert same_moment(snapshot(queue_env, task_id).deadline_at, deadline), (
        "重复 enqueue 不得重置总截止"
    )

    # 领取 → 租约过期 → take_over 回队，deadline 仍不变
    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="A", now=at(300), lease_seconds=60) is not None
        session.commit()
    with queue_env.factory() as session:
        candidates = [c for c in stale_candidates(session, now=at(400)) if c.task_id == task_id]
    assert candidates, "租约过期的任务必须出现在 stale_candidates 里"
    assert candidates[0].reason == "lease_expired", (
        f"租约过期的 reason 应为 lease_expired，实际 {candidates[0].reason}"
    )
    with queue_env.factory() as session:
        verdict = take_over(session, candidate=candidates[0], now=at(400))
        session.commit()
    assert verdict == "requeued", f"claimed 阶段回收应 requeued，实际 {verdict}"
    assert same_moment(snapshot(queue_env, task_id).deadline_at, deadline), "回收回队不得重置总截止"

    # now 越过 deadline：必须能识别并返回 fail_deadline（任务绝不许永久占用额度）
    with queue_env.factory() as session:
        late = [c for c in stale_candidates(session, now=at(3601)) if c.task_id == task_id]
    assert late, "过了总截止的非终态任务必须出现在 stale_candidates 里"
    assert late[0].reason == "deadline", f"过期 reason 应为 deadline，实际 {late[0].reason}"
    with queue_env.factory() as session:
        verdict = take_over(session, candidate=late[0], now=at(3601))
        session.commit()
    assert verdict == "fail_deadline", f"越过总截止应 fail_deadline，实际 {verdict}"
    final = snapshot(queue_env, task_id)
    assert same_moment(final.deadline_at, deadline), "失败路径也不得改 deadline"
    if final.status != "failed":
        # 另一种合法读法：take_over 先把任务接管到自己名下，再由调用方在 fence 里补终态。
        # 但接管必须给出一个真的可用的 fence，否则任务会永远占着额度。
        assert final.status == "running" and final.lease_owner is not None, (
            f"fail_deadline 之后要么落终态，要么接管并给出可用租约，实际 {final.__dict__}"
        )
        assert final.attempt == 2, f"接管必须 attempt+1 才可能有可用 fence，实际 {final.attempt}"


# --------------------------------------------------------------------------- #
# 8. stale_candidates / take_over 四分支
# --------------------------------------------------------------------------- #


def _stale_fixtures(env, data) -> dict:
    """造五种历史状态：遗留孤儿 / claimed 过期 / submitted 过期 / submitting 无 ID / finalizing 无 ID。"""
    ids = {
        "orphaned": make_task(env, data),
        "claimed": make_task(env, data),
        "submitted": make_task(env, data),
        "submitting": make_task(env, data),
        "finalizing": make_task(env, data),
        "terminal": make_task(env, data),
    }

    # 旧库遗留：status=running 但没有任何租约（迁移前的行），phase 仍是默认 queued
    with env.factory() as session:
        session.execute(update(Task).where(Task.id == ids["orphaned"]).values(status="running"))
        session.commit()

    with env.factory() as session:
        claimed = claim_task(session, ids["claimed"], owner="A", now=at(0), lease_seconds=60)
        assert claimed is not None
        session.commit()

    with env.factory() as session:
        claimed = claim_task(session, ids["submitted"], owner="A", now=at(0), lease_seconds=60)
        assert claimed is not None
        lease = lease_of(claimed, "A")
        set_phase(session, lease, "submitting", now=at(1))
        checkpoint(
            session,
            lease,
            provider_task_id="remote-9",
            provider_fingerprint="b" * 32,
            provider_key_ref="pk-9",
            now=at(2),
        )
        session.commit()

    with env.factory() as session:
        claimed = claim_task(session, ids["submitting"], owner="A", now=at(0), lease_seconds=60)
        assert claimed is not None
        set_phase(session, lease_of(claimed, "A"), "submitting", now=at(1))
        session.commit()

    # finalizing 且没有 provider_task_id 在合法链路上不可达，只能是脏数据：直接改库造出来
    with env.factory() as session:
        claimed = claim_task(session, ids["finalizing"], owner="A", now=at(0), lease_seconds=60)
        assert claimed is not None
        session.execute(update(Task).where(Task.id == ids["finalizing"]).values(phase="finalizing"))
        session.commit()

    with env.factory() as session:
        claimed = claim_task(session, ids["terminal"], owner="A", now=at(0), lease_seconds=60)
        assert claimed is not None
        finish(
            session,
            lease_of(claimed, "A"),
            status="failed",
            values={"error_code": "mock"},
            now=at(30),
        )
        session.commit()

    return ids


def test_stale_candidates_and_take_over_branches(queue_env):
    """四分支语义：queued/claimed 与 submitted 回队；submitting/finalizing 无 ID 判不确定失败。"""
    data = provision(queue_env)
    ids = _stale_fixtures(queue_env, data)

    with queue_env.factory() as session:
        found = {c.task_id: c.reason for c in stale_candidates(session, now=at(120))}
    for name in ("orphaned", "claimed", "submitted", "submitting", "finalizing"):
        assert ids[name] in found, f"{name} 状态的任务必须进入 stale_candidates：{found}"
        assert found[ids[name]] in ("deadline", "lease_expired", "orphaned"), (
            f"{name} 的 reason 必须是契约里的三个值之一，实际 {found[ids[name]]}"
        )
    assert ids["terminal"] not in found, "终态任务不得进入 stale_candidates"

    deadlines = {name: snapshot(queue_env, ids[name]).deadline_at for name in ids}

    verdicts = {}
    for name in ("orphaned", "claimed", "submitted", "submitting", "finalizing"):
        with queue_env.factory() as session:
            candidate = StaleCandidate(task_id=ids[name], reason=found[ids[name]])
            verdicts[name] = take_over(session, candidate=candidate, now=at(120))
            session.commit()

    # queued（遗留孤儿）/ claimed → 回队
    assert verdicts["orphaned"] == "requeued", (
        f"queued 阶段回收应 requeued，实际 {verdicts['orphaned']}"
    )
    orphan = snapshot(queue_env, ids["orphaned"])
    assert orphan.status == "pending" and orphan.phase == "queued", (
        f"回队后应为 pending/queued，实际 {orphan.status}/{orphan.phase}"
    )
    assert orphan.lease_owner is None and orphan.lease_expires_at is None, "回队必须清租约"
    assert orphan.attempt == 0, f"回队不得改 attempt，实际 {orphan.attempt}"

    assert verdicts["claimed"] == "requeued", (
        f"claimed 阶段回收应 requeued，实际 {verdicts['claimed']}"
    )
    claimed_snap = snapshot(queue_env, ids["claimed"])
    assert claimed_snap.status == "pending" and claimed_snap.phase == "queued", (
        f"回队后应为 pending/queued，实际 {claimed_snap.status}/{claimed_snap.phase}"
    )
    assert claimed_snap.lease_owner is None and claimed_snap.lease_expires_at is None, "回队必须清租约"
    assert claimed_snap.attempt == 1, (
        f"回队必须保留 attempt（不重置 fence），实际 {claimed_snap.attempt}"
    )

    # submitted → 回队但保留远端 ID，只等 poll
    assert verdicts["submitted"] == "requeued", (
        f"submitted 阶段回收应 requeued，实际 {verdicts['submitted']}"
    )
    submitted = snapshot(queue_env, ids["submitted"])
    assert submitted.status == "pending", f"submitted 回队应是 pending，实际 {submitted.status}"
    assert submitted.phase == "submitted", "submitted 回队必须保持 phase=submitted（只 poll）"
    assert submitted.provider_task_id == "remote-9", "必须保留 provider_task_id，否则远端任务就丢了"
    assert submitted.provider_fingerprint == "b" * 32 and submitted.provider_key_ref == "pk-9", (
        "指纹与 key 句柄必须保留（恢复时按原凭据 poll）"
    )
    assert submitted.lease_owner is None and submitted.lease_expires_at is None

    # submitting / finalizing 且没有远端 ID → 不确定失败，绝不再提交
    for name in ("submitting", "finalizing"):
        assert verdicts[name] == "fail_submit_uncertain", (
            f"{name} 无 provider_task_id 应 fail_submit_uncertain，实际 {verdicts[name]}"
        )
        snap = snapshot(queue_env, ids[name])
        assert snap.provider_task_id is None, "不确定失败不得凭空写远端 ID"
        if snap.status != "failed":
            assert snap.status == "running" and snap.lease_owner is not None, (
                f"{name} 判不确定后要么落终态，要么接管并给出可用租约，实际 {snap.__dict__}"
            )

    # 终态：被判 skipped（或根本不在候选里）
    with queue_env.factory() as session:
        terminal_verdict = take_over(
            session,
            candidate=StaleCandidate(task_id=ids["terminal"], reason="lease_expired"),
            now=at(120),
        )
        session.commit()
    assert terminal_verdict == "skipped", f"终态任务必须 skipped，实际 {terminal_verdict}"
    assert snapshot(queue_env, ids["terminal"]).status == "failed", "skipped 不得改动终态"

    for name, deadline in deadlines.items():
        now_deadline = snapshot(queue_env, ids[name]).deadline_at
        assert same_moment(now_deadline, deadline), (
            f"{name} 的 deadline_at 被改了：{deadline} → {now_deadline}"
        )
    assert row_counts(queue_env).tasks == len(ids), "回收流程不得插行"
    assert row_counts(queue_env).ledgers == 0, "队列层不写流水"


def test_take_over_is_idempotent_under_two_sessions(queue_env):
    """两个 Session 同时回收同一个陈旧任务：只有一个真的动手，另一个 skipped。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60) is not None
        session.commit()
    with queue_env.factory() as session:
        candidates = [c for c in stale_candidates(session, now=at(120)) if c.task_id == task_id]
    assert candidates, "租约过期的任务必须出现在 stale_candidates 里"
    candidate = candidates[0]

    def work(_index: int) -> str:
        with queue_env.factory() as session:
            verdict = take_over(session, candidate=candidate, now=at(120))
            session.commit()
            return verdict

    verdicts = _race(2, work)
    assert sorted(verdicts) == ["requeued", "skipped"], (
        f"并发回收必须恰好一次生效（幂等），实际 {verdicts}"
    )

    snap = snapshot(queue_env, task_id)
    assert snap.status == "pending" and snap.phase == "queued", (
        f"回收后应为 pending/queued，实际 {snap.status}/{snap.phase}"
    )
    assert snap.attempt == 1, f"回收不得额外消耗 attempt，实际 {snap.attempt}"
    assert snap.lease_owner is None and snap.lease_expires_at is None
    rows = row_counts(queue_env)
    assert rows.tasks == 1, "回收不得插行"
    assert rows.ledgers == 0


def test_take_over_twice_sequentially_skips_the_second_time(queue_env):
    """顺序重复同一个 candidate：第一次 ``requeued``，第二次必须 ``skipped``。

    这是上面并发用例的**必然可重放**版本（并发只靠调度窗口才偶尔红）。第一次回收后
    行已经是 ``pending + queued + 无租约``；第二遍如果只信调用方手里的旧 candidate
    阶段（queued/claimed）就会再宣告一次 ``requeued``——两个 session 都"以为自己回收了"。
    回收资格必须在 ``take_over`` 里按**当下这一行**重新确认，而不是信任旧快照。
    """
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60) is not None
        session.commit()

    with queue_env.factory() as session:
        candidates = [c for c in stale_candidates(session, now=at(120)) if c.task_id == task_id]
    assert candidates, "租约过期的任务必须出现在 stale_candidates 里"
    candidate = candidates[0]

    with queue_env.factory() as session:
        assert take_over(session, candidate=candidate, now=at(120)) == "requeued"
        session.commit()

    with queue_env.factory() as session:
        assert take_over(session, candidate=candidate, now=at(120)) == "skipped", (
            "同一 candidate 第二次回收必须 skipped：这一行已经在等正常领取"
        )
        session.rollback()

    snap = snapshot(queue_env, task_id)
    assert snap.status == "pending" and snap.phase == "queued", (
        f"重复回收不得改变回队结果，实际 {snap.status}/{snap.phase}"
    )
    assert snap.attempt == 1, f"重复回收不得再消耗 attempt，实际 {snap.attempt}"
    assert snap.lease_owner is None and snap.lease_expires_at is None
    assert row_counts(queue_env).tasks == 1, "重复回收不得插行"


def test_overdue_pending_row_is_still_reaped(queue_env):
    """已回队但总截止已过：仍要 ``fail_deadline``（"重新校验资格"不能把它放过）。"""
    data = provision(queue_env)
    task_id = make_task(queue_env, data)

    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60) is not None
        session.commit()
    with queue_env.factory() as session:
        assert take_over(
            session, candidate=stale_candidates(session, now=at(120))[0], now=at(120)
        ) == "requeued"
        session.commit()

    with queue_env.factory() as session:
        overdue = [c for c in stale_candidates(session, now=at(3601)) if c.task_id == task_id]
    assert overdue and overdue[0].reason == "deadline", "过期 pending 行必须仍进 stale_candidates"
    with queue_env.factory() as session:
        assert take_over(session, candidate=overdue[0], now=at(3601)) == "fail_deadline"
        session.commit()

    snap = snapshot(queue_env, task_id)
    assert snap.status == "running" and snap.lease_owner, (
        "fail_deadline 必须接管并给出可用 fence（终态由调用方在 fence 里补）"
    )
    # 领取 +1（=1）→ 回队不消耗 → fail_deadline 接管再 +1（=2）
    assert snap.attempt == 2, f"接管应再 +1，实际 {snap.attempt}"


# --------------------------------------------------------------------------- #
# 9. has_live_lease
# --------------------------------------------------------------------------- #


def test_has_live_lease_tracks_expiry(queue_env):
    """空队列 False；有未过期租约 True；全部过期 False；终态清租约后又是 False。"""
    data = provision(queue_env)
    with queue_env.factory() as session:
        assert not has_live_lease(session, now=T0), "空队列不该报活租约"
        session.commit()

    task_id = make_task(queue_env, data)
    with queue_env.factory() as session:
        claimed = claim_task(session, task_id, owner="A", now=at(0), lease_seconds=60)
        session.commit()
    assert claimed is not None
    with queue_env.factory() as session:
        assert has_live_lease(session, now=at(59)), "租约未过期时必须为 True"
        session.commit()
    with queue_env.factory() as session:
        assert not has_live_lease(session, now=at(61)), "租约已过期时必须为 False"
        session.commit()

    # 换人重新领取 → 又有活租约
    with queue_env.factory() as session:
        assert claim_task(session, task_id, owner="B", now=at(61), lease_seconds=60) is not None
        session.commit()
    with queue_env.factory() as session:
        assert has_live_lease(session, now=at(70)), "重新领取后必须重新有活租约"
        session.commit()

    # 落终态清租约 → False
    with queue_env.factory() as session:
        task = session.get(Task, task_id)
        finish(
            session,
            lease_of(task, "B"),
            status="failed",
            values={"error_code": "mock"},
            now=at(90),
        )
        session.commit()
    with queue_env.factory() as session:
        assert not has_live_lease(session, now=at(70)), "终态任务不得再报活租约"
        session.commit()
