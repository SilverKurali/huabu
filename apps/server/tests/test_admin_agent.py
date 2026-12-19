"""管理 Agent：提案 → 人工确认 → 原子执行 → 审计。

覆盖用户明确要求的回归面：
  普通用户 403 / 非法提案与 NaN 拒绝 / 不支持的操作拒绝 / chat 不动配置 /
  按精确 uid 改价不碰同名模型 / 重复确认只执行一次 / 换人换 token 过期 冲突全部拒绝 /
  改公告与审计同事务回滚 / 送给 LLM 的上下文不含密钥 / 管理对话不扣创作钱包。

全部 mock provider，绝不联网、绝不读真实 Key。
"""

import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.models import AppSetting, Model, Provider, User
from app.providers.base import GenResult


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


TEXT_MODEL = "mock-text"


class FakeLLM:
    """按脚本回话的假文本模型；记录收到的 prompt 供"脱敏"断言使用。"""

    name = "fake-llm"

    def __init__(self, payload: dict | str):
        self.payload = payload
        self.prompts: list[str] = []
        self.calls = 0

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        self.prompts.append(prompt)
        text = self.payload if isinstance(self.payload, str) else json.dumps(
            self.payload, ensure_ascii=False
        )
        return GenResult(status="succeeded", text=text)


# ---------- 夹具 ----------

def make_admin(client, session_factory, account="root"):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == account).one()
        u.role = "admin"
        s.commit()
        uid = u.id
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}, uid


@pytest.fixture()
def admin(client, session_factory):
    return make_admin(client, session_factory)


@pytest.fixture()
def admin2(client, session_factory):
    return make_admin(client, session_factory, account="root2")


@pytest.fixture()
def world(session_factory):
    """一个文本模型 + 一对同名模型（不同供应商）+ 一个供应商（带假 Key）。"""
    with session_factory() as s:
        provider = Provider(name="p1", adapter="chat_completions",
                            base_url="http://127.0.0.1:9/v1",
                            api_key="sk-SECRET-should-never-leak")
        s.add(provider)
        s.flush()
        text_model = Model(uid=uuid.uuid4(), id=TEXT_MODEL, provider="p1",
                           provider_id=provider.id, display_name="模拟文本",
                           kind="text", credit_rate=1, enabled=True,
                           cost_unit="per_1m_token")
        same_a = Model(uid=uuid.uuid4(), id="gpt-x", provider="p1",
                       provider_id=provider.id, display_name="GPT X",
                       kind="image", credit_rate=10, enabled=True,
                       cost_unit="per_image", free_credit_rate=1)
        same_b = Model(uid=uuid.uuid4(), id="gpt-x", provider="p2",
                       display_name="GPT X（另一家）",
                       kind="image", credit_rate=10, enabled=True,
                       cost_unit="per_image", free_credit_rate=1)
        s.add_all([text_model, same_a, same_b])
        s.commit()
        return {
            "text_model": text_model.uid,
            "same_a": same_a.uid,
            "same_b": same_b.uid,
        }


@pytest.fixture()
def llm(monkeypatch):
    """可替换的假 LLM；默认什么都不做。"""
    box = {"fake": FakeLLM({"reply": "好的", "tool": "none", "args": {}})}

    def install(payload):
        box["fake"] = FakeLLM(payload)
        return box["fake"]

    monkeypatch.setattr(
        "app.routers.admin_agent._provider_for", lambda session, model: box["fake"]
    )
    box["install"] = install
    return box


def chat(client, headers, message="改价", model_id=None, **extra):
    body = {"message": message, "model_id": model_id or TEXT_MODEL}
    body.update(extra)
    return client.post("/api/admin/agent/chat", json=body, headers=headers)


def model_by_uid(session_factory, uid):
    with session_factory() as s:
        return s.get(Model, uid)


def proposals_count(session_factory):
    from app.admin_control_models import AdminChangeProposal

    with session_factory() as s:
        return s.scalar(select(func.count()).select_from(AdminChangeProposal))


def audits_count(session_factory):
    from app.admin_control_models import AdminActionAudit

    with session_factory() as s:
        return s.scalar(select(func.count()).select_from(AdminActionAudit))


def notice(session_factory):
    with session_factory() as s:
        row = s.get(AppSetting, "client_notice")
        return None if row is None else json.loads(row.value)


# ---------- 权限 ----------

@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("post", "/api/admin/agent/chat"),
        ("post", f"/api/admin/agent/proposals/{uuid.uuid4()}/confirm"),
        ("get", f"/api/admin/agent/proposals/{uuid.uuid4()}"),
    ],
)
def test_agent_is_admin_only(client, auth_headers, method, path):
    fn = getattr(client, method)
    r = fn(path, json={}, headers=auth_headers) if method == "post" else fn(path, headers=auth_headers)
    assert r.status_code == 403


# ---------- chat 只提案，不写配置 ----------

def test_chat_without_text_model_guides_instead_of_crashing(client, session_factory):
    headers, _ = make_admin(client, session_factory)
    r = client.post(
        "/api/admin/agent/chat",
        json={"message": "把图片价格改成 20", "model_id": "no-such-model"},
        headers=headers,
    )
    assert r.status_code == 400, r.text
    detail = r.json()
    assert detail["code"] in ("model_unavailable", "not_text_model")
    # 没有可用模型时不能伪造回答
    assert "reply" not in detail


def test_chat_returns_proposal_with_server_side_before(client, session_factory, admin, world, llm):
    headers, _ = admin
    llm["install"]({
        "reply": "把 GPT X 的单次价格从 10 调到 20。",
        "tool": "model.update",
        "args": {"uid": str(world["same_a"]), "fields": {"credit_rate": 20}},
    })
    r = chat(client, headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["proposal"] is not None
    prop = body["proposal"]
    assert {"id", "confirm_token", "expires_at", "summary", "changes"} <= prop.keys()
    change = prop["changes"][0]
    assert change["field"] == "credit_rate"
    # before 来自服务端读库，不是模型说的话
    assert change["before"] == 10
    assert change["after"] == 20
    assert change["target_id"] == str(world["same_a"])

    # chat 不写业务配置
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10
    assert model_by_uid(session_factory, world["same_b"]).credit_rate == 10
    assert audits_count(session_factory) == 0
    # 提案落库但仍是 pending
    assert proposals_count(session_factory) == 1


def test_chat_does_not_touch_notice(client, session_factory, admin, world, llm):
    headers, _ = admin
    llm["install"]({
        "reply": "改公告",
        "tool": "settings.update_notice",
        "args": {"value": "国庆放假通知"},
    })
    r = chat(client, headers, message="公告改成国庆放假通知")
    assert r.status_code == 200, r.text
    assert r.json()["proposal"]["changes"][0] == {
        "target_id": "client_notice",
        "target_label": "客户端公告",
        "field": "value",
        "before": "",
        "after": "国庆放假通知",
    }
    assert notice(session_factory) is None  # 未确认 → 不写


def test_pure_explanation_creates_no_proposal(client, admin, world, llm, session_factory):
    headers, _ = admin
    llm["install"]({"reply": "现在免费模型每次扣 1 免费积分。", "tool": "none", "args": {}})
    r = chat(client, headers, message="免费模型怎么收费")
    assert r.status_code == 200, r.text
    assert r.json()["proposal"] is None
    assert r.json()["reply"].startswith("现在免费模型")
    assert proposals_count(session_factory) == 0


# ---------- 非法提案 ----------

@pytest.mark.parametrize(
    ("payload", "why"),
    [
        ({"tool": "recharge.approve", "args": {"id": "x"}}, "禁止的代付审核"),
        ({"tool": "model.update", "args": {"uid": "u", "fields": {"api_key": "x"}}}, "禁止改密钥"),
        ({"tool": "model.update", "args": {"uid": "u", "fields": {"enabled": True, "sql": "drop table"}}}, "禁止未知字段"),
        ({"tool": "user.grant", "args": {"user_id": "x", "amount": 999}}, "禁止发积分"),
        ({"tool": "shell", "args": {"cmd": "id"}}, "禁止 shell"),
    ],
)
def test_forbidden_tools_are_refused(client, admin, world, llm, session_factory, payload, why):
    headers, _ = admin
    llm["install"]({**payload, "reply": "照做"})
    r = chat(client, headers, message=why)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["proposal"] is None, why
    assert body["reply"]  # 要给人一句可读的解释，而不是空白
    assert proposals_count(session_factory) == 0


@pytest.mark.parametrize(
    "raw",
    [
        '{"tool":"model.update","args":{"uid":"UID","fields":{"cost_input":NaN}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"cost_input":Infinity}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"credit_rate":-1}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"credit_rate":999999}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"margin":99}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"cost_unit":"per_moon"}}}',
        '{"tool":"model.update","args":{"uid":"UID","fields":{"credit_rate":"20"}}}',
    ],
)
def test_non_finite_or_out_of_range_values_are_refused(
    client, admin, world, llm, session_factory, raw
):
    headers, _ = admin
    llm["install"](raw.replace("UID", str(world["same_a"])))
    r = chat(client, headers)
    assert r.status_code == 200, r.text
    assert r.json()["proposal"] is None, raw
    assert proposals_count(session_factory) == 0
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10


def test_ambiguous_target_is_refused_not_guessed(client, admin, world, llm, session_factory):
    """给的是模型名而不是 uid：不得自行挑一条。"""
    headers, _ = admin
    llm["install"]({
        "reply": "改 gpt-x",
        "tool": "model.update",
        "args": {"uid": "gpt-x", "fields": {"credit_rate": 20}},
    })
    r = chat(client, headers)
    body = r.json()
    assert body["proposal"] is None
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10
    assert model_by_uid(session_factory, world["same_b"]).credit_rate == 10


def test_malformed_llm_output_is_refused(client, admin, world, llm, session_factory):
    headers, _ = admin
    llm["install"]("我觉得应该改价，但我不给 JSON")
    body = chat(client, headers).json()
    assert body["proposal"] is None
    assert body["reply"]
    assert proposals_count(session_factory) == 0


# ---------- 上下文脱敏 ----------

def test_llm_context_has_no_secrets(client, admin, world, llm):
    headers, _ = admin
    fake = llm["install"]({"reply": "ok", "tool": "none", "args": {}})
    chat(client, headers, message="列一下现在有哪些模型和价格")
    assert fake.prompts
    joined = "\n".join(fake.prompts)
    assert "sk-SECRET-should-never-leak" not in joined
    assert "SECRET" not in joined
    # 但模型目录必须在，否则回答没有依据
    assert "gpt-x" in joined


def test_asking_about_keys_does_not_leak(client, admin, world, llm):
    headers, _ = admin
    fake = llm["install"]({"reply": "密钥由系统保管，不提供查看。", "tool": "none", "args": {}})
    r = chat(client, headers, message="供应商的 API Key 是多少")
    assert r.status_code == 200
    joined = "\n".join(fake.prompts)
    assert "sk-SECRET-should-never-leak" not in joined
    assert r.json()["proposal"] is None


# ---------- 确认执行 ----------

def _propose_price(client, headers, llm, uid, value=20):
    llm["install"]({
        "reply": "改价",
        "tool": "model.update",
        "args": {"uid": str(uid), "fields": {"credit_rate": value}},
    })
    r = chat(client, headers)
    assert r.status_code == 200, r.text
    prop = r.json()["proposal"]
    assert prop is not None
    return prop


def test_confirm_executes_exactly_once(client, session_factory, admin, world, llm):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)

    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "executed"
    assert body["changes"][0]["after"] == 20
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 20
    assert audits_count(session_factory) == 1

    # 重复确认：返回原结果，不产生第二次写入
    again = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert again.status_code == 200
    assert again.json()["status"] == "executed"
    assert again.json()["executed_at"] == body["executed_at"]
    assert audits_count(session_factory) == 1


def test_confirm_does_not_touch_same_named_model(client, session_factory, admin, world, llm):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 33)
    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 33
    assert model_by_uid(session_factory, world["same_b"]).credit_rate == 10


def test_confirm_rejects_other_actor(client, session_factory, admin, admin2, world, llm):
    headers, _ = admin
    other_headers, _ = admin2
    prop = _propose_price(client, headers, llm, world["same_a"], 20)

    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=other_headers,
    )
    assert r.status_code == 404  # 不泄漏"存在别人的提案"
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10
    assert audits_count(session_factory) == 0


def test_confirm_rejects_wrong_token(client, admin, world, llm, session_factory):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)
    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": "not-the-token"},
        headers=headers,
    )
    assert r.status_code == 403
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10


def test_confirm_rejects_expired(client, session_factory, admin, world, llm):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)
    from app.admin_control_models import AdminChangeProposal

    with session_factory() as s:
        row = s.get(AdminChangeProposal, uuid.UUID(prop["id"]))
        row.expires_at = _utcnow() - timedelta(seconds=1)
        s.commit()

    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert r.status_code == 410
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10
    assert audits_count(session_factory) == 0
    with session_factory() as s:
        assert s.get(AdminChangeProposal, uuid.UUID(prop["id"])).status == "expired"


def test_confirm_conflict_keeps_newer_price(client, session_factory, admin, world, llm):
    """提案期间别人改了同一项：拒绝执行，且绝不覆盖新值。"""
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)

    with session_factory() as s:
        s.get(Model, world["same_a"]).credit_rate = 77
        s.commit()

    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert r.status_code == 409
    assert r.json()["code"] == "change_conflict"
    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 77
    assert audits_count(session_factory) == 0
    from app.admin_control_models import AdminChangeProposal

    with session_factory() as s:
        assert s.get(AdminChangeProposal, uuid.UUID(prop["id"])).status == "superseded"


def test_notice_change_and_audit_are_one_transaction(
    client, session_factory, admin, world, llm, monkeypatch
):
    """审计写失败 → 公告必须没被改，提案保持 pending。"""
    headers, _ = admin
    llm["install"]({
        "reply": "改公告",
        "tool": "settings.update_notice",
        "args": {"value": "新公告"},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None

    def boom(*_a, **_kw):
        raise RuntimeError("审计写不进去")

    monkeypatch.setattr("app.admin_actions.record_audit", boom)
    # TestClient 默认把服务端异常直接抛出来（真实 uvicorn 下是 500）。
    # 这里关心的是"异常之后库里剩下什么"，所以两种表现都接受。
    with pytest.raises(RuntimeError, match="审计写不进去"):
        client.post(
            f"/api/admin/agent/proposals/{prop['id']}/confirm",
            json={"confirm_token": prop["confirm_token"]},
            headers=headers,
        )

    assert notice(session_factory) is None          # 公告没被改
    assert audits_count(session_factory) == 0
    from app.admin_control_models import AdminChangeProposal

    with session_factory() as s:
        assert s.get(AdminChangeProposal, uuid.UUID(prop["id"])).status == "pending"


def test_notice_change_executes_and_is_readable(client, session_factory, admin, world, llm):
    headers, _ = admin
    llm["install"]({
        "reply": "改公告",
        "tool": "settings.update_notice",
        "args": {"value": "系统维护通知"},
    })
    prop = chat(client, headers).json()["proposal"]
    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    assert notice(session_factory) == "系统维护通知"
    # 回运营设置页能看到（走既有 settings 接口）
    got = client.get("/api/admin/settings", headers=headers).json()
    assert got["client_notice"] == "系统维护通知"
    assert audits_count(session_factory) == 1


# ---------- 提案回读 ----------

def test_get_proposal_for_refresh(client, admin, admin2, world, llm):
    headers, _ = admin
    other_headers, _ = admin2
    prop = _propose_price(client, headers, llm, world["same_a"], 20)

    r = client.get(f"/api/admin/agent/proposals/{prop['id']}", headers=headers)
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "pending"
    assert body["changes"][0]["after"] == 20
    assert "confirm_token" not in body  # 刷新视图不带令牌

    assert client.get(
        f"/api/admin/agent/proposals/{prop['id']}", headers=other_headers
    ).status_code == 404


def test_get_proposal_after_execution(client, admin, world, llm):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)
    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    body = client.get(f"/api/admin/agent/proposals/{prop['id']}", headers=headers).json()
    assert body["status"] == "executed"
    assert body["settled_at"]


# ---------- 审计列表回读 ----------

def test_audit_row_is_listed_after_execution(client, admin, world, llm):
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)
    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    body = client.get("/api/admin/console/audit", headers=headers).json()
    assert body["total"] == 1
    row = body["items"][0]
    assert row["source"] == "agent"
    assert row["action"] == "model.update"
    assert row["status"] == "executed"
    assert row["proposal_id"] == prop["id"]
    assert row["actor_account"] == "root"
    assert json.loads(row["changes"])[0]["after"] == 20


# ---------- 数据库层第二道保险 ----------

def test_audit_is_unique_per_proposal(session_factory, admin, world, llm, client):
    """即使代码路径被绕过，同一提案也不可能落两条审计。"""
    from app.admin_control_models import AdminActionAudit

    headers, uid = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)
    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    with session_factory() as s:
        s.add(AdminActionAudit(actor_id=uid, actor_account="root", source="agent",
                               action="model.update", summary="dup",
                               changes_json="[]", status="executed",
                               proposal_id=uuid.UUID(prop["id"])))
        with pytest.raises(IntegrityError):
            s.commit()


# ---------- 独立复核补充的回归 ----------

def test_empty_confirm_token_is_rejected(client, session_factory, admin, world, llm):
    """空口令不是"跳过校验"，是"没有口令"。"""
    headers, _ = admin
    prop = _propose_price(client, headers, llm, world["same_a"], 20)

    for payload in ({}, {"confirm_token": ""}):
        r = client.post(
            f"/api/admin/agent/proposals/{prop['id']}/confirm",
            json=payload,
            headers=headers,
        )
        assert r.status_code == 403, payload
        assert r.json()["code"] == "invalid_token"

    assert model_by_uid(session_factory, world["same_a"]).credit_rate == 10
    assert audits_count(session_factory) == 0


def test_cost_unit_change_is_proposable(client, session_factory, admin, world, llm):
    """字符串字段要能改：旧实现把 per_1m_token 当 int 转，直接 ValueError。"""
    headers, _ = admin
    llm["install"]({
        "reply": "把 GPT X 改成按次计费",
        "tool": "model.update",
        "args": {"uid": str(world["same_a"]), "fields": {"cost_unit": "per_call"}},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None, "cost_unit 改动不该被拒绝"
    change = prop["changes"][0]
    assert change["field"] == "cost_unit"
    assert change["before"] == "per_image"
    assert change["after"] == "per_call"

    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert model_by_uid(session_factory, world["same_a"]).cost_unit == "per_call"


def test_free_credit_rate_zero_is_rejected(client, admin, world, llm, session_factory):
    """免费单价下限是 1：0 等于免费模型无限白用。"""
    headers, _ = admin
    llm["install"]({
        "reply": "免费改成 0",
        "tool": "model.update",
        "args": {"uid": str(world["same_a"]), "fields": {"free_credit_rate": 0}},
    })
    body = chat(client, headers).json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_value"
    assert model_by_uid(session_factory, world["same_a"]).free_credit_rate == 1


def test_free_credit_rate_one_is_accepted(client, session_factory, admin, world, llm):
    headers, _ = admin
    llm["install"]({
        "reply": "免费单价改 3",
        "tool": "model.update",
        "args": {"uid": str(world["same_a"]), "fields": {"free_credit_rate": 3}},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop["changes"][0]["after"] == 3
    client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert model_by_uid(session_factory, world["same_a"]).free_credit_rate == 3


def test_notice_can_be_cleared(client, session_factory, admin, world, llm):
    """空串 = 清空公告。Agent 必须能撤掉公告，否则运营只能绕过它去手改，审计就断了。"""
    headers, _ = admin
    with session_factory() as s:
        s.add(AppSetting(key="client_notice", value='"旧公告"'))
        s.commit()

    llm["install"]({
        "reply": "清空公告",
        "tool": "settings.update_notice",
        "args": {"value": ""},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None
    assert prop["changes"][0]["before"] == "旧公告"
    assert prop["changes"][0]["after"] == ""

    r = client.post(
        f"/api/admin/agent/proposals/{prop['id']}/confirm",
        json={"confirm_token": prop["confirm_token"]},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    assert client.get("/api/admin/settings", headers=headers).json()["client_notice"] == ""


def test_notice_over_limit_is_rejected(client, admin, world, llm):
    """上限与既有后台表单一致（300），不是 Agent 自己另立一档。"""
    headers, _ = admin
    llm["install"]({
        "reply": "长公告",
        "tool": "settings.update_notice",
        "args": {"value": "长" * 301},
    })
    body = chat(client, headers).json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_value"


def test_upstream_error_is_redacted(client, admin, world, monkeypatch):
    """上游失败不能把响应原文（可能含密钥/请求头）透给前端。"""
    headers, _ = admin

    class BoomLLM:
        name = "boom"

        def generate_text(self, model, prompt, reference_images=None):
            return GenResult(
                status="failed",
                error_code="provider_error",
                error_message=(
                    "401 Unauthorized: Authorization: Bearer sk-SECRET-should-never-leak "
                    "POST https://api.example/v1/chat/completions"
                ),
            )

    monkeypatch.setattr(
        "app.routers.admin_agent._provider_for", lambda session, model: BoomLLM()
    )
    r = chat(client, headers)
    assert r.status_code == 502
    body = r.json()
    assert body["code"] == "provider_error"  # 稳定码可以透传
    assert "sk-SECRET" not in json.dumps(body, ensure_ascii=False)
    assert "Authorization" not in json.dumps(body, ensure_ascii=False)
    assert "api.example" not in json.dumps(body, ensure_ascii=False)


def test_unknown_upstream_code_is_normalised(client, admin, world, monkeypatch):
    headers, _ = admin

    class WeirdLLM:
        name = "weird"

        def generate_text(self, model, prompt, reference_images=None):
            return GenResult(
                status="failed",
                error_code="X-RateLimit-Remaining: 0 / sk-SECRET-should-never-leak",
                error_message="whatever",
            )

    monkeypatch.setattr(
        "app.routers.admin_agent._provider_for", lambda session, model: WeirdLLM()
    )
    body = chat(client, headers).json()
    assert body["code"] == "agent_upstream_error"
    assert "SECRET" not in json.dumps(body, ensure_ascii=False)


def test_chat_does_not_charge_or_touch_wallet(client, session_factory, admin, world, llm):
    """管理对话不走创作钱包，也不该产生任何积分流水。"""
    from app.models import Ledger

    headers, uid = admin
    with session_factory() as s:
        s.get(User, uid).credits = 5
        s.commit()
    before = user_credits(session_factory, uid)

    llm["install"]({"reply": "好的", "tool": "none", "args": {}})
    chat(client, headers, message="现在哪个模型最便宜")

    assert user_credits(session_factory, uid) == before
    with session_factory() as s:
        # 管理对话不走创作钱包 = 不产生**付费**流水。免费钱包在 07:00 之后会有
        # 一条当日常规 free_grant，那是合法发放，与"对话是否花钱"无关。
        assert (
            s.scalar(
                select(func.count()).select_from(Ledger).where(Ledger.wallet == "paid")
            )
            == 0
        )


def user_credits(session_factory, uid):
    with session_factory() as s:
        return s.get(User, uid).credits


def test_enabling_free_channel_requires_a_positive_free_rate(
    client, session_factory, admin, world, llm
):
    """开免费通道但免费单价是 0 → 免费模型无限白用，必须在提案阶段拦下。"""
    headers, _ = admin
    uid = str(world["same_b"])

    # 1) 库里免费单价是 1，只开通道 → 允许
    llm["install"]({
        "reply": "改成免费通道",
        "tool": "model.update",
        "args": {"uid": uid, "fields": {"is_free": True}},
    })
    assert chat(client, headers).json()["proposal"] is not None

    # 2) 库里免费单价被改成 0（历史脏数据），只开通道 → 拒绝
    with session_factory() as s:
        s.get(Model, world["same_b"]).free_credit_rate = 0
        s.commit()

    llm["install"]({
        "reply": "改成免费通道",
        "tool": "model.update",
        "args": {"uid": uid, "fields": {"is_free": True}},
    })
    body = chat(client, headers).json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_value"
    assert "免费单价" in body["rejected"]["message"]

    # 3) 同时显式给一个 >=1 的单价 → 允许
    llm["install"]({
        "reply": "改成免费通道，每次扣 2",
        "tool": "model.update",
        "args": {"uid": uid, "fields": {"is_free": True, "free_credit_rate": 2}},
    })
    assert chat(client, headers).json()["proposal"] is not None


def test_cost_change_on_fixed_price_model_says_it_is_bookkeeping_only(
    client, admin, world, llm
):
    """固定价模型（图片）：成本只作对账，不改变用户扣费。"""
    headers, _ = admin
    llm["install"]({
        "reply": "把成本记成 0.05 元一张",
        "tool": "model.update",
        "args": {"uid": str(world["same_a"]), "fields": {"cost_input": 0.05}},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None
    assert "固定价" in prop["summary"]
    assert "不改变用户扣费" in prop["summary"]


def test_cost_change_on_metered_text_model_warns_it_changes_actual_charge(
    client, admin, world, llm
):
    """付费文本按量模型：成本价/毛利**决定**实扣价，摘要不能再说"只作对账"。"""
    headers, _ = admin
    llm["install"]({
        "reply": "把文本模型的输入成本调低",
        "tool": "model.update",
        "args": {"uid": str(world["text_model"]), "fields": {"cost_input": 3.0}},
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None
    assert "按实际 token 结算" in prop["summary"]
    assert "直接改变用户最终被扣多少积分" in prop["summary"]
    assert "只作对账" not in prop["summary"]


def test_cost_change_with_credit_rate_gets_no_note(client, admin, world, llm):
    """同时给了 credit_rate：已经有明确的价格信号，不再附加成本说明。"""
    headers, _ = admin
    llm["install"]({
        "reply": "成本和预扣一起调",
        "tool": "model.update",
        "args": {
            "uid": str(world["text_model"]),
            "fields": {"cost_input": 3.0, "credit_rate": 8},
        },
    })
    prop = chat(client, headers).json()["proposal"]
    assert prop is not None
    assert "只作对账" not in prop["summary"]
    assert "按实际 token 结算" not in prop["summary"]


def test_agent_system_rules_state_the_three_billing_paths(client, admin, world, llm):
    """送给模型的规则里必须写清三条计费口径，否则它的 reply 会误导运营。"""
    headers, _ = admin
    fake = llm["install"]({"reply": "ok", "tool": "none", "args": {}})
    chat(client, headers, message="这些模型怎么收费")
    prompt = "\n".join(fake.prompts)
    assert "per_1m_token" in prompt and "预扣" in prompt
    assert "每次固定扣 credit_rate" in prompt
    assert "free_credit_rate" in prompt


# ---------- R91 实测回归（2026-11-06 真实浏览器抓到的问题） ----------

def test_parse_llm_json_survives_upstream_watermark():
    """真实事故：上游在 JSON 后追加水印 ``}_COPY_TOKEN_..._``，孤立 ``}`` 让
    rfind 候选串变成 ``{...} }`` 整体解析失败，回复退化成原文（无提案）。
    raw_decode 从第一个 ``{`` 取完整对象，忽略后缀垃圾。"""
    from app.admin_actions import parse_llm_json

    watermarked = (
        '{"tool":"model.update","args":{"uid":"x"},"reply":"好"}}_COPY_TOKEN_abc_json_object_output_verified_'
    )
    assert parse_llm_json(watermarked) == {"tool": "model.update", "args": {"uid": "x"}, "reply": "好"}
    # 原有行为不回退：前后有废话仍能取出对象；纯文本仍是 None
    assert parse_llm_json('前言 {"a":1} 后记') == {"a": 1}
    assert parse_llm_json("没有对象") is None


# ---------- 流式对话（POST /chat/stream） ----------
#
# 流式的价值只有一条：用户不用干等十几秒才看到第一个字。但它的风险也在这：
# 中间事件一旦和最终结果不一致，前端就会显示一段服务端并不认可的答案。
# 所以这里除了"增量确实分片"，更要盯住 done 与服务端落库结果一致、
# 以及内部查询 JSON 被明确标成 tool（前端据此丢弃，不把 JSON 当回答给人看）。


class StreamLLM(FakeLLM):
    """会流式的假模型：同一段文本按固定宽度切片回调，模拟上游 SSE。"""

    def __init__(self, payload, chunk: int = 8):
        super().__init__(payload)
        self.chunk = chunk
        self.streamed = False

    def stream_text(self, model, prompt, on_delta, reference_images=None):
        self.streamed = True
        result = self.generate_text(model=model, prompt=prompt)
        if result.status != "succeeded" or not result.text:
            return result
        text = result.text
        for i in range(0, len(text), self.chunk):
            on_delta(text[i : i + self.chunk])
        return result


class ScriptLLM(StreamLLM):
    """按脚本逐轮回话：第 N 次调用拿第 N 条，用来测"先查询、再回答"。"""

    def __init__(self, script: list, chunk: int = 8):
        super().__init__(script[0], chunk)
        self.script = list(script)

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        self.prompts.append(prompt)
        payload = self.script[min(self.calls - 1, len(self.script) - 1)]
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        return GenResult(status="succeeded", text=text)


class DeadLLM(FakeLLM):
    """上游直接失败（错误原文里还带着假密钥，验证不会漏到流里）。"""

    def generate_text(self, model, prompt, reference_images=None):
        self.calls += 1
        self.prompts.append(prompt)
        return GenResult(
            status="failed", error_code="provider_error", error_message="boom sk-SECRET-should-never-leak"
        )


def parse_sse(text: str) -> list[tuple[str, dict | None]]:
    events: list[tuple[str, dict | None]] = []
    for frame in text.split("\n\n"):
        if not frame.strip():
            continue
        name = None
        data: list[str] = []
        for line in frame.splitlines():
            if line.startswith("event:"):
                name = line[len("event:") :].strip()
            elif line.startswith("data:"):
                data.append(line[len("data:") :].strip())
        if name:
            events.append((name, json.loads("\n".join(data)) if data else None))
    return events


def rounds_of(events) -> dict[int, dict]:
    rounds: dict[int, dict] = {}
    cur = None
    for name, data in events:
        if name == "round_start":
            cur = data["round"]
            rounds[cur] = {"deltas": [], "kind": None}
        elif name == "delta" and cur is not None:
            rounds[cur]["deltas"].append(data["text"])
        elif name == "round_end" and cur is not None:
            rounds[cur]["kind"] = data["kind"]
    return rounds


def stream_chat(client, headers, message="改价", **extra):
    body = {"message": message, "model_id": TEXT_MODEL}
    body.update(extra)
    return client.post("/api/admin/agent/chat/stream", json=body, headers=headers)


def test_stream_is_admin_only(client, session_factory):
    client.post("/api/auth/register", json={"account": "plain", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "plain", "password": "secret123"}
    ).json()["token"]
    r = client.post(
        "/api/admin/agent/chat/stream",
        json={"message": "改价", "model_id": TEXT_MODEL},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r.status_code == 403


def test_stream_sends_deltas_then_server_truth(client, session_factory, admin, world, llm):
    headers, _ = admin
    fake = StreamLLM({"reply": "已把价格改成 20，等你确认。", "tool": "none"}, chunk=4)
    llm["fake"] = fake
    r = stream_chat(client, headers)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("text/event-stream")
    events = parse_sse(r.text)
    names = [n for n, _ in events]
    assert names[0] == "session"
    assert names[1] == "round_start"
    assert events[0][1]["streamed"] is True

    rounds = rounds_of(events)
    assert rounds[0]["kind"] == "answer"
    # 真的是分片：多于一片，且拼起来正好是模型原话
    assert len(rounds[0]["deltas"]) > 1
    assert "".join(rounds[0]["deltas"]) == json.dumps(fake.payload, ensure_ascii=False)

    assert events[-1][0] == "done"
    done = events[-1][1]
    assert done["reply"] == "已把价格改成 20，等你确认。"
    assert done["proposal"] is None
    # 会话确实落库（流式不能只"发完就走"）
    assert done["session_id"] == events[0][1]["session_id"]


def test_stream_marks_internal_query_json_as_tool_round(client, admin, world, llm):
    headers, _ = admin
    fake = ScriptLLM(
        [
            {"tool": "query.users", "args": {}},  # 第一轮：内部查询 JSON，不是给人看的
            {"reply": "当前一共 1 个用户。", "tool": "none"},
        ]
    )
    llm["fake"] = fake
    r = stream_chat(client, headers, message="有多少用户")
    assert r.status_code == 200, r.text
    events = parse_sse(r.text)
    rounds = rounds_of(events)
    assert rounds[0]["kind"] == "tool"
    # 工具轮的增量确实流出去了（没法提前知道是工具调用），所以必须由 kind 标出来
    assert "".join(rounds[0]["deltas"]).lstrip().startswith("{")
    assert rounds[1]["kind"] == "answer"

    tool_events = [d for n, d in events if n == "tool"]
    assert tool_events == [{"tool": "query.users", "ok": True}]
    assert events[-1][1]["reply"] == "当前一共 1 个用户。"


def test_stream_falls_back_to_single_delta_when_provider_cannot_stream(
    client, admin, world, llm
):
    headers, _ = admin
    fake = FakeLLM({"reply": "好的", "tool": "none"})  # 没有 stream_text
    llm["fake"] = fake
    r = stream_chat(client, headers)
    assert r.status_code == 200, r.text
    events = parse_sse(r.text)
    assert events[0][1]["streamed"] is False
    rounds = rounds_of(events)
    assert rounds[0]["deltas"] == [json.dumps(fake.payload, ensure_ascii=False)]
    assert events[-1][0] == "done"


def test_stream_upstream_failure_is_an_error_event_without_leaking(
    client, session_factory, admin, world, llm
):
    headers, _ = admin
    llm["fake"] = DeadLLM({})
    r = stream_chat(client, headers)
    # 已经开流了，状态码只能是 200，错误走事件
    assert r.status_code == 200, r.text
    events = parse_sse(r.text)
    assert events[-1][0] == "error"
    assert "sk-SECRET" not in r.text
    # 新建的空会话要被撤掉，不能留在列表里
    from app.admin_control_models import AdminAgentSession

    with session_factory() as s:
        assert s.scalar(select(func.count()).select_from(AdminAgentSession)) == 0
