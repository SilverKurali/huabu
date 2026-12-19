"""回收站：软删项目/画布的列表与恢复。

删除已是软删（``deleted_at``），这里只做两件事：列出软删对象、清空 ``deleted_at``
恢复。历史任务/账本/素材/分组删除时一行未动，恢复后数据完整。
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Canvas, Project, User
from ..schemas import RecycleCanvas, RecycleListOut, RecycleProject

router = APIRouter(prefix="/api/recycle", tags=["recycle"])


def _iso(value) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _not_found(message: str) -> HTTPException:
    return HTTPException(status_code=404, detail={"code": "not_found", "message": message})


@router.get("", response_model=RecycleListOut)
def list_recycle(
    user: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> RecycleListOut:
    """回收站列表：软删项目 + 独立软删画布（项目还活着）。"""
    proj_stmt = (
        select(Project).where(Project.deleted_at.is_not(None)).order_by(Project.deleted_at.desc())
    )
    if user.role != "admin":
        proj_stmt = proj_stmt.where(Project.owner_id == user.id)
    projects = [
        RecycleProject(id=p.id, name=p.name, deleted_at=_iso(p.deleted_at))
        for p in session.scalars(proj_stmt)
    ]

    canvas_stmt = (
        select(Canvas)
        .join(Project, Project.id == Canvas.project_id)
        .where(Canvas.deleted_at.is_not(None), Project.deleted_at.is_(None))
        .order_by(Canvas.deleted_at.desc())
    )
    if user.role != "admin":
        canvas_stmt = canvas_stmt.where(Project.owner_id == user.id)
    canvases = [
        RecycleCanvas(
            id=c.id, name=c.name, project_id=c.project_id, deleted_at=_iso(c.deleted_at)
        )
        for c in session.scalars(canvas_stmt)
    ]

    return RecycleListOut(projects=projects, canvases=canvases)


@router.post("/projects/{project_id}/restore", status_code=204)
def restore_project(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """恢复项目：清空项目 + 旗下所有软删画布的 deleted_at。"""
    project = session.get(Project, project_id)
    if project is None or (project.owner_id != user.id and user.role != "admin"):
        raise _not_found("项目不存在")
    if project.deleted_at is None:
        raise HTTPException(status_code=400, detail={"code": "not_deleted", "message": "项目不在回收站"})

    project.deleted_at = None
    session.execute(
        update(Canvas)
        .where(Canvas.project_id == project.id, Canvas.deleted_at.is_not(None))
        .values(deleted_at=None),
        execution_options={"synchronize_session": False},
    )
    session.commit()


@router.post("/canvases/{canvas_id}/restore", status_code=204)
def restore_canvas(
    canvas_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """恢复画布：清空 deleted_at；所属项目必须未软删。"""
    canvas = session.get(Canvas, canvas_id)
    if canvas is None:
        raise _not_found("画布不存在")
    project = session.get(Project, canvas.project_id)
    if project is None or (project.owner_id != user.id and user.role != "admin"):
        raise _not_found("画布不存在")
    if canvas.deleted_at is None:
        raise HTTPException(status_code=400, detail={"code": "not_deleted", "message": "画布不在回收站"})
    if project.deleted_at is not None:
        raise HTTPException(
            status_code=400,
            detail={"code": "restore_project_first", "message": "所属项目也在回收站，请先恢复项目"},
        )
    canvas.deleted_at = None
    session.commit()
