"""账号管理（R79）：改密码 / 换绑邮箱 / 绑定手机号 / 头像。

所有写端点都要求登录。敏感操作各自限流：

- 改密码：``acquire_password_change``（单用户 10/h + 单 IP 30/h），防在线爆破旧密码；
- 换绑邮箱：发码走 ``acquire_email_code``（与注册码同桶：单邮箱 60s + 10/h），
  **校验**走 ``acquire_bind_email_verify``（单用户 10 次/h）挡 6 位码穷举。

换绑邮箱的验证码 ``purpose="bind_email"``，与注册码互不通用：拿到注册码的
中间人不能用它把别人账号的邮箱换掉。

头像是唯一"登录用户数据里公开可读"的产物：``<img>`` 标签带不上
Authorization 头，所以按"不可猜的 32 位 hex key"公开读（``GET /api/avatars/{key}``），
端点用正则白名单挡路径穿越，与素材库按属主鉴权的模型不同，别照抄到别处。
"""

import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import auth_guard, mailer
from ..db import get_session
from ..deps import get_current_user
from ..models import EmailCode, User
from ..schemas import (
    PASSWORD_TOO_LONG_MESSAGE,
    BindEmailIn,
    ChangePasswordIn,
    SendEmailCodeIn,
    UpdatePhoneIn,
    UserOut,
    password_fits_bcrypt,
)
from ..security import hash_password, verify_password
from ..storage import (
    CHUNK_BYTES,
    asset_path,
    avatar_url,
    discard_key,
    discard_temp,
    promote_temp,
    temp_asset_path,
)
from .auth import consume_email_code, user_out
from .upload import sniff_image

router = APIRouter(prefix="/api/me", tags=["account"])

# 头像公开读（无鉴权，靠不可猜 key + 正则白名单）
avatars_router = APIRouter(prefix="/api/avatars", tags=["account"])

# 与 schemas._EMAIL_PATTERN 一致；这里只做归一化后的兜底校验
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
# 手机号：数字 / + / - / 空格，5-32 位。注册时没验格式，这里只做轻量约束
_PHONE_RE = re.compile(r"^[0-9+\-\s]{5,32}$")
# promote_temp 生成的 key 形如 "32位hex.(png|jpg|webp)"；严格白名单 = 防路径穿越
_AVATAR_KEY_RE = re.compile(r"^[0-9a-f]{32}\.(png|jpg|webp)$")

MAX_AVATAR_MB = 5
#: 声明的 MIME → 扩展名（与 upload.IMAGE_TYPES 一致；魔数校验兜底）
AVATAR_TYPES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
}
_AVATAR_MEDIA = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


def _too_many(wait: float) -> HTTPException:
    detail = auth_guard.retry_detail(wait)
    return HTTPException(
        status_code=429, detail=detail, headers={"Retry-After": str(detail["retry_after"])}
    )


@router.post("/password", response_model=UserOut)
def change_password(
    body: ChangePasswordIn,
    request: Request,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> UserOut:
    """修改密码：验证旧密码后换新。

    与 login 同一条纪律：限流在 bcrypt 之前；哈希校验期间不持有数据库事务。
    """
    wait = auth_guard.acquire_password_change(str(user.id), auth_guard.client_host(request))
    if wait:
        raise _too_many(wait)

    password_hash = user.password_hash
    user_id = user.id
    # 结束只读事务再跑 bcrypt（与 login 同理，见其 docstring）
    session.commit()

    if not verify_password(body.old_password, password_hash):
        raise HTTPException(
            status_code=400,
            detail={"code": "old_password_incorrect", "message": "旧密码不正确"},
        )
    if not password_fits_bcrypt(body.new_password):
        # pydantic 只按字符数限长，字节上限在这里补（见 schemas.password_fits_bcrypt 注释）
        raise HTTPException(
            status_code=400, detail={"code": "password_too_long", "message": PASSWORD_TOO_LONG_MESSAGE}
        )

    fresh = session.get(User, user_id)
    if fresh is None or fresh.status != "active":
        raise HTTPException(status_code=401, detail={"code": "unauthorized", "message": "请先登录"})
    fresh.password_hash = hash_password(body.new_password)
    session.commit()
    session.refresh(fresh)
    return user_out(session, fresh)


@router.post("/email/code")
def send_bind_email_code(
    body: SendEmailCodeIn,
    request: Request,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """给**新邮箱**发换绑验证码（登录态功能，不受注册总开关约束）。"""
    email = body.email.strip().lower()
    if email == (user.email or ""):
        raise HTTPException(
            status_code=400, detail={"code": "email_same", "message": "该邮箱已是当前绑定邮箱"}
        )
    if session.scalar(select(User).where(User.email == email)):
        raise HTTPException(
            status_code=400, detail={"code": "email_taken", "message": "该邮箱已被其它账号绑定"}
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
    session.add(EmailCode(email=email, code=code, purpose="bind_email", expires_at=expires_at))
    try:
        mailer.send_bind_email_code(mailbox, email, code)
    except Exception:  # noqa: BLE001 - 不把 SMTP 细节透给用户
        session.rollback()
        raise HTTPException(
            status_code=502,
            detail={"code": "send_failed", "message": "验证码邮件发送失败，请稍后重试"},
        )

    mailbox.last_used_at = datetime.now(timezone.utc)
    session.commit()
    return {"ok": True, "expires_in": 600}


@router.put("/email", response_model=UserOut)
def bind_email(
    body: BindEmailIn,
    request: Request,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> UserOut:
    """换绑邮箱：校验 ``purpose="bind_email"`` 的一次性验证码后写入。"""
    wait = auth_guard.acquire_bind_email_verify(str(user.id))
    if wait:
        raise _too_many(wait)

    email = body.email.strip().lower()
    if email == (user.email or ""):
        raise HTTPException(
            status_code=400, detail={"code": "email_same", "message": "该邮箱已是当前绑定邮箱"}
        )
    if not _EMAIL_RE.match(email):
        raise HTTPException(
            status_code=400, detail={"code": "email_invalid", "message": "邮箱格式不正确"}
        )
    if session.scalar(select(User).where(User.email == email, User.id != user.id)):
        raise HTTPException(
            status_code=400, detail={"code": "email_taken", "message": "该邮箱已被其它账号绑定"}
        )

    if not consume_email_code(session, email, body.code, purpose="bind_email"):
        raise HTTPException(
            status_code=400,
            detail={"code": "email_code_invalid", "message": "邮箱验证码错误或已过期"},
        )

    user.email = email
    try:
        session.commit()
    except IntegrityError:
        # 与"已被其它账号绑定"检查之间的竞态兜底
        session.rollback()
        raise HTTPException(
            status_code=400, detail={"code": "email_taken", "message": "该邮箱已被其它账号绑定"}
        )
    session.refresh(user)
    return user_out(session, user)


@router.put("/phone", response_model=UserOut)
def update_phone(
    body: UpdatePhoneIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> UserOut:
    """绑定 / 换绑 / 解绑手机号。传空串或 null 即解绑。

    没有短信通道，手机号在本项目里只是联系信息（与注册口径一致），
    所以不做短信验证，只做格式与长度约束。
    """
    phone = (body.phone or "").strip() or None
    if phone is not None and not _PHONE_RE.match(phone):
        raise HTTPException(
            status_code=400,
            detail={"code": "phone_invalid", "message": "手机号格式不正确（5-32 位数字，可含 + - 空格）"},
        )
    user.phone = phone
    session.commit()
    session.refresh(user)
    return user_out(session, user)


@router.post("/avatar", response_model=UserOut)
async def upload_avatar(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> UserOut:
    """上传头像（PNG/JPEG/WebP，≤5MB）。

    校验与素材上传同构：声明的 MIME 在白名单内、魔数与声明一致、分块落盘
    （不整读进内存）。成功后旧头像文件尽力删除，失败不影响结果。
    """
    declared_ext = AVATAR_TYPES.get(file.content_type or "")
    if declared_ext is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_type",
                "message": f"不支持的头像格式 {file.content_type}。可接受：PNG / JPEG / WebP",
            },
        )

    temp = temp_asset_path()
    max_bytes = MAX_AVATAR_MB * 1024 * 1024
    total = 0
    head = b""
    try:
        with temp.open("wb") as out:
            while True:
                chunk = await file.read(CHUNK_BYTES)
                if not chunk:
                    break
                if not head:
                    head = chunk[:64]
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(
                        status_code=400,
                        detail={
                            "code": "avatar_too_large",
                            "message": f"头像不能超过 {MAX_AVATAR_MB}MB",
                        },
                    )
                out.write(chunk)
    except Exception:
        discard_temp(temp)
        raise

    sniffed = sniff_image(head)
    if sniffed is None:
        discard_temp(temp)
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_type", "message": "文件内容不是可识别的 PNG / JPEG / WebP 图片"},
        )
    if sniffed != declared_ext:
        discard_temp(temp)
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_type",
                "message": f"声明为 {declared_ext}，但文件内容是 {sniffed}",
            },
        )

    key, _size = promote_temp(temp, sniffed)
    old_key = user.avatar_key
    user.avatar_key = key
    try:
        session.commit()
    except Exception:
        session.rollback()
        discard_key(key)
        raise
    # 数据库已提交，旧文件删不掉只是孤儿文件，不影响正确性
    if old_key and old_key != key:
        discard_key(old_key)
    session.refresh(user)
    return user_out(session, user)


@router.delete("/avatar", response_model=UserOut)
def delete_avatar(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> UserOut:
    """移除头像（回退显示账号首字母）。文件删除尽力而为。"""
    old_key = user.avatar_key
    user.avatar_key = None
    session.commit()
    if old_key:
        discard_key(old_key)
    session.refresh(user)
    return user_out(session, user)


@avatars_router.get("/{key}")
def get_avatar(key: str) -> FileResponse:
    """公开读头像。key 是 32 位 hex + 白名单扩展名，防路径穿越。"""
    if not _AVATAR_KEY_RE.match(key):
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "头像不存在"})
    path = asset_path(key)
    if not path.is_file():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "头像不存在"})
    ext = key.rsplit(".", 1)[1]
    return FileResponse(path, media_type=_AVATAR_MEDIA[ext])
