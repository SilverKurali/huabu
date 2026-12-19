"""安全响应头中间件。

**为什么要有**

`/admin` 是同一个 FastAPI 进程挂出来的路径（`main.mount_admin`），谁能连上 API
谁就能打开后台登录页——这是架构决定的，藏不掉。能做的只有两件事：

1. 别被人把后台**嵌到自己的页面里**做成点击劫持（诱导管理员点到「删除用户」）；
2. 别让后台的 URL（里面带画布/用户 id）通过 Referer 泄漏给第三方。

这两条都是响应头能解决的，不需要动业务代码。

**刻意没做的事**（写在这里，免得后来者以为漏了）

- **没有上完整 CSP**（`default-src` 那一套）。antd 5 会往 `<head>` 里插内联
  `<style>`，配 `style-src 'self'` 会把整个后台的样式打掉；要上完整 CSP 得先做
  构建期样式抽取，那是另一件事。这里只上 `frame-ancestors`（不影响脚本与样式），
  收益明确、风险为零。
- **`X-Content-Type-Options: nosniff` 对全站生效**，不只是后台：MIME 嗅探本来
  就没有任何正当用途，而它能被用来把 JSON 当脚本执行。
"""

from __future__ import annotations

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

#: 只对后台路径生效的那三件头。`frame-ancestors 'none'` 与 `X-Frame-Options: DENY`
#: 是同一个意思的新旧两套写法，老浏览器只认后者，新浏览器优先前者，两个都发。
ADMIN_HEADERS: dict[str, str] = {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    "Referrer-Policy": "no-referrer",
}

#: 全站都发的头。
COMMON_HEADERS: dict[str, str] = {
    "X-Content-Type-Options": "nosniff",
}


def _is_admin_path(path: str) -> bool:
    """``/admin`` 与 ``/admin/...`` 都算；``/administrator`` 之类不算。"""
    return path == "/admin" or path.startswith("/admin/")


class SecurityHeadersMiddleware:
    """给所有响应补安全头；后台路径额外补防劫持与防来源泄漏的三件头。

    放在中间件链**最外层**（最后 `add_middleware`）：这样连 413（体积超限）、
    429（限流）这些由更内层中间件直接生成的响应也带上头。
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        is_admin = _is_admin_path(scope.get("path", ""))

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for name, value in COMMON_HEADERS.items():
                    headers[name] = value
                if is_admin:
                    for name, value in ADMIN_HEADERS.items():
                        headers[name] = value
            await send(message)

        await self.app(scope, receive, send_with_headers)
