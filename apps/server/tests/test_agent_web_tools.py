"""``web_fetch`` 的六条边界：协议 / 凭据 / 端口 / DNS / 重定向 / 类型。

为什么这组测试要写成"表"：SSRF 的绕过面是**枚举式**的（点分十进制、八进制、
十六进制、IPv4-mapped IPv6、``user@host`` 混淆、302 跳内网、``nip.io`` 这类
域名指向 127.0.0.1），靠"想到哪个测哪个"必然漏。所以这里把已知写法全列成
参数化用例，新增一种绕过写法就该往表里加一行 —— 表就是这份代码的威胁模型。

两条纪律：
1. 任何用例都**不发真实 DNS**（``_resolve_host`` 全部 monkeypatch），
   测试必须离线可跑、结果确定；
2. 断言"被拒"要断言**原因**（抛 ``WebFetchError`` 而不是别的异常），
   否则实现里一个 TypeError 也能让测试变绿。
"""

from __future__ import annotations

import httpx
import pytest

from app.agent_tools import web as W
from app.agent_tools import WebFetchError, fetch_url, validate_url

PUBLIC_IP = "93.184.216.34"


@pytest.fixture(autouse=True)
def offline_dns(monkeypatch):
    """默认把所有域名解析成公网 IP，个别用例再覆盖成内网 IP。"""

    def fake(host: str, port: int) -> list[str]:
        return [PUBLIC_IP]

    monkeypatch.setattr(W, "_resolve_host", fake)


def _resolve_to(monkeypatch, addresses: list[str]) -> None:
    monkeypatch.setattr(W, "_resolve_host", lambda host, port: list(addresses))


# ---------------------------------------------------------------- 字面量黑名单

#: (URL, 期望原因片段)。这些 URL **不需要** DNS 就能判死，靠的是字面量检查。
BLOCKED_LITERALS = [
    ("http://169.254.169.254/latest/meta-data/", "内网"),  # 云元数据
    ("http://169.254.169.254/latest/meta-data/iam/security-credentials/", "内网"),
    ("http://[::1]/", "内网"),  # IPv6 回环
    ("http://[::]/", "内网"),
    ("http://[fd00::1]/", "内网"),  # IPv6 ULA
    ("http://0.0.0.0/", "内网"),  # 未指定地址（Linux 上等于本机）
    ("http://127.0.0.1/", "内网"),
    ("http://127.0.0.1:80/", "内网"),
    ("http://10.0.0.1/", "内网"),
    ("http://172.16.0.1/", "内网"),
    ("http://192.168.1.1/", "内网"),
    ("http://100.64.0.1/", "内网"),  # CGNAT
    ("http://[::ffff:127.0.0.1]/", "内网"),  # IPv4-mapped
    ("http://[::ffff:169.254.169.254]/", "内网"),
    ("http://localhost/", "内网"),
    ("http://LOCALHOST:443/", "内网"),  # 大小写
    ("http://metadata.google.internal/", "内网"),
    ("http://foo.local/", "内网"),
    ("http://db.internal/", "内网"),
    ("http://localhost./", "内网"),  # 结尾点
]


@pytest.mark.parametrize("url,reason", BLOCKED_LITERALS)
def test_literal_internal_targets_are_rejected(url, reason):
    with pytest.raises(WebFetchError) as err:
        validate_url(url)
    assert reason in str(err.value)


#: 协议/凭据/端口/形态：不是为了 SSRF，而是"这个出口只干一件事"。
BAD_URLS = [
    ("file:///etc/passwd", "http/https"),
    ("gopher://example.com/_x", "http/https"),
    ("data:text/html,<h1>x</h1>", "http/https"),
    ("ftp://example.com/a", "http/https"),
    ("javascript:alert(1)", "http/https"),
    ("about:blank", "http/https"),
    ("//example.com/a", "http/https"),  # 协议相对
    ("http://127.0.0.1@evil.com/", "账号密码"),  # 视觉上像本机，其实是 evil.com 的凭据
    ("http://user:pass@example.com/", "账号密码"),
    ("http://user@example.com/", "账号密码"),
    ("http://example.com:8080/", "80/443"),
    ("http://example.com:22/", "80/443"),
    ("http://example.com:6379/", "80/443"),
    ("https://example.com:8443/", "80/443"),
    ("http://example.com:99999/", "端口"),
    ("http:///path", "主机名"),
    ("", "不能为空"),
    ("   ", "不能为空"),
    ("https://" + "a" * 2100 + ".com/", "2048"),
]


@pytest.mark.parametrize("url,reason", BAD_URLS)
def test_bad_url_shapes_are_rejected(url, reason):
    with pytest.raises(WebFetchError) as err:
        validate_url(url)
    assert reason in str(err.value)


# ---------------------------------------------------------------- DNS 侧

#: 所有"域名解析出来是内网"的写法。**这是 SSRF 的主战场**：
#: 字面量检查一个都拦不住，只有解析后再判 IP 才挡得住。
PRIVATE_RESOLUTIONS = [
    ("http://2130706433/", ["127.0.0.1"]),  # 十进制 IP
    ("http://0x7f000001/", ["127.0.0.1"]),  # 十六进制 IP
    ("http://0177.0.0.1/", ["127.0.0.1"]),  # 八进制 IP
    ("http://127.0.0.1.nip.io/", ["127.0.0.1"]),
    ("http://169.254.169.254.nip.io/", ["169.254.169.254"]),
    ("http://localtest.me/", ["127.0.0.1"]),
    ("http://evil.example.com/", ["10.1.2.3"]),
    ("http://mixed.example.com/", [PUBLIC_IP, "192.168.0.5"]),  # 一条公网一条内网
    ("http://v6.example.com/", ["::1"]),
]


@pytest.mark.parametrize("url,addresses", PRIVATE_RESOLUTIONS)
def test_hostnames_resolving_to_internal_are_rejected(url, addresses, monkeypatch):
    _resolve_to(monkeypatch, addresses)
    with pytest.raises(WebFetchError) as err:
        validate_url(url)
    assert "内网" in str(err.value)


def test_decimal_ip_is_actually_parsed_by_getaddrinfo():
    """锁住"十进制 IP 会被系统解析成 127.0.0.1"这个前提（离线、纯本地解析）。

    如果哪天 getaddrinfo 不再接受这种写法，上面那条用例就失去意义了 ——
    这条测试是它的地基。
    """
    import socket

    infos = socket.getaddrinfo("2130706433", 80, proto=socket.IPPROTO_TCP)
    assert any(info[4][0] == "127.0.0.1" for info in infos)


def test_public_looking_domain_passes(monkeypatch):
    assert validate_url("https://example.com/a?b=1#frag") == "https://example.com/a?b=1#frag"


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com/",
        "http://example.com/",
        "http://example.com:80/x",
        "https://example.com:443/x",
        "https://" + PUBLIC_IP + "/",
    ],
)
def test_allowed_shapes(url):
    assert validate_url(url) == url


def test_resolve_false_skips_dns(monkeypatch):
    """``resolve=False`` 只做字面量检查（``fetch_url`` 内部每跳都用默认 True）。"""
    _resolve_to(monkeypatch, ["127.0.0.1"])
    assert validate_url("http://evil.example.com/", resolve=False) == "http://evil.example.com/"


def test_dns_failure_is_reported(monkeypatch):
    def boom(host: str, port: int) -> list[str]:
        raise WebFetchError("域名解析失败：x")

    monkeypatch.setattr(W, "_resolve_host", boom)
    with pytest.raises(WebFetchError):
        validate_url("http://nope.example.com/")


# ---------------------------------------------------------------- fetch_url 行为


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=False)


def test_fetch_html_returns_title_and_text():
    def handler(request: httpx.Request) -> httpx.Response:
        html = b"<html><head><title>T</title><script>bad()</script></head><body><p>hi</p></body></html>"
        return httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"}, content=html)

    with _client(handler) as c:
        result = fetch_url("https://example.com/page", client=c)
    assert result.status == 200
    assert result.title == "T"
    assert "hi" in result.text
    assert "bad()" not in result.text  # script 整块被丢掉
    assert result.content_type == "text/html"


@pytest.mark.parametrize(
    "content_type",
    ["image/png", "application/octet-stream", "application/pdf", "video/mp4", "application/zip"],
)
def test_binary_responses_are_rejected(content_type):
    """第六条边界：非文本类连下载都不做（不进模型上下文）。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": content_type}, content=b"\x89PNG")

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/a.png", client=c)
    assert "文本类" in str(err.value)


def test_missing_content_type_is_allowed():
    """不发 content-type 的站点照抓（否则 robots.txt 这类安全抓取也会失败）。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"User-agent: *")

    with _client(handler) as c:
        result = fetch_url("https://example.com/robots.txt", client=c)
    assert "User-agent" in result.text


@pytest.mark.parametrize(
    "content_type",
    ["application/json", "application/rss+xml", "application/problem+json", "text/plain"],
)
def test_text_like_types_pass(content_type):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": content_type}, content=b'{"ok":1}')

    with _client(handler) as c:
        assert fetch_url("https://example.com/x", client=c).text


def test_http_error_status_raises():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, headers={"content-type": "text/html"}, content=b"nope")

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/missing", client=c)
    assert "404" in str(err.value)


def test_redirect_to_internal_is_blocked(monkeypatch):
    """302 跳内网：每一跳都要重新过白名单，否则边界形同虚设。"""
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(302, headers={"location": "http://169.254.169.254/latest/meta-data/"})

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/redirect", client=c)
    assert "内网" in str(err.value)
    assert seen == ["https://example.com/redirect"]


def test_redirect_chain_within_limit_is_followed():
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/a":
            return httpx.Response(301, headers={"location": "/b"})
        if path == "/b":
            return httpx.Response(302, headers={"location": "https://example.com/c"})
        return httpx.Response(200, headers={"content-type": "text/plain"}, content=b"done")

    with _client(handler) as c:
        result = fetch_url("https://example.com/a", client=c)
    assert result.text == "done"
    assert result.final_url == "https://example.com/c"
    assert result.url == "https://example.com/a"


def test_too_many_redirects():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "https://example.com/loop"})

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/loop", client=c)
    assert "重定向" in str(err.value)


def test_redirect_without_location():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302)

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/x", client=c)
    assert "location" in str(err.value)


def test_body_is_capped_and_flagged():
    big = b"x" * (W.MAX_BYTES + 1024)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/plain"}, content=big)

    with _client(handler) as c:
        result = fetch_url("https://example.com/big", client=c)
    assert len(result.text) == W.MAX_CHARS
    assert result.truncated is True


def test_timeout_is_reported_as_fetch_error():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("boom", request=request)

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/slow", client=c)
    assert "超时" in str(err.value)


def test_empty_body_raises():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/html"}, content=b"<html></html>")

    with _client(handler) as c:
        with pytest.raises(WebFetchError) as err:
            fetch_url("https://example.com/empty", client=c)
    assert "正文" in str(err.value)


def test_initial_url_is_validated_before_any_request(monkeypatch):
    """``fetch_url`` 自己也要过白名单（不能只靠调用方先 validate）。"""
    called = False

    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        nonlocal called
        called = True
        return httpx.Response(200, headers={"content-type": "text/plain"}, content=b"x")

    with _client(handler) as c:
        with pytest.raises(WebFetchError):
            fetch_url("http://169.254.169.254/", client=c)
    assert called is False


# ---------------------------------------------------------------- HTML 抽取


def test_html_to_text_strips_tags_and_entities():
    title, text = W.html_to_text(
        "<html><head><title>A &amp; B</title></head>"
        "<body><style>x{}</style><h1>标题</h1><p>正文&nbsp;段落</p></body></html>"
    )
    assert title == "A & B"
    assert "标题" in text and "正文" in text
    assert "<" not in text


def test_payload_shape_is_json_friendly():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, headers={"content-type": "text/html"}, content="<title>T</title><p>hi</p>".encode()
        )

    with _client(handler) as c:
        payload = fetch_url("https://example.com/", client=c).to_payload()
    assert set(payload) >= {"url", "final_url", "status", "content_type", "title", "text", "truncated"}
    assert payload["status"] == 200
