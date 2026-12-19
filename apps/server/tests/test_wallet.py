"""双钱包：每日免费额度的日期桶、跨日边界、并发、退款与通道冻结。

临时文件库 + 真实 HTTP + mock provider；时间用 monkeypatch 冻结在 Asia/Shanghai。
"""

import threading
import time
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx
import pytest
import uvicorn
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app import wallet
from app.models import Asset, Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

TZ = ZoneInfo("Asia/Shanghai")
TEXT = "【模拟文案】每日额度"


class Provider:
    name = "wallet-mock"

    def __init__(self):
        self.calls = 0
        self.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 实际 2 积分

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        return GenResult(status="succeeded", text=TEXT, usage=self.usage)

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        self.calls += 1
        return GenResult(status="succeeded", image_bytes=b"\x89PNG\r\n\x1a\n" + b"0" * 8,
                         mime="image/png")


AT = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    from app.main import app

    db_path = tmp_path / "db" / "huabu.db"
    db_path.parent.mkdir(parents=True)
    engine = create_engine(f"sqlite:///{db_path}",
                           connect_args={"check_same_thread": False, "timeout": 15})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = Provider()
    clock = {"now": AT}
    monkeypatch.setattr(wallet, "local_now", lambda now=None: clock["now"].astimezone(TZ))
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *_: (provider, None, ""))
    monkeypatch.setattr("app.routers.agent._provider_for", lambda session, model: provider)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    real = __import__("socket").create_connection

    def guard(address, *args, **kwargs):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host in ("127.0.0.1", "localhost", "::1"):
            return real(address, *args, **kwargs)
        pytest.fail(f"测试禁止联网：{address}")

    monkeypatch.setattr("socket.create_connection", guard)

    with factory() as session:
        for account in ("alice", "bob"):
            user = User(account=account, password_hash=hash_password("secret123"), credits=0)
            session.add(user)
            session.flush()
            project = Project(owner_id=user.id, name="P")
            session.add(project)
            session.flush()
            canvas = Canvas(project_id=project.id, name="C")
            session.add(canvas)
            session.flush()
            for node_id in ("free-text", "paid-text", "free-img"):
                session.add(CanvasNode(id=f"{account}-{node_id}", canvas_id=canvas.id,
                                       kind="text" if "text" in node_id else "image",
                                       title=node_id, status="idle"))
        session.add(Model(id="free-text", provider="mock", display_name="免费文本", kind="text",
                          credit_rate=0, is_free=True, free_credit_rate=1,
                          cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        session.add(Model(id="paid-text", provider="mock", display_name="付费文本", kind="text",
                          credit_rate=5, cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        session.add(Model(id="free-img", provider="mock", display_name="免费图片", kind="image",
                          credit_rate=0, is_free=True, free_credit_rate=2))
        session.commit()
    state = type("Env", (), dict(provider=provider, session_factory=factory, engine=engine,
                                 clock=clock, tmp_path=tmp_path, app=app))()
    yield state
    engine.dispose()


@pytest.fixture()
def server(env):
    import socket as _socket

    with _socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    config = uvicorn.Config(env.app, host="127.0.0.1", port=port, log_level="warning", lifespan="on")
    running = uvicorn.Server(config)
    thread = threading.Thread(target=running.run, daemon=True)
    thread.start()
    deadline = time.time() + 20
    while time.time() < deadline and not running.started:
        time.sleep(0.05)
    if not running.started:
        raise RuntimeError("uvicorn 未能启动")
    env.base = f"http://127.0.0.1:{port}"
    with env.session_factory() as session:
        env.alice = str(session.scalar(select(User.id).where(User.account == "alice")))
        env.bob = str(session.scalar(select(User.id).where(User.account == "bob")))
    env.headers = {"Authorization": f"Bearer {create_token(env.alice)}"}
    env.bob_headers = {"Authorization": f"Bearer {create_token(env.bob)}"}
    yield env
    running.should_exit = True
    thread.join(timeout=15)


def post(env, path, *, json=None, headers=None):
    with httpx.Client(timeout=30, trust_env=False) as client:
        return client.post(f"{env.base}{path}", json=json, headers=headers or env.headers)


def get(env, path, *, headers=None):
    with httpx.Client(timeout=30, trust_env=False) as client:
        return client.get(f"{env.base}{path}", headers=headers or env.headers)


def wait_task(env, task_id, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        task = get(env, f"/api/tasks/{task_id}").json()
        if task["status"] in ("succeeded", "failed"):
            return task
        time.sleep(0.02)
    raise AssertionError("任务未进入终态")


def ledger(env, wallet_name=None):
    with env.session_factory() as session:
        stmt = select(Ledger).order_by(Ledger.created_at, Ledger.id)
        if wallet_name:
            stmt = stmt.where(Ledger.wallet == wallet_name)
        return [(r.wallet, r.bucket, r.kind, r.amount) for r in session.scalars(stmt)]


def paid(env):
    with env.session_factory() as session:
        return session.scalar(select(User.credits).where(User.account == "alice"))


def set_paid(env, value, account="alice"):
    from sqlalchemy import update

    with env.session_factory() as session:
        session.execute(update(User).values(credits=value).where(User.account == account))
        session.commit()


# ---------- 1. 发放与边界 ----------


def test_two_users_get_their_own_daily_grant(env, server):
    me_a = get(env, "/api/me").json()
    me_b = get(env, "/api/me", headers=env.bob_headers).json()
    assert me_a["free_credits"] == 40
    assert me_b["free_credits"] == 40
    assert me_a["free_wallet"]["daily_grant"] == 40
    with env.session_factory() as session:
        grants = session.scalars(select(Ledger).where(Ledger.kind == "free_grant")).all()
    assert len(grants) == 2
    assert {g.bucket for g in grants} == {"2026-10-31"}


@pytest.mark.parametrize("hour,expected_open,expected_balance", [
    (6, False, 0),
    (7, True, 40),
    (23, True, 40),
])
def test_daytime_boundaries(env, server, hour, expected_open, expected_balance):
    env.clock["now"] = datetime(2026, 10, 31, hour, 0, tzinfo=TZ)
    body = get(env, "/api/me").json()
    assert body["free_wallet"]["window_open"] is expected_open
    assert body["free_credits"] == expected_balance


def test_midnight_expires_without_rollover(env, server):
    env.clock["now"] = datetime(2026, 10, 31, 23, 59, tzinfo=TZ)
    assert get(env, "/api/me").json()["free_credits"] == 40
    env.clock["now"] = datetime(2026, 11, 1, 0, 5, tzinfo=TZ)
    midnight = get(env, "/api/me").json()
    assert midnight["free_wallet"]["window_open"] is False
    assert midnight["free_credits"] == 0            # 00:00 立即不可用
    env.clock["now"] = datetime(2026, 11, 1, 7, 0, tzinfo=TZ)
    assert get(env, "/api/me").json()["free_credits"] == 40   # 新一天重新发 40，不累计


def test_offline_three_days_does_not_accumulate(env, server):
    get(env, "/api/me")
    for day in (1, 2, 3):
        env.clock["now"] = datetime(2026, 11, day, 9, 0, tzinfo=TZ)
        assert get(env, "/api/me").json()["free_credits"] == 40
    with env.session_factory() as session:
        buckets = sorted({r.bucket for r in session.scalars(select(Ledger))})
    assert buckets == ["2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"]


def test_repeated_grant_is_idempotent(env, server):
    for _ in range(3):
        assert get(env, "/api/me").json()["free_credits"] == 40
    with env.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(Ledger)
                              .where(Ledger.kind == "free_grant")) == 1


# ---------- 2. 生成：免费扣免费、付费扣付费、不可越池 ----------


def test_free_generation_charges_free_wallet(env, server):
    response = post(env, "/api/nodes/alice-free-text/generate",
                    json={"model_id": "free-text", "prompt": "写一句"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wallet"] == "free"
    assert body["credit_cost"] == 1
    assert body["free_credits_left"] == 39
    assert body["credits_left"] == 0          # 付费钱包没被碰
    task = wait_task(env, body["task_id"])
    assert task["wallet"] == "free"
    assert task["credit_cost"] == 1
    with env.session_factory() as session:
        assert session.scalar(select(User.credits).where(User.account == "alice")) == 0


def test_paid_debt_does_not_block_free_wallet(env, server):
    set_paid(env, -20)
    me = get(env, "/api/me").json()
    assert me["credits"] == -20 and me["free_credits"] == 40
    ok = post(env, "/api/nodes/alice-free-text/generate",
              json={"model_id": "free-text", "prompt": "写一句"})
    assert ok.status_code == 200, ok.text
    blocked = post(env, "/api/nodes/alice-paid-text/generate",
                   json={"model_id": "paid-text", "prompt": "写一句"})
    assert blocked.status_code == 402
    assert blocked.json()["code"] == "account_in_debt"


def test_free_exhausted_falls_back_to_paid_at_half_rate(env, server):
    """免费额度用尽：不再直接拒绝，而是用付费钱包按原免费单价 ×0.5 兜底。"""
    set_paid(env, 100)
    with env.session_factory() as session:
        user_id = uuid.UUID(env.alice)
        day = wallet.active_day()
        wallet.ensure_daily_grant(session, user_id, day)
        wallet.charge_free(session, user_id, 40, "test", "drain")
        session.commit()
    body = post(env, "/api/nodes/alice-free-text/generate",
                json={"model_id": "free-text", "prompt": "写一句"}).json()
    assert body["wallet"] == "paid"
    assert body["credit_cost"] == 1          # 原免费单价 1 × 0.5，向上取整 = 1
    assert paid(env) == 99
    task = wait_task(env, body["task_id"])
    assert task["wallet"] == "paid"


def test_before_seven_free_is_unavailable(env, server):
    env.clock["now"] = datetime(2026, 10, 31, 6, 59, tzinfo=TZ)
    response = post(env, "/api/nodes/alice-free-text/generate",
                    json={"model_id": "free-text", "prompt": "写一句"})
    assert response.status_code == 402
    assert response.json()["code"] == "free_quota_unavailable"
    assert "07:00" in response.json()["message"] or "7:00" in response.json()["message"]
    assert env.provider.calls == 0


def test_free_failure_refunds_original_bucket_only(env, server):
    """当天失败退款回当天桶；跨日之后退款不会变成新日的可用额度。"""
    body = post(env, "/api/nodes/alice-free-text/generate",
                json={"model_id": "free-text", "prompt": "写一句"}).json()
    wait_task(env, body["task_id"])
    env.provider.usage = None

    with env.session_factory() as session:
        user_id = uuid.UUID(env.alice)
        day = wallet.active_day()
        entry = wallet.charge_free(session, user_id, 3, "task", "cross-day")
        session.commit()
        bucket = entry.bucket
    # 进入第二天（未发新额度）：退回到旧桶，不影响今天
    env.clock["now"] = datetime(2026, 11, 1, 0, 30, tzinfo=TZ)
    with env.session_factory() as session:
        wallet.refund_free(session, uuid.UUID(env.alice), 3, "task", "cross-day", bucket)
        session.commit()
    assert get(env, "/api/me").json()["free_credits"] == 0


def test_expired_free_task_fails_before_provider_and_refunds_bucket(env, server, monkeypatch):
    from app.worker import run_generation_task

    dispatched = []
    # 只拦截"派发"：证明 API 只入队、不执行
    monkeypatch.setattr("app.routers.generate._dispatch", lambda tid: dispatched.append(tid))
    body = post(env, "/api/nodes/alice-free-text/generate",
                json={"model_id": "free-text", "prompt": "写一句"}).json()
    assert body["free_credits_left"] == 39

    env.clock["now"] = datetime(2026, 11, 1, 0, 10, tzinfo=TZ)   # 已过午夜
    run_generation_task(body["task_id"])
    task = wait_task(env, body["task_id"])
    assert task["status"] == "failed"
    assert task["error_code"] in ("free_quota_unavailable", "free_quota_expired")
    assert env.provider.calls == 0
    # 退回到原桶，今天的可用额度仍是 0（未重扣今日、也未复活）
    assert get(env, "/api/me").json()["free_credits"] == 0
    with env.session_factory() as session:
        refunds = session.scalars(select(Ledger).where(Ledger.kind == "free_refund")).all()
        assert [r.bucket for r in refunds] == ["2026-10-31"]


def test_channel_switch_after_submit_keeps_original_wallet(env, server):
    """提交后把模型切成免费通道：任务仍按提交时冻结的付费钱包结算/退款。"""
    set_paid(env, 100)
    body = post(env, "/api/nodes/alice-paid-text/generate",
                json={"model_id": "paid-text", "prompt": "写一句"}).json()
    assert body["wallet"] == "paid"
    with env.session_factory() as session:
        session.query(Model).filter(Model.id == "paid-text").one().is_free = True
        session.commit()
    task = wait_task(env, body["task_id"])
    assert task["wallet"] == "paid"
    assert task["credit_cost"] == 2                 # 付费按 token 结算
    assert paid(env) == 98
    assert get(env, "/api/me").json()["free_credits"] == 40   # 免费桶没被动过


def test_concurrent_free_spend_never_goes_negative(env, server):
    with env.session_factory() as session:
        user_id = uuid.UUID(env.alice)
        day = wallet.active_day()
        wallet.ensure_daily_grant(session, user_id, day)
        wallet.charge_free(session, user_id, 39, "test", "drain2")
        session.commit()

    errors = []
    results = []
    barrier = threading.Barrier(2)

    def spend(tag):
        try:
            barrier.wait(timeout=20)
            with env.session_factory() as session:
                wallet.charge_free(session, uuid.UUID(env.alice), 1, "test", f"last-{tag}")
                session.commit()
            results.append("ok")
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=spend, args=(i,)) for i in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
        assert not thread.is_alive()
    assert len(results) == 1, (results, errors)
    assert get(env, "/api/me").json()["free_credits"] == 0


# ---------- 3. 事务边界 / 幂等 / 并发退款（独立连接） ----------


def test_materialize_does_not_commit_caller_writes(env):
    """物化当日发放不能把调用方未提交的写操作一起提交掉。"""
    env.clock["now"] = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)
    with env.session_factory() as session:
        ghost = User(account="ghost", password_hash="x", credits=0)
        session.add(ghost)
        session.flush()
        wallet.materialize_today(session, ghost.id)
        session.rollback()
    with env.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(User)
                              .where(User.account == "ghost")) == 0


def _uid(env) -> uuid.UUID:
    with env.session_factory() as session:
        return session.scalar(select(User.id).where(User.account == "alice"))


def test_charge_free_rejects_non_current_bucket(env):
    env.clock["now"] = datetime(2026, 10, 31, 8, 0, tzinfo=TZ)
    with env.session_factory() as session:
        user_id = _uid(env)
        with pytest.raises(wallet.FreeQuotaUnavailable):
            wallet.charge_free(session, user_id, 1, "test", "yesterday",
                               day=datetime(2026, 10, 30).date())
    with env.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(Ledger)
                              .where(Ledger.kind == "free_grant")) == 0


def test_charge_free_is_idempotent_per_ref_and_rolls_back(env):
    with env.session_factory() as session:
        user_id = _uid(env)
        wallet.materialize_today(session, user_id)
        session.commit()
    with env.session_factory() as session:
        user_id = _uid(env)
        first = wallet.charge_free(session, user_id, 3, "task", "same-ref")
        second = wallet.charge_free(session, user_id, 3, "task", "same-ref")
        assert first.id == second.id
        session.rollback()          # 回滚后既不扣分也不留流水
    with env.session_factory() as session:
        user_id = _uid(env)
        assert wallet.free_balance(session, user_id, wallet.active_day()) == 40
        assert session.scalar(select(func.count()).select_from(Ledger)
                              .where(Ledger.kind == "free_consume")) == 0


def test_concurrent_free_refunds_are_idempotent(env):
    errors: list[BaseException] = []

    def refund_once():
        with env.session_factory() as session:
            try:
                wallet.refund_free(session, _uid(env), 2, "task", "dup-refund", "2026-10-31")
                session.commit()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

    barrier = threading.Barrier(2)

    def wrapped(fn):
        def inner():
            barrier.wait(timeout=20)
            fn()
        return inner

    threads = [threading.Thread(target=wrapped(refund_once)) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
        assert not thread.is_alive()
    assert errors == []
    with env.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(Ledger)
                              .where(Ledger.kind == "free_refund")) == 1


def test_operate_never_borrows_a_free_model(env, server):
    """只有免费图生图模型时：算子失败、不建任务、不扣付费、不调 provider。"""
    env.clock["now"] = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)
    set_paid(env, 100)
    with env.session_factory() as session:
        session.query(Model).filter(Model.id == "paid-text").one()  # noqa: B018 - 确认数据在
        session.add(Model(id="free-image-ref", provider="mock", display_name="免费图生图",
                          kind="image", credit_rate=0, is_free=True, free_credit_rate=1,
                          supports_reference=True))
        from app.storage import asset_path

        asset = Asset(owner_id=uuid.UUID(env.alice), kind="image", storage_key="src.png",
                      mime="image/png", bytes=3)
        session.add(asset)
        session.flush()
        node = session.get(CanvasNode, "alice-free-img")
        node.asset_id = asset.id
        node.status = "succeeded"
        session.commit()
        path = asset_path("src.png")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 8)

    response = post(env, "/api/nodes/alice-free-img/operate",
                    json={"operation": "upscale", "source_node_id": "alice-free-img"})
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "model_unavailable"
    assert env.provider.calls == 0
    assert paid(env) == 100
    with env.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(Task)) == 0
        assert session.scalar(select(func.count()).select_from(Ledger)
                              .where(Ledger.wallet == "paid")) == 0


def test_credit_free_income_adds_to_today_bucket_once(env, server):
    """免费收入叠加当日额度，且同一次兑换重复入账只算一次。"""
    env.clock["now"] = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)
    with env.session_factory() as session:
        owner_id = uuid.UUID(env.bob)
        wallet.credit_free(session, owner_id, 10, "redemption", "r1")
        wallet.credit_free(session, owner_id, 10, "redemption", "r1")
        session.commit()
        assert wallet.free_balance(session, owner_id, wallet.active_day()) == 50
        rows = list(session.scalars(select(Ledger).where(Ledger.kind == "free_income")))
        assert len(rows) == 1
        assert rows[0].amount == 10
