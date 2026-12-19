"""概览巡检的时间比较回归（2026-11-15 实测抓到）。

病根：`ProviderKey.cooldown_until` 是 `DateTime(timezone=True)`，但 SQLite 没有
时区类型 —— 写进去是 aware，读回来是 naive。keypool 里那次比较发生在 SQL 层所以
一直没暴露；`health_check.keys_all_cooling` 把它拿回 Python 跟 aware 的 `now` 比，
直接抛 `TypeError: can't compare offset-naive and offset-aware datetimes`
⇒ `GET /api/admin/overview` 500、后台工作台整页"无法连接服务器"。

触发条件不是"Key 正在冷却"，而是"库里存在**任何**一条非空的 cooldown_until"
（包括早已过期的残留），所以三天前冷却过的一次失败会让后台一直打不开。
"""

from datetime import datetime, timedelta, timezone

import pytest

from app.health_check import keys_all_cooling
from app.models import Provider, ProviderKey, User


def _provider_with_keys(session, cooldowns):
    """建一个启用中的供应商，按给定 cooldown_until 列表挂 Key。"""
    p = Provider(
        name="巡检供应商",
        adapter="chat_completions",
        base_url="http://127.0.0.1:9/v1",
        api_key="sk-health-000000",
        enabled=True,
    )
    session.add(p)
    session.flush()
    for i, cd in enumerate(cooldowns):
        session.add(
            ProviderKey(
                provider_id=p.id,
                name=f"k{i}",
                api_key=f"sk-health-{i:06d}",
                enabled=True,
                fail_count=i,
                cooldown_until=cd,
            )
        )
    session.commit()
    return p


def test_expired_cooldown_does_not_crash(session_factory):
    """已经过期的冷却不能让巡检抛错 —— 这是后台打不开的直接原因。

    写入用的是 naive datetime：和 SQLite 读回来的形状一致，才是真实复现。
    """
    past = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=7)
    with session_factory() as s:
        _provider_with_keys(s, [past])
        out = keys_all_cooling(s)  # 修复前这里抛 TypeError
    assert out == [], "冷却已过期 ⇒ 这个 Key 算可用，不该报「供应商全部冷却」"


def test_all_keys_cooling_reports_aware_datetime(session_factory):
    """全部 Key 都在冷却时要报出来，且返回的时间必须是能 JSON 序列化的 aware 值。"""
    now = datetime.now(timezone.utc)
    soon = (now + timedelta(minutes=5)).replace(tzinfo=None)
    later = (now + timedelta(minutes=9)).replace(tzinfo=None)
    with session_factory() as s:
        _provider_with_keys(s, [soon, later])
        out = keys_all_cooling(s)
    assert len(out) == 1
    row = out[0]
    assert row["key_count"] == 2
    assert row["cooldown_until"].tzinfo is not None, "返回给前端的时间必须是 aware"
    assert row["cooldown_until"] == later.replace(tzinfo=timezone.utc)


def test_overview_endpoint_survives_stale_cooldown(client, session_factory):
    """端到端：库里有一条陈年冷却行时，概览接口仍必须 200。

    这是用户实际看到的症状（工作台整页"无法连接服务器"），所以不只测函数。
    """
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        stale = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=7)
        _provider_with_keys(s, [stale])
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    res = client.get("/api/admin/overview", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 200, res.text
