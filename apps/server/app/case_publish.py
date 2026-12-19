"""案例发布的服务端公共部分：提交行 ↔ 接口视图 ↔ 案例库条目。

三个地方要用同一套字段口径，所以单独一个模块（不是路由器）：

1. ``routers/case_submissions.py``（作者侧：发布 / 我的发布 / 撤回）
2. ``routers/admin_case_review.py``（运营侧：列表 / 通过 / 驳回）
3. ``routers/cases.py``（案例库：把**已通过**的提交并进构建产物之前）

为什么不放 ``case_catalog``：那个模块是纯只读、无数据库依赖的目录索引
（构建产物的缓存），一旦它 import ``models``/``Session`` 就再也测不了"只读"这条不变量。
这里的函数**只读不写**：所有写路径都在两个路由器里，且审计与业务写在同一个事务。

字段口径（契约 ``docs/specs/2026-12-02-case-publish.md`` §3.1/§3.3）：

- 作者侧提交行：``id/title/description/tags/status/workflow/node_count/created_at/reject_reason``
  （客户端 ``CaseSubmission`` 就这几个键，多给的字段客户端会忽略）。
- 案例库条目：与构建产物同构的十字段 ``id/name/description/cover_url/final_output/
  author/like_count/tags/published_at/workflow``，``id`` 前缀 ``local:`` 以区别原站 id。
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any, Iterable
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from . import case_catalog
from .case_workflow import ordered_nodes
from .models import CanvasNode, CaseSubmission, User

#: 提交状态（契约 §1 的三态）
STATUS_PENDING = "pending"
STATUS_APPROVED = "approved"
STATUS_REJECTED = "rejected"
STATUSES: tuple[str, ...] = (STATUS_PENDING, STATUS_APPROVED, STATUS_REJECTED)

#: 案例库里本地案例的 id 前缀：构建产物的 id 是原站的数字串，两者不能撞
LOCAL_ID_PREFIX = "local:"

#: 字段限值（与客户端 ``publish-case/publishCase.ts`` 的常量一致，两边必须同时改）
TITLE_MIN = 2
TITLE_MAX = 64
DESCRIPTION_MAX = 200
TAGS_MIN = 1
TAGS_MAX = 5
REASON_MAX = 200

#: 案例库一次最多并入多少条本地提交。
#: 列表接口是"整份目录过滤 + 分页"，本地案例太多就没法分页了（会盖住构建产物）；
#: 超过这个量级说明该做"本地案例单独分页"了，界面上另行设计，先给个上限兜底。
LOCAL_CASES_CAP = 200

#: ``published_at`` 用原站的中文日期串格式（``2026年12月2日 13:34``）：
#: ``case_catalog._publish_key`` 就按这个格式解析，排序才能和构建产物混排。
PUBLISHED_TZ = ZoneInfo("Asia/Shanghai")

#: 素材的读取地址（相对路径，客户端自己拼服务端 base）
ASSET_URL = "/api/assets/{asset_id}"

#: 本地案例的封面 / 成片**由案例库自己代理**，不下发 ``/api/assets/<id>``。
#:
#: 为什么不让客户端直接取素材：``GET /api/assets/{id}`` 只放行素材主人、管理员与
#: 协作者画布（``routers/generate.get_asset``），而案例是给**陌生人**看的——
#: 按素材地址下发，别人在案例库里看到的封面一律 403。代理之后，访问控制由
#: "这条案例是否已通过审核"决定，跟素材归属无关，也不会把作者的素材 id 暴露出去。
CASE_COVER_URL = "/api/cases/{case_id}/cover"
CASE_FINAL_URL = "/api/cases/{case_id}/final"


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None) -> str | None:
    """``datetime`` → ISO 8601（无时区的按 UTC 处理）。"""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def published_at(dt: datetime) -> str:
    """库里的时间 → 原站风格的中文日期串（``2026年12月2日 13:34``）。"""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    local = dt.astimezone(PUBLISHED_TZ)
    return f"{local.year}年{local.month}月{local.day}日 {local.hour:02d}:{local.minute:02d}"


def tags_of(row: CaseSubmission) -> list[str]:
    """``tags_json`` → 标签数组；坏 JSON 当空数组（脏数据不该让列表 500）。"""
    try:
        raw = json.loads(row.tags_json or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    return [tag for tag in raw if isinstance(tag, str)]


def workflow_of(row: CaseSubmission) -> dict[str, Any] | None:
    """``workflow_json`` → 工作流快照；没有或坏掉就 None（客户端按"没有流程"渲染）。"""
    try:
        raw = json.loads(row.workflow_json or "{}")
    except (TypeError, ValueError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("nodes"), list):
        return None
    edges = raw.get("edges")
    return {
        "note": raw.get("note") if isinstance(raw.get("note"), str) else "",
        "nodes": [
            {
                "kind": str(node.get("kind", "")),
                "title": str(node.get("title", "")),
                "prompt": str(node.get("prompt") or ""),
            }
            for node in raw["nodes"]
            if isinstance(node, dict)
        ],
        "edges": [
            [int(edge[0]), int(edge[1])]
            for edge in (edges if isinstance(edges, list) else [])
            if isinstance(edge, (list, tuple))
            and len(edge) == 2
            and all(isinstance(index, int) and not isinstance(index, bool) for index in edge)
        ],
    }


def submission_view(
    row: CaseSubmission,
    *,
    account: str = "",
    cover_url: str = "",
    final_output: str = "",
) -> dict[str, Any]:
    """提交行 → 接口视图（作者侧与运营侧共用；运营侧多拿账号与素材地址）。"""
    return {
        "id": str(row.id),
        "owner_id": str(row.owner_id),
        # 作者账号有两个键：后台列表用 ``author``/``account`` 都认（admin api 契约），
        # 案例库条目另外用 ``author``——这里一并给出，省得两边各拼一次。
        "author_id": str(row.owner_id),
        "author": account,
        "account": account,
        "project_id": str(row.project_id),
        "canvas_id": row.canvas_id,
        "title": row.title,
        "description": row.description or "",
        "tags": tags_of(row),
        "cover_asset_id": str(row.cover_asset_id) if row.cover_asset_id else None,
        "cover_url": cover_url,
        "final_output": final_output,
        "node_count": int(row.node_count or 0),
        "status": row.status,
        "reject_reason": row.reject_reason or "",
        "created_at": iso_utc(row.created_at) or "",
        "updated_at": iso_utc(row.updated_at) or "",
        "reviewed_at": iso_utc(row.reviewed_at),
        "reviewer_id": str(row.reviewer_id) if row.reviewer_id else None,
        "workflow": workflow_of(row),
    }


def canvas_uuid(raw: str) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw))
    except (TypeError, ValueError, AttributeError):
        return None


def canvas_products(
    session: Session, canvas_ids: Iterable[str]
) -> dict[str, dict[str, str]]:
    """每个画布第一个图片/视频节点的产物素材 id：``{canvas: {"image":…, "video":…}}``。

    "第一个"按画布阅读顺序 ``(y, x, id)``——与工作流抽取同一把尺子，
    否则封面对应的节点可能不是流程里那一张（作者画了两张图时尤其明显）。
    """
    wanted: dict[str, uuid.UUID] = {}
    for raw in canvas_ids:
        parsed = canvas_uuid(raw)
        if parsed is not None:
            wanted[str(parsed)] = parsed
    if not wanted:
        return {}
    rows = session.scalars(
        select(CanvasNode).where(
            CanvasNode.canvas_id.in_(set(wanted.values())),
            CanvasNode.kind.in_(("image", "video")),
            CanvasNode.asset_id.is_not(None),
        )
    ).all()
    grouped: dict[str, list[CanvasNode]] = {}
    for node in rows:
        grouped.setdefault(str(node.canvas_id), []).append(node)
    by_canvas: dict[str, dict[str, str]] = {}
    for canvas_key, nodes in grouped.items():
        produced: dict[str, str] = {}
        for node in ordered_nodes(nodes):
            if node.kind in produced or not node.asset_id:
                continue
            produced[node.kind] = str(node.asset_id)
        by_canvas[canvas_key] = produced
    return by_canvas


def _account_map(session: Session, owner_ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not owner_ids:
        return {}
    rows = session.scalars(select(User).where(User.id.in_(owner_ids))).all()
    return {user.id: user.account for user in rows}


def approved_rows(session: Session, limit: int | None = LOCAL_CASES_CAP) -> list[CaseSubmission]:
    """已通过的提交，最新审核的在前（案例库里本地案例就按这个顺序排在前面）。"""
    query = (
        select(CaseSubmission)
        .where(CaseSubmission.status == STATUS_APPROVED)
        .order_by(
            CaseSubmission.reviewed_at.desc(),
            CaseSubmission.created_at.desc(),
            CaseSubmission.id,
        )
    )
    if limit is not None:
        query = query.limit(limit)
    return list(session.scalars(query).all())


def local_catalog_items(session: Session) -> list[dict[str, Any]]:
    """已通过的提交 → 案例库条目（十字段，与 ``case_catalog.summary_of`` 同构）。

    只读、无副作用：``/api/cases`` 每次请求都调一次，它会跟着审核结果与撤回立刻变。
    """
    rows = approved_rows(session)
    if not rows:
        return []
    accounts = _account_map(session, {row.owner_id for row in rows})
    products = canvas_products(session, {row.canvas_id for row in rows})
    items: list[dict[str, Any]] = []
    for row in rows:
        produced = products.get(str(canvas_uuid(row.canvas_id)), {})
        cover_id = str(row.cover_asset_id) if row.cover_asset_id else produced.get("image", "")
        video_id = produced.get("video", "")
        reviewed = row.reviewed_at or row.updated_at or row.created_at
        items.append(
            {
                "id": f"{LOCAL_ID_PREFIX}{row.id}",
                "name": row.title,
                "description": row.description or "",
                "cover_url": CASE_COVER_URL.format(case_id=f"{LOCAL_ID_PREFIX}{row.id}") if cover_id else "",
                "final_output": CASE_FINAL_URL.format(case_id=f"{LOCAL_ID_PREFIX}{row.id}") if video_id else "",
                "author": accounts.get(row.owner_id, ""),
                # 案例库还没有点赞功能（契约 §6 明确不做），恒为 0：
                # 排序时 0 点赞的本地案例只靠 ``extra`` 前置位次排在最前面。
                "like_count": 0,
                "tags": tags_of(row),
                "published_at": published_at(reviewed),
                "workflow": workflow_of(row),
            }
        )
    return items


def cover_url_of(session: Session, row: CaseSubmission, products: dict[str, str]) -> str:
    """提交行的封面地址：显式选了素材用它，否则用画布第一张图。"""
    cover_id = str(row.cover_asset_id) if row.cover_asset_id else products.get("image", "")
    if not cover_id:
        return ""
    return CASE_COVER_URL.format(case_id=f"{LOCAL_ID_PREFIX}{row.id}")


def final_output_of(products: dict[str, str]) -> str:
    video_id = products.get("video", "")
    return CASE_FINAL_URL.format(case_id=f"{LOCAL_ID_PREFIX}{row.id}") if video_id else ""


def tag_labels() -> tuple[str, ...]:
    """合法标签（转调案例库，避免这里再抄一份标签表）。"""
    return case_catalog.tag_labels()

def media_asset_id(session: Session, case_id: str, *, kind: str) -> uuid.UUID | None:
    """``local:<提交 id>`` → 封面/成片对应的素材 id（只认已通过审核的提交）。

    ``kind`` 只接受 ``"cover"`` / ``"final"``。任何一步对不上都返回 None，
    由路由统一翻成 404——不给"这条案例存在但没通过"这类存在性探针。
    """
    if not case_id.startswith(LOCAL_ID_PREFIX):
        return None
    parsed = canvas_uuid(case_id[len(LOCAL_ID_PREFIX):])
    if parsed is None:
        return None
    row = session.get(CaseSubmission, parsed)
    if row is None or row.status != STATUS_APPROVED:
        return None
    if kind == "cover":
        if row.cover_asset_id:
            return row.cover_asset_id
        produced = canvas_products(session, {row.canvas_id})
        raw = produced.get(str(canvas_uuid(row.canvas_id)), {}).get("image", "")
    elif kind == "final":
        produced = canvas_products(session, {row.canvas_id})
        raw = produced.get(str(canvas_uuid(row.canvas_id)), {}).get("video", "")
    else:
        return None
    return canvas_uuid(raw) if raw else None
