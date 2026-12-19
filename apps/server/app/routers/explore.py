"""广场：聚合已分享（share_token 非空）的项目，支持排序/搜索/分页。

只列「已分享」的项目——没开分享的项目是私有的，不上广场。计数与封面都用
关联子查询内联在一条 SQL 里，SQL 条数固定（与项目数量无关），避免 N+1。
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import (
    Canvas,
    CanvasNode,
    Project,
    ProjectComment,
    ProjectFavorite,
    ProjectLike,
    User,
)
from ..schemas import ExploreItem, ExplorePage

router = APIRouter(prefix="/api/explore", tags=["explore"])

MAX_Q = 60
MAX_PAGE_SIZE = 48


def _iso(value) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


@router.get("", response_model=ExplorePage)
def list_explore(
    q: str | None = Query(None, description="项目名字面子串（<=60 字）"),
    sort: str = Query("hot", description="hot | latest"),
    page: int = Query(1),
    page_size: int = Query(24),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ExplorePage:
    if q is not None and len(q) > MAX_Q:
        raise HTTPException(
            status_code=422, detail={"code": "invalid_q", "message": f"q 最多 {MAX_Q} 个字符"}
        )
    if sort not in ("hot", "latest"):
        raise HTTPException(
            status_code=422, detail={"code": "invalid_sort", "message": "sort 只能是 hot 或 latest"}
        )
    if page < 1:
        raise HTTPException(
            status_code=422, detail={"code": "invalid_page", "message": "page 必须大于等于 1"}
        )
    if not 1 <= page_size <= MAX_PAGE_SIZE:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_page_size", "message": f"page_size 必须在 1..{MAX_PAGE_SIZE} 之间"},
        )

    like_count = (
        select(func.count())
        .select_from(ProjectLike)
        .where(ProjectLike.project_id == Project.id)
        .correlate(Project)
        .scalar_subquery()
    )
    favorite_count = (
        select(func.count())
        .select_from(ProjectFavorite)
        .where(ProjectFavorite.project_id == Project.id)
        .correlate(Project)
        .scalar_subquery()
    )
    comment_count = (
        select(func.count())
        .select_from(ProjectComment)
        .where(ProjectComment.project_id == Project.id)
        .correlate(Project)
        .scalar_subquery()
    )
    cover_asset_id = (
        select(CanvasNode.asset_id)
        .join(Canvas, Canvas.id == CanvasNode.canvas_id)
        .where(
            Canvas.project_id == Project.id,
            Canvas.deleted_at.is_(None),
            CanvasNode.asset_id.is_not(None),
            CanvasNode.kind == "image",
        )
        .order_by(Canvas.created_at, CanvasNode.id)
        .limit(1)
        .correlate(Project)
        .scalar_subquery()
    )

    filters = [Project.share_token.is_not(None), Project.deleted_at.is_(None)]
    if q:
        filters.append(Project.name.ilike(f"%{q}%"))

    total = session.scalar(select(func.count()).select_from(Project).where(*filters)) or 0

    base = (
        select(
            Project.id,
            Project.owner_id,
            Project.name,
            Project.share_token,
            Project.created_at,
            like_count.label("like_count"),
            favorite_count.label("favorite_count"),
            comment_count.label("comment_count"),
            cover_asset_id.label("cover_asset_id"),
        )
        .where(*filters)
    )
    if sort == "hot":
        base = base.order_by(
            (like_count + favorite_count).desc(), Project.created_at.desc(), Project.id
        )
    else:
        base = base.order_by(Project.created_at.desc(), Project.id)

    rows = session.execute(
        base.offset((page - 1) * page_size).limit(page_size)
    ).all()

    accounts: dict = {}
    if rows:
        owner_ids = {row.owner_id for row in rows}
        accounts = {
            u.id: u.account for u in session.scalars(select(User).where(User.id.in_(owner_ids)))
        }

    items = [
        ExploreItem(
            share_token=row.share_token,
            project_name=row.name,
            author=accounts.get(row.owner_id, "未知作者"),
            cover_asset_id=row.cover_asset_id,
            like_count=row.like_count or 0,
            favorite_count=row.favorite_count or 0,
            comment_count=row.comment_count or 0,
            created_at=_iso(row.created_at),
        )
        for row in rows
    ]

    return ExplorePage(items=items, total=total, page=page, page_size=page_size)
