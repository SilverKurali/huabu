"""文本按 token 结算：服务端定价快照 + 全额记账（允许欠款）。

三条硬约束：

1. **价格来自提交时的快照**，不是完成时的模型价（管理员改价不能追溯已提交的任务）。
2. **只认服务端写的快照**：快照存在 Task.params_json 的 ``billing`` 下，由生成路由写入，
   客户端提交的字段不会进入这个位置。
3. **补扣全额入账**：实际用量高于预扣时，差额一次性全额扣下，余额允许变成负数（欠款）；
   账本金额完整，``Task.credit_cost``/``billing.charged`` 记录实际全额，``uncollected`` 一律 0。
   欠款期间新的生成/算子/对话在服务端被拒（``account_in_debt``），充值后自动恢复。
   旧任务的终态账单只读，不追缴、不重写。

结算必须跑在 worker 的**同一个事务**里；退款/补扣用的是账本里的 SAVEPOINT，
所以补扣失败只会回滚那一次余额变更，不会连带回滚已经写入的产物。
"""

import json
import math
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_CEILING
from typing import Any

from sqlalchemy.orm import Session

from .config import settings
from .ledger import charge_task_supplement, refund

SNAPSHOT_VERSION = 1
#: 只有这个计量单位的文本模型才按 token 结算；其余保持固定价语义
METERED_UNIT = "per_1m_token"
#: 单侧 token 上限：超出即视为异常上报，避免离谱数值把余额一次性打穿
MAX_TOKENS = 10 ** 9

MODE_METERED = "metered"
MODE_FIXED = "fixed"
MODE_FREE = "free"
#: 免费额度耗尽后改用付费钱包（原免费单价 × 0.5）：按次收费，不参与 token 结算
MODE_FREE_FALLBACK = "free_paid_fallback"
#: 没有快照的历史任务（升级前提交）：保留预扣、标记 legacy
MODE_LEGACY = "legacy"
_KNOWN_MODES = (MODE_METERED, MODE_FIXED, MODE_FREE, MODE_LEGACY, MODE_FREE_FALLBACK, "free_call")


@dataclass
class Usage:
    prompt_tokens: int
    completion_tokens: int


def _finite_number(value: Any, default: float) -> float:
    """快照里的数字：非数字/非有限/负数一律退回默认值，不让脏数据参与计价。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number) or number < 0:
        return default
    return number


def free_billing_snapshot(model) -> dict:
    """免费通道快照：按次扣免费积分，不参与付费 token 结算。

    冻结日期桶：跨午夜之后未开始执行的任务必须失败并退回原桶。
    """
    return {
        "version": SNAPSHOT_VERSION,
        "mode": "free_call",
        "wallet": "free",
        "free_rate": max(1, int(getattr(model, "free_credit_rate", 1) or 1)),
        "bucket": (active_day() or local_today()).isoformat(),
        "prepaid": max(1, int(getattr(model, "free_credit_rate", 1) or 1)),
    }


def local_today():
    from .wallet import local_now

    return local_now().date()


def free_fallback_snapshot(model, amount: int) -> dict:
    """免费额度耗尽、改用付费钱包时的计费快照：按次扣付费积分，不参与 token 结算。

    ``mode`` 单列一个值（不是 MODE_FREE），否则 ``settle_task`` 会把本次付费预扣
    当成免费模型退回去。``is_free=False`` + ``prepaid=amount`` 是结算侧的事实依据。
    """
    return {
        "version": SNAPSHOT_VERSION,
        "mode": MODE_FREE_FALLBACK,
        "wallet": "paid",
        "unit": "",
        "credit_cny": float(settings.credit_cny or 0.01),
        "margin": 1.0,
        "cost_input": 0.0,
        "cost_output": 0.0,
        "is_free": False,
        "prepaid": int(amount),
        "free_rate": max(1, int(getattr(model, "free_credit_rate", 1) or 1)),
    }


def active_day():
    from .wallet import active_day as _active

    return _active()


def billing_snapshot(model) -> dict:
    """提交任务时冻结的计费参数。字段全部来自服务端模型目录。"""
    if getattr(model, "is_free", False):
        mode = MODE_FREE
    elif getattr(model, "cost_unit", "") == METERED_UNIT:
        mode = MODE_METERED
    else:
        mode = MODE_FIXED
    return {
        "version": SNAPSHOT_VERSION,
        "mode": mode,
        "unit": getattr(model, "cost_unit", "") or "",
        "credit_cny": float(settings.credit_cny or 0.01),
        "margin": _finite_number(getattr(model, "margin", 1.2), 1.2),
        "cost_input": _finite_number(getattr(model, "cost_input", 0.0), 0.0),
        "cost_output": _finite_number(getattr(model, "cost_output", 0.0), 0.0),
        "is_free": bool(getattr(model, "is_free", False)),
        # 免费模型不预扣：即使目录里残留了非零 credit_rate 也不能向用户收钱
        "prepaid": 0 if getattr(model, "is_free", False) else int(getattr(model, "credit_rate", 0) or 0),
    }


def parse_usage(raw: Any) -> Usage | None:
    """把供应商返回的 usage 变成 (输入, 输出) token 数；不可用返回 None。

    - 同时支持 prompt/completion 与 input/output 两套键名；
    - **显式 0 是有效值**，与"没返回"完全不同（后者返回 None）；
    - 负数、非有限、非整数、布尔、字符串、超大值一律判为不可用，不猜、不截断。
    """
    if not isinstance(raw, dict):
        return None

    def side(primary: str, alias: str) -> int | None:
        sentinel = object()
        value = raw.get(primary, sentinel)
        if value is sentinel:
            value = raw.get(alias, sentinel)
        if value is sentinel:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if isinstance(value, float):
            if not math.isfinite(value) or not value.is_integer():
                return None
            value = int(value)
        if value < 0 or value > MAX_TOKENS:
            return None
        return int(value)

    prompt_tokens = side("prompt_tokens", "input_tokens")
    completion_tokens = side("completion_tokens", "output_tokens")
    if prompt_tokens is None or completion_tokens is None:
        return None
    return Usage(prompt_tokens=prompt_tokens, completion_tokens=completion_tokens)


def _decimal(value: Any) -> Decimal | None:
    """把快照里的数字转成 Decimal；非数字/非有限/负数返回 None（不猜、不四舍五入）。"""
    try:
        number = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return None
    if not number.is_finite() or number < 0:
        return None
    return number


def snapshot_decimals(snapshot: dict) -> dict[str, Decimal] | None:
    """校验计量快照并转成精确十进制；缺字段/脏字段一律返回 None（→ 保守回退）。

    这里**绝不**读 settings 或当前模型价：完成时只能用提交时冻结的值。
    """
    numbers: dict[str, Decimal] = {}
    for key in ("credit_cny", "margin", "cost_input", "cost_output"):
        value = _decimal(snapshot.get(key))
        if value is None:
            return None
        numbers[key] = value
    if numbers["credit_cny"] <= 0:
        return None
    return numbers


def price_from_snapshot(snapshot: dict, usage: Usage) -> int:
    """按快照计价（与既有 search_credits 同一套毛利/汇率含义，只是用冻结值）。

    取整规则：用 Decimal 对精确值向上取整，不先抹平小数——
    "刚好比整数多一点"必须进一位，不能被浮点噪声抹掉。
    有效零用量沿用既有最低 1 积分规则（与"用量缺失"是两件事，后者不结算）。
    """
    if snapshot.get("is_free") or snapshot.get("mode") == MODE_FREE:
        return 0
    numbers = snapshot_decimals(snapshot)
    if numbers is None:
        raise ValueError("计费快照不可用")
    yuan = (
        Decimal(usage.prompt_tokens) * numbers["cost_input"]
        + Decimal(usage.completion_tokens) * numbers["cost_output"]
    ) / Decimal(1_000_000)
    credits = yuan * numbers["margin"] / numbers["credit_cny"]
    if credits <= 0:
        return 1  # 有效零用量：沿用既有最低 1 积分
    return int(credits.to_integral_value(rounding=ROUND_CEILING))


def load_task_params(task) -> dict:
    """安全解析任务参数：合法 JSON 但不是对象（[] / null / 数字）一律当空对象。"""
    raw = task.params_json if task is not None else None
    try:
        params = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return params if isinstance(params, dict) else {}


def _read_snapshot(task) -> dict | None:
    """读出服务端写入的快照；形状不对就当作没有快照（保守回退）。"""
    block = load_task_params(task).get("billing")
    if not isinstance(block, dict):
        return None
    if block.get("version") != SNAPSHOT_VERSION or block.get("mode") not in _KNOWN_MODES:
        return None
    return block


def _write_snapshot(task, block: dict, result: dict) -> None:
    params = load_task_params(task)
    params["billing"] = {**block, **result}
    task.params_json = json.dumps(params, ensure_ascii=False)


def settle_task(session: Session, task, usage: Any) -> dict:
    """在 worker 的事务里结算一次文本任务，返回写入 params 的 billing 块。

    只做"读快照 → 算实价 → 退/补差额 → 记账"，不提交事务，不重试供应商。
    """
    snapshot = _read_snapshot(task)
    if snapshot is not None and snapshot.get("settlement"):
        # 已有终态结算：原样返回，绝不重算价格、绝不再补扣/追缴
        return _summary(snapshot)

    prepaid = int(task.credit_cost or 0)
    parsed = parse_usage(usage)

    if snapshot is not None and snapshot.get("mode") == "free_call":
        # 免费通道按次收费：不参与 token 结算，成功即已按次扣费
        result = _result(settlement="free", prepaid=prepaid, actual=prepaid, charged=prepaid)
        _apply(task, prepaid, parsed, result)
        return result

    if snapshot is not None and snapshot.get("mode") == MODE_FREE_FALLBACK:
        # 免费额度耗尽的付费兜底：按次收费，成功即已按次扣费
        result = _result(
            settlement="free_paid_fallback", prepaid=prepaid, actual=prepaid, charged=prepaid
        )
        _apply(task, prepaid, parsed, result)
        return result

    if snapshot is None:
        # 升级前提交、或快照损坏：保留预扣，明确标注，不臆造冻结价格
        result = _result(
            settlement="legacy", prepaid=prepaid, actual=None, charged=prepaid,
            warning="该任务没有计费快照（升级前提交或快照异常），本次按预扣积分结算。",
        )
        _apply(task, prepaid, parsed, result)
        return result

    if snapshot.get("mode") != MODE_METERED:
        # 免费模型 / 固定价模型：用量只作统计，不改钱
        charged = 0 if snapshot.get("mode") == MODE_FREE else prepaid
        if charged != prepaid:  # 理论上不会走到：免费模型预扣就是 0
            charged = _refund_difference(session, task, prepaid, charged)
        result = _result(settlement="free" if snapshot.get("mode") == MODE_FREE else "fixed",
                         prepaid=prepaid, actual=charged, charged=charged)
        _apply(task, charged, parsed, result)
        return result

    if snapshot_decimals(snapshot) is None:
        # 快照字段缺失/非法：不能拿"当前"汇率或模型价补救，只能保守按预扣结算
        result = _result(
            settlement="legacy", prepaid=prepaid, actual=None, charged=prepaid,
            warning="计费快照不完整，无法按用量结算，本次按预扣积分结算。",
        )
        _apply(task, prepaid, parsed, result)
        return result

    if parsed is None:
        result = _result(
            settlement="usage_unavailable", prepaid=prepaid, actual=None, charged=prepaid,
            warning="供应商没有返回可用的 token 用量，本次按预扣积分结算。",
        )
        _apply(task, prepaid, None, result)
        return result

    actual = price_from_snapshot(snapshot, parsed)
    if actual == prepaid:
        result = _result(settlement="settled", prepaid=prepaid, actual=actual, charged=prepaid)
        _apply(task, prepaid, parsed, result)
        return result

    if actual < prepaid:
        refunded = prepaid - actual
        refund(session, _user(session, task), refunded, "task", str(task.id))
        result = _result(settlement="refunded", prepaid=prepaid, actual=actual, charged=actual,
                         refunded=refunded)
        _apply(task, actual, parsed, result)
        return result

    # 实际高于预扣：**全额**补扣（允许把余额扣成负数＝欠款）
    difference = actual - prepaid
    user = _user(session, task)
    entry = charge_task_supplement(session, user, difference, "task", str(task.id))
    balance = int(entry.balance_after)
    warning = None
    if balance < 0:
        warning = (
            f"本次按实际用量结算 {actual} 积分（预扣 {prepaid}），"
            f"本次结算后余额 {balance}，欠 {-balance} 积分；充值后恢复生成。"
        )
    result = _result(settlement="charged_extra", prepaid=prepaid, actual=actual, charged=actual,
                     extra_charged=difference, warning=warning)
    _apply(task, actual, parsed, result)
    return result


def _user(session: Session, task):
    from .models import User

    return session.get(User, task.user_id)


def _refund_difference(session: Session, task, prepaid: int, target: int) -> int:
    if prepaid > target:
        refund(session, _user(session, task), prepaid - target, "task", str(task.id))
    return target


def _result(*, settlement: str, prepaid: int, actual: int | None, charged: int,
            uncollected: int = 0, refunded: int = 0, extra_charged: int = 0,
            warning: str | None = None) -> dict:
    return {
        "settlement": settlement,
        "prepaid": int(prepaid),
        "actual": None if actual is None else int(actual),
        "charged": int(charged),
        "uncollected": int(uncollected),
        "refunded": int(refunded),
        "extra_charged": int(extra_charged),
        "warning": warning,
    }


def _apply(task, charged: int, usage: Usage | None, result: dict) -> None:
    task.credit_cost = int(charged)
    if usage is not None:
        task.prompt_tokens = usage.prompt_tokens
        task.completion_tokens = usage.completion_tokens
    snapshot = _read_snapshot(task) or {}
    block = snapshot if snapshot else {"version": SNAPSHOT_VERSION, "mode": MODE_LEGACY}
    if usage is not None:
        result = {**result, "input_tokens": usage.prompt_tokens, "output_tokens": usage.completion_tokens}
    _write_snapshot(task, block, result)


def _summary(block: dict) -> dict:
    return {
        "version": int(block.get("version") or SNAPSHOT_VERSION),
        "mode": str(block.get("mode") or MODE_FIXED),
        "settlement": str(block.get("settlement") or "settled"),
        "prepaid": int(block.get("prepaid") or 0),
        "actual": block.get("actual"),
        "charged": int(block.get("charged") or 0),
        "uncollected": int(block.get("uncollected") or 0),
        "refunded": int(block.get("refunded") or 0),
        "extra_charged": int(block.get("extra_charged") or 0),
        "input_tokens": block.get("input_tokens"),
        "output_tokens": block.get("output_tokens"),
        "warning": block.get("warning"),
    }


def describe_task(task) -> dict | None:
    """只读视图：给 API/画布用的计费摘要；没有结算结果就返回 None。"""
    block = _read_snapshot(task)
    if not block or "settlement" not in block:
        return None
    return _summary(block)


def mark_failed_refunded(task, refunded: int) -> None:
    """任务失败并已退款：把净扣记 0，并在有快照时留下结算记录。

    只对提交时写过计费快照的（文本）任务生效；其他类型保持原样，
    避免给图片/视频任务凭空多出一个 billing 字段。
    """
    block = _read_snapshot(task)
    task.credit_cost = 0
    if block is None:
        return
    result = _result(
        settlement="failed_refunded", prepaid=int(refunded or 0), actual=None, charged=0,
        refunded=int(refunded or 0),
    )
    _write_snapshot(task, block, result)
