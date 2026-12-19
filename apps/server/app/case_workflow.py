"""把一张画布抽成「案例工作流」（契约 ``docs/specs/2026-12-02-case-publish.md`` §2）。

只做一件事：读画布上的节点与连线，产出一份**能直接插回画布**的最小快照
``{"note","nodes":[{"kind","title","prompt"}],"edges":[[from,to]]}``。
快照里不含坐标、模型、素材、任务状态——那些是作者画布的私有状态，案例库
的读者要的只是"这条流水线怎么搭的"。

三条硬约束（都是为了让客户端能无脑按下标建图）：

1. **品类白名单复用** ``case_catalog.WORKFLOW_KINDS``，不在这里复制一份常量。
   白名单外的节点（未知品类、占位节点）直接丢掉，连线跟着丢。
2. **``edges`` 里是 ``nodes`` 的下标**，不是节点 id：节点 id 由前端生成
   （``text-1``/``image-3``），跨画布不唯一，插回画布时会重命名。
   所以抽完之后要按保留顺序重排下标，并去掉自环与重复。
3. **节点顺序按画布阅读顺序**：``(y, x, id)`` 升序。画布是二维的，但工作流
   是线性的；按"从上到下、从左到右"读是最接近作者意图的确定性排序
   （同坐标时用 id 兜底，保证同一份画布每次抽出来完全一样）。

占位提示词：服务端**没有**客户端那份 ``PLACEHOLDER_PROMPTS`` 的副本
（``apps/client/src/store/templates.ts`` 只在 Electron 客户端里运行），
所以这里按 m00001 的保守规则复核——
只拦**字面等于**模板占位语的提示词（见 ``TEMPLATE_PLACEHOLDER_PROMPTS``，
逐字抄自 ``apps/client/src/store/templates.ts`` 的 ``PLACEHOLDER_PROMPTS``，
两者必须同时改）。**不**要求提示词非空：图片/视频/转写节点本来就是"上游出提示词"，
空提示词是合法状态，把空提示词也拦下来会误伤正常的图生视频流程。
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Sequence

from .case_catalog import WORKFLOW_KINDS

#: 品类 → 中文名。节点没写标题时用它兜底（客户端菜单里显示的就是这些词）。
KIND_LABELS: dict[str, str] = {
    "text": "文本",
    "image": "图片",
    "video": "视频",
    "audio": "音频",
    "transcribe": "转文字",
    "script": "剧本",
    "director": "导演台",
    "character": "角色卡",
}

#: 一条工作流最少/最多的节点数（契约 §2）
MIN_NODES = 2
MAX_NODES = 20

#: 一条工作流至少要有这么一条连线（否则就是"两个孤立节点"，不是流水线）
MIN_EDGES = 1

#: 单个节点提示词入库上限（字符）。案例快照是按字存进 ``workflow_json`` 的，
#: 不截断的话一条 3000 字的剧本节点就能把列表响应撑大一个数量级。
PROMPT_MAX = 2000

#: 模板占位语（**逐字抄自** ``apps/client/src/store/templates.ts`` 的
#: ``PLACEHOLDER_PROMPTS``；那边新增模板占位语时必须同步到这里）。
#: 服务端没有共享包可 import（客户端源码不进服务端运行路径），只能靠这份字面量对齐。
TEMPLATE_PLACEHOLDER_PROMPTS: frozenset[str] = frozenset({
    "在这里写你要的画面（谁、在哪、做什么、什么光线）",
    "在这里写你要的画面（主体、风格、构图）",
    "在这里写要念出来的台词",
    "在这里写运镜描述（如：缓慢推进、横摇跟拍）",
})

#: 案例卡片上的固定说明（工作流快照不解释自己的来历，说明放在 note 里）
WORKFLOW_NOTE = "作者在画布上实际搭过的流程：节点标题与提示词取自发布时的快照"


class WorkflowError(ValueError):
    """抽取失败。``code``/``message`` 直接进 ``HTTPException(detail=...)``。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def is_placeholder_prompt(prompt: str | None) -> bool:
    """是不是模板占位语（去空白后逐字比对，大小写不敏感无意义：全是中文）。"""
    return (prompt or "").strip() in TEMPLATE_PLACEHOLDER_PROMPTS


def _params_of(node: Any) -> dict[str, Any]:
    """``params_json`` → dict；坏 JSON 当空对象（画布脏数据不该让发布 500）。"""
    raw = getattr(node, "params_json", "{}")
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def prompt_of(node: Any) -> str:
    """节点提示词（``params.prompt``，与客户端同一口径），去首尾空白、截断。"""
    prompt = _params_of(node).get("prompt")
    if not isinstance(prompt, str):
        return ""
    return prompt.strip()[:PROMPT_MAX]


def ordering_key(node: Any) -> tuple[float, float, str]:
    """画布阅读顺序：``(y, x, id)``。同坐标靠 id 兜底，保证确定性。"""
    return (
        float(getattr(node, "y", 0.0) or 0.0),
        float(getattr(node, "x", 0.0) or 0.0),
        str(getattr(node, "id", "")),
    )


def ordered_nodes(nodes: Iterable[Any]) -> list[Any]:
    """按阅读顺序排好的节点（抽取与"取第一张图/第一段视频"共用一份排序）。"""
    return sorted(nodes, key=ordering_key)


def first_asset_of_kind(nodes: Iterable[Any], kind: str) -> str | None:
    """某品类的第一个产物素材 id（没有就 None）。封面与成片都靠这条规则。"""
    for node in ordered_nodes(nodes):
        if getattr(node, "kind", None) != kind:
            continue
        asset_id = getattr(node, "asset_id", None)
        if asset_id:
            return str(asset_id)
    return None


def extract_workflow(
    nodes: Sequence[Any], edges: Sequence[Any]
) -> dict[str, Any]:
    """画布节点/连线 → 工作流快照。

    ``nodes``/``edges`` 是 ``CanvasNode``/``CanvasEdge`` ORM 行（只要有
    ``id``/``kind``/``title``/``x``/``y``/``params_json`` 这几个属性即可）。
    不合法时抛 ``WorkflowError``，错误码与契约 §2 一致。
    """
    kept = [
        node for node in ordered_nodes(nodes) if getattr(node, "kind", None) in WORKFLOW_KINDS
    ]
    if len(kept) < MIN_NODES:
        raise WorkflowError(
            "workflow_too_small",
            f"画布里可发布的工作流节点只有 {len(kept)} 个，至少需要 {MIN_NODES} 个"
            "（文本/图片/视频/音频/转写/剧本/导演台/角色卡）",
        )
    if len(kept) > MAX_NODES:
        raise WorkflowError(
            "workflow_too_large",
            f"画布里有 {len(kept)} 个可发布节点，最多 {MAX_NODES} 个；"
            "请把可以合并的节点合起来再发布",
        )

    index_of: dict[str, int] = {}
    out_nodes: list[dict[str, str]] = []
    for node in kept:
        index = len(out_nodes)
        index_of[str(node.id)] = index
        title = str(getattr(node, "title", "") or "").strip()
        if not title:
            title = KIND_LABELS.get(str(node.kind), str(node.kind))
        prompt = prompt_of(node)
        if is_placeholder_prompt(prompt):
            raise WorkflowError(
                "placeholder_prompt",
                f"节点「{title}」还是模板里的占位提示词，请换成真实的画面/台词描述后再发布",
            )
        out_nodes.append({"kind": str(node.kind), "title": title[:100], "prompt": prompt})

    out_edges: list[list[int]] = []
    seen: set[tuple[int, int]] = set()
    for edge in edges:
        source = index_of.get(str(getattr(edge, "source", "")))
        target = index_of.get(str(getattr(edge, "target", "")))
        if source is None or target is None or source == target:
            continue
        if (source, target) in seen:
            continue
        seen.add((source, target))
        out_edges.append([source, target])

    if len(out_edges) < MIN_EDGES:
        raise WorkflowError(
            "workflow_too_small",
            "工作流里没有连线：至少要把节点按顺序连起来才能作为案例发布",
        )

    return {"note": WORKFLOW_NOTE, "nodes": out_nodes, "edges": out_edges}
