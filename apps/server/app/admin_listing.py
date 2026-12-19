"""管理列表的公共查询原语：时间窗、游标分页、有上限的总数估算。

为什么单独一个模块：``ledgers`` 与 ``tasks`` 是同一类问题 —— 行数天天涨
（账本 1.1 万行/天量级、任务每次生成至少 1 行），而管理后台的列表只有
``ORDER BY created_at DESC, id DESC`` + ``OFFSET/LIMIT`` + 独立 ``COUNT(*)``。
三件事必须两边完全一致，否则"账本翻页对、任务翻页漏一条"这种问题查起来最费时间：

1. **时间窗**（``resolve_window``）：默认近 7 天（Asia/Shanghai），显式支持
   "今天 / 近 30 天 / 自定义 / 全部时间"。窗口是左闭右开，
   ``[当天 00:00, 末日+1 天 00:00)``，全部按 Asia/Shanghai 的日历切。
   响应里必须回显**实际生效**的窗口（``TimeWindow.payload``），否则运营
   看到的数字没有口径。
2. **游标分页**（``encode_cursor`` / ``decode_cursor`` / ``cursor_condition``）：
   基于 ``(created_at, id)`` 复合比较，翻页成本是"再走一页索引"，与 OFFSET
   深度无关。``page/size`` 仍然保留（向后兼容），但新代码用 cursor。
3. **有上限的总数估算**（``capped_count``）：``SELECT count(*) FROM
   (SELECT 1 FROM <表> WHERE … LIMIT 100001)`` —— 超过 10 万就不再数了，
   返回 ``(100000, True)``，界面显示「≥100000」。精确 ``COUNT(*)`` 在 1.1 万行/天
   的表上是"每次打开页面都全表走一遍"，而运营真正需要的是一个量级。

方言差异只在**绑定参数**这一处：SQLite 把 ``DateTime(timezone=True)`` 存成
naive UTC 文本（``2026-11-29 14:32:41.917880``），拿带时区的 aware 值去比会是
字符串逐位比较，跨时区就错位；所以 sqlite 一律绑定"换算成 UTC 后再去掉时区"
的值，其它后端（PostgreSQL 的 timestamptz）绑定 aware UTC。
"""

from __future__ import annotations

import base64
import binascii
import uuid
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Sequence
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import and_, func, literal, or_, select
from sqlalchemy.orm import Session

#: 运营口径一律用上海日历（免费额度的日期桶也是这个时区，见 app/wallet.py）。
TZ = ZoneInfo("Asia/Shanghai")

DEFAULT_WINDOW_DAYS = 7
WINDOW_TODAY = "today"
WINDOW_7D = "7d"
WINDOW_30D = "30d"
WINDOW_CUSTOM = "custom"
WINDOW_ALL = "all"
WINDOWS: tuple[str, ...] = (
    WINDOW_TODAY,
    WINDOW_7D,
    WINDOW_30D,
    WINDOW_CUSTOM,
    WINDOW_ALL,
)

#: 总数估算的上限：超过它就是「≥这个数」，不再精确数下去。
TOTAL_CAP = 100_000
#: 探测行数 = 上限 + 1：数到 100001 就知道"超了"，不用数完。
_TOTAL_PROBE = TOTAL_CAP + 1


def _invalid(field: str, message: str) -> HTTPException:
    return HTTPException(
        status_code=400, detail={"code": "invalid_filter", "message": f"{field} {message}"}
    )


# --------------------------------------------------------------------------- #
# 时间窗
# --------------------------------------------------------------------------- #


def shanghai_now() -> datetime:
    return datetime.now(TZ)


def parse_day(raw: str, field: str) -> date:
    """``YYYY-MM-DD``（也接受带时间的 ISO 串，取日期部分）。"""
    text = raw.strip()
    if not text:
        raise _invalid(field, "不能为空")
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        raise _invalid(field, "需要 YYYY-MM-DD 形式的日期")


def day_start_utc(day: date) -> datetime:
    """上海当天 00:00 对应的 UTC 时刻。"""
    return datetime.combine(day, time.min, tzinfo=TZ).astimezone(timezone.utc)


@dataclass(frozen=True)
class TimeWindow:
    """实际生效的时间窗（左闭右开）。``start``/``end`` 为 None = 不限。"""

    window: str
    start: datetime | None
    end: datetime | None
    date_from: date | None
    date_to: date | None

    @property
    def is_all(self) -> bool:
        return self.start is None and self.end is None

    def payload(self) -> dict[str, Any]:
        """回显给前端的窗口字段（日期是上海日历日，时间戳是 UTC）。"""
        return {
            "window": self.window,
            "date_from": self.date_from.isoformat() if self.date_from else None,
            "date_to": self.date_to.isoformat() if self.date_to else None,
            "date_from_utc": self.start.isoformat() if self.start else None,
            "date_to_utc": self.end.isoformat() if self.end else None,
            "timezone": str(TZ),
        }


def resolve_window(
    *,
    window: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    today: date | None = None,
) -> TimeWindow:
    """把查询参数解析成真实时间窗。

    规则（都不传 = 默认近 7 天，这就是"不再默认扫全表"的关键）：

    - ``window=all`` → 全部时间（显式选择才给，且关键词检索会被拒，见调用方）；
    - ``window=today`` / ``7d`` / ``30d`` → 按上海日历往前数（今天算第 1 天）；
    - ``window=custom`` 或直接给了 ``date_from``/``date_to`` → 用给定日期，
      只给一端就是"从某天起 / 到某天止"；
    - 起止颠倒 → 400（静默换成空结果比报错更难查）。
    """
    today = today or shanghai_now().date()
    label = (window or "").strip().lower() or None
    if label is not None and label not in WINDOWS:
        raise _invalid("window", "只能是 today / 7d / 30d / custom / all")

    if label == WINDOW_ALL:
        if date_from or date_to:
            raise _invalid("window", "选择「全部时间」时不要再带 date_from / date_to")
        return TimeWindow(window=WINDOW_ALL, start=None, end=None, date_from=None, date_to=None)

    if label in (WINDOW_TODAY, WINDOW_7D, WINDOW_30D):
        if date_from or date_to:
            raise _invalid("window", "选择预设时间窗时不要再带 date_from / date_to")
        days = {WINDOW_TODAY: 0, WINDOW_7D: DEFAULT_WINDOW_DAYS - 1, WINDOW_30D: 29}[label]
        first = today - timedelta(days=days)
        return TimeWindow(
            window=label,
            start=day_start_utc(first),
            end=day_start_utc(today + timedelta(days=1)),
            date_from=first,
            date_to=today,
        )

    # custom（显式）或"只给了日期"：都按自定义窗口处理
    first_day = parse_day(date_from, "date_from") if date_from else None
    last_day = parse_day(date_to, "date_to") if date_to else None
    if first_day and last_day and first_day > last_day:
        raise _invalid("date_from", "不能晚于 date_to")
    if not first_day and not last_day:
        if label == WINDOW_CUSTOM:
            raise _invalid("date_from", "自定义时间窗至少要给一端日期")
        # 什么都没给：默认近 7 天（防止"忘了传参数"变成全表扫描）
        first_day = today - timedelta(days=DEFAULT_WINDOW_DAYS - 1)
        last_day = today
        return TimeWindow(
            window=WINDOW_7D,
            start=day_start_utc(first_day),
            end=day_start_utc(today + timedelta(days=1)),
            date_from=first_day,
            date_to=last_day,
        )
    return TimeWindow(
        window=WINDOW_CUSTOM,
        start=day_start_utc(first_day) if first_day else None,
        end=day_start_utc(last_day + timedelta(days=1)) if last_day else None,
        date_from=first_day,
        date_to=last_day,
    )


def to_db_datetime(session: Session, value: datetime) -> datetime:
    """aware UTC → 该方言该绑定的值（sqlite 用 naive UTC，其它用 aware UTC）。"""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    utc = value.astimezone(timezone.utc)
    try:
        dialect = session.get_bind().dialect.name
    except Exception:  # noqa: BLE001 - 拿不到方言就别猜，按 UTC 绑
        dialect = ""
    return utc.replace(tzinfo=None) if dialect == "sqlite" else utc


def window_conditions(session: Session, column, window: TimeWindow) -> list:
    """``[column >= start, column < end]``（左闭右开；None 的一侧不产生条件）。"""
    conds: list = []
    if window.start is not None:
        conds.append(column >= to_db_datetime(session, window.start))
    if window.end is not None:
        conds.append(column < to_db_datetime(session, window.end))
    return conds


# --------------------------------------------------------------------------- #
# 游标
# --------------------------------------------------------------------------- #


def coerce_datetime(value: Any) -> datetime | None:
    """把"可能是 datetime、也可能是 sqlite 文本"的时间统一成 aware UTC。

    ``text()`` 原生 SQL 查询拿回来的 ``created_at`` 没有类型信息：sqlite 给的是
    ``'2026-11-29 14:17:38.363421'`` 这样的字符串，PostgreSQL 给的是 datetime。
    游标编码对两种形态都要成立，否则体检明细翻第二页就 500。
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(str(value).strip())
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def encode_cursor(created_at: datetime, row_id: Any) -> str:
    """``(created_at, id)`` → 不透明游标串（base64url，前端只负责原样回传）。"""
    if created_at.tzinfo is None:  # sqlite 取回来是 naive UTC
        created_at = created_at.replace(tzinfo=timezone.utc)
    stamp = created_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")
    raw = f"{stamp}|{row_id}".encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(cursor: str | None) -> tuple[datetime, str] | None:
    """游标串 → ``(aware UTC created_at, id 文本)``；坏游标一律 400。"""
    if cursor is None:
        return None
    text = cursor.strip()
    if not text:
        return None
    padded = text + "=" * (-len(text) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise _invalid("cursor", "不是合法的游标（应原样回传上一页的 next_cursor）")
    stamp, separator, row_id = raw.partition("|")
    if not separator or not row_id:
        raise _invalid("cursor", "不是合法的游标（应原样回传上一页的 next_cursor）")
    try:
        parsed = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%S.%f")
    except ValueError:
        raise _invalid("cursor", "里的时间戳已损坏，请从第一页重新翻")
    return parsed.replace(tzinfo=timezone.utc), row_id


def id_bind_value(session: Session, row_id: Any) -> Any:
    """把 id 转成"原生 SQL 能绑"的值（给 ``text()`` 用）。

    ``text()`` 不带列类型，绑定处理器就没人做转换：sqlite 驱动不认 ``uuid.UUID``
    （会抛 ``'str' object has no attribute 'hex'``/``unsupported type``），
    而库里这一列存的是 32 位十六进制文本，所以这里按方言给出正确的字面量。
    """
    if isinstance(row_id, uuid.UUID):
        return row_id.hex if _is_sqlite(session) else row_id
    try:
        parsed = uuid.UUID(str(row_id))
    except (TypeError, ValueError):
        return row_id
    return parsed.hex if _is_sqlite(session) else parsed


def _is_sqlite(session: Session) -> bool:
    try:
        return session.get_bind().dialect.name == "sqlite"
    except Exception:  # noqa: BLE001 - 取不到就按 sqlite 处理（本地开发默认）
        return True


def cursor_condition(session: Session, created_column, id_column, cursor: str | None):
    """``(created_at, id) < (游标时间, 游标 id)`` 的展开写法。

    不写成行值比较 ``ROW(...) < ROW(...)``：那样虽然 SQLite(>=3.15)/PostgreSQL 都支持，
    但在索引上用不上"两个独立条件的短路"，而且旧库/旧驱动上行为不一致。
    """
    decoded = decode_cursor(cursor)
    if decoded is None:
        return None
    created_at, row_id = decoded
    bound = to_db_datetime(session, created_at)
    try:
        # Uuid 列的绑定处理器只认 uuid.UUID（sqlite 上会渲染成 32 位十六进制），
        # 直接拿 "8-4-4-4-12" 字符串比，文本形态和库里存的不是一回事。
        bound_id: Any = uuid.UUID(row_id)
    except (TypeError, ValueError):
        bound_id = row_id
    return or_(
        created_column < bound,
        and_(created_column == bound, id_column < bound_id),
    )


# --------------------------------------------------------------------------- #
# 有上限的总数估算
# --------------------------------------------------------------------------- #


def capped_count(session: Session, model, conds: Sequence) -> tuple[int, bool]:
    """返回 ``(total, capped)``：超过 ``TOTAL_CAP`` 就返回 ``(TOTAL_CAP, True)``。

    SQL 形状与"精确 count"只差一个内层 ``LIMIT``：
    ``SELECT count(*) FROM (SELECT 1 FROM <表> WHERE … LIMIT 100001)`` ——
    走的是索引范围扫描，最多吐 10 万行计数就停，不会随表变大而无限变慢。
    """
    inner = select(literal(1)).select_from(model)
    if conds:
        inner = inner.where(*conds)
    probe = inner.limit(_TOTAL_PROBE).subquery()
    total = int(session.scalar(select(func.count()).select_from(probe)) or 0)
    if total > TOTAL_CAP:
        return TOTAL_CAP, True
    return total, False


def page_size(size: int, *, default: int, maximum: int) -> int:
    """夹住 size（<1 用默认值，超过上限就夹到上限；不 422）。"""
    if size is None or size < 1:
        return default
    return min(size, maximum)


def iso_utc(value: datetime | None) -> str | None:
    """统一成带时区的 ISO 串（sqlite 取回来是 naive UTC）。"""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def parse_uuid_or_400(raw: str | None, field: str) -> uuid.UUID | None:
    if not raw:
        return None
    try:
        return uuid.UUID(raw)
    except (TypeError, ValueError):
        raise _invalid(field, "不是合法的编号")
