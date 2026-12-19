"""账本体检（``/api/admin/ledger/health``）的 8 条规则：每条都验"命中"与"不命中"两侧。

红→绿的证据在用例名里写明：``test_<rule>_clean_when_*``（不命中）与
``test_<rule>_flags_*``（命中）。两个方向都要跑，否则"规则永远返回 0"也会显示通过。

全部使用内存临时库 + 直接 INSERT 夹具：不碰演示库、不调供应商、不写任何业务状态。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.models import Task, User


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def make_admin(client, session_factory, account="root"):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        user = s.query(User).filter(User.account == account).one()
        user.role = "admin"
        user.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def admin_headers(client, session_factory):
    return make_admin(client, session_factory)


@pytest.fixture()
def health(client, admin_headers):
    """体检结果按规则名索引，省得每个用例重复翻一遍列表。"""

    def _call(**params):
        r = client.get("/api/admin/ledger/health", headers=admin_headers, params=params)
        assert r.status_code == 200, r.text
        body = r.json()
        return body, {item["rule"]: item for item in body["rules"]}

    return _call


@pytest.fixture()
def user_factory(session_factory):
    """建一个用户（默认余额 0），返回 id。"""

    def _make(account="u1", credits=0):
        with session_factory() as s:
            user = User(account=account, password_hash="x", role="user", credits=credits)
            s.add(user)
            s.commit()
            return user.id

    return _make


@pytest.fixture()
def ledger_factory(session_factory):
    """插一条流水；``created_at`` 默认"现在"，``wallet`` 默认付费。"""

    def _add(user_id, *, kind="consume", amount=-1, balance_after=0, ref_type="task",
             ref_id=None, wallet="paid", bucket=None, note=None, operator_id=None,
             created_at=None):
        from app.models import Ledger

        with session_factory() as s:
            row = Ledger(
                user_id=user_id,
                kind=kind,
                amount=amount,
                balance_after=balance_after,
                ref_type=ref_type,
                ref_id=ref_id or uuid.uuid4().hex,
                wallet=wallet,
                bucket=bucket,
                note=note,
                operator_id=operator_id,
                created_at=created_at or _utcnow(),
            )
            s.add(row)
            s.commit()
            return row.id

    return _add


# --------------------------------------------------------------------------- #
# 接口外壳
# --------------------------------------------------------------------------- #


def test_health_requires_admin(client, auth_headers):
    assert client.get("/api/admin/ledger/health", headers=auth_headers).status_code == 403
    assert client.get("/api/admin/ledger/health").status_code == 401


def test_health_returns_eight_rules_with_window(health):
    body, by_rule = health()
    assert [item["rule"] for item in body["rules"]] == [
        "balance_gap",
        "user_drift",
        "bucket_cross_day",
        "free_without_bucket",
        "zero_or_huge",
        "adjust_no_operator",
        "task_unbalanced",
        "dup_grant",
    ]
    assert body["window"] == "7d"
    assert body["date_from"] and body["date_to"]
    for item in body["rules"]:
        assert item["severity"] in ("high", "medium", "low")
        assert item["title"] and item["hint"]
        assert isinstance(item["count"], int) and item["count"] >= 0
        assert isinstance(item["sample_ids"], list)
        assert item["count_capped"] is False


def test_health_reports_scanned_row_total(health, user_factory, ledger_factory):
    """汇总行要能说"这一窗扫了多少条流水"，所以 /health 得带上窗口内行数。

    造 3 条窗口内 + 1 条窗口外，断言 window_total 只数窗口内那 3 条
    （窗口外的行用 2020 年的时间戳，不落在默认近 7 天里）。
    """
    # 先扫一次拿基线：测试库里可能已有别人的行（例如管理员的当天免费额度）
    baseline, _ = health()
    user_id = user_factory(account="scan-scope")
    for _ in range(3):
        ledger_factory(user_id, amount=-1, balance_after=0)
    ledger_factory(
        user_id,
        amount=-1,
        balance_after=0,
        created_at=datetime(2020, 1, 1, tzinfo=timezone.utc),
    )

    body, _ = health()
    assert body["window_total"] == baseline["window_total"] + 3
    assert body["window_total_capped"] is False


def test_health_detail_unknown_rule_is_404(client, admin_headers):
    r = client.get("/api/admin/ledger/health/nope", headers=admin_headers)
    assert r.status_code == 404
    # 自定义 handler 把 detail 展开：错误码在 body["code"]
    assert r.json()["code"] == "unknown_rule"
    assert "balance_gap" in r.json()["rules"]


# --------------------------------------------------------------------------- #
# 1. balance_gap
# --------------------------------------------------------------------------- #


def test_balance_gap_clean_when_chain_adds_up(health, user_factory, ledger_factory):
    uid = user_factory("chain", credits=8)
    base = _utcnow() - timedelta(minutes=30)
    ledger_factory(uid, amount=-10, balance_after=90, created_at=base)
    ledger_factory(uid, amount=-2, balance_after=88, created_at=base + timedelta(minutes=1))
    ledger_factory(uid, amount=+5, balance_after=93, created_at=base + timedelta(minutes=2))
    body, by_rule = health()
    assert by_rule["balance_gap"]["count"] == 0
    assert body["clean"] is True or by_rule["balance_gap"]["count"] == 0


def test_balance_gap_flags_broken_chain(health, user_factory, ledger_factory):
    uid = user_factory("broken", credits=0)
    base = _utcnow() - timedelta(minutes=30)
    ledger_factory(uid, amount=-10, balance_after=90, created_at=base)
    # 90 - 2 = 88，但结余写成 70 → 跳账
    bad = ledger_factory(uid, amount=-2, balance_after=70, created_at=base + timedelta(minutes=1))
    _body, by_rule = health()
    assert by_rule["balance_gap"]["count"] == 1
    assert str(bad) in by_rule["balance_gap"]["sample_ids"]


def test_balance_gap_ignores_new_free_bucket(health, user_factory, ledger_factory):
    """免费钱包换日期桶时"上一行"在语义上不存在，不能算跳账。"""
    uid = user_factory("bucket", credits=0)
    ledger_factory(uid, kind="free_grant", amount=40, balance_after=40, ref_type="free_grant",
                   ref_id="g-day1", wallet="free", bucket="2026-11-28")
    ledger_factory(uid, kind="free_grant", amount=40, balance_after=40, ref_type="free_grant",
                   ref_id="g-day2", wallet="free", bucket="2026-11-29")
    _body, by_rule = health()
    assert by_rule["balance_gap"]["count"] == 0


# --------------------------------------------------------------------------- #
# 2. user_drift
# --------------------------------------------------------------------------- #


def test_user_drift_clean_when_credits_match_last_row(health, user_factory, ledger_factory):
    uid = user_factory("match", credits=88)
    ledger_factory(uid, amount=-12, balance_after=88)
    _body, by_rule = health()
    assert by_rule["user_drift"]["count"] == 0


def test_user_drift_flags_credits_edited_outside_ledger(health, user_factory, ledger_factory):
    uid = user_factory("drift", credits=999)  # 有人直接改了 users.credits
    last = ledger_factory(uid, amount=-12, balance_after=88)
    _body, by_rule = health()
    assert by_rule["user_drift"]["count"] == 1
    # 命中的是"证据行"：该用户最后一条付费流水，点进去能看到具体数字
    assert str(last) in by_rule["user_drift"]["sample_ids"]


# --------------------------------------------------------------------------- #
# 3. bucket_cross_day
# --------------------------------------------------------------------------- #


def test_bucket_cross_day_clean_when_bucket_matches_shanghai_day(
    health, user_factory, ledger_factory
):
    uid = user_factory("ok-bucket", credits=0)
    # 2026-11-29 03:00 UTC = 2026-11-29 11:00 上海 → 桶必须是 2026-11-29
    moment = datetime(2026, 11, 29, 3, 0, tzinfo=timezone.utc)
    ledger_factory(uid, kind="free_grant", amount=40, balance_after=40, ref_type="free_grant",
                   ref_id="b1", wallet="free", bucket="2026-11-29", created_at=moment)
    body, by_rule = health(date_from="2026-11-01", date_to="2026-11-30")
    assert by_rule["bucket_cross_day"]["count"] == 0


def test_bucket_cross_day_flags_wrong_bucket(health, user_factory, ledger_factory):
    uid = user_factory("bad-bucket", credits=0)
    moment = datetime(2026, 11, 29, 3, 0, tzinfo=timezone.utc)
    bad = ledger_factory(uid, kind="free_grant", amount=40, balance_after=40,
                         ref_type="free_grant", ref_id="b2", wallet="free",
                         bucket="2026-11-28", created_at=moment)
    _body, by_rule = health(date_from="2026-11-01", date_to="2026-11-30")
    assert by_rule["bucket_cross_day"]["count"] == 1
    assert str(bad) in by_rule["bucket_cross_day"]["sample_ids"]


# --------------------------------------------------------------------------- #
# 4. free_without_bucket
# --------------------------------------------------------------------------- #


def test_free_without_bucket_clean_when_free_rows_have_buckets(
    health, user_factory, ledger_factory
):
    uid = user_factory("fwb-ok", credits=0)
    ledger_factory(uid, kind="free_grant", amount=40, balance_after=40, ref_type="free_grant",
                   ref_id="g1", wallet="free", bucket="2026-11-29")
    ledger_factory(uid, kind="free_consume", amount=-2, balance_after=38, ref_type="task",
                   ref_id="t-fwb-ok", wallet="free", bucket="2026-11-29")
    _body, by_rule = health()
    assert by_rule["free_without_bucket"]["count"] == 0


def test_free_without_bucket_flags_missing_bucket_and_wrong_wallet(
    health, user_factory, ledger_factory
):
    uid = user_factory("fwb-bad", credits=0)
    no_bucket = ledger_factory(uid, kind="free_grant", amount=40, balance_after=40,
                               ref_type="free_grant", ref_id="g2", wallet="free", bucket=None)
    wrong_wallet = ledger_factory(uid, kind="consume", amount=-2, balance_after=38,
                                  ref_type="task", ref_id="t-fwb-bad", wallet="free",
                                  bucket="2026-11-29")
    _body, by_rule = health()
    hits = set(by_rule["free_without_bucket"]["sample_ids"])
    assert by_rule["free_without_bucket"]["count"] == 2
    assert {str(no_bucket), str(wrong_wallet)} == hits


# --------------------------------------------------------------------------- #
# 5. zero_or_huge
# --------------------------------------------------------------------------- #


def test_zero_or_huge_clean_for_normal_amounts(health, user_factory, ledger_factory):
    uid = user_factory("normal", credits=0)
    ledger_factory(uid, amount=-10, balance_after=-10)
    ledger_factory(uid, amount=-10000, balance_after=-10010, ref_id="big-ok")
    _body, by_rule = health()
    assert by_rule["zero_or_huge"]["count"] == 0


def test_zero_or_huge_flags_zero_and_over_limit(health, user_factory, ledger_factory):
    uid = user_factory("weird", credits=0)
    zero = ledger_factory(uid, amount=0, balance_after=0, ref_id="z1")
    huge = ledger_factory(uid, amount=-10001, balance_after=-10001, ref_id="z2")
    _body, by_rule = health()
    assert by_rule["zero_or_huge"]["count"] == 2
    assert {str(zero), str(huge)} == set(by_rule["zero_or_huge"]["sample_ids"])


# --------------------------------------------------------------------------- #
# 6. adjust_no_operator
# --------------------------------------------------------------------------- #


def test_adjust_no_operator_clean_for_manual_with_operator_and_auto_chains(
    health, user_factory, ledger_factory
):
    uid = user_factory("adj-ok", credits=100)
    admin_id = uuid.uuid4()
    # 人工调整但留了操作人
    ledger_factory(uid, kind="adjust", amount=+10, balance_after=110, ref_type="manual_adjust",
                   ref_id="m1", operator_id=admin_id)
    # 任务补扣（系统写的，ref_type=task，本来就没有操作人）
    ledger_factory(uid, kind="adjust", amount=-3, balance_after=107, ref_type="task",
                   ref_id="t-supp")
    # Agent 补扣（同上，ref_type=agent）
    ledger_factory(uid, kind="adjust", amount=-1, balance_after=106, ref_type="agent",
                   ref_id="a-supp")
    _body, by_rule = health()
    assert by_rule["adjust_no_operator"]["count"] == 0


def test_adjust_no_operator_flags_manual_without_operator(
    health, user_factory, ledger_factory
):
    uid = user_factory("adj-bad", credits=100)
    bad = ledger_factory(uid, kind="adjust", amount=+10, balance_after=110,
                         ref_type="manual_adjust", ref_id="m2", operator_id=None)
    _body, by_rule = health()
    assert by_rule["adjust_no_operator"]["count"] == 1
    assert str(bad) in by_rule["adjust_no_operator"]["sample_ids"]


# --------------------------------------------------------------------------- #
# 7. task_unbalanced
# --------------------------------------------------------------------------- #


@pytest.fixture()
def task_factory(session_factory):
    def _make(user_id, status="failed", created_at=None):
        with session_factory() as s:
            from app.models import Canvas, CanvasNode, Project

            project = Project(owner_id=user_id, name="p")
            s.add(project)
            s.flush()
            canvas = Canvas(project_id=project.id, name="c")
            s.add(canvas)
            s.flush()
            node = CanvasNode(id=f"n-{uuid.uuid4().hex[:8]}", canvas_id=canvas.id,
                              kind="text", title="n")
            s.add(node)
            s.flush()
            task = Task(
                node_id=node.id,
                canvas_id=canvas.id,
                user_id=user_id,
                model_id="m",
                provider="p",
                status=status,
                created_at=created_at or _utcnow(),
            )
            s.add(task)
            s.commit()
            return task.id

    return _make


def test_task_unbalanced_clean_when_task_succeeded_or_refunded(
    health, user_factory, ledger_factory, task_factory
):
    uid = user_factory("task-ok", credits=0)
    old = _utcnow() - timedelta(hours=2)

    # (a) 成功任务：付费成功且实际等于预扣时只留一行 consume（仓库里没有 settle kind）
    ok_task = task_factory(uid, status="succeeded", created_at=old)
    ledger_factory(uid, amount=-10, balance_after=-10, ref_id=str(ok_task), created_at=old)

    # (b) 失败但退过款
    refunded = task_factory(uid, status="failed", created_at=old)
    ledger_factory(uid, amount=-10, balance_after=-20, ref_id=str(refunded), created_at=old)
    ledger_factory(uid, kind="refund", amount=+10, balance_after=-10, ref_id=str(refunded),
                   created_at=old + timedelta(seconds=30))

    # (c) 失败且被补扣收口（adjust(task)）
    supplemented = task_factory(uid, status="failed", created_at=old)
    ledger_factory(uid, amount=-10, balance_after=-30, ref_id=str(supplemented), created_at=old)
    ledger_factory(uid, kind="adjust", amount=-2, balance_after=-32, ref_id=str(supplemented),
                   ref_type="task", created_at=old + timedelta(seconds=30))

    _body, by_rule = health()
    assert by_rule["task_unbalanced"]["count"] == 0


def test_task_unbalanced_flags_charge_without_closure(
    health, user_factory, ledger_factory, task_factory
):
    uid = user_factory("task-bad", credits=0)
    old = _utcnow() - timedelta(hours=2)
    failed = task_factory(uid, status="failed", created_at=old)
    charged = ledger_factory(uid, amount=-10, balance_after=-10, ref_id=str(failed),
                             created_at=old)
    _body, by_rule = health()
    assert by_rule["task_unbalanced"]["count"] == 1
    assert str(charged) in by_rule["task_unbalanced"]["sample_ids"]


def test_task_unbalanced_ignores_rows_inside_grace_period(
    health, user_factory, ledger_factory, task_factory
):
    """预扣后 15 分钟内还没结算/退款是正常进行中，不能算漏账。"""
    uid = user_factory("task-fresh", credits=0)
    fresh = _utcnow() - timedelta(minutes=2)
    pending = task_factory(uid, status="running", created_at=fresh)
    ledger_factory(uid, amount=-10, balance_after=-10, ref_id=str(pending), created_at=fresh)
    _body, by_rule = health()
    assert by_rule["task_unbalanced"]["count"] == 0


def test_task_unbalanced_flags_missing_task(
    health, user_factory, ledger_factory
):
    """扣了钱但任务行根本不存在（ref_id 是脏数据）——同样是漏账。"""
    uid = user_factory("task-ghost", credits=0)
    old = _utcnow() - timedelta(hours=2)
    ghost = ledger_factory(uid, amount=-7, balance_after=-7, ref_id=uuid.uuid4().hex,
                           created_at=old)
    _body, by_rule = health()
    assert by_rule["task_unbalanced"]["count"] == 1
    assert str(ghost) in by_rule["task_unbalanced"]["sample_ids"]


# --------------------------------------------------------------------------- #
# 8. dup_grant
# --------------------------------------------------------------------------- #


def test_dup_grant_clean_with_single_grant_per_bucket(health, user_factory, ledger_factory):
    uid = user_factory("grant-ok", credits=0)
    ledger_factory(uid, kind="free_grant", amount=40, balance_after=40, ref_type="free_grant",
                   ref_id="d1", wallet="free", bucket="2026-11-29")
    _body, by_rule = health()
    assert by_rule["dup_grant"]["count"] == 0


def test_dup_grant_flags_two_grants_same_bucket(health, user_factory, ledger_factory):
    uid = user_factory("grant-dup", credits=0)
    first = ledger_factory(uid, kind="free_grant", amount=40, balance_after=40,
                           ref_type="free_grant", ref_id="d2", wallet="free",
                           bucket="2026-11-29")
    second = ledger_factory(uid, kind="free_grant", amount=40, balance_after=80,
                            ref_type="free_grant", ref_id="d3", wallet="free",
                            bucket="2026-11-29")
    _body, by_rule = health()
    assert by_rule["dup_grant"]["count"] == 2
    assert {str(first), str(second)} == set(by_rule["dup_grant"]["sample_ids"])


# --------------------------------------------------------------------------- #
# 明细接口
# --------------------------------------------------------------------------- #


def test_detail_lists_hits_with_cursor(client, admin_headers, health, user_factory,
                                       ledger_factory):
    uid = user_factory("detail", credits=0)
    base = _utcnow() - timedelta(minutes=20)
    ids = [
        ledger_factory(uid, amount=-1, balance_after=99, ref_id=f"det-{i}",
                       created_at=base + timedelta(seconds=i))
        for i in range(3)
    ]
    # 让三条都跳账：第一条结余 99（既没上一行也不该被算），后面每条都对不上
    _body, by_rule = health()
    assert by_rule["balance_gap"]["count"] >= 1

    first = client.get(
        "/api/admin/ledger/health/balance_gap",
        headers=admin_headers,
        params={"size": 1},
    )
    assert first.status_code == 200, first.text
    page1 = first.json()
    assert page1["rule"] == "balance_gap"
    assert page1["window"] == "7d"
    assert len(page1["items"]) == 1
    assert {"id", "account", "wallet", "kind", "amount", "balance_after", "created_at"} <= (
        page1["items"][0].keys()
    )
    cursor = page1["next_cursor"]
    assert cursor, "还有命中就必须给 next_cursor"

    second = client.get(
        "/api/admin/ledger/health/balance_gap",
        headers=admin_headers,
        params={"size": 1, "cursor": cursor},
    ).json()
    assert len(second["items"]) == 1
    assert second["items"][0]["id"] != page1["items"][0]["id"], "游标不能重复同一行"


def test_detail_empty_window_says_clean(client, admin_headers, user_factory, ledger_factory):
    uid = user_factory("empty", credits=0)
    old = datetime(2020, 1, 1, 3, 0, tzinfo=timezone.utc)
    ledger_factory(uid, amount=-1, balance_after=99, created_at=old)
    body = client.get(
        "/api/admin/ledger/health/balance_gap",
        headers=admin_headers,
        params={"window": "today"},
    ).json()
    assert body["items"] == []
    assert body["total"] == 0
    assert body["next_cursor"] is None
