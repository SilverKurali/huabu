"""供应商错误正文的统一提取与脱敏。

对应 Toonflow ``ProviderTools.errorMessage(value)``
（``apps/server/src/utils/media/provider.ts`` 里的 ``mediaErrorMessage``）。
移植它解决的是本仓的一个真实痛点：脱敏逻辑原先散落在 8 个适配器里
（``minimax._detail`` / ``dashscope._detail`` / 各处的 ``str(exc)[:200]``），
而 ``httpx`` 的异常字符串**带完整 URL**，URL 里可能有 ``?api_key=...``；
一旦漏一处，密钥就随 ``Task.error_message`` 落库并出现在管理后台导出里。

三条硬约束：

1. **只处理 message**。错误码（``errors.py`` 里的闭集）不经过这里，
   否则「``provider_busy`` 被拼进 message 再被截断」这类事故会让前端永远认不出码。
2. **提取优先于截断**。上游 400 的正文常是 HTML 或嵌套 JSON，直接 ``[:200]``
   只会拿到 ``<!doctype html>``；这里先按固定键序把可读原因挖出来再截断。
3. **脱敏是兜底不是唯一防线**。适配器应把 ``self.api_key`` 作为 ``secrets`` 传进来，
   这样即使密钥出现在没有键名的位置（路径段、纯文本）也能被替换掉。
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from typing import Any
from urllib.parse import quote

#: 统一的遮蔽串。用圆点而不是 ``***``，避免与上游本来就可能出现的星号混淆。
MASK = "••••••"

#: 单条错误消息的上限（与 Toonflow ``slice(0, 4000)`` 对齐）。
MAX_MESSAGE_CHARS = 4000

#: 太短的"密钥"不参与整串替换：否则 ``secrets=["a"]`` 会把正文里所有字母 a 抹掉。
_MIN_SECRET_LEN = 6

#: 判定"这个键名装的是凭据"（不区分大小写）。
SENSITIVE_KEY_RE = re.compile(
    r"api.?key|secret|token|password|authorization|cookie|credential"
    r"|private.?key|access.?key|signature",
    re.IGNORECASE,
)

#: 上游错误正文里可能装可读原因的键，按优先级排列（照抄 Toonflow 的固定键序）。
_REASON_KEYS: tuple[str, ...] = (
    "failReason",
    "fail_reason",
    "error",
    "errors",
    "detail",
    "details",
    "output",
    "error_description",
    "data",
    "task",
    "message",
    "msg",
    "status_msg",
)

#: 只有对象形态才继续往下挖的键（``data``/``task`` 可能是数组或标量，硬挖会跑偏）。
_OBJECT_ONLY_KEYS = frozenset({"data", "task", "output"})

#: 以这些标签开头的正文视为"不是给人看的"，直接当空（与 Toonflow 一致）。
_HTML_RE = re.compile(r"^\s*<(?:!doctype|html|head|body)\b", re.IGNORECASE)

#: ``Authorization: Bearer xxx`` / ``Basic xxx``。
_AUTH_HEADER_RE = re.compile(r"((?:Bearer|Basic)\s+)[^\s\"'<>]+", re.IGNORECASE)

#: URL 查询参数：``?token=xxx`` / ``&key=xxx``。
#:
#: 拆成「分隔符 + 参数名 + 值」三段，由 :func:`_mask_sensitive_query` 逐个判断：
#: **只有参数名像凭据才洗值**，其余参数值原样保留。网关常把原因写在查询参数里
#: （典型 ``302 …?error=invalid_api_key``、``?code=rate_limit_exceeded&retry=30``），
#: 一律抹平会把诊断信息洗掉，用户只看到「有个 URL，什么都看不出来」，反而更难排障。
_QUERY_PARAM_RE = re.compile(r"([?&])([^=&#\s]+)=([^&#\s\"'<>]*)")

#: 查询参数名里常见但 :data:`SENSITIVE_KEY_RE` 没覆盖的凭据缩写。
_QUERY_SECRET_ALIASES = frozenset(
    {"key", "apikey", "sig", "sign", "pwd", "passwd", "auth", "session", "sessionid"}
)

#: ``api_key=xxx`` / ``"token": "xxx"`` 这类明文键值对。
_KEY_VALUE_RE = re.compile(
    r"((?:api[_-]?key|secret|token|password|authorization|cookie|credential"
    r"|access[_-]?key|private[_-]?key|signature)[\"']?\s*[:=]\s*[\"']?)"
    r"[^\s\"',;}&<>]+",
    re.IGNORECASE,
)

#: ``https://user:pass@host`` 里的 userinfo。
_URL_USERINFO_RE = re.compile(r"(https?://)[^/\s@]+@", re.IGNORECASE)

#: URL 里"看起来像不透明凭据"的路径段。
#:
#: 刻意**不接受**连字符：UUID 带连字符、人类可读的 slug 也常带，误伤它们会让日志没法排查。
#: 只抓「≥24 个纯字母数字、无分隔符」的段，这是 ``sk-xxx`` / 裸 token 的典型形状。
_OPAQUE_PATH_SEGMENT_RE = re.compile(r"^(?:(?:sk|pk|ak|key|tok)-)?[A-Za-z0-9]{24,}$")

#: 从正文里挑出 URL / 绝对路径片段，供路径段脱敏使用。
_URLISH_RE = re.compile(r"(?:https?://|/)[^\s\"'<>]*")


def _secret_variants(secrets: Iterable[str] | None) -> list[str]:
    """把原始密钥展开成"它在正文里可能长成的样子"，按长度降序。

    展开四种形态：原值、去掉 ``Bearer``/``Basic`` 前缀后的 token、
    JSON 转义形式（``\\"`` 等）、URL 编码形式（``%2B`` 等）。
    长短序很重要：先替换长的，否则短串先动手会把长串切碎，剩下的半截再也匹配不上。
    """
    out: set[str] = set()
    for raw in secrets or ():
        if not isinstance(raw, str):
            continue
        value = raw.strip()
        if len(value) < _MIN_SECRET_LEN:
            continue
        out.add(value)
        head, _, tail = value.partition(" ")
        if head.lower() in ("bearer", "basic") and len(tail.strip()) >= _MIN_SECRET_LEN:
            out.add(tail.strip())
        escaped = json.dumps(value)[1:-1]
        if escaped != value:
            out.add(escaped)
        encoded = quote(value, safe="")
        if encoded != value:
            out.add(encoded)
    return sorted(out, key=len, reverse=True)


def secrets_from_config(config: Any, *, depth: int = 0) -> list[str]:
    """从一个配置字典里收集所有「敏感键名」下的字符串值。

    对应 Toonflow ``collectSecrets``：遍历配置树，键名命中
    :data:`SENSITIVE_KEY_RE` 的字符串值全部收走。深度上限 6 层，
    防止畸形配置把递归撑爆。
    """
    found: list[str] = []

    def walk(node: Any, level: int) -> None:
        if level > 6:
            return
        if isinstance(node, Mapping):
            for key, value in node.items():
                if isinstance(key, str) and SENSITIVE_KEY_RE.search(key):
                    if isinstance(value, str) and value.strip():
                        found.append(value.strip())
                        continue
                walk(value, level + 1)
        elif isinstance(node, (list, tuple)):
            for item in node:
                walk(item, level + 1)

    walk(config, depth)
    return found


def _redact_path_segments(text: str, secrets: list[str]) -> str:
    """遮蔽 URL / 绝对路径里像凭据的路径段。

    处理两种形态（lead 明确要求）：``?token=xxx`` 由 :func:`redact` 的查询参数规则负责，
    ``/v1/<key>/images`` 这种路径段里的凭据由这里负责。
    """

    def fix(match: re.Match[str]) -> str:
        fragment = match.group(0)
        parts = fragment.split("/")
        for index, part in enumerate(parts):
            if not part:
                continue
            if any(part == secret or (len(secret) >= _MIN_SECRET_LEN and secret in part) for secret in secrets):
                parts[index] = MASK
                continue
            if _OPAQUE_PATH_SEGMENT_RE.match(part):
                parts[index] = MASK
        return "/".join(parts)

    return _URLISH_RE.sub(fix, text)


def _is_secret_param_name(name: str) -> bool:
    """判断一个查询参数名是不是「装凭据的」。

    先用 :data:`SENSITIVE_KEY_RE`（``token`` / ``api_key`` / ``signature`` …），
    再兜住几个它没写全的常见缩写（``?key=`` / ``?sig=`` / ``?pwd=`` …）。
    """
    if SENSITIVE_KEY_RE.search(name):
        return True
    return name.strip().lower() in _QUERY_SECRET_ALIASES


def _mask_sensitive_query(match: re.Match[str]) -> str:
    """查询参数脱敏：参数名像凭据才洗值，其余原样保留（保住诊断信息）。"""
    separator, name, _value = match.group(1), match.group(2), match.group(3)
    if not _is_secret_param_name(name):
        return match.group(0)
    return f"{separator}{name}={MASK}"


def redact(
    text: str,
    *,
    secrets: Iterable[str] | None = None,
    limit: int = MAX_MESSAGE_CHARS,
) -> str:
    """把一段文本里的密钥与 URL 凭据换成 :data:`MASK`，再截断到 ``limit``。

    顺序是刻意的：先做**整串替换**（最精确，已知密钥一定命中），
    再依次做 Bearer、查询参数、键值对、URL userinfo、路径段五条正则。
    其中查询参数与路径段都**只洗凭据那一段**（参数名/形状命中才动手），普通参数值
    与普通路径保留，否则上游写在 ``?error=invalid_model`` 里的原因会被一起洗掉。
    前面几轮把密钥抹掉后，后面的正则即使误伤也只是多遮几个字符。
    """
    if not isinstance(text, str):
        text = "" if text is None else str(text)
    if not text:
        return ""

    variants = _secret_variants(secrets)
    for variant in variants:
        text = text.replace(variant, MASK)

    text = _AUTH_HEADER_RE.sub(r"\1" + MASK, text)
    text = _QUERY_PARAM_RE.sub(_mask_sensitive_query, text)
    text = _KEY_VALUE_RE.sub(r"\1" + MASK, text)
    text = _URL_USERINFO_RE.sub(r"\1" + MASK + "@", text)
    text = _redact_path_segments(text, variants)

    return text[:limit]


def extract_reason(value: Any, *, depth: int = 0, max_depth: int = 6) -> str:
    """从任意形状的上游错误正文里挖出可读原因（对应 Toonflow 的递归提取）。

    - 字符串：先尝试 ``json.loads``（很多网关把 JSON 再包一层字符串），失败就当纯文本
    - 数组：取前 10 项，递归后用 ``；`` 连接
    - 对象：按 :data:`_REASON_KEYS` 的固定键序取，去重后用换行连接
    - HTML 正文 / 空串：返回空串（"没有可读原因"，交给调用方兜底文案）
    """
    if depth > max_depth:
        return ""
    if value is None:
        return ""
    if isinstance(value, bytes):
        try:
            value = value.decode("utf-8", "replace")
        except Exception:  # pragma: no cover - decode 带 replace 不会抛
            return ""
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return ""
        if text[0] in "[{":
            try:
                parsed = json.loads(text)
            except ValueError:
                parsed = None
            if isinstance(parsed, (Mapping, list)):
                inner = extract_reason(parsed, depth=depth + 1, max_depth=max_depth)
                if inner:
                    return inner
        if _HTML_RE.match(text):
            return ""
        return text
    if isinstance(value, (list, tuple)):
        items: list[str] = []
        for entry in list(value)[:10]:
            piece = extract_reason(entry, depth=depth + 1, max_depth=max_depth)
            if piece and piece not in items:
                items.append(piece)
        return "；".join(items)
    if isinstance(value, Mapping):
        pieces: list[str] = []
        for key in _REASON_KEYS:
            if key not in value:
                continue
            entry = value[key]
            if key in _OBJECT_ONLY_KEYS and not isinstance(entry, (Mapping, list)):
                continue
            piece = extract_reason(entry, depth=depth + 1, max_depth=max_depth)
            if piece and piece not in pieces:
                pieces.append(piece)
        return "\n".join(pieces)
    # 异常对象 / httpx.Response / 其它可字符串化的东西
    try:
        return str(value).strip()
    except Exception:  # pragma: no cover - 极端畸形对象
        return ""


def error_message(
    value: Any,
    *,
    secrets: Iterable[str] | None = None,
    limit: int = MAX_MESSAGE_CHARS,
) -> str:
    """一步到位：提取可读原因 + 脱敏 + 截断。

    这是适配器唯一该调用的入口——**不要**再写 ``str(exc)[:200]``。
    ``value`` 可以是 ``httpx.Response``、``dict``、``str`` 或异常实例。
    """
    if hasattr(value, "json") and not isinstance(value, (str, bytes, Mapping, list)):
        # httpx.Response：先试 JSON 正文，解析失败退回纯文本
        body: Any = None
        try:
            body = value.json()
        except Exception:
            body = None
        if body is None:
            try:
                body = value.text
            except Exception:
                body = None
        value = body if body is not None else value
    return redact(extract_reason(value), secrets=secrets, limit=limit)


__all__ = [
    "MASK",
    "MAX_MESSAGE_CHARS",
    "SENSITIVE_KEY_RE",
    "error_message",
    "extract_reason",
    "redact",
    "secrets_from_config",
]
