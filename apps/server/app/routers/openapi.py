"""开放平台 API Key 管理 + 用 Key 认证的验证接口。

Key 只在创建时明文返回一次，落库只存 SHA-256 摘要。消费接口用 ``X-API-Key`` 头
认证（不做 OAuth 签名，本卡只是 Key 管理 + 一个 /me 验证接口）。
"""

import hashlib
import secrets
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import ApiKey, User
from ..schemas import ApiKeyCreateIn, ApiKeyCreatedOut, ApiKeyOut

router = APIRouter(prefix="/api/openapi", tags=["openapi"])


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _hash_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


@router.post("/keys", response_model=ApiKeyCreatedOut, status_code=201)
def create_key(
    body: ApiKeyCreateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ApiKeyCreatedOut:
    """创建 Key：明文只返回这一次，落库只存 SHA-256 摘要。"""
    key = "hb_" + secrets.token_hex(20)
    api_key = ApiKey(
        user_id=user.id, name=body.name.strip(), key_hash=_hash_key(key), prefix=key[:4]
    )
    session.add(api_key)
    session.commit()
    session.refresh(api_key)
    return ApiKeyCreatedOut(
        id=api_key.id,
        name=api_key.name,
        prefix=api_key.prefix,
        key=key,
        created_at=_iso(api_key.created_at),
    )


@router.get("/keys", response_model=list[ApiKeyOut])
def list_keys(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[ApiKeyOut]:
    """列表（不含明文/摘要）。"""
    rows = session.scalars(
        select(ApiKey).where(ApiKey.user_id == user.id).order_by(ApiKey.created_at.desc())
    ).all()
    return [
        ApiKeyOut(
            id=k.id,
            name=k.name,
            prefix=k.prefix,
            created_at=_iso(k.created_at),
            last_used_at=_iso(k.last_used_at),
        )
        for k in rows
    ]


@router.delete("/keys/{key_id}", status_code=204)
def delete_key(
    key_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """删除（owner）。"""
    key = session.scalar(select(ApiKey).where(ApiKey.id == key_id, ApiKey.user_id == user.id))
    if key is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "Key 不存在"})
    session.delete(key)
    session.commit()


@router.get("/me")
def me(
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    session: Session = Depends(get_session),
) -> dict:
    """用 X-API-Key 认证，返回用户信息，刷新 last_used_at。"""
    if not x_api_key:
        raise HTTPException(status_code=401, detail={"code": "missing_key", "message": "缺少 X-API-Key"})
    key = session.scalar(select(ApiKey).where(ApiKey.key_hash == _hash_key(x_api_key.strip())))
    if key is None:
        raise HTTPException(status_code=401, detail={"code": "invalid_key", "message": "无效的 API Key"})
    user = session.get(User, key.user_id)
    key.last_used_at = _now()
    session.commit()
    return {"user_id": str(user.id), "account": user.account}
