"""模板市场：发布画布项目为模板、浏览、复制、点赞。

对标 LibTV 的 project publish / template 语义，但按契约 §0 做成**快照式**：
模板存发布那一刻的完整快照，复制时从快照还原，不引用源项目。源项目后续
改动、软删都不影响已发布模板；素材（``asset_id``）原样保留为共享引用。

登录：所有端点要求登录（与技能库/案例库一致，目录不做匿名接口）。
"""

import json
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Project, ProjectTemplate, TemplateLike, User
from ..project_clone import clone_project, node_params, snapshot_project
from ..schemas import (
    TemplateCopyOut,
    TemplateDetail,
    TemplateIn,
    TemplateLikeOut,
    TemplatePage,
    TemplateSummary,
)

router = APIRouter(prefix="/api/templates", tags=["templates"])

MAX_Q = 60
MAX_PAGE_SIZE = 48


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str:
    """与 ``task_history._iso`` 同一约定：naive 当 UTC，输出带 ``+00:00`` 的 ISO。"""
    if value is None:
        return ""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _gone() -> HTTPException:
    """模板不存在 / 已软删：一律 404（软删后的模板对非主人不该变成存在性探针）。"""
    return HTTPException(status_code=404, detail={"code": "not_found", "message": "模板不存在"})


def _invalid(code: str, message: str) -> HTTPException:
    """参数校验失败统一 422（与技能库/案例库同一套语义与中文文案）。"""
    return HTTPException(status_code=422, detail={"code": code, "message": message})


def _get_template(session: Session, template_id: uuid.UUID) -> ProjectTemplate:
    """模板存在且未软删，否则 404。读路径（详情/复制/点赞）只做存在性检查。"""
    template = session.get(ProjectTemplate, template_id)
    if template is None or template.deleted_at is not None:
        raise _gone()
    return template


def _owned_template(session: Session, user: User, template_id: uuid.UUID) -> ProjectTemplate:
    """取消发布（删除）专用：额外要求 owner 或 admin。"""
    template = _get_template(session, template_id)
    if template.owner_id != user.id and user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "无权操作该模板"}
        )
    return template


def _owned_project(session: Session, user: User, project_id: uuid.UUID) -> Project:
    """发布专用：项目必须存在、未软删，且属于当前用户（admin 例外）。"""
    project = session.get(Project, project_id)
    if project is None or project.deleted_at is not None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "项目不存在"})
    if project.owner_id != user.id and user.role != "admin":
        raise HTTPException(
            status_code=403, detail={"code": "forbidden", "message": "无权发布该项目"}
        )
    return project


def _first_image_asset(snapshot: dict) -> uuid.UUID | None:
    """封面兜底：快照里第一个有产物的图片节点。"""
    for canvas in snapshot.get("canvases", []):
        for node in canvas.get("nodes", []):
            if node.get("kind") == "image" and node.get("asset_id"):
                return uuid.UUID(node["asset_id"])
    return None


def _summary(template: ProjectTemplate, author: str) -> TemplateSummary:
    return TemplateSummary(
        id=template.id,
        name=template.name,
        description=template.description,
        cover_asset_id=template.cover_asset_id,
        author=author,
        like_count=template.like_count,
        copy_count=template.copy_count,
        published_at=_iso(template.published_at),
        canvas_count=template.canvas_count,
    )


def _detail(template: ProjectTemplate, author: str, liked: bool) -> TemplateDetail:
    summary = _summary(template, author)
    return TemplateDetail(
        **summary.model_dump(),
        owner_id=template.owner_id,
        liked=liked,
    )


@router.post("", response_model=TemplateDetail)
def publish_template(
    body: TemplateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TemplateDetail:
    """发布 / 更新模板：同一项目再次发布 = 覆盖快照与元数据。"""
    project = _owned_project(session, user, body.project_id)
    name = body.name.strip()
    if not name:
        raise HTTPException(
            status_code=400, detail={"code": "invalid_name", "message": "模板名不能为空"}
        )

    snapshot = snapshot_project(session, project)
    cover_asset_id = body.cover_asset_id
    if cover_asset_id is None:
        cover_asset_id = _first_image_asset(snapshot)

    existing = session.scalar(
        select(ProjectTemplate).where(
            ProjectTemplate.source_project_id == project.id,
            ProjectTemplate.deleted_at.is_(None),
        )
    )
    now = _now()
    if existing is None:
        template = ProjectTemplate(
            owner_id=user.id,
            source_project_id=project.id,
            name=name[:64],
            description=body.description[:200],
            cover_asset_id=cover_asset_id,
            snapshot_json=json.dumps(snapshot, ensure_ascii=False),
            canvas_count=len(snapshot["canvases"]),
            published_at=now,
        )
        session.add(template)
        created = True
    else:
        template = existing
        template.name = name[:64]
        template.description = body.description[:200]
        template.cover_asset_id = cover_asset_id
        template.snapshot_json = json.dumps(snapshot, ensure_ascii=False)
        template.canvas_count = len(snapshot["canvases"])
        template.published_at = now
        created = False

    session.commit()
    session.refresh(template)
    # 自己发布的模板，liked 恒为 False（发布者不给自己点赞）
    return _detail(template, user.account, liked=False)


@router.get("", response_model=TemplatePage)
def list_templates(
    q: str | None = Query(None, description="名称/描述的字面子串（<=60 字）"),
    page: int = Query(1, description="页码，从 1 开始"),
    page_size: int = Query(20, description="每页条数 1..48"),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TemplatePage:
    """市场列表一页（只返回未软删模板）。"""
    if q is not None and len(q) > MAX_Q:
        raise _invalid("invalid_q", f"q 最多 {MAX_Q} 个字符")
    if page < 1:
        raise _invalid("invalid_page", "page 必须大于等于 1")
    if not 1 <= page_size <= MAX_PAGE_SIZE:
        raise _invalid("invalid_page_size", f"page_size 必须在 1..{MAX_PAGE_SIZE} 之间")

    filters = [ProjectTemplate.deleted_at.is_(None)]
    if q:
        pattern = f"%{q}%"
        filters.append(
            ProjectTemplate.name.ilike(pattern) | ProjectTemplate.description.ilike(pattern)
        )

    total = session.scalar(
        select(func.count()).select_from(ProjectTemplate).where(*filters)
    ) or 0

    rows = list(
        session.scalars(
            select(ProjectTemplate)
            .where(*filters)
            .order_by(
                ProjectTemplate.copy_count.desc(),
                ProjectTemplate.like_count.desc(),
                ProjectTemplate.published_at.desc(),
                ProjectTemplate.id.asc(),
            )
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    )

    # 发布者账号批量查一次，避免逐模板 N+1
    accounts: dict[uuid.UUID, str] = {}
    if rows:
        owner_ids = {t.owner_id for t in rows}
        accounts = {
            u.id: u.account
            for u in session.scalars(select(User).where(User.id.in_(owner_ids)))
        }

    return TemplatePage(
        items=[
            _summary(t, accounts.get(t.owner_id, "未知作者"))
            for t in rows
        ],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/{template_id}", response_model=TemplateDetail)
def get_template(
    template_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TemplateDetail:
    template = _get_template(session, template_id)
    author = session.scalar(select(User.account).where(User.id == template.owner_id)) or "未知作者"
    liked = (
        session.scalar(
            select(TemplateLike).where(
                TemplateLike.owner_id == user.id,
                TemplateLike.template_id == template.id,
            )
        )
        is not None
    )
    return _detail(template, author, liked)


@router.post("/{template_id}/copy", response_model=TemplateCopyOut)
def copy_template(
    template_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TemplateCopyOut:
    """复制模板到我的工作区：从快照还原一个全新项目。"""
    template = _get_template(session, template_id)
    snapshot = json.loads(template.snapshot_json or "{}")
    project, first_canvas_id = clone_project(session, snapshot, user.id, template.name)
    template.copy_count = template.copy_count + 1
    session.commit()
    session.refresh(project)
    return TemplateCopyOut(project_id=project.id, canvas_id=first_canvas_id)


@router.post("/{template_id}/like", response_model=TemplateLikeOut)
def like_template(
    template_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TemplateLikeOut:
    """点赞 toggle：已赞则取消，未赞则点赞。一人一赞。"""
    template = _get_template(session, template_id)
    existing = session.scalar(
        select(TemplateLike).where(
            TemplateLike.owner_id == user.id,
            TemplateLike.template_id == template.id,
        )
    )
    if existing is None:
        session.add(TemplateLike(owner_id=user.id, template_id=template.id))
        template.like_count = template.like_count + 1
        liked = True
    else:
        session.delete(existing)
        template.like_count = max(0, template.like_count - 1)
        liked = False
    session.commit()
    session.refresh(template)
    return TemplateLikeOut(liked=liked, like_count=template.like_count)


@router.delete("/{template_id}", status_code=204)
def delete_template(
    template_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """取消发布：软删模板，点赞行与快照不动。"""
    template = _owned_template(session, user, template_id)
    template.deleted_at = _now()
    session.commit()
