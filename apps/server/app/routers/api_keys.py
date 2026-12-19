"""创作者插件（本机 CLI + MCP 合并插件）的用户级凭据管理。

产品语义
--------
用户在**桌面应用里登录**之后，应用替他签一把 key 写到本机配置，插件之后所有请求
都带这把 key。服务端只保存 sha256 摘要与前缀，明文只在 ``created:true`` 的那一次
响应里出现——包括轮转时；之后任何接口都不可能再取回明文（丢了就 rotate）。

四条硬规则
----------
1. **只接受 JWT**（``get_current_user_jwt_only``）：拿到一把 key 的人不能再用它
   签/轮转/删 key。否则"key 泄露"会升级成"永久凭据"。
2. **幂等签发**：同名 key 已存在时返回元信息而不是再造一把。桌面应用每次启动都会
   调 ``POST /api/me/api-key``，如果不幂等就会在库里堆出成百上千把。
3. **不打存在性探针**：吊销他人/不存在的 key 一律 **404**（不是 403）——
   403 等于告诉对方"这个 id 是真的"。
4. **响应里永不出现** ``key_hash``、其他用户的 key、以及除本次明文之外的任何 key
   片段；前缀只有 4 个字符（``hb_`` + 2 位），不足以反推。

限流：本文件里的管理端点走 JWT，所以不受 key 限流约束；key 鉴权请求的按 key
限流在 ``app/api_key_auth.py``（挂在 ``get_current_user`` 的 key 分支上）。
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .. import api_key_auth
from ..db import get_session
from ..deps import get_current_user_jwt_only
from ..models import ApiKey, User

router = APIRouter(prefix="/api/me/api-key", tags=["api-keys"])

#: 默认名。桌面应用与 MCP 插件共用这一把；想分开可以带 ``{"name": "cli"}``。
DEFAULT_NAME = "desktop"


class IssueIn(BaseModel):
    name: str = Field(default=DEFAULT_NAME, max_length=64)


class KeyOut(BaseModel):
    """元信息（**永不含**明文与 ``key_hash``）。"""

    id: uuid.UUID
    name: str
    prefix: str
    created_at: str | None
    last_used_at: str | None


class IssueOut(KeyOut):
    ok: bool = True
    created: bool
    #: 只有 ``created:true`` 时才有值，且只在这一条响应里出现。
    key: str | None = None


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _clean_name(raw: str | None) -> str:
    name = (raw or "").strip() or DEFAULT_NAME
    # 长度由 pydantic 卡在 64；这里再兜一次"纯空白"，避免出现一张没有名字的 key。
    return name[:64] or DEFAULT_NAME


def _meta(row: ApiKey) -> dict:
    return {
        "id": row.id,
        "name": row.name,
        "prefix": row.prefix,
        "created_at": _iso(row.created_at),
        "last_used_at": _iso(row.last_used_at),
    }


@router.post("", response_model=IssueOut)
def issue_key(
    body: IssueIn | None = None,
    user: User = Depends(get_current_user_jwt_only),
    session: Session = Depends(get_session),
) -> IssueOut:
    """幂等签发：同名已存在 → ``created:false, key:null``；否则新建并**只回一次**明文。"""
    name = _clean_name(body.name if body else DEFAULT_NAME)

    existing = session.scalar(
        select(ApiKey)
        .where(ApiKey.user_id == user.id, ApiKey.name == name)
        .order_by(ApiKey.created_at.desc())
    )
    if existing is not None:
        return IssueOut(ok=True, created=False, key=None, **_meta(existing))

    plaintext = api_key_auth.new_key()
    row = ApiKey(
        user_id=user.id,
        name=name,
        key_hash=api_key_auth.hash_key(plaintext),
        prefix=plaintext[:4],
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return IssueOut(ok=True, created=True, key=plaintext, **_meta(row))


@router.post("/rotate", response_model=IssueOut)
def rotate_key(
    body: IssueIn | None = None,
    user: User = Depends(get_current_user_jwt_only),
    session: Session = Depends(get_session),
) -> IssueOut:
    """轮转：删掉**同名**旧 key、立刻建新的。

    旧 key 在同一事务里失效（删行即失效——鉴权每次都查表，没有缓存），
    所以不存在"新旧同时可用"的窗口。
    """
    name = _clean_name(body.name if body else DEFAULT_NAME)
    session.execute(delete(ApiKey).where(ApiKey.user_id == user.id, ApiKey.name == name))

    plaintext = api_key_auth.new_key()
    row = ApiKey(
        user_id=user.id,
        name=name,
        key_hash=api_key_auth.hash_key(plaintext),
        prefix=plaintext[:4],
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return IssueOut(ok=True, created=True, key=plaintext, **_meta(row))


@router.get("", response_model=list[KeyOut])
def list_keys(
    user: User = Depends(get_current_user_jwt_only),
    session: Session = Depends(get_session),
) -> list[KeyOut]:
    """本人所有 key 的元信息（不含明文与 ``key_hash``）。"""
    rows = session.scalars(
        select(ApiKey).where(ApiKey.user_id == user.id).order_by(ApiKey.created_at.desc())
    ).all()
    return [KeyOut(**_meta(row)) for row in rows]


@router.delete("/{key_id}", status_code=204)
def delete_key(
    key_id: uuid.UUID,
    user: User = Depends(get_current_user_jwt_only),
    session: Session = Depends(get_session),
) -> None:
    """吊销本人的 key。他人/不存在的 id 一律 404（不暴露存在性）。"""
    row = session.scalar(
        select(ApiKey).where(ApiKey.id == key_id, ApiKey.user_id == user.id)
    )
    if row is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "Key 不存在"})
    session.delete(row)
    session.commit()
