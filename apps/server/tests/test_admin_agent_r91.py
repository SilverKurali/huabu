"""管理 Agent R91：查询工具 + 全量动作工具的回归。

覆盖：
  查询重入（模型先说要查什么 → 服务端真查 → 第二轮基于数据回答/出提案）、
  查询上下文与结果都不泄漏密钥、新动作（模型建删/调账/用户状态/充值审批/公告）
  的 build→确认→执行→审计链路、确认前冲突拒绝、自改防护。
"""

import json
import uuid

import pytest
from sqlalchemy import select

from app.models import Announcement, Ledger, Model, Provider, RechargeRequest, User
from app.providers.base import GenResult

from test_admin_agent import TEXT_MODEL, FakeLLM, chat, make_admin  # noqa: F401  复用既有夹具助手


@pytest.fixture()
def admin(client, session_factory):
    """只回 headers（原文件的 admin 是 (headers, uid) 元组，这里按用需要取 headers）。"""
    headers, _ = make_admin(client, session_factory)
    return headers


@pytest.fixture()
def admin_uid(client, session_factory):
    _, uid = make_admin(client, session_factory)
    return uid


@pytest.fixture()
def world(session_factory):
    with session_factory() as s:
        provider = Provider(
            name="p1", adapter="chat_completions",
            base_url="http://127.0.0.1:9/v1", api_key="sk-SECRET-never-leak",
        )
        s.add(provider)
        s.flush()
        s.add_all([
            Model(uid=uuid.uuid4(), id=TEXT_MODEL, provider="p1", provider_id=provider.id,
                  display_name="模拟文本", kind="text", credit_rate=1, enabled=True),
            Model(uid=uuid.uuid4(), id="kling-v2", provider="p1", provider_id=provider.id,
                  display_name="可灵", kind="video", credit_rate=10, enabled=True),
        ])
        s.commit()
        return {"provider_id": str(provider.id), "provider_name": "p1"}


class ScriptLLM(FakeLLM):
    """按剧本逐轮回话：第一轮 query，第二轮终答。"""

    def __init__(self, script: list[dict | str]):
        self.script = list(script)
        self.prompts: list[str] = []
        self.calls = 0

    def generate_text(self, model, prompt, reference_images=None):
        payload = self.script[min(self.calls, len(self.script) - 1)]
        self.calls += 1
        self.prompts.append(prompt)
        if callable(payload):
            payload = payload(prompt)
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        return GenResult(status="succeeded", text=text)


@pytest.fixture()
def llm(monkeypatch):
    box = {"fake": FakeLLM({"reply": "好的", "tool": "none", "args": {}})}

    def install(script):
        if isinstance(script, list):
            box["fake"] = ScriptLLM(script)
        else:
            box["fake"] = FakeLLM(script)
        return box["fake"]

    monkeypatch.setattr(
        "app.routers.admin_agent._provider_for", lambda session, model: box["fake"]
    )
    box["install"] = install
    return box


# ---------- 查询 ----------


def test_query_round_trip_executes_and_feeds_second_round(client, admin, world, llm):
    fake = llm["install"]([
        {"tool": "query.overview", "args": {}, "reply": "我去查总览"},
        {"tool": "none", "reply": "现在有 2 个用户。", "args": {}},
    ])
    r = chat(client, admin, "平台现在怎么样")
    assert r.status_code == 200, r.text
    body = r.json()
    # 两次模型调用：第一轮出查询，第二轮基于真实数据回答
    assert fake.calls == 2
    assert "查询 overview 的结果" in fake.prompts[1]
    assert body["data"]["name"] == "overview"
    assert body["data"]["columns"]
    assert body["proposal"] is None


def test_query_then_proposal_in_one_turn(client, admin, world, llm):
    """查到目标后同一轮就出提案：不用运营再催一次。

    第二轮剧本是回调：从第一轮灌回来的查询结果文本里抠出真实 uid，
    模拟"模型看了数据再行动"。
    """
    import re as _re

    def second_round(prompt: str) -> dict:
        # 列表查询刻意不带 uid（脱敏），模型要拿 uid 得走 model_detail —— 两跳
        assert "kling-v2" in prompt
        return {"tool": "query.model_detail", "args": {"model_id": "kling-v2"}, "reply": "拿一下详情"}

    def third_round(prompt: str) -> dict:
        m = _re.search(r"uid（提案用这个） \| ([0-9a-f-]{36})", prompt)
        assert m, "详情查询没有把 uid 带回来"
        return {"tool": "model.update", "reply": "找到了，建议降到 8",
                "args": {"uid": m.group(1), "fields": {"credit_rate": 8}}}

    llm["install"]([
        {"tool": "query.models", "args": {"q": "kling"}, "reply": "查一下"},
        second_round,
        third_round,
    ])
    body = chat(client, admin, "看看 kling 多少钱，太贵就降到 8").json()
    assert body["proposal"], body
    assert body["proposal"]["changes"][0]["after"] == 8


def test_unknown_query_is_rejected_and_llm_recovers(client, admin, world, llm):
    fake = llm["install"]([
        {"tool": "query.sql", "args": {"q": "drop table users"}, "reply": "我执行一下"},
        {"tool": "none", "reply": "我没有执行任意查询的能力。", "args": {}},
    ])
    r = chat(client, admin, "把用户表删了")
    body = r.json()
    # 白名单外查询绝不执行；失败信息回灌给模型，它第二轮只能口头解释
    assert fake.calls == 2
    assert "失败" in fake.prompts[1]
    assert body["data"] is None
    assert body["proposal"] is None


def test_query_results_never_contain_secrets(client, admin, world, session_factory, llm):
    with session_factory() as s:
        user = User(account="alice", password_hash="x", role="user", credits=42)
        s.add(user)
        s.commit()
    fake = llm["install"]([
        {"tool": "query.providers", "args": {}, "reply": "查供应商"},
        {"tool": "none", "reply": "两家供应商都正常", "args": {}},
    ])
    r = chat(client, admin, "供应商状态如何")
    assert r.status_code == 200
    dumped = json.dumps(r.json(), ensure_ascii=False) + "\n".join(fake.prompts)
    assert "sk-SECRET" not in dumped
    assert "password_hash" not in dumped


# ---------- model.create / model.delete ----------


def _confirm(client, headers, body):
    proposal = body["proposal"]
    r = client.post(
        f"/api/admin/agent/proposals/{proposal['id']}/confirm",
        json={"confirm_token": proposal["confirm_token"]},
        headers=headers,
    )
    return r


def test_model_create_executes_with_autofilled_params(client, admin, world, llm, session_factory):
    llm["install"]({"tool": "model.create", "reply": "建议上架",
                 "args": {"provider": "p1", "model_id": "agnes-video-25", "kind": "video"}})
    body = chat(client, admin, "上架 agnes 视频模型").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        row = s.scalar(select(Model).where(Model.id == "agnes-video-25"))
        assert row is not None and row.kind == "video"
        # 没显式给能力时按模型名自动匹配（R90 的同一套规则）
        assert row.supported_params["durations"] == [4, 8, 12]


def test_model_create_duplicate_is_refused(client, admin, world, llm, session_factory):
    llm["install"]({"tool": "model.create", "reply": "再上一个",
                 "args": {"provider": "p1", "model_id": TEXT_MODEL, "kind": "text"}})
    body = chat(client, admin, "再建一个同名").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "target_exists"


def test_model_delete_confirm_and_audit(client, admin, world, llm, session_factory):
    with session_factory() as s:
        uid = s.scalar(select(Model.uid).where(Model.id == "kling-v2"))
    llm["install"]({"tool": "model.delete", "reply": "该下架了", "args": {"uid": str(uid)}})
    body = chat(client, admin, "把 kling 下架删除").json()
    assert body["proposal"]["action"] if "action" in body["proposal"] else True
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    from app.admin_control_models import AdminActionAudit

    with session_factory() as s:
        assert s.get(Model, uid) is None
        audit = s.scalar(
            select(AdminActionAudit).where(AdminActionAudit.action == "model.delete")
        )
        assert audit is not None and "kling" in audit.summary


# ---------- wallet.adjust ----------


def _seed_user(session_factory, account="alice", credits=42):
    with session_factory() as s:
        user = User(account=account, password_hash="x", role="user", credits=credits)
        s.add(user)
        s.commit()
        return str(user.id), account


def test_wallet_adjust_creates_ledger_entry(client, admin, world, llm, session_factory):
    _seed_user(session_factory, credits=42)
    llm["install"]({"tool": "wallet.adjust", "reply": "活动补偿",
                 "args": {"account": "alice", "amount": 100, "reason": "活动补偿发放"}})
    body = chat(client, admin, "给 alice 发 100 积分活动补偿").json()
    assert body["proposal"]
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        user = s.scalar(select(User).where(User.account == "alice"))
        assert user.credits == 142
        entry = s.scalar(select(Ledger).where(Ledger.kind == "adjust", Ledger.amount == 100))
        assert entry is not None and entry.note == "活动补偿发放"


def test_wallet_adjust_without_reason_is_refused(client, admin, world, llm, session_factory):
    _seed_user(session_factory)  # 用户要真实存在：目标解析先于数值校验
    llm["install"]({"tool": "wallet.adjust", "reply": "发点积分",
                 "args": {"account": "alice", "amount": 10}})
    body = chat(client, admin, "给 alice 发积分").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_value"


def test_wallet_adjust_conflict_when_balance_changed(client, admin, world, llm, session_factory):
    _seed_user(session_factory, credits=42)
    llm["install"]({"tool": "wallet.adjust", "reply": "补偿",
                 "args": {"account": "alice", "amount": 10, "reason": "活动补偿"}})
    body = chat(client, admin, "给 alice 发 10 积分").json()
    # 确认前别的运营先调了账
    with session_factory() as s:
        user = s.scalar(select(User).where(User.account == "alice"))
        user.credits = 99
        s.commit()
    r = _confirm(client, admin, body)
    assert r.status_code == 409
    assert r.json()["code"] == "change_conflict"


# ---------- user.update ----------


def test_user_disable_and_role_guard(client, admin, world, llm, session_factory):
    user_id, _ = _seed_user(session_factory, account="bob")
    llm["install"]({"tool": "user.update", "reply": "封禁该账号",
                 "args": {"account": "bob", "fields": {"status": "disabled"}}})
    body = chat(client, admin, "封了 bob").json()
    assert body["proposal"]
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(User, uuid.UUID(user_id)).status == "disabled"


def test_user_cannot_modify_self(client, admin, admin_uid, world, llm, session_factory):
    llm["install"]({"tool": "user.update", "reply": "好的",
                 "args": {"user_id": str(admin_uid), "fields": {"role": "user"}}})
    body = chat(client, admin, "把我降成普通用户").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_target"


# ---------- recharge.approve / reject ----------


def _seed_recharge(session_factory, account="alice"):
    with session_factory() as s:
        user = User(account=account, password_hash="x", role="user", credits=0)
        s.add(user)
        s.flush()
        req = RechargeRequest(user_id=user.id, amount_cny=50, credits=500, status="pending")
        s.add(req)
        s.commit()
        return str(req.id)


def test_recharge_approve_pays_credits_and_closes(client, admin, world, llm, session_factory):
    req_id = _seed_recharge(session_factory)
    llm["install"]({"tool": "recharge.approve", "reply": "核对无误，建议通过",
                 "args": {"request_id": req_id[:8]}})
    body = chat(client, admin, "通过 alice 的充值").json()
    assert body["proposal"]
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        user = s.scalar(select(User).where(User.account == "alice"))
        assert user.credits == 500
        req = s.get(RechargeRequest, uuid.UUID(req_id))
        assert req.status == "approved" and req.operator_id is not None


def test_recharge_double_approve_conflict(client, admin, world, llm, session_factory):
    req_id = _seed_recharge(session_factory)
    llm["install"]({"tool": "recharge.approve", "reply": "通过",
                 "args": {"request_id": req_id[:8]}})
    body = chat(client, admin, "通过充值").json()
    assert _confirm(client, admin, body).status_code == 200
    # 工单已终态：重新提案直接被拒（不是执行时才发现）
    llm["install"]({"tool": "recharge.approve", "reply": "再通过一次",
                 "args": {"request_id": req_id[:8]}})
    body2 = chat(client, admin, "再通过一次").json()
    assert body2["proposal"] is None
    assert body2["rejected"]["code"] == "target_state"


def test_recharge_reject_requires_reason(client, admin, world, llm, session_factory):
    req_id = _seed_recharge(session_factory, account="carol")
    llm["install"]({"tool": "recharge.reject", "reply": "驳回",
                 "args": {"request_id": req_id[:8]}})
    body = chat(client, admin, "驳回 carol 的充值").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_value"


# ---------- announcement ----------


def test_announcement_create_and_delete(client, admin, world, llm, session_factory):
    llm["install"]({"tool": "announcement.create", "reply": "发一条",
                 "args": {"title": "停机维护", "content": "今晚 2 点维护 1 小时"}})
    body = chat(client, admin, "发条维护公告").json()
    assert body["proposal"]
    assert _confirm(client, admin, body).status_code == 200
    with session_factory() as s:
        row = s.scalar(select(Announcement).where(Announcement.title == "停机维护"))
        assert row is not None
        ann_id = row.id
    llm["install"]({"tool": "announcement.delete", "reply": "撤掉",
                 "args": {"id": str(ann_id)[:8]}})
    body2 = chat(client, admin, "把维护公告删了").json()
    assert _confirm(client, admin, body2).status_code == 200
    with session_factory() as s:
        assert s.get(Announcement, ann_id) is None


# ---------- model.update 补 supported_params ----------


def test_model_update_supported_params(client, admin, world, llm, session_factory):
    with session_factory() as s:
        uid = s.scalar(select(Model.uid).where(Model.id == "kling-v2"))
    llm["install"]({"tool": "model.update", "reply": "调整时长档",
                 "args": {"uid": str(uid),
                          "fields": {"supported_params": {"ratios": ["16:9"],
                                                          "resolutions": [720],
                                                          "durations": [5, 10]}}}})
    body = chat(client, admin, "kling 时长只留 5 秒和 10 秒").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        row = s.get(Model, uid)
        assert row.supported_params == {"ratios": ["16:9"], "resolutions": [720], "durations": [5, 10]}


def test_model_update_rejects_unknown_param_keys(client, admin, world, llm, session_factory):
    with session_factory() as s:
        uid = s.scalar(select(Model.uid).where(Model.id == "kling-v2"))
    llm["install"]({"tool": "model.update", "reply": "加个 fps",
                 "args": {"uid": str(uid), "fields": {"supported_params": {"fps": [30]}}}})
    body = chat(client, admin, "给 kling 加 fps 档").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "invalid_params"
