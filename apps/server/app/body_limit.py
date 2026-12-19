"""请求体字节上限（ASGI 层，在 multipart/JSON 解析**之前**生效）。

为什么不能只在上传端点里 ``await file.read()`` 之后判大小
------------------------------------------------------
Starlette 会先把整个请求体解析完（multipart 还会落临时盘），走到端点时字节
已经进来了。只在端点里判 ``len(data)`` 有两个后果：

1. 内存/临时盘已经被吃掉一遍——512MB 的"合法"上限只要两路并发就能把
   2 核 2GB 的最低配机器打满；
2. 声称"有上限"实际上取决于有没有人先读它，``file.read()`` 之前的任何
   路径（依赖注入、中间件、异常处理）都不受约束。

所以这里在 ASGI 层做两道闸：
- **Content-Length 预检**：声明值超限直接回 413，一个字节都不读；
- **逐块计数**：没有 Content-Length、或长度是伪造/分块传输时，按真实
  ``receive`` 字节数累计，超限立刻中断。

**为什么超限必须"抛 HTTPException"，而不是"喂一个空 body 结束 + 拦响应"**
--------------------------------------------------------------------------
后者（本文件的历史实现）有两个致命副作用：

1. 端点**照样执行**：JSON 端点如果首块就是完整合法 JSON、后面才是超限空白，
   截断后的 body 依然能通过校验 → 端点先写库，中间件再把响应改成 413；
   客户端看到"被拒"，数据库却已经被改（mutation_despite_body_rejection）。
2. multipart 也一样：合法 part 之后追加超限尾巴时，parser 已经产出完整
   ``UploadFile``，端点会继续落素材。

FastAPI 0.162 的 ``routing.py`` 在解析 body 时明确写了
``except HTTPException: raise``（注释：*If a middleware raises an HTTPException,
it should be raised again*），只有**其它**异常才会被包成
``400 There was an error parsing the body``。所以这里从 ``receive`` 抛
``HTTPException(413)``：它穿透 frameworks 的解析层，交给本项目的异常处理器，
**端点一个字节都还没执行**。Starlette 的 ``MultiPartParser.parse()`` 在
``except BaseException`` 里会 ``close()`` 所有已落盘的 spooled 临时文件，
因此中途中断不会留下临时文件。

限额按路径给：只对真正上传媒体的端点放宽（512MB 视频是产品要求），
其余接口保持小上限，避免把"能塞 500MB JSON"变成新的内存放大面。
"""

from __future__ import annotations

from fastapi import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

MiB = 1024 * 1024

#: 默认上限：画布保存等 JSON 请求（含几百个节点的画布也只有几百 KB）。
DEFAULT_LIMIT = 4 * MiB

#: 文档上传（剧本）的请求体上限：端点自身限 5MB（``routers/upload.py`` 的
#: ``MAX_DOC_MB``），这里留 1MB 给 multipart 边界与字段名。
#:
#: 为什么必须在这里也登记：不登记就走 ``DEFAULT_LIMIT``（4MB），5MB 的剧本会在解析
#: 之前被 413 掉，而端点里的 ``MAX_DOC_MB`` 根本不会被执行——"上限写在一个不会自报
#: 家门的位置"正是最难排查的那类失败。
DOC_UPLOAD_LIMIT = 5 * MiB + 1 * MiB

#: (路径前缀, 字节上限)。只做**精确路径**或其后带子路径的匹配，避免误放到别的端点。
PATH_LIMITS: tuple[tuple[str, int], ...] = (
    # 视频：产品要求 512MB 单文件合法，留 1MB 给 multipart 边界与字段名
    ("/api/upload/video", 512 * MiB + 1 * MiB),
    ("/api/upload/image", 10 * MiB + 1 * MiB),
    ("/api/upload/audio", 25 * MiB + 1 * MiB),
    # 剧本文档（纯文本）：端点自身限制 5MB，见 DOC_UPLOAD_LIMIT
    ("/api/upload/document", DOC_UPLOAD_LIMIT),
    # 充值截图：端点自身限制 5MB
    ("/api/billing/upload-receipt", 5 * MiB + 1 * MiB),
    # 头像（R79）：端点自身限制 5MB
    ("/api/me/avatar", 5 * MiB + 1 * MiB),
    # 论坛帖子内嵌图片（R80）：端点自身限制 5MB
    ("/api/forum/images", 5 * MiB + 1 * MiB),
)


def limit_for(path: str, path_limits: tuple[tuple[str, int], ...] | None = None) -> int:
    for prefix, limit in path_limits or PATH_LIMITS:
        if path == prefix or path.startswith(prefix + "/"):
            return limit
    return DEFAULT_LIMIT


def too_large_error(limit: int) -> HTTPException:
    """413 的统一形状（中间件直接回、或从 receive 抛出时都用它）。"""
    human = f"{limit // MiB}MB" if limit >= MiB and limit % MiB == 0 else f"{limit} 字节"
    return HTTPException(
        status_code=413,
        detail={
            "code": "request_too_large",
            "message": f"请求体超过 {human}（{limit} 字节）上限，请缩小文件或拆成多次上传",
            "limit_bytes": limit,
        },
        headers={"connection": "close"},
    )


class BodySizeLimitMiddleware:
    """纯 ASGI 中间件：把"请求体太大"挡在任何解析器与端点**之前**。"""

    def __init__(
        self,
        app: ASGIApp,
        path_limits: tuple[tuple[str, int], ...] | None = None,
    ) -> None:
        self.app = app
        #: 测试可以只换这张表（路径 → 上限），不必改生产默认值
        self.path_limits = path_limits

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        limit = self._limit(scope.get("path") or "")

        declared = self._content_length(scope)
        if declared is not None and declared > limit:
            # 快路径：一个字节都不读，也不调用内部应用（端点绝不会执行）
            error = too_large_error(limit)
            await self._send_error(send, error)
            return

        received = 0

        async def counting_receive() -> Message:
            nonlocal received
            message = await receive()
            if message.get("type") == "http.request":
                received += len(message.get("body") or b"")
                if received > limit:
                    # 抛 HTTPException：FastAPI 的 body 解析会原样重新抛出它
                    # （`except HTTPException: raise`），于是端点不会被执行，
                    # 响应由项目的异常处理器统一给出 413。
                    raise too_large_error(limit)
            return message

        await self.app(scope, counting_receive, send)

    def _limit(self, path: str) -> int:
        return limit_for(path, self.path_limits)

    @staticmethod
    def _content_length(scope: Scope) -> int | None:
        for name, value in scope.get("headers") or []:
            if name.lower() == b"content-length":
                try:
                    return int(value)
                except (TypeError, ValueError):
                    return None
        return None

    @staticmethod
    async def _send_error(send: Send, error: HTTPException) -> None:
        import json

        body = json.dumps(error.detail, ensure_ascii=False).encode("utf-8")
        headers = [(b"content-type", b"application/json; charset=utf-8")]
        headers.append((b"content-length", str(len(body)).encode()))
        for name, value in (error.headers or {}).items():
            headers.append((name.encode(), value.encode()))
        await send(
            {
                "type": "http.response.start",
                "status": error.status_code,
                "headers": headers,
            }
        )
        await send({"type": "http.response.body", "body": body, "more_body": False})
