"""项目总览（多集进度看板）—— 只读聚合。

为什么单独一个 router：数据模型只有 Project ──< Canvas 两层，项目卡片上只有名字，
而短剧是按"集"交付的（画布名就是集名），"这个项目有几集、第 3 集做到哪"必须
一次请求答完。逐张画布去拉整图会退化成 N 次全量 JSON（每张画布几千个节点），
所以这里固定 4 条查询：项目归属 → 画布列表 → 节点按 kind 分组计数 → 分组计数，
总条数与画布数量无关（契约 §2 第 6 条）。

只读：不写任何表、不写审计、不 commit（契约 §2 第 7 条）。
"""

import json
import uuid
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Canvas, CanvasGroup, CanvasNode, Project, User

router = APIRouter(prefix="/api", tags=["overview"])


class CanvasOverviewOut(BaseModel):
    """一集（= 一张画布）的概览行。"""

    id: uuid.UUID
    name: str
    created_at: datetime
    #: 乐观锁版本号，客户端据此判断"这一集刚被别处改过"
    version: int
    nodes: int
    images: int
    videos: int
    audios: int
    #: ``asset_id IS NOT NULL`` 的节点数。**不是**"做完了"：中间节点也可能有产物，
    #: 所以界面文案只能是"产物 12/24"，不能渲染成百分比进度（契约 §3.1）。
    done: int
    groups: int


class OverviewTotalsOut(BaseModel):
    """整个项目的横向合计，只给顶部一行"共 N 集 · M 个节点 · K 个产物"用。"""

    canvases: int
    nodes: int
    done: int


class ProjectOverviewOut(BaseModel):
    project_id: uuid.UUID
    name: str
    canvases: list[CanvasOverviewOut]
    totals: OverviewTotalsOut


def _project_not_found() -> HTTPException:
    """项目不存在 / 已软删 / 不属于当前用户：对外是同一个 404。"""
    return HTTPException(status_code=404, detail={"code": "not_found", "message": "项目不存在"})


def _overview_project(session: Session, user: User, project_id: uuid.UUID) -> Project:
    """按既有归属语义（``owner_id`` 或管理员）取项目，但**失败一律 404**。

    与 ``canvas._owned_project`` 的判定条件同源，却刻意不用它的 403：
    总览是给项目卡片做看板的，403 等于回答"这个 id 存在，只是不是你的"，
    把状态码差异变成存在性探针。契约 §2 第 1 条要求 404。
    """
    project = session.get(Project, project_id)
    if project is None or project.deleted_at is not None:
        raise _project_not_found()
    if project.owner_id != user.id and user.role != "admin":
        raise _project_not_found()
    return project


def _node_counts(session: Session, canvas_ids: list[uuid.UUID]) -> dict[uuid.UUID, dict[str, int]]:
    """一次 GROUP BY 拿齐每张画布的 nodes / images / videos / audios / done。

    五个计数用同一条聚合做条件求和（``sum(case when ...)``）：拆成 5 条 SQL 或
    按画布循环都会把开销乘以画布数，而这里只扫一遍 ``canvas_nodes`` 的
    ``canvas_id`` 索引。空列表直接返回，省掉 ``IN ()`` 的无效往返。
    """
    if not canvas_ids:
        return {}
    stmt = (
        select(
            CanvasNode.canvas_id,
            func.count().label("nodes"),
            func.sum(case((CanvasNode.kind == "image", 1), else_=0)).label("images"),
            func.sum(case((CanvasNode.kind == "video", 1), else_=0)).label("videos"),
            func.sum(case((CanvasNode.kind == "audio", 1), else_=0)).label("audios"),
            func.sum(case((CanvasNode.asset_id.is_not(None), 1), else_=0)).label("done"),
        )
        .where(CanvasNode.canvas_id.in_(canvas_ids))
        .group_by(CanvasNode.canvas_id)
    )
    counts: dict[uuid.UUID, dict[str, int]] = {}
    for row in session.execute(stmt):
        counts[row.canvas_id] = {
            "nodes": int(row.nodes or 0),
            "images": int(row.images or 0),
            "videos": int(row.videos or 0),
            "audios": int(row.audios or 0),
            "done": int(row.done or 0),
        }
    return counts


def _group_counts(session: Session, canvas_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """每张画布的分组数（一条聚合，不逐画布查）。

    ``groups`` 只是"框选出来的分组数"，**不是镜头数**：真正的镜头要读节点关系图
    并复用 ``deriveRows``，那等于把整图拉进内存（契约 §5 明确不做）。
    """
    if not canvas_ids:
        return {}
    stmt = (
        select(CanvasGroup.canvas_id, func.count())
        .where(CanvasGroup.canvas_id.in_(canvas_ids))
        .group_by(CanvasGroup.canvas_id)
    )
    return {row[0]: int(row[1] or 0) for row in session.execute(stmt)}


@router.get("/projects/{project_id}/overview", response_model=ProjectOverviewOut)
def project_overview(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ProjectOverviewOut:
    """一个项目下每张画布的规模与产物体量（只读，4 条固定查询）。"""
    project = _overview_project(session, user, project_id)
    canvases = list(
        session.scalars(
            select(Canvas)
            .where(Canvas.project_id == project.id, Canvas.deleted_at.is_(None))
            # 与 ``list_canvases`` 同一排序：同一份数据两次返回顺序必须一致
            .order_by(Canvas.created_at)
        )
    )
    canvas_ids = [canvas.id for canvas in canvases]
    node_counts = _node_counts(session, canvas_ids)
    group_counts = _group_counts(session, canvas_ids)

    rows: list[CanvasOverviewOut] = []
    total_nodes = 0
    total_done = 0
    for canvas in canvases:
        counted = node_counts.get(canvas.id, {})
        nodes = counted.get("nodes", 0)
        done = counted.get("done", 0)
        total_nodes += nodes
        total_done += done
        rows.append(
            CanvasOverviewOut(
                id=canvas.id,
                name=canvas.name,
                created_at=canvas.created_at,
                version=canvas.version,
                nodes=nodes,
                images=counted.get("images", 0),
                videos=counted.get("videos", 0),
                audios=counted.get("audios", 0),
                done=done,
                groups=group_counts.get(canvas.id, 0),
            )
        )

    return ProjectOverviewOut(
        project_id=project.id,
        name=project.name,
        canvases=rows,
        totals=OverviewTotalsOut(canvases=len(rows), nodes=total_nodes, done=total_done),
    )


@router.get("/projects/{project_id}/pending-nodes")
def pending_nodes(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """待生成节点列表：媒体节点（image/video/audio）且无产物，供批量生产。

    只读，不写任何表（沿用本项目「只读聚合」约定）。返回每个节点的生成参数
    （model_id/prompt/voice/ref_asset_ids），前端逐个调 /api/nodes/{id}/generate。
    """
    project = _overview_project(session, user, project_id)
    canvas_ids = list(
        session.scalars(
            select(Canvas.id).where(
                Canvas.project_id == project.id, Canvas.deleted_at.is_(None)
            )
        )
    )
    nodes = session.scalars(
        select(CanvasNode)
        .where(
            CanvasNode.canvas_id.in_(canvas_ids),
            CanvasNode.kind.in_(("image", "video", "audio")),
            CanvasNode.asset_id.is_(None),
        )
        .order_by(CanvasNode.canvas_id, CanvasNode.id)
    ).all()

    items = []
    for node in nodes:
        try:
            params = json.loads(node.params_json or "{}")
        except (TypeError, ValueError):
            params = {}
        if not isinstance(params, dict):
            params = {}
        items.append(
            {
                "node_id": node.id,
                "canvas_id": str(node.canvas_id),
                "kind": node.kind,
                "title": node.title,
                "model_id": params.get("model_id") or "",
                "prompt": params.get("prompt") or "",
                "voice": params.get("voice"),
                "ref_asset_ids": params.get("ref_asset_ids") or [],
            }
        )
    return {"items": items, "total": len(items)}
