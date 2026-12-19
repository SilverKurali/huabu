"""取消任务 · worker 侧"领不到、跑不起来"的验证。

需求里要验证的那一条：**任务在被领取之前被取消，worker 循环不会把它跑起来**
（绝不调用上游）。

为什么这不只是"读一眼代码就行"
------------------------------
``claim_next`` 的领取条件是 ``status IN (pending, running)`` + ``claimable_phase_condition()``
（``queued/pending``、``claimed``、``submitted+远端ID``）。取消把 status 改成 failed，
所以理论上领不到。但"理论上"不是证据：本文件用**临时文件库 + 真的跑一次
``queue_worker.run``** 来证明——

1. 队列层：被取消的行 ``claim_next`` 返回 None；同一队列里另一条 pending 任务仍然
   能被领走（证明 worker 不是整体瘫痪，而是精确跳过了那一条）；
2. 循环层：``queue_worker.run(once=True)`` 只跑那条未取消的，provider 只被调用一次，
   调用的是未取消任务的 prompt；
3. 回收层：``stale_candidates`` 不再把它当候选、``take_over`` 判 ``skipped``——
   否则"每隔 30 秒的回收"会把它重新捡回来跑。

provider 是本地 mock，且 ``socket.create_connection`` 被守卫：真的想联网就直接 fail。
"""

import socket
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app import queue_worker, task_cancel, task_queue
from app.models import Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import hash_password

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


class RecordingProvider:
    """记录被调用的 prompt；被取消的任务一旦跑到这里就是测试失败。"""

    name = "cancel-mock"

    def __init__(self):
        self.prompts: list[str] = []

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        self.prompts.append(prompt)
        return GenResult(status="succeeded", image_bytes=PNG, mime="image/png")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    db_path = tmp_path / "db" / "huabu.db"
    db_path.parent.mkdir(parents=True)
    engine = create_engine(
        f"sqlite:///{db_path}", connect_args={"check_same_thread": False, "timeout": 15}
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = RecordingProvider()
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.queue_worker.SessionLocal", factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *a, **k: (provider, None, ""))
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")

    real_create_connection = socket.create_connection

    def guard(address, *args, **kwargs):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host in ("127.0.0.1", "localhost", "::1"):
            return real_create_connection(address, *args, **kwargs)
        pytest.fail(f"测试禁止联网：{address}")

    monkeypatch.setattr("socket.create_connection", guard)

    with factory() as session:
        user = User(account="alice", password_hash=hash_password("secret123"), credits=100)
        session.add(user)
        session.flush()
        session.add(
            Model(
                id="mock-paid",
                provider="mock",
                display_name="付费模拟",
                kind="image",
                credit_rate=10,
            )
        )
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="画布 1")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id="image-1", canvas_id=canvas.id, kind="image", title="主图", status="idle"))
        session.add(CanvasNode(id="image-2", canvas_id=canvas.id, kind="image", title="副图", status="idle"))
        session.commit()
        state = SimpleNamespace(
            engine=engine,
            factory=factory,
            provider=provider,
            user_id=user.id,
            canvas_id=canvas.id,
        )
    yield state
    engine.dispose()


def _queue_task(env, *, node_id: str, prompt: str, cost: int = 10) -> uuid.UUID:
    """直接入队一条 pending/queued 任务（等价于 generate 路由做完预扣后的状态）。"""
    now = datetime.now(timezone.utc)
    with env.factory() as session:
        task = Task(
            id=uuid.uuid4(),
            node_id=node_id,
            canvas_id=env.canvas_id,
            user_id=env.user_id,
            model_id="mock-paid",
            provider="mock",
            params_json=__import__("json").dumps({"prompt": prompt}, ensure_ascii=False),
            status="pending",
            phase="queued",
            wallet="paid",
            credit_cost=cost,
        )
        session.add(task)
        task_queue.enqueue(session, task, now=now)
        session.commit()
        return task.id


def _cancel(env, task_id: uuid.UUID) -> task_cancel.CancelResult:
    with env.factory() as session:
        result = task_cancel.cancel_task(session, task_id=task_id, user_id=env.user_id)
        session.commit()
        return result


def _load(env, task_id: uuid.UUID) -> Task:
    with env.factory() as session:
        return session.get(Task, task_id)


def test_claim_next_skips_the_cancelled_row_and_keeps_the_queue_alive(env):
    cancelled_id = _queue_task(env, node_id="image-1", prompt="cancelled one")
    alive_id = _queue_task(env, node_id="image-2", prompt="alive one")

    result = _cancel(env, cancelled_id)
    assert result.cancelled is True
    assert result.refunded == 10

    with env.factory() as session:
        claimed = task_queue.claim_next(session, owner="probe")
        session.commit()
        assert claimed is not None
        assert claimed.id == alive_id  # 跳过的是那一条，而不是"队列坏了"
        # 第二次领取：队列里只剩那条被取消的 → 领不到
        assert task_queue.claim_next(session, owner="probe") is None
        session.rollback()

    assert _load(env, cancelled_id).status == "failed"


def test_worker_loop_never_runs_a_task_cancelled_before_claim(env):
    """``queue_worker.run(once=True)`` 只跑未取消那条，provider 只被调用一次。"""
    cancelled_id = _queue_task(env, node_id="image-1", prompt="must never run")
    alive_id = _queue_task(env, node_id="image-2", prompt="should run")
    assert _cancel(env, cancelled_id).cancelled is True

    result = queue_worker.run(once=True, owner="cancel-probe")
    assert result.claimed == 1

    # 上游只被调了一次，而且是那条没被取消的
    assert env.provider.prompts == ["should run"]

    assert _load(env, cancelled_id).status == "failed"
    assert _load(env, cancelled_id).provider_task_id is None
    assert _load(env, alive_id).status == "succeeded"

    # 被取消那条的退款只发生一次（账本里就一行 refund）
    with env.factory() as session:
        refunds = [
            row
            for row in session.scalars(select(Ledger).where(Ledger.ref_type == "task")).all()
            if row.kind == "refund" and row.ref_id == str(cancelled_id)
        ]
        assert len(refunds) == 1
        assert refunds[0].amount == 10


def test_cancelled_task_is_never_recovered_or_requeued(env):
    """回收路径也不许把它捡回来（否则 30 秒后又被跑一次）。"""
    task_id = _queue_task(env, node_id="image-1", prompt="cancelled")
    # 摆成"running + 租约已过期"这种最容易被回收捡回来的样子
    with env.factory() as session:
        task = session.get(Task, task_id)
        task.status = "running"
        task.phase = "claimed"
        task.attempt = 1
        task.lease_owner = "dead-worker"
        task.lease_expires_at = datetime(2020, 1, 1)
        session.commit()
    assert _cancel(env, task_id).cancelled is True

    with env.factory() as session:
        candidates = task_queue.stale_candidates(session)
        assert [row.task_id for row in candidates] == []
        session.rollback()

    # 即使有人硬塞一个候选给它，take_over 也只回 skipped
    with env.factory() as session:
        action = task_queue.take_over(
            session,
            candidate=task_queue.StaleCandidate(task_id=task_id, reason="lease_expired"),
            owner="probe",
        )
        session.rollback()
    assert action == task_queue.TAKEOVER_SKIPPED
    assert _load(env, task_id).status == "failed"
    assert env.provider.prompts == []
