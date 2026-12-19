"""作者侧「把这张画布发布为案例」（契约 ``docs/specs/2026-12-02-case-publish.md`` §3.1）。

三条接口，全部要登录，且只看得到自己的东西：

- ``POST   /api/cases/submissions``      发布 / 覆盖（同一画布再次发布回到 ``pending``）
- ``GET    /api/cases/submissions/mine`` 我的发布（含状态与驳回理由）
- ``DELETE /api/cases/submissions/{id}`` 撤回（仅本人；已上架的也能撤回）

设计要点：

1. **发布是快照，不是视图。** 工作流在发布那一刻抽出来存进 ``workflow_json``，
   之后再改画布不会改动已提交的内容——否则运营审核过的和用户最后看到的
   会是两份不同的东西。
2. **再次发布是覆盖。** 唯一键 ``(owner_id, project_id, canvas_id)``，覆盖时
   一律回到 ``pending``、清掉上次的驳回理由与审核人：改过的流程必须重审。
3. **错误码就是契约里的那几个**（客户端 ``publish-case`` 的 ``CODE_HINTS`` 逐条对应），
   所以请求体不用 pydantic 的严格类型——pydantic 的英文校验文案会盖掉中文错误码。
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import case_publish
from ..case_workflow import WorkflowError, extract_workflow
from ..db import get_session
from ..models import Asset, Canvas, CanvasEdge, CanvasNode, CaseSubmission, Project, User
from .auth import get_current_user

router = APIRouter(prefix="/api/cases/submissions", tags=["cases"])


class SubmissionIn(BaseModel):
    """发布请求体。

    字段类型故意放宽成 ``Any``：范围/类型校验在下面手写，好处是**错误码与中文文案
    由我们定**（``invalid_title`` 等），而不是 pydantic 的英文 422 列表。
    客户端按 code 分支给"怎么改"的话术，键名一旦变成 pydantic 的就不认识了。
    """

    project_id: Any = None
    canvas_id: Any = None
    title: Any = None
    description: Any = None
    tags: Any = None
    cover_asset_id: Any = None


class SubmissionOut(BaseModel):
    """作者侧一行提交（客户端 ``CaseSubmission`` 的超集）。"""

    id: str
    project_id: str
    canvas_id: str
    title: str
    description: str
    tags: list[str]
    cover_asset_id: str | None = None
    node_count: int
    status: str
    reject_reason: str = ""
    created_at: str
    updated_at: str
    reviewed_at: str | None = None
    reviewed_by: str | None = None
    workflow: dict[str, Any] | None = None


class SubmissionListOut(BaseModel):
    items: list[SubmissionOut]


def _invalid(code: str, message: str) -> HTTPException:
    """422：``{"code","message"}``，中文文案（与案例库/技能库同一套写法）。"""
    return HTTPException(status_code=422, detail={"code": code, "message": message})


def _not_found(message: str = "找不到这张画布：它可能已被删除，或者不属于当前账号") -> HTTPException:
    return HTTPException(status_code=404, detail={"code": "not_found", "message": message})


def _as_uuid(raw: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw))
    except (TypeError, ValueError, AttributeError):
        return None


def _view(row: CaseSubmission) -> SubmissionOut:
    payload = case_publish.submission_view(row)
    return SubmissionOut(
        id=payload["id"],
        project_id=payload["project_id"],
        canvas_id=payload["canvas_id"],
        title=payload["title"],
        description=payload["description"],
        tags=payload["tags"],
        cover_asset_id=payload["cover_asset_id"],
        node_count=payload["node_count"],
        status=payload["status"],
        reject_reason=payload["reject_reason"],
        created_at=payload["created_at"],
        updated_at=payload["updated_at"],
        reviewed_at=payload["reviewed_at"],
        reviewed_by=payload["reviewer_id"],
        workflow=payload["workflow"],
    )


def _clean_tags(raw: Any) -> list[str]:
    """标签：必须是 1–5 个**案例库里已有**的标签（去重保序）。"""
    if not isinstance(raw, list):
        raise _invalid("invalid_tags", "标签必须是数组")
    tags: list[str] = []
    for tag in raw:
        if not isinstance(tag, str):
            raise _invalid("invalid_tags", "标签必须是字符串")
        name = tag.strip()
        if name and name not in tags:
            tags.append(name)
    if not case_publish.TAGS_MIN <= len(tags) <= case_publish.TAGS_MAX:
        raise _invalid(
            "invalid_tags",
            f"标签要 {case_publish.TAGS_MIN}–{case_publish.TAGS_MAX} 个，"
            "取值必须来自案例库里已有的标签",
        )
    known = case_publish.tag_labels()
    unknown = [tag for tag in tags if tag not in known]
    if unknown:
        raise _invalid("invalid_tags", f"未知标签：{'、'.join(unknown)}；请从案例库标签里选")
    return tags


@router.post("", response_model=SubmissionOut, status_code=201)
def publish_case(
    body: SubmissionIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> SubmissionOut:
    """把一张画布发布为案例（再次发布 = 覆盖，并回到 ``pending``）。"""
    project_id = _as_uuid(body.project_id)
    project = session.get(Project, project_id) if project_id else None
    if project is None or project.deleted_at is not None or project.owner_id != user.id:
        raise _not_found()

    canvas_id = _as_uuid(body.canvas_id)
    canvas = session.get(Canvas, canvas_id) if canvas_id else None
    if canvas is None or canvas.deleted_at is not None or canvas.project_id != project.id:
        raise _not_found()

    title = str(body.title or "").strip()
    if not case_publish.TITLE_MIN <= len(title) <= case_publish.TITLE_MAX:
        raise _invalid(
            "invalid_title",
            f"标题要 {case_publish.TITLE_MIN}–{case_publish.TITLE_MAX} 个字（去掉首尾空白）",
        )
    description = str(body.description or "").strip()
    if len(description) > case_publish.DESCRIPTION_MAX:
        raise _invalid(
            "invalid_description",
            f"简介最多 {case_publish.DESCRIPTION_MAX} 个字",
        )
    tags = _clean_tags(body.tags)

    cover_asset_id = None
    if body.cover_asset_id not in (None, ""):
        parsed = _as_uuid(body.cover_asset_id)
        asset = session.get(Asset, parsed) if parsed else None
        if asset is None or asset.owner_id != user.id or asset.kind != "image":
            raise _invalid(
                "invalid_cover",
                "封面不合格：封面必须是自己的图片素材，请先生成或上传一张图",
            )
        cover_asset_id = asset.id

    nodes = list(
        session.scalars(
            select(CanvasNode).where(CanvasNode.canvas_id == canvas.id)
        ).all()
    )
    edges = list(
        session.scalars(
            select(CanvasEdge).where(CanvasEdge.canvas_id == canvas.id)
        ).all()
    )
    try:
        workflow = extract_workflow(nodes, edges)
    except WorkflowError as error:
        raise _invalid(error.code, error.message) from error

    if cover_asset_id is None:
        # 没显式选封面：用画布上第一张图的产物（与案例库条目同一把尺子）
        products = case_publish.canvas_products(session, [str(canvas.id)]).get(
            str(canvas.id), {}
        )
        fallback = products.get("image")
        cover_asset_id = uuid.UUID(fallback) if fallback else None

    row = session.scalar(
        select(CaseSubmission).where(
            CaseSubmission.owner_id == user.id,
            CaseSubmission.project_id == project.id,
            CaseSubmission.canvas_id == str(canvas.id),
        )
    )
    now = case_publish.utcnow()
    if row is None:
        row = CaseSubmission(
            owner_id=user.id,
            project_id=project.id,
            canvas_id=str(canvas.id),
            created_at=now,
        )
        session.add(row)
    row.title = title
    row.description = description
    row.tags_json = json.dumps(tags, ensure_ascii=False)
    row.cover_asset_id = cover_asset_id
    row.workflow_json = json.dumps(workflow, ensure_ascii=False)
    row.node_count = len(workflow["nodes"])
    # 覆盖发布一律回到待审：改过的流程运营没见过，不能沿用上次的通过
    row.status = case_publish.STATUS_PENDING
    row.reject_reason = ""
    row.reviewed_at = None
    row.reviewer_id = None
    row.updated_at = now
    session.commit()
    session.refresh(row)
    return _view(row)


@router.get("/mine", response_model=SubmissionListOut)
def my_submissions(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> SubmissionListOut:
    """我的发布：最近改过的在前（作者看的是"我这条现在什么状态"）。"""
    rows = session.scalars(
        select(CaseSubmission)
        .where(CaseSubmission.owner_id == user.id)
        .order_by(CaseSubmission.updated_at.desc(), CaseSubmission.created_at.desc())
    ).all()
    return SubmissionListOut(items=[_view(row) for row in rows])


@router.delete("/{submission_id}", status_code=204)
def withdraw_submission(
    submission_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Response:
    """撤回自己的发布（已上架的也能撤回；撤回后立刻从案例库消失）。

    别人的提交一律 404 而不是 403：连"存在这么一条"都不告诉对方。
    """
    parsed = _as_uuid(submission_id)
    row = session.get(CaseSubmission, parsed) if parsed else None
    if row is None or row.owner_id != user.id:
        raise _not_found("找不到这条发布：它可能已被撤回，或者不属于当前账号")
    session.delete(row)
    session.commit()
    return Response(status_code=204)
