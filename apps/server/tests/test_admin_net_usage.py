"""后台"净消耗"口径回归：付费钱包 + 任务/Agent 引用的 consume/adjust/refund 净额。

复现的 bug（/tmp/huabu-dual-wallet-proof.py）：文本模型 credit_rate=5 预扣 5，
实际结算 20，settlement 补扣 15 —— 用户实扣 20，后台旧口径只累加 kind='consume'，
于是概览显示 5。这里把每一种真实账本组合都钉住：

- 预扣 + 补扣 = 实扣（允许把余额扣成负数的欠款也算实扣）；
- 任务失败全退 → 净额 0（退款不能被算成收入，也不能残留预扣）；
- Agent 走 ref_type='agent'，与任务同口径；
- 充值（ref_type='recharge'）与后台手工调整（ref_type='manual'）不是消耗；
- 免费额度（wallet='free'）只报积分数，绝不折算成人民币；
- 历史账本行 wallet 为 NULL 时按 paid 处理。

全部跑在 conftest 的内存 SQLite 上，写账本用生产原语（app.ledger / app.wallet），
不手搓 Ledger 行——这样 wallet 默认值、幂等键这些真实行为都被覆盖到。
"""

import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import select

from app import ledger, wallet
from app.config import settings
from app.models import Ledger, User

TZ = ZoneInfo("Asia/Shanghai")
#: 免费窗口内（07:00 之后）；本文件的重心是付费净额，冻结时钟只为让免费额度可确定。
OPEN_AT = datetime(2026, 10, 31, 9, 0, tzinfo=TZ)


@pytest.fixture(autouse=True)
def frozen_clock(monkeypatch):
    monkeypatch.setattr(wallet, "local_now", lambda now=None: OPEN_AT.astimezone(TZ))
    return OPEN_AT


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


# ------------------------------------------------------------------ 造数据


def _register(client, session_factory, account: str, credits: int = 0) -> uuid.UUID:
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == account).one()
        u.credits = credits
        s.commit()
        return u.id


def _prepay(session_factory, uid, amount, ref_id, ref_type="task"):
    """预扣：生产原语 ledger.consume（wallet 走列默认值 paid）。"""
    with session_factory() as s:
        ledger.consume(s, s.get(User, uid), amount, ref_type, ref_id)
        s.commit()


def _supplement(session_factory, uid, amount, ref_id, ref_type="task"):
    """结算补扣：生产原语 charge_task_supplement（允许扣成负数）。"""
    with session_factory() as s:
        ledger.charge_task_supplement(s, s.get(User, uid), amount, ref_type, ref_id)
        s.commit()


def _refund(session_factory, uid, amount, ref_id, ref_type="task"):
    """失败退款：生产原语 ledger.refund。"""
    with session_factory() as s:
        ledger.refund(s, s.get(User, uid), amount, ref_type, ref_id)
        s.commit()


def _free_spend(session_factory, uid, amount, ref_id):
    """免费通道扣分：生产原语 wallet.charge_free（顺带物化当日发放）。"""
    with session_factory() as s:
        wallet.charge_free(s, uid, amount, "task", ref_id)
        s.commit()


def _free_refund(session_factory, uid, amount, ref_id, bucket):
    with session_factory() as s:
        wallet.refund_free(s, uid, amount, "task", ref_id, bucket)
        s.commit()


def _manual_adjust(session_factory, uid, amount, ref_id):
    """后台手工调整：ledger.adjust(ref_type='manual')。"""
    with session_factory() as s:
        ledger.adjust(s, s.get(User, uid), amount, "manual", ref_id)
        s.commit()


def _recharge(session_factory, uid, amount, ref_id):
    """充值到账：ledger.adjust(ref_type='recharge')。"""
    with session_factory() as s:
        ledger.adjust(s, s.get(User, uid), amount, "recharge", ref_id)
        s.commit()


def _overview(client, headers):
    resp = client.get("/api/admin/overview", headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _user_row(client, headers, account):
    resp = client.get(f"/api/admin/users?q={account}", headers=headers)
    assert resp.status_code == 200, resp.text
    return next(x for x in resp.json()["items"] if x["account"] == account)


# ------------------------------------------------------------------ 核心：预扣+补扣=实扣


def test_overview_and_user_row_report_prepay_plus_supplement(
    client, admin_headers, session_factory
):
    """预扣 5 + 补扣 15 = 实扣 20：概览与用户行都必须报 20，而不是 5。"""
    uid = _register(client, session_factory, "payer", credits=5)
    _prepay(session_factory, uid, 5, "task-prepaid-extra")
    _supplement(session_factory, uid, 15, "task-prepaid-extra")

    money = _overview(client, admin_headers)["money"]
    assert money["today_credits"] == 20
    assert money["today_cny"] == round(20 * settings.credit_cny, 2)

    row = _user_row(client, admin_headers, "payer")
    assert row["credits_spent"] == 20
    # 补扣把余额扣成了欠款 15：欠款是实扣，不能被截断成 0
    assert row["credits"] == -15

    # 免费额度没有被动过，也不参与金额
    assert row["free_credits"] == 40
    assert money["today_free_credits"] == 0


def test_failed_task_full_refund_is_net_zero(client, admin_headers, session_factory):
    """任务失败全退：consume 与 refund 相抵，净额 0（退款不算收入）。"""
    uid = _register(client, session_factory, "failure", credits=50)
    _prepay(session_factory, uid, 7, "task-failed")
    _refund(session_factory, uid, 7, "task-failed")

    money = _overview(client, admin_headers)["money"]
    assert money["today_credits"] == 0
    assert money["today_cny"] == 0.0
    assert _user_row(client, admin_headers, "failure")["credits_spent"] == 0
    assert _user_row(client, admin_headers, "failure")["credits"] == 50


def test_agent_reference_uses_the_same_net_rule(client, admin_headers, session_factory):
    """Agent 预扣 2 + 补扣 3 = 5，ref_type='agent' 必须与任务同口径。"""
    uid = _register(client, session_factory, "agentuser", credits=2)
    _prepay(session_factory, uid, 2, "agent-call-1", ref_type="agent")
    _supplement(session_factory, uid, 3, "agent-call-1", ref_type="agent")

    assert _overview(client, admin_headers)["money"]["today_credits"] == 5
    assert _user_row(client, admin_headers, "agentuser")["credits_spent"] == 5


# ------------------------------------------------------------------ 混合场景：全部同时存在


def test_mixed_rows_aggregate_paid_only_and_exclude_recharge_and_manual(
    client, admin_headers, session_factory
):
    """付费预扣/补扣/退款 + Agent + 免费 + 充值 + 手工调整 + 历史 NULL 同时存在。"""
    uid = _register(client, session_factory, "mixed", credits=100)
    # 成功的付费任务：5 + 15 = 20
    _prepay(session_factory, uid, 5, "task-ok")
    _supplement(session_factory, uid, 15, "task-ok")
    # 失败全退的付费任务：7 - 7 = 0
    _prepay(session_factory, uid, 7, "task-bad")
    _refund(session_factory, uid, 7, "task-bad")
    # Agent：2 + 3 = 5
    _prepay(session_factory, uid, 2, "agent-ok", ref_type="agent")
    _supplement(session_factory, uid, 3, "agent-ok", ref_type="agent")
    # 免费额度消耗：不进金额
    _free_spend(session_factory, uid, 3, "task-free")
    # 充值与后台手工调整：都不是消耗
    _recharge(session_factory, uid, 400, "recharge-1")
    _manual_adjust(session_factory, uid, -50, "manual-1")
    # 历史账本行：wallet 为 NULL 时按 paid 处理（升级前遗留数据）
    with session_factory() as s:
        s.add(
            Ledger(
                user_id=uid,
                kind="consume",
                amount=-4,
                balance_after=0,
                ref_type="task",
                ref_id="task-legacy-null",
                wallet=None,
            )
        )
        s.commit()

    money = _overview(client, admin_headers)["money"]
    # 20 + 0 + 5 + 4(NULL→paid) = 29；3 分免费、400 充值、-50 手工调整都不在内
    assert money["today_credits"] == 29
    assert money["today_cny"] == round(29 * settings.credit_cny, 2)
    assert money["today_free_credits"] == 3

    row = _user_row(client, admin_headers, "mixed")
    assert row["credits_spent"] == 29
    assert row["free_credits_spent"] == 3
    # 100 + 400(充值) - 50(手工调整) - 25(任务/Agent 实扣) = 425
    # 历史 NULL 行是直接抄进账本的旧数据，不改 users.credits，所以余额里不含那 4 分
    assert row["credits"] == 425
    assert row["free_credits"] == 37


def test_historical_null_wallet_defaults_to_paid(client, admin_headers, session_factory):
    """只有历史 NULL 行时也按 paid 计入净消耗；NULL 的充值/手工调整仍被排除。"""
    uid = _register(client, session_factory, "legacy", credits=0)
    with session_factory() as s:
        s.add_all(
            [
                Ledger(
                    user_id=uid,
                    kind="consume",
                    amount=-4,
                    balance_after=0,
                    ref_type="task",
                    ref_id="legacy-consume",
                    wallet=None,
                ),
                Ledger(
                    user_id=uid,
                    kind="adjust",
                    amount=-6,
                    balance_after=-6,
                    ref_type="task",
                    ref_id="legacy-supplement",
                    wallet=None,
                ),
                Ledger(
                    user_id=uid,
                    kind="adjust",
                    amount=100,
                    balance_after=94,
                    ref_type="manual",
                    ref_id="legacy-manual",
                    wallet=None,
                ),
                Ledger(
                    user_id=uid,
                    kind="adjust",
                    amount=500,
                    balance_after=594,
                    ref_type="recharge",
                    ref_id="legacy-recharge",
                    wallet=None,
                ),
            ]
        )
        s.commit()

    assert _overview(client, admin_headers)["money"]["today_credits"] == 10
    row = _user_row(client, admin_headers, "legacy")
    assert row["credits_spent"] == 10


def test_free_only_user_never_converts_to_money(client, admin_headers, session_factory):
    """只用了免费额度的用户：金额口径 0，免费积分单独报，绝不折算人民币。"""
    uid = _register(client, session_factory, "freebee", credits=0)
    _free_spend(session_factory, uid, 3, "task-free-1")
    # 免费任务失败退款回原桶：净消耗 3 - 3 = 0
    _free_refund(session_factory, uid, 3, "task-free-1", "2026-10-31")

    money = _overview(client, admin_headers)["money"]
    assert money["today_credits"] == 0
    assert money["today_cny"] == 0.0
    assert money["today_free_credits"] == 0
    row = _user_row(client, admin_headers, "freebee")
    assert row["credits_spent"] == 0
    assert row["free_credits_spent"] == 0
    assert row["free_credits"] == 40


def test_free_rows_are_counted_but_never_in_cny(client, admin_headers, session_factory):
    """成功用掉的免费积分被单独计数，但 credits / cny 一分都不加。"""
    uid = _register(client, session_factory, "freeuser", credits=0)
    _free_spend(session_factory, uid, 3, "task-free-ok")

    money = _overview(client, admin_headers)["money"]
    assert money["today_credits"] == 0
    assert money["today_cny"] == 0.0
    assert money["today_free_credits"] == 3
    assert _user_row(client, admin_headers, "freeuser")["free_credits_spent"] == 3


def test_previous_window_uses_the_same_net_rule(client, admin_headers, session_factory):
    """上一窗口同样按净额算：credits_delta 才是有意义的环比。"""
    uid = _register(client, session_factory, "delta", credits=100)
    _prepay(session_factory, uid, 5, "task-today")
    _supplement(session_factory, uid, 15, "task-today")

    # 上一窗口（24~48h 前）：预扣 5 + 补扣 5 = 10
    old = datetime.now(timezone.utc) - timedelta(hours=36)
    with session_factory() as s:
        entries = [
            Ledger(
                user_id=uid,
                kind="consume",
                amount=-5,
                balance_after=95,
                ref_type="task",
                ref_id="task-yesterday",
                wallet="paid",
                created_at=old,
            ),
            Ledger(
                user_id=uid,
                kind="adjust",
                amount=-5,
                balance_after=90,
                ref_type="task",
                ref_id="task-yesterday",
                wallet="paid",
                created_at=old,
            ),
            # 上一窗口的充值不是消耗
            Ledger(
                user_id=uid,
                kind="adjust",
                amount=1000,
                balance_after=1090,
                ref_type="recharge",
                ref_id="recharge-yesterday",
                wallet="paid",
                created_at=old,
            ),
        ]
        s.add_all(entries)
        s.commit()

    money = _overview(client, admin_headers)["money"]
    assert money["today_credits"] == 20
    # (20 - 10) / 10 = 1.0
    assert money["credits_delta"] == 1.0
    # 用户行的累计消耗跨窗口累加：20 + 10
    assert _user_row(client, admin_headers, "delta")["credits_spent"] == 30


def test_user_rows_attribute_spending_per_user(client, admin_headers, session_factory):
    """每人只算自己的：A 的补扣不能算到 B 头上。"""
    a = _register(client, session_factory, "spender-a", credits=10)
    b = _register(client, session_factory, "spender-b", credits=10)
    _prepay(session_factory, a, 5, "task-a")
    _supplement(session_factory, a, 15, "task-a")
    _prepay(session_factory, b, 10, "task-b")

    assert _user_row(client, admin_headers, "spender-a")["credits_spent"] == 20
    assert _user_row(client, admin_headers, "spender-b")["credits_spent"] == 10
    assert _overview(client, admin_headers)["money"]["today_credits"] == 30


def test_response_shape_is_preserved(client, admin_headers, session_factory):
    """原有响应 shape 不变，新字段只是追加，老前端不用改。"""
    _register(client, session_factory, "shape", credits=0)
    body = _overview(client, admin_headers)
    assert {"todo", "health", "money", "users", "issues"} <= body.keys()
    money = body["money"]
    assert {"today_credits", "today_cny", "credits_delta", "week_recharged_cny"} <= money.keys()
    # 追加字段：免费消耗单独计数、不折算
    assert "today_free_credits" in money
    assert isinstance(money["today_free_credits"], int)

    row = _user_row(client, admin_headers, "shape")
    assert {"id", "account", "role", "credits", "free_credits", "status", "created_at",
            "task_count", "credits_spent"} <= row.keys()
    assert "free_credits_spent" in row
