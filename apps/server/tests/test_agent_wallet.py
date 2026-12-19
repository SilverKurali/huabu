"""创作 Agent 的双钱包计费与故障注入回归。

真实 HTTP + 临时文件库 + mock provider；不接任何真实模型。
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
from sqlalchemy.orm import Session, sessionmaker

from app import wallet
from app.models import Asset, Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

TZ = ZoneInfo("Asia/Shanghai")


class AgentProvider:
    name = "agent-mock"

    def __init__(self):
        self.calls = 0
        self.usage = None
        self.reply = '{"reply":"好的","operations":[]}'
        self.fail = False

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        if self.fail:
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟失败")
        return GenResult(status="succeeded", text=self.reply, usage=self.usage)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    from app.main import app

    engine = create_engine(f"sqlite:///{tmp_path/'a.db'}",
                           connect_args={"check_same_thread": False, "timeout": 15})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = AgentProvider()
    monkeypatch.setattr(wallet, "local_now",
                        lambda now=None: datetime(2026, 10, 31, 9, 0, tzinfo=TZ))
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.routers.agent._provider_for", lambda session, model: provider)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    real = __import__("socket").create_connection

    def guard(address, *a, **k):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host in ("127.0.0.1", "localhost", "::1"):
            return real(address, *a, **k)
        pytest.fail(f"测试禁止联网：{address}")

    monkeypatch.setattr("socket.create_connection", guard)
    with factory() as session:
        user = User(account="alice", password_hash=hash_password("x"), credits=0)
        session.add(user)
        session.flush()
        session.add(Model(id="free-text", provider="mock", display_name="免费", kind="text",
                          credit_rate=0, is_free=True, free_credit_rate=1,
                          cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        session.add(Model(id="paid-text", provider="mock", display_name="付费", kind="text",
                          credit_rate=5, cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        session.commit()
        user_id = user.id
    state = type("Env", (), dict(provider=provider, session_factory=factory, engine=engine,
                                 app=app, user_id=user_id))()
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
    env.base = f"http://127.0.0.1:{port}"
    env.headers = {"Authorization": f"Bearer {create_token(str(env.user_id))}"}
    yield env
    running.should_exit = True
    thread.join(timeout=15)


def post(env, path, json=None):
    with httpx.Client(timeout=30, trust_env=False) as client:
        return client.post(f"{env.base}{path}", json=json, headers=env.headers)


def chat(env, model="free-text", **extra):
    return post(env, "/api/agent/chat", {"message": "帮我搭流程", "model_id": model, **extra})


def rows(env, wallet_name=None):
    with env.session_factory() as session:
        stmt = select(Ledger).order_by(Ledger.created_at, Ledger.id)
        if wallet_name:
            stmt = stmt.where(Ledger.wallet == wallet_name)
        return [(r.wallet, r.bucket, r.kind, r.amount) for r in session.scalars(stmt)]


def paid(env):
    with env.session_factory() as session:
        return session.scalar(select(User.credits).where(User.id == env.user_id))


def set_paid(env, value):
    from sqlalchemy import update

    with env.session_factory() as session:
        session.execute(update(User).values(credits=value).where(User.id == env.user_id))
        session.commit()


# ---------- 1. 两个钱包各自收费 ----------


def test_free_agent_charges_free_wallet(env, server):
    response = chat(env)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wallet"] == "free"
    assert body["credit_cost"] == 1
    assert body["free_credits_left"] == 39
    assert body["paid_credits_left"] == 0
    assert paid(env) == 0
    assert ("free", "2026-10-31", "free_consume", -1) in rows(env)


def test_free_exhausted_agent_falls_back_to_paid_at_half_rate(env, server):
    """免费额度用尽：画布助手改用付费钱包，单价 = 原免费单价 ×0.5。"""
    set_paid(env, 100)
    with env.session_factory() as session:
        day = wallet.active_day()
        wallet.ensure_daily_grant(session, env.user_id, day)
        wallet.charge_free(session, env.user_id, 40, "test", "drain")
        session.commit()

    response = chat(env)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wallet"] == "paid"
    assert body["credit_cost"] == 1          # 原免费单价 1 × 0.5，向上取整 = 1
    assert body["paid_credits_left"] == 99
    assert paid(env) == 99


def test_paid_agent_prepays_and_settles_by_usage(env, server):
    set_paid(env, 100)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}   # 实际 2
    response = chat(env, model="paid-text")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wallet"] == "paid"
    assert body["credit_cost"] == 2                    # 预扣 5，按用量退 3
    assert body["paid_credits_left"] == 98
    assert rows(env, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 3)]


def test_paid_debt_blocks_paid_agent_but_not_free(env, server):
    set_paid(env, -20)
    assert chat(env, model="paid-text").status_code == 402
    assert chat(env, model="free-text").status_code == 200
    assert paid(env) == -20


def test_free_window_closed_blocks_free_agent(env, server, monkeypatch):
    monkeypatch.setattr(wallet, "local_now",
                        lambda now=None: datetime(2026, 11, 1, 0, 5, tzinfo=TZ))
    response = chat(env)
    assert response.status_code == 402
    assert response.json()["code"] == "free_quota_unavailable"


# ---------- 2. 已知失败必须退款，且不调供应商 ----------


def test_validation_failure_before_charge(env, server):
    """图片能力校验失败：不扣费、provider 0 次。"""
    response = chat(env, image_asset_ids=[str(uuid.uuid4())])
    assert response.status_code == 400
    assert response.json()["code"] == "need_vision_model"
    assert env.provider.calls == 0
    assert [r for r in rows(env, "free") if r[2] == "free_consume"] == []


def test_unauthorized_image_does_not_charge(env, server):
    set_paid(env, 50)
    with env.session_factory() as session:
        other = User(account="bob", password_hash="x", credits=0)
        session.add(other)
        session.flush()
        asset = Asset(owner_id=other.id, kind="image", storage_key="b.png", mime="image/png", bytes=1)
        session.add(asset)
        session.commit()
        asset_id = str(asset.id)
        session.add(Model(id="vision-text", provider="mock", display_name="读图", kind="text",
                          credit_rate=5, supports_image_input=True))
        session.commit()
    response = chat(env, model="vision-text", image_asset_ids=[asset_id])
    assert response.status_code == 403
    assert paid(env) == 50
    assert env.provider.calls == 0


def test_provider_unavailable_refunds(env, server, monkeypatch):
    from fastapi import HTTPException

    def boom(session, model):
        raise HTTPException(status_code=400, detail={"code": "provider_unavailable", "message": "x"})

    monkeypatch.setattr("app.routers.agent._provider_for", boom)
    response = chat(env)
    assert response.status_code == 400
    assert env.provider.calls == 0
    # 预扣确实发生过，但已经退回原桶：净额 0、退款行存在
    assert [r for r in rows(env, "free") if r[2] == "free_refund"] == [
        ("free", "2026-10-31", "free_refund", 1)
    ]
    with env.session_factory() as session:
        assert wallet.free_balance(session, env.user_id, wallet.active_day()) == 40


def test_provider_exception_refunds_paid(env, server, monkeypatch):
    set_paid(env, 20)

    class Boom(AgentProvider):
        def generate_text(self, *a, **k):
            self.calls += 1
            raise RuntimeError("上游炸了")

    monkeypatch.setattr("app.routers.agent._provider_for", lambda s, m: Boom())
    response = chat(env, model="paid-text")
    assert response.status_code == 502
    assert paid(env) == 20
    assert rows(env, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 5)]


def test_failed_result_refunds_free(env, server):
    env.provider.fail = True
    response = chat(env)
    assert response.status_code == 502
    assert ("free", "2026-10-31", "free_refund", 1) in rows(env)
    with env.session_factory() as session:
        assert wallet.free_balance(session, env.user_id, wallet.active_day()) == 40


# ---------- 3. 非对象 JSON 不丢内容 ----------


@pytest.mark.parametrize("payload", ["[]", "42", "true"])
def test_non_object_json_returns_raw_reply(env, server, payload):
    env.provider.reply = payload
    response = chat(env)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["operations"] == []
    assert body["raw"] == payload


# ---------- 4. 丢 ack：按账本实际入账，绝不重复退款 ----------


class LostAckSession(Session):
    """提交真的落地，然后抛一次异常（丢失提交确认）。"""

    armed = False
    fired = False

    def commit(self):  # type: ignore[override]
        # 只在"结算写账本"的那次提交后抛：与独立证明一致（adjust / refund 落库之后）
        settles = any(
            isinstance(obj, Ledger) and obj.kind in ("adjust", "refund") for obj in list(self.new)
        )
        super().commit()
        if LostAckSession.armed and settles and not LostAckSession.fired:
            LostAckSession.fired = True
            raise RuntimeError("模拟提交确认丢失")


@pytest.fixture()
def lost_ack(env, monkeypatch):
    LostAckSession.armed = False
    LostAckSession.fired = False
    monkeypatch.setattr(
        "app.db.SessionLocal",
        sessionmaker(bind=env.engine, class_=LostAckSession, autoflush=False, expire_on_commit=False),
    )
    yield env


def test_ack_loss_after_supplement_keeps_committed_charge(lost_ack, server):
    """结算补扣已提交但确认丢失：保留已入账，余额 -15，不再退款。"""
    set_paid(lost_ack, 5)
    lost_ack.provider.usage = {"prompt_tokens": 0, "completion_tokens": 166666}  # 实际 20
    LostAckSession.armed = True
    response = chat(lost_ack, model="paid-text")
    assert response.status_code == 200, response.text
    assert paid(lost_ack) == -15
    assert rows(lost_ack, "paid") == [("paid", None, "consume", -5), ("paid", None, "adjust", -15)]
    assert lost_ack.provider.calls == 1


def test_ack_loss_after_refund_keeps_committed_refund(lost_ack, server):
    """结算退款已提交但确认丢失：不能因为异常再退一次。"""
    set_paid(lost_ack, 100)
    lost_ack.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 实际 2
    LostAckSession.armed = True
    response = chat(lost_ack, model="paid-text")
    assert response.status_code == 200, response.text
    assert paid(lost_ack) == 98
    assert rows(lost_ack, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 3)]
    assert lost_ack.provider.calls == 1
