import uuid

import pytest

from app.models import Model, RechargeRequest, User


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        u.credits = 0
        s.commit()
    token = client.post("/api/auth/login", json={"account": "root", "password": "secret123"}).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_non_admin_forbidden(client, auth_headers):
    assert client.get("/api/admin/overview", headers=auth_headers).status_code == 403
    assert client.get("/api/admin/users", headers=auth_headers).status_code == 403


def test_overview_counts(client, admin_headers, session_factory):
    reg = client.post("/api/auth/register", json={"account": "user1", "password": "secret123"})
    r = client.get("/api/admin/overview", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    # 新版结构：todo / health / money / users / issues
    assert {"todo", "health", "money", "users", "issues"} <= body.keys()
    assert body["users"]["total"] >= 2
    assert body["health"]["today_tasks"] == 0


def test_list_users_and_search(client, admin_headers):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    r = client.get("/api/admin/users?q=ali", headers=admin_headers)
    assert r.status_code == 200
    items = r.json()["items"]
    assert len(items) == 1
    assert items[0]["account"] == "alice"


def test_grant_credits_writes_ledger(client, admin_headers, session_factory):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    with session_factory() as s:
        uid = s.query(User).filter(User.account == "alice").one().id

    r = client.post(
        f"/api/admin/users/{uid}/credits",
        json={"amount": 500, "reason": "首充赠送"},
        headers=admin_headers,
    )
    assert r.status_code == 200
    assert r.json()["credits"] == 500

    from app.models import Ledger

    with session_factory() as s:
        # 只取付费钱包的那一条：07:00 之后同一用户还会有一条当日常规 free_grant，
        # 它属于免费钱包，不能和"手工发放 500 分"混在一个 .one() 里。
        entry = (
            s.query(Ledger)
            .filter(Ledger.user_id == uid, Ledger.wallet == "paid")
            .one()
        )
        assert entry.kind == "adjust"
        assert entry.amount == 500
        assert entry.note == "首充赠送"


def test_grant_negative_beyond_balance_rejected(client, admin_headers, session_factory):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    with session_factory() as s:
        uid = s.query(User).filter(User.account == "alice").one().id
    r = client.post(
        f"/api/admin/users/{uid}/credits", json={"amount": -100}, headers=admin_headers
    )
    assert r.status_code == 400
    assert r.json()["code"] == "insufficient_credits"


def test_disable_user_blocks_login(client, admin_headers, session_factory):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    with session_factory() as s:
        uid = s.query(User).filter(User.account == "alice").one().id
    assert client.patch(f"/api/admin/users/{uid}", json={"status": "disabled"}, headers=admin_headers).status_code == 200
    r = client.post("/api/auth/login", json={"account": "alice", "password": "secret123"})
    assert r.status_code == 401


def test_recharge_flow(client, admin_headers, auth_headers, session_factory):
    # 用户提交工单
    r = client.post(
        "/api/admin/recharge-requests",
        json={"amount_cny": 100, "credits": 10000, "note": "微信转账"},
        headers=auth_headers,
    )
    assert r.status_code == 201
    req_id = r.json()["id"]

    # 后台看到待办
    pending = client.get("/api/admin/recharge-requests?status=pending", headers=admin_headers).json()
    assert len(pending) == 1
    assert pending[0]["amount_cny"] == 100

    # 批准 → 用户到账
    ok = client.post(f"/api/admin/recharge-requests/{req_id}/approve", headers=admin_headers)
    assert ok.status_code == 200
    assert ok.json()["credits_added"] == 10000

    me = client.get("/api/me", headers=auth_headers).json()
    assert me["credits"] == 10000

    # 重复批准被拒
    again = client.post(f"/api/admin/recharge-requests/{req_id}/approve", headers=admin_headers)
    assert again.status_code == 400
    assert again.json()["code"] == "already_handled"


def test_reject_recharge(client, admin_headers, auth_headers):
    r = client.post(
        "/api/admin/recharge-requests",
        json={"amount_cny": 50, "credits": 5000},
        headers=auth_headers,
    )
    req_id = r.json()["id"]
    out = client.post(
        f"/api/admin/recharge-requests/{req_id}/reject", json={"reason": "未收到转账"}, headers=admin_headers
    )
    assert out.status_code == 200
    me = client.get("/api/me", headers=auth_headers).json()
    assert me["credits"] == 0


def test_model_rate_update(client, admin_headers, session_factory):
    from sqlalchemy import select

    with session_factory() as s:
        if not s.scalar(select(Model).where(Model.id == "m-rate")):
            s.add(Model(id="m-rate", provider="laozhang", display_name="M", kind="image", credit_rate=10))
            s.commit()
    r = client.put("/api/admin/models/m-rate", json={"credit_rate": 25, "enabled": False}, headers=admin_headers)
    assert r.status_code == 200
    assert r.json()["credit_rate"] == 25
    with session_factory() as s:
        m = s.scalar(select(Model).where(Model.id == "m-rate"))
        assert m.credit_rate == 25
        assert m.enabled is False


def test_usage_buckets(client, admin_headers):
    r = client.get("/api/admin/usage?days=7", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    # 新版返回 totals / daily / by_model / by_provider 四块
    assert body["range_days"] == 7
    assert {"totals", "daily", "by_model", "by_provider"} <= body.keys()
    assert {"tasks", "credits", "total_tokens", "success_rate"} <= body["totals"].keys()
