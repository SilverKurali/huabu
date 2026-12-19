"""案例库：只读目录（标签筛选 + 关键字搜索 + 分页）。

案例是"别人做出来的成片参考"：卡片要封面、作者、点赞与标签，详情要原始成片链接。
这里只下发**已经裁掉原站埋点字段**的构建产物（见 ``scripts/build-case-catalog.mjs``），
响应里不会出现 ``ownerId`` / ``utag`` 这类内部键——前端拿到的就是它该看到的那些字段。

登录：要求登录（与技能库同一套规则，不做匿名接口）。
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .. import case_catalog, case_publish
from ..db import get_session
from ..models import Asset, User
from ..storage import asset_path
from .auth import get_current_user

router = APIRouter(prefix="/api/cases", tags=["cases"])


class CaseWorkflowNode(BaseModel):
    """工作流里的一个节点：品类 + 标题 + 预填提示词。

    ``kind`` 是画布节点品类（text/image/video/…），不是模型品类——模型由客户端
    按节点品类的生成通道自己挑，服务端不下发具体模型（用户后台的模型目录可能
    与作者那一套完全不同，写死 uid 只会插出一个"模型不存在"的节点）。
    """

    kind: str
    title: str
    prompt: str = ""


class CaseWorkflow(BaseModel):
    """一条案例的工作流：``edges`` 里的数字是 ``nodes`` 的下标。"""

    note: str = ""
    nodes: list[CaseWorkflowNode]
    edges: list[list[int]]


class CaseSummary(BaseModel):
    """一条案例：只保留可展示的公开字段，不带原站的推荐埋点。"""

    id: str
    name: str
    description: str
    cover_url: str
    final_output: str
    author: str
    like_count: int
    tags: list[str]
    published_at: str
    #: 有工作流才下发（官方流程 + 将来「把我的画布发布为案例」）；没有就是 null
    workflow: CaseWorkflow | None = None


class CaseTag(BaseModel):
    """标签及其全量计数（不受当前过滤条件影响）。"""

    key: str
    label: str
    total: int


class CaseCatalogPage(BaseModel):
    """目录一页：``items`` + 真实 ``total`` + 分页回显 + 全量标签计数。"""

    items: list[CaseSummary]
    total: int
    page: int
    page_size: int
    tags: list[CaseTag]


def _invalid(code: str, message: str) -> HTTPException:
    """参数校验失败统一 422：``{"code","message"}`` 且**文案是中文**。

    与技能库同一个理由：pydantic 的范围校验文案是英文，会直接显示在用户窗口里，
    所以范围约束改成显式判断，错误码与文案集中在路由里维护。
    """
    return HTTPException(status_code=422, detail={"code": code, "message": message})


@router.get("", response_model=CaseCatalogPage)
def list_cases(
    q: str | None = Query(None, description="名称/描述的字面子串（<=60 字）"),
    tag: str | None = Query(None, description="标签 label；留空返回全部"),
    page: int = Query(1, description="页码，从 1 开始；越界返回空 items"),
    page_size: int = Query(case_catalog.DEFAULT_PAGE_SIZE, description="每页条数 1..48"),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> CaseCatalogPage:
    """案例目录一页。

    约定与 ``GET /api/skills`` 一致（同一套分页与错误语义），差别只有：

    - ``tag`` 是标签 label 的**精确**匹配（标签是枚举值，模糊匹配会让人找不到
      自己点的那一个），未知 label → 422；
    - ``q`` 匹配 ``name`` / ``description``，去空白后字面子串、大小写不敏感，
      超过 60 字 → 422；
    - 排序 ``like_count`` 降、``published_at`` 倒序、``id`` 升序。

    另外，**用户发布并审核通过**的案例（``case_submissions``，见契约
    ``docs/specs/2026-12-02-case-publish.md`` §3.3）会并入同一个列表，并整体
    排在构建产物之前：它们没有点赞、时间也是新的，混排只会被 504 条原站案例
    压到最后几页。标签计数按**合并后**的集合重算，否则标签栏条数与筛选结果对不上。
    """
    if q is not None and len(q) > case_catalog.MAX_Q:
        raise _invalid("invalid_q", f"q 最多 {case_catalog.MAX_Q} 个字符")
    if page < 1:
        raise _invalid("invalid_page", "page 必须大于等于 1")
    if not 1 <= page_size <= case_catalog.MAX_PAGE_SIZE:
        raise _invalid(
            "invalid_page_size", f"page_size 必须在 1..{case_catalog.MAX_PAGE_SIZE} 之间"
        )
    if tag is not None and tag not in case_catalog.tag_labels():
        raise _invalid("unknown_tag", f"未知标签：{tag}；请从 tags 里选一个")

    # 只读一次库：已通过的提交 → 与构建产物同构的条目（含封面/成片地址）
    local = case_publish.local_catalog_items(session)
    matched = case_catalog.search(q=q, tag=tag, extra=local)
    start = (page - 1) * page_size
    window = matched[start : start + page_size]
    return CaseCatalogPage(
        items=[CaseSummary(**case_catalog.summary_of(item)) for item in window],
        total=len(matched),
        page=page,
        page_size=page_size,
        tags=[CaseTag(**entry) for entry in case_catalog.tags(extra=local)],
    )

def _case_media(session: Session, case_id: str, kind: str) -> FileResponse:
    """本地案例的封面 / 成片（``local:<提交 id>``）。

    访问控制只由"这条提交是否已通过审核"决定：案例是给陌生人看的，按素材地址
    （``/api/assets/<id>``）下发会让所有非本人用户拿到 403，所以这里由案例库自己代理。
    任何一步对不上都返回同一个 404，避免把"存在但未通过"变成存在性探针。
    """
    asset_id = case_publish.media_asset_id(session, case_id, kind=kind)
    if asset_id is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "案例不存在"})
    asset = session.get(Asset, asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "案例素材已丢失"})
    path = asset_path(asset.storage_key)
    if not path.exists():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "案例素材已丢失"})
    return FileResponse(path, media_type=asset.mime)


@router.get("/{case_id}/cover")
def case_cover(
    case_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> FileResponse:
    """案例封面。``case_id`` 形如 ``local:<uuid>``；构建产物没有本地素材，一律 404。"""
    return _case_media(session, case_id, "cover")


@router.get("/{case_id}/final")
def case_final(
    case_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> FileResponse:
    """案例成片（视频产物）。没有视频产物时 404。"""
    return _case_media(session, case_id, "final")
