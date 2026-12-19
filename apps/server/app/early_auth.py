"""上传路径的**解析前**认证闸（ASGI 层）。

同时支持 ``Authorization: Bearer <JWT>`` 与用户级创作者凭据
``Authorization: Bearer hb_<key>`` / ``X-API-Key: hb_<key>``，并在**读取请求体
任何字节之前**拦截缺失、伪造、过期、已吊销或禁用账号的凭据。

为什么需要它
------------
FastAPI 处理 ``file: UploadFile = File(...)`` 时，会**先解析整个 multipart 请求体**，
再交给 ``Depends(get_current_user)``。也就是说：一个没登录的请求也能让服务端
先把最多 512MB 的视频收进临时盘、或者让解析器跑满 CPU，然后才收到 401。
"端点里再鉴权"挡不住这个——那时资源已经花掉了。

所以这里在**读 body 之前**做一道前置校验：
- JWT：验签 + 过期（纯 CPU，不查库）；
- API Key（``hb_...``）：经 ``api_key_auth.verify_key_active`` 查表校验摘要与账号 active
  （不重复扣限流配额，也不写 ``last_used_at``）；
- 缺头 / 格式错 / 校验失败 → 直接 401，一个字节都不读；
- 通过后**仍然**由端点的 ``get_current_user`` 做权威校验（含按 key 限流与 ``last_used_at``
  刷新），这里只是"提前把明显不该进来的挡在门外"，不是替代鉴权。

范围只覆盖真正收大 body 的路径（三个上传 + 充值截图）。
"""

from __future__ import annotations

from contextlib import contextmanager
import json

from starlette.types import ASGIApp, Receive, Scope, Send

from . import api_key_auth, db
from .db import get_session
from .security import decode_token

#: 这些路径会先解析 multipart，必须在解析前做认证闸。
PROTECTED_PATHS: tuple[str, ...] = (
    "/api/upload/image",
    "/api/upload/audio",
    "/api/upload/video",
    "/api/billing/upload-receipt",
)

_UNAUTHORIZED = {"code": "unauthorized", "message": "请先登录"}
_EXPIRED = {"code": "unauthorized", "message": "登录已过期"}
_INVALID_KEY = {"code": "unauthorized", "message": "凭据无效"}


def _extract_auth(scope: Scope) -> tuple[str | None, str | None]:
    """按与 ``deps.get_current_user`` 相同的优先级取凭据：Bearer 优先于 X-API-Key。"""
    x_api_key: str | None = None
    for name, value in scope.get("headers") or []:
        lower = name.lower()
        if lower == b"authorization":
            raw = value.decode("latin-1").strip()
            if raw.lower().startswith("bearer "):
                token = raw.split(" ", 1)[1].strip()
                return ("bearer", token) if token else (None, None)
            return None, None
        if lower == b"x-api-key":
            raw_key = value.decode("latin-1").strip()
            if raw_key:
                x_api_key = raw_key
    if x_api_key is not None:
        return "api_key", x_api_key
    return None, None


@contextmanager
def _open_session(scope: Scope):
    """拿到当前请求对应的数据库会话（优先走 FastAPI 测试里的 dependency_overrides）。"""
    app_obj = scope.get("app")
    overrides = getattr(app_obj, "dependency_overrides", None)
    provider = overrides.get(get_session) if isinstance(overrides, dict) else None
    if provider is not None:
        gen = provider()
        try:
            yield next(gen)
        finally:
            gen.close()
        return
    with db.SessionLocal() as session:
        yield session


class EarlyBearerMiddleware:
    """在 body 解析前拒绝缺/伪造/过期 JWT 或无效 API Key 的上传请求。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path") or ""
        if not any(path == p or path.startswith(p + "/") for p in PROTECTED_PATHS):
            await self.app(scope, receive, send)
            return

        kind, token = _extract_auth(scope)
        if token is None:
            await self._reject(send, _UNAUTHORIZED)
            return
        if kind == "api_key" or api_key_auth.looks_like_key(token):
            with _open_session(scope) as session:
                valid = api_key_auth.verify_key_active(token, session)
            if not valid:
                await self._reject(send, _INVALID_KEY)
                return
            await self.app(scope, receive, send)
            return
        if decode_token(token) is None:
            # 不区分"签名不对/过期"对客户端没有意义，但文案要保持可操作
            await self._reject(send, _EXPIRED)
            return
        await self.app(scope, receive, send)

    @staticmethod
    async def _reject(send: Send, detail: dict) -> None:
        body = json.dumps(detail, ensure_ascii=False).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": 401,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"content-length", str(len(body)).encode()),
                    # 请求体还没读：直接关连接，别让客户端继续灌数据
                    (b"connection", b"close"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body, "more_body": False})
