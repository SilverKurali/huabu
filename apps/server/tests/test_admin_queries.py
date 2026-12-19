"""admin_queries 查询工具的口径回归（R91 只读查询）。

重点：q_overview 的"今日"按工作台本地时区（Asia/Shanghai）折算，
而不是 UTC 日期——早 8 点前 UTC 还停在昨天，数字会对不上。
"""

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from app import admin_queries
from app.models import User


def test_q_overview_today_uses_shanghai_date(session_factory, monkeypatch):
    """UTC 与本地跨天的边界：上海 00:00 后新数据必须算进"今日"。"""
    sh = ZoneInfo("Asia/Shanghai")

    # 固定"现在" = 2026-11-06 07:00 上海（此时 UTC 仍是 11-05 23:00）。
    fake_now = datetime(2026, 11, 6, 7, 0, tzinfo=sh)
    monkeypatch.setattr(admin_queries, "local_now", lambda: fake_now)

    with session_factory() as s:
        # 上海 2026-11-06 00:00 = UTC 2026-11-05 16:00 —— 本地"今日"。
        u_today = User(
            account="tz-today", password_hash="x", role="user", status="active",
            created_at=datetime(2026, 11, 5, 16, 0, tzinfo=timezone.utc),
        )
        # 上海 2026-11-05 23:59 = UTC 2026-11-05 15:59 —— 本地"昨日"。
        u_yesterday = User(
            account="tz-yesterday", password_hash="x", role="user", status="active",
            created_at=datetime(2026, 11, 5, 15, 59, tzinfo=timezone.utc),
        )
        s.add_all([u_today, u_yesterday])
        s.commit()

        columns, rows, note = admin_queries.q_overview(s, {})
        table = {r[0]: r[1] for r in rows}

        assert "本地日期" in note
        assert table["今日新增用户"] == 1


def test_q_providers_survives_cooling_key(session_factory):
    """有 key 正在冷却时 query.providers 不许抛异常（2026-11-30 实测的 500）。

    根因：SQLite 读回的 `cooldown_until` 是 naive，直接跟 aware 的 now 比会
    `TypeError: can't compare offset-naive and offset-aware datetimes`，
    而这条查询挂在管理 Agent 的 `query.providers` 上，一炸就是整张表拿不到。
    """
    from datetime import timedelta

    from app.models import Provider, ProviderKey

    with session_factory() as s:
        p = Provider(name="冷却中", adapter="chat_completions", base_url="http://127.0.0.1:9997/v1")
        s.add(p)
        s.commit()
        s.refresh(p)
        s.add(
            ProviderKey(
                provider_id=p.id,
                name="k",
                api_key="sk-abcdefghijklmnop",
                cooldown_until=datetime.now(timezone.utc) + timedelta(minutes=5),
            )
        )
        s.commit()

        columns, rows, _note = admin_queries.q_providers(s, {})

    assert rows, "至少要返回一行"
    # 列「Key数/启用/冷却」形如 "1/1/1"：冷却那个 key 必须被算进去，而不是被异常吞掉
    assert any(str(row[-1]).endswith("/1") for row in rows)
