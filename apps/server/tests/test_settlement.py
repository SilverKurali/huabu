"""文本按 token 结算：定价快照、差额退款/补扣、未收差额诚实上报。

全部走真实路由 + 真实 worker + 临时库/临时素材，只有供应商是本地 mock。
"""

import threading
import uuid

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.models import Asset, Base, Canvas, CanvasNode, Ledger, Model, Project, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

TEXT = "【模拟文案】暮色四合，远山如黛。"


class UsageProvider:
    """可控制 usage / 内容 / 阻塞点的离线 provider。"""

    name = "usage-mock"

    def __init__(self, usage=None, text=TEXT, gate: threading.Event | None = None):
        self.usage = usage
        self.text = text
        self.gate = gate
        self.calls = 0

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        if self.gate is not None:
            assert self.gate.wait(timeout=20), "测试闸门未放行"
        return GenResult(status="succeeded", text=self.text, usage=self.usage)


def metered(credit_rate=20, cost_input=0.0, cost_output=1.0, margin=1.2, is_free=False):
    return Model(
        id="metered-text", provider="mock", display_name="按量文本", kind="text",
        credit_rate=credit_rate, cost_unit="per_1m_token",
        cost_input=cost_input, cost_output=cost_output, margin=margin, is_free=is_free,
    )


@pytest.fixture()
def env(client, auth_headers, session_factory, monkeypatch, tmp_path):
    provider = UsageProvider()
    import app.wallet as _freewallet
    from datetime import datetime as _clock_dt
    from zoneinfo import ZoneInfo as _clock_tz

    monkeypatch.setattr(_freewallet, "local_now",
                        lambda now=None: _clock_dt(2026, 10, 31, 9, 0, tzinfo=_clock_tz("Asia/Shanghai")))
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *_: (provider, None, ""))
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    monkeypatch.setattr("socket.create_connection", lambda *_a, **_k: pytest.fail("测试禁止联网"))
    project = client.post("/api/projects", json={"name": "结算"}, headers=auth_headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={"viewport": {}, "edges": [], "nodes": [
            {"id": "n1", "kind": "text", "title": "文本1", "x": 0, "y": 0, "status": "idle", "params": {}},
            {"id": "n2", "kind": "text", "title": "文本2", "x": 0, "y": 400, "status": "idle", "params": {}},
        ]},
        headers=auth_headers,
    )
    yield type("Env", (), dict(provider=provider, client=client, headers=auth_headers,
                               session_factory=session_factory, canvas_id=canvas["canvas_id"],
                               tmp_path=tmp_path,
                               engine=session_factory.kw["bind"]))()
    provider.gate = None


def seed(env, model, *, credits=100):
    with env.session_factory() as session:
        session.add(model)
        user = session.query(User).filter(User.account == "alice").one()
        user.credits = credits
        session.commit()
        return user.id


def credits(env) -> int:
    with env.session_factory() as session:
        return session.scalar(select(User.credits).where(User.account == "alice"))


def ledger_rows(env) -> list[tuple[str, int]]:
    """只列付费钱包流水（免费额度另有日期桶）。"""
    with env.session_factory() as session:
        return [(row.kind, row.amount) for row in
                session.scalars(select(Ledger).where(Ledger.wallet == "paid")
                                .order_by(Ledger.created_at, Ledger.id))]


def task_of(env, task_id) -> dict:
    response = env.client.get(f"/api/tasks/{task_id}", headers=env.headers)
    assert response.status_code == 200, response.text
    return response.json()


def submit(env, node="n1", model_id="metered-text", prompt="写一句话", expect=200):
    response = env.client.post(f"/api/nodes/{node}/generate", headers=env.headers,
                               json={"model_id": model_id, "prompt": prompt})
    assert response.status_code == expect, response.text
    return response


def fetch_asset(env, asset_id) -> bytes:
    response = env.client.get(f"/api/assets/{asset_id}", headers=env.headers)
    assert response.status_code == 200, response.text
    return response.content


# ---------- 1. 差额退款 / 相等 / 补扣 ----------


def test_lower_usage_refunds_the_difference(env):
    """8334 tokens → 实际 2 积分，预扣 20，退 18。"""
    seed(env, metered(credit_rate=20))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    task = task_of(env, submit(env).json()["task_id"])

    assert task["status"] == "succeeded"
    assert task["credit_cost"] == 2
    assert credits(env) == 98
    assert ledger_rows(env) == [("consume", -20), ("refund", 18)]
    assert task["billing"]["settlement"] == "refunded"
    assert task["billing"]["prepaid"] == 20
    assert task["billing"]["actual"] == 2
    assert task["billing"]["charged"] == 2
    assert task["billing"]["uncollected"] == 0
    assert fetch_asset(env, task["asset_id"]).decode("utf-8") == TEXT


def test_equal_usage_creates_no_extra_entry(env):
    """166666 tokens → 恰好 20 积分：不产生任何额外流水。"""
    seed(env, metered(credit_rate=20))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 166666}
    task = task_of(env, submit(env).json()["task_id"])

    assert task["credit_cost"] == 20
    assert credits(env) == 80
    assert ledger_rows(env) == [("consume", -20)]
    assert task["billing"]["settlement"] == "settled"


def test_higher_usage_charges_the_full_difference(env):
    """实际 30、预扣 5、余额充足：补扣 25，最终 30 全部收上。"""
    seed(env, metered(credit_rate=5), credits=100)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 250000}  # 30 积分
    task = task_of(env, submit(env).json()["task_id"])

    assert task["credit_cost"] == 30
    assert credits(env) == 70
    assert ledger_rows(env) == [("consume", -5), ("adjust", -25)]
    assert task["billing"]["settlement"] == "charged_extra"
    assert task["billing"]["charged"] == 30
    assert task["billing"]["uncollected"] == 0


def test_unpayable_difference_is_charged_in_full_into_debt(env):
    """（新规则）余额只够预扣：差额仍然全额扣下，余额转负，输出照常保留。"""
    seed(env, metered(credit_rate=5), credits=6)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 250000}  # 实际 30
    payload = submit(env).json()
    task = task_of(env, payload["task_id"])

    assert task["status"] == "succeeded"
    assert task["credit_cost"] == 30                # 实际全额，不再是"只收到预扣"
    assert credits(env) == -24                      # 6 - 5 - 25
    assert ledger_rows(env) == [("consume", -5), ("adjust", -25)]
    billing = task["billing"]
    assert billing["settlement"] == "charged_extra"
    assert (billing["actual"], billing["charged"], billing["uncollected"]) == (30, 30, 0)
    assert "欠 24" in billing["warning"]
    assert fetch_asset(env, task["asset_id"]).decode("utf-8") == TEXT
    with env.session_factory() as session:
        assert session.query(Asset).count() == 1


def test_zero_remaining_balance_still_charges_full_and_keeps_asset(env):
    """独立复核复现的那条（预扣 5、余额剩 0、实际 100），按新规则应全额扣成 -95。

    修复前：worker 会 rollback 掉刚 flush 的 Asset，却照旧写 succeeded + credit_cost=100，
    形成"成功但素材不存在、账上只扣 5"的假账。现在两条都要对：
    账记全额（-95）、产物真实存在可读。
    """
    seed(env, metered(credit_rate=5), credits=5)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 833333}  # 实际 100
    payload = submit(env).json()
    task = task_of(env, payload["task_id"])

    assert task["status"] == "succeeded"
    assert credits(env) == -95
    assert task["credit_cost"] == 100
    assert ledger_rows(env) == [("consume", -5), ("adjust", -95)]
    billing = task["billing"]
    assert billing["settlement"] == "charged_extra"
    assert (billing["actual"], billing["charged"], billing["uncollected"]) == (100, 100, 0)
    assert billing["warning"] and "欠 95" in billing["warning"]
    assert fetch_asset(env, task["asset_id"]).decode("utf-8") == TEXT
    with env.session_factory() as session:
        asset = session.scalar(select(Asset))
        assert asset is not None
        assert session.get(Task, __import__("uuid").UUID(payload["task_id"])).asset_id == asset.id


def test_canvas_read_exposes_billing_for_reload(env):
    """回读画布时也要带上服务端的结算摘要（客户端不能自己塞这个字段）。"""
    seed(env, metered(credit_rate=5), credits=5)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 833333}  # 实际 100
    submit(env)

    state = env.client.get(f"/api/canvases/{env.canvas_id}", headers=env.headers).json()
    node = {n["id"]: n for n in state["nodes"]}["n1"]
    assert node["billing"]["settlement"] == "charged_extra"
    assert node["billing"]["charged"] == 100
    assert node["billing"]["uncollected"] == 0
    assert node["billing"]["warning"]

    # 客户端保存画布时夹带 billing 也不会进服务端（只读字段只来自任务）
    saved = env.client.put(
        f"/api/canvases/{env.canvas_id}",
        json={"viewport": {}, "edges": [], "nodes": [
            {"id": "n1", "kind": "text", "title": "文本1", "x": 0, "y": 0, "status": "succeeded",
             "params": {"prompt": "x", "billing": {"settlement": "settled", "uncollected": 0}},
             "billing": {"settlement": "settled", "uncollected": 0}},
        ]},
        headers=env.headers,
    )
    assert saved.status_code == 200
    node = {n["id"]: n for n in saved.json()["nodes"]}["n1"]
    assert node["billing"]["settlement"] == "charged_extra"
    assert node["billing"]["charged"] == 100


# ---------- 2. 免费 / 固定价 / usage 边界 ----------


def test_free_model_charges_free_points_only(env):
    """免费通道按次扣免费积分（默认 1），付费钱包一分不动。"""
    seed(env, metered(credit_rate=0, is_free=True))
    env.provider.usage = {"prompt_tokens": 1000, "completion_tokens": 1000}
    task = task_of(env, submit(env).json()["task_id"])

    assert task["credit_cost"] == 1                 # 本次免费积分
    assert task["wallet"] == "free"
    assert credits(env) == 100                      # 付费钱包未变
    assert ledger_rows(env) == []                   # 付费流水为空
    assert task["billing"]["settlement"] == "free"
    assert task["billing"]["charged"] == 1


# ---------- 免费额度耗尽 → 付费钱包 0.5 倍兜底 ----------


def drain_free(env) -> None:
    """把当日免费桶清零：先记一笔 -daily_grant，generate 里的发放会补回 +grant → 余额 0。"""
    from app import wallet as freewallet

    with env.session_factory() as session:
        user = session.query(User).filter(User.account == "alice").one()
        day = freewallet.active_day()
        assert day is not None
        session.add(
            Ledger(
                user_id=user.id,
                kind="free_consume",
                amount=-freewallet.daily_grant(),
                balance_after=0,
                ref_type="test",
                ref_id="drain",
                wallet="free",
                bucket=day.isoformat(),
            )
        )
        session.commit()


def test_free_fallback_charges_paid_at_half_rate(env):
    """免费额度用尽：改用付费钱包，单价 = 原免费单价 × 0.5（2 → 1）。"""
    model = metered(credit_rate=0, is_free=True)
    model.free_credit_rate = 2
    seed(env, model, credits=100)
    drain_free(env)
    env.provider.usage = {"prompt_tokens": 1000, "completion_tokens": 1000}

    body = submit(env).json()
    assert body["wallet"] == "paid"
    assert body["credit_cost"] == 1                 # ceil(2 × 0.5)
    assert body["credits_left"] == 99

    task = task_of(env, body["task_id"])
    assert task["wallet"] == "paid"
    assert task["credit_cost"] == 1
    assert task["billing"]["settlement"] == "free_paid_fallback"
    assert task["billing"]["charged"] == 1
    assert credits(env) == 99
    assert ledger_rows(env) == [("consume", -1)]


def test_free_fallback_insufficient_paid_is_explicit(env):
    """免费用尽且付费不够：402 明说兜底单价来自 0.5 倍。"""
    model = metered(credit_rate=0, is_free=True)
    model.free_credit_rate = 2
    seed(env, model, credits=0)
    drain_free(env)

    response = submit(env, expect=402)
    assert response.json()["code"] == "insufficient_credits"
    assert "0.5" in response.json()["message"]
    assert credits(env) == 0


def test_free_fallback_rejected_when_in_debt(env):
    """欠款用户不能走付费兜底（与付费通道一致：account_in_debt）。"""
    model = metered(credit_rate=0, is_free=True)
    seed(env, model, credits=-5)
    drain_free(env)

    response = submit(env, expect=402)
    assert response.json()["code"] == "account_in_debt"


def test_free_fallback_refund_goes_to_paid_wallet(env):
    """兜底任务（wallet=paid）的退款进付费钱包，不会退成免费额度。"""
    from app import worker

    model = metered(credit_rate=0, is_free=True)
    model.free_credit_rate = 2
    seed(env, model, credits=100)
    drain_free(env)
    body = submit(env).json()
    assert body["wallet"] == "paid" and credits(env) == 99

    with env.session_factory() as session:
        task = session.get(Task, uuid.UUID(body["task_id"]))
        worker.refund_task(session, task, 1)
        session.commit()

    assert credits(env) == 100



def test_fixed_price_text_model_ignores_usage(env):
    fixed = Model(id="fixed-text", provider="mock", display_name="固定价文本", kind="text",
                  credit_rate=7, cost_unit="per_image", cost_input=0.0, cost_output=0.0)
    seed(env, fixed)
    env.provider.usage = {"prompt_tokens": 5000, "completion_tokens": 5000}
    task = task_of(env, submit(env, model_id="fixed-text").json()["task_id"])

    assert task["credit_cost"] == 7
    assert credits(env) == 93
    assert ledger_rows(env) == [("consume", -7)]
    assert task["billing"]["settlement"] == "fixed"


def test_missing_usage_keeps_prepaid_and_says_settlement_unavailable(env):
    seed(env, metered(credit_rate=20))
    env.provider.usage = None
    task = task_of(env, submit(env).json()["task_id"])

    assert task["credit_cost"] == 20
    assert credits(env) == 80
    assert ledger_rows(env) == [("consume", -20)]
    billing = task["billing"]
    assert billing["settlement"] == "usage_unavailable"
    assert billing["actual"] is None
    assert billing["warning"]


def test_explicit_zero_usage_is_valid_not_unavailable(env):
    seed(env, metered(credit_rate=20))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 0}
    task = task_of(env, submit(env).json()["task_id"])

    # 与既有 search_credits 一致：0 token 也落在最低 1 积分
    assert task["billing"]["settlement"] == "refunded"
    assert task["billing"]["actual"] == 1
    assert task["credit_cost"] == 1
    assert credits(env) == 99
    with env.session_factory() as session:
        row = session.scalar(select(Task))
        assert (row.prompt_tokens, row.completion_tokens) == (0, 0)


def test_decimal_rounding_boundaries(env):
    """向上取整用精确十进制：刚好过整数一点必须进一位，不能被浮点噪声抹掉。"""
    from app.settlement import Usage, price_from_snapshot, snapshot_decimals

    snap = {"version": 1, "mode": "metered", "credit_cny": 0.01, "margin": 1.2,
            "cost_input": 0.0, "cost_output": 1.0, "is_free": False, "prepaid": 20}
    assert snapshot_decimals(snap) is not None
    assert price_from_snapshot(snap, Usage(0, 8333)) == 1       # 0.99996 → 1
    assert price_from_snapshot(snap, Usage(0, 8334)) == 2       # 1.00008 → 2
    assert price_from_snapshot(snap, Usage(0, 250000)) == 30    # 恰好 30
    assert price_from_snapshot(snap, Usage(0, 166666)) == 20    # 19.99992 → 20
    # 有效零用量：沿用既有最低 1 积分规则
    assert price_from_snapshot(snap, Usage(0, 0)) == 1

    # 真实金额刚好比整数多一点（12.000000001）：必须进到 13
    tiny = {**snap, "margin": 1.2000000001}
    assert price_from_snapshot(tiny, Usage(0, 100000)) == 13
    # 快照缺字段 → 不能结算（返回 None，调用方回退到保守路径）
    assert snapshot_decimals({**snap, "credit_cny": None}) is None
    assert snapshot_decimals({**snap, "credit_cny": 0}) is None
    assert snapshot_decimals({k: v for k, v in snap.items() if k != "margin"}) is None


def test_incomplete_snapshot_falls_back_without_live_pricing(env):
    """快照字段被写坏时：按预扣结算，且绝不读实时设置/模型价补算。"""
    from app.worker import run_generation_task
    from sqlalchemy import update
    import json

    user_id = seed(env, metered(credit_rate=20), credits=100)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    with env.session_factory() as session:
        canvas_id = session.scalar(select(Canvas.id))
        task = Task(node_id="n1", canvas_id=canvas_id, user_id=user_id, model_id="metered-text",
                    provider="mock", status="pending", credit_cost=20,
                    params_json=json.dumps({"prompt": "x", "billing": {
                        "version": 1, "mode": "metered", "prepaid": 20, "is_free": False,
                        "cost_output": 1.0, "margin": 1.2}}))  # 缺 credit_cny / cost_input
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, user_id), 20, "task", str(task.id))
        session.commit()
        task_id = str(task.id)

    run_generation_task(task_id)
    task = task_of(env, task_id)
    assert task["status"] == "succeeded"
    assert task["billing"]["settlement"] == "legacy"
    assert task["credit_cost"] == 20
    assert credits(env) == 80


def test_alternate_usage_keys_are_supported(env):
    seed(env, metered(credit_rate=20))
    env.provider.usage = {"input_tokens": 0, "output_tokens": 8334}
    task = task_of(env, submit(env).json()["task_id"])
    assert task["billing"]["actual"] == 2
    assert task["billing"]["settlement"] == "refunded"


@pytest.mark.parametrize("usage", [
    {"prompt_tokens": -1, "completion_tokens": 10},
    {"prompt_tokens": 0, "completion_tokens": float("inf")},
    {"prompt_tokens": 0, "completion_tokens": float("nan")},
    {"prompt_tokens": "12", "completion_tokens": 10},
    {"prompt_tokens": True, "completion_tokens": 10},
    {"prompt_tokens": 0, "completion_tokens": 10 ** 12},
    {"prompt_tokens": 3},                       # 不完整
    {},                                          # 空 usage
])
def test_invalid_usage_is_rejected_safely(env, usage):
    seed(env, metered(credit_rate=20))
    env.provider.usage = usage
    task = task_of(env, submit(env).json()["task_id"])

    assert task["status"] == "succeeded"
    assert task["billing"]["settlement"] == "usage_unavailable"
    assert task["credit_cost"] == 20
    assert credits(env) == 80
    assert fetch_asset(env, task["asset_id"]).decode("utf-8") == TEXT


def test_free_model_with_stale_rate_never_charges_paid(env):
    """免费模型即便目录里残留非零 credit_rate，也只扣免费积分（付费余额 0 也能用）。"""
    seed(env, metered(credit_rate=9, is_free=True), credits=0)
    env.provider.usage = {"prompt_tokens": 10, "completion_tokens": 10}
    response = submit(env)
    task = task_of(env, response.json()["task_id"])

    assert response.json()["wallet"] == "free"
    assert response.json()["credit_cost"] == 1        # 免费每次 1 分
    assert task["status"] == "succeeded"
    assert task["credit_cost"] == 1
    assert credits(env) == 0                          # 付费钱包未被扣
    assert ledger_rows(env) == []
    assert task["billing"]["charged"] == 1


def test_provider_failure_reports_zero_net_charge(env):
    """失败任务已全额退回：credit_cost 必须是 0（净扣口径），而不是还挂着预扣。"""
    seed(env, metered(credit_rate=20), credits=100)
    env.provider.usage = None

    class Failing(UsageProvider):
        def generate_text(self, model, prompt, reference_images=None):
            self.calls += 1
            return GenResult(status="failed", error_code="mock_failure", error_message="模拟供应商失败")

    env.provider.__class__ = Failing
    task = task_of(env, submit(env).json()["task_id"])

    assert task["status"] == "failed"
    assert task["credit_cost"] == 0
    assert credits(env) == 100
    assert ledger_rows(env) == [("consume", -20), ("refund", 20)]
    assert task["billing"]["settlement"] == "failed_refunded"
    assert task["billing"]["charged"] == 0


def test_settlement_error_reports_zero_net_charge(env, monkeypatch):
    seed(env, metered(credit_rate=20), credits=100)

    def boom(*_a, **_k):
        raise RuntimeError("模拟结算炸了")

    monkeypatch.setattr("app.settlement.settle_task", boom)
    task = task_of(env, submit(env).json()["task_id"])
    assert task["status"] == "failed"
    assert task["credit_cost"] == 0
    assert credits(env) == 100
    assert ledger_rows(env) == [("consume", -20), ("refund", 20)]


def test_recovery_reports_zero_net_charge(env):
    from app.worker import recover_orphan_tasks

    user_id = seed(env, metered(credit_rate=20), credits=100)
    with env.session_factory() as session:
        canvas_id = session.scalar(select(Canvas.id))
        from datetime import datetime as _dt
        from datetime import timezone as _tz

        task = Task(node_id="n1", canvas_id=canvas_id, user_id=user_id, model_id="metered-text",
                    provider="mock", status="running", credit_cost=20, params_json='{"prompt": "x"}',
                    # 旧实现跑过的行必有 started_at；回收据此判定"不可安全重跑"
                    started_at=_dt.now(_tz.utc))
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, user_id), 20, "task", str(task.id))
        session.commit()
        task_id = str(task.id)

    assert recover_orphan_tasks() == 1
    task = task_of(env, task_id)
    assert task["status"] == "failed"
    assert task["credit_cost"] == 0
    assert credits(env) == 100
    assert ledger_rows(env) == [("consume", -20), ("refund", 20)]


def test_replay_keeps_original_settlement_and_never_recharges(env):
    """重复结算同一任务：原样返回，绝不重算价格，也绝不重复补扣（哪怕余额后来变了）。"""
    from app import settlement
    from app.worker import run_generation_task

    user_id = seed(env, metered(credit_rate=5), credits=5)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 833333}  # 实际 100
    payload = submit(env).json()
    first = task_of(env, payload["task_id"])
    assert first["billing"]["settlement"] == "charged_extra"
    assert first["billing"]["charged"] == 100
    assert credits(env) == -95

    # 用户后来充值了，也不能自动追缴；重放结算必须原样返回
    with env.session_factory() as session:
        session.query(User).filter(User.id == user_id).one().credits = 500
        session.commit()
    run_generation_task(payload["task_id"])          # 非 pending，worker 直接返回
    with env.session_factory() as session:
        task = session.get(Task, __import__("uuid").UUID(payload["task_id"]))
        replay = settlement.settle_task(session, task, usage={"prompt_tokens": 0, "completion_tokens": 833333})
        session.commit()

    assert replay["settlement"] == "charged_extra"
    assert replay["uncollected"] == 0
    assert replay["charged"] == 100
    assert credits(env) == 500                        # 充值后不会被重放再扣一次
    assert ledger_rows(env) == [("consume", -5), ("adjust", -95)]


def test_queued_before_worker_price_change_uses_snapshot(env, monkeypatch):
    """提交后、worker 跑之前改模型价：仍按提交时的快照结算。

    （不是"在 provider 里阻塞"——那样旧代码可能因为 ORM 缓存了 Model 对象而侥幸通过。）
    """
    from app.worker import run_generation_task

    seed(env, metered(credit_rate=20, cost_output=1.0))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 快照下应为 2

    dispatched: list[str] = []
    # 只拦截"派发"：证明 API 只入队、不执行（生产里 _dispatch 是空操作，worker 领走）
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: dispatched.append(task_id))
    payload = submit(env).json()
    assert dispatched == [payload["task_id"]]      # 只是"排队"，worker 没跑
    with env.session_factory() as session:
        model = session.scalar(select(Model).where(Model.id == "metered-text"))
        model.cost_output = 8000.0
        model.margin = 40.0
        model.credit_rate = 500
        session.commit()

    run_generation_task(payload["task_id"])        # 用真实 worker 执行结算
    task = task_of(env, payload["task_id"])
    assert task["status"] == "succeeded"
    assert task["billing"]["actual"] == 2          # 冻结价，不是改价后的 8000+
    assert task["credit_cost"] == 2
    assert credits(env) == 98


def test_looking_at_live_model_price_would_have_changed_the_result(env):
    """对照用例：同一用量在"新价"下会是 519 积分，证明上面的 2 只可能来自快照。"""
    from app.settlement import Usage, billing_snapshot, price_from_snapshot

    seed(env, metered(credit_rate=20, cost_output=1.0))
    with env.session_factory() as session:
        model = session.scalar(select(Model).where(Model.id == "metered-text"))
        frozen = billing_snapshot(model)
        model.cost_output = 8000.0
        model.margin = 40.0
        session.commit()
        live = billing_snapshot(model)
    usage = Usage(0, 8334)
    assert price_from_snapshot(frozen, usage) == 2
    assert price_from_snapshot(live, usage) > 400


def test_non_dict_params_do_not_break_task_or_canvas_reads(env):
    """params_json 里是合法 JSON 但不是对象（[] / null）时，读取要保守降级而不是 500。"""
    from app.worker import run_generation_task
    import json as _json

    user_id = seed(env, metered(credit_rate=20), credits=100)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    with env.session_factory() as session:
        canvas_id = session.scalar(select(Canvas.id))
        task = Task(node_id="n1", canvas_id=canvas_id, user_id=user_id, model_id="metered-text",
                    provider="mock", status="pending", credit_cost=20, params_json="[]")
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, user_id), 20, "task", str(task.id))
        session.commit()
        task_id = str(task.id)

    run_generation_task(task_id)                   # 不能因为 params 是 [] 崩掉
    task = task_of(env, task_id)                   # 任务读取不能 500
    assert task["status"] == "succeeded"
    assert task["billing"]["settlement"] == "legacy"     # 没有快照 → 保守按预扣
    assert task["credit_cost"] == 20

    with env.session_factory() as session:
        node = session.get(CanvasNode, "n1")
        node.params_json = "null"
        session.commit()
    state = env.client.get(f"/api/canvases/{env.canvas_id}", headers=env.headers)
    assert state.status_code == 200
    node = {n["id"]: n for n in state.json()["nodes"]}["n1"]
    assert [v["asset_id"] for v in node["params"]["result_versions"]] == [task["asset_id"]]
    assert node["params"]["selected_asset_id"] == task["asset_id"]


# ---------- 3. 快照不可被后续改价/客户端注入影响 ----------


@pytest.mark.real_queue
def test_pricing_change_during_generation_does_not_change_snapshot(env):
    """供应商调用**进行中**改模型价：仍按提交时的快照结算。

    执行形状（队列化之后）：POST 只入队（``real_queue`` 不让测试夹具内联执行），
    再由一个线程显式跑 worker 并卡在供应商调用里，主线程此时改价。
    这样"改动发生在调用中途"依然被证明，而不再依赖"Web 请求线程自己执行任务"
    那个已经不存在的形状。
    """
    from app.worker import run_generation_task

    seed(env, metered(credit_rate=20, cost_output=1.0))
    gate = threading.Event()
    env.provider.gate = gate
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 按快照应为 2

    response = env.client.post(
        "/api/nodes/n1/generate", headers=env.headers,
        json={"model_id": "metered-text", "prompt": "写一句"},
    )
    assert response.status_code == 200, response.text
    body = response.json()

    done: dict = {}

    def run():
        run_generation_task(body["task_id"])
        done["finished"] = True

    thread = threading.Thread(target=run)
    thread.start()
    try:
        # 等 worker 真的进入供应商调用（calls 在阻塞之前自增）
        for _ in range(500):
            if env.provider.calls:
                break
            threading.Event().wait(0.02)
        with env.session_factory() as session:
            model = session.scalar(select(Model).where(Model.id == "metered-text"))
            model.cost_output = 5000.0
            model.margin = 50.0
            model.credit_rate = 999
            session.commit()
    finally:
        gate.set()
        thread.join(timeout=30)

    assert done.get("finished")
    task = task_of(env, body["task_id"])
    assert task["credit_cost"] == 2          # 按提交时的快照，而不是完成时的模型价
    assert task["billing"]["actual"] == 2
    assert credits(env) == 98


def test_client_cannot_inject_billing_through_node_params(env):
    """节点 params 是客户端可写的，但计费快照只能由服务端写进任务。"""
    seed(env, metered(credit_rate=20))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    env.client.put(
        f"/api/canvases/{env.canvas_id}",
        json={"viewport": {}, "edges": [], "nodes": [
            {"id": "n1", "kind": "text", "title": "文本1", "x": 0, "y": 0, "status": "idle",
             "params": {"prompt": "", "billing": {"prepaid": 0, "actual": 0, "settlement": "settled"}}},
        ]},
        headers=env.headers,
    )
    task = task_of(env, submit(env).json()["task_id"])
    assert task["billing"]["prepaid"] == 20
    assert task["billing"]["actual"] == 2
    assert credits(env) == 98


def test_legacy_task_without_snapshot_retains_prepaid(env):
    """升级前提交的任务没有快照：保留预扣并明确标记 legacy，不臆造冻结价格。"""
    from app.worker import run_generation_task

    user_id = seed(env, metered(credit_rate=20))
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    with env.session_factory() as session:
        canvas_id = session.scalar(select(Canvas.id))
        task = Task(node_id="n1", canvas_id=canvas_id, user_id=user_id, model_id="metered-text",
                    provider="mock", status="pending", credit_cost=20,
                    params_json='{"prompt": "旧任务", "size": "1024x1024"}')
        session.add(task)
        session.flush()
        from app.ledger import consume

        consume(session, session.get(User, user_id), 20, "task", str(task.id))
        session.commit()
        task_id = str(task.id)

    run_generation_task(task_id)
    task = task_of(env, task_id)
    assert task["status"] == "succeeded"
    assert task["credit_cost"] == 20
    assert credits(env) == 80
    assert ledger_rows(env) == [("consume", -20)]
    assert task["billing"]["settlement"] == "legacy"
    assert task["billing"]["actual"] is None


# ---------- 4. 意外错误不伪装成"已付清" ----------


class LostAckSession(Session):
    """故障注入：commit 真的提交了，但随后抛一次异常（丢失提交确认）。"""

    raised = False

    def commit(self):  # type: ignore[override]
        dirty_succeeded = any(
            isinstance(obj, Task) and obj in self.dirty and obj.status == "succeeded"
            for obj in list(self.dirty) + list(self.new)
        )
        super().commit()
        if dirty_succeeded and not LostAckSession.raised:
            LostAckSession.raised = True
            raise RuntimeError("模拟提交确认丢失：数据已落库但客户端收到异常")


def test_lost_commit_ack_keeps_committed_success(env, monkeypatch):
    """提交已落地但确认丢失：不能把成功的任务改写成失败，也不能再退一次款。"""
    from sqlalchemy.orm import Session, sessionmaker

    seed(env, metered(credit_rate=10), credits=20)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 实际 2
    LostAckSession.raised = False
    monkeypatch.setattr(
        "app.worker.SessionLocal",
        sessionmaker(bind=env.engine, class_=LostAckSession, autoflush=False, expire_on_commit=False),
    )

    task = task_of(env, submit(env).json()["task_id"])

    assert task["status"] == "succeeded"       # 库里确实是成功，不能被覆盖成 failed
    assert task["credit_cost"] == 2            # 净扣仍按已提交的结算
    assert task["billing"]["settlement"] == "refunded"
    assert credits(env) == 18
    assert ledger_rows(env) == [("consume", -10), ("refund", 8)]
    # 已提交的产物必须保留：既在库里，也在盘上
    assert fetch_asset(env, task["asset_id"]).decode("utf-8") == TEXT
    with env.session_factory() as session:
        assert session.query(Asset).count() == 1
    files = list((env.tmp_path / "assets").glob("*")) if hasattr(env, "tmp_path") else []
    assert len(files) == 1
    assert env.provider.calls == 1             # 不重试供应商


def test_cleanup_error_does_not_mask_original_failure(env, monkeypatch):
    """清理残留产物失败时，原始失败与退款照常，不能被清理异常顶掉。"""
    from pathlib import Path

    seed(env, metered(credit_rate=20), credits=100)

    def boom(*_a, **_k):
        raise RuntimeError("模拟结算写库失败")

    monkeypatch.setattr("app.settlement.settle_task", boom)
    monkeypatch.setattr(Path, "unlink", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("清理失败")))

    task = task_of(env, submit(env).json()["task_id"])
    assert task["status"] == "failed"
    assert task["credit_cost"] == 0
    assert credits(env) == 100
    assert ledger_rows(env) == [("consume", -20), ("refund", 20)]


def test_settlement_error_fails_task_without_dangling_asset(env, monkeypatch):
    seed(env, metered(credit_rate=20))

    def boom(*_args, **_kwargs):
        raise RuntimeError("模拟结算写库失败")

    monkeypatch.setattr("app.settlement.settle_task", boom)
    task = task_of(env, submit(env).json()["task_id"])

    assert task["status"] == "failed"
    assert task["asset_id"] is None
    assert "settlement_error" in (task["error_code"] or "")
    assert credits(env) == 100                     # 预扣已退回，且只退一次
    assert ledger_rows(env) == [("consume", -20), ("refund", 20)]
    with env.session_factory() as session:
        assert session.query(Asset).count() == 0
    # 已回滚、没有任何素材引用：盘上不能留孤儿文件
    assert list((env.tmp_path / "assets").glob("*")) == []


# ---------- 5. 并发结算不超支、不丢产物 ----------


def test_concurrent_text_settlements_share_limited_balance(tmp_path, monkeypatch):
    """两个文本任务同时补扣：余额只够一个时，另一个如实记未收取，产物都在。"""
    db_path = tmp_path / "settle.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False, "timeout": 15})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    monkeypatch.setattr("socket.create_connection", lambda *_a, **_k: pytest.fail("测试禁止联网"))

    gate = threading.Event()
    provider = UsageProvider(usage={"prompt_tokens": 0, "completion_tokens": 250000}, gate=gate)
    monkeypatch.setattr("app.worker.self_provider", lambda *_: (provider, None, ""))

    with factory() as session:
        user = User(account="alice", password_hash=hash_password("secret123"), credits=40)
        session.add(user)
        session.flush()
        session.add(Model(id="metered-text", provider="mock", display_name="按量文本", kind="text",
                          credit_rate=5, cost_unit="per_1m_token", cost_output=1.0, margin=1.2))
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="画布 1")
        session.add(canvas)
        session.flush()
        for node_id in ("n1", "n2"):
            session.add(CanvasNode(id=node_id, canvas_id=canvas.id, kind="text", title=node_id, status="idle"))
        session.commit()
        user_id = user.id
    headers = {"Authorization": f"Bearer {create_token(str(user_id))}"}

    from app.main import app as fastapi_app
    from fastapi.testclient import TestClient

    with TestClient(fastapi_app) as client:
        results = {}
        threads = []
        for node_id in ("n1", "n2"):
            def run(n=node_id):
                results[n] = client.post(f"/api/nodes/{n}/generate", headers=headers,
                                         json={"model_id": "metered-text", "prompt": "写一句"})
            thread = threading.Thread(target=run)
            thread.start()
            threads.append(thread)
        # 两个任务都已提交（预扣各 5），放行供应商
        for _ in range(200):
            with factory() as session:
                if session.scalar(select(func.count()).select_from(Task)) == 2:
                    break
            threading.Event().wait(0.02)
        gate.set()
        for thread in threads:
            thread.join(timeout=30)

        tasks = []
        for node_id, response in results.items():
            assert response.status_code == 200, response.text
            tasks.append(task_of(type("E", (), {"client": client, "headers": headers})(), response.json()["task_id"]))

    with factory() as session:
        balance = session.scalar(select(User.credits))
        kinds = [row.kind for row in session.scalars(select(Ledger))]
        assets = session.query(Asset).count()

    # 预扣 5+5 后剩 30；每个任务补 25 全额入账 → 余额 -20（新规则：允许欠款）
    assert sorted(t["billing"]["settlement"] for t in tasks) == ["charged_extra", "charged_extra"]
    assert balance == -20
    assert kinds.count("consume") == 2
    assert kinds.count("adjust") == 2
    assert assets == 2
    assert {t["credit_cost"] for t in tasks} == {30}
    for task in tasks:
        assert task["status"] == "succeeded"
