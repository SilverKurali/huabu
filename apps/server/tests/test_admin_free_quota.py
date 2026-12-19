"""后台「免费额度」：运行时策略 + 人工发放 + 人工调整 + 审计。

为什么单独一组用例：把 ``DEFAULT_DAILY_GRANT = 40`` 这种写死的常量交给运营在后台改，
风险不在"表单能不能保存"，而在**改完之后发放与窗口判定是不是真的跟着变了**。
所以这里每条策略断言都落在 ``wallet`` 的真实行为上（daily_grant / grant_hour /
active_day / free_summary），而不是只回读一次 app_settings 就宣布生效。

时钟统一冻结在 Asia/Shanghai 09:00（窗口内），全程只碰内存 SQLite：
没有供应商、没有网络、不读 .env、不写付费钱包。
"""

import json
import uuid
from datetime import date, datetime
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import select

from app import free_policy, settings_store, wallet
from app.admin_control_models import AdminActionAudit
from app.models import Ledger, User

TZ = ZoneInfo("Asia/Shanghai")
OPEN_AT = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)
CLOSED_AT = datetime(2026, 10, 31, 3, 0, tzinfo=TZ)
TODAY = OPEN_AT.date()


@pytest.fixture(autouse=True)
def frozen_clock(monkeypatch):
    """免费窗口内；需要"窗口关闭"的用例自己再改 wallet.local_now。

    显式传入的时刻必须被尊重（``active_day(datetime(...))`` 这类断言靠它），
    所以 monkeypatch 的是"把参数当输入"的版本，而不是恒返回 OPEN_AT。
    """
    monkeypatch.setattr(
        wallet, "local_now", lambda now=None: (now or OPEN_AT).astimezone(TZ)
    )
    free_policy.invalidate()
    yield OPEN_AT
    free_policy.invalidate()


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        u.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _user(session_factory, account: str, status: str = "active", credits: int = 0) -> uuid.UUID:
    with session_factory() as s:
        u = User(account=account, password_hash="x", status=status, credits=credits)
        s.add(u)
        s.commit()
        return u.id


def _ledger(session_factory, user_id: uuid.UUID | None = None) -> list[Ledger]:
    with session_factory() as s:
        stmt = select(Ledger)
        if user_id is not None:
            stmt = stmt.where(Ledger.user_id == user_id)
        return list(s.scalars(stmt).all())


def _audits(session_factory) -> list[AdminActionAudit]:
    with session_factory() as s:
        return list(
            s.scalars(
                select(AdminActionAudit).order_by(AdminActionAudit.created_at.asc())
            ).all()
        )


# ---------------- 1. 策略读写 ----------------


def test_policy_defaults_come_from_config(client, admin_headers):
    res = client.get("/api/admin/free-quota/policy", headers=admin_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["enabled"] is True
    assert body["daily_grant"] == 40  # config.settings.free_daily_grant
    assert body["grant_hour"] == 7
    assert body["source"] == "config"
    assert body["defaults"] == {"daily_grant": 40, "grant_hour": 7}


def test_policy_put_persists_and_takes_effect(client, admin_headers, session_factory):
    res = client.put(
        "/api/admin/free-quota/policy",
        headers=admin_headers,
        json={"enabled": True, "daily_grant": 88, "grant_hour": 5},
    )
    assert res.status_code == 200, res.text
    assert res.json()["daily_grant"] == 88
    assert res.json()["source"] == "app_settings"

    # 落库：app_settings 里是 JSON 对象
    with session_factory() as s:
        raw = settings_store.get_setting(s, free_policy.POLICY_KEY)
    assert raw == {"enabled": True, "daily_grant": 88, "grant_hour": 5}

    # 真正生效：wallet 的额度与窗口判定都跟着变
    assert wallet.daily_grant() == 88
    assert wallet.grant_hour() == 5
    assert wallet.active_day(datetime(2026, 10, 31, 5, 0, tzinfo=TZ)) == TODAY
    assert wallet.active_day(datetime(2026, 10, 31, 4, 59, tzinfo=TZ)) is None

    # 再 GET 一次回读
    again = client.get("/api/admin/free-quota/policy", headers=admin_headers).json()
    assert (again["daily_grant"], again["grant_hour"], again["enabled"]) == (88, 5, True)


def test_policy_disable_closes_free_channel(client, admin_headers):
    client.put(
        "/api/admin/free-quota/policy",
        headers=admin_headers,
        json={"enabled": False},
    )
    assert wallet.free_channel_enabled() is False
    # 窗口判定直接关闸：即便在 09:00 也没有可用桶
    assert wallet.active_day(OPEN_AT) is None

    # 免费通道关闭后不能人工发放
    res = client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "all"},
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "free_channel_disabled"


@pytest.mark.parametrize(
    "payload,code",
    [
        ({"daily_grant": -1}, "invalid_daily_grant"),
        ({"daily_grant": 10_000_000}, "invalid_daily_grant"),
        ({"grant_hour": 24}, "invalid_grant_hour"),
        ({"grant_hour": -1}, "invalid_grant_hour"),
    ],
)
def test_policy_rejects_illegal_values(client, admin_headers, payload, code):
    res = client.put("/api/admin/free-quota/policy", headers=admin_headers, json=payload)
    assert res.status_code == 400, res.text
    assert res.json()["code"] == code
    # 非法值不得落库
    with_policy = client.get("/api/admin/free-quota/policy", headers=admin_headers).json()
    assert with_policy["source"] == "config"


def test_policy_rejects_wrong_types(client, admin_headers):
    res = client.put(
        "/api/admin/free-quota/policy",
        headers=admin_headers,
        json={"daily_grant": "很多"},
    )
    assert res.status_code == 422, res.text
    assert client.get("/api/admin/free-quota/policy", headers=admin_headers).json()[
        "source"
    ] == "config"


# ---------------- 2. 人工发放：幂等 ----------------


def test_grant_user_is_idempotent(client, admin_headers, session_factory):
    uid = _user(session_factory, "grant-me")

    first = client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uid)},
    )
    assert first.status_code == 200, first.text
    body = first.json()
    assert body == {
        "day": TODAY.isoformat(),
        "scope": "user",
        "requested": 1,
        "granted": 1,
        "skipped": 0,
        "amount_total": 40,
        "daily_grant": 40,
    }

    second = client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uid)},
    )
    assert second.status_code == 200, second.text
    again = second.json()
    assert (again["granted"], again["skipped"], again["amount_total"]) == (0, 1, 0)

    rows = _ledger(session_factory, uid)
    assert len(rows) == 1
    assert rows[0].kind == wallet.FREE_GRANT_KIND
    assert rows[0].amount == 40
    assert rows[0].bucket == TODAY.isoformat()
    assert rows[0].wallet == wallet.WALLET_FREE


def test_grant_unknown_user_is_404(client, admin_headers):
    res = client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uuid.uuid4())},
    )
    assert res.status_code == 404, res.text
    assert res.json()["code"] == "user_not_found"


def test_grant_scope_all_only_touches_today_bucket(client, admin_headers, session_factory):
    a = _user(session_factory, "all-a")
    b = _user(session_factory, "all-b")
    c = _user(session_factory, "all-c")
    disabled = _user(session_factory, "all-off", status="disabled")
    paid_user = _user(session_factory, "all-paid", credits=777)

    res = client.post(
        "/api/admin/free-quota/grant", headers=admin_headers, json={"scope": "all"}
    )
    assert res.status_code == 200, res.text
    body = res.json()
    # 停用账号不参与；付费余额 777 的账号也照发免费额度（两套钱包互不影响）。
    # 管理员本人也是"活跃用户"，一并发放（admin_headers 注册的 root + 4 个）。
    with session_factory() as s:
        root_id = s.query(User).filter(User.account == "root").one().id
    assert body["requested"] == 5
    # root 登录时 ``/api/me`` 的 free_summary 已经把当日额度物化过了，这一轮按幂等跳过
    assert body["granted"] == 4
    assert body["skipped"] == 1
    assert body["amount_total"] == 160

    rows = _ledger(session_factory)
    assert {r.user_id for r in rows} == {a, b, c, paid_user, root_id}
    assert disabled not in {r.user_id for r in rows}
    assert all(r.wallet == wallet.WALLET_FREE for r in rows)
    assert {r.bucket for r in rows} == {TODAY.isoformat()}
    assert all(r.ref_type == "free_grant" for r in rows)

    # 付费钱包一个字节都没动
    with session_factory() as s:
        assert s.get(User, paid_user).credits == 777
        assert s.get(User, a).credits == 0

    # 再发一轮：全部跳过，且不新增流水
    second = client.post(
        "/api/admin/free-quota/grant", headers=admin_headers, json={"scope": "all"}
    ).json()
    assert (second["granted"], second["skipped"], second["amount_total"]) == (0, 5, 0)
    assert len(_ledger(session_factory)) == 5


def test_grant_rejects_past_day(client, admin_headers, session_factory):
    _user(session_factory, "past-day")
    res = client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "all", "day": "2026-10-01"},
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "invalid_day"


def test_grant_rejects_unknown_scope(client, admin_headers):
    res = client.post(
        "/api/admin/free-quota/grant", headers=admin_headers, json={"scope": "everyone"}
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "invalid_scope"


def test_preview_counts_active_users(client, admin_headers, session_factory):
    _user(session_factory, "p-a")
    _user(session_factory, "p-b")
    _user(session_factory, "p-off", status="disabled")
    res = client.get("/api/admin/free-quota/preview", headers=admin_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    # p-off 是停用账号，不参与；加上 admin_headers 注册的 root（管理员也算活跃用户）
    assert body["users"] == 3
    assert body["daily_grant"] == 40
    assert body["amount_total"] == 120
    assert body["day"] == TODAY.isoformat()


# ---------------- 3. 人工调整（测试用） ----------------


def test_adjust_up_and_down(client, admin_headers, session_factory):
    uid = _user(session_factory, "adjust-me")
    client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uid)},
    )

    up = client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": 15, "note": "压测加额度"},
    )
    assert up.status_code == 200, up.text
    assert up.json()["balance_before"] == 40
    assert up.json()["balance_after"] == 55

    down = client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": -5, "note": "压测回退"},
    )
    assert down.status_code == 200, down.text
    assert down.json()["balance_after"] == 50

    # 余额按日期桶算：与 wallet 的余额口径一致
    with session_factory() as s:
        assert wallet.free_balance(s, uid, TODAY) == 50

    rows = [r for r in _ledger(session_factory, uid) if r.kind == wallet.FREE_ADJUST_KIND]
    assert len(rows) == 2
    assert all(r.ref_type == "manual_adjust" for r in rows)
    assert len({r.ref_id for r in rows}) == 2  # 每次一条新 uuid，不会撞唯一键
    assert {r.note for r in rows} == {"压测加额度", "压测回退"}
    # 绝不转成付费积分
    with session_factory() as s:
        assert s.get(User, uid).credits == 0


def test_adjust_cannot_go_negative(client, admin_headers, session_factory):
    uid = _user(session_factory, "neg-me")
    client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uid)},
    )

    res = client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": -41, "note": "想调成负数"},
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "balance_would_be_negative"

    # 被拒之后不得留下任何流水，余额仍是 40
    with session_factory() as s:
        assert wallet.free_balance(s, uid, TODAY) == 40
    assert [r for r in _ledger(session_factory, uid) if r.kind == wallet.FREE_ADJUST_KIND] == []


def test_adjust_requires_note(client, admin_headers, session_factory):
    uid = _user(session_factory, "note-me")
    for payload in ({"note": ""}, {"note": "   "}, {"note": None}):
        body = {"user_id": str(uid), "amount": 5, **payload}
        res = client.post("/api/admin/free-quota/adjust", headers=admin_headers, json=body)
        assert res.status_code in (400, 422), res.text


def test_adjust_rejects_zero_amount(client, admin_headers, session_factory):
    uid = _user(session_factory, "zero-me")
    res = client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": 0, "note": "空操作"},
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "invalid_amount"


def test_adjust_before_window_is_rejected(client, admin_headers, session_factory, monkeypatch):
    uid = _user(session_factory, "early-me")
    monkeypatch.setattr(wallet, "local_now", lambda now=None: CLOSED_AT.astimezone(TZ))
    res = client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": 10, "note": "凌晨测试"},
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "window_closed"


# ---------------- 4. 审计 ----------------


def test_writes_are_audited(client, admin_headers, session_factory):
    uid = _user(session_factory, "audit-me")

    assert client.put(
        "/api/admin/free-quota/policy",
        headers=admin_headers,
        json={"daily_grant": 33, "grant_hour": 6},
    ).status_code == 200
    assert client.post(
        "/api/admin/free-quota/grant",
        headers=admin_headers,
        json={"scope": "user", "user_id": str(uid)},
    ).status_code == 200
    assert client.post(
        "/api/admin/free-quota/adjust",
        headers=admin_headers,
        json={"user_id": str(uid), "amount": 7, "note": "审计留痕"},
    ).status_code == 200

    rows = _audits(session_factory)
    actions = [r.action for r in rows]
    assert actions == [
        "free_quota.policy_update",
        "free_quota.grant",
        "free_quota.adjust",
    ]
    assert all(r.source == "manual" for r in rows)
    assert all(r.actor_account == "root" for r in rows)
    assert all(r.status == "executed" for r in rows)
    assert all(r.proposal_id is None for r in rows)

    policy_changes = json.loads(rows[0].changes_json)
    assert policy_changes[0]["field"] == "daily_grant"
    assert policy_changes[0]["before"] == 40
    assert policy_changes[0]["after"] == 33

    grant_changes = json.loads(rows[1].changes_json)[0]
    assert grant_changes["granted"] == 1
    assert grant_changes["amount_total"] == 33  # 用的是新策略额度

    adjust_changes = json.loads(rows[2].changes_json)[0]
    assert adjust_changes["amount"] == 7
    assert adjust_changes["balance_after"] == 40  # 33 发放 + 7 调整
    assert adjust_changes["note"] == "审计留痕"

    # 后台页面的"最近操作"读的就是这三条
    listed = client.get("/api/admin/free-quota/audits?limit=10", headers=admin_headers).json()
    assert [i["action"] for i in listed["items"]] == [
        "free_quota.adjust",
        "free_quota.grant",
        "free_quota.policy_update",
    ]


# ---------------- 5. 权限 ----------------


@pytest.mark.parametrize(
    "method,path,payload",
    [
        ("get", "/api/admin/free-quota/policy", None),
        ("put", "/api/admin/free-quota/policy", {"daily_grant": 10}),
        ("post", "/api/admin/free-quota/grant", {"scope": "all"}),
        ("post", "/api/admin/free-quota/adjust", {"user_id": str(uuid.uuid4()), "amount": 1, "note": "x"}),
        ("get", "/api/admin/free-quota/preview", None),
        ("get", "/api/admin/free-quota/audits", None),
        ("get", "/api/admin/free-quota/user?account=alice", None),
    ],
)
def test_requires_admin(client, auth_headers, method, path, payload):
    res = getattr(client, method)(path, headers=auth_headers, **({"json": payload} if payload else {}))
    assert res.status_code == 403, res.text
