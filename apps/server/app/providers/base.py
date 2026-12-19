from dataclasses import dataclass
from math import gcd
from typing import Protocol

# poll_task 的"仍在进行中"状态：远端任务还没出结果，请稍后再查。
# 两段式接口里这是唯一表示非终态的方式——绝不靠抛异常或 sleep 表达。
POLL_PENDING = "pending"


@dataclass
class GenResult:
    status: str  # succeeded | failed | pending（pending 只由 poll_task 返回）
    image_bytes: bytes | None = None
    mime: str = "image/png"
    text: str | None = None
    usage: dict | None = None
    error_code: str | None = None
    error_message: str | None = None
    # R83 人声分离等多轨结果：[(stem 名, 音频字节), ...]
    stems: list[tuple[str, bytes]] | None = None


# ---------- 提交 / 轮询两段式（可恢复异步任务） ----------
#
# 契约见 docs/specs/2026-10-31-work5-queue-contract.md 第 3 节。
#
# - submit_task：只做创建请求，拿到远端任务 ID 立刻返回，**绝不 sleep、绝不轮询**。
#   - status="submitted" + provider_task_id：远端已受理，后续用 poll_task 查。
#   - status="succeeded" + result：适配器本身就同步完成了（保留给将来用）。
#   - status="failed" + error_code/error_message：拿不到 ID 一律走这里，绝不允许
#     返回 submitted 却丢了 ID（否则任务永远恢复不了）。
# - poll_task：只查询一次，返回终态 GenResult 或 GenResult(status=POLL_PENDING)。
#   "pending" 表示"还没出结果，请稍后再查"：轮询退避和总截止都由 worker 用
#   next_poll_at / deadline_at 管，适配器里不放任何循环和等待。
#   查询过程中的瞬时故障（网络错误、非 200、返回体解析不了）同样算 pending，
#   让 worker 按退避重试，直到它自己的 deadline 兜底成 provider_timeout。


@dataclass
class SubmitRequest:
    kind: str  # image | video | text | audio | transcribe
    model: str
    prompt: str = ""
    # 空串 = 未指定（适配器用自家默认）。注意不能默认 "1024x1024"：那是图片档，
    # 视频适配器会把它当"用户选了尺寸"换算成 1:1 发给上游。图片的默认档
    # 由 worker 构造请求时显式给（params.get("size", "1024x1024")）。
    size: str = ""
    #: 视频时长（秒）；0 = 未指定，适配器用自家默认
    duration: int = 0
    reference_images: list[bytes] | None = None
    text: str = ""
    voice: str = "alloy"
    audio: bytes | None = None
    mime: str = "audio/mpeg"


@dataclass
class SubmitOutcome:
    status: str  # submitted | succeeded | failed
    provider_task_id: str | None = None
    result: GenResult | None = None
    error_code: str | None = None
    error_message: str | None = None


@dataclass
class PollRequest:
    kind: str
    model: str
    provider_task_id: str
    #: 接单时由适配器经 saveTaskData 落下的恢复数据（Toonflow ``resumeTask(data)``）。
    #: 只按 ID 就能续查的供应商用不到它；需要轮询游标/子任务列表/签名有效期的才用。
    #: 缺省 None = 老调用点不传，行为与改造前完全一致。
    data: dict | None = None


def is_resumable(provider) -> bool:
    """适配器是否支持 submit/poll 两段式（可跨进程恢复）。

    同步适配器（laozhang / anthropic_messages / responses）没有这个属性，
    它们的调用一旦中断就只能失败，不能重放。
    """
    return bool(getattr(provider, "supports_resume", False))


def size_to_ratio(size: str) -> str:
    """R90：把 "1280x720" 这类 WxH 换算成上游要的比例字符串 "16:9"。

    解析不了（空串/怪格式）就返回 "16:9" 兜底——各家视频 API 的默认横屏比例。
    只认常见档位（精确匹配宽度/高度的整数比），不硬算 GCD：上游本来就只收
    固定几档，算出来的怪比例（如 137:77）反而会被拒。
    """
    try:
        w, h = (int(p) for p in size.lower().split("x", 1))
    except (AttributeError, ValueError):
        return "16:9"
    table = {
        (16, 9): "16:9", (9, 16): "9:16", (1, 1): "1:1",
        (4, 3): "4:3", (3, 4): "3:4",
    }
    g = gcd(w, h) or 1
    return table.get((w // g, h // g), "16:9")


def is_pending(result: GenResult | None) -> bool:
    """poll_task 的结果是否表示"仍在进行中"。"""
    return result is not None and result.status == POLL_PENDING


def supports_two_phase(provider, kind: str) -> bool:
    """该适配器能否用 submit/poll 两段式处理这种 kind。

    ``is_resumable`` 只说明"适配器里存在异步接口"，不说明它覆盖这种 kind：
    例如 MiniMax / 火山方舟只有视频是异步任务，图片仍走同步的
    ``generate_image``；对它们用两段式提交图片会拿到 ``unsupported_kind``。
    所以调度方（worker）在决定走两段式之前应该问这个问题：

        two_phase = supports_two_phase(provider, kind)

    适配器可以用 ``supported_kinds`` 声明覆盖范围；没声明的视为全都支持。
    """
    if not is_resumable(provider):
        return False
    kinds = getattr(provider, "supported_kinds", None)
    if kinds is None:
        return True
    return kind in kinds


# ---------- 可选能力：供应商自报实价 / 余额（Toonflow getPrice / getBalance） ----------
#
# 这两个能力**全部是可选的**：适配器实现了就调用，没实现就当没有。
# 它们只用于「对账」和「运营观测」，绝不能成为下单的前置条件——
# 拿不到实价必须退回本地价目表，拿不到余额必须静默跳过。
#
# 语义照抄 Toonflow：
# - getPrice 只读估价，不创建任务、不扣费；参考素材只传元信息（mimeType/sizeBytes/
#   宽高/时长/帧率），**不传** base64、二进制、URL 或本地路径。
# - getBalance 的计价单位由供应商自己返回（credits / USD / CNY / 点数…），
#   宿主不得假设单位，所以 Balance.unit 是必填字符串。


@dataclass
class PriceRequest:
    """估价请求：只有元信息，没有素材本体。"""

    kind: str  # image | video | text | audio | transcribe
    model: str
    size: str = ""
    duration: int = 0
    prompt_chars: int = 0
    #: 参考素材的**元信息**列表，每项如 {"mime_type": "image/png", "size_bytes": 1234,
    #: "width": 1024, "height": 1024, "duration": 0, "frame_rate": 0.0}
    references: list[dict] | None = None


@dataclass
class PriceQuote:
    """供应商自报价格。``price`` 是给人和给对账用的原始串（如 "0.35 元/张"）。"""

    price: str
    tips: str = ""
    #: 结构化金额（供应商能给就给，给不了就留 None，由对账侧从 price 里抠数字）
    amount: float | None = None
    #: 计价单位：per_image / per_second / per_1k_char / per_1m_token / per_call
    unit: str = ""
    #: 币种：CNY / USD / credits …（供应商自报，宿主不换算）
    currency: str = ""


@dataclass
class Balance:
    """供应商侧账户余额。``unit`` 由供应商返回，宿主不做单位假设。"""

    balance: float
    unit: str
    key_balance: float | None = None
    total_consumption: float | None = None
    total_recharge: float | None = None


def supports_price(provider) -> bool:
    """适配器是否实现了 ``get_price``。"""
    return callable(getattr(provider, "get_price", None))


def supports_balance(provider) -> bool:
    """适配器是否实现了 ``get_balance``。"""
    return callable(getattr(provider, "get_balance", None))


def query_price(provider, request: PriceRequest) -> PriceQuote | None:
    """问一次供应商实价；任何失败都返回 None（**绝不抛给调用方**）。

    适配器自己抛异常、返回怪类型、超时——一律吞掉降级成 None。
    这是"可选能力"的定义：它的失败不允许影响主链路。
    """
    if not supports_price(provider):
        return None
    try:
        quote = provider.get_price(request)
    except Exception:  # noqa: BLE001 —— 可选能力，失败即降级
        return None
    if isinstance(quote, PriceQuote):
        return quote
    # 容忍适配器直接返回 {"price": "...", "tips": "..."}
    if isinstance(quote, dict) and quote.get("price") is not None:
        try:
            return PriceQuote(
                price=str(quote.get("price") or ""),
                tips=str(quote.get("tips") or ""),
                amount=quote.get("amount"),
                unit=str(quote.get("unit") or ""),
                currency=str(quote.get("currency") or ""),
            )
        except Exception:  # noqa: BLE001
            return None
    return None


def query_balance(provider) -> Balance | None:
    """问一次供应商余额；任何失败都返回 None（**绝不抛给调用方**）。"""
    if not supports_balance(provider):
        return None
    try:
        got = provider.get_balance()
    except Exception:  # noqa: BLE001
        return None
    if isinstance(got, Balance):
        return got
    if isinstance(got, dict) and got.get("balance") is not None and got.get("unit"):
        try:
            return Balance(
                balance=float(got["balance"]),
                unit=str(got["unit"]),
                key_balance=got.get("key_balance"),
                total_consumption=got.get("total_consumption"),
                total_recharge=got.get("total_recharge"),
            )
        except Exception:  # noqa: BLE001
            return None
    return None


class Provider(Protocol):
    name: str

    def generate_image(
        self,
        model: str,
        prompt: str,
        size: str = "1024x1024",
        reference_images: list[bytes] | None = None,
    ) -> GenResult: ...

    def generate_text(
        self, model: str, prompt: str, reference_images: list[bytes] | None = None
    ) -> GenResult: ...

    #: 可选能力：流式文本。**不是所有适配器都必须实现**（本机模拟供应商、纯同步上游、
    #: 异步任务型适配器都可以没有）。调用方用 ``getattr(provider, "stream_text", None)``
    #: 探测，没有就退回 generate_text —— 绝不因为缺这个能力而报错。
    #: 约定：每收到一段增量就同步调一次 ``on_delta(text)``；返回的 GenResult 里
    #: ``text`` 是**整段**最终文本（与 on_delta 拼起来一致），失败语义与 generate_text 相同。
    def stream_text(
        self, model: str, prompt: str, on_delta, reference_images: list[bytes] | None = None
    ) -> GenResult: ...

    def generate_transcribe(
        self, model: str, audio: bytes, mime: str = "audio/mpeg"
    ) -> GenResult: ...

    def generate_video(
        self,
        model: str,
        prompt: str,
        reference_images: list[bytes] | None = None,
        size: str = "",
        duration: int = 0,
    ) -> GenResult: ...

    def generate_audio(self, model: str, text: str, voice: str = "alloy") -> GenResult: ...

    # 媒体编辑（R86）：只有具备这些能力的适配器（如 liblibai）才实现。
    def edit_image(self, operation: str, image: bytes, model: str | None = None, **params) -> GenResult: ...
    def edit_video(self, operation: str, video: bytes, model: str | None = None, **params) -> GenResult: ...
    def separate_audio(self, audio: bytes, model: str | None = None) -> GenResult: ...


# 适配器 = 接口协议，按具体 API 端点区分
ADAPTERS = {
    "minimax": "MiniMax（视频异步任务，语音待适配）",
    "dashscope": "阿里云百炼（图片/视频走 DashScope 原生异步接口）",
    "volcengine": "火山方舟（/api/v3，视频为异步任务）",
    "chat_completions": "Chat Completions（/chat/completions，另含 /images、/audio/speech）",
    "anthropic_messages": "Anthropic Messages（/v1/messages）",
    "responses": "Responses（/responses）",
    "sapiens": "Sapiens（/videos + /agnesapi 异步轮询）",
    "liblibai": "LiblibAI（/api/task/generation/* 媒体编辑任务 + /gateway/* 推理）",
}


def build_provider(adapter: str, base_url: str, api_key: str):
    """按数据库里的供应商配置构造适配器。

    adapter 表示调用协议，不是平台名：
    - openai_compatible：任何遵循 /v1/chat/completions、/v1/images/generations、
      /v1/audio/speech 的服务（OpenAI 官方、火山方舟、通义、各类聚合网关）
    - sapiens：Sapiens AI（Agnes）专有，视频走 /v1/videos + /agnesapi 轮询
    """
    if adapter == "minimax":
        from .minimax import MinimaxProvider

        return MinimaxProvider(base_url=base_url, api_key=api_key)
    if adapter == "dashscope":
        from .dashscope import DashScopeProvider

        return DashScopeProvider(base_url=base_url, api_key=api_key)
    if adapter == "volcengine":
        from .volcengine import VolcengineProvider

        return VolcengineProvider(base_url=base_url, api_key=api_key)
    if adapter == "sapiens":
        from .agnes import AgnesProvider

        return AgnesProvider(base_url=base_url, api_key=api_key)
    if adapter == "liblibai":
        from .liblibai import LiblibaiProvider

        return LiblibaiProvider(base_url=base_url, api_key=api_key)
    if adapter == "anthropic_messages":
        from .anthropic import AnthropicProvider

        return AnthropicProvider(base_url=base_url, api_key=api_key)
    if adapter == "responses":
        from .openai_responses import ResponsesProvider

        return ResponsesProvider(base_url=base_url, api_key=api_key)
    from .laozhang import LaozhangProvider

    return LaozhangProvider(base_url=base_url, api_key=api_key)


def get_provider(name: str) -> Provider:
    """回退路径（.env 默认配置），名字沿用历史值。"""
    if name in ("agnes", "sapiens"):
        from .agnes import AgnesProvider

        return AgnesProvider()
    if name in ("laozhang", "openai_compatible"):
        from .laozhang import LaozhangProvider

        return LaozhangProvider()
    raise ValueError(f"unknown provider: {name}")
