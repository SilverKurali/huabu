"""创作者插件（本机 CLI + MCP）的**用户级凭据**：Key 鉴权 + 按 Key 限流。

产品形态
--------
用户登录桌面应用后，应用替他签一把 key 并**只写在本机**；插件此后所有请求都带
这把 key。服务端只存 sha256 摘要（``api_keys.key_hash``）与前缀，明文只在
``created:true`` 的那一次响应里出现。

为什么不用 ``X-API-Key`` 单独一套中间件
------------------------------------
鉴权口径必须和 JWT 完全一致（同一个 ``get_current_user``、同一个"账号是否
active"判定、同一个 401 体形状），否则会出现"key 能过、JWT 不能过"的分叉。
所以这里只提供 **key 分支的解析函数**，由 ``deps.get_current_user`` 按顺序调用；
端点代码一行都不用改。

限流（**进程内**，不是分布式）
-----------------------------
与 ``auth_guard`` 同一套 ``SlidingWindowLimiter``（共享同一个计数器池、同样的
内存上界与"拒绝时不记账"语义）。边界与 ``auth_guard`` 完全相同，别读成分布式：

- 单机 systemd / 单容器（本项目默认形态）→ 全局限流生效；
- 重启 API → 计数清零；
- 多进程/多实例 → 每进程各算一份，实际上限 = 配置值 × 进程数。

档位按"这把 key 能干什么"分三档，**写死在这里、不在端点里散落**：

===========  =======  ========  ==========================================
档位         上限     窗口      覆盖
===========  =======  ========  ==========================================
``read``     600 次   60 秒     GET/HEAD/OPTIONS（列举、查任务、看素材）
``write``    120 次   60 秒     其余写操作（建画布、改节点、上传以外的写）
``billing``   30 次   60 秒     扣费端点：``/api/nodes/{id}/generate|operate``
===========  =======  ========  ==========================================

为什么扣费档最严：这几个端点每调一次都会**真扣积分**。插件跑批时是脚本循环，
人点不出来 30 次/分钟；一旦 key 泄露，最坏损失被压到"每分钟 30 次尝试"，而
正常创作者一次批量生成也就几十个节点、且单节点生成要几十秒，退回 429 也只是
"稍后重试"（带 ``Retry-After``），不会丢任务。读档放松是因为插件要频繁轮询
任务状态；写档居中是因为画布自动保存会连续写。

JWT 请求**完全不经过**这里：同一账号用手机会话（JWT）永远不受 key 限流影响，
既有 1650+ 用例的行为不会被这套护栏改掉。

``last_used_at`` 节流
--------------------
"最近使用时间"是给人看的心跳，不是审计日志：同一把 key **60 秒内只写一次**。
两级判定，先便宜后贵：

1. 进程内 ``_touch_seen``（加锁）挡掉同一进程里的连续请求，一次库都不碰；
2. 再比一次行上的 ``last_used_at``（跨进程/重启后仍然有效，不需要 Redis）。

限流判定在写 ``last_used_at`` **之前**：被 429 的请求不刷新活跃时间，
攻击者刷不出"这把 key 一直在正常使用"的假象。
"""

from __future__ import annotations

import hashlib
import re
import secrets
import threading
from datetime import datetime, timezone

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import auth_guard
from .models import ApiKey, User

#: Key 明文前缀：便于泄露扫描/日志脱敏规则识别，也让 ``Bearer hb_...`` 能与 JWT 分流。
KEY_PREFIX = "hb_"
#: 明文熵：20 字节 = 160 bit，``hb_`` 后 40 个十六进制字符。
KEY_TOKEN_BYTES = 20

# ---- 限流档位（测试里直接改这些模块常量）----
#: 读：600 次 / 60 秒
READ_MAX = 600
READ_WINDOW = 60.0
#: 写：120 次 / 60 秒
WRITE_MAX = 120
WRITE_WINDOW = 60.0
#: 扣费端点：30 次 / 60 秒（最严）
BILLING_MAX = 30
BILLING_WINDOW = 60.0
#: ``last_used_at`` 最小写间隔（秒）
LAST_USED_MIN_INTERVAL = 60.0
#: ``_touch_seen`` 的内存上界（超出就丢一半，别被随机 key 撑爆）
TOUCH_CACHE_MAX = 4096

_READ_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
#: 扣费端点：提交生成 / 重跑操作（一次调用就可能预扣积分）
_BILLING_PATH = re.compile(r"^/api/nodes/[^/]+/(?:generate|operate)/?$")

_UNAUTHORIZED_KEY = "凭据无效"
_UNAUTHORIZED_ACCOUNT = "账号不可用"

_touch_lock = threading.Lock()
_touch_seen: dict[str, float] = {}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def hash_key(raw: str) -> str:
    """库里的唯一形式：sha256 hex（与 ``api_keys.key_hash`` 的 String(64) 对齐）。"""
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def new_key() -> str:
    """生成一把新 key 明文（只回给客户端一次，永不落库、永不进日志）。"""
    return KEY_PREFIX + secrets.token_hex(KEY_TOKEN_BYTES)


def looks_like_key(token: str) -> bool:
    return token.startswith(KEY_PREFIX)


def classify_request(method: str, path: str) -> str:
    """把请求归到一个限流档位（``read`` / ``write`` / ``billing``）。"""
    upper = (method or "").upper()
    if upper in _READ_METHODS:
        return "read"
    if _BILLING_PATH.match(path or ""):
        return "billing"
    return "write"


def _tier_budget(tier: str) -> tuple[int, float, str]:
    if tier == "read":
        return READ_MAX, READ_WINDOW, "api_key_read"
    if tier == "billing":
        return BILLING_MAX, BILLING_WINDOW, "api_key_billing"
    return WRITE_MAX, WRITE_WINDOW, "api_key_write"


def acquire(key_id: str, tier: str) -> float:
    """占一个配额：返回 0 放行，>0 表示被限流并给出建议重试秒数。"""
    limit, window, bucket = _tier_budget(tier)
    return auth_guard.limiter.try_acquire(bucket, key_id, limit, window)


def too_many_requests(wait: float) -> HTTPException:
    """429：与 auth/prompt 路由同一口径（``code/message/retry_after`` + 头）。

    **不含** key 的任何片段：限流响应会被客户端日志、工单截图带走。
    """
    detail = auth_guard.retry_detail(wait)
    return HTTPException(
        status_code=429, detail=detail, headers={"Retry-After": str(detail["retry_after"])}
    )


def unauthorized(message: str = _UNAUTHORIZED_KEY) -> HTTPException:
    """401 体形状与 JWT 分支一致：``{"code":"unauthorized","message":…}``。"""
    return HTTPException(status_code=401, detail={"code": "unauthorized", "message": message})


def _as_utc(value: datetime | None) -> datetime | None:
    """SQLite 回来的是 naive datetime（按 UTC 存），比较前补上时区。"""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _touch_last_used(session: Session, row: ApiKey) -> bool:
    """按 60 秒节流刷新 ``last_used_at``。返回是否真的写了库。"""
    now = _now()
    stamp = now.timestamp()
    row_id = str(row.id)
    with _touch_lock:
        previous = _touch_seen.get(row_id)
        if previous is not None and stamp - previous < LAST_USED_MIN_INTERVAL:
            return False
        _touch_seen[row_id] = stamp
        if len(_touch_seen) > TOUCH_CACHE_MAX:
            for stale in list(_touch_seen)[: len(_touch_seen) // 2]:
                _touch_seen.pop(stale, None)

    last = _as_utc(row.last_used_at)
    if last is not None and (now - last).total_seconds() < LAST_USED_MIN_INTERVAL:
        # 另一个进程刚写过（或本进程刚重启过）：不重复 UPDATE。
        return False
    row.last_used_at = now
    session.commit()
    return True


def verify_key_active(raw: str, session: Session) -> bool:
    """只做存在性与账号 active 检查（不消耗限流配额、不写 last_used_at）。

    供 ASGI 解析前认证闸（``early_auth.EarlyBearerMiddleware``）在读取大 body 之前
    快速拦截伪造/已吊销/禁用账号的 API Key；放行后仍由端点 ``deps.get_current_user``
    执行完整的 ``authenticate``（含限流与 ``last_used_at`` 刷新）。
    """
    token = (raw or "").strip()
    if not token or not looks_like_key(token):
        return False
    row = session.scalar(select(ApiKey).where(ApiKey.key_hash == hash_key(token)))
    if row is None:
        return False
    user = session.get(User, row.user_id)
    return user is not None and user.status == "active"


def authenticate(raw: str, request: Request, session: Session) -> User:
    """用 key 明文解析出用户；失败一律 401（不暴露"key 存在但账号禁用"这类差别）。

    步骤：sha256 查表 → 用户存在且 ``status == "active"`` → 按 key 限流 →
    节流刷新 ``last_used_at``。明文与摘要**都不进异常文本**。
    """
    token = (raw or "").strip()
    if not token:
        raise unauthorized()
    row = session.scalar(select(ApiKey).where(ApiKey.key_hash == hash_key(token)))
    if row is None:
        raise unauthorized()
    user = session.get(User, row.user_id)
    if user is None or user.status != "active":
        raise unauthorized(_UNAUTHORIZED_ACCOUNT)

    wait = acquire(
        str(row.id), classify_request(request.method, request.url.path)
    )
    if wait > 0:
        raise too_many_requests(wait)

    _touch_last_used(session, row)
    return user
