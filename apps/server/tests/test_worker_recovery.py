"""独立 worker 的恢复语义与并发窗口回归。

覆盖的都是"会重复花钱"或"会把活任务误杀"的具体路径，不是接口形状：

1. 不安全阶段（``submitting`` / ``finalizing`` / 旧库遗留 ``running+queued``）
   **不能被领取**，也不能被再次提交——只在回收里明确失败并幂等退款。
2. 已提交（``submitted`` + 远端 ID）租约过期后被别人领走，也只允许 poll 原 ID。
3. 免费任务跨午夜未开始 → 不调供应商，只退原日期桶。
4. 授权排在限流等待**之后**：等待期间被扣成欠款 / 跨了午夜，都不得发起调用。
5. 总截止不重置；``--once`` 空队列立即退出；SIGTERM 有界退出且任务保留可恢复阶段。
"""

from __future__ import annotations

import os
import subprocess
import threading
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app import task_queue, worker
from app.models import (
    Base,
    Canvas,
    CanvasNode,
    Ledger,
    Model,
    Project,
    Task,
    User,
)
from app.providers.base import GenResult

TZ = ZoneInfo("Asia/Shanghai")
SERVER_ROOT = Path(__file__).resolve().parents[1]


class SyncMock:
    """同步（不可恢复）供应商替身：调用次数可断言。"""

    name = "sync-mock"

    def __init__(self):
        self.calls = 0

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        return GenResult(status="succeeded", text="ok", usage=None)


class ResumableMock:
    """异步（可恢复）供应商替身：submit / poll 分别计数。"""

    name = "resumable-mock"
    supports_resume = True
    supported_kinds = ("video",)

    def __init__(self, polls_before_done: int = 0):
        self.submit_calls = 0
        self.poll_calls = 0
        self._polls_before_done = polls_before_done

    def submit_task(self, request):
        from app.providers.base import SubmitOutcome

        self.submit_calls += 1
        return SubmitOutcome(status="submitted", provider_task_id="remote-1")

    def poll_task(self, request):
        self.poll_calls += 1
        if self.poll_calls <= self._polls_before_done:
            return GenResult(status="pending")
        return GenResult(status="succeeded", image_bytes=b"\x89PNG\r\n\x1a\n" + b"0" * 32)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """文件库 + 独立 session 工厂：贴近多进程/多连接的真实行为。"""
    db_path = tmp_path / "queue.db"
    engine = create_engine(
        f"sqlite:///{db_path}", connect_args={"check_same_thread": False, "timeout": 30}
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    for target in (
        "app.db.SessionLocal",
        "app.worker.SessionLocal",
        "app.queue_worker.SessionLocal",
    ):
        monkeypatch.setattr(target, factory)
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    monkeypatch.setattr("app.worker.rpm_acquire", lambda *_a, **_k: 0.0)

    with factory() as session:
        user = User(account="alice", password_hash="x", credits=100)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="C")
        session.add(canvas)
        session.flush()
        session.add(CanvasNode(id="n1", canvas_id=canvas.id, kind="text", title="t"))
        session.add(
            Model(id="metered-text", provider="mock", display_name="文本", kind="text",
                  credit_rate=10, cost_unit="per_1m_token")
        )
        session.add(
            Model(id="mock-video", provider="mock", display_name="视频", kind="video",
                  credit_rate=10)
        )
        session.commit()
        snapshot = (user.id, canvas.id)

    class Env:
        factory = None

    handle = Env()
    handle.factory = factory
    handle.user_id, handle.canvas_id = snapshot
    handle.db_path = db_path
    return handle


def make_task(env, *, kind="text", model_id="metered-text", wallet="paid", cost=10, **values):
    """直接造一行任务（绕开 HTTP），用来精确摆出各阶段/租约状态。"""
    params = values.pop("params", {"prompt": "x"})
    provider = values.pop("provider", "mock")
    now = datetime.now(timezone.utc)
    defaults = {
        "status": "pending",
        "phase": "queued",
        "attempt": 0,
        "lease_owner": None,
        "lease_expires_at": None,
        "deadline_at": now + timedelta(seconds=3600),
        "credit_cost": cost,
        "wallet": wallet,
    }
    defaults.update(values)
    with env.factory() as session:
        task = Task(
            node_id="n1",
            canvas_id=env.canvas_id,
            user_id=env.user_id,
            model_id=model_id,
            provider=provider,
            params_json=__import__("json").dumps(params),
            **defaults,
        )
        session.add(task)
        session.flush()
        from app.ledger import consume

        if wallet == "paid" and cost:
            consume(session, session.get(User, env.user_id), cost, "task", str(task.id))
        session.commit()
        return str(task.id)


def read_task(env, task_id):
    with env.factory() as session:
        return session.get(Task, uuid.UUID(task_id))


def ledger_rows(env):
    with env.factory() as session:
        return [
            (row.kind, row.amount, row.wallet, row.bucket)
            for row in session.scalars(select(Ledger).order_by(Ledger.created_at, Ledger.id))
        ]


def credits(env):
    with env.factory() as session:
        return session.scalar(select(User.credits).where(User.id == env.user_id))


def _use(monkeypatch, provider, *, rpm_limit: int = 0):
    row = None
    if rpm_limit:
        import types

        row = types.SimpleNamespace(
            id=uuid.uuid4(), name="fake-provider", rpm_limit=rpm_limit,
            adapter="openai_compatible", base_url="http://127.0.0.1:9/v1",
        )
    monkeypatch.setattr("app.worker.self_provider", lambda *_a, **_k: (provider, row, ""))


# --------------------------------------------------------------------------- #
# 1. 不安全阶段：领不到，也绝不重发
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("phase", ["submitting", "finalizing"])
def test_unsafe_phase_cannot_be_claimed_and_never_resubmits(env, monkeypatch, phase):
    """``submitting`` / ``finalizing`` 且无远端 ID：钱可能已经花过，只许失败退款。"""
    provider = ResumableMock()
    _use(monkeypatch, provider)
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="running",
        phase=phase,
        attempt=1,
        lease_owner="dead-worker",
        lease_expires_at=now - timedelta(seconds=5),  # 租约已过期但还没被扫描回收
        started_at=now - timedelta(minutes=1),
    )

    # 关键：领取处必须挡住——worker 先起、回收扫描后到的那个窗口里 claim 不能返回它
    with env.factory() as session:
        assert task_queue.claim_next(session, owner="new-worker") is None
        session.rollback()
    with env.factory() as session:
        assert task_queue.claim_task(session, uuid.UUID(task_id), owner="new-worker") is None
        session.rollback()

    worker.run_generation_task(task_id, owner="new-worker")
    assert provider.submit_calls == 0
    assert provider.poll_calls == 0
    assert read_task(env, task_id).status == "running"  # 还没被回收，仍是 running

    report = worker.recover_stale()
    assert report.failed == 1
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_submit_uncertain"
    assert "不会重复发起" in task.error_message
    assert provider.submit_calls == 0
    assert credits(env) == 100
    assert [(k, a) for k, a, _w, _b in ledger_rows(env)] == [("consume", -10), ("refund", 10)]

    # 再回收一次：幂等，不再退第二次
    assert worker.recover_stale().failed == 0
    assert credits(env) == 100


def test_legacy_running_without_phase_is_failed_not_resubmitted(env, monkeypatch):
    """旧库遗留 ``running + phase=queued``（旧 worker 在 Web 进程里跑过）不重发。"""
    provider = ResumableMock()
    _use(monkeypatch, provider)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="running",
        phase="queued",
        started_at=datetime.now(timezone.utc) - timedelta(minutes=2),  # 旧实现领取时必写
    )

    with env.factory() as session:
        assert task_queue.claim_next(session, owner="w") is None
        session.rollback()

    assert worker.recover_stale().failed == 1
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_submit_uncertain"
    assert provider.submit_calls == 0
    assert credits(env) == 100


# --------------------------------------------------------------------------- #
# 2. 已提交：租约过期被别人领走，也只 poll 原 ID
# --------------------------------------------------------------------------- #


def test_expired_lease_takeover_only_polls_never_creates(env, monkeypatch):
    provider = ResumableMock(polls_before_done=1)
    _use(monkeypatch, provider)
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="running",
        phase="submitted",
        attempt=3,
        provider_task_id="remote-1",
        submitted_at=now - timedelta(seconds=30),
        lease_owner="old-worker",
        lease_expires_at=now - timedelta(seconds=1),  # 旧 owner 的租约刚刚过期
    )

    # 新 worker 抢在回收扫描之前领取：允许（submitted 是可恢复阶段），但只能 poll
    worker.run_generation_task(task_id, owner="new-worker")

    assert provider.submit_calls == 0, "已提交任务被重新创建 = 重复付费"
    assert provider.poll_calls >= 1
    task = read_task(env, task_id)
    assert task.status == "succeeded"
    assert task.provider_task_id == "remote-1"


def _seed_provider(env, *, api_key: str = "sk-original", with_key_row: bool = True):
    """真实的供应商配置行，用来验证"恢复必须用原账户"。"""
    from app.models import Provider, ProviderKey

    with env.factory() as session:
        provider = Provider(
            name="MM",
            adapter="minimax",
            base_url="http://127.0.0.1:9/v1",
            api_key="" if with_key_row else api_key,
            enabled=True,
            rpm_limit=0,
        )
        session.add(provider)
        session.flush()
        key_ref = None
        if with_key_row:
            key = ProviderKey(provider_id=provider.id, name="k1", api_key=api_key, enabled=True)
            session.add(key)
            session.flush()
            key_ref = str(key.id)
        session.commit()
        return str(provider.id), key_ref


def _frozen_task(env, *, provider_id, key_ref, secret, extra=None):
    digest = task_queue.fingerprint(
        adapter="minimax",
        base_url="http://127.0.0.1:9/v1",
        key_ref=key_ref,
        model="mock-video",
        secret=secret,
    )
    now = datetime.now(timezone.utc)
    values = {
        "status": "running",
        "phase": "submitted",
        "attempt": 1,
        "provider_task_id": "remote-frozen",
        "provider_fingerprint": digest,
        "provider_key_ref": key_ref,
        "submitted_at": now - timedelta(seconds=10),
        "lease_owner": "old",
        "lease_expires_at": now - timedelta(seconds=1),
        "deadline_at": now + timedelta(seconds=300),
    }
    values.update(extra or {})
    with env.factory() as session:
        task = Task(
            node_id="n1",
            canvas_id=env.canvas_id,
            user_id=env.user_id,
            model_id="mock-video",
            provider=provider_id,
            params_json='{"prompt": "x"}',
            credit_cost=10,
            wallet="paid",
            **values,
        )
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, env.user_id), 10, "task", str(task.id))
        session.commit()
        return str(task.id)


def test_resume_uses_frozen_account_and_never_switches_keys(env, monkeypatch):
    """恢复必须用提交时那条 Key；指纹里拌了凭据摘要，换账号查不到就安全失败。"""
    provider = ResumableMock(polls_before_done=0)
    used_keys: list[str] = []

    def _build(adapter, base_url, api_key):
        used_keys.append(api_key)
        return provider

    monkeypatch.setattr("app.worker.build_provider", _build)
    provider_id, key_ref = _seed_provider(env, api_key="sk-original")
    task_id = _frozen_task(env, provider_id=provider_id, key_ref=key_ref, secret="sk-original")

    worker.run_generation_task(task_id, owner="w")

    assert used_keys == ["sk-original"], "恢复换了账户"
    assert provider.submit_calls == 0
    assert provider.poll_calls == 1
    assert read_task(env, task_id).status == "succeeded"


def test_rotated_api_key_under_same_key_id_is_detected(env, monkeypatch):
    """同一个 ProviderKey 行、后台把 api_key 改了：必须判漂移，不 poll、退款。"""
    from app.models import ProviderKey

    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    provider_id, key_ref = _seed_provider(env, api_key="sk-original")
    task_id = _frozen_task(env, provider_id=provider_id, key_ref=key_ref, secret="sk-original")

    with env.factory() as session:
        row = session.get(ProviderKey, uuid.UUID(key_ref))
        row.api_key = "sk-rotated"      # id 不变，凭据变了
        session.commit()

    worker.run_generation_task(task_id, owner="w")

    assert provider.poll_calls == 0, "不能用新凭据去查原任务"
    assert provider.submit_calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_credentials_changed"
    assert credits(env) == 100
    assert [k for k, _a, _w, _b in ledger_rows(env)] == ["consume", "refund"]


def test_rotated_provider_api_key_is_detected_without_key_rows(env, monkeypatch):
    """没有 ProviderKey 行时走 providers.api_key（含 .env 回退）也要检测。"""
    from app.models import Provider

    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    provider_id, _key_ref = _seed_provider(env, api_key="sk-plain", with_key_row=False)
    task_id = _frozen_task(env, provider_id=provider_id, key_ref=None, secret="sk-plain")

    with env.factory() as session:
        row = session.get(Provider, uuid.UUID(provider_id))
        row.api_key = "sk-changed"
        session.commit()

    worker.run_generation_task(task_id, owner="w")

    assert provider.poll_calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_credentials_changed"
    assert credits(env) == 100


def test_changed_base_url_is_detected(env, monkeypatch):
    """管理员把 base_url 改到别的站点：不能用它去查旧 ID。"""
    from app.models import Provider

    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    provider_id, key_ref = _seed_provider(env, api_key="sk-original")
    task_id = _frozen_task(env, provider_id=provider_id, key_ref=key_ref, secret="sk-original")

    with env.factory() as session:
        row = session.get(Provider, uuid.UUID(provider_id))
        row.base_url = "http://127.0.0.1:9/other"
        session.commit()

    worker.run_generation_task(task_id, owner="w")

    assert provider.poll_calls == 0
    assert read_task(env, task_id).error_code == "provider_credentials_changed"


def _env_frozen_task(env, *, provider_name, secret, model_id="mock-video"):
    """旧库遗留：``tasks.provider`` 是字符串名（.env 回退路径），不是供应商 UUID。"""
    from app.config import settings

    if provider_name in ("agnes", "sapiens"):
        adapter, base_url = "sapiens", str(settings.agnes_base_url)
    else:
        adapter, base_url = "openai_compatible", str(settings.provider_base_url)
    digest = task_queue.fingerprint(
        adapter=adapter, base_url=base_url, key_ref=None, model=model_id, secret=secret
    )
    now = datetime.now(timezone.utc)
    with env.factory() as session:
        task = Task(
            node_id="n1",
            canvas_id=env.canvas_id,
            user_id=env.user_id,
            model_id=model_id,
            provider=provider_name,          # 字符串名，不是 UUID
            params_json='{"prompt": "x"}',
            status="running",
            phase="submitted",
            attempt=1,
            provider_task_id="remote-legacy",
            provider_fingerprint=digest,
            provider_key_ref=None,
            submitted_at=now - timedelta(seconds=10),
            lease_owner="old",
            lease_expires_at=now - timedelta(seconds=1),
            deadline_at=now + timedelta(seconds=300),
            credit_cost=10,
            wallet="paid",
        )
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, env.user_id), 10, "task", str(task.id))
        session.commit()
        return str(task.id)


def test_legacy_env_provider_name_resumes_and_only_polls(env, monkeypatch):
    """旧库 ``provider='sapiens'``（.env 回退）已 checkpoint 的任务只能 poll 原 ID。

    入口 UUID 转换失败就直接 raise 的话，这条路径永远不可达——必须按名字解析。
    """
    from app.config import settings

    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    task_id = _env_frozen_task(env, provider_name="sapiens", secret=settings.agnes_api_key)

    worker.run_generation_task(task_id, owner="w")

    assert provider.submit_calls == 0, "旧版 .env 任务被重新创建 = 重复付费"
    assert provider.poll_calls == 1
    task = read_task(env, task_id)
    assert task.status == "succeeded"
    assert task.provider_task_id == "remote-legacy"


def test_legacy_env_provider_credential_change_is_detected(env, monkeypatch):
    """同一个 .env 供应商、密钥换了：同样判漂移，不 poll 错误账号。"""
    from app.config import settings

    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    task_id = _env_frozen_task(env, provider_name="agnes", secret=settings.agnes_api_key)

    monkeypatch.setattr(settings, "agnes_api_key", "sk-changed-in-env")

    worker.run_generation_task(task_id, owner="w")

    assert provider.poll_calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_credentials_changed"
    assert credits(env) == 100


def test_unknown_provider_name_is_rejected_not_guessed(env, monkeypatch):
    """认不出的供应商名：不许猜一个供应商去查，只能安全失败退款。"""
    provider = ResumableMock()
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: provider)
    task_id = _env_frozen_task(env, provider_name="mystery-vendor", secret="whatever")

    worker.run_generation_task(task_id, owner="w")

    assert provider.poll_calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_credentials_changed"
    assert credits(env) == 100


def test_fresh_submission_claims_once_and_checkpoints(env, monkeypatch):
    provider = ResumableMock(polls_before_done=2)
    _use(monkeypatch, provider)
    task_id = make_task(env, model_id="mock-video")

    worker.run_generation_task(task_id, owner="w1")

    assert provider.submit_calls == 1
    task = read_task(env, task_id)
    assert task.status == "succeeded"
    assert task.provider_task_id == "remote-1"
    assert task.phase == "submitted"
    assert task.submitted_at is not None


# --------------------------------------------------------------------------- #
# 3. 免费额度跨午夜：未开始不调用，只退原桶
# --------------------------------------------------------------------------- #


def test_expired_free_bucket_never_calls_provider_and_refunds_original_bucket(env, monkeypatch):
    import app.wallet as wallet

    provider = SyncMock()
    _use(monkeypatch, provider)
    monkeypatch.setattr(
        wallet, "local_now", lambda now=None: datetime(2026, 10, 31, 0, 10, tzinfo=TZ)
    )
    task_id = make_task(
        env,
        wallet="free",
        cost=1,
        params={
            "prompt": "x",
            "billing": {
                "version": 1,
                "mode": "free_call",
                "wallet": "free",
                "free_rate": 1,
                "bucket": "2026-10-30",
                "prepaid": 1,
            },
        },
    )

    worker.run_generation_task(task_id, owner="w")

    assert provider.calls == 0, "过期免费任务绝不能调供应商"
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "free_quota_unavailable"
    rows = ledger_rows(env)
    assert rows == [("free_refund", 1, "free", "2026-10-30")]


# --------------------------------------------------------------------------- #
# 4. 授权必须排在限流等待之后
# --------------------------------------------------------------------------- #


def test_authorization_runs_after_rate_limit_wait(env, monkeypatch):
    """等待期间被别的任务扣成欠款 → 不能再调供应商，且原钱包退款。"""
    provider = SyncMock()
    _use(monkeypatch, provider, rpm_limit=1)   # 让执行路径真的进"限流等待 → 再授权"
    task_id = make_task(env)

    def _drain_into_debt(*_args, **_kwargs):
        with env.factory() as session:
            user = session.get(User, env.user_id)
            user.credits = -5
            session.commit()
        return 0.0

    monkeypatch.setattr("app.worker.rpm_acquire", _drain_into_debt)

    worker.run_generation_task(task_id, owner="w")

    assert provider.calls == 0, "授权必须在等待之后重新判定"
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "account_in_debt"
    assert credits(env) == -5 + 10  # 预扣已退回（欠款是别的任务造成的）
    assert [k for k, _a, _w, _b in ledger_rows(env)] == ["consume", "refund"]


def test_cross_midnight_during_rate_limit_wait_does_not_call(env, monkeypatch):
    """等待期间跨过午夜：免费桶失效，同样必须放弃调用。"""
    import app.wallet as wallet

    provider = SyncMock()
    _use(monkeypatch, provider, rpm_limit=1)
    monkeypatch.setattr(
        wallet, "local_now", lambda now=None: datetime(2026, 10, 31, 9, 0, tzinfo=TZ)
    )
    task_id = make_task(
        env,
        wallet="free",
        cost=1,
        params={
            "prompt": "x",
            "billing": {
                "version": 1,
                "mode": "free_call",
                "wallet": "free",
                "free_rate": 1,
                "bucket": "2026-10-31",
                "prepaid": 1,
            },
        },
    )

    def _cross_midnight(*_args, **_kwargs):
        monkeypatch.setattr(
            wallet, "local_now", lambda now=None: datetime(2026, 11, 1, 0, 10, tzinfo=TZ)
        )
        return 0.0

    monkeypatch.setattr("app.worker.rpm_acquire", _cross_midnight)

    worker.run_generation_task(task_id, owner="w")

    assert provider.calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "free_quota_unavailable"
    assert ledger_rows(env) == [("free_refund", 1, "free", "2026-10-31")]


# --------------------------------------------------------------------------- #
# 5. 总截止：跨重启/回收都不重置
# --------------------------------------------------------------------------- #


def test_deadline_survives_requeue_and_expires(env, monkeypatch):
    provider = SyncMock()
    _use(monkeypatch, provider)
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        status="running",
        phase="claimed",
        attempt=1,
        lease_owner="w1",
        lease_expires_at=now - timedelta(seconds=1),
        deadline_at=now + timedelta(seconds=60),
    )
    before = read_task(env, task_id).deadline_at

    assert worker.recover_stale().requeued == 1
    task = read_task(env, task_id)
    assert task.status == "pending"
    assert task.phase == "queued"
    assert task.deadline_at == before  # 回收不重置总截止

    # 排队期间把截止推到过去：不能再被领走，只能明确失败
    with env.factory() as session:
        row = session.get(Task, uuid.UUID(task_id))
        row.deadline_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        session.commit()
    with env.factory() as session:
        assert task_queue.claim_next(session, owner="w2") is None
        session.rollback()
    assert worker.recover_stale().failed == 1
    assert read_task(env, task_id).error_code == "deadline_exceeded"
    assert provider.calls == 0


def test_enqueue_never_resets_deadline(env):
    task_id = make_task(env)
    before = read_task(env, task_id).deadline_at
    with env.factory() as session:
        row = session.get(Task, uuid.UUID(task_id))
        task_queue.enqueue(session, row, now=datetime.now(timezone.utc) + timedelta(hours=5))
        session.commit()
    assert read_task(env, task_id).deadline_at == before



# --------------------------------------------------------------------------- #
# 7. 总截止必须真实有效（不依赖供应商调用能不能返回）
# --------------------------------------------------------------------------- #


def test_legacy_pending_without_deadline_is_not_claimable_until_materialized(env):
    """升级前的 pending 行没有截止：先物化，再领取。

    不物化就领取 = 给了一个"永不到期"的任务，供应商一直 pending 时心跳会永远续租。
    """
    now = datetime.now(timezone.utc)
    with env.factory() as session:
        task = Task(
            node_id="n1",
            canvas_id=env.canvas_id,
            user_id=env.user_id,
            model_id="metered-text",
            provider="mock",
            params_json='{"prompt": "x"}',
            status="pending",
            phase="queued",
            attempt=0,
            credit_cost=10,
            deadline_at=None,                      # 旧库遗留
            created_at=now - timedelta(seconds=30),
        )
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, env.user_id), 10, "task", str(task.id))
        session.commit()
        task_id = task.id

    with env.factory() as session:
        assert task_queue.claim_task(session, task_id, owner="w") is None, (
            "没有截止的任务不许被领取"
        )
        session.rollback()

    with env.factory() as session:
        filled = task_queue.materialize_deadlines(session, now=now)
        session.commit()
    assert task_id in filled

    with env.factory() as session:
        row = session.get(Task, task_id)
        assert row.deadline_at is not None
        due = row.deadline_at
        if due.tzinfo is not None:  # SQLite 读回来是 naive
            due = due.replace(tzinfo=None)
        base = (now - timedelta(seconds=30)).replace(tzinfo=None)
        # 基于 created_at，而不是"现在 + 一小时"：旧任务不会因为重启而续命
        assert abs((due - base).total_seconds() - 3600) < 5

    # 物化过的不再被改写（不可重置）
    with env.factory() as session:
        before = session.get(Task, task_id).deadline_at
        assert task_queue.materialize_deadlines(session, now=now + timedelta(hours=2)) == []
        session.commit()
    with env.factory() as session:
        assert session.get(Task, task_id).deadline_at == before


def test_stale_legacy_pending_row_expires_and_refunds_instead_of_running(env, monkeypatch):
    """旧 pending 行早就超过总时限：物化后立刻过期 → 原子失败退款，绝不调用。"""
    provider = SyncMock()
    _use(monkeypatch, provider)
    now = datetime.now(timezone.utc)
    with env.factory() as session:
        task = Task(
            node_id="n1", canvas_id=env.canvas_id, user_id=env.user_id,
            model_id="metered-text", provider="mock", params_json='{"prompt": "x"}',
            status="pending", phase="queued", attempt=0, credit_cost=10,
            deadline_at=None,
            created_at=now - timedelta(hours=5),   # 5 小时前入队
        )
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, env.user_id), 10, "task", str(task.id))
        session.commit()
        task_id = task.id

    report = worker.recover_stale(now=now)
    assert report.failed == 1
    assert provider.calls == 0
    task = read_task(env, str(task_id))
    assert task.status == "failed"
    assert task.error_code == "deadline_exceeded"
    assert credits(env) == 100


# --------------------------------------------------------------------------- #
# 8. 供应商解析的真实路径（不打桩 self_provider）
# --------------------------------------------------------------------------- #


def test_missing_uuid_provider_fails_without_env_fallback(env, monkeypatch):
    """UUID 供应商被删除：绝不能"顺手用 .env 那个供应商"顶上（那是另一个账户）。"""
    provider = SyncMock()
    fallback_calls: list[str] = []

    def _get_provider(name):
        fallback_calls.append(name)
        return provider

    monkeypatch.setattr("app.worker.get_provider", _get_provider)
    monkeypatch.setattr("app.worker.build_provider", lambda *_a: provider)
    task_id = make_task(env, provider="11111111-1111-1111-1111-111111111111")

    worker.run_generation_task(task_id, owner="w")

    assert fallback_calls == [], "UUID 供应商缺失时不许回退到 .env"
    assert provider.calls == 0
    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_unavailable"
    assert credits(env) == 100


def test_disabled_uuid_provider_fails_without_env_fallback(env, monkeypatch):
    from app.models import Provider

    provider = SyncMock()
    fallback_calls: list[str] = []
    monkeypatch.setattr(
        "app.worker.get_provider", lambda name: (fallback_calls.append(name), provider)[1]
    )
    monkeypatch.setattr("app.worker.build_provider", lambda *_a: provider)
    with env.factory() as session:
        row = Provider(name="off", adapter="minimax", base_url="http://127.0.0.1:9/v1",
                       api_key="k", enabled=False, rpm_limit=0)
        session.add(row)
        session.commit()
        provider_id = str(row.id)

    task_id = make_task(env, provider=provider_id)

    worker.run_generation_task(task_id, owner="w")

    assert fallback_calls == []
    assert provider.calls == 0
    assert read_task(env, task_id).error_code == "provider_unavailable"
    assert credits(env) == 100


def test_unknown_provider_name_never_becomes_openai_compatible(env, monkeypatch):
    provider = SyncMock()
    fallback_calls: list[str] = []
    monkeypatch.setattr(
        "app.worker.get_provider", lambda name: (fallback_calls.append(name), provider)[1]
    )
    task_id = make_task(env, provider="some-vendor-typo")

    worker.run_generation_task(task_id, owner="w")

    assert fallback_calls == []
    assert provider.calls == 0
    assert read_task(env, task_id).error_code == "provider_unavailable"


def test_env_provider_submit_then_resume_uses_same_digest_and_only_polls(env, monkeypatch):
    """真实 ``self_provider`` → ``_fingerprint_for`` → checkpoint → 恢复，全链路一致。

    这里**不打桩 self_provider**：走"字符串名 → get_provider → .env 凭据"的真实分支。
    只把适配器本身换成离线 mock（测试禁止联网）。若指纹里漏了凭据摘要（曾经就是空的
    ``api_key``），恢复时重算必然不同 → 会被判 ``provider_credentials_changed``。
    """
    from app.config import settings

    monkeypatch.setattr(settings, "agnes_api_key", "sk-synthetic-agnes")
    monkeypatch.setattr(settings, "agnes_base_url", "http://127.0.0.1:9/v1")

    class _InterruptAfterCheckpoint(ResumableMock):
        def poll_task(self, request):
            # 模拟"checkpoint 已落库，进程随后被 kill"
            raise task_queue.Fenced("模拟进程在 checkpoint 之后退出")

    first = _InterruptAfterCheckpoint()
    monkeypatch.setattr("app.worker.get_provider", lambda name: first)
    task_id = make_task(env, model_id="mock-video", provider="sapiens")

    worker.run_generation_task(task_id, owner="w1")

    task = read_task(env, task_id)
    assert first.submit_calls == 1
    assert task.phase == "submitted"
    assert task.provider_task_id == "remote-1"
    assert task.provider_fingerprint, "checkpoint 必须带指纹"

    # 模拟重启：清租约回队（phase=submitted 保留）
    with env.factory() as session:
        row = session.get(Task, uuid.UUID(task_id))
        row.status = "pending"
        row.lease_owner = None
        row.lease_expires_at = None
        session.commit()

    second = ResumableMock(polls_before_done=0)
    # 恢复走 _resolve_frozen → build_provider（不是 get_provider）
    monkeypatch.setattr("app.worker.build_provider", lambda *_a, **_k: second)
    worker.run_generation_task(task_id, owner="w2")

    refreshed = read_task(env, task_id)
    assert refreshed.status == "succeeded", refreshed.error_message
    assert second.submit_calls == 0, "恢复必须只 poll 原 ID"
    assert second.poll_calls >= 1


def test_wait_one_blocks_until_a_task_exists_then_runs_it(env, monkeypatch):
    """``--wait-one`` 是真的"等一个"：空队列不退出，领到就跑完一个再退。"""
    from app import queue_worker

    _use(monkeypatch, SyncMock())
    monkeypatch.setattr("app.queue_worker.SessionLocal", env.factory)
    monkeypatch.setattr("app.worker.SessionLocal", env.factory)
    monkeypatch.setattr("app.db.SessionLocal", env.factory)

    stop = threading.Event()
    outcome: dict = {}

    def runner():
        outcome["result"] = queue_worker.run(
            wait_one=True, stop=stop, owner="waiter", concurrency=1, drain_seconds=2
        )

    thread = threading.Thread(target=runner, daemon=True)
    thread.start()
    time.sleep(0.6)
    assert thread.is_alive(), "--wait-one 遇到空队列必须继续等，不能立即退出"

    task_id = make_task(env)
    thread.join(timeout=40)
    assert not thread.is_alive()
    assert outcome["result"].claimed == 1
    assert read_task(env, task_id).status == "succeeded"


# --------------------------------------------------------------------------- #
# 9. 进程级：--once / --wait-one / SIGTERM 有界退出 / 逾期不靠供应商返回
# --------------------------------------------------------------------------- #

FIXTURE = SERVER_ROOT / "tests" / "fixtures" / "blocking_worker.py"


def _worker_env(env, extra: dict | None = None):
    environ = dict(os.environ)
    environ.update(extra or {})
    environ["DATABASE_URL"] = f"sqlite:///{env.db_path}"
    environ["ASSET_DIR"] = str(env.db_path.parent / "assets")
    environ["PYTHONPATH"] = str(SERVER_ROOT)
    # worker 的**真实入口**现在与 API 一样会做密钥硬校验（公开默认/占位符/不足 32 字符
    # 一律拒绝启动）。子进程不继承 pytest 里 monkeypatch 过的 settings，
    # 所以这里显式给一条合成强密钥——测的是队列/租约语义，不是密钥策略。
    environ["JWT_SECRET"] = (
        "test-only-worker-subprocess-secret-0123456789-abcdefghijklmnopqrstuvwxyz"
    )
    environ.pop("PYTHONUNBUFFERED", None)
    return environ


def test_once_on_empty_queue_exits_immediately(env, tmp_path):
    """``--once`` 的语义是"能领就领一个，领不到就退"，不是空转等待。"""
    started = time.monotonic()
    completed = subprocess.run(
        [sys.executable, "-m", "app.queue_worker", "--once"],
        cwd=str(tmp_path),
        env=_worker_env(env),
        capture_output=True,
        timeout=60,
        check=False,
    )
    elapsed = time.monotonic() - started
    assert completed.returncode == 0, completed.stderr.decode("utf-8", "replace")[-2000:]
    assert elapsed < 30, "--once 空队列不许空转"


def test_sigterm_exits_within_drain_and_keeps_recoverable_phase(env, tmp_path):
    """真实子进程：供应商调用卡住超过排空上限 → 进程必须在 drain 后真正退出。

    这不是 mock ``pool.shutdown``：断言的是 OS 进程真的没了，并且任务仍停在
    ``submitted`` + 原远端 ID 上（下一个 worker 只 poll，不重发）。
    """
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="pending",
        phase="submitted",
        provider_task_id="remote-keep",
        submitted_at=now,
        deadline_at=now + timedelta(seconds=300),
    )

    drain = 2
    auth_env = _worker_env(env)
    auth_env["HUABU_TEST_BLOCK_SECONDS"] = "120"
    proc = subprocess.Popen(
        [sys.executable, str(FIXTURE), "--drain-seconds", str(drain)],
        cwd=str(tmp_path),
        env=auth_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        # 等子进程真的领到并卡在 poll 里
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if read_task(env, task_id).lease_owner:
                break
            time.sleep(0.05)
        assert read_task(env, task_id).lease_owner, "子进程没有领取任务"

        started = time.monotonic()
        proc.send_signal(subprocess.signal.SIGTERM)
        out, err = proc.communicate(timeout=drain + 15)
        elapsed = time.monotonic() - started
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)

    assert proc.returncode == 0, (out or b"")[-2000:] + (err or b"")[-2000:]
    assert elapsed < drain + 10, f"排空上限没有生效：{elapsed:.1f}s"

    task = read_task(env, task_id)
    assert task.status != "failed"
    assert task.phase == "submitted"
    assert task.provider_task_id == "remote-keep"


def test_overdue_task_fails_and_refunds_while_provider_never_returns(env, tmp_path):
    """总截止必须独立于供应商调用能否返回。

    HTTPX 的 ``read`` 超时是"两段数据之间"的等待，不是请求整体时长：一个一直滴答
    返回的响应可以无限占着槽位，同时心跳不断续租。所以截止必须由 worker 自己的
    监督（回收扫描 + 逾期不再续租）来判，而不是指望供应商返回。
    """
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="pending",
        phase="submitted",
        provider_task_id="remote-slow",
        submitted_at=now,
        deadline_at=now + timedelta(seconds=3),
    )

    auth_env = _worker_env(
        env,
        {
            "HUABU_TEST_BLOCK_SECONDS": "120",   # 供应商永远不返回
            "JOB_RECOVER_INTERVAL_SECONDS": "1",
            "JOB_HEARTBEAT_SECONDS": "1",
            "JOB_LEASE_SECONDS": "60",
        },
    )
    proc = subprocess.Popen(
        [sys.executable, str(FIXTURE), "--drain-seconds", "2"],
        cwd=str(tmp_path),
        env=auth_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if read_task(env, task_id).lease_owner:
                break
            time.sleep(0.05)
        assert read_task(env, task_id).lease_owner, "子进程没有领取任务"

        # 截止 3 秒 + 扫描 1 秒：给足 25 秒；供应商此时仍然卡着
        limit = time.monotonic() + 25
        row = read_task(env, task_id)
        while time.monotonic() < limit:
            row = read_task(env, task_id)
            if row.status == "failed":
                break
            time.sleep(0.1)
        assert row.status == "failed", "供应商不返回也必须按总截止失败"
        assert row.error_code == "deadline_exceeded"
        assert proc.poll() is None, "任务失败但执行线程仍卡在供应商里，进程不该退出"
        assert credits(env) == 100, "预扣必须退回"
        refunds = [r for r in ledger_rows(env) if r[0] == "refund"]
        assert len(refunds) == 1

        started = time.monotonic()
        proc.send_signal(subprocess.signal.SIGTERM)
        out, err = proc.communicate(timeout=20)
        elapsed = time.monotonic() - started
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)

    assert proc.returncode == 0, (out or b"")[-2000:] + (err or b"")[-2000:]
    assert elapsed < 2 + 10, f"SIGTERM 后没有在排空上限内退出：{elapsed:.1f}s"


def test_checkpoint_ack_loss_keeps_submitted_instead_of_refunding(env, monkeypatch):
    """commit 其实成功了、只是 ACK 丢了：必须保留 submitted，绝不退款丢结果。"""
    provider = ResumableMock(polls_before_done=0)
    _use(monkeypatch, provider)
    from app import task_queue as tq

    real_checkpoint = tq.checkpoint

    def flaky(session, lease, **kwargs):
        real_checkpoint(session, lease, **kwargs)
        session.commit()                      # 真的落库了
        raise RuntimeError("模拟 commit 确认丢失")

    monkeypatch.setattr(tq, "checkpoint", flaky)
    task_id = make_task(env, model_id="mock-video")

    worker.run_generation_task(task_id, owner="w")

    task = read_task(env, task_id)
    assert task.status == "succeeded", task.error_message
    assert task.provider_task_id == "remote-1"
    assert provider.submit_calls == 1
    assert credits(env) == 90, "已提交成功的结果不能退款"


def test_checkpoint_failure_without_persist_is_uncertain_and_refunded(env, monkeypatch):
    """确认没落库：不确定态 + 幂等退款 + 通用文案，且绝不重发。"""
    provider = ResumableMock()
    _use(monkeypatch, provider)
    from app import task_queue as tq

    def broken(session, lease, **kwargs):
        raise RuntimeError("database is locked: internal detail")

    monkeypatch.setattr(tq, "checkpoint", broken)
    task_id = make_task(env, model_id="mock-video")

    worker.run_generation_task(task_id, owner="w")

    task = read_task(env, task_id)
    assert task.status == "failed"
    assert task.error_code == "provider_submit_uncertain"
    assert "不会重复发起" in task.error_message
    assert "database is locked" not in task.error_message, "内部细节不许回给客户端"
    assert provider.submit_calls == 1
    assert credits(env) == 100


def test_once_mode_also_supervises_deadline_and_uses_one_drain_budget(env, tmp_path):
    """``--once`` 等那一个任务时也必须继续跑总截止监督，且排空只给一份预算。

    两个回归点：
    1. 单任务模式阻塞在"等这一个任务"上时，主循环不再领取，但**回收扫描仍要跑**——
       否则供应商永不返回时没有任何人能执行 ``fail_deadline`` + 退款（心跳只摘租约）。
    2. SIGTERM 后的排空时间只能是一份 ``drain``，不能"等待里一份、finally 里又一份"。
    """
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="pending",
        phase="submitted",
        provider_task_id="remote-once",
        submitted_at=now,
        deadline_at=now + timedelta(seconds=3),
    )

    drain = 4
    auth_env = _worker_env(
        env,
        {
            "HUABU_TEST_BLOCK_SECONDS": "120",   # 供应商永不返回
            "JOB_RECOVER_INTERVAL_SECONDS": "1",
            "JOB_HEARTBEAT_SECONDS": "1",
            "JOB_LEASE_SECONDS": "60",
        },
    )
    proc = subprocess.Popen(
        [sys.executable, str(FIXTURE), "--once", "--drain-seconds", str(drain)],
        cwd=str(tmp_path),
        env=auth_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        limit = time.monotonic() + 30
        while time.monotonic() < limit:
            if read_task(env, task_id).lease_owner:
                break
            time.sleep(0.05)
        assert read_task(env, task_id).lease_owner, "子进程没有领取任务"

        limit = time.monotonic() + 25
        row = read_task(env, task_id)
        while time.monotonic() < limit:
            row = read_task(env, task_id)
            if row.status == "failed":
                break
            time.sleep(0.1)
        assert row.status == "failed", "--once 模式下也必须按总截止失败"
        assert row.error_code == "deadline_exceeded"
        assert credits(env) == 100, "预扣必须退回"
        assert len([r for r in ledger_rows(env) if r[0] == "refund"]) == 1
        assert proc.poll() is None, "单任务模式仍卡在供应商里，进程不该提前退出"

        started = time.monotonic()
        proc.send_signal(subprocess.signal.SIGTERM)
        out, err = proc.communicate(timeout=drain * 3 + 15)
        elapsed = time.monotonic() - started
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)

    assert proc.returncode == 0, (out or b"")[-2000:] + (err or b"")[-2000:]
    # 双预算会接近 2×drain（8s）；单预算应当 ≈drain。留 3s 余量区分两者。
    assert elapsed < drain + 3, f"排空预算被用了不止一份：{elapsed:.1f}s（drain={drain}s）"


def test_concurrency_one_never_claims_second_task_before_first_thread_starts(env, monkeypatch):
    """``concurrency=1``：槽位必须在 ``thread.start()`` **之前**占好。

    ``start()`` 返回只代表"可调度"，子线程可能还没跑。若占槽发生在子线程内，
    父循环会在这段窗口里看到 registry 为空而再领一个 → 超并发。这里把子线程的
    入口人为卡住，模拟"还没被调度到"。
    """
    from app import queue_worker

    monkeypatch.setattr("app.queue_worker.SessionLocal", env.factory)
    monkeypatch.setattr("app.worker.SessionLocal", env.factory)
    monkeypatch.setattr("app.db.SessionLocal", env.factory)
    monkeypatch.setattr("app.db.engine", env.factory.kw["bind"])

    first = make_task(env)
    second = make_task(env)

    entered = threading.Event()
    release = threading.Event()

    def blocked_slot(registry, lease):
        # 子线程的真实入口：在"任何占槽动作"之前就停住
        entered.set()
        release.wait(timeout=30)

    monkeypatch.setattr(queue_worker, "_run_slot", blocked_slot)

    stop = threading.Event()
    runner = threading.Thread(
        target=lambda: queue_worker.run(
            stop=stop, owner="solo", concurrency=1, drain_seconds=1
        ),
        daemon=True,
    )
    runner.start()
    try:
        assert entered.wait(timeout=20), "worker 没有领到第一个任务"
        # 父循环此时已经转过好几圈；bug 版本会在这里领到第二个任务
        time.sleep(0.8)
        claimed = [t for t in (first, second) if read_task(env, t).lease_owner]
        assert len(claimed) == 1, (
            "concurrency=1 却领了两个任务："
            + repr([(t, read_task(env, t).lease_owner) for t in (first, second)])
        )
    finally:
        release.set()
        stop.set()
        runner.join(timeout=20)


def test_late_write_after_deadline_failure_is_fenced(env, monkeypatch):
    """被回收判死之后，卡住的那次调用即使"迟到成功"，也不许把任务写回成功。"""

    class LateSuccess(ResumableMock):
        def poll_task(self, request):
            self.poll_calls += 1
            assert self._gate.wait(timeout=30), "闸门未放行"
            return GenResult(
                status="succeeded", image_bytes=b"\x89PNG\r\n\x1a\n" + b"0" * 32
            )

    provider = LateSuccess()
    provider._gate = threading.Event()
    _use(monkeypatch, provider)

    now = datetime.now(timezone.utc)
    task_id = make_task(env, model_id="mock-video", deadline_at=now + timedelta(seconds=1))

    runner = threading.Thread(
        target=lambda: worker.run_generation_task(task_id, owner="w1"), daemon=True
    )
    runner.start()
    try:
        # 等到 checkpoint 落库、线程卡在 poll 里
        limit = time.monotonic() + 20
        while time.monotonic() < limit:
            row = read_task(env, task_id)
            if row.phase == "submitted" and row.lease_owner:
                break
            time.sleep(0.05)
        assert read_task(env, task_id).phase == "submitted"

        report = worker.recover_stale(now=now + timedelta(seconds=5))
        assert report.failed == 1
        assert read_task(env, task_id).status == "failed"
        assert credits(env) == 100
    finally:
        provider._gate.set()
        runner.join(timeout=30)

    row = read_task(env, task_id)
    assert row.status == "failed", "迟到写入必须被 fence 挡住"
    assert row.error_code == "deadline_exceeded"
    assert row.asset_id is None, "被 fenced 的产物不得发布"
    assert credits(env) == 100
    assert len([r for r in ledger_rows(env) if r[0] == "refund"]) == 1


def test_once_exits_by_itself_after_deadline_without_sigterm(env, tmp_path):
    """``--once`` 不靠外部 SIGTERM：权威终态 + 一份排空预算后自己退出。"""
    now = datetime.now(timezone.utc)
    task_id = make_task(
        env,
        model_id="mock-video",
        status="pending",
        phase="submitted",
        provider_task_id="remote-selfexit",
        submitted_at=now,
        deadline_at=now + timedelta(seconds=3),
    )

    drain = 3
    auth_env = _worker_env(
        env,
        {
            "HUABU_TEST_BLOCK_SECONDS": "120",   # 供应商永不返回
            "JOB_RECOVER_INTERVAL_SECONDS": "1",
            "JOB_HEARTBEAT_SECONDS": "1",
            "JOB_LEASE_SECONDS": "60",
        },
    )
    started = time.monotonic()
    proc = subprocess.Popen(
        [sys.executable, str(FIXTURE), "--once", "--drain-seconds", str(drain)],
        cwd=str(tmp_path),
        env=auth_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        out, err = proc.communicate(timeout=3 + drain + 25)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
    elapsed = time.monotonic() - started

    assert proc.returncode == 0, (out or b"")[-2000:] + (err or b"")[-2000:]
    assert elapsed < 3 + drain + 20, f"--once 没有自己退出：{elapsed:.1f}s"

    row = read_task(env, task_id)
    assert row.status == "failed"
    assert row.error_code == "deadline_exceeded"
    assert row.provider_task_id == "remote-selfexit", "远端 ID 必须保留（可恢复语义）"
    assert credits(env) == 100
    assert len([r for r in ledger_rows(env) if r[0] == "refund"]) == 1
