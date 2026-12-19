"""账本列表（``GET /api/admin/console/ledger`` + ``/api/admin/ledger`` 别名）的加固行为。

老用例（``tests/test_admin_console.py``）守的是"筛选准不准"；这里守的是**规模**：
默认时间窗、游标翻页不重不漏、``total`` 有上限估算、关键词必须带时间窗。
两者都留着 —— 前者防回归，后者防"行数一多就变慢"重新长回来。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app import admin_listing
from app.models import Ledger, User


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
def ledger_factory(session_factory):
    def _add(*, amount=-1, balance_after=0, kind="consume", ref_type="task", ref_id=None,
             wallet="paid", created_at=None, account="zoe"):
        with session_factory() as s:
            user = s.query(User).filter(User.account == account).one_or_none()
            if user is None:
                user = User(account=account, password_hash="x", role="user", credits=0)
                s.add(user)
                s.flush()
            row = Ledger(
                user_id=user.id,
                kind=kind,
                amount=amount,
                balance_after=balance_after,
                ref_type=ref_type,
                ref_id=ref_id or uuid.uuid4().hex,
                wallet=wallet,
                created_at=created_at or _utcnow(),
            )
            s.add(row)
            s.commit()
            return row.id

    return _add


def test_default_window_is_last_seven_days(client, admin_headers, ledger_factory):
    fresh = ledger_factory(created_at=_utcnow() - timedelta(days=2))
    stale = ledger_factory(created_at=_utcnow() - timedelta(days=45), ref_id="old-row")

    body = client.get("/api/admin/console/ledger", headers=admin_headers).json()
    assert body["window"] == "7d"
    assert body["date_from"] and body["date_to"]
    assert body["date_from_utc"].endswith("+00:00")
    ids = {item["id"] for item in body["items"]}
    assert str(fresh) in ids
    assert str(stale) not in ids

    everything = client.get(
        "/api/admin/console/ledger?window=all", headers=admin_headers
    ).json()
    assert everything["window"] == "all"
    assert {str(fresh), str(stale)} <= {item["id"] for item in everything["items"]}


def test_today_window_only_covers_today(client, admin_headers, ledger_factory):
    today_row = ledger_factory()
    old_row = ledger_factory(created_at=_utcnow() - timedelta(days=3), ref_id="three-days")
    body = client.get(
        "/api/admin/console/ledger?window=today", headers=admin_headers
    ).json()
    ids = {item["id"] for item in body["items"]}
    assert str(today_row) in ids
    assert str(old_row) not in ids


def test_custom_range_is_honoured(client, admin_headers, ledger_factory):
    inside = ledger_factory(created_at=datetime(2026, 11, 15, 3, 0, tzinfo=timezone.utc))
    outside = ledger_factory(
        created_at=datetime(2026, 10, 1, 3, 0, tzinfo=timezone.utc), ref_id="oct"
    )
    body = client.get(
        "/api/admin/console/ledger?date_from=2026-11-10&date_to=2026-11-20",
        headers=admin_headers,
    ).json()
    assert body["window"] == "custom"
    assert body["date_from"] == "2026-11-10"
    ids = {item["id"] for item in body["items"]}
    assert str(inside) in ids
    assert str(outside) not in ids


def test_cursor_paging_covers_each_row_once(
    client, admin_headers, ledger_factory, session_factory
):
    base = _utcnow() - timedelta(hours=6)
    created = [ledger_factory(created_at=base + timedelta(minutes=i)) for i in range(5)]
    # 同一时间戳再来一条：证明复合游标用 id 兜底
    created.append(ledger_factory(created_at=base + timedelta(minutes=1)))
    # 只翻这一个用户的流水：管理后台自己 07:00 之后也会有一条当日常规 free_grant，
    # 那是别的用例的噪声，不该混进"翻页是否漏行"的断言里。
    with session_factory() as s:
        uid = s.query(User).filter(User.account == "zoe").one().id

    seen: list[str] = []
    cursor = None
    rounds = 0
    while True:
        params = {"size": 2, "user_id": str(uid)}
        if cursor:
            params["cursor"] = cursor
        body = client.get(
            "/api/admin/console/ledger", headers=admin_headers, params=params
        ).json()
        seen.extend(item["id"] for item in body["items"])
        rounds += 1
        cursor = body["next_cursor"]
        if not cursor:
            break
        assert rounds < 10

    assert len(seen) == len(set(seen))
    assert set(seen) == {str(value) for value in created}
    assert rounds == 3


def test_bad_cursor_is_400(client, admin_headers):
    r = client.get(
        "/api/admin/console/ledger?cursor=not-a-cursor", headers=admin_headers
    )
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_filter"


def test_keyword_requires_a_window(client, admin_headers, ledger_factory):
    # 关键词带连字符，只有本用例造的那一行能命中：fixture 没给 ref_id 时是随机
    # uuid4().hex（纯十六进制，可能随机包含 "abc"，用它当关键词会偶发 2 行）。
    ledger_factory(ref_id="abc-ref")
    blocked = client.get(
        "/api/admin/console/ledger?q=abc-ref&window=all", headers=admin_headers
    )
    assert blocked.status_code == 400
    assert blocked.json()["code"] == "keyword_requires_window"

    ok = client.get("/api/admin/console/ledger?q=abc-ref", headers=admin_headers)
    assert ok.status_code == 200
    assert ok.json()["total"] == 1


def test_total_is_capped(client, admin_headers, ledger_factory, monkeypatch):
    for index in range(3):
        ledger_factory(ref_id=f"cap-{index}")
    monkeypatch.setattr(admin_listing, "TOTAL_CAP", 2)
    monkeypatch.setattr(admin_listing, "_TOTAL_PROBE", 3)
    body = client.get("/api/admin/console/ledger", headers=admin_headers).json()
    assert body["total"] == 2
    assert body["total_capped"] is True


def test_alias_path_matches_console_path(client, admin_headers, ledger_factory):
    ledger_factory(ref_id="alias-row")
    left = client.get("/api/admin/console/ledger", headers=admin_headers).json()
    right = client.get("/api/admin/ledger", headers=admin_headers).json()
    assert [item["id"] for item in left["items"]] == [item["id"] for item in right["items"]]
    assert left["total"] == right["total"]
    assert right["window"] == "7d"


def test_export_defaults_to_everything_but_honours_window(
    client, admin_headers, ledger_factory
):
    """导出不传时间窗 = 老行为（全量，上限 1 万行不动）；传了才收窄。"""
    ledger_factory(ref_id="export-fresh")
    ledger_factory(ref_id="export-old", created_at=_utcnow() - timedelta(days=40))

    wide = client.get("/api/admin/console/ledger/export", headers=admin_headers)
    assert wide.status_code == 200
    assert "export-old" in wide.text and "export-fresh" in wide.text

    narrow = client.get(
        "/api/admin/console/ledger/export?window=today", headers=admin_headers
    )
    assert narrow.status_code == 200
    assert "export-fresh" in narrow.text
    assert "export-old" not in narrow.text
