"""时间口径的统一入口。

为什么需要它：SQLite 没有时区类型，`DateTime(timezone=True)` 写进去是 aware，
读回来是 **naive**。只要拿它跟 `datetime.now(timezone.utc)` 比就直接抛

    TypeError: can't compare offset-naive and offset-aware datetimes

2026-11-30 就踩到两次：后台「供应商 Key」列表（`admin_providers._key_out`）和
管理 Agent 的 `query.providers`（`admin_queries`）——两处一遇到"某个 key 正在冷却"
就 500。keypool 那条路径一直没暴露，是因为它的比较落在 SQL 层（`cooldown_until < now`）。
"""

from datetime import datetime, timezone


def as_utc(value: datetime | None) -> datetime | None:
    """把库里读回来的时间当成 UTC；None 原样返回。"""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)
