"""素材库：用户上传过的图片/音频/视频，可复用为节点输入。

只列当前用户自己的上传（owner_id 匹配），生成的产物不进素材库——
产物在画布节点上已经有了，混进来会让素材库变成"所有东西的垃圾桶"。
"""

import json
import uuid
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..models import Asset, AssetRating, CanvasNode, Task, User
from ..result_versions import result_version_reference_counts
from ..schemas import RateIn, TagsIn, TagsOut
from ..storage import asset_path
from .auth import get_current_user

router = APIRouter(prefix="/api/library", tags=["library"])

# 素材库只收用户自己上传的东西。video 是视频剪辑台接入后新增的一类：
# 剪辑台的导出回存走 /api/upload/video，产物同样属于「用户素材」。
LIBRARY_KINDS = ("image", "audio", "video")


class LibraryItem(BaseModel):
    id: uuid.UUID
    kind: str
    mime: str
    bytes: int
    created_at: datetime
    # 上传时的原始文件名（存不到库里，用 mime + 时间给个可读标签）
    label: str
    # 素材标签（素材库分类/筛选）
    tags: list[str] = []
    # 产物评分：平均分 + 评分人数
    rating: float = 0
    rating_count: int = 0


class LibraryCatalog(BaseModel):
    """素材目录的一页：``items`` 与旧接口同构，另给总数和分页回显。"""

    items: list[LibraryItem]
    total: int
    page: int
    page_size: int


def _to_item(asset: Asset) -> LibraryItem:
    """Asset 行 → 对外 LibraryItem。

    label 规则只在这里维护一份：有原始文件名就直接用（同名同尺寸的文件靠它区分），
    老数据没有文件名时退回「格式 · 时间」。旧 ``GET /api/library`` 与
    ``GET /api/library/catalog`` 都走这里，两边标签永远不会漂。
    """
    if asset.filename:
        label = asset.filename
    else:
        # 老数据没有文件名，退回「格式 · 时间」
        ext = (asset.storage_key.rsplit(".", 1)[-1] or asset.kind).upper()
        label = f"{ext} · {asset.created_at.strftime('%m-%d %H:%M')}"
    return LibraryItem(
        id=asset.id,
        kind=asset.kind,
        mime=asset.mime,
        bytes=asset.bytes,
        created_at=asset.created_at,
        label=label,
        tags=_parse_tags(asset.tags_json),
        rating=float(asset.rating or 0),
        rating_count=int(asset.rating_count or 0),
    )


MAX_TAGS = 10
MAX_TAG_LEN = 32


def _parse_tags(raw: str | None) -> list[str]:
    """tags_json → 标签列表（老数据/坏数据回空）。"""
    try:
        tags = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(tags, list):
        return []
    return [t for t in tags if isinstance(t, str)]


def _normalize_tags(raw: list[str]) -> list[str]:
    """trim → 去空 → 去重（保序）→ 截断到 MAX_TAGS。"""
    seen: set[str] = set()
    out: list[str] = []
    for tag in raw:
        value = tag.strip()
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
        if len(out) >= MAX_TAGS:
            break
    return out


@router.get("", response_model=list[LibraryItem])
def list_library(
    kind: str | None = Query(None, description="image / audio / video，留空返回全部"),
    limit: int = Query(100, ge=1, le=500),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[LibraryItem]:
    stmt = (
        select(Asset)
        .where(Asset.owner_id == user.id, Asset.kind.in_(LIBRARY_KINDS))
        .order_by(Asset.created_at.desc())
        .limit(limit)
    )
    if kind in LIBRARY_KINDS:
        stmt = stmt.where(Asset.kind == kind)

    out = []
    for a in session.scalars(stmt):
        out.append(_to_item(a))
    return out


#: 素材目录一页的默认条数（24 = 常见 4/6 列网格的整屏量）
CATALOG_PAGE_SIZE = 24
#: 素材目录一页的上限：预览是逐个下载的，一次给太多只会白占内存（视频/音频很大）
CATALOG_MAX_PAGE_SIZE = 48
#: 搜索词长度上限（文件名本身只有 255 字符，超过这个长度必然是误输入）
CATALOG_MAX_Q = 100


@router.get("/catalog", response_model=LibraryCatalog)
def catalog_library(
    kind: Literal["image", "audio", "video"] | None = Query(
        None, description="image / audio / video，留空返回全部；其它值 422"
    ),
    q: str | None = Query(
        None, max_length=CATALOG_MAX_Q, description="按原始文件名子串搜索（字面匹配，区分不了通配符）"
    ),
    tag: str | None = Query(
        None, max_length=MAX_TAG_LEN, description="按素材标签字面子串筛选（任一标签包含该子串）"
    ),
    page: int = Query(1, ge=1, description="页码，从 1 开始；超出范围返回空 items"),
    page_size: int = Query(
        CATALOG_PAGE_SIZE, ge=1, le=CATALOG_MAX_PAGE_SIZE, description="每页条数"
    ),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> LibraryCatalog:
    """素材目录：只读分页 + 按文件名搜索（素材中心用）。

    与旧 ``GET /api/library`` 同一套可见范围：**只列当前用户自己**的
    image/audio/video，管理员也**不**例外（没有"可看他人素材"的特例）。
    这里刻意不加额外条件（比如"只看上传"）：旧接口的 SQL 实际列的是当前 owner
    的全部 image/audio/video，catalog 必须与之一致，不能借文件头的注释擅自收窄。

    约定：
    - ``kind`` 非法值由 FastAPI 直接判 422（``Literal`` 校验），不做静默忽略；
    - ``q`` 是 filename 的**字面子串**（忽略 ASCII 大小写）：走 SQL 绑定参数，
      ``%`` / ``_`` 用 ``autoescape`` 转义，不能被当通配符；用 ``icontains``
      确保 SQLite（``lower() LIKE``）与 PostgreSQL（``ILIKE``）行为一致；
      空串视同不过滤；
    - 排序 ``created_at DESC, id DESC``：同刻素材也有确定的先后，翻页可重复；
    - ``total`` 用与 items **同一套过滤条件**的 count，翻到哪页都是同一个数；
    - 空页合法：``page`` 超出范围返回 ``items: []`` + 真实 ``total``，不夹到
      最后一页、不 404（客户端照常渲染"本页没有"）。
    """
    conditions = [Asset.owner_id == user.id, Asset.kind.in_(LIBRARY_KINDS)]
    if kind is not None:
        conditions.append(Asset.kind == kind)
    if q:
        # icontains + autoescape：SQL 绑定参数，% 和 _ 按字面字符匹配，且跨 SQLite/PG 均不区分大小写
        conditions.append(Asset.filename.icontains(q, autoescape=True))
    if tag:
        # tags_json 是 JSON 数组字符串，字面子串匹配任一标签（转义 %/_）
        conditions.append(Asset.tags_json.contains(tag, autoescape=True))

    total = session.scalar(
        select(func.count()).select_from(Asset).where(*conditions)
    ) or 0
    rows = session.scalars(
        select(Asset)
        .where(*conditions)
        .order_by(Asset.created_at.desc(), Asset.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return LibraryCatalog(
        items=[_to_item(a) for a in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/tags", response_model=list[str])
def list_tags(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[str]:
    """我的标签云：按出现次数降序（同次数字典序）。"""
    rows = session.scalars(
        select(Asset.tags_json).where(
            Asset.owner_id == user.id, Asset.kind.in_(LIBRARY_KINDS)
        )
    ).all()
    counter: dict[str, int] = {}
    for raw in rows:
        for tag in _parse_tags(raw):
            counter[tag] = counter.get(tag, 0) + 1
    return sorted(counter, key=lambda t: (-counter[t], t))


@router.put("/{asset_id}/tags", response_model=TagsOut)
def update_asset_tags(
    asset_id: uuid.UUID,
    body: TagsIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TagsOut:
    """设置素材标签（整体替换，规范化后存储）。"""
    asset = session.scalar(
        select(Asset).where(Asset.id == asset_id, Asset.owner_id == user.id)
    )
    if asset is None:
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在"}
        )
    normalized = _normalize_tags(body.tags)
    for tag in normalized:
        if len(tag) > MAX_TAG_LEN:
            raise HTTPException(
                status_code=422,
                detail={"code": "tag_too_long", "message": f"单个标签最多 {MAX_TAG_LEN} 字"},
            )
    asset.tags_json = json.dumps(normalized, ensure_ascii=False)
    session.commit()
    return TagsOut(tags=normalized)


@router.post("/{asset_id}/rate")
def rate_asset(
    asset_id: uuid.UUID,
    body: RateIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """评分（幂等：重复评分 = 更新分数）。只评自己的素材/产物。"""
    asset = session.scalar(
        select(Asset).where(Asset.id == asset_id, Asset.owner_id == user.id)
    )
    if asset is None:
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在"}
        )

    existing = session.scalar(
        select(AssetRating).where(
            AssetRating.asset_id == asset.id, AssetRating.user_id == user.id
        )
    )
    if existing is None:
        session.add(AssetRating(asset_id=asset.id, user_id=user.id, score=body.score))
    else:
        existing.score = body.score

    # 先 flush 让刚 add 的评分对聚合查询可见，再重算平均分（冗余在 Asset 上）
    session.flush()
    count, avg = session.execute(
        select(func.count(), func.avg(AssetRating.score)).where(AssetRating.asset_id == asset.id)
    ).one()
    asset.rating_count = int(count or 0)
    asset.rating = round(float(avg or 0), 1)

    session.commit()
    return {"rating": asset.rating, "rating_count": asset.rating_count}


#: 一次校验的最大条数（与"流程备份导入"的节点规模一致，可分批调用）
VALIDATE_MAX_IDS = 500

#: 视为"任务还在用它"的状态：未终态的任务可能马上要读这份文件
_ACTIVE_TASK_STATUSES = ("pending", "running")


class ValidateAssetsIn(BaseModel):
    """要校验的素材 id 列表（导入流程备份时用）。"""

    asset_ids: list[str] = Field(default_factory=list)


@router.post("/validate-assets")
def validate_assets(
    body: ValidateAssetsIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """批量校验"这些素材我还拥有且文件仍在"。

    为什么不能在客户端用 ``GET /api/library`` 判断：那个列表只回**最近 100 条**
    且只含 image/audio/video，合法老图、text 产物都会被漏掉，导入时就会把
    本该保留的引用误删。

    语义（刻意从严，避免变成越权探针）：
    - 只查**当前登录用户自己**的素材，管理员也**不**例外（不走"管理员可看他人"的特例）；
    - 不存在、他人所有、UUID 非法 → 一律**不出现**在结果里，且不可区分；
    - 文件已丢失的也不返回（返回了也读不出来）；
    - 不返回字节、不签发 URL，只回 ``id`` 与 ``kind``；
    - 保持请求里的顺序、去重；单次最多 500 条，超量直接 400。
    """
    if len(body.asset_ids) > VALIDATE_MAX_IDS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "too_many_ids",
                "message": f"一次最多校验 {VALIDATE_MAX_IDS} 个素材，请分批调用",
            },
        )

    ordered: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    for raw in body.asset_ids:
        try:
            value = uuid.UUID(str(raw))
        except (ValueError, AttributeError, TypeError):
            continue  # 非法 id 与"不存在"不区分
        if value in seen:
            continue
        seen.add(value)
        ordered.append(value)
    if not ordered:
        return {"assets": []}

    rows = session.scalars(
        select(Asset).where(Asset.owner_id == user.id, Asset.id.in_(ordered))
    )
    by_id = {row.id: row for row in rows}
    assets = []
    for asset_id in ordered:
        asset = by_id.get(asset_id)
        if asset is None:
            continue
        if not asset_path(asset.storage_key).is_file():
            continue
        assets.append({"id": str(asset.id), "kind": asset.kind})
    return {"assets": assets}


@router.delete("/{asset_id}", status_code=204)
def delete_library_item(
    asset_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> None:
    asset = session.get(Asset, asset_id)
    if asset is None or asset.owner_id != user.id:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材不存在"})
    # 引用检查（真实引用，不是外键）：
    # ``canvas_nodes.asset_id`` / ``tasks.asset_id`` 在本项目里**没有** FK 约束，
    # 所以删除不会报外键错误——只会留下悬空引用：画布节点还挂着这个 id，
    # 文件没了，用户的作品变成 404。这里按真实引用挡住，行与文件都保留。
    used_by_node = session.scalar(
        select(func.count()).select_from(CanvasNode).where(CanvasNode.asset_id == asset.id)
    ) or 0
    used_by_active_task = session.scalar(
        select(func.count())
        .select_from(Task)
        .where(Task.asset_id == asset.id, Task.status.in_(_ACTIVE_TASK_STATUSES))
    ) or 0
    used_by_result_version = result_version_reference_counts(session, [asset.id])[asset.id]
    if used_by_node or used_by_active_task or used_by_result_version:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "asset_in_use",
                "message": "该素材正被画布节点、结果历史或运行中的任务使用，请先在画布中移除后再删除",
            },
        )
    # 先删记录再删文件：文件删失败不影响数据库一致性
    session.delete(asset)
    session.commit()
    path = asset_path(asset.storage_key)
    if path.is_file():
        try:
            path.unlink()
        except OSError:
            pass


# ---------- 重命名 / 批量管理（R84） ----------

#: 素材显示名的长度上限（与 ``Asset.filename`` 列宽一致）
MAX_FILENAME_LEN = 255
#: 一次批量删除 / 打标签的最大条数（删除比校验更重，收得比 validate-assets 紧）
BATCH_MAX_IDS = 100


class RenameIn(BaseModel):
    filename: str = Field(max_length=MAX_FILENAME_LEN)


class RenameOut(BaseModel):
    id: uuid.UUID
    label: str


@router.patch("/{asset_id}/rename", response_model=RenameOut)
def rename_asset(
    asset_id: uuid.UUID,
    body: RenameIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> RenameOut:
    """重命名素材：只改显示名（``filename``），``storage_key`` 与文件都不动。

    素材名纯粹是列表里的可读标签，不进文件系统路径，所以这里只做
    trim + 非空校验，不做路径/字符过滤（storage_key 在上传时已经单独生成）。
    """
    asset = session.scalar(
        select(Asset).where(Asset.id == asset_id, Asset.owner_id == user.id)
    )
    if asset is None:
        raise HTTPException(
            status_code=404, detail={"code": "asset_not_found", "message": "素材不存在"}
        )
    name = body.filename.strip()
    if not name:
        raise HTTPException(
            status_code=422, detail={"code": "empty_filename", "message": "素材名不能为空"}
        )
    asset.filename = name
    session.commit()
    return RenameOut(id=asset.id, label=name)


class BatchIdsIn(BaseModel):
    asset_ids: list[str] = Field(default_factory=list)


class BatchBlockedOut(BaseModel):
    asset_id: uuid.UUID
    label: str
    code: str
    message: str


class BatchDeleteOut(BaseModel):
    deleted: int
    skipped: int
    blocked: list[BatchBlockedOut]


def _normalize_batch_ids(raw_ids: list[str]) -> list[uuid.UUID]:
    """批量操作的 id 列表：去重、非法 UUID 丢弃。

    与 ``validate-assets`` 同口径：非法 UUID 与「不存在 / 他人所有」不可区分，
    不算越权探针；顺序保留。
    """
    ordered: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    for raw in raw_ids:
        try:
            value = uuid.UUID(str(raw))
        except (ValueError, AttributeError, TypeError):
            continue
        if value in seen:
            continue
        seen.add(value)
        ordered.append(value)
    return ordered


@router.post("/batch-delete", response_model=BatchDeleteOut)
def batch_delete_assets(
    body: BatchIdsIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> BatchDeleteOut:
    """批量删除素材：逐条走与单删同一套「属主 + 引用检查」。

    刻意给「部分成功 + 明细分」而不是「全有全无」：批量删的是用户自己的东西，
    每一条彼此独立，一条被画布/任务占用不该连累其它能删的。

    语义：
    - 不属于我 / 不存在 / 非法 UUID → 计入 ``skipped``（不可区分，不泄露归属）；
    - 被画布节点、结果历史或未终态任务引用 → 计入 ``blocked``（带 ``asset_in_use`` + 标签）；
    - 其余删除行 + 文件；文件删失败不影响数据库一致性。
    """
    if len(body.asset_ids) > BATCH_MAX_IDS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "too_many_ids",
                "message": f"一次最多删除 {BATCH_MAX_IDS} 个素材，请分批调用",
            },
        )
    ordered = _normalize_batch_ids(body.asset_ids)
    if not ordered:
        return BatchDeleteOut(deleted=0, skipped=0, blocked=[])

    rows = session.scalars(
        select(Asset).where(Asset.owner_id == user.id, Asset.id.in_(ordered))
    )
    by_id = {row.id: row for row in rows}
    result_version_refs = result_version_reference_counts(session, ordered)

    deleted = 0
    skipped = 0
    blocked: list[BatchBlockedOut] = []
    pending_files: list[str] = []
    for asset_id in ordered:
        asset = by_id.get(asset_id)
        if asset is None:
            skipped += 1
            continue
        used_by_node = session.scalar(
            select(func.count()).select_from(CanvasNode).where(CanvasNode.asset_id == asset.id)
        ) or 0
        used_by_active_task = session.scalar(
            select(func.count())
            .select_from(Task)
            .where(Task.asset_id == asset.id, Task.status.in_(_ACTIVE_TASK_STATUSES))
        ) or 0
        if used_by_node or used_by_active_task or result_version_refs[asset.id]:
            blocked.append(
                BatchBlockedOut(
                    asset_id=asset.id,
                    label=_to_item(asset).label,
                    code="asset_in_use",
                    message="该素材正被画布节点、结果历史或运行中的任务使用，请先在画布中移除后再删除",
                )
            )
            continue
        # 先记下 storage_key，行删掉后对象会被 expire，不能再读列
        pending_files.append(asset.storage_key)
        session.delete(asset)
        deleted += 1

    session.commit()
    for key in pending_files:
        path = asset_path(key)
        if path.is_file():
            try:
                path.unlink()
            except OSError:
                pass
    return BatchDeleteOut(deleted=deleted, skipped=skipped, blocked=blocked)


class BatchTagsIn(BaseModel):
    asset_ids: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)


class BatchTagsOut(BaseModel):
    updated: int
    skipped: int


@router.post("/batch-tags", response_model=BatchTagsOut)
def batch_tag_assets(
    body: BatchTagsIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> BatchTagsOut:
    """批量打标签：把同一组标签整体替换到所有选中的素材上。

    与单条 ``PUT /{asset_id}/tags`` 语义一致：trim → 去空 → 去重 → 截断到
    MAX_TAGS，空列表 = 清空标签；只作用于当前用户自己的素材，其余计入 skipped。
    """
    if len(body.asset_ids) > BATCH_MAX_IDS:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "too_many_ids",
                "message": f"一次最多给 {BATCH_MAX_IDS} 个素材打标签，请分批调用",
            },
        )
    normalized = _normalize_tags(body.tags)
    for tag in normalized:
        if len(tag) > MAX_TAG_LEN:
            raise HTTPException(
                status_code=422,
                detail={"code": "tag_too_long", "message": f"单个标签最多 {MAX_TAG_LEN} 字"},
            )
    ordered = _normalize_batch_ids(body.asset_ids)
    if not ordered:
        return BatchTagsOut(updated=0, skipped=0)

    rows = session.scalars(
        select(Asset).where(Asset.owner_id == user.id, Asset.id.in_(ordered))
    ).all()
    tags_json = json.dumps(normalized, ensure_ascii=False)
    for asset in rows:
        asset.tags_json = tags_json
    session.commit()
    return BatchTagsOut(updated=len(rows), skipped=len(ordered) - len(rows))
