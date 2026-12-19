import uuid

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy.orm import Session

from . import api_key_auth
from .db import get_session
from .models import User
from .security import decode_token


def _unauthorized(message: str) -> HTTPException:
    """401 的唯一形状：``{"code":"unauthorized","message":…}``（客户端按 code 分派）。"""
    return HTTPException(status_code=401, detail={"code": "unauthorized", "message": message})


def _jwt_user(authorization: str | None, session: Session) -> User:
    """JWT 分支：**与引入 API Key 之前逐字等价**（1650+ 既有用例依赖这条路径）。

    依次校验：有 ``Bearer`` 头 → 验签/未过期 → ``session.get(User, uuid.UUID(sub))``
    → ``status == "active"``。三条失败的文案与顺序都不许变。
    """
    if not authorization or not authorization.lower().startswith("bearer "):
        raise _unauthorized("请先登录")
    sub = decode_token(authorization.split(" ", 1)[1].strip())
    if not sub:
        raise _unauthorized("登录已过期")
    user = session.get(User, uuid.UUID(sub))
    if user is None or user.status != "active":
        raise _unauthorized("账号不可用")
    return user


def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    session: Session = Depends(get_session),
) -> User:
    """双通道鉴权：``Bearer <JWT>`` / ``Bearer hb_<key>`` / ``X-API-Key: <key>``。

    分流规则（顺序即优先级，别调换）：

    1. ``Authorization`` 以 ``Bearer `` 开头 → 取 token；token 以 ``hb_`` 开头交给
       ``api_key_auth``（sha256 查表 + 账号 active + 按 key 限流 + 节流刷新
       ``last_used_at``），否则走 **原样不动** 的 JWT 分支；
    2. 没有 Bearer 头但有 ``X-API-Key`` → 同样交给 ``api_key_auth``；
    3. 两者都没有 → 401「请先登录」（与之前一致）。

    只有 key 分支会限流；JWT 请求行为一个字没变（key 的限流 bucket 与登录/注册
    互不相干）。上传四个路径另有 ``early_auth.EarlyBearerMiddleware`` 在解析
    multipart**之前**前置校验 JWT 与 ``hb_`` Key，避免未授权大文件消耗资源。
    """
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization.split(" ", 1)[1].strip()
        if api_key_auth.looks_like_key(token):
            return api_key_auth.authenticate(token, request, session)
        return _jwt_user(authorization, session)
    if x_api_key and x_api_key.strip():
        return api_key_auth.authenticate(x_api_key.strip(), request, session)
    raise _unauthorized("请先登录")


def get_current_user_jwt_only(
    authorization: str | None = Header(default=None),
    session: Session = Depends(get_session),
) -> User:
    """**只认 JWT**：给 key 的签发/轮转/列举/吊销用。

    为什么不复用 ``get_current_user``：那等于允许"用 key 换 key"。一旦 key 泄露，
    攻击者就能无限续期、并把真正的主人锁在外面；桌面应用本来就是在**已登录会话**
    里请求签发，所以这里可以更严。
    """
    return _jwt_user(authorization, session)
