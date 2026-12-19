"""供应商适配层。

对外只暴露四类东西：结果/请求契约（``base``）、错误码（``errors``）、
脱敏（``redact``）、恢复数据（``recovery``）。适配器实现内部细节不导出。
"""

from .base import (
    Balance,
    GenResult,
    PollRequest,
    PriceQuote,
    PriceRequest,
    SubmitOutcome,
    SubmitRequest,
    build_provider,
    get_provider,
    query_balance,
    query_price,
    supports_balance,
    supports_price,
)

__all__ = [
    "Balance",
    "GenResult",
    "PollRequest",
    "PriceQuote",
    "PriceRequest",
    "SubmitOutcome",
    "SubmitRequest",
    "build_provider",
    "get_provider",
    "query_balance",
    "query_price",
    "supports_balance",
    "supports_price",
]
