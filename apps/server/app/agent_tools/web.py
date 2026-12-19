"""``web_fetch`` 的唯一出口：把网络边界收口在一个文件里。

Agent 能联网，就意味着模型（以及模型读到的网页内容）可以间接影响我们发什么请求。
所以这里的规则是**白名单式**的，而不是"禁止几个坏域名"：

- 只允许 ``http`` / ``https``（``file://`` / ``gopher://`` / ``data:`` 一律拒绝）；
- URL 里不许带账号密码（``http://user:pass@host``），避免把凭据发出去；
- 端口只允许 80 / 443；
- 主机名先做字面量检查（``localhost``、``*.local``、``*.internal`` 等），
  再**做一次 DNS 解析并逐个检查解析结果**——防的是 ``127.0.0.1.nip.io`` 这种
  看起来像域名、解析出来是内网的写法；
- 每一跳重定向都重新走一遍上述检查（防 302 跳内网）；
- **只收文本类响应**（``text/*``、``application/json``、``+json`` / ``+xml`` 等）：
  二进制/图片/压缩包不进模型上下文——既没用，又可能把一段看不懂的乱码塞满窗口；
- 响应体有字节上限、正文有字符上限，超时与重定向次数都有硬限。

DNS 检查与真正连接之间理论上有 TOCTOU 窗口（解析结果可能被换），彻底堵住需要
在传输层固定 IP 连接，httpx 现有 API 做不到；这里把它压到"每跳都查"的程度，
配合端口白名单（内网服务极少在 80/443 上），够用且不引入新依赖。
"""

from __future__ import annotations

import html as html_module
import ipaddress
import re
import socket
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

#: 允许的协议
ALLOWED_SCHEMES = ("http", "https")
#: 允许的端口（不给端口时按协议默认）
ALLOWED_PORTS = (80, 443)
#: 单次抓取的响应体字节上限（2 MiB）
MAX_BYTES = 2 * 1024 * 1024
#: 回给模型的正文上限（字符）
MAX_CHARS = 8000
#: 超时（秒）：连接 5s，整体 10s
TIMEOUT = httpx.Timeout(10.0, connect=5.0)
#: 重定向最大跳数
MAX_REDIRECTS = 3
#: 允许的响应类型前缀：只有文本类才可能对模型有意义
ALLOWED_CONTENT_PREFIXES = ("text/",)
#: 允许的完整响应类型
ALLOWED_CONTENT_TYPES = frozenset(
    {
        "application/json",
        "application/xml",
        "application/xhtml+xml",
        "application/javascript",
        "application/x-javascript",
        "application/ecmascript",
        "application/x-ndjson",
    }
)
#: 允许的响应类型后缀（``application/rss+xml`` / ``application/problem+json`` 这类）
ALLOWED_CONTENT_SUFFIXES = ("+json", "+xml")
#: 主机名黑名单后缀（字面量层面就能判掉的）
BLOCKED_HOST_SUFFIXES = (
    ".localhost",
    ".local",
    ".internal",
    ".intranet",
    ".lan",
    ".home.arpa",
    ".in-addr.arpa",
    ".ip6.arpa",
)
#: 主机名黑名单（精确匹配）
BLOCKED_HOSTS = frozenset(
    {"localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback", "0.0.0.0"}
)
#: 常见 UA：不少站点对无 UA 的请求直接 403
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0 Safari/537.36 huabu-agent/1.0"
)


class WebFetchError(ValueError):
    """抓取被拒或失败。``reason`` 是给用户看的中文短句。"""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class FetchResult:
    """一次抓取的结果。字段都进模型上下文，所以文本已经裁到 ``MAX_CHARS``。"""

    url: str
    final_url: str
    status: int
    content_type: str
    title: str
    text: str
    truncated: bool

    def to_payload(self) -> dict[str, object]:
        """转成回灌给模型的精简 dict（不塞原始 HTML）。"""
        return {
            "url": self.url,
            "final_url": self.final_url,
            "status": self.status,
            "content_type": self.content_type,
            "title": self.title,
            "text": self.text,
            "truncated": self.truncated,
        }


def _is_text_content_type(content_type: str) -> bool:
    """响应类型是否文本类。

    空值**放行**：不少简单站点/接口不发 content-type，按非文本一律拒绝会让
    ``http://example.com/robots.txt`` 这种完全安全的抓取也失败；正文最后还要过
    解码与"没有可读正文"两道检查，不会把二进制塞给模型。
    """
    main = (content_type or "").split(";")[0].strip().lower()
    if not main:
        return True
    if any(main.startswith(prefix) for prefix in ALLOWED_CONTENT_PREFIXES):
        return True
    if main in ALLOWED_CONTENT_TYPES:
        return True
    return any(main.endswith(suffix) for suffix in ALLOWED_CONTENT_SUFFIXES)


def _is_public_ip(raw: str) -> bool:
    """解析出的 IP 是否属于"公网"。任何内网/本机/保留段都判 False。"""
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    # IPv4-mapped IPv6（::ffff:127.0.0.1）要按内层地址判
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return False
    # 兜底：is_global 为 False 的一律不放行（含 100.64/10 之类）
    return ip.is_global


def _resolve_host(host: str, port: int) -> list[str]:
    """解析主机名。单独成函数，测试里可以 monkeypatch 掉，避免真发 DNS。"""
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except OSError as exc:
        raise WebFetchError(f"域名解析失败：{host}") from exc
    return [info[4][0] for info in infos]


def validate_url(url: str, *, resolve: bool = True) -> str:
    """校验并归一化 URL，返回可请求的字符串。不合规抛 ``WebFetchError``。"""
    if not isinstance(url, str) or not url.strip():
        raise WebFetchError("url 不能为空")
    candidate = url.strip()
    if len(candidate) > 2048:
        raise WebFetchError("url 超过 2048 字符上限")
    # 明显的本地文件 / 危险协议在这里就挡掉（urlsplit 会给出 scheme）
    lowered = candidate.lower()
    for bad in ("file:", "gopher:", "data:", "ftp:", "javascript:", "about:"):
        if lowered.startswith(bad):
            raise WebFetchError("只支持 http/https 协议")
    parts = urlsplit(candidate)
    scheme = (parts.scheme or "").lower()
    if scheme not in ALLOWED_SCHEMES:
        raise WebFetchError("只支持 http/https 协议")
    if parts.username or parts.password:
        raise WebFetchError("url 不能包含账号密码")
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise WebFetchError("url 缺少主机名")
    try:
        port = parts.port
    except ValueError as exc:  # 非法端口写法
        raise WebFetchError("url 端口非法") from exc
    effective_port = port if port is not None else (443 if scheme == "https" else 80)
    if effective_port not in ALLOWED_PORTS:
        raise WebFetchError("只允许访问 80/443 端口")
    if host in BLOCKED_HOSTS or any(host.endswith(suffix) for suffix in BLOCKED_HOST_SUFFIXES):
        raise WebFetchError("不允许访问本机或内网地址")
    # 主机名本身就是 IP 字面量：直接判
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        if not _is_public_ip(str(ip)):
            raise WebFetchError("不允许访问内网地址")
    elif resolve:
        # 域名：解析后逐个检查，挡 127.0.0.1.nip.io 这类写法
        addresses = _resolve_host(host, effective_port)
        if not addresses:
            raise WebFetchError(f"域名解析失败：{host}")
        if not all(_is_public_ip(addr) for addr in addresses):
            raise WebFetchError("不允许访问内网地址")
    return candidate


#: 去标签用：先把 script/style/noscript 整块丢掉，再去标签
_DROP_BLOCKS = re.compile(
    r"<(script|style|noscript|template|svg)\b[^>]*>.*?</\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
_TAG = re.compile(r"<[^>]+>")
_TITLE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
_WS = re.compile(r"[ \t\r\f\v]+")
_BLANKS = re.compile(r"\n{3,}")


def html_to_text(raw: str) -> tuple[str, str]:
    """极简 HTML → 正文（不引依赖，够模型读）。返回 ``(title, text)``。"""
    title_match = _TITLE.search(raw)
    title = html_module.unescape(_TAG.sub(" ", title_match.group(1))).strip() if title_match else ""
    body = _DROP_BLOCKS.sub(" ", raw)
    # 块级标签换行，避免整页挤成一行
    body = re.sub(r"</(p|div|li|tr|h[1-6]|section|article|br)\s*>", "\n", body, flags=re.IGNORECASE)
    body = re.sub(r"<br\s*/?>", "\n", body, flags=re.IGNORECASE)
    body = _TAG.sub(" ", body)
    body = html_module.unescape(body)
    body = _WS.sub(" ", body)
    body = "\n".join(line.strip() for line in body.split("\n"))
    body = _BLANKS.sub("\n\n", body).strip()
    return title, body


def _decode(body: bytes, charset: str | None) -> str:
    """按声明的字符集解码，失败退回 utf-8/latin-1（永不抛）。"""
    for encoding in (charset, "utf-8", "gb18030", "latin-1"):
        if not encoding:
            continue
        try:
            return body.decode(encoding, errors="strict")
        except (UnicodeDecodeError, LookupError):
            continue
    return body.decode("utf-8", errors="replace")


def fetch_url(url: str, *, client: httpx.Client | None = None) -> FetchResult:
    """抓一个公开网页，返回裁好的正文。

    ``client`` 只在测试里传（``httpx.MockTransport``），生产走默认客户端。
    """
    current = validate_url(url)
    original = current
    own_client = client is None
    http = client or httpx.Client(
        timeout=TIMEOUT,
        follow_redirects=False,
        headers={"User-Agent": USER_AGENT, "Accept": "text/html,text/plain;q=0.9,*/*;q=0.5"},
    )
    try:
        for _hop in range(MAX_REDIRECTS + 1):
            try:
                with http.stream("GET", current) as response:
                    if response.is_redirect:
                        location = response.headers.get("location", "")
                        if not location:
                            raise WebFetchError("重定向缺少 location")
                        # 相对跳转按当前 URL 补齐，再重新过一遍白名单
                        current = validate_url(str(response.url.join(location)))
                        continue
                    if response.status_code >= 400:
                        raise WebFetchError(f"目标返回 {response.status_code}")
                    content_type = response.headers.get("content-type", "")
                    # 类型闸门放在读 body 之前：非文本响应连下载都不做
                    if not _is_text_content_type(content_type):
                        shown = content_type.split(";")[0].strip()[:40] or "未知类型"
                        raise WebFetchError(f"只能抓取文本类网页（这个地址返回 {shown}）")
                    chunks: list[bytes] = []
                    total = 0
                    truncated = False
                    for chunk in response.iter_bytes():
                        chunks.append(chunk)
                        total += len(chunk)
                        if total >= MAX_BYTES:
                            truncated = True
                            break
                    charset = response.charset_encoding
                    break
            except httpx.TimeoutException as exc:
                raise WebFetchError("抓取超时") from exc
            except httpx.HTTPError as exc:
                raise WebFetchError(f"抓取失败：{type(exc).__name__}") from exc
        else:
            raise WebFetchError(f"重定向超过 {MAX_REDIRECTS} 跳")
    finally:
        if own_client:
            http.close()

    raw = b"".join(chunks)
    decoded = _decode(raw, charset)
    if "html" in content_type.lower() or decoded.lstrip()[:1] == "<":
        title, text = html_to_text(decoded)
    else:
        title, text = "", decoded.strip()
    if len(text) > MAX_CHARS:
        text = text[:MAX_CHARS]
        truncated = True
    if not text:
        raise WebFetchError("页面没有可读正文")
    return FetchResult(
        url=original,
        final_url=current,
        status=response.status_code,
        content_type=content_type.split(";")[0].strip(),
        title=title[:200],
        text=text,
        truncated=truncated,
    )
