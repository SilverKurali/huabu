"""免费额度的运行时策略：每日额度、发放小时、通道开关。

落 ``app_settings`` 键 ``free_grant_policy``（值是一个 JSON 对象），由管理后台
``PUT /api/admin/free-quota/policy`` 维护。读取顺序：

    app_settings 里的覆盖值  >  ``config.settings.free_daily_grant`` / ``GRANT_HOUR`` 默认

为什么要有进程内快照（``_cache``）
--------------------------------
``wallet`` 的窗口判定（``daily_grant`` / ``active_day`` / ``window_for``）是**无 session
的纯函数**，被 ``charge_free``、``/api/me``、后台列表、社区兑换到处调用，而且很多调用点
手里根本没有 session。让它们每次去查一次 ``app_settings`` 是不现实的（这些路径每秒几十次），
所以这里做一份"只读快照"：

- 写路径（PUT）提交后立刻 ``apply()``：**本进程立即生效**，不靠下一次查询；
- 读路径在带 session 的入口（``free_summary`` / ``charge_free`` / ``user_free_credits`` …）
  调 ``maybe_refresh()`` 按 TTL 兜底刷新：跨进程（uvicorn 多 worker、队列 worker）
  最多滞后 ``TTL_SECONDS`` 秒；
- 快照从未建立时回落 ``defaults()``（= config 默认值），与改造前的行为一致。

**不在 wallet 里开新 session。** 测试用的是 ``StaticPool`` 内存 SQLite（全进程一条连接），
在既有事务中间另开一个 session 会让它的 close/rollback 波及外层事务；
所以刷新一律由**调用方已有的 session** 来做。
"""

import time
from typing import Any

from sqlalchemy.orm import Session

from .config import settings
from .settings_store import get_setting

#: app_settings 里的键名
POLICY_KEY = "free_grant_policy"

#: 策略里 ``daily_grant`` 的硬上限：防手滑把"40"打成"400000000"，
#: 一次发放就把全站额度灌穿（免费积分不可回收，只能等次日 00:00 清零）。
MAX_DAILY_GRANT = 100_000
#: 单次人工调整的绝对值上限（同样是防手滑）
MAX_ADJUST = 100_000

#: 快照最长存活时间（秒）。跨进程改策略后最迟这么久被本进程读到。
TTL_SECONDS = 5.0

#: 未配置时的发放小时（本地时间），与 ``wallet.GRANT_HOUR`` 同一含义
DEFAULT_GRANT_HOUR = 7

_cache: dict[str, Any] | None = None
_cached_at: float = 0.0


def defaults() -> dict[str, Any]:
    """没有 app_settings 覆盖时的策略：全部来自 config/env。"""
    try:
        grant = int(getattr(settings, "free_daily_grant", 40) or 40)
    except (TypeError, ValueError):
        grant = 40
    return {"enabled": True, "daily_grant": max(0, grant), "grant_hour": DEFAULT_GRANT_HOUR}


def normalize(raw: Any) -> dict[str, Any]:
    """把库里的值收掣成合法策略。

    **不抛异常、不做业务判断**：存量库里的值可能是字符串、缺字段、甚至整个是别的东西
    （手工改过 sqlite）。读路径不能因为一行脏数据就 500，坏字段一律回落到默认值；
    写路径的严格校验在 ``routers/admin_free_quota.py`` 里做（那里才该 400）。
    """
    base = defaults()
    if not isinstance(raw, dict):
        return base
    out = dict(base)

    enabled = raw.get("enabled", base["enabled"])
    if isinstance(enabled, bool):
        out["enabled"] = enabled

    for key, low, high in (
        ("daily_grant", 0, MAX_DAILY_GRANT),
        ("grant_hour", 0, 23),
    ):
        value = raw.get(key, base[key])
        if isinstance(value, bool):  # True/False 也是 int，别让它变成 1/0
            continue
        try:
            out[key] = min(max(int(value), low), high)
        except (TypeError, ValueError):
            continue
    return out


def read(session: Session) -> dict[str, Any]:
    """直接从库里读一次（不写快照）。调用方拿它做"改之前是什么"。"""
    return normalize(get_setting(session, POLICY_KEY, None))


def current() -> dict[str, Any]:
    """当前生效的策略（快照优先）。无 session 的纯函数路径走这里。"""
    return dict(_cache) if _cache is not None else defaults()


def apply(value: dict[str, Any]) -> dict[str, Any]:
    """把一份已经提交到库里的策略装进快照（写路径调用）。"""
    global _cache, _cached_at
    _cache = normalize(value)
    _cached_at = time.monotonic()
    return dict(_cache)


def invalidate() -> None:
    """丢掉快照，下一次 ``maybe_refresh`` 或 ``current`` 回到默认/重新读库。"""
    global _cache, _cached_at
    _cache = None
    _cached_at = 0.0


def refresh(session: Session) -> dict[str, Any]:
    """强制从库里重读并更新快照。"""
    return apply(read(session))


def maybe_refresh(session: Session, now: float | None = None) -> dict[str, Any]:
    """TTL 内直接用快照；过期（或从未建立）才读一次库。

    放在带 session 的热路径上：绝大多数调用只是比较一个 monotonic 时间戳，
    不会多出一次 SELECT。
    """
    moment = time.monotonic() if now is None else now
    if _cache is not None and (moment - _cached_at) < TTL_SECONDS:
        return dict(_cache)
    return refresh(session)


def source(session: Session) -> str:
    """策略来自哪里：``app_settings`` 覆盖 / ``config`` 默认。"""
    raw = get_setting(session, POLICY_KEY, None)
    return "app_settings" if isinstance(raw, dict) else "config"
