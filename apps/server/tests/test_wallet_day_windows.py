"""免费钱包的日期桶窗口：00:00 失效、07:00 发放（Asia/Shanghai）。

为什么要专门写这一组：双钱包的免费额度是**按日期桶**算的，很多断言（"流水几条"、
"余额多少"）在 07:00 前后会给出不同答案。之前两个用例就是因为没区分
"付费调整"和"免费日发放"，在凌晨跑绿、白天跑红。这里把时钟显式钉死，
让 06:59 / 07:00 / 23:59 / 次日 00:00 四个边界都有确定性断言。

全程只碰内存库与 `wallet` 的纯函数/短事务，不调用供应商、不读 .env。
"""

import uuid
from datetime import date, datetime

import pytest
from sqlalchemy import select
from zoneinfo import ZoneInfo

from app import wallet
from app.models import Ledger, User

TZ = ZoneInfo("Asia/Shanghai")


def _at(day: date, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=TZ)


def _user(session_factory) -> uuid.UUID:
    with session_factory() as session:
        user = User(account="daywin", password_hash="x")
        session.add(user)
        session.commit()
        return user.id


def _free_rows(session_factory, user_id: uuid.UUID) -> list[Ledger]:
    with session_factory() as session:
        return list(
            session.scalars(select(Ledger).where(Ledger.user_id == user_id)).all()
        )


def _freeze(monkeypatch, moment: datetime) -> None:
    """把 wallet 的"现在"固定住（charge_free / refund_free 没有 now 参数）。"""
    monkeypatch.setattr(wallet, "local_now", lambda now=None: moment)


DAY = date(2026, 10, 31)
NEXT = date(2026, 11, 1)


# ---------------- 1. active_day / window_for 的显式边界 ----------------


@pytest.mark.parametrize(
    "moment,expected",
    [
        (_at(DAY, 0, 0, 0), None),          # 午夜刚过：窗口关闭（前一天额度已失效）
        (_at(DAY, 6, 59, 59), None),        # 07:00 之前
        (_at(DAY, 7, 0, 0), DAY),           # 07:00 整点开窗
        (_at(DAY, 23, 59, 59), DAY),        # 当天最后一秒仍可用
        (_at(NEXT, 0, 0, 0), None),         # 次日 00:00 失效
        (_at(NEXT, 7, 0, 0), NEXT),
    ],
)
def test_active_day_window_boundaries(moment, expected):
    assert wallet.active_day(moment) == expected


def test_window_for_is_grant_07_to_midnight():
    grant_at, expires_at = wallet.window_for(DAY)
    assert grant_at == _at(DAY, 7, 0, 0)
    assert expires_at == _at(NEXT, 0, 0, 0)  # expires_at 是次日 00:00（开区间）
    assert grant_at.tzinfo == expires_at.tzinfo == TZ


# ---------------- 2. 发放：07:00 前没有、07:00 后一条、重复调用不多发 ----------------


def test_materialize_before_grant_creates_nothing(session_factory):
    user_id = _user(session_factory)
    with session_factory() as session:
        assert wallet.materialize_today(session, user_id, now=_at(DAY, 6, 59)) is None
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == 0
    assert _free_rows(session_factory, user_id) == []


def test_materialize_at_grant_is_idempotent(session_factory):
    user_id = _user(session_factory)
    with session_factory() as session:
        assert wallet.materialize_today(session, user_id, now=_at(DAY, 7, 0)) == DAY
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant()
        # 再物化一次（/api/me 每次请求都会走）不能多给
        wallet.materialize_today(session, user_id, now=_at(DAY, 9, 0))
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant()

    rows = _free_rows(session_factory, user_id)
    assert len(rows) == 1, "每个用户每天只能有一条 free_grant"
    assert rows[0].kind == "free_grant"
    assert rows[0].wallet == "free"
    assert rows[0].bucket == DAY.isoformat()
    assert rows[0].ref_id == f"{user_id}:{DAY.isoformat()}"


# ---------------- 3. free_summary 的窗口状态 ----------------


def test_free_summary_before_and_after_grant(session_factory):
    user_id = _user(session_factory)
    with session_factory() as session:
        closed = wallet.free_summary(session, user_id, now=_at(DAY, 6, 59))
        session.commit()
        opened = wallet.free_summary(session, user_id, now=_at(DAY, 7, 5))
        session.commit()

    assert closed["window_open"] is False
    assert closed["balance"] == 0
    assert closed["day"] == DAY.isoformat()
    assert closed["timezone"] == "Asia/Shanghai"
    assert closed["grant_at"].startswith(f"{DAY.isoformat()}T07:00")
    assert closed["expires_at"].startswith(f"{NEXT.isoformat()}T00:00")

    assert opened["window_open"] is True
    assert opened["balance"] == wallet.daily_grant()
    assert opened["day"] == DAY.isoformat()


# ---------------- 4. 消费：窗口外拒绝，跨午夜不结转 ----------------


def test_charge_free_rejected_before_window_and_after_midnight(monkeypatch, session_factory):
    user_id = _user(session_factory)
    _freeze(monkeypatch, _at(DAY, 6, 59))
    with session_factory() as session:
        with pytest.raises(wallet.FreeQuotaUnavailable):
            wallet.charge_free(session, user_id, 1, "task", "t-pre")
        session.rollback()

    _freeze(monkeypatch, _at(NEXT, 0, 5))  # 次日 00:05：昨天的桶已失效
    with session_factory() as session:
        with pytest.raises(wallet.FreeQuotaUnavailable):
            wallet.charge_free(session, user_id, 1, "task", "t-mid")
        session.rollback()
    assert _free_rows(session_factory, user_id) == []


def test_free_credit_is_not_carried_across_midnight(monkeypatch, session_factory):
    user_id = _user(session_factory)

    _freeze(monkeypatch, _at(DAY, 7, 5))
    with session_factory() as session:
        wallet.materialize_today(session, user_id, now=_at(DAY, 7, 5))
        session.commit()
        consumed = wallet.charge_free(session, user_id, 1, "task", "t1")
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant() - 1
    assert consumed.bucket == DAY.isoformat()

    # 当日失败退款：只回原桶，不产生新日期的可用额度
    _freeze(monkeypatch, _at(DAY, 7, 10))
    with session_factory() as session:
        wallet.refund_free(session, user_id, 1, "task", "t1", DAY.isoformat())
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant()

    # 跨到次日 00:05：昨天的余额既不可用，也不会"滚"到今天
    _freeze(monkeypatch, _at(NEXT, 0, 5))
    with session_factory() as session:
        assert wallet.user_free_credits(session, user_id) == 0
        # 同一任务重复退款是幂等的（唯一键 ref_type+ref_id+kind），不会多给
        wallet.refund_free(session, user_id, 1, "task", "t1", DAY.isoformat())
        session.commit()
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant()
        # 另一笔退款指定回昨天桶：只影响昨天，今天的可用额度仍是 0
        wallet.refund_free(session, user_id, 1, "task", "t2", DAY.isoformat())
        session.commit()
        assert wallet.user_free_credits(session, user_id) == 0
        assert wallet.free_balance(session, user_id, DAY) == wallet.daily_grant() + 1

    # 次日 07:00：新的一天重新发满额，与昨天的桶互不影响
    _freeze(monkeypatch, _at(NEXT, 7, 0))
    with session_factory() as session:
        wallet.materialize_today(session, user_id, now=_at(NEXT, 7, 0))
        session.commit()
        assert wallet.user_free_credits(session, user_id) == wallet.daily_grant()

    grants = [row for row in _free_rows(session_factory, user_id) if row.kind == "free_grant"]
    assert {row.bucket for row in grants} == {DAY.isoformat(), NEXT.isoformat()}
    assert len({row.ref_id for row in grants}) == 2, "每天一条，ref_id 必须带用户与日期"


# ---------------- 5. 免费窗口不影响付费余额 ----------------


def test_free_window_never_touches_paid_balance(session_factory):
    user_id = _user(session_factory)
    with session_factory() as session:
        wallet.materialize_today(session, user_id, now=_at(DAY, 7, 30))
        session.commit()
        assert wallet.paid_balance(session, user_id) == 0
    assert all(row.wallet == "free" for row in _free_rows(session_factory, user_id))
