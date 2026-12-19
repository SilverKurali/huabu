"""定价：官方成本 × 毛利系数 ÷ 积分汇率 → 积分。

汇率固定为 1 积分 = ¥0.01（100 积分 = ¥1），由 settings.credit_cny 控制。
"""

import logging
import math
import re
from dataclasses import dataclass

from .config import settings
from .providers import base

_log = logging.getLogger(__name__)

USD_CNY = 7.2


def rate_from_cost(cost_yuan: float, margin: float, is_free: bool) -> int:
    """一次性计费（每张图 / 每秒视频 / 每次调用）的积分。"""
    if is_free or cost_yuan <= 0:
        return 0
    credits = cost_yuan * margin / settings.credit_cny
    return max(1, math.ceil(credits))


def search_credits(model, prompt_tokens: int, completion_tokens: int) -> int:
    """按 token 计费的积分：输入/输出分别按官方价折算。"""
    if model.is_free:
        return 0
    unit_in = model.cost_input or 0.0
    unit_out = model.cost_output or 0.0
    # cost_* 是元/百万 token
    yuan = (prompt_tokens * unit_in + completion_tokens * unit_out) / 1_000_000
    credits = yuan * (model.margin or 1.2) / settings.credit_cny
    return max(1, math.ceil(credits)) if credits > 0 else 1


def describe_unit(unit: str) -> str:
    return {
        "per_image": "每张",
        "per_second": "每秒",
        "per_1m_token": "每百万 token",
        "per_1k_char": "每千字符",
        "per_call": "每次",
    }.get(unit, unit)


# ---------------------------------------------------------------- 供应商侧实价对账
#
# Toonflow 的 ``ProviderDefinition.getPrice`` 语义：只读估价，不创建任务、不扣费；
# 拿不到就返回 null。移植过来只做一件事——**对账**：
#
#   本地价目表（pricing.py 的 cost_* × margin）给出「我们以为要花多少钱」，
#   供应商自报实价给出「实际单价」。两者一致说明价目表没过期；
#   显著偏离说明上游偷偷调价了，该更新价目表了。
#
# 铁律：这条链路**绝不允许影响下单**。拿不到实价 → 用本地估价继续；
# 实价格式怪/单位对不上/币种不认识 → 记一条 debug 就放过。
# 任何异常都在 ``reconcile_quote`` 内部吞掉，它永远返回一个 QuoteCheck。


@dataclass
class QuoteCheck:
    """一次对账的结果。``verdict`` 是给日志/指标用的离散结论。"""

    #: 本地估价（元）
    local_yuan: float | None = None
    #: 供应商自报（原始）
    remote: object | None = None
    #: 供应商自报换算到元之后的值（比不了就是 None）
    remote_yuan: float | None = None
    #: remote_yuan / local_yuan；比不了就是 None
    ratio: float | None = None
    #: no_remote | match | remote_lower | remote_higher | divergent | not_comparable
    verdict: str = "no_remote"
    message: str = ""


#: 实价高于本地估价这么多倍，就认为价目表过期了（要留可观测记录）。
DIVERGENT_RATIO = 2.0

_NUMBER_RE = re.compile(r"\d+(?:\.\d+)?")


def _first_number(text: str) -> float | None:
    """从 "0.35 元/张" 这类串里抠出第一个数字。抠不到返回 None。"""
    match = _NUMBER_RE.search(text or "")
    if not match:
        return None
    try:
        return float(match.group(0))
    except ValueError:
        return None


def _remote_yuan(quote) -> float | None:
    """把供应商自报价格换算成元。币种不认识/单位对不上就返回 None（不比）。"""
    amount = getattr(quote, "amount", None)
    if amount is None:
        amount = _first_number(getattr(quote, "price", "") or "")
    if amount is None:
        return None
    currency = (getattr(quote, "currency", "") or "CNY").strip().upper()
    if currency in ("CNY", "RMB", "¥", "YUAN"):
        return float(amount)
    if currency in ("USD", "$", "US$"):
        return float(amount) * USD_CNY
    # credits / 点数 / 空串：单位由供应商定义，宿主不做假设
    return None


def reconcile_quote(
    provider,
    request,
    *,
    local_yuan: float | None,
    divergent_ratio: float = DIVERGENT_RATIO,
    logger: logging.Logger | None = None,
) -> QuoteCheck:
    """拿供应商实价比对本地估价。**永不抛异常、永不阻断下单。**

    ``local_yuan`` 传本地价目表算出来的成本（元）；拿不到就传 None，
    此时只能确认"供应商能报出价"，做不了比对。
    """
    log = logger or _log
    try:
        quote = base.query_price(provider, request)
    except Exception:  # noqa: BLE001 —— query_price 本身已兜底，这里再兜一层
        quote = None
    if quote is None:
        return QuoteCheck(local_yuan=local_yuan, verdict="no_remote")

    try:
        remote = _remote_yuan(quote)
    except Exception:  # noqa: BLE001
        remote = None
    if remote is None:
        # 有报价但比不了（单位/币种不认识）：记 debug，绝不当错误
        log.debug(
            "供应商实价无法换算，跳过对账：price=%r unit=%r currency=%r",
            getattr(quote, "price", None),
            getattr(quote, "unit", None),
            getattr(quote, "currency", None),
        )
        return QuoteCheck(local_yuan=local_yuan, remote=quote, verdict="not_comparable")

    if not local_yuan or local_yuan <= 0:
        return QuoteCheck(local_yuan=local_yuan, remote=quote, remote_yuan=remote, verdict="not_comparable")

    ratio = remote / local_yuan
    if ratio >= divergent_ratio:
        # ⚠️ 这是唯一值得告警的分支：本地价目表可能已经过期（上游涨价/改了计价单位）。
        # 用 warning 而不是 info，是为了让运维在日志里真能看见——否则这套对账
        # 静默跑一年也不会有人发现价目表错了。
        log.warning(
            "供应商实价显著高于本地估价（%.2fx）：remote=%.4f 元 local=%.4f 元 "
            "price=%r unit=%r currency=%r model=%r —— 价目表可能过期，请核对",
            ratio,
            remote,
            float(local_yuan),
            getattr(quote, "price", None),
            getattr(quote, "unit", None),
            getattr(quote, "currency", None),
            getattr(request, "model", None),
        )
        return QuoteCheck(
            local_yuan=float(local_yuan),
            remote=quote,
            remote_yuan=remote,
            ratio=ratio,
            verdict="divergent",
            message=f"供应商实价 {remote:.4f} 元，是本地估价 {float(local_yuan):.4f} 元的 {ratio:.2f} 倍",
        )

    if ratio <= 1 / divergent_ratio:
        return QuoteCheck(
            local_yuan=float(local_yuan),
            remote=quote,
            remote_yuan=remote,
            ratio=ratio,
            verdict="remote_lower",
        )
    return QuoteCheck(
        local_yuan=float(local_yuan),
        remote=quote,
        remote_yuan=remote,
        ratio=ratio,
        verdict="match" if abs(ratio - 1.0) <= 0.2 else "remote_higher",
    )


def provider_balance(provider) -> object | None:
    """问一次供应商余额（对账/运营观测用）。拿不到返回 None，不抛。"""
    try:
        return base.query_balance(provider)
    except Exception:  # noqa: BLE001
        return None
