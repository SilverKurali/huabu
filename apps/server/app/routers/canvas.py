import json
import secrets
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import (
    Canvas,
    CanvasEdge,
    CanvasGroup,
    CanvasNode,
    CanvasSnapshot,
    Project,
    ProjectCollaborator,
    Task,
    User,
)
from ..project_clone import clone_project, snapshot_project
from .. import settlement
from ..result_versions import (
    invalid_new_asset_references,
    merge_saved_result_state,
    present_result_state,
    restore_snapshot_result_state,
)
from ..schemas import (
    CanvasCreateIn,
    CanvasOut,
    CanvasStateIn,
    CanvasStateOut,
    CollaboratorIn,
    CollaboratorOut,
    EdgeIn,
    FolderIn,
    GroupIn,
    NodeIn,
    NodeOut,
    ProjectIn,
    ProjectOut,
    ShareInfoOut,
    SnapshotIn,
    SnapshotOut,
)
from ..tx import ACTIVE_TASK_STATUSES, active_task, ensure_write_transaction

router = APIRouter(prefix="/api", tags=["canvas"])

#: 任务"仍在忙"的状态与 ``app/tx`` 保持单一来源：入队占位（claim_submission）与
#: 这里的"能否删除 / 隐式删除"必须对同一批状态生效，否则会出现"占位成功但删除放行"。
TASK_IN_PROGRESS_CANVAS = "该画布有任务正在运行，请等待结束后再删除"
TASK_IN_PROGRESS_NODE = "该节点有任务正在运行，请等待结束后再删除"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _canvas_gone() -> HTTPException:
    """画布不存在 / 画布已软删 / 其项目已软删：一律 404。

    刻意不给 403：软删后的画布对非主人不该变成"存在但没权限"，
    那会让 404/403 的差异变成存在性探针。
    """
    return HTTPException(status_code=404, detail={"code": "not_found", "message": "画布不存在"})


def _task_in_progress(message: str, task_id: uuid.UUID | None = None) -> HTTPException:
    detail: dict[str, str] = {"code": "task_in_progress", "message": message}
    if task_id is not None:
        # detail 会原样塞进 JSONResponse，UUID 对象不可序列化，这里转字符串
        detail["task_id"] = str(task_id)
    return HTTPException(status_code=409, detail=detail)


def _is_collaborator(session: Session, project_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """是否是该项目的协作者（能读写画布，但不能删/分享/复制项目）。"""
    return (
        session.scalar(
            select(ProjectCollaborator.id)
            .where(
                ProjectCollaborator.project_id == project_id,
                ProjectCollaborator.user_id == user_id,
            )
            .limit(1)
        )
        is not None
    )


def _owned_canvas(session: Session, user: User, canvas_id: uuid.UUID) -> Canvas:
    canvas = session.get(Canvas, canvas_id)
    if canvas is None or canvas.deleted_at is not None:
        raise _canvas_gone()
    project = session.get(Project, canvas.project_id)
    if project is None or project.deleted_at is not None:
        raise _canvas_gone()
    if (
        project.owner_id != user.id
        and user.role != "admin"
        and not _is_collaborator(session, project.id, user.id)
    ):
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权访问该画布"})
    return canvas


def _owned_project(
    session: Session,
    user: User,
    project_id: uuid.UUID,
    *,
    forbidden: str = "无权访问该项目",
) -> Project:
    project = session.get(Project, project_id)
    if project is None or project.deleted_at is not None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "项目不存在"})
    if project.owner_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": forbidden})
    return project


def _accessible_project(session: Session, user: User, project_id: uuid.UUID) -> Project:
    """owner / admin / 协作者均可访问（读画布、看协作者列表）。"""
    project = session.get(Project, project_id)
    if project is None or project.deleted_at is not None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "项目不存在"})
    if (
        project.owner_id != user.id
        and user.role != "admin"
        and not _is_collaborator(session, project.id, user.id)
    ):
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权访问该项目"})
    return project


def _active_task_in(session: Session, canvas_ids: list[uuid.UUID]) -> Task | None:
    """这些画布里最新的一条未完成任务（没有则 None）。"""
    if not canvas_ids:
        return None
    return session.scalar(
        select(Task)
        .where(Task.canvas_id.in_(canvas_ids), Task.status.in_(ACTIVE_TASK_STATUSES))
        .order_by(Task.created_at.desc(), Task.id.desc())
        .limit(1)
    )


def _active_task_on_node(session: Session, canvas_id: uuid.UUID, node_id: str) -> Task | None:
    """本画布内该节点未完成的任务（跨画布的同名节点不算）。"""
    return session.scalar(
        select(Task)
        .where(
            Task.canvas_id == canvas_id,
            Task.node_id == node_id,
            Task.status.in_(ACTIVE_TASK_STATUSES),
        )
        .order_by(Task.created_at.desc(), Task.id.desc())
        .limit(1)
    )


@router.get("/projects", response_model=list[ProjectOut])
def list_projects(
    user: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> list[ProjectOut]:
    cover_asset_id = (
        select(CanvasNode.asset_id)
        .join(Canvas, Canvas.id == CanvasNode.canvas_id)
        .where(
            Canvas.project_id == Project.id,
            Canvas.deleted_at.is_(None),
            CanvasNode.kind == "image",
            CanvasNode.asset_id.is_not(None),
        )
        .order_by(CanvasNode.updated_at.desc(), CanvasNode.id.desc())
        .limit(1)
        .correlate(Project)
        .scalar_subquery()
    )
    stmt = (
        select(Project.id, Project.name, Project.folder, cover_asset_id.label("cover_asset_id"))
        .where(Project.deleted_at.is_(None))
        .order_by(Project.created_at)
    )
    if user.role != "admin":
        collaborated_ids = select(ProjectCollaborator.project_id).where(
            ProjectCollaborator.user_id == user.id
        )
        stmt = stmt.where(
            (Project.owner_id == user.id) | (Project.id.in_(collaborated_ids))
        )
    return [
        ProjectOut(
            id=row.id,
            name=row.name,
            folder=row.folder,
            cover_asset_id=row.cover_asset_id,
        )
        for row in session.execute(stmt)
    ]


@router.post("/projects", response_model=ProjectOut, status_code=201)
def create_project(
    body: ProjectIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Project:
    project = Project(owner_id=user.id, name=body.name)
    session.add(project)
    session.flush()
    session.add(Canvas(project_id=project.id, name="画布 1"))
    session.commit()
    session.refresh(project)
    return project


@router.post("/projects/{project_id}/copy", response_model=ProjectOut, status_code=201)
def copy_project(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Project:
    """复制项目为「xxx 副本」：深拷贝当前所有未软删画布的结构，不复制执行态/分享 token。"""
    project = _owned_project(session, user, project_id)
    snapshot = snapshot_project(session, project)
    new_project, _ = clone_project(session, snapshot, user.id, f"{project.name} 副本")
    session.commit()
    session.refresh(new_project)
    return new_project


@router.put("/projects/{project_id}/folder", response_model=ProjectOut)
def set_project_folder(
    project_id: uuid.UUID,
    body: FolderIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ProjectOut:
    """设置项目文件夹（自由字符串，≤64 字，trim 后存储）。"""
    project = _owned_project(session, user, project_id)
    project.folder = body.folder.strip()
    session.commit()
    session.refresh(project)
    return project


@router.get("/projects/{project_id}/collaborators", response_model=list[CollaboratorOut])
def list_collaborators(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[CollaboratorOut]:
    """协作者列表（owner / admin / 协作者可看）。"""
    _accessible_project(session, user, project_id)
    rows = session.execute(
        select(ProjectCollaborator.user_id, User.account)
        .join(User, User.id == ProjectCollaborator.user_id)
        .where(ProjectCollaborator.project_id == project_id)
        .order_by(ProjectCollaborator.created_at)
    ).all()
    return [CollaboratorOut(user_id=uid, account=account) for uid, account in rows]


@router.post("/projects/{project_id}/collaborators", response_model=CollaboratorOut, status_code=201)
def add_collaborator(
    project_id: uuid.UUID,
    body: CollaboratorIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CollaboratorOut:
    """加协作者（owner 专属，幂等）。"""
    project = _owned_project(session, user, project_id)
    account = body.account.strip()
    target = session.scalar(select(User).where(User.account == account))
    if target is None:
        raise HTTPException(status_code=404, detail={"code": "user_not_found", "message": "账号不存在"})
    if target.id == user.id:
        raise HTTPException(
            status_code=400, detail={"code": "self_collaborator", "message": "不能添加自己"}
        )
    existing = session.scalar(
        select(ProjectCollaborator).where(
            ProjectCollaborator.project_id == project.id,
            ProjectCollaborator.user_id == target.id,
        )
    )
    if existing is None:
        session.add(ProjectCollaborator(project_id=project.id, user_id=target.id))
        session.commit()
    return CollaboratorOut(user_id=target.id, account=target.account)


@router.delete("/projects/{project_id}/collaborators/{user_id}", status_code=204)
def remove_collaborator(
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """移除协作者（owner 专属）。"""
    _owned_project(session, user, project_id)
    existing = session.scalar(
        select(ProjectCollaborator).where(
            ProjectCollaborator.project_id == project_id,
            ProjectCollaborator.user_id == user_id,
        )
    )
    if existing is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "协作者不存在"})
    session.delete(existing)
    session.commit()


@router.get("/projects/{project_id}/canvases", response_model=list[CanvasOut])
def list_canvases(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[Canvas]:
    _owned_project(session, user, project_id)
    return list(
        session.scalars(
            select(Canvas)
            .where(Canvas.project_id == project_id, Canvas.deleted_at.is_(None))
            .order_by(Canvas.created_at)
        )
    )


@router.post("/projects/{project_id}/canvases", response_model=CanvasOut, status_code=201)
def create_canvas(
    project_id: uuid.UUID,
    body: CanvasCreateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Canvas:
    _owned_project(session, user, project_id)
    canvas = Canvas(project_id=project_id, name=body.name)
    session.add(canvas)
    session.commit()
    session.refresh(canvas)
    return canvas


@router.delete("/projects/{project_id}", status_code=204)
def delete_project(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """软删除项目：只写 ``deleted_at``，历史任务/账本/素材/分组一行都不动。

    硬删会撞 ``tasks.canvas_id`` / ``canvas_groups.canvas_id`` 的真外键，
    IntegrityError 直接变成 500；而删掉历史任务又会毁掉审计与结算对账。
    """
    ensure_write_transaction(session)
    project = _owned_project(session, user, project_id, forbidden="无权删除该项目")
    live_canvas_ids = list(
        session.scalars(
            select(Canvas.id).where(
                Canvas.project_id == project.id, Canvas.deleted_at.is_(None)
            )
        )
    )
    busy = _active_task_in(session, live_canvas_ids)
    if busy is not None:
        session.rollback()
        raise _task_in_progress(TASK_IN_PROGRESS_CANVAS)
    now = _now()
    project.deleted_at = now
    # 同一事务里把旗下未软删的画布一并标记：项目级过滤之外再挡一层，
    # 免得"项目已删但画布还能按 id 访问"。
    session.execute(
        update(Canvas)
        .where(Canvas.project_id == project.id, Canvas.deleted_at.is_(None))
        .values(deleted_at=now),
        execution_options={"synchronize_session": False},
    )
    session.commit()


@router.get("/projects/{project_id}/canvas", response_model=CanvasStateOut)
def get_default_canvas(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CanvasStateOut:
    _owned_project(session, user, project_id)
    canvas = session.scalar(
        select(Canvas)
        .where(Canvas.project_id == project_id, Canvas.deleted_at.is_(None))
        .order_by(Canvas.created_at)
    )
    if canvas is None:
        raise _canvas_gone()
    return _read_state(session, canvas)


# 任务状态 → 节点状态。生成状态以 Task/worker 为权威，不看客户端快照。
NODE_STATUS_FROM_TASK = {
    "pending": "queued",
    "running": "running",
    "succeeded": "succeeded",
    "failed": "failed",
}


def _read_state(session: Session, canvas: Canvas) -> CanvasStateOut:
    nodes = session.scalars(select(CanvasNode).where(CanvasNode.canvas_id == canvas.id)).all()
    edges = session.scalars(select(CanvasEdge).where(CanvasEdge.canvas_id == canvas.id)).all()
    groups = session.scalars(select(CanvasGroup).where(CanvasGroup.canvas_id == canvas.id)).all()
    # 每个节点最新的一条任务：整块画布一次查完（按创建时间升序，后面的覆盖前面的），
    # 不做 N+1。既用来回传"仍在跑的任务 id"（刷新后恢复轮询），
    # 也用来纠正节点行上可能过期的状态——旧客户端晚到的保存可能把 queued 写回库里。
    latest_tasks: dict[str, Task] = {}
    for task in session.scalars(
        select(Task).where(Task.canvas_id == canvas.id).order_by(Task.created_at, Task.id)
    ):
        latest_tasks[task.node_id] = task

    def node_out(n: CanvasNode) -> NodeOut:
        task = latest_tasks.get(n.id)
        status, task_id = n.status, None
        fallback_asset_id = None
        if task is not None:
            status = NODE_STATUS_FROM_TASK.get(task.status, n.status)
            if task.status == "succeeded" and task.asset_id is not None:
                fallback_asset_id = task.asset_id
            if task.status in ACTIVE_TASK_STATUSES:
                task_id = task.id
        params, asset_id = present_result_state(
            n.params_json, n.asset_id, fallback_asset_id
        )
        return NodeOut(
            id=n.id,
            kind=n.kind,
            title=n.title,
            x=n.x,
            y=n.y,
            status=status,
            params=params,
            asset_id=asset_id,
            task_id=task_id,
            # 只读：结算摘要来自服务端任务，回读画布时欠款提示才不会丢
            billing=settlement.describe_task(task) if task is not None else None,
        )

    return CanvasStateOut(
        canvas_id=canvas.id,
        name=canvas.name,
        version=canvas.version,
        viewport=json.loads(canvas.viewport_json or "{}"),
        nodes=[node_out(n) for n in nodes],
        edges=[EdgeIn(id=e.id, source=e.source, target=e.target) for e in edges],
        groups=[
            GroupIn(
                id=g.id,
                name=g.name,
                x=g.x,
                y=g.y,
                w=g.w,
                h=g.h,
                member_ids=json.loads(g.member_ids_json or "[]"),
            )
            for g in groups
        ],
    )


@router.patch("/canvases/{canvas_id}", response_model=CanvasOut)
def rename_canvas(
    canvas_id: uuid.UUID,
    body: CanvasCreateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> Canvas:
    canvas = _owned_canvas(session, user, canvas_id)
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail={"code": "invalid_name", "message": "画布名不能为空"})
    canvas.name = name[:128]
    session.commit()
    session.refresh(canvas)
    return canvas


@router.delete("/canvases/{canvas_id}", status_code=204)
def delete_canvas(
    canvas_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """软删除画布：只写 ``deleted_at``，节点/边/分组/任务/素材/账本一行不删。

    与删项目同理：``tasks.canvas_id``、``canvas_groups.canvas_id`` 是真外键，
    硬删要么 IntegrityError 500，要么得把历史一起抹掉。
    """
    ensure_write_transaction(session)
    canvas = _owned_canvas(session, user, canvas_id)
    if _active_task_in(session, [canvas.id]) is not None:
        session.rollback()
        raise _task_in_progress(TASK_IN_PROGRESS_CANVAS)
    # "至少保留一个画布"只数未软删的：否则删过几块之后剩下的那块永远删不掉
    total = session.scalar(
        select(func.count())
        .select_from(Canvas)
        .where(Canvas.project_id == canvas.project_id, Canvas.deleted_at.is_(None))
    )
    if (total or 0) <= 1:
        session.rollback()
        raise HTTPException(
            status_code=400,
            detail={"code": "last_canvas", "message": "项目至少要保留一个画布"},
        )
    canvas.deleted_at = _now()
    session.commit()


@router.get("/canvases/{canvas_id}", response_model=CanvasStateOut)
def get_canvas(
    canvas_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CanvasStateOut:
    canvas = _owned_canvas(session, user, canvas_id)
    return _read_state(session, canvas)


def _invalid_graph(message: str) -> HTTPException:
    """请求体里的图不合法：400 + 中文原因。

    为什么必须在写之前挡：旧实现直接按请求批量 INSERT，
    重复的 ``canvas_edges.id`` / ``canvas_nodes.id`` / ``canvas_groups.id``
    会撞主键/唯一约束 → ``IntegrityError`` → 500，前端只看到"网络错误"，
    用户不知道自己导入了坏图（事务会回滚，但体验是"保存失败"）。
    """
    return HTTPException(
        status_code=400, detail={"code": "invalid_canvas_graph", "message": message}
    )


def _validate_graph(body: CanvasStateIn) -> None:
    """只做**请求内自洽性**校验（不查库、不做环路/模型种类判断）。

    1. node / edge / group 的 id 在本请求内不得重复（否则批量写入必撞约束）；
    2. 每条边的 source/target 必须指向本次提交的节点（避免"幽灵边"）；
    3. 分组的 member_ids 必须都是本次提交的节点。

    幂等重放、并发冲突仍由后面的版本 CAS 负责，这里只拦"这份请求本身就是坏图"。
    """
    node_ids = [node.id for node in body.nodes]
    node_set = set(node_ids)
    if len(node_set) != len(node_ids):
        dupes = sorted({nid for nid in node_ids if node_ids.count(nid) > 1})
        raise _invalid_graph(f"节点 id 重复：{'、'.join(dupes[:3])}（同一画布内 id 必须唯一）")

    edge_ids = [edge.id for edge in body.edges]
    if len(set(edge_ids)) != len(edge_ids):
        dupes = sorted({eid for eid in edge_ids if edge_ids.count(eid) > 1})
        raise _invalid_graph(f"连线 id 重复：{'、'.join(dupes[:3])}（连线 id 必须唯一）")

    group_ids = [group.id for group in body.groups]
    if len(set(group_ids)) != len(group_ids):
        dupes = sorted({gid for gid in group_ids if group_ids.count(gid) > 1})
        raise _invalid_graph(f"分组 id 重复：{'、'.join(dupes[:3])}（分组 id 必须唯一）")

    for edge in body.edges:
        if edge.source not in node_set or edge.target not in node_set:
            raise _invalid_graph(
                f"连线 {edge.id} 的端点不在本次提交的节点里"
                f"（source={edge.source}，target={edge.target}）"
            )

    for group in body.groups:
        missing = [member for member in group.member_ids if member not in node_set]
        if missing:
            raise _invalid_graph(
                f"分组 {group.id} 引用了不存在的节点：{'、'.join(missing[:3])}"
            )


def _validate_asset_references(
    session: Session, canvas: Canvas, nodes: list, user: User
) -> None:
    invalid = invalid_new_asset_references(session, canvas.project_id, nodes, user)
    if invalid:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_asset_reference",
                "message": "不能引用不存在或不属于当前用户的素材",
            },
        )


def _keep_studios_if_absent(
    existing_viewport_json: str | None, incoming_viewport: dict[str, Any]
) -> dict[str, Any]:
    """把画布级附加信息里的 ``studios``（3D 场景）按「缺省即保留」合并。

    为什么是**缺省保留**而不是缺省清零：已经发布出去的客户端不知道这个键，
    它们的保存请求里根本没有 ``studios``。缺省清零等于让任何一个旧窗口保存一次，
    就把用户十分钟的摆位抹掉 —— 那正是用户选"场景跟着画布走"时要避免的事。

    三种语义（与客户端 ``store/studioScenes.ts`` 的 ``mergeViewportStudios`` 对称）：
    - 请求里**没有** ``studios`` 键 → 沿用库里那份（本次保存不动它）；
    - 请求里是 ``studios: null`` → 真删（这是唯一能清掉场景的方式）；
    - 请求里是对象 → 整份替换（新客户端写入场景就走这条）。

    只在 ``save_canvas`` 这条路上调用，**不放进 ``_apply_state``**：
    ``_apply_state`` 同时被回滚端点复用，回滚的语义是"精确恢复成快照那一份"，
    若回滚也缺省保留，回滚到一份没有场景的旧快照时场景会留在原地 —— 那不叫回滚。
    """
    merged = dict(incoming_viewport)
    if "studios" in incoming_viewport:
        if incoming_viewport.get("studios") is None:
            merged.pop("studios", None)
        return merged

    existing: Any = None
    if existing_viewport_json:
        try:
            parsed = json.loads(existing_viewport_json)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            existing = parsed.get("studios")
    if existing is not None:
        merged["studios"] = existing
    return merged


def _apply_state(
    session: Session,
    canvas: Canvas,
    viewport_json: str,
    nodes: list,
    edges: list,
    groups: list,
    *,
    merge_result_history: bool = False,
) -> None:
    """整块写画布结构（viewport + nodes/edges/groups 替换），不碰版本 CAS。

    save_canvas 合并结果历史，避免旧窗口缺字段保存时删版本；回滚端点不合并，
    快照里的历史、选择和 asset_id 都按原样恢复。隐式删除保护由调用方负责 rollback。
    """
    canvas.viewport_json = viewport_json

    existing = {
        n.id: n for n in session.scalars(select(CanvasNode).where(CanvasNode.canvas_id == canvas.id))
    }
    keep: set[str] = {node.id for node in nodes}
    doomed = sorted(node_id for node_id in existing if node_id not in keep)
    for node_id in doomed:
        task = active_task(session, node_id)
        if task is not None and task.canvas_id != canvas.id:
            # 节点 id 只在画布内唯一（uq_node_canvas_id），别的画布的同名节点不算数
            task = _active_task_on_node(session, canvas.id, node_id)
        if task is not None:
            raise _task_in_progress(TASK_IN_PROGRESS_NODE, task.id)

    for node in nodes:
        row = existing.get(node.id)
        if row is None:
            row = CanvasNode(id=node.id, canvas_id=canvas.id)
            session.add(row)
        row.kind = node.kind
        row.title = node.title
        row.x = node.x
        row.y = node.y
        # 不接收客户端的 status：生成状态由 generate/worker 写。
        # 客户端快照可能比 worker 的终态旧（运行中排队保存晚到），
        # 收下它就会把 succeeded 和产物覆盖回 queued。
        if merge_result_history:
            params, row.asset_id = merge_saved_result_state(
                row.params_json, row.asset_id, node.params, node.asset_id
            )
            row.params_json = json.dumps(params, ensure_ascii=False)
        else:
            row.params_json = json.dumps(node.params, ensure_ascii=False)
            row.asset_id = node.asset_id

    for node_id, row in existing.items():
        if node_id not in keep:
            session.delete(row)

    session.execute(delete(CanvasEdge).where(CanvasEdge.canvas_id == canvas.id))
    for edge in edges:
        session.add(CanvasEdge(id=edge.id, canvas_id=canvas.id, source=edge.source, target=edge.target))

    # 分组整体替换：数量少，删了重建最简单，也不会漏
    session.execute(delete(CanvasGroup).where(CanvasGroup.canvas_id == canvas.id))
    for g in groups:
        session.add(
            CanvasGroup(
                id=g.id,
                canvas_id=canvas.id,
                name=g.name[:64] or "分组",
                x=g.x,
                y=g.y,
                w=g.w,
                h=g.h,
                member_ids_json=json.dumps(g.member_ids),
            )
        )


@router.put("/canvases/{canvas_id}", response_model=CanvasStateOut)
def save_canvas(
    canvas_id: uuid.UUID,
    body: CanvasStateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CanvasStateOut:
    """整块保存画布。

    整个处理器在**同一个短写事务**里（SQLite 走 ``BEGIN IMMEDIATE``）：
    版本 CAS、"节点是否还有任务在跑"的判定、node/edge/group 的写入要么全成，
    要么数据库零修改。乐观锁必须是**数据库里的条件更新**：进程内比较
    ``body.version != canvas.version`` 在同一事务里读到的可能正是旧快照
    （两个窗口都读到 version=1，于是两个都过），后写的会整块覆盖先写的。
    """
    ensure_write_transaction(session)
    canvas = _owned_canvas(session, user, canvas_id)

    # 0) 请求内自洽性与新增素材归属：坏图 / 他人或不存在的素材一律 400，
    #    在版本 CAS 和任何写入之前拒绝 → 不推进 version、不改任何行。
    try:
        _validate_graph(body)
        _validate_asset_references(session, canvas, body.nodes, user)
    except HTTPException:
        session.rollback()
        raise

    # 1) 先拿版本：条件更新。必须在任何 node/edge/group 写入之前，
    #    冲突时 rowcount=0、回滚，数据库未被改动。
    bump = update(Canvas).where(Canvas.id == canvas.id, Canvas.deleted_at.is_(None))
    if body.version is not None:
        bump = bump.where(Canvas.version == body.version)
    bumped = session.execute(
        bump.values(version=Canvas.version + 1),
        execution_options={"synchronize_session": False},
    )
    if bumped.rowcount != 1:
        session.rollback()
        if body.version is not None:
            current = session.scalar(
                select(Canvas.version).where(
                    Canvas.id == canvas.id, Canvas.deleted_at.is_(None)
                )
            )
            if current is not None:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "canvas_conflict",
                        "message": (
                            f"画布已被其他窗口修改（当前版本 {current}，"
                            f"你提交的是 {body.version}）"
                        ),
                    },
                )
        # 已不存在 / 已软删 / 项目已软删：回 404，不泄露存在性
        raise _canvas_gone()

    # 2) 整块写结构：隐式删除保护在 _apply_state 里（有任务在跑的节点抛 409，
    #    连同上面那次 version+1 一起回滚）。
    try:
        _apply_state(
            session,
            canvas,
            json.dumps(_keep_studios_if_absent(canvas.viewport_json, body.viewport)),
            body.nodes,
            body.edges,
            body.groups,
            merge_result_history=True,
        )
    except HTTPException:
        session.rollback()
        raise

    session.commit()
    # 版本是数据库里的条件更新推进的，ORM 对象上的还是旧值（synchronize_session=False）：
    # 不 refresh 就会把旧 version 回给客户端，下一次保存必然假冲突。
    session.refresh(canvas)
    return _read_state(session, canvas)


def _snapshot_data(state: CanvasStateOut) -> dict:
    """单画布快照：只存结构，不存执行态（status/task_id/billing）。"""
    return {
        "viewport": state.viewport,
        "nodes": [
            {
                "id": n.id,
                "kind": n.kind,
                "title": n.title,
                "x": n.x,
                "y": n.y,
                "params": n.params,
                "asset_id": str(n.asset_id) if n.asset_id is not None else None,
            }
            for n in state.nodes
        ],
        "edges": [{"id": e.id, "source": e.source, "target": e.target} for e in state.edges],
        "groups": [
            {
                "id": g.id,
                "name": g.name,
                "x": g.x,
                "y": g.y,
                "w": g.w,
                "h": g.h,
                "member_ids": g.member_ids,
            }
            for g in state.groups
        ],
    }


@router.post("/canvases/{canvas_id}/snapshots", response_model=SnapshotOut, status_code=201)
def save_snapshot(
    canvas_id: uuid.UUID,
    body: SnapshotIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> SnapshotOut:
    """保存当前画布为一份手动快照（版本）。"""
    ensure_write_transaction(session)
    canvas = _owned_canvas(session, user, canvas_id)
    state = _read_state(session, canvas)
    snapshot = CanvasSnapshot(
        canvas_id=canvas.id,
        name=body.name,
        snapshot_json=json.dumps(_snapshot_data(state), ensure_ascii=False),
    )
    session.add(snapshot)
    session.commit()
    session.refresh(snapshot)
    return SnapshotOut(id=snapshot.id, name=snapshot.name, created_at=snapshot.created_at.isoformat())


@router.get("/canvases/{canvas_id}/snapshots", response_model=list[SnapshotOut])
def list_snapshots(
    canvas_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[SnapshotOut]:
    """列出画布的所有快照（倒序）。"""
    _owned_canvas(session, user, canvas_id)
    rows = session.scalars(
        select(CanvasSnapshot)
        .where(CanvasSnapshot.canvas_id == canvas_id)
        .order_by(CanvasSnapshot.created_at.desc())
    ).all()
    return [
        SnapshotOut(id=s.id, name=s.name, created_at=s.created_at.isoformat()) for s in rows
    ]


@router.post(
    "/canvases/{canvas_id}/snapshots/{snapshot_id}/restore", response_model=CanvasStateOut
)
def restore_snapshot(
    canvas_id: uuid.UUID,
    snapshot_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CanvasStateOut:
    """回滚画布到某个快照：用快照结构覆盖当前画布，并推进 version。

    旧格式快照只有 asset_id 时，补成单版本并固化选择，避免最新任务产物覆盖回滚结果。
    """
    ensure_write_transaction(session)
    canvas = _owned_canvas(session, user, canvas_id)
    snapshot = session.scalar(
        select(CanvasSnapshot).where(
            CanvasSnapshot.id == snapshot_id, CanvasSnapshot.canvas_id == canvas.id
        )
    )
    if snapshot is None:
        raise HTTPException(status_code=404, detail={"code": "snapshot_not_found", "message": "快照不存在"})

    try:
        data = json.loads(snapshot.snapshot_json or "{}")
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail={"code": "snapshot_corrupt", "message": "快照数据损坏"})

    nodes = [
        NodeIn(
            id=n.get("id") or f"node-{uuid.uuid4()}",
            kind=n.get("kind") or "text",
            title=n.get("title") or "",
            x=float(n.get("x") or 0),
            y=float(n.get("y") or 0),
            params=restore_snapshot_result_state(
                n.get("params") or {}, n.get("asset_id")
            ),
            asset_id=uuid.UUID(n["asset_id"]) if n.get("asset_id") else None,
        )
        for n in data.get("nodes", [])
    ]
    edges = [
        EdgeIn(id=e.get("id") or f"edge-{uuid.uuid4()}", source=e.get("source") or "", target=e.get("target") or "")
        for e in data.get("edges", [])
    ]
    groups = [
        GroupIn(
            id=g.get("id") or f"group-{uuid.uuid4()}",
            name=g.get("name") or "分组",
            x=float(g.get("x") or 0),
            y=float(g.get("y") or 0),
            w=float(g.get("w") or 0),
            h=float(g.get("h") or 0),
            member_ids=g.get("member_ids") or [],
        )
        for g in data.get("groups", [])
    ]

    try:
        _validate_graph(CanvasStateIn(viewport=data.get("viewport") or {}, nodes=nodes, edges=edges, groups=groups))
        _validate_asset_references(session, canvas, nodes, user)
    except HTTPException:
        session.rollback()
        raise

    bumped = session.execute(
        update(Canvas)
        .where(Canvas.id == canvas.id, Canvas.deleted_at.is_(None))
        .values(version=Canvas.version + 1),
        execution_options={"synchronize_session": False},
    )
    if bumped.rowcount != 1:
        session.rollback()
        raise _canvas_gone()

    try:
        _apply_state(session, canvas, json.dumps(data.get("viewport") or {}), nodes, edges, groups)
    except HTTPException:
        session.rollback()
        raise

    session.commit()
    session.refresh(canvas)
    return _read_state(session, canvas)


@router.post("/projects/{project_id}/share", response_model=ShareInfoOut)
def open_project_share(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ShareInfoOut:
    """开启分享：生成/返回分享 token。已有 token 幂等返回已有。"""
    project = _owned_project(session, user, project_id)
    if not project.share_token:
        project.share_token = secrets.token_urlsafe(24)
        session.commit()
        session.refresh(project)
    return ShareInfoOut(
        share_token=project.share_token,
        share_url=f"/#/share/{project.share_token}",
    )


@router.delete("/projects/{project_id}/share", status_code=204)
def close_project_share(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    """关闭分享：清空 token，链接立即失效。"""
    project = _owned_project(session, user, project_id)
    project.share_token = None
    session.commit()
