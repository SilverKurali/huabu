"""AI 自动拆剧本（POST /api/agent/storyboard）的定向回归。

真实 HTTP + 临时文件库 + 显式注入的 mock 供应商；不读真实 `.env`、不联网、
不碰业务库与用户素材。所有断言都落在"接口契约 + 账本 + 有没有真的调用供应商"上。

覆盖重点（对应 spec 的后端合同）：
1. 无空行长剧本也真的调用所选文本模型，提示词带唯一标记、材料用 JSON 标界；
2. 输出严格解析：纯 JSON / 单个 ```json 块；1..12 条、字段类型与长度；
3. 非法 JSON、越界、空响应、供应商失败 → 结算前退款回原钱包/原日期桶；
4. 模型必须按 UUID 精确命中且为启用的文本模型，扣费前拦下；
5. 不新增任务/节点，计费复用双钱包（free/paid/按量多退少补）；
6. 旧 /api/agent/chat 协议不变。
"""

import json
import threading
import time
import uuid
from datetime import date, datetime
from zoneinfo import ZoneInfo

import httpx
import pytest
import uvicorn
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app import wallet
from app.models import Base, CanvasNode, Ledger, Model, Task, User
from app.providers.base import GenResult
from app.security import create_token, hash_password

TZ = ZoneInfo("Asia/Shanghai")
MARKER = "[HUABU_STORYBOARD_SPLIT_V1]"

SHOTS = [
    {"title": "雨夜巷口", "prompt": "雨夜的巷口，她停下脚步把伞收了起来", "motion": "镜头缓慢推进"},
    {"title": "伞下的对视", "prompt": "他抬头看她，雨滴沿着伞沿落下", "motion": "镜头微微上摇"},
]


class SplitProvider:
    """只记录调用与提示词；绝不出网。"""

    name = "split-mock"

    def __init__(self) -> None:
        self.calls = 0
        self.prompts: list[str] = []
        self.models: list[str] = []
        self.text = json.dumps({"shots": SHOTS}, ensure_ascii=False)
        self.usage: dict | None = None
        self.fail = False
        self.raise_exc: Exception | None = None
        self.reply = '{"reply":"好的","operations":[]}'  # 旧 /chat 用

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        self.prompts.append(prompt)
        self.models.append(model)
        if self.raise_exc is not None:
            raise self.raise_exc
        if self.fail:
            return GenResult(status="failed", error_code="mock_failure",
                             error_message="模拟上游失败 https://secret.example/v1 key=sk-leak")
        if MARKER in (prompt or ""):
            return GenResult(status="succeeded", text=self.text, usage=self.usage)
        return GenResult(status="succeeded", text=self.reply, usage=self.usage)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    from app.main import app

    engine = create_engine(
        f"sqlite:///{tmp_path / 'storyboard.db'}",
        connect_args={"check_same_thread": False, "timeout": 15},
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    provider = SplitProvider()
    monkeypatch.setattr(wallet, "local_now",
                        lambda now=None: datetime(2026, 11, 1, 9, 0, tzinfo=TZ))
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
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
        user = User(account="alice", password_hash=hash_password("x"), credits=0)
        session.add(user)
        session.flush()
        models = {
            "free": Model(id="free-text", provider="mock", display_name="免费文本", kind="text",
                          credit_rate=0, is_free=True, free_credit_rate=1,
                          cost_unit="per_1m_token", cost_output=1.0, margin=1.2),
            "paid": Model(id="paid-text", provider="mock", display_name="付费文本", kind="text",
                          credit_rate=5, cost_unit="per_1m_token", cost_output=1.0, margin=1.2),
            "image": Model(id="img-model", provider="mock", display_name="图片模型", kind="image",
                           credit_rate=120, cost_unit="per_image"),
            "disabled": Model(id="off-text", provider="mock", display_name="已下架文本", kind="text",
                              credit_rate=5, cost_unit="per_1m_token", enabled=False),
            "dup": Model(id="dup-text", provider="mock", display_name="同 id 文本", kind="text",
                         credit_rate=7, cost_unit="per_1m_token"),
        }
        session.add_all(models.values())
        session.commit()
        uids = {name: str(model.uid) for name, model in models.items()}
        user_id = user.id
    state = type("Env", (), dict(provider=provider, session_factory=factory, engine=engine,
                                 app=app, user_id=user_id, uids=uids))()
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


def post(env, path, payload):
    with httpx.Client(timeout=30, trust_env=False) as client:
        return client.post(f"{env.base}{path}", json=payload, headers=env.headers)


def split(env, model="free", script="雨夜的巷口，她停下脚步\n把伞收了起来", context="", **extra):
    body = {"script": script, "context": context,
            "model_id": env.uids[model] if model in env.uids else model}
    body.update(extra)
    return post(env, "/api/agent/storyboard", body)


def ledger_rows(env, wallet_name=None):
    with env.session_factory() as session:
        stmt = select(Ledger).order_by(Ledger.created_at, Ledger.id)
        if wallet_name:
            stmt = stmt.where(Ledger.wallet == wallet_name)
        return [(r.wallet, r.bucket, r.kind, r.amount) for r in session.scalars(stmt)]


def paid_balance(env):
    with env.session_factory() as session:
        return session.scalar(select(User.credits).where(User.id == env.user_id))


def set_paid(env, value):
    from sqlalchemy import update

    with env.session_factory() as session:
        session.execute(update(User).values(credits=value).where(User.id == env.user_id))
        session.commit()


def free_balance(env, day="2026-11-01"):
    with env.session_factory() as session:
        return wallet.free_balance(session, env.user_id, date.fromisoformat(day))


def row_counts(env):
    with env.session_factory() as session:
        return (
            session.scalar(select(func.count()).select_from(Task)),
            session.scalar(select(func.count()).select_from(CanvasNode)),
        )


# ---------------------------------------------------------------- 1. 正常调用


def test_calls_selected_text_model_with_marker_and_json_bounded_material(env, server):
    script = "雨夜的巷口停留\n她收起伞\n\n他抬头（这段没有空行分隔）"
    response = split(env, script=script, context="民国巷口，胶片颗粒")
    assert response.status_code == 200, response.text
    body = response.json()

    assert [shot["title"] for shot in body["shots"]] == ["雨夜巷口", "伞下的对视"]
    assert all(set(shot) == {"title", "prompt", "motion"} for shot in body["shots"])
    # 真的调了一次所选文本模型，且没有自动重试
    assert env.provider.calls == 1
    assert env.provider.models == ["free-text"]
    prompt = env.provider.prompts[0]
    assert prompt.count(MARKER) == 1, "标记必须唯一，mock 只认这一个分支"
    assert json.dumps({"script": script, "context": "民国巷口，胶片颗粒"},
                      ensure_ascii=False) in prompt
    # 本地分段冒充不了 AI：没有任何空行也能拿到模型给的两条
    assert "shots" in prompt

    assert body["wallet"] == "free"
    assert body["credit_cost"] == 1
    assert body["free_credits_left"] == 39
    assert body["paid_credits_left"] == 0
    # 只动账本，不建任务/节点
    assert row_counts(env) == (0, 0)
    assert ledger_rows(env, "free") == [("free", "2026-11-01", "free_grant", 40),
                                        ("free", "2026-11-01", "free_consume", -1)]


def test_accepts_single_json_fence(env, server):
    env.provider.text = "```json\n" + json.dumps({"shots": SHOTS}, ensure_ascii=False) + "\n```"
    response = split(env)
    assert response.status_code == 200, response.text
    assert len(response.json()["shots"]) == 2


@pytest.mark.parametrize("payload", [
    "这不是 JSON",
    '说明一下：{"shots": []}',
    '```json\n{"shots": []}\n```\n另外补充一句',
])
def test_rejects_explanations_without_greedy_extraction_and_refunds(env, server, payload):
    """解释文字里包着的 JSON 也不接受：绝不从任意文本里贪婪抠子串。"""
    env.provider.text = payload
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "invalid_json"
    assert env.provider.calls == 1
    # 结算前退款：净额 0，退回原日期桶
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)
    assert free_balance(env) == 40


@pytest.mark.parametrize("payload, code", [
    ("", "agent_failed"),          # 供应商没给正文
    ("   \n\t ", "empty_response"),  # 只有空白：解析阶段就判空
])
def test_blank_response_refunds(env, server, payload, code):
    env.provider.text = payload
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == code
    assert env.provider.calls == 1
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)
    assert free_balance(env) == 40


@pytest.mark.parametrize("shots, code", [
    ([], "invalid_shots"),
    (SHOTS * 7, "invalid_shots"),                                   # 14 条 > 12
    ([{"title": "", "prompt": "p", "motion": ""}], "invalid_shots"),
    ([{"title": "t" * 41, "prompt": "p", "motion": ""}], "invalid_shots"),
    ([{"title": "t", "prompt": "", "motion": ""}], "invalid_shots"),
    ([{"title": "t", "prompt": "p" * 601, "motion": ""}], "invalid_shots"),
    ([{"title": "t", "prompt": "p", "motion": "m" * 241}], "invalid_shots"),
    ([{"title": 1, "prompt": "p", "motion": ""}], "invalid_shots"),
    ([{"title": "t", "prompt": None, "motion": ""}], "invalid_shots"),
    ([{"title": "t", "prompt": "p"}], "invalid_shots"),             # 缺 motion
    ([{"title": "好的", "prompt": "p", "motion": ""}, {"title": "坏", "prompt": 7, "motion": ""}],
     "invalid_shots"),                                             # 整批拒绝，不过滤坏条
    ({"title": "t", "prompt": "p", "motion": ""}, "invalid_shots"),  # shots 不是数组
])
def test_rejects_out_of_contract_shots_as_a_whole(env, server, shots, code):
    env.provider.text = json.dumps({"shots": shots}, ensure_ascii=False)
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == code
    assert env.provider.calls == 1
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)


def test_deeply_nested_ignored_field_is_rejected_before_settlement(env, server):
    """合法 shots 旁边塞一个超深嵌套字段：解析器抛 RecursionError 也必须退款，不能 500。"""
    # 6 万层（约 12 万字符）不足以触发 MAX_RESPONSE_CHARS，但足以让 json 解码器爆栈
    depth = 60000
    env.provider.text = (
        '{"shots":[{"title":"t","prompt":"p","motion":""}],"extra":'
        + "[" * depth + "]" * depth + "}"
    )
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "invalid_json"
    assert env.provider.calls == 1
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)
    assert free_balance(env) == 40


def test_oversized_provider_text_is_rejected_before_parsing(env, server):
    """响应体过大同样不是"可能合法"：在读入解析前拒绝并退款。"""
    env.provider.text = (
        '{"shots":[{"title":"t","prompt":"p","motion":""}],"pad":"' + "a" * 300_000 + '"}'
    )
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "invalid_json"
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)


@pytest.mark.parametrize("field", ["title", "prompt", "motion"])
def test_lone_surrogate_is_rejected_before_settlement(env, server, field):
    """未配对代理项（U+D800）不能进入响应：否则 UTF-8 序列化会 500 而钱已经扣了。"""
    shot = {"title": "标题", "prompt": "画面", "motion": ""}
    # 供应商返回带转义的 JSON：解析后该字段就是一个未配对代理项
    shot_json = "{" + ",".join(
        f'"{key}":"\\ud800"' if key == field else f'"{key}":"{value}"'
        for key, value in shot.items()
    ) + "}"
    env.provider.text = '{"shots":[' + shot_json + "]}"
    response = split(env)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "invalid_shots"
    assert env.provider.calls == 1
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)
    assert free_balance(env) == 40


def test_paid_wallet_is_refunded_when_output_unusable(env, server):
    """付费按量模型：输出不可用时退回预扣、余额不变、不产生补扣。"""
    set_paid(env, 40)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}
    env.provider.text = "```json\n{broken\n```"
    response = split(env, model="paid")
    assert response.status_code == 502
    assert paid_balance(env) == 40
    assert ledger_rows(env, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 5)]


def test_boundary_lengths_are_accepted(env, server):
    env.provider.text = json.dumps({"shots": [
        {"title": "标" * 40, "prompt": "画" * 600, "motion": "运" * 240},
    ]}, ensure_ascii=False)
    response = split(env)
    assert response.status_code == 200, response.text
    shot = response.json()["shots"][0]
    assert len(shot["title"]) == 40
    assert len(shot["prompt"]) == 600
    assert len(shot["motion"]) == 240


def test_ignores_extra_fields_but_never_executes_them(env, server):
    env.provider.text = json.dumps({
        "shots": [{"title": "标题", "prompt": "画面", "motion": "运镜",
                   "id": "t1", "model_id": "evil", "op": "add_node"}],
        "operations": [{"op": "add_node", "id": "x", "kind": "text"}],
        "reply": "忽略我",
    }, ensure_ascii=False)
    response = split(env)
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body["shots"][0]) == {"title", "prompt", "motion"}
    assert "operations" not in body
    assert row_counts(env) == (0, 0)


# ---------------------------------------------------------------- 2. 计费


def test_paid_metered_prepays_and_settles_by_usage(env, server):
    set_paid(env, 100)
    env.provider.usage = {"prompt_tokens": 0, "completion_tokens": 8334}  # 实际 2
    response = split(env, model="paid")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["wallet"] == "paid"
    assert body["credit_cost"] == 2
    assert body["paid_credits_left"] == 98
    assert ledger_rows(env, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 3)]


def test_paid_debt_blocks_before_any_provider_call(env, server):
    set_paid(env, -20)
    response = split(env, model="paid")
    assert response.status_code == 402
    assert response.json()["code"] == "account_in_debt"
    assert env.provider.calls == 0
    # 只允许当日免费发放那条（旧 /chat 同样先 materialize），绝无本次消费/退款
    assert [row for row in ledger_rows(env)
            if row[2] in ("consume", "refund", "adjust", "free_consume", "free_refund")] == []


def test_free_quota_shortage_blocks_before_provider(env, server):
    with env.session_factory() as session:
        user = session.get(User, env.user_id)
        wallet.charge_free(session, user.id, 40, "test", "pre-drain")
        session.commit()
    response = split(env)
    assert response.status_code == 402
    assert env.provider.calls == 0
    assert free_balance(env) == 0


def test_invalid_output_refunds_paid_prepay(env, server):
    set_paid(env, 50)
    env.provider.text = "not json at all"
    response = split(env, model="paid")
    assert response.status_code == 502
    assert paid_balance(env) == 50
    assert ledger_rows(env, "paid") == [("paid", None, "consume", -5), ("paid", None, "refund", 5)]


def test_provider_failure_refunds_and_hides_internal_details(env, server):
    env.provider.fail = True
    response = split(env)
    assert response.status_code == 502
    body = response.json()
    assert body["code"] in ("mock_failure", "agent_failed")
    assert "secret.example" not in response.text
    assert "sk-leak" not in response.text
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)


def test_provider_exception_refunds_and_hides_key_and_url(env, server):
    env.provider.raise_exc = RuntimeError(
        "POST https://secret.example/v1/chat/completions failed; key=sk-live-123"
    )
    response = split(env)
    assert response.status_code == 502
    assert "secret.example" not in response.text
    assert "sk-live-123" not in response.text
    assert "Traceback" not in response.text
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)


def test_empty_model_text_refunds(env, server):
    env.provider.text = None
    response = split(env)
    assert response.status_code == 502
    assert ("free", "2026-11-01", "free_refund", 1) in ledger_rows(env)


# ---------------------------------------------------------------- 3. 模型校验


def test_requires_uuid_uid_and_never_falls_back_to_same_id(env, server):
    response = split(env, model="dup-text")  # 同 id 的另一条：不接受非 uid
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_model_id"
    assert env.provider.calls == 0
    assert ledger_rows(env) == []


def test_unknown_or_disabled_or_wrong_kind_is_rejected_before_charge(env, server):
    unknown = split(env, model=str(uuid.uuid4()))
    assert unknown.status_code == 400
    assert unknown.json()["code"] == "model_unavailable"

    disabled = split(env, model="disabled")
    assert disabled.status_code == 400
    assert disabled.json()["code"] == "model_unavailable"

    wrong_kind = split(env, model="image")
    assert wrong_kind.status_code == 400
    assert wrong_kind.json()["code"] == "need_text_model"

    assert env.provider.calls == 0
    assert ledger_rows(env) == []


# ---------------------------------------------------------------- 4. 输入校验


@pytest.mark.parametrize("payload, field", [
    ({"script": "", "model_id": "UID"}, "script"),
    ({"script": "   \n  ", "model_id": "UID"}, "script"),
    ({"script": "甲" * 6001, "model_id": "UID"}, "script"),
    ({"script": "正常脚本", "context": "乙" * 801, "model_id": "UID"}, "context"),
    ({"script": 42, "model_id": "UID"}, "script"),
    ({"script": "正常脚本", "context": None, "model_id": "UID"}, "context"),
    ({"model_id": "UID"}, "script"),
])
def test_invalid_input_is_rejected_without_touching_wallets(env, server, payload, field):
    body = dict(payload)
    if body.get("model_id") == "UID":
        body["model_id"] = env.uids["free"]
    response = post(env, "/api/agent/storyboard", body)
    assert response.status_code == 422, response.text
    assert field in response.text
    assert env.provider.calls == 0
    assert ledger_rows(env) == []


def test_script_boundary_and_trimmed_length(env, server):
    long_ok = "甲" * 6000
    assert split(env, script=long_ok).status_code == 200
    # 首尾空白不算内容，但也不截断：6000 字 + 换行仍然合法
    assert split(env, script="\n" + long_ok + "\n").status_code == 200
    assert split(env, script="甲" * 6001).status_code == 422


def test_extra_request_fields_are_ignored(env, server):
    response = split(env, operations=[{"op": "add_node"}], shots=[{"title": "x"}])
    assert response.status_code == 200, response.text
    assert row_counts(env) == (0, 0)


# ---------------------------------------------------------------- 5. 旧 chat 不变


def test_old_chat_protocol_still_works(env, server):
    response = post(env, "/api/agent/chat", {"message": "帮我搭流程", "model_id": "free-text"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["reply"] == "好的"
    assert body["operations"] == []
    assert body["wallet"] == "free"
    assert body["credit_cost"] == 1
