"""画布项目的快照与深拷贝（模板复制 / 项目复制共用）。

从 ``routers/templates.py`` 抽出的共享逻辑：模板市场（R35）与「复制项目」（R40）
都走同一套「项目 → 快照 dict → 新项目」的深拷贝，避免两处各写一份漂移。

语义（两处一致）：
- 只存结构（kind/title/x/y/params/asset_id），不存执行态（status/task_id/billing）；
- 节点/边/分组的 id 是全局主键，克隆时重生成并用映射重写引用；
- 素材 ``asset_id`` 原样保留（共享引用，不复制媒体文件）。
"""

import json
import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Canvas, CanvasEdge, CanvasGroup, CanvasNode, Project


def node_params(raw: str | None) -> dict:
    """节点参数是自由 JSON：老数据里可能是 [] / null，别让序列化 500。"""
    try:
        params = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return params if isinstance(params, dict) else {}


def snapshot_project(session: Session, project: Project) -> dict:
    """项目所有未软删画布的完整快照（只存结构，不存执行态）。"""
    canvases = []
    for canvas in session.scalars(
        select(Canvas)
        .where(Canvas.project_id == project.id, Canvas.deleted_at.is_(None))
        .order_by(Canvas.created_at)
    ):
        nodes = session.scalars(select(CanvasNode).where(CanvasNode.canvas_id == canvas.id)).all()
        edges = session.scalars(select(CanvasEdge).where(CanvasEdge.canvas_id == canvas.id)).all()
        groups = session.scalars(select(CanvasGroup).where(CanvasGroup.canvas_id == canvas.id)).all()
        canvases.append(
            {
                "name": canvas.name,
                "viewport": json.loads(canvas.viewport_json or "{}"),
                "nodes": [
                    {
                        "id": n.id,
                        "kind": n.kind,
                        "title": n.title,
                        "x": n.x,
                        "y": n.y,
                        "params": node_params(n.params_json),
                        "asset_id": str(n.asset_id) if n.asset_id is not None else None,
                    }
                    for n in nodes
                ],
                "edges": [{"id": e.id, "source": e.source, "target": e.target} for e in edges],
                "groups": [
                    {
                        "id": g.id,
                        "name": g.name,
                        "x": g.x,
                        "y": g.y,
                        "w": g.w,
                        "h": g.h,
                        "member_ids": json.loads(g.member_ids_json or "[]"),
                    }
                    for g in groups
                ],
            }
        )
    return {"canvases": canvases}


def clone_project(
    session: Session, snapshot: dict, owner_id: uuid.UUID, name: str
) -> tuple[Project, uuid.UUID | None]:
    """从快照还原一整个项目（多画布 + 节点/边/分组），返回 (项目, 首画布 id)。"""
    project = Project(owner_id=owner_id, name=name)
    session.add(project)
    session.flush()

    first_canvas_id: uuid.UUID | None = None
    for canvas_data in snapshot.get("canvases", []):
        canvas = Canvas(
            project_id=project.id,
            name=canvas_data.get("name") or "画布 1",
            viewport_json=json.dumps(canvas_data.get("viewport") or {}, ensure_ascii=False),
        )
        session.add(canvas)
        session.flush()
        if first_canvas_id is None:
            first_canvas_id = canvas.id

        # 节点 / 边 / 分组的 id 是**全局主键**（前端用 crypto.randomUUID 保证唯一），
        # 快照里的旧 id 在新项目里会撞库。这里重生成 id，并用映射重写边的端点
        # 与分组的成员引用，结构不变、引用关系不变。
        id_map: dict[str, str] = {}
        for node in canvas_data.get("nodes", []):
            old_id = node["id"]
            new_id = f"{node.get('kind') or 'node'}-{uuid.uuid4()}"
            id_map[old_id] = new_id
            asset_id = node.get("asset_id")
            session.add(
                CanvasNode(
                    id=new_id,
                    canvas_id=canvas.id,
                    kind=node.get("kind") or "text",
                    title=node.get("title") or "",
                    x=float(node.get("x") or 0),
                    y=float(node.get("y") or 0),
                    status="idle",
                    params_json=json.dumps(node.get("params") or {}, ensure_ascii=False),
                    asset_id=uuid.UUID(asset_id) if asset_id else None,
                )
            )
        for edge in canvas_data.get("edges", []):
            session.add(
                CanvasEdge(
                    id=f"edge-{uuid.uuid4()}",
                    canvas_id=canvas.id,
                    source=id_map.get(edge.get("source"), edge.get("source") or ""),
                    target=id_map.get(edge.get("target"), edge.get("target") or ""),
                )
            )
        for group in canvas_data.get("groups", []):
            member_ids = [id_map.get(m, m) for m in group.get("member_ids", [])]
            session.add(
                CanvasGroup(
                    id=f"group-{uuid.uuid4()}",
                    canvas_id=canvas.id,
                    name=(group.get("name") or "分组")[:64],
                    x=float(group.get("x") or 0),
                    y=float(group.get("y") or 0),
                    w=float(group.get("w") or 0),
                    h=float(group.get("h") or 0),
                    member_ids_json=json.dumps(member_ids),
                )
            )
    return project, first_canvas_id
