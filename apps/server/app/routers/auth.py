import logging
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import auth_guard, captcha, mailer
from ..config import settings
from ..db import get_session
from ..deps import get_current_user
from ..models import EmailCode, User
from ..schemas import (
    PASSWORD_TOO_LONG_MESSAGE,
    CaptchaOut,
    FreeWalletOut,
    LoginIn,
    LoginOut,
    RegisterIn,
    SendEmailCodeIn,
    UserOut,
    password_fits_bcrypt,
)
from ..security import create_token, hash_password, verify_password_or_dummy
from ..storage import avatar_url
from ..wallet import free_summary, user_free_credits

log = logging.getLogger("huabu.auth")

router = APIRouter(prefix="/api", tags=["auth"])

# 与 schemas 里的 _EMAIL_PATTERN 一致的简单邮箱格式
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

# 密码错误、账号不存在、账号禁用统一返回同一码，避免泄露账号是否存在
_INVALID = {"code": "invalid_credentials", "message": "账号或密码不正确"}
# 注册关闭时给用户一条能自我解决的路径（而不是看到他以为"服务器坏了"）
_REGISTRATION_CLOSED = {
    "code": "registration_disabled",
    "message": "注册已关闭，请联系管理员开通账号",
}


def _too_many(wait: float) -> HTTPException:
    """429：带 Retry-After 与明确秒数，客户端可以直接照着退避。"""
    detail = auth_guard.retry_detail(wait)
    return HTTPException(
        status_code=429, detail=detail, headers={"Retry-After": str(detail["retry_after"])}
    )


def _utc(value: datetime) -> datetime:
    """SQLite 读回来的 tz-aware 列是 naive UTC，统一补上时区再比较。"""
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def consume_email_code(session: Session, email: str, code: str, purpose: str = "register") -> bool:
    """消费一枚邮箱验证码：匹配且未过期且未使用才算数，命中即写 used_at。

    ``purpose`` 区分用途（register / bind_email），不同用途的码互不通用。
    account 路由（R79 换绑邮箱）也走这里。
    """
    now = datetime.now(timezone.utc)
    row = session.scalar(
        select(EmailCode)
        .where(
            EmailCode.email == email,
            EmailCode.code == code,
            EmailCode.purpose == purpose,
            EmailCode.used_at.is_(None),
        )
        .order_by(EmailCode.created_at.desc())
        .limit(1)
    )
    if row is None:
        return False
    if _utc(row.expires_at) <= now:
        return False
    row.used_at = now
    session.commit()
    return True


@router.get("/auth/captcha", response_model=CaptchaOut)
def get_captcha() -> CaptchaOut:
    """人机验证码（SVG，一次性）。答案存进程内存，校验即作废。"""
    captcha_id, svg, _answer = captcha.generate_captcha()
    return CaptchaOut(captcha_id=captcha_id, svg=svg, expires_in=300)


@router.post("/auth/send-email-code")
def send_email_code(
    body: SendEmailCodeIn,
    request: Request,
    session: Session = Depends(get_session),
) -> dict:
    """给邮箱发 6 位注册验证码（限流 + 校验该邮箱未注册 + 轮番选发件邮箱）。"""
    if not settings.public_registration_enabled:
        raise HTTPException(status_code=403, detail=_REGISTRATION_CLOSED)

    email = body.email.strip().lower()
    if session.scalar(select(User).where(User.email == email)):
        raise HTTPException(
            status_code=400, detail={"code": "email_taken", "message": "该邮箱已被注册"}
        )

    wait = auth_guard.acquire_email_code(email, auth_guard.client_host(request))
    if wait:
        raise _too_many(wait)

    mailbox = mailer.pick_mailbox(session)
    if mailbox is None:
        raise HTTPException(
            status_code=503,
            detail={"code": "mailbox_unavailable", "message": "发件邮箱未配置，请联系管理员"},
        )

    code = f"{secrets.randbelow(1_000_000):06d}"
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=10)
    session.add(EmailCode(email=email, code=code, purpose="register", expires_at=expires_at))
    try:
        mailer.send_verification_email(mailbox, email, code)
    except Exception:  # noqa: BLE001 - 不把 SMTP 具体错误透给用户，统一 502
        session.rollback()
        log.exception("发送验证码邮件失败：email=%s", email)
        raise HTTPException(
            status_code=502,
            detail={"code": "send_failed", "message": "验证码邮件发送失败，请稍后重试"},
        )

    mailbox.last_used_at = datetime.now(timezone.utc)
    session.commit()
    return {"ok": True, "expires_in": 600}


@router.post("/auth/register", response_model=UserOut, status_code=201)
def register(
    body: RegisterIn,
    request: Request,
    session: Session = Depends(get_session),
) -> UserOut:
    """自助注册（邮箱验证码 + 人机验证）。

    生产默认**关闭**（``PUBLIC_REGISTRATION_ENABLED=false``）。显式打开后：
    限流在前（不消费一次性资源）→ 人机验证 → 邮箱验证码 → 密码上限 → 邮箱唯一。
    """
    if not settings.public_registration_enabled:
        raise HTTPException(status_code=403, detail=_REGISTRATION_CLOSED)

    # 限流最前：429 时不消费下面的 captcha / 邮箱验证码
    wait = auth_guard.acquire_register(auth_guard.client_host(request))
    if wait:
        raise _too_many(wait)

    email = (body.email or "").strip().lower() or None
    phone = (body.phone or "").strip() or None

    if settings.email_verification_enabled:
        # 完整校验：邮箱格式 → 人机验证 → 邮箱验证码（一次性消费）
        if not email or not _EMAIL_RE.match(email):
            raise HTTPException(
                status_code=400,
                detail={"code": "email_required", "message": "请填写正确的邮箱地址"},
            )
        if not body.captcha_id or not body.captcha_answer:
            raise HTTPException(
                status_code=400,
                detail={"code": "captcha_required", "message": "请完成人机验证"},
            )
        if not captcha.verify_captcha(body.captcha_id, body.captcha_answer):
            raise HTTPException(
                status_code=400,
                detail={"code": "captcha_invalid", "message": "人机验证码错误或已过期，请刷新后重试"},
            )
        if not body.email_code:
            raise HTTPException(
                status_code=400,
                detail={"code": "email_code_required", "message": "请填写邮箱验证码"},
            )
        if not consume_email_code(session, email, body.email_code):
            raise HTTPException(
                status_code=400,
                detail={"code": "email_code_invalid", "message": "邮箱验证码错误或已过期"},
            )

    if not password_fits_bcrypt(body.password):
        # 明确拒绝且不回显密码（bcrypt 上限按字节算，见 schemas 注释）
        raise HTTPException(
            status_code=400,
            detail={"code": "password_too_long", "message": PASSWORD_TOO_LONG_MESSAGE},
        )

    if email and session.scalar(select(User).where(User.email == email)):
        raise HTTPException(
            status_code=400, detail={"code": "email_taken", "message": "该邮箱已被注册"}
        )

    user = User(
        account=body.account.strip(),
        email=email,
        phone=phone,
        password_hash=hash_password(body.password),
    )
    session.add(user)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(
            status_code=400, detail={"code": "account_exists", "message": "该用户名已被注册"}
        )
    session.refresh(user)
    out = user_out(session, user)
    session.commit()
    return out


@router.post("/auth/login", response_model=LoginOut)
def login(
    body: LoginIn,
    request: Request,
    session: Session = Depends(get_session),
) -> LoginOut:
    """登录。

    顺序是刻意的，别随手改动：
    1. 先按 (账号, 客户端 IP, 全站) 记账限流 —— 必须在 bcrypt **之前**，
       否则限流自己就会变成 CPU 放大器（每次 229ms）；
    2. 再读库拿 ``password_hash``，**马上 commit 结束只读事务**：bcrypt 期间
       持有 SQLite 读事务/连接会把并发写堵住，慢哈希绝不能跨事务；
    3. 账号不存在也跑一次 bcrypt（``verify_password_or_dummy``），
       让"存在/不存在"两条路径耗时接近，别把响应时间变成账号枚举预言机；
    4. 失败一律同一个 401 码；成功清掉该账号的失败计数。

    限流器是进程内的（单 API 进程生效、重启清零、多实例各自计数）。
    """
    ip = auth_guard.client_host(request)
    account = body.account.strip()
    wait = auth_guard.acquire_login(account, ip)
    if wait:
        raise _too_many(wait)

    user = session.scalar(select(User).where(User.account == account))
    password_hash = user.password_hash if user is not None else None
    status = user.status if user is not None else None
    user_id = user.id if user is not None else None
    # 结束只读事务：bcrypt 期间不持有任何数据库事务/快照
    session.commit()

    authenticated = verify_password_or_dummy(body.password, password_hash)
    if not authenticated or status != "active":
        raise HTTPException(status_code=401, detail=_INVALID)

    auth_guard.note_login_success(account)
    fresh = session.get(User, user_id)
    if fresh is None or fresh.status != "active":  # 极端竞态：刚被删除/禁用
        raise HTTPException(status_code=401, detail=_INVALID)
    out = user_out(session, fresh)
    session.commit()
    return LoginOut(token=create_token(str(fresh.id)), user=out)


def user_out(session: Session, user: User) -> UserOut:
    """用户视图：付费余额 + 免费钱包（按日期桶实时算，不存第二份余额）。

    account 路由（R79）也用它，保持各端点返回的用户形状一致。
    """
    summary = free_summary(session, user.id)
    return UserOut(
        id=user.id,
        account=user.account,
        role=user.role,
        credits=user.credits,
        free_credits=user_free_credits(session, user.id),
        free_wallet=FreeWalletOut(**summary),
        email=user.email,
        phone=user.phone,
        avatar_url=avatar_url(user.avatar_key),
    )


@router.get("/me", response_model=UserOut)
def me(user: User = Depends(get_current_user), session: Session = Depends(get_session)) -> UserOut:
    out = user_out(session, user)
    session.commit()   # 物化当日免费发放（查询即发放，但不隐藏别处的写操作）
    return out
