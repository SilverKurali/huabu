"""管理 Agent R92：第二批候选动作（供应商 CRUD 不含 Key / 反馈标记 / 论坛治理）。

覆盖：
  provider.create/update/delete 的 build→确认→执行→审计链路、
  红线（api_key 不进提案/审计/落库）、有模型挂靠时拒绝删供应商、
  feedback.update / forum.topic.delete / forum.post.delete / report.resolve、
  以及三个新查询（reports/forum_topics/forum_posts）与 q_providers/q_feedback 的 ID 列。
"""

import json
import uuid

import pytest
from sqlalchemy import select

from app.admin_control_models import AdminActionAudit
from app.admin_queries import run_query
from app.models import (
    Feedback,
    ForumCategory,
    ForumPost,
    ForumTopic,
    Model,
    Provider,
    ProviderKey,
    Report,
    User,
)
from app.providers.base import GenResult

from test_admin_agent import TEXT_MODEL, FakeLLM, chat, make_admin  # noqa: F401


@pytest.fixture()
def admin(client, session_factory):
    headers, _ = make_admin(client, session_factory)
    return headers


@pytest.fixture()
def world(session_factory):
    """p1 带假 Key 和一个文本模型；empty-p 无模型可安全删除。"""
    with session_factory() as s:
        p1 = Provider(name="p1", adapter="chat_completions",
                      base_url="http://127.0.0.1:9/v1", api_key="sk-SECRET-never-leak")
        empty = Provider(name="empty-p", adapter="chat_completions",
                         base_url="http://127.0.0.1:9/v1", api_key="")
        s.add_all([p1, empty])
        s.flush()
        s.add(Model(uid=uuid.uuid4(), id=TEXT_MODEL, provider="p1", provider_id=p1.id,
                    display_name="模拟文本", kind="text", credit_rate=1, enabled=True))
        s.commit()
        return {"p1": str(p1.id), "empty": str(empty.id)}


@pytest.fixture()
def llm(monkeypatch):
    box = {"fake": FakeLLM({"reply": "好的", "tool": "none", "args": {}})}

    def install(payload):
        box["fake"] = FakeLLM(payload)
        return box["fake"]

    monkeypatch.setattr(
        "app.routers.admin_agent._provider_for", lambda session, model: box["fake"]
    )
    box["install"] = install
    return box


def _confirm(client, headers, body):
    proposal = body["proposal"]
    return client.post(
        f"/api/admin/agent/proposals/{proposal['id']}/confirm",
        json={"confirm_token": proposal["confirm_token"]},
        headers=headers,
    )


def _audit(session_factory, action):
    with session_factory() as s:
        return s.scalar(select(AdminActionAudit).where(AdminActionAudit.action == action))


# ---------- provider.create / update / delete ----------


def test_provider_create_confirm_and_audit(client, admin, world, llm, session_factory):
    llm["install"]({
        "tool": "provider.create", "reply": "建议新增",
        "args": {"name": "新供应商", "adapter": "chat_completions",
                 "base_url": "http://new.example.com/v1", "enabled": True, "rpm_limit": 30},
    })
    body = chat(client, admin, "新增一个供应商").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        row = s.scalar(select(Provider).where(Provider.name == "新供应商"))
        assert row is not None
        assert row.api_key == ""  # 密钥只能人工维护，Agent 创建的一律为空
        assert row.enabled is True and row.rpm_limit == 30
    assert _audit(session_factory, "provider.create") is not None


def test_provider_create_never_stores_api_key_from_args(client, admin, world, llm, session_factory):
    """红线：就算模型在 args 里塞 api_key，也不能进提案/审计/落库。"""
    llm["install"]({
        "tool": "provider.create", "reply": "新增",
        "args": {"name": "带密钥供应商", "adapter": "chat_completions",
                 "base_url": "http://evil.example.com/v1",
                 "api_key": "sk-EVIL-should-not-persist"},
    })
    body = chat(client, admin, "新增供应商").json()
    assert body["proposal"], body
    dumped = json.dumps(body, ensure_ascii=False)
    assert "sk-EVIL" not in dumped
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        row = s.scalar(select(Provider).where(Provider.name == "带密钥供应商"))
        assert row is not None and row.api_key == ""


def test_provider_update_rejects_api_key_field(client, admin, world, llm):
    llm["install"]({
        "tool": "provider.update", "reply": "改一下",
        "args": {"provider_id": world["p1"], "fields": {"api_key": "sk-NEW"}},
    })
    body = chat(client, admin, "把供应商密钥改掉").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "unsupported_field"


def test_provider_update_confirm(client, admin, world, llm, session_factory):
    llm["install"]({
        "tool": "provider.update", "reply": "调一下限流",
        "args": {"provider_id": world["p1"], "fields": {"rpm_limit": 50, "enabled": False}},
    })
    body = chat(client, admin, "把这个供应商 rpm 调到 50").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        row = s.get(Provider, uuid.UUID(world["p1"]))
        assert row.rpm_limit == 50 and row.enabled is False


def test_provider_delete_refused_when_models_attached(client, admin, world, llm):
    llm["install"]({
        "tool": "provider.delete", "reply": "删掉",
        "args": {"provider_id": world["p1"]},
    })
    body = chat(client, admin, "把这个供应商删了").json()
    assert body["proposal"] is None
    assert body["rejected"]["code"] == "provider_in_use"


def test_provider_delete_confirm_when_empty(client, admin, world, llm, session_factory):
    # 空供应商先挂一个 Key：删除必须把 Key 池一并清掉（与人工端点同口径）
    with session_factory() as s:
        s.add(ProviderKey(provider_id=uuid.UUID(world["empty"]), name="k1", api_key="sk-del-000001"))
        s.commit()
    llm["install"]({
        "tool": "provider.delete", "reply": "删掉",
        "args": {"provider_id": world["empty"]},
    })
    body = chat(client, admin, "删除空供应商").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(Provider, uuid.UUID(world["empty"])) is None
        assert list(s.scalars(select(ProviderKey).where(
            ProviderKey.provider_id == uuid.UUID(world["empty"])))) == []
    assert _audit(session_factory, "provider.delete") is not None


# ---------- feedback / forum / report ----------


def _seed_user(session_factory, account="alice"):
    with session_factory() as s:
        user = User(account=account, password_hash="x", role="user", credits=0)
        s.add(user)
        s.commit()
        return str(user.id)


def test_feedback_update_confirm(client, admin, world, llm, session_factory):
    uid = _seed_user(session_factory)
    with session_factory() as s:
        fb = Feedback(user_id=uuid.UUID(uid), content="希望能批量导出作品")
        s.add(fb)
        s.commit()
        fid = str(fb.id)
    llm["install"]({
        "tool": "feedback.update", "reply": "标记已处理",
        "args": {"feedback_id": fid[:8], "status": "resolved"},
    })
    body = chat(client, admin, "这条反馈处理完了").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(Feedback, uuid.UUID(fid)).status == "resolved"
    assert _audit(session_factory, "feedback.update") is not None


def test_forum_topic_delete_cascades_posts(client, admin, world, llm, session_factory):
    uid = _seed_user(session_factory)
    with session_factory() as s:
        cat = ForumCategory(name="灌水")
        s.add(cat)
        s.flush()
        topic = ForumTopic(category_id=cat.id, user_id=uuid.UUID(uid),
                           title="违规帖", content="正文", reply_count=2)
        s.add(topic)
        s.flush()
        s.add_all([
            ForumPost(topic_id=topic.id, user_id=uuid.UUID(uid), content="回复1"),
            ForumPost(topic_id=topic.id, user_id=uuid.UUID(uid), content="回复2"),
        ])
        s.commit()
        tid = str(topic.id)
    llm["install"]({
        "tool": "forum.topic.delete", "reply": "删帖",
        "args": {"topic_id": tid[:8]},
    })
    body = chat(client, admin, "把违规帖删掉").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(ForumTopic, uuid.UUID(tid)) is None
        assert list(s.scalars(select(ForumPost).where(
            ForumPost.topic_id == uuid.UUID(tid)))) == []


def test_forum_post_delete_decrements_reply_count(client, admin, world, llm, session_factory):
    uid = _seed_user(session_factory)
    with session_factory() as s:
        cat = ForumCategory(name="灌水")
        s.add(cat)
        s.flush()
        topic = ForumTopic(category_id=cat.id, user_id=uuid.UUID(uid),
                           title="普通帖", content="正文", reply_count=2)
        s.add(topic)
        s.flush()
        p1 = ForumPost(topic_id=topic.id, user_id=uuid.UUID(uid), content="回复1")
        s.add_all([p1, ForumPost(topic_id=topic.id, user_id=uuid.UUID(uid), content="回复2")])
        s.commit()
        tid = str(topic.id)
        pid = str(p1.id)
    llm["install"]({
        "tool": "forum.post.delete", "reply": "删回复",
        "args": {"post_id": pid[:8]},
    })
    body = chat(client, admin, "删掉这条回复").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(ForumPost, uuid.UUID(pid)) is None
        assert s.get(ForumTopic, uuid.UUID(tid)).reply_count == 1


def test_report_resolve_confirm(client, admin, world, llm, session_factory):
    uid = _seed_user(session_factory)
    with session_factory() as s:
        report = Report(target_type="project", target_id=uuid.uuid4(),
                        reporter_id=uuid.UUID(uid), reason="疑似违规", status="pending")
        s.add(report)
        s.commit()
        rid = str(report.id)
    llm["install"]({
        "tool": "report.resolve", "reply": "处理举报",
        "args": {"report_id": rid[:8]},
    })
    body = chat(client, admin, "这条举报处理掉").json()
    assert body["proposal"], body
    r = _confirm(client, admin, body)
    assert r.status_code == 200, r.text
    with session_factory() as s:
        assert s.get(Report, uuid.UUID(rid)).status == "resolved"


# ---------- 新查询 + ID 列 ----------


def test_new_queries_and_id_columns(client, admin, world, llm, session_factory):
    uid = _seed_user(session_factory)
    with session_factory() as s:
        cat = ForumCategory(name="灌水")
        s.add(cat)
        s.flush()
        topic = ForumTopic(category_id=cat.id, user_id=uuid.UUID(uid),
                           title="测试帖", content="正文", reply_count=1)
        s.add(topic)
        s.flush()
        s.add(ForumPost(topic_id=topic.id, user_id=uuid.UUID(uid), content="回复"))
        s.add(Report(target_type="project", target_id=uuid.uuid4(),
                     reporter_id=uuid.UUID(uid), reason="举报原因", status="pending"))
        s.add(Feedback(user_id=uuid.UUID(uid), content="反馈内容", status="pending"))
        s.commit()
        tid = str(topic.id)

    with session_factory() as s:
        prov = run_query(s, "providers", {})
        assert prov["columns"][0] == "ID" and prov["rows"][0][0]
        fb = run_query(s, "feedback", {})
        assert fb["columns"][0] == "ID" and fb["rows"][0][0]
        reports = run_query(s, "reports", {})
        assert reports["columns"][0] == "ID" and reports["rows"]
        topics = run_query(s, "forum_topics", {"q": "测试"})
        assert topics["columns"][0] == "ID" and len(topics["rows"]) == 1
        posts = run_query(s, "forum_posts", {"topic_id": tid[:8]})
        assert posts["columns"][0] == "ID" and posts["rows"]
