"""登录/注册的限流与客户端身份解析。

**部署范围（不要读成分布式限流）**
--------------------------------
这里是**进程内**滑动窗口：计数器在内存里、用 ``threading.Lock`` 保护，
只覆盖"当前这一个 API 进程"。事实与边界必须写清楚：

- 单机 ``systemd``/单容器部署（本项目的默认形态）→ 全局限流生效；
- 重启 API → 计数清零（攻击者等一次发布就能重置）；
- 起多个 API 进程/多实例 → 每个进程各算一份，实际上限 = 配置值 × 进程数。

需要跨进程/跨实例的真限流时，正确做法是在反向代理/网关上按 IP 限流，
或引入共享计数（Redis 之类）。本轮不做，也不谎称已做。

**为什么不用新表**
----------------
为限流建表会把 16 表 schema 变成 17 表，触发一轮迁移/备份/回滚风险，
换来的只是"重启不清零"。当前的威胁是脚本撞库与免费额度刷取，
进程内窗口已经能把成本压到可接受量级，且失败不阻塞业务（限流放行超时上限可调）。

**客户端身份**
-------------
默认只用 ``request.client.host``（TCP 对端）。``X-Forwarded-For`` 是**请求方可伪造**
的头，不能直接采信：只有当直连对端本身命中 ``TRUSTED_PROXIES`` 白名单时，
才从右往左跳过可信跳数、取第一个不可信地址。
"""

from __future__ import annotations

import ipaddress
import threading
import time

from fastapi import Request

from .config import settings

# ---- 上限（可在测试里直接改模块常量）----
#: 单账号连续失败：5 次 / 5 分钟
LOGIN_ACCOUNT_MAX = 5
LOGIN_ACCOUNT_WINDOW = 300.0
#: 单 IP 登录尝试（成功与失败都算）：60 次 / 5 分钟。
#: 定这个数是为了不误伤"同一间办公室/同一 NAT 出口早上一起登录"：
#: 20 个同事同时开客户端也只是 20 次；真正的爆破防线是下面按账号的 5 次失败。
LOGIN_IP_MAX = 60
LOGIN_IP_WINDOW = 300.0
#: 全站登录尝试：300 次 / 5 分钟（挡住"换 IP 扫同一批账号"）
LOGIN_GLOBAL_MAX = 300
LOGIN_GLOBAL_WINDOW = 300.0
#: 单 IP 注册：3 次 / 小时
REGISTER_IP_MAX = 3
REGISTER_IP_WINDOW = 3600.0
#: 全站注册：30 次 / 小时
REGISTER_GLOBAL_MAX = 30
REGISTER_GLOBAL_WINDOW = 3600.0
#: 发验证码：单邮箱 60s 间隔（防刷/防轰炸）
EMAIL_CODE_MIN_INTERVAL = 60.0
#: 发验证码：单邮箱 10 封 / 小时
EMAIL_CODE_EMAIL_MAX = 10
EMAIL_CODE_EMAIL_WINDOW = 3600.0
#: 发验证码：单 IP 30 封 / 小时
EMAIL_CODE_IP_MAX = 30
EMAIL_CODE_IP_WINDOW = 3600.0
#: 改密码：单用户 10 次 / 小时（在线爆破旧密码的防线；bcrypt 本身是第二道闸）
PASSWORD_CHANGE_USER_MAX = 10
PASSWORD_CHANGE_USER_WINDOW = 3600.0
#: 改密码：单 IP 30 次 / 小时
PASSWORD_CHANGE_IP_MAX = 30
PASSWORD_CHANGE_IP_WINDOW = 3600.0
#: 换绑邮箱验证码校验尝试：单用户 10 次 / 小时（验证码 6 位，必须挡穷举）
BIND_EMAIL_VERIFY_MAX = 10
BIND_EMAIL_VERIFY_WINDOW = 3600.0
#: 计数器内存上界：超过就丢掉最旧的一半，避免被随机 key 撑爆内存
MAX_KEYS = 4096


class SlidingWindowLimiter:
    """按 (bucket, key) 计数的进程内滑动窗口，线程安全。"""

    def __init__(self, max_keys: int = MAX_KEYS) -> None:
        self._lock = threading.Lock()
        self._hits: dict[tuple[str, str], list[float]] = {}
        self._max_keys = max_keys

    def _prune(self, hits: list[float], cutoff: float) -> list[float]:
        return [t for t in hits if t > cutoff]

    def try_acquire(self, bucket: str, key: str, limit: int, window: float) -> float:
        """占一个配额。

        返回 0 表示放行（已记账）；大于 0 表示拒绝，值是建议的重试等待秒数。
        拒绝时**不**记账：否则攻击者会被自己的重试永久锁在窗口里，
        正常用户也会因为一次限流再也进不来。
        """
        if limit <= 0 or window <= 0:
            return 0.0
        now = time.time()
        cutoff = now - window
        with self._lock:
            hits = self._prune(self._hits.get((bucket, key), []), cutoff)
            if len(hits) >= limit:
                retry = max(0.5, hits[0] + window - now)
                self._hits[(bucket, key)] = hits
                return retry
            hits.append(now)
            self._hits[(bucket, key)] = hits
            if len(self._hits) > self._max_keys:
                # 内存上界：先清过期，再不行就丢最旧的一半
                alive = {
                    k: self._prune(v, cutoff) for k, v in self._hits.items()
                }
                alive = {k: v for k, v in alive.items() if v}
                if len(alive) > self._max_keys:
                    for k in list(alive)[: len(alive) // 2]:
                        alive.pop(k, None)
                self._hits = alive
            return 0.0

    def release(self, bucket: str, key: str) -> None:
        """清掉某个 key 的计数（登录成功时用）。"""
        with self._lock:
            self._hits.pop((bucket, key), None)

    def count(self, bucket: str, key: str, window: float) -> int:
        now = time.time()
        with self._lock:
            return len(self._prune(self._hits.get((bucket, key), []), now - window))

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()

    def __len__(self) -> int:  # pragma: no cover - 诊断用
        with self._lock:
            return len(self._hits)


limiter = SlidingWindowLimiter()


# ---------- 客户端身份 ----------


def _networks(raw: str) -> list[ipaddress._BaseNetwork]:
    out: list[ipaddress._BaseNetwork] = []
    for item in (raw or "").split(","):
        item = item.strip()
        if not item:
            continue
        try:
            out.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            continue
    return out


def _in_networks(value: str, networks: list[ipaddress._BaseNetwork]) -> bool:
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        return False
    return any(addr in net for net in networks)


def client_host(request: Request) -> str:
    """限流用的客户端地址。

    只有直连对端本身是受信代理时，才解析 ``X-Forwarded-For``；
    否则该头一律忽略（请求方可以随便写，采信它等于让攻击者自己选 key）。
    """
    peer = request.client.host if request.client else "unknown"
    trusted = _networks(getattr(settings, "trusted_proxies", ""))
    if not trusted or not _in_networks(peer, trusted):
        return peer
    forwarded = request.headers.get("x-forwarded-for") or ""
    hops = [h.strip() for h in forwarded.split(",") if h.strip()]
    for hop in reversed(hops):
        if ":" in hop and hop.count(":") > 1:  # 纯 IPv6 字面量不会有 ip:port
            candidate = hop
        else:
            candidate = hop.rsplit(":", 1)[0] if hop.count(":") == 1 else hop
        if not _in_networks(candidate, trusted):
            return candidate
    return peer


# ---------- 登录 / 注册 ----------


def acquire_login(account: str, ip: str) -> float:
    """登录尝试记账。返回 0 放行，>0 表示被限流并给出等待秒数。

    必须在 bcrypt 之前调用：代价高的哈希在校验前就被拦住，
    否则限流本身就成了 CPU 放大器。
    """
    key = (account or "").strip().lower() or "-"
    waits = [
        limiter.try_acquire("login_account", key, LOGIN_ACCOUNT_MAX, LOGIN_ACCOUNT_WINDOW),
        limiter.try_acquire("login_ip", ip, LOGIN_IP_MAX, LOGIN_IP_WINDOW),
        limiter.try_acquire("login_global", "*", LOGIN_GLOBAL_MAX, LOGIN_GLOBAL_WINDOW),
    ]
    return max(waits)


def note_login_success(account: str) -> None:
    limiter.release("login_account", (account or "").strip().lower() or "-")


def acquire_register(ip: str) -> float:
    waits = [
        limiter.try_acquire("register_ip", ip, REGISTER_IP_MAX, REGISTER_IP_WINDOW),
        limiter.try_acquire(
            "register_global", "*", REGISTER_GLOBAL_MAX, REGISTER_GLOBAL_WINDOW
        ),
    ]
    return max(waits)


def acquire_email_code(email: str, ip: str) -> float:
    """发邮箱验证码的限流：单邮箱 60s 间隔 + 每小时 10 封，单 IP 每小时 30 封。"""
    waits = [
        limiter.try_acquire("email_code_min", email, 1, EMAIL_CODE_MIN_INTERVAL),
        limiter.try_acquire(
            "email_code_email", email, EMAIL_CODE_EMAIL_MAX, EMAIL_CODE_EMAIL_WINDOW
        ),
        limiter.try_acquire("email_code_ip", ip, EMAIL_CODE_IP_MAX, EMAIL_CODE_IP_WINDOW),
    ]
    return max(waits)


def acquire_password_change(user_id: str, ip: str) -> float:
    """改密码的限流：防在线爆破旧密码。每次尝试（含成功）都计数，
    正常用户一年改几次不会碰到 10/h 的上限。"""
    waits = [
        limiter.try_acquire(
            "pw_change_user", user_id, PASSWORD_CHANGE_USER_MAX, PASSWORD_CHANGE_USER_WINDOW
        ),
        limiter.try_acquire("pw_change_ip", ip, PASSWORD_CHANGE_IP_MAX, PASSWORD_CHANGE_IP_WINDOW),
    ]
    return max(waits)


def acquire_bind_email_verify(user_id: str) -> float:
    """换绑邮箱验证码的**校验尝试**限流：6 位码，10 次/小时 挡在线穷举。"""
    return limiter.try_acquire(
        "bind_verify", user_id, BIND_EMAIL_VERIFY_MAX, BIND_EMAIL_VERIFY_WINDOW
    )


def retry_detail(wait: float) -> dict:
    seconds = max(1, int(wait + 0.999))
    return {
        "code": "too_many_requests",
        "message": f"请求过于频繁，请 {seconds} 秒后再试",
        "retry_after": seconds,
    }
