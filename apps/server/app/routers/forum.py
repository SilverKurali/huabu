"""论坛：Linux.do 式版块 + 帖子 + 回复。登录用户浏览发帖回复，管理员治理。

R80 增强：帖子内嵌图片上传（公开读）、点赞、收藏、收藏列表。
"""

import re
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import (
    ForumCategory,
    ForumPost,
    ForumTopic,
    ForumTopicFavorite,
    ForumTopicLike,
    User,
)
from ..schemas import ForumCategoryIn, ForumCategoryOut, ForumPostIn, ForumTopicIn
from ..storage import (
    CHUNK_BYTES,
    asset_path,
    discard_temp,
    promote_temp,
    temp_asset_path,
)
from .admin import require_admin
from .upload import sniff_image

router = APIRouter(prefix="/api", tags=["forum"])

# 论坛图片公开读（无鉴权，靠不可猜 key + 正则白名单，与头像同口径）。
# ``<img>`` 标签带不上 Authorization 头，所以帖子里引用的图必须公开可读。
forum_images_router = APIRouter(prefix="/api/forum-images", tags=["forum"])

# promote_temp 生成的 key 形如 "32位hex.(png|jpg|webp)"；严格白名单 = 防路径穿越
_FORUM_IMAGE_KEY_RE = re.compile(r"^[0-9a-f]{32}\.(png|jpg|webp)$")
#: 声明的 MIME → 扩展名（与 upload.IMAGE_TYPES 一致；魔数校验兜底）
FORUM_IMAGE_TYPES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
}
_FORUM_IMAGE_MEDIA = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}

MAX_FORUM_IMAGE_MB = 5


def _iso(value: datetime | None) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _category_out(cat: ForumCategory, topic_count: int = 0) -> dict:
    return {
        "id": str(cat.id),
        "name": cat.name,
        "description": cat.description,
        "sort_order": cat.sort_order,
        "topic_count": topic_count,
        "created_at": _iso(cat.created_at),
    }


def _topic_item(topic: ForumTopic, account: str) -> dict:
    """帖子列表/详情的统一形状（R80 加 like_count）。"""
    return {
        "id": str(topic.id),
        "category_id": str(topic.category_id),
        "title": topic.title,
        "content": topic.content,
        "view_count": topic.view_count,
        "reply_count": topic.reply_count,
        "like_count": topic.like_count or 0,
        "author": account,
        "created_at": _iso(topic.created_at),
        "updated_at": _iso(topic.updated_at),
    }


@router.get("/forum/categories")
def list_categories(
    _: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> dict:
    """版块列表（按 sort_order + name），附每个版块的帖子数。"""
    cats = session.execute(
        select(ForumCategory).order_by(ForumCategory.sort_order.asc(), ForumCategory.name.asc())
    ).scalars().all()

    counts: dict[uuid.UUID, int] = {}
    if cats:
        rows = session.execute(
            select(ForumTopic.category_id, func.count(ForumTopic.id)).group_by(
                ForumTopic.category_id
            )
        ).all()
        counts = {cid: n for cid, n in rows}

    return {"items": [_category_out(c, counts.get(c.id, 0)) for c in cats], "total": len(cats)}


@router.get("/forum/topics")
def list_topics(
    category_id: uuid.UUID | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    _: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """帖子列表（倒序），带作者账号。可按版块过滤，支持分页。"""
    stmt = select(ForumTopic, User.account).join(User, ForumTopic.user_id == User.id)
    if category_id is not None:
        stmt = stmt.where(ForumTopic.category_id == category_id)

    total = session.execute(
        select(func.count(ForumTopic.id)).where(
            ForumTopic.category_id == category_id
        )
        if category_id is not None
        else select(func.count(ForumTopic.id))
    ).scalar_one()

    rows = session.execute(
        stmt.order_by(ForumTopic.created_at.desc(), ForumTopic.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    items = [_topic_item(t, account) for t, account in rows]
    return {"items": items, "total": total, "page": page, "page_size": page_size}


@router.post("/forum/topics", status_code=201)
def create_topic(
    body: ForumTopicIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """发帖：版块 + 标题 + 首帖内容。"""
    category = session.get(ForumCategory, body.category_id)
    if category is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "版块不存在"})

    title = body.title.strip()
    content = body.content.strip()
    if not title or not content:
        raise HTTPException(
            status_code=422, detail={"code": "empty_field", "message": "标题和内容都不能为空"}
        )

    topic = ForumTopic(
        category_id=body.category_id, user_id=user.id, title=title, content=content
    )
    session.add(topic)
    session.commit()
    session.refresh(topic)
    return _topic_item(topic, user.account)


@router.get("/forum/topics/{topic_id}")
def get_topic(
    topic_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """帖子详情：首帖 + 回复列表，浏览数 +1，附当前用户的点赞/收藏态。"""
    topic = session.get(ForumTopic, topic_id)
    if topic is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "帖子不存在"})

    topic.view_count = (topic.view_count or 0) + 1
    session.commit()

    author = session.get(User, topic.user_id)
    author_account = author.account if author else "已注销"

    liked = (
        session.execute(
            select(ForumTopicLike.id).where(
                ForumTopicLike.topic_id == topic_id, ForumTopicLike.user_id == user.id
            )
        ).scalar_one_or_none()
        is not None
    )
    favorited = (
        session.execute(
            select(ForumTopicFavorite.id).where(
                ForumTopicFavorite.topic_id == topic_id,
                ForumTopicFavorite.user_id == user.id,
            )
        ).scalar_one_or_none()
        is not None
    )

    post_rows = session.execute(
        select(ForumPost, User.account)
        .join(User, ForumPost.user_id == User.id)
        .where(ForumPost.topic_id == topic_id)
        .order_by(ForumPost.created_at.asc(), ForumPost.id.asc())
    ).all()

    return {
        **_topic_item(topic, author_account),
        "liked": liked,
        "favorited": favorited,
        "posts": [
            {
                "id": str(p.id),
                "content": p.content,
                "author": account,
                "created_at": _iso(p.created_at),
            }
            for p, account in post_rows
        ],
    }


@router.post("/forum/topics/{topic_id}/posts", status_code=201)
def create_post(
    topic_id: uuid.UUID,
    body: ForumPostIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """回复帖子，回复数 +1。"""
    topic = session.get(ForumTopic, topic_id)
    if topic is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "帖子不存在"})

    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=422, detail={"code": "empty_content", "message": "回复不能为空"})

    post = ForumPost(topic_id=topic_id, user_id=user.id, content=content)
    session.add(post)
    topic.reply_count = (topic.reply_count or 0) + 1
    session.commit()
    session.refresh(post)
    return {
        "id": str(post.id),
        "content": post.content,
        "author": user.account,
        "created_at": _iso(post.created_at),
    }


# ---------- R80 点赞 / 收藏 ----------


@router.post("/forum/topics/{topic_id}/like")
def toggle_like(
    topic_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """点赞 / 取消点赞（切换）。返回最新状态与点赞数。"""
    topic = session.get(ForumTopic, topic_id)
    if topic is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "帖子不存在"})

    existing = session.execute(
        select(ForumTopicLike).where(
            ForumTopicLike.topic_id == topic_id, ForumTopicLike.user_id == user.id
        )
    ).scalar_one_or_none()

    if existing is not None:
        session.delete(existing)
        topic.like_count = max(0, (topic.like_count or 0) - 1)
        session.commit()
        session.refresh(topic)
        return {"liked": False, "like_count": topic.like_count or 0}

    session.add(ForumTopicLike(topic_id=topic_id, user_id=user.id))
    topic.like_count = (topic.like_count or 0) + 1
    try:
        session.commit()
    except IntegrityError:
        # 并发下同一用户重复点赞：唯一约束兜底，当作"已是点赞态"
        session.rollback()
        topic = session.get(ForumTopic, topic_id)
        return {"liked": True, "like_count": (topic.like_count or 0) if topic else 0}
    session.refresh(topic)
    return {"liked": True, "like_count": topic.like_count or 0}


@router.post("/forum/topics/{topic_id}/favorite")
def toggle_favorite(
    topic_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """收藏 / 取消收藏（切换）。"""
    topic = session.get(ForumTopic, topic_id)
    if topic is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "帖子不存在"})

    existing = session.execute(
        select(ForumTopicFavorite).where(
            ForumTopicFavorite.topic_id == topic_id,
            ForumTopicFavorite.user_id == user.id,
        )
    ).scalar_one_or_none()

    if existing is not None:
        session.delete(existing)
        session.commit()
        return {"favorited": False}

    session.add(ForumTopicFavorite(topic_id=topic_id, user_id=user.id))
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        return {"favorited": True}
    return {"favorited": True}


@router.get("/forum/favorites")
def list_favorites(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """当前用户收藏的帖子（倒序，按收藏时间）。"""
    total = session.execute(
        select(func.count(ForumTopicFavorite.id)).where(
            ForumTopicFavorite.user_id == user.id
        )
    ).scalar_one()

    rows = session.execute(
        select(ForumTopic, User.account)
        .join(ForumTopicFavorite, ForumTopicFavorite.topic_id == ForumTopic.id)
        .join(User, ForumTopic.user_id == User.id)
        .where(ForumTopicFavorite.user_id == user.id)
        .order_by(ForumTopicFavorite.created_at.desc(), ForumTopicFavorite.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    return {
        "items": [_topic_item(t, account) for t, account in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


# ---------- R80 帖子内嵌图片 ----------


@router.post("/forum/images", status_code=201)
async def upload_forum_image(
    file: UploadFile = File(...),
    _: User = Depends(get_current_user),
) -> dict:
    """上传帖子内嵌图片（PNG/JPEG/WebP，≤5MB），返回可写进 Markdown 的公开 URL。

    图片不挂素材库、不写数据库行：帖子正文以 ``![](url)`` 引用，公开读走
    ``GET /api/forum-images/{key}``。三层校验与素材上传同构：MIME 白名单 +
    魔数一致 + 分块落盘（不整读内存）。
    """
    declared_ext = FORUM_IMAGE_TYPES.get(file.content_type or "")
    if declared_ext is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_type",
                "message": f"不支持的图片格式 {file.content_type}。可接受：PNG / JPEG / WebP",
            },
        )

    temp = temp_asset_path()
    max_bytes = MAX_FORUM_IMAGE_MB * 1024 * 1024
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
                            "code": "too_large",
                            "message": f"图片不能超过 {MAX_FORUM_IMAGE_MB}MB",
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
    return {"url": f"/api/forum-images/{key}"}


@forum_images_router.get("/{key}")
def get_forum_image(key: str) -> FileResponse:
    """公开读论坛图片。key 是 32 位 hex + 白名单扩展名，防路径穿越。"""
    if not _FORUM_IMAGE_KEY_RE.match(key):
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "图片不存在"})
    path = asset_path(key)
    if not path.is_file():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "图片不存在"})
    ext = key.rsplit(".", 1)[1]
    return FileResponse(path, media_type=_FORUM_IMAGE_MEDIA[ext])


# ---------- 管理端 ----------


@router.post("/admin/forum/categories", response_model=ForumCategoryOut, status_code=201)
def create_category(
    body: ForumCategoryIn,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> ForumCategoryOut:
    """新建版块。"""
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail={"code": "empty_field", "message": "版块名不能为空"})

    existing = session.execute(
        select(ForumCategory.id).where(ForumCategory.name == name)
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=409, detail={"code": "duplicate", "message": "版块名已存在"})

    cat = ForumCategory(name=name, description=body.description.strip(), sort_order=body.sort_order)
    session.add(cat)
    session.commit()
    session.refresh(cat)
    return ForumCategoryOut(
        id=cat.id,
        name=cat.name,
        description=cat.description,
        sort_order=cat.sort_order,
        created_at=_iso(cat.created_at),
    )


@router.delete("/admin/forum/categories/{category_id}")
def delete_category(
    category_id: uuid.UUID,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """删除版块，级联删除其下帖子与回复。"""
    cat = session.get(ForumCategory, category_id)
    if cat is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "版块不存在"})

    topic_ids = session.execute(
        select(ForumTopic.id).where(ForumTopic.category_id == category_id)
    ).scalars().all()
    if topic_ids:
        session.execute(delete(ForumPost).where(ForumPost.topic_id.in_(topic_ids)))
        session.execute(delete(ForumTopic).where(ForumTopic.category_id == category_id))
    session.delete(cat)
    session.commit()
    return {"ok": True}


@router.delete("/admin/forum/topics/{topic_id}")
def delete_topic(
    topic_id: uuid.UUID,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """删除帖子，级联删除其回复。"""
    topic = session.get(ForumTopic, topic_id)
    if topic is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "帖子不存在"})

    session.execute(delete(ForumPost).where(ForumPost.topic_id == topic_id))
    session.delete(topic)
    session.commit()
    return {"ok": True}


@router.delete("/admin/forum/posts/{post_id}")
def delete_post(
    post_id: uuid.UUID,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """删除单条回复，帖子回复数 -1。"""
    post = session.get(ForumPost, post_id)
    if post is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "回复不存在"})

    topic = session.get(ForumTopic, post.topic_id)
    session.delete(post)
    if topic is not None and (topic.reply_count or 0) > 0:
        topic.reply_count -= 1
    session.commit()
    return {"ok": True}
