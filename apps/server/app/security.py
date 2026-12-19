from datetime import datetime, timedelta, timezone

import bcrypt
import jwt

from .config import settings

_ALGO = "HS256"

#: bcrypt 的硬上限是 **72 字节**（不是 72 字符）：一个汉字 3 字节、一个 emoji 4 字节，
#: 所以"72 个字符"的中文密码会被 bcrypt 拒绝（ValueError → 500）。所有入口
#: （注册 / 后台开号 / 首个管理员 CLI）统一按字节判，**绝不截断**——截断会让
#: 两个不同的长密码变成同一个等价密码。
MAX_PASSWORD_BYTES = 72


class PasswordTooLong(ValueError):
    """密码超过 bcrypt 的 72 字节上限（调用方应提前拒绝，不该走到这里）。"""


def password_within_bcrypt_limit(password: str) -> bool:
    return len(password.encode("utf-8")) <= MAX_PASSWORD_BYTES

#: 账号不存在时用来"陪跑"的 bcrypt 哈希。
#:
#: 直接短路返回 401 会让响应时间变成账号是否存在的预言机（无哈希 ~1ms，
#: 有哈希 ~230ms）。这里固定一个随机口令的哈希，账号不存在时也照样跑一次
#: ``bcrypt.checkpw``，让两条路径的耗时落在同一个量级。它不是任何真实口令，
#: 也不参与校验结果（见 ``verify_password_or_dummy``）。
DUMMY_PASSWORD_HASH = "$2b$12$ErVdRhAwCksK3Ex11UUvMuLMgNxkso0Eu9ppXJVJx9mE75drDaify"


def hash_password(password: str) -> str:
    raw = password.encode("utf-8")
    if len(raw) > MAX_PASSWORD_BYTES:
        # 不给 bcrypt 抛原始 ValueError（那会在请求里变成 500），也不截断
        raise PasswordTooLong(f"密码不能超过 {MAX_PASSWORD_BYTES} 字节")
    return bcrypt.hashpw(raw, bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    raw = password.encode("utf-8")
    if len(raw) > MAX_PASSWORD_BYTES:
        # bcrypt 会直接抛 ValueError；这里按"不匹配"处理且不截断。
        # 登录路径不要走这个分支（见 verify_password_or_dummy，那里保留等时开销）。
        return False
    try:
        return bcrypt.checkpw(raw, password_hash.encode("utf-8"))
    except (ValueError, TypeError):
        return False


def verify_password_or_dummy(password: str, password_hash: str | None) -> bool:
    """恒定工作量校验：``password_hash`` 为 None（账号不存在）时也做一次 bcrypt。

    调用方拿到的返回值必须按"账号不存在 = 失败"处理，所以这里显式与
    ``password_hash is not None`` 做与运算，避免把 dummy 哈希的比对结果当成登录成功。
    """
    if len(password.encode("utf-8")) > MAX_PASSWORD_BYTES:
        # 超长密码不可能对应任何已存口令，但仍然跑一次 bcrypt：
        # 否则"超长密码"会因为立刻返回而变成另一条时序分支。
        verify_password("password-too-long-placeholder", DUMMY_PASSWORD_HASH)
        return False
    exercised = verify_password(password, password_hash or DUMMY_PASSWORD_HASH)
    return bool(password_hash is not None and exercised)


def create_token(user_id: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "iat": now,
        "exp": now + timedelta(days=settings.jwt_expire_days),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=_ALGO)


def decode_token(token: str) -> str | None:
    try:
        payload = jwt.decode(token, settings.jwt_secret, algorithms=[_ALGO])
    except jwt.PyJWTError:
        return None
    sub = payload.get("sub")
    return str(sub) if sub else None
