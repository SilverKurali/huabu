"""线下转账充值链路的写路径回归（2026-11-30 补，审计 6-2~6-5）。

这条链路决定"给不给钱、给多少"：用户提交工单 → 运营通过（发积分）或驳回。
之前零测试，也就是说"重复点通过会不会发两次积分""驳回会不会也发钱"这类问题，
只能靠人肉看代码。这里把四个不变量钉住：

1. 通过才加积分，且**加的正好是工单里的 credits**（走 Ledger，可对账）；
2. 同一张工单只能处理一次（重复通过 400，余额不变）——防重复发钱；
3. 驳回不加积分、不写 ledger，只留原因；
4. 用户能提交、能看自己的，但永远看不到别人的工单。
"""

import uuid

import pytest
from sqlalchemy import select

from app.models import Ledger, RechargeRequest, User

CREDITS = 300


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def alice_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "alice", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def bob_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _submit(client, headers, **over) -> dict:
    body = {"amount_cny": 30, "credits": CREDITS, "note": "已转账，请核对"}
    body.update(over)
    r = client.post("/api/billing/recharge", json=body, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


def _credits(session_factory, account: str) -> int:
    with session_factory() as s:
        return s.query(User).filter(User.account == account).one().credits


def test_submit_creates_pending_and_is_visible_only_to_owner(client, alice_headers, bob_headers):
    req = _submit(client, alice_headers)
    assert req["status"] == "pending"

    mine = client.get("/api/billing/recharges", headers=alice_headers).json()
    assert [r["id"] for r in mine] == [req["id"]]
    assert mine[0]["amount_cny"] == 30

    others = client.get("/api/billing/recharges", headers=bob_headers).json()
    assert others == [], "充值工单是隐私，不能出现在别人的列表里"


@pytest.mark.parametrize(
    "bad",
    [
        {"amount_cny": 0},
        {"amount_cny": -5},
        {"credits": 0},
        {"credits": 10_000_001},
        {"note": "x" * 201},
    ],
)
def test_submit_validates_bounds(client, alice_headers, bad):
    body = {"amount_cny": 30, "credits": CREDITS}
    body.update(bad)
    assert client.post("/api/billing/recharge", json=body, headers=alice_headers).status_code == 422


def test_approve_adds_exactly_the_requested_credits(
    client, alice_headers, admin_headers, session_factory
):
    before = _credits(session_factory, "alice")
    req = _submit(client, alice_headers)

    r = client.post(f"/api/admin/recharge-requests/{req['id']}/approve", headers=admin_headers)
    assert r.status_code == 200, r.text
    assert r.json()["credits_added"] == CREDITS
    assert r.json()["credits"] == before + CREDITS
    assert _credits(session_factory, "alice") == before + CREDITS

    with session_factory() as s:
        row = s.get(RechargeRequest, uuid.UUID(req["id"]))
        assert row.status == "approved"
        assert row.handled_at is not None
        assert row.operator_id is not None
        # 发积分必须走 Ledger，否则对账对不上
        led = s.scalars(
            select(Ledger).where(Ledger.ref_type == "recharge", Ledger.ref_id == req["id"])
        ).all()
    assert len(led) == 1
    # ledger.adjust 固定写 kind="adjust"，用 ref_type="recharge" 区分来源；
    # 幂等键是 (ref_type, ref_id, kind)，这也是"重复点通过不重复发钱"的第二道锁。
    assert led[0].kind == "adjust"
    assert led[0].amount == CREDITS
    assert str(led[0].operator_id) is not None


def test_approve_twice_does_not_pay_twice(client, alice_headers, admin_headers, session_factory):
    """重复点"通过"是最常见的误操作，必须只发一次钱。"""
    req = _submit(client, alice_headers)
    first = client.post(f"/api/admin/recharge-requests/{req['id']}/approve", headers=admin_headers)
    assert first.status_code == 200
    paid = _credits(session_factory, "alice")

    second = client.post(f"/api/admin/recharge-requests/{req['id']}/approve", headers=admin_headers)
    assert second.status_code == 400
    assert second.json()["code"] == "already_handled"
    assert _credits(session_factory, "alice") == paid, "第二次调用不许再加积分"


def test_reject_marks_status_without_paying(client, alice_headers, admin_headers, session_factory):
    before = _credits(session_factory, "alice")
    req = _submit(client, alice_headers)

    r = client.post(
        f"/api/admin/recharge-requests/{req['id']}/reject",
        json={"reason": "金额与截图不符"},
        headers=admin_headers,
    )
    assert r.status_code == 200
    assert r.json()["status"] == "rejected"
    assert _credits(session_factory, "alice") == before, "驳回绝对不许动余额"

    with session_factory() as s:
        row = s.get(RechargeRequest, uuid.UUID(req["id"]))
        assert row.status == "rejected"
        assert row.reject_reason == "金额与截图不符"
        assert row.handled_at is not None
        assert s.scalars(select(Ledger).where(Ledger.ref_id == req["id"])).all() == []

    # 驳回后再点通过也不行：终态不能被翻案
    again = client.post(f"/api/admin/recharge-requests/{req['id']}/approve", headers=admin_headers)
    assert again.status_code == 400
    assert _credits(session_factory, "alice") == before


def test_rejected_user_can_resubmit(client, alice_headers, admin_headers, session_factory):
    """被驳回后用户会重传截图重提交，这是一条真实业务路径。"""
    first = _submit(client, alice_headers)
    client.post(
        f"/api/admin/recharge-requests/{first['id']}/reject",
        json={"reason": "截图看不清"},
        headers=admin_headers,
    )
    before = _credits(session_factory, "alice")
    second = _submit(client, alice_headers, note="重新上传了清晰截图")
    assert second["id"] != first["id"]

    ok = client.post(f"/api/admin/recharge-requests/{second['id']}/approve", headers=admin_headers)
    assert ok.status_code == 200
    assert _credits(session_factory, "alice") == before + CREDITS


def test_unknown_ticket_is_404(client, admin_headers):
    ghost = uuid.uuid4()
    assert (
        client.post(f"/api/admin/recharge-requests/{ghost}/approve", headers=admin_headers).status_code
        == 404
    )
    assert (
        client.post(
            f"/api/admin/recharge-requests/{ghost}/reject", json={"reason": "x"}, headers=admin_headers
        ).status_code
        == 404
    )


def test_user_cannot_approve_own_ticket(client, alice_headers, session_factory):
    """最要紧的一条：用户不能自己给自己发积分。"""
    before = _credits(session_factory, "alice")
    req = _submit(client, alice_headers)

    assert (
        client.post(f"/api/admin/recharge-requests/{req['id']}/approve", headers=alice_headers).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/admin/recharge-requests/{req['id']}/reject", json={"reason": "x"}, headers=alice_headers
        ).status_code
        == 403
    )
    assert _credits(session_factory, "alice") == before


def test_admin_list_defaults_to_pending(client, alice_headers, admin_headers):
    pending = _submit(client, alice_headers)
    done = _submit(client, alice_headers)
    client.post(f"/api/admin/recharge-requests/{done['id']}/reject", json={"reason": "x"}, headers=admin_headers)

    rows = client.get("/api/admin/recharge-requests", headers=admin_headers).json()
    ids = [r["id"] for r in rows]
    assert pending["id"] in ids
    assert done["id"] not in ids, "默认只看待处理"
    assert all(r["account"] == "alice" for r in rows)

    all_rows = client.get("/api/admin/recharge-requests?status=", headers=admin_headers).json()
    assert {pending["id"], done["id"]} <= {r["id"] for r in all_rows}


def test_adjust_ledger_is_idempotent_on_same_ref(client, alice_headers, session_factory):
    """即使状态检查被绕过（并发点两次），Ledger 层也不许把同一张工单发两遍。"""
    from app.ledger import adjust

    with session_factory() as s:
        alice = s.query(User).filter(User.account == "alice").one()
        before = alice.credits
        first = adjust(s, alice, CREDITS, "recharge", "same-ticket-id")
        s.commit()
        after_first = s.query(User).filter(User.account == "alice").one().credits
        second = adjust(s, alice, CREDITS, "recharge", "same-ticket-id")
        s.commit()
        after_second = s.query(User).filter(User.account == "alice").one().credits

    assert after_first == before + CREDITS
    assert after_second == after_first, "同一 ref 第二次不许再加积分"
    assert str(first.id) == str(second.id), "应当返回同一条流水"
