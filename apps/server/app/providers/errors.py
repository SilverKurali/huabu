"""可识别的错误码（**闭集**）。

移植自 Toonflow 的 ``FfmpegRequiredError { name, code: "FFMPEG_REQUIRED", status: 424 }``
（``packages/providers/types.d.ts``）。Toonflow 把「缺 ffmpeg」做成一等错误码，
宿主前端据此弹出"要不要帮你下载安装"的交互；供应商只负责继续往上抛。

本仓原先的错误码是**散落的字符串字面量**：同一个「上游 429」在 8 个适配器里
各写一遍 ``"provider_busy" if ... else "provider_error"``，没有任何地方能穷举
"系统一共可能吐出哪些码"。于是前端只能靠 ``if/else`` 猜，管理后台也翻译不全。

这里做三件事：

1. :class:`ErrorCode` —— 全部可发码的常量表（值即 wire 码，全部 ``snake_case``，
   满足 ``task_history._SAFE_CODE_RE`` 的 ``[a-z][a-z0-9_]{0,63}`` 约束）；
2. :func:`classify_upstream` —— **唯一**把「HTTP 状态 + 上游正文」翻成码的地方，
   适配器不许再自己拼；
3. :class:`ProviderError` —— 需要携带 ``status`` 的可抛异常，供媒体/上传这类
   需要前端做交互的路径使用（``status`` 对齐 Toonflow 的 424 语义）。

闭集不变量由 ``tests/test_provider_errors.py`` 用 AST 扫 ``app/providers/*.py``
的全部 ``error_code=<字面量>`` 断言——新增字面量而忘了登记，测试会直接红。
"""

from __future__ import annotations

import re
from typing import Any

from .base import GenResult, SubmitOutcome


class ErrorCode:
    """错误码常量表。**属性名是语义，值才是 wire 码。**

    几个值刻意与历史行为保持一致（``provider_busy`` / ``provider_error``），
    因为 ``worker.py`` 对 ``provider_busy`` 有"标记 Key 不健康"的特判、
    ``task_history.SAFE_ERROR_MESSAGES`` 也按这些值翻中文文案；
    改值等于改线上契约，收益为零、风险为真。
    """

    # ---------- 本次新增：Toonflow 契约等价物 ----------

    #: 服务端缺 ffmpeg（Toonflow ``FFMPEG_REQUIRED``，status 424）。
    #: 前端应据此询问用户是否安装/由管理员装好后重试。
    FFMPEG_REQUIRED = "ffmpeg_required"
    #: 历史遗留：``routers/upload.py`` 早在用这个值。保留为别名，前端两个都认。
    FFMPEG_UNAVAILABLE = "ffmpeg_unavailable"
    #: 上游限流（429/529）。值沿用 ``provider_busy``：``worker.py`` 靠它标记 Key 不健康。
    PROVIDER_RATE_LIMITED = "provider_busy"
    #: 上游账户余额/额度不足（402，或正文自报 insufficient balance / 欠费）。
    #: 与 ``insufficient_user_quota``（**本平台**用户的额度）是两回事。
    PROVIDER_INSUFFICIENT_BALANCE = "provider_insufficient_balance"
    #: 上游不接受该参数组合（400 + "unsupported/invalid parameter"）。
    #: 与 ``unsupported_kind``（本仓不支持该生成类型）区分开。
    PARAM_UNSUPPORTED = "param_unsupported"
    #: 上游内容审核拒绝（content policy / moderation / 违规 / 敏感）。
    CONTENT_REJECTED = "content_rejected"
    #: 异步任务在恢复路径上进入明确失败终态（Toonflow ``MEDIA_TASK_FAILED``）。
    MEDIA_TASK_FAILED = "media_task_failed"

    # ---------- 既有：配置 / 连通性 ----------

    PROVIDER_NOT_CONFIGURED = "provider_not_configured"
    PROVIDER_UNAVAILABLE = "provider_unavailable"
    PROVIDER_UNREACHABLE = "provider_unreachable"
    PROVIDER_TIMEOUT = "provider_timeout"
    PROVIDER_CREDENTIALS_CHANGED = "provider_credentials_changed"
    PROVIDER_ERROR = "provider_error"
    PROVIDER_BAD_RESPONSE = "provider_bad_response"
    PROVIDER_EMPTY = "provider_empty"
    PROVIDER_FETCH_FAILED = "provider_fetch_failed"

    # ---------- 既有：业务语义 ----------

    PROVIDER_NO_IMAGE = "provider_no_image"
    PROVIDER_VIDEO_FAILED = "provider_video_failed"
    PROVIDER_TASK_FAILED = "provider_task_failed"
    PROVIDER_UNSUPPORTED = "provider_unsupported"
    PROVIDER_NEED_FILE_API = "provider_need_file_api"
    PROVIDER_RESUME_UNSUPPORTED = "provider_resume_unsupported"
    PROVIDER_SUBMIT_UNCERTAIN = "provider_submit_uncertain"
    INSUFFICIENT_USER_QUOTA = "insufficient_user_quota"
    VIDEO_QUEUE_FULL = "video_queue_full"
    UNSUPPORTED_KIND = "unsupported_kind"
    UNSUPPORTED_FORMAT = "unsupported_format"
    UNSUPPORTED_OPERATION = "unsupported_operation"
    INVALID_REFERENCE = "invalid_reference"
    NO_AUDIO_INPUT = "no_audio_input"

    # ---------- 既有：调度 / 结算 ----------

    DEADLINE_EXCEEDED = "deadline_exceeded"
    SETTLEMENT_ERROR = "settlement_error"
    WORKER_ERROR = "worker_error"


#: 全部可发码（闭集）。新增码必须同时登记进这里，否则 ``tests/test_provider_errors.py`` 会红。
ALL_CODES: frozenset[str] = frozenset(
    value
    for name, value in vars(ErrorCode).items()
    if not name.startswith("_") and isinstance(value, str)
)

#: 需要前端做**交互**（而不只是显示一句话）的码 → 建议 HTTP 状态。
#: 对齐 Toonflow 的 ``status`` 字段语义：424 表示"依赖缺失，补上即可继续"。
STATUS_BY_CODE: dict[str, int] = {
    ErrorCode.FFMPEG_REQUIRED: 424,
    ErrorCode.FFMPEG_UNAVAILABLE: 424,
    ErrorCode.PROVIDER_RATE_LIMITED: 429,
    ErrorCode.PROVIDER_INSUFFICIENT_BALANCE: 402,
    ErrorCode.PARAM_UNSUPPORTED: 400,
    ErrorCode.CONTENT_REJECTED: 422,
    ErrorCode.MEDIA_TASK_FAILED: 502,
}

#: 新码的中文安全文案。
#:
#: ⚠️ ``app/task_history.py`` 的 ``SAFE_ERROR_MESSAGES`` 是任务历史 API 的白名单；
#: 它不认得的码会被降级成 ``unknown_error`` + 通用文案（不泄漏，但不够具体）。
#: 把这张表并进那份白名单即可（``{**SAFE_ERROR_MESSAGES, **SAFE_MESSAGES}``）。
SAFE_MESSAGES: dict[str, str] = {
    ErrorCode.FFMPEG_REQUIRED: "服务端未安装 FFmpeg，无法处理该音视频任务",
    ErrorCode.FFMPEG_UNAVAILABLE: "服务端未安装 FFmpeg，无法处理该音视频任务",
    ErrorCode.PROVIDER_INSUFFICIENT_BALANCE: "生成通道余额不足，请联系管理员充值",
    ErrorCode.PARAM_UNSUPPORTED: "该模型不支持当前参数组合，请调整后重试",
    ErrorCode.CONTENT_REJECTED: "内容未通过上游安全审核，请修改提示词后重试",
    ErrorCode.MEDIA_TASK_FAILED: "远端任务已失败，无法继续等待结果",
}

#: ffmpeg 相关的两个码（前端只判一次就够）。
FFMPEG_CODES: frozenset[str] = frozenset(
    {ErrorCode.FFMPEG_REQUIRED, ErrorCode.FFMPEG_UNAVAILABLE}
)


class ProviderError(Exception):
    """带错误码（可选带建议 HTTP 状态）的供应商异常。

    只在需要"抛上去让上层识别"的路径用（媒体处理、上传剪辑）。
    生成主链路仍走 ``GenResult(status="failed", error_code=...)``——那条路要跨进程。
    """

    def __init__(self, code: str, message: str = "", *, status: int | None = None) -> None:
        super().__init__(message or code)
        self.code = normalize_code(code)
        self.message = message or ""
        self.status = status if status is not None else STATUS_BY_CODE.get(self.code)


#: 正文里出现这些词就认为「上游账户没钱了」。中英混写是刻意的：国产中转站两种都用。
_BALANCE_RE = re.compile(
    r"insufficient[_ ]?(?:balance|funds?|credit)|balance[_ ]?(?:not[_ ]?enough|insufficient)"
    r"|arrearage|payment[_ ]required|quota[_ ]exceeded|余额不足|欠费|账户余额",
    re.IGNORECASE,
)

#: 内容审核类拒绝。
_CONTENT_RE = re.compile(
    r"content[_ ]?(?:policy|filter|moderation)|moderation[_ ]blocked|safety[_ ]system"
    r"|sensitive[_ ]?(?:content|word)|violat(?:e|ion)|违规|敏感|审核不通过|内容审核|涉黄|涉政",
    re.IGNORECASE,
)

#: 参数不被接受。
_PARAM_RE = re.compile(
    r"unsupported[_ ]?(?:parameter|param|value|option|field)"
    r"|(?:invalid|illegal|unknown|unexpected)[_ ]?(?:parameter|param|argument|value|field)"
    r"|not[_ ]supported|不支持|参数(?:错误|不合法|无效|不支持)|取值非法",
    re.IGNORECASE,
)

#: 缺 ffmpeg（有的中转站会把 ffmpeg 报错原样透传）。
_FFMPEG_RE = re.compile(r"ffmpeg", re.IGNORECASE)


def normalize_code(code: str | None) -> str:
    """把任意字符串归一到一个**在闭集里**的码。

    认不出的码一律降级成 ``provider_error``——这比让脏字符串流到前端更安全：
    ``task_history._SAFE_CODE_RE`` 会把它判成 ``unknown_error``，管理后台也不会
    把上游的内部枚举名当文案展示。
    """
    if isinstance(code, str) and code in ALL_CODES:
        return code
    return ErrorCode.PROVIDER_ERROR


def is_known(code: str | None) -> bool:
    """``code`` 是否是闭集里的合法码。"""
    return isinstance(code, str) and code in ALL_CODES


def classify_reason(reason: str | None, *, default: str = ErrorCode.PROVIDER_ERROR) -> str:
    """只看正文（没有 HTTP 状态可用时）判断该给哪个码。

    优先级：缺 ffmpeg → 内容审核 → 余额不足 → 参数不支持 → 兜底。
    这个顺序有讲究：一条 "content policy violation: unsupported language"
    应该报内容审核（用户要改提示词），而不是报参数不支持（用户会去改参数白改）。
    """
    text = reason or ""
    if _FFMPEG_RE.search(text):
        return ErrorCode.FFMPEG_REQUIRED
    if _CONTENT_RE.search(text):
        return ErrorCode.CONTENT_REJECTED
    if _BALANCE_RE.search(text):
        return ErrorCode.PROVIDER_INSUFFICIENT_BALANCE
    if _PARAM_RE.search(text):
        return ErrorCode.PARAM_UNSUPPORTED
    return normalize_code(default)


def classify_upstream(
    status_code: int | None,
    reason: Any = "",
    *,
    default: str = ErrorCode.PROVIDER_ERROR,
) -> str:
    """把「上游 HTTP 状态 + 错误正文」翻成闭集里的一个码。

    这是适配器**唯一**该用来决定 ``error_code`` 的入口，替换掉各处
    ``"provider_busy" if resp.status_code == 429 else "provider_error"``。

    ``status_code`` 传 ``None``/``0`` 表示"没有 HTTP 状态"（例如轮询接口自报 FAILED），
    此时完全按正文判断。
    """
    from .redact import extract_reason

    text = extract_reason(reason)
    status = int(status_code or 0)

    # 明确的依赖缺失：ffmpeg 报错经常夹在 500 里，所以放在状态判断之前。
    if _FFMPEG_RE.search(text):
        return ErrorCode.FFMPEG_REQUIRED

    if status in (429, 529):
        # 429 正文里若明确说余额不足，那才是真因（有些中转站用 429 表示欠费）
        if _BALANCE_RE.search(text):
            return ErrorCode.PROVIDER_INSUFFICIENT_BALANCE
        return ErrorCode.PROVIDER_RATE_LIMITED
    if status == 402:
        return ErrorCode.PROVIDER_INSUFFICIENT_BALANCE
    if status in (401, 403):
        # 鉴权失败就是配置问题（Key 错/过期/无权限），别让前端以为是限流。
        # 但正文若明确是内容审核，仍按审核拒绝上报——上游会用 403 拦违规内容。
        if _CONTENT_RE.search(text):
            return ErrorCode.CONTENT_REJECTED
        return ErrorCode.PROVIDER_ERROR
    if status in (400, 413, 415, 422):
        return classify_reason(text, default=ErrorCode.PROVIDER_ERROR)
    if status == 404:
        return ErrorCode.PARAM_UNSUPPORTED if _PARAM_RE.search(text) else ErrorCode.PROVIDER_ERROR
    if status >= 500:
        return classify_reason(text, default=ErrorCode.PROVIDER_ERROR)

    return classify_reason(text, default=default)


def failure(
    code: str | None,
    message: str = "",
    *,
    status_code: int | None = None,
    secrets: Any = None,
    limit: int = 200,
) -> GenResult:
    """构造一个 ``failed`` 的 :class:`GenResult`，顺手归一错误码 + 脱敏消息。

    ``secrets`` 应传 ``[self.api_key]``，让密钥即使出现在无键名的位置也被抹掉。
    """
    from .redact import error_message

    resolved = normalize_code(code)
    if not code:
        resolved = classify_upstream(status_code, message)
    return GenResult(
        status="failed",
        error_code=resolved,
        error_message=error_message(message, secrets=secrets, limit=limit)
        or _fallback_text(resolved),
    )


def failure_from_response(
    resp: Any,
    *,
    secrets: Any = None,
    default: str = ErrorCode.PROVIDER_ERROR,
    limit: int = 200,
) -> GenResult:
    """从一次非 200 的 HTTP 响应造 ``GenResult(failed)``：**适配器唯一该用的入口**。

    替换掉散落各处的

        code = "provider_busy" if resp.status_code == 429 else "provider_error"
        detail = resp.json().get("error", {}).get("message", "") or resp.text[:200]

    三件事一次做完：按状态+正文定码（闭集）、提取可读原因、脱敏（Key 与 URL 查询参数）。
    ``secrets`` 传 ``[self.api_key]``。
    """
    from .redact import error_message

    status = getattr(resp, "status_code", None)
    text = error_message(resp, secrets=secrets, limit=limit)
    code = classify_upstream(status, text, default=default)
    if not text:
        text = f"HTTP {status}" if status else _fallback_text(code)
    return GenResult(status="failed", error_code=code, error_message=text)


def outcome_from_response(
    resp: Any,
    *,
    secrets: Any = None,
    default: str = ErrorCode.PROVIDER_ERROR,
    limit: int = 200,
) -> SubmitOutcome:
    """:func:`failure_from_response` 的 ``SubmitOutcome`` 版本（给两段式 submit_task 用）。"""
    result = failure_from_response(resp, secrets=secrets, default=default, limit=limit)
    return SubmitOutcome(
        status="failed",
        error_code=result.error_code,
        error_message=result.error_message,
    )


def _fallback_text(code: str) -> str:
    """正文挖不出可读原因时的兜底文案（绝不回显上游原文）。"""
    return SAFE_MESSAGES.get(code, "供应商未能完成该任务")


__all__ = [
    "ALL_CODES",
    "ErrorCode",
    "FFMPEG_CODES",
    "ProviderError",
    "SAFE_MESSAGES",
    "STATUS_BY_CODE",
    "classify_reason",
    "classify_upstream",
    "failure",
    "failure_from_response",
    "is_known",
    "normalize_code",
    "outcome_from_response",
]
