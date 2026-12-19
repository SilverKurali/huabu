"""模型的上下文窗口 / 最大输出上限表（移植自 Toonflow）。

来源仓库：`HBAI-Ltd/Toonflow-app`
来源文件：`apps/server/src/utils/ai/modelContextLimits.ts`
License: MIT License, Copyright (c) 2026 HBAI-Ltd

移植口径（**故意做窄**，见下面三条）：

1. **只收能核实的**。表里每一条都对应 Toonflow 原始条目里带官方文档链接的那一行，
   并且该模型 ID 在 work5 自己的模型目录（`models` 表）里确实存在。
   查不到的模型一律返回 `None` —— 调用方必须退回原有行为。
   为什么宁可返回 `None` 也不猜：**猜小了会误拒用户自己的提示词（硬失败），
   猜不到只是维持现状、把判断交给供应商（软失败）**。把软失败改成硬失败不划算。
2. **只移植「精确 ID → 规范化名 → 显式别名」三段匹配**。Toonflow 还有一段
   "循环剥掉 latest/free/nitro/thinking/… 路由后缀"的逻辑，这里**不移植**：
   work5 的模型 ID 是管理员手填的、不带路由后缀，多一条剥离规则就多一个
   把两个不同型号撞在一起的机会。
3. **只剥日期后缀**（`YYYYMMDD` 或 `YYMMDD`，紧贴结尾）。`agnes-2.5-pro-alpha`、
   `deepseek-v4-pro-0813` 这类**非日期**后缀一律不认 —— 这正是变体/未核实快照
   被删掉之后必须守住的边界，否则它们会从后门重新获得基础型号的额度。
   同理，Toonflow 专门写了一条正则拒绝 `distill` / `fine-tuned`，这里不需要：
   匹配是"规范化后整串相等"，`deepseek-v4-flash-distill` 与 `deepseek-v4-flash`
   本来就不相等，不存在继承的可能。

已知边界（写在这里，避免以后有人以为这里是全量的）：
- 表里只有 7 条，且窗口全部 ≥ 262144 token；`prompt.py` 现有的字符闸是 12000 字符，
  因此**当前生产上一个 422 都不会触发** —— 这一层是地基，不是行为变更。
- 图的 token 不计入（一次 analyze 最多 3 张图，视觉模型按图计 token 的量级是
  数百到上千，远小于这里的窗口，先不引入无法核实的数字）。

后续（**本轮不实现**，留给下一轮决策）：把 12000 字符的一刀切改成
"按模型预算 = min(配置的字符闸, 窗口 − 预留能装下的字符数)"，其中预留要覆盖
系统提示词与期望输出（已知 `max_tokens` 时用它，未知时用保守常量）；配置的
字符闸仍然保留，好让管理员即使上了 1M 窗口的模型也能自己封顶成本。
需要说清的是：在 analyze 路径上（`/api/prompt/analyze-shot`）**放宽这个上限不扣用户积分**
（该端点不扣积分），但**会提高上游成本与延迟** —— 这个取舍要下一轮拍板，不在本轮。
"""

from __future__ import annotations

import math
import unicodedata
from dataclasses import dataclass
from typing import Final

#: CJK 每字最少 / 最多折合多少 token。
#: 方向：真实 tokenizer 对中文约 0.7~1.5 token/字，取中值 1 字 ≈ 1 token。
CJK_TOKENS_PER_CHAR_LOW: Final[float] = 0.7
CJK_TOKENS_PER_CHAR_HIGH: Final[float] = 1.5

#: 拉丁/ASCII 每 token 最多 / 最少折合多少个字符（英文实测约 3.5 字符/token）。
#: 方向：**下界估计用 7 字符/token**，即"最省 token"的乐观假设，
#: 这样长英文提示词不会被误判成超限。
LATIN_CHARS_PER_TOKEN_LOW: Final[float] = 7.0
LATIN_CHARS_PER_TOKEN_HIGH: Final[float] = 3.0


@dataclass(frozen=True)
class ModelLimit:
    """一条模型额度；`source` 是核对时看的官方文档（含原始条目给的那一行）。"""

    model_id: str
    context_window: int
    max_tokens: int
    source: str


#: 表体。**新增条目前先回答三个问题**：模型 ID 在 work5 配得到吗？官方文档哪一行？
#: 数字与文档一致吗？三个都答不上就不要加，返回 None 是安全答案。
CONTEXT_LIMITS: Final[tuple[ModelLimit, ...]] = (
    # DeepSeek：https://api-docs.deepseek.com/quick_start/pricing/
    #          https://api-docs.deepseek.com/api/create-chat-completion/
    ModelLimit("deepseek-flash", 1048576, 393216, "deepseek pricing / create-chat-completion"),
    ModelLimit("deepseek-v4-flash", 1048576, 393216, "deepseek pricing / create-chat-completion"),
    # Kimi：https://platform.kimi.ai/docs/models
    #       输入与输出共用窗口，实际输出上限还要扣掉 prompt_tokens。
    ModelLimit("kimi-k3", 1048576, 1048576, "platform.kimi.ai docs/models"),
    ModelLimit("kimi-k2.6", 262144, 262144, "platform.kimi.ai docs/models"),
    # Agnes：https://www.agnes-ai.com/zh-Hans/docs/agnes-30-flash
    #        https://www.agnes-ai.com/zh-Hans/docs/agnes-25-flash
    #        https://www.agnes-ai.com/zh-Hans/docs/agnes-25-pro
    ModelLimit("agnes-3.0-flash", 524288, 65536, "agnes-ai.com docs/agnes-30-flash"),
    ModelLimit("agnes-2.5-flash", 524288, 65536, "agnes-ai.com docs/agnes-25-flash"),
    ModelLimit("agnes-2.5-pro", 1048576, 65536, "agnes-ai.com docs/agnes-25-pro"),
)

#: 显式别名：**规范化后的名字 → 表里的 `model_id`**。
#: 当前为空（没有一条能核实是同一型号的等价名 —— 编一条就等于凭空造数字）。
#: 它存在的意义是留一个"只加数据、不加逻辑"的口子：以后管理员填了某个只在中转站
#: 出现的等价 ID，并能在官方文档里找到对应型号时，在这里加一行即可。
ALIASES: Final[dict[str, str]] = {}


def normalize_model_id(model_id: str) -> str:
    """把模型 ID 归一到 `kimi-k2.6` → `kimi-k-2-6` 这种形状。

    变换顺序照抄 Toonflow：NFKC → 去空白 → 小写 → 非字母数字转 `-`
    → 字母/数字交界处插 `-` → 去首尾与重复的 `-`。**不做**任何"去掉路由后缀"的处理。
    """
    text = unicodedata.normalize("NFKC", model_id).strip().lower()
    chars: list[str] = []
    for char in text:
        if char.isalnum():
            chars.append(char)
        else:
            chars.append("-")
    merged: list[str] = []
    for index, char in enumerate(chars):
        if merged and char != "-":
            prev = merged[-1]
            if (prev.isalpha() and char.isdigit()) or (prev.isdigit() and char.isalpha()):
                merged.append("-")
        merged.append(char)
    return "-".join(part for part in "".join(merged).split("-") if part)


def _build_index(rows: tuple[ModelLimit, ...]) -> dict[str, ModelLimit]:
    """规范化名 → 条目；规范化后重名的直接报错（撞名等于静默改额度）。"""
    index: dict[str, ModelLimit] = {}
    for row in rows:
        name = normalize_model_id(row.model_id)
        if name in index and index[name] != row:
            raise ValueError(f"model_limits 表里规范化名撞车：{name}")
        index[name] = row
    return index


_BY_NAME: Final[dict[str, ModelLimit]] = _build_index(CONTEXT_LIMITS)

def _strip_date_suffix(name: str) -> str:
    """只剥紧贴结尾的日期：`-20260501` 或 `-260501`；其它后缀原样返回。"""
    head, _, tail = name.rpartition("-")
    if not head or not tail.isdigit():
        return name
    if len(tail) == 8 and tail.startswith("20"):
        return head
    if len(tail) == 6:
        return head
    return name


def find_model_context_limits(model_id: str) -> dict[str, int] | None:
    """查一个模型的两项上限；**查不到返回 None**（调用方要保持原有行为）。

    匹配顺序：精确 ID → 规范化名（含剥日期后缀）→ 显式别名。
    """
    if not isinstance(model_id, str):
        return None
    raw = model_id.strip()
    if not raw:
        return None

    # ① 精确 ID 优先（管理员填的和表里写的一字不差）
    for row in CONTEXT_LIMITS:
        if row.model_id == raw:
            return {"context_window": row.context_window, "max_tokens": row.max_tokens}

    name = normalize_model_id(raw)
    # ② 规范化名，先原样、再剥日期后缀（只有日期能剥）
    for candidate in (name, _strip_date_suffix(name)):
        row = _BY_NAME.get(candidate)
        if row is not None:
            return {"context_window": row.context_window, "max_tokens": row.max_tokens}

    # ③ 显式别名（当前表为空，机制保留）
    alias = ALIASES.get(name) or ALIASES.get(_strip_date_suffix(name))
    if alias:
        for row in CONTEXT_LIMITS:
            if row.model_id == alias:
                return {"context_window": row.context_window, "max_tokens": row.max_tokens}
    return None


def _is_cjk(char: str) -> bool:
    """汉字 / 假名 / 谚文 / 中日韩标点：这些基本是 1 字 ≈ 1 token。"""
    code = ord(char)
    return (
        0x3000 <= code <= 0x303F  # 中日韩标点
        or 0x3040 <= code <= 0x30FF  # 平假名 / 片假名
        or 0x3400 <= code <= 0x4DBF  # 汉字扩展 A
        or 0x4E00 <= code <= 0x9FFF  # 汉字基本区
        or 0xAC00 <= code <= 0xD7AF  # 谚文
        or 0xF900 <= code <= 0xFAFF  # 兼容汉字
        or 0xFF00 <= code <= 0xFFEF  # 全角字符
    )


def estimate_token_range(text: str) -> tuple[int, int]:
    """估算一段文本的 token 数区间 `(下界, 上界)`。

    口径：CJK 按 0.7~1.5 token/字，其余（拉丁/ASCII/标点/空白）按 3~7 字符/token，
    两类分别求和。**误差方向**：下界取最省 token 的假设，因此
    "下界已经超过窗口" 等价于 "我们确定它超了"；反过来，下界没超就一律放行，
    宁可让供应商去报错，也不误拒用户的长英文提示词。
    """
    if not text:
        return (0, 0)
    cjk = sum(1 for char in text if _is_cjk(char))
    other = len(text) - cjk
    low = cjk * CJK_TOKENS_PER_CHAR_LOW + other / LATIN_CHARS_PER_TOKEN_LOW
    high = cjk * CJK_TOKENS_PER_CHAR_HIGH + other / LATIN_CHARS_PER_TOKEN_HIGH
    return (math.ceil(low), math.ceil(high))


@dataclass(frozen=True)
class ContextBudget:
    """一次调用的预算结论；`low > context_window` 才是"确定超了"。"""

    context_window: int
    low: int
    high: int


def prompt_budget(model_id: str, text: str) -> ContextBudget | None:
    """算一次调用的 token 预算；**模型未知返回 None**（调用方必须保持原行为）。"""
    limits = find_model_context_limits(model_id)
    if limits is None:
        return None
    low, high = estimate_token_range(text)
    return ContextBudget(context_window=limits["context_window"], low=low, high=high)
# >>> rust-anything: model-limits-rs is on. `rust-anything disable ../rust/model-limits-rs` removes this block.
def _rust_anything_model_limits_rs():
    import importlib, os, sys
    mode = os.environ.get("RUST_ANYTHING_MODE")
    if mode == "old" or os.environ.get("RUST_ANYTHING_UNIT_MODEL_LIMITS") == "original":
        return
    at = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../rust/model-limits-rs/python"))
    sys.path.insert(0, at)
    try:
        native = importlib.import_module("model_limits_rs")
    except ImportError:
        if mode == "new":
            raise
        return
    finally:
        sys.path.remove(at)
    globals().update({name: getattr(native, name) for name in ["normalize_model_id", "estimate_token_range"]})


_rust_anything_model_limits_rs()
del _rust_anything_model_limits_rs
# <<< rust-anything: model-limits-rs
