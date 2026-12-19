"""技能库：只读目录（标签筛选 + 关键字搜索 + 分页）与单条详情。

为什么做成两个只读接口而不是把 1581 条全塞给客户端：列表项已经够渲染卡片，
正文（Markdown）平均 5KB、最长的近 20KB，全量下发是几十兆——所以列表只给元数据，
点开卡片才 ``GET /api/skills/{id}`` 取正文。

登录：两个接口都要求登录（目录是产品能力，不做成匿名接口，免得成为无成本爬取源）。
过滤与排序全在 ``app.skill_catalog`` 里做（数据是构建产物，不进数据库）。
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from .. import skill_catalog
from ..models import User
from .auth import get_current_user

router = APIRouter(prefix="/api/skills", tags=["skills"])


class SkillSummary(BaseModel):
    """列表项：够渲染一张卡片（正文与输入/输出规格不进列表）。"""

    id: str
    name: str
    description: str
    category: str
    category_label: str
    node_kind: str
    scenario: str
    cover_url: str
    author: str
    like_count: int
    use_pv: int
    has_doc: bool
    #: 分条关系：入口条目两个字段都是空串，长文档被拆出来的小节才有值
    parent: str = ""
    part: str = ""
    #: 命中的小节 token（形如 ``["A5"]``，只出现在入口条目上）；其余情况空列表
    matched_parts: list[str] = []


class SkillPart(BaseModel):
    """入口条目下的一条分条（详情页的小节导航项）。"""

    id: str
    part: str
    title: str


class SkillDetail(SkillSummary):
    """详情：列表字段 + 版本/规格/评审 + Markdown 正文（服务端超长会截断）。"""

    version: str
    result_type: int
    input_spec: str
    output_spec: str
    eval_result: str
    doc: str
    doc_truncated: bool
    #: 本条目自己拆出来的分条，供详情页做小节跳转；空列表表示它不分条
    parts: list[SkillPart] = []


class SkillCategory(BaseModel):
    """分类标签及其全量计数（不受当前过滤条件影响）。"""

    key: str
    label: str
    total: int


class SkillCatalogPage(BaseModel):
    """目录一页：``items`` + 真实 ``total`` + 分页回显 + 14 个分类的计数。"""

    items: list[SkillSummary]
    total: int
    page: int
    page_size: int
    categories: list[SkillCategory]


def _invalid(code: str, message: str) -> HTTPException:
    """参数校验失败统一 422：``{"code","message"}`` 且**文案是中文**。

    为什么不把范围写进 ``Query(ge=..., le=...)``：pydantic 的默认文案是英文
    （"Input should be greater than or equal to 1"），而这些错误会直接显示在
    用户的技能库窗口里。范围约束改成显式判断，错误码与文案就都归这里维护。
    """
    return HTTPException(status_code=422, detail={"code": code, "message": message})


@router.get("", response_model=SkillCatalogPage)
def list_skills(
    q: str | None = Query(None, description="名称/描述/适用场景/检索词的字面子串（<=60 字）"),
    category: str | None = Query(None, description="分类 key；留空返回全部"),
    source: str | None = Query(
        None,
        description=(
            "来源：liblib（模板）| toonflow（方法论）；**大小写敏感**；"
            "留空或空串返回全部"
        ),
    ),
    page: int = Query(1, description="页码，从 1 开始；越界返回空 items"),
    page_size: int = Query(
        skill_catalog.DEFAULT_PAGE_SIZE, description="每页条数 1..48"
    ),
    user: User = Depends(get_current_user),
) -> SkillCatalogPage:
    """技能目录一页。

    约定（与画布技能库窗口一一对应）：

    - ``q`` 去空白后做**字面子串**匹配（内存过滤，``%`` / ``_`` 就是普通字符），
      大小写不敏感，匹配 ``name`` / ``description`` / ``scenario`` / ``keywords``
      （``keywords`` 是只用于检索、不在界面展示的词表）；空串视同不过滤，超过 60 字 → 422；
    - ``source`` 只接受 ``liblib`` / ``toonflow``（**大小写敏感**），用于把「模板」和
      「方法论」分段展示（排序仍是全局 ``use_pv`` 降序，所以方法论默认沉在下面，靠这个
      参数在展示层分开）；``?source=`` 空串视同不传——文档说「留空返回全部」，
      行为就得跟文档一致，让第三方按文档发空串时拿到 1648 条而不是 422；
    - ``category`` 必须是 14 个 key 之一（前 9 条契约冻结、后 5 条 Toonflow 追加），
      未知 key 直接 422（不静默忽略：静默会让
      "筛选没生效"看起来像"这个分类没有内容"）；
    - ``page >= 1``、``page_size`` 1..48，越界 → 422；
    - 排序 ``use_pv`` 降、``like_count`` 降、``id`` 升，跨页稳定；
    - ``total`` 与 ``items`` 用同一套过滤条件，翻到哪页都是同一个数；
    - ``page`` 越界（在范围内但超出数据）返回空 ``items`` + 真实 ``total``。
    """
    # 空串视同不传（Query 描述承诺了「留空返回全部」，行为必须一致）。
    # 大小写不做归一：`?source=LIBLIB` 仍然 422 —— 严格比宽松好排查。
    source = source or None
    if q is not None and len(q) > skill_catalog.MAX_Q:
        raise _invalid("invalid_q", f"q 最多 {skill_catalog.MAX_Q} 个字符")
    if page < 1:
        raise _invalid("invalid_page", "page 必须大于等于 1")
    if not 1 <= page_size <= skill_catalog.MAX_PAGE_SIZE:
        raise _invalid(
            "invalid_page_size", f"page_size 必须在 1..{skill_catalog.MAX_PAGE_SIZE} 之间"
        )
    if category is not None and category not in skill_catalog.category_keys():
        raise _invalid(
            "unknown_category",
            f"未知分类：{category}；可选值：" + "、".join(skill_catalog.category_keys()),
        )
    if source is not None and source not in skill_catalog.SOURCE_IDS:
        raise _invalid(
            "unknown_source",
            f"未知来源：{source}；可选值：" + "、".join(skill_catalog.SOURCE_IDS),
        )

    # 只标注、不折叠：列表照旧返回全部条目（含 33 条分条），分条折进父条目是
    # 前端渲染时的事——折叠改了展示，不该改 total 这个数据事实。
    matched = skill_catalog.annotate_hits(
        skill_catalog.search(q=q, category=category, source=source)
    )
    start = (page - 1) * page_size
    window = matched[start : start + page_size]
    return SkillCatalogPage(
        items=[SkillSummary(**skill_catalog.summary_of(item)) for item in window],
        total=len(matched),
        page=page,
        page_size=page_size,
        categories=[SkillCategory(**entry) for entry in skill_catalog.categories()],
    )


@router.get("/{skill_id}", response_model=SkillDetail)
def get_skill(skill_id: str, user: User = Depends(get_current_user)) -> SkillDetail:
    """单条技能详情（含正文）。

    未知 id → 404。这里不做 id 格式校验：目录 id 是原站的不透明串，
    格式校验除了多一种错误码之外没有任何价值。
    """
    item = skill_catalog.find(skill_id)
    if item is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "技能不存在"})
    return SkillDetail(**skill_catalog.detail_of(item))
