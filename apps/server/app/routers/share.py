"""项目分享的公开只读端点（无鉴权）。

分享的意义是给非登录用户看，所以这两个端点都不要求登录。token 用
``secrets.token_urlsafe(24)`` 生成、不可枚举；公开素材读取校验 asset 确实属于
token 指向的项目，不属于则 404（不泄露存在性）。
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import (
    Asset,
    Canvas,
    CanvasNode,
    Project,
    ProjectComment,
    ProjectCollaborator,
    ProjectFavorite,
    ProjectLike,
    User,
)
from ..result_versions import project_result_asset_ids
from ..schemas import (
    CommentIn,
    CommentOut,
    FavoriteOut,
    LikeOut,
    ShareCanvas,
    ShareItem,
    ShareMeOut,
    ShareProjectOut,
)
from ..storage import asset_path

router = APIRouter(prefix="/api/share", tags=["share"])


def _project_by_token(session: Session, token: str) -> Project:
    project = session.scalar(
        select(Project).where(Project.share_token == token, Project.deleted_at.is_(None))
    )
    if project is None:
        raise HTTPException(
            status_code=404, detail={"code": "not_found", "message": "分享不存在或已失效"}
        )
    return project


@router.get("/{token}", response_model=ShareProjectOut)
def get_shared_project(token: str, session: Session = Depends(get_session)) -> ShareProjectOut:
    """只读查看分享的项目：项目名 + 各集有产物的节点。"""
    project = _project_by_token(session, token)
    canvases: list[ShareCanvas] = []
    for canvas in session.scalars(
        select(Canvas)
        .where(Canvas.project_id == project.id, Canvas.deleted_at.is_(None))
        .order_by(Canvas.created_at)
    ):
        nodes = session.scalars(
            select(CanvasNode)
            .where(CanvasNode.canvas_id == canvas.id, CanvasNode.asset_id.is_not(None))
            .order_by(CanvasNode.id)
        ).all()
        items = [
            ShareItem(node_id=n.id, kind=n.kind, title=n.title, asset_id=n.asset_id)
            for n in nodes
        ]
        canvases.append(ShareCanvas(canvas_id=canvas.id, name=canvas.name, items=items))
    like_count = session.scalar(
        select(func.count()).select_from(ProjectLike).where(ProjectLike.project_id == project.id)
    ) or 0
    favorite_count = session.scalar(
        select(func.count()).select_from(ProjectFavorite).where(ProjectFavorite.project_id == project.id)
    ) or 0
    comment_count = session.scalar(
        select(func.count()).select_from(ProjectComment).where(ProjectComment.project_id == project.id)
    ) or 0
    return ShareProjectOut(
        project_id=project.id,
        project_name=project.name,
        canvases=canvases,
        like_count=like_count,
        favorite_count=favorite_count,
        comment_count=comment_count,
    )


@router.get("/{token}/assets/{asset_id}")
def get_shared_asset(
    token: str, asset_id: uuid.UUID, session: Session = Depends(get_session)
) -> FileResponse:
    """公开读取分享项目的素材，校验 asset 属于该项目。"""
    project = _project_by_token(session, token)
    asset = session.get(Asset, asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材不存在"})
    is_project_member = asset.owner_id == project.owner_id or session.scalar(
        select(ProjectCollaborator.id).where(
            ProjectCollaborator.project_id == project.id,
            ProjectCollaborator.user_id == asset.owner_id,
        )
    ) is not None
    if not is_project_member or asset_id not in project_result_asset_ids(
        session, project.id, live_only=True
    ):
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材不存在"})
    path = asset_path(asset.storage_key)
    if not path.exists():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材文件已丢失"})
    return FileResponse(path, media_type=asset.mime)


def _iso(value) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


@router.get("/{token}/comments", response_model=list[CommentOut])
def list_comments(token: str, session: Session = Depends(get_session)) -> list[CommentOut]:
    """公开读评论：扁平列表（含 parent_id），created_at 升序。"""
    project = _project_by_token(session, token)
    comments = list(
        session.scalars(
            select(ProjectComment)
            .where(ProjectComment.project_id == project.id)
            .order_by(ProjectComment.created_at, ProjectComment.id)
        )
    )
    accounts: dict[uuid.UUID, str] = {}
    if comments:
        accounts = {
            u.id: u.account
            for u in session.scalars(
                select(User).where(User.id.in_({c.user_id for c in comments}))
            )
        }
    return [
        CommentOut(
            id=c.id,
            author=accounts.get(c.user_id, "未知"),
            content=c.content,
            parent_id=c.parent_id,
            created_at=_iso(c.created_at),
        )
        for c in comments
    ]


@router.post("/{token}/comments", response_model=CommentOut)
def post_comment(
    token: str,
    body: CommentIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CommentOut:
    """发表评论（登录）。parent_id 非空时校验其存在且属于同一项目。"""
    project = _project_by_token(session, token)
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail={"code": "invalid_content", "message": "评论内容不能为空"})
    parent_id = body.parent_id
    if parent_id is not None:
        parent = session.get(ProjectComment, parent_id)
        if parent is None or parent.project_id != project.id:
            raise HTTPException(status_code=400, detail={"code": "invalid_parent", "message": "回复的评论不存在"})
    comment = ProjectComment(
        project_id=project.id, user_id=user.id, content=content[:500], parent_id=parent_id
    )
    session.add(comment)
    session.commit()
    session.refresh(comment)
    return CommentOut(
        id=comment.id,
        author=user.account,
        content=comment.content,
        parent_id=comment.parent_id,
        created_at=_iso(comment.created_at),
    )


@router.post("/{token}/like", response_model=LikeOut)
def toggle_like(
    token: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> LikeOut:
    """点赞 toggle（登录）。"""
    project = _project_by_token(session, token)
    existing = session.scalar(
        select(ProjectLike).where(
            ProjectLike.project_id == project.id, ProjectLike.user_id == user.id
        )
    )
    if existing is None:
        session.add(ProjectLike(project_id=project.id, user_id=user.id))
        liked = True
    else:
        session.delete(existing)
        liked = False
    session.commit()
    like_count = session.scalar(
        select(func.count()).select_from(ProjectLike).where(ProjectLike.project_id == project.id)
    ) or 0
    return LikeOut(liked=liked, like_count=like_count)


@router.post("/{token}/favorite", response_model=FavoriteOut)
def toggle_favorite(
    token: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> FavoriteOut:
    """收藏 toggle（登录）。"""
    project = _project_by_token(session, token)
    existing = session.scalar(
        select(ProjectFavorite).where(
            ProjectFavorite.project_id == project.id, ProjectFavorite.user_id == user.id
        )
    )
    if existing is None:
        session.add(ProjectFavorite(project_id=project.id, user_id=user.id))
        favorited = True
    else:
        session.delete(existing)
        favorited = False
    session.commit()
    favorite_count = session.scalar(
        select(func.count()).select_from(ProjectFavorite).where(ProjectFavorite.project_id == project.id)
    ) or 0
    return FavoriteOut(favorited=favorited, favorite_count=favorite_count)


@router.get("/{token}/me", response_model=ShareMeOut)
def share_me(
    token: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ShareMeOut:
    """当前用户对该项目的互动状态（登录）。"""
    project = _project_by_token(session, token)
    liked = session.scalar(
        select(ProjectLike.id).where(
            ProjectLike.project_id == project.id, ProjectLike.user_id == user.id
        )
    ) is not None
    favorited = session.scalar(
        select(ProjectFavorite.id).where(
            ProjectFavorite.project_id == project.id, ProjectFavorite.user_id == user.id
        )
    ) is not None
    return ShareMeOut(liked=liked, favorited=favorited)
