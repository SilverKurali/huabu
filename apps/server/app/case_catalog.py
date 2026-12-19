"""案例库目录的进程内只读索引（数据来自 ``scripts/build-case-catalog.mjs`` 的产物）。

与技能库同构：服务端只保留一份目录产物（按契约 §2 白名单字段裁剪），
首次请求读进内存、之后复用。这里没有任何写入路径，也不随用户变化。

一个实现细节：``published_at`` 是原站的**中文日期串**（``2026年10月26日 12:13``），
月/日没有补零，按字符串倒序会得到"9月排在10月之后"这种错误顺序。所以排序键在
加载期解析成 ``(年, 月, 日, 时, 分)`` 元组，展示字段仍然是原串——客户端不需要
自己再解析一遍日期。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

#: 目录产物所在目录（构建脚本默认写这里）
DATA_DIR = Path(__file__).resolve().parent / "data"
CATALOG_FILE = DATA_DIR / "case_catalog.json"
#: 工作流旁挂表：给已收录案例补「怎么搭的」，以及收录我们自己的官方流程。
#: 与主目录分开的理由：``case_catalog.json`` 是 ``scripts/build-case-catalog.mjs``
#: 的构建产物，重新构建会整份覆盖；手写的工作流必须住在重建不会碰的文件里。
WORKFLOW_FILE = DATA_DIR / "case_workflows.json"

#: 工作流节点允许的品类。与 ``packages/shared`` 的 ``NodeKind`` 一致：
#: 多一个少一个都会在客户端变成"插进来一个不认识的节点"，所以这里是硬白名单。
WORKFLOW_KINDS = frozenset({
    "text", "image", "video", "audio", "transcribe", "script", "director", "character",
})

#: 搜索词长度上限（与技能库同一套规则，前端可以共用一套提示）
MAX_Q = 60
#: 一页默认条数
DEFAULT_PAGE_SIZE = 24
#: 一页上限
MAX_PAGE_SIZE = 48

#: 原站日期串形如 ``2026年10月26日 12:13``；解析不出来的排在最后，不抛错
_PUBLISHED_AT = re.compile(r"(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})")

_catalog: dict[str, Any] | None = None


def reset_cache() -> None:
    """丢弃进程内缓存（只给测试用：换掉数据文件后需要重新读盘）。"""
    global _catalog
    _catalog = None


def _publish_key(value: str) -> tuple[int, ...]:
    """``published_at`` → 可比较的时间元组；解析不出来给全 0（排在最后）。"""
    match = _PUBLISHED_AT.search(value or "")
    if not match:
        return (0, 0, 0, 0, 0)
    year, month, day, hour, minute = (int(part) for part in match.groups())
    return (year, month, day, hour, minute)


def _sort_items(items: list[dict[str, Any]]) -> None:
    """原地按契约 §4.3 排序：``like_count`` 降、``published_at`` 倒序、``id`` 升序。

    三段稳定排序：先按 id 升序打底，再按时间倒序，最后按点赞倒序。
    时间元组要倒序、id 要升序，塞进同一个 key 就得给元组取负，反而更难读。
    """
    items.sort(key=lambda item: item["id"])
    items.sort(key=lambda item: _publish_key(item["published_at"]), reverse=True)
    items.sort(key=lambda item: item["like_count"], reverse=True)


def _clean_workflow(raw: Any) -> dict[str, Any] | None:
    """校验一份工作流；不合法就丢掉（内容问题，不该让整个案例库报错）。

    节点品类用硬白名单、连线只认**本工作流内的下标**且不许自环/重复——
    客户端拿到 `edges: [[0,1]]` 会直接按下标建连线，脏数据会在画布上变成
    "连到不存在的节点"这种诡异现象。
    """
    if not isinstance(raw, dict):
        return None
    nodes_raw = raw.get("nodes")
    if not isinstance(nodes_raw, list) or not nodes_raw:
        return None
    nodes: list[dict[str, str]] = []
    for node in nodes_raw:
        if not isinstance(node, dict):
            return None
        kind = node.get("kind")
        title = node.get("title")
        if kind not in WORKFLOW_KINDS or not isinstance(title, str) or not title.strip():
            return None
        prompt = node.get("prompt") or ""
        if not isinstance(prompt, str):
            return None
        nodes.append({"kind": kind, "title": title.strip(), "prompt": prompt})

    edges_raw = raw.get("edges") or []
    if not isinstance(edges_raw, list):
        return None
    edges: list[list[int]] = []
    seen: set[tuple[int, int]] = set()
    for edge in edges_raw:
        if (
            not isinstance(edge, (list, tuple))
            or len(edge) != 2
            or not all(isinstance(idx, int) and not isinstance(idx, bool) for idx in edge)
        ):
            return None
        source, target = edge
        if not (0 <= source < len(nodes) and 0 <= target < len(nodes)) or source == target:
            return None
        if (source, target) in seen:
            continue
        seen.add((source, target))
        edges.append([source, target])

    note = raw.get("note") or ""
    return {"note": note if isinstance(note, str) else "", "nodes": nodes, "edges": edges}


def _merge_workflows(payload: dict[str, Any]) -> None:
    """把 ``case_workflows.json`` 合并进目录：补工作流 + 追加官方案例。

    文件缺失或整份坏掉都只是"没有工作流"，不阻塞案例库（它不是运行依赖）。
    未知 ``case_id`` 会被跳过并计数——那通常意味着目录被重建后 id 变了。
    """
    items: list[dict[str, Any]] = payload["list"]
    if not WORKFLOW_FILE.is_file():
        return
    try:
        with WORKFLOW_FILE.open(encoding="utf-8") as fp:
            sidecar = json.load(fp)
    except (OSError, ValueError):
        return
    if not isinstance(sidecar, dict):
        return

    by_id = {item["id"]: item for item in items}
    for entry in sidecar.get("workflows") or []:
        if not isinstance(entry, dict):
            continue
        case_id = entry.get("case_id")
        target = by_id.get(case_id) if isinstance(case_id, str) else None
        if target is None:
            continue
        workflow = _clean_workflow(entry)
        if workflow is not None:
            target["workflow"] = workflow

    for entry in sidecar.get("local_cases") or []:
        if not isinstance(entry, dict):
            continue
        case_id = entry.get("id")
        if not isinstance(case_id, str) or not case_id or case_id in by_id:
            continue
        workflow = _clean_workflow(entry.get("workflow"))
        if workflow is None:
            continue
        tags = [tag for tag in (entry.get("tags") or []) if isinstance(tag, str)]
        item = {
            "id": case_id,
            "name": entry.get("name") or "",
            "description": entry.get("description") or "",
            "cover_url": entry.get("cover_url") or "",
            "final_output": entry.get("final_output") or "",
            "author": entry.get("author") or "",
            "like_count": int(entry.get("like_count") or 0),
            "tags": tags,
            "published_at": entry.get("published_at") or "",
            "workflow": workflow,
        }
        items.append(item)
        by_id[case_id] = item

    # 标签计数重算：官方案例可能带来主目录里没有的新标签（如「官方流程」）。
    # 已有标签保持构建产物的原有顺序，新标签按「计数降、标签升」追加在后面。
    counts: dict[str, int] = {}
    for item in items:
        for tag in item["tags"]:
            counts[tag] = counts.get(tag, 0) + 1
    existing = payload.get("tags") or []
    known = {entry.get("label") for entry in existing}
    for entry in existing:
        entry["total"] = counts.get(entry.get("label"), 0)
    extra = sorted(
        (label for label in counts if label not in known),
        key=lambda label: (-counts[label], label),
    )
    for label in extra:
        existing.append({"key": label, "label": label, "total": counts[label]})
    payload["tags"] = existing


def catalog() -> dict[str, Any]:
    """加载并缓存整份目录（首次调用读盘，之后直接返回同一个对象）。"""
    global _catalog
    if _catalog is None:
        if not CATALOG_FILE.is_file():
            raise RuntimeError(
                f"案例目录产物不存在：{CATALOG_FILE}；请先运行 "
                "`node scripts/build-case-catalog.mjs`"
            )
        with CATALOG_FILE.open(encoding="utf-8") as fp:
            payload = json.load(fp)
        items = payload.get("list")
        if not isinstance(items, list):
            raise RuntimeError(f"案例目录产物结构不对（缺少 list）：{CATALOG_FILE}")
        _merge_workflows(payload)
        _sort_items(items)
        _catalog = payload
    return _catalog


def tags(extra: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """全量标签计数（顺序由构建产物固定：计数降序、同计数按标签升序）。

    计数描述的是整个目录的分布，不随 ``q``/``tag`` 变化——跟着过滤条件变会让
    标签栏在搜索时抖成一片。

    ``extra``（用户发布上来的案例）必须一起计数：不传时行为与以前逐字相同；
    传了就在构建产物计数上**叠加**，标签栏的条数才和列表里"筛查出来的条数"
    对得上（否则点「短剧」筛出 5 条、标签栏却写着 4）。
    """
    entries = [dict(entry) for entry in catalog()["tags"]]
    counts: dict[str, int] = {}
    for item in extra or []:
        for label in item.get("tags") or []:
            counts[label] = counts.get(label, 0) + 1
    if not counts:
        return entries
    by_label = {entry.get("label"): entry for entry in entries}
    unknown: list[str] = []
    for label, added in counts.items():
        entry = by_label.get(label)
        if entry is None:
            unknown.append(label)
            continue
        entry["total"] = int(entry.get("total") or 0) + added
    # 构建产物里没有的标签追加在后面，顺序与 ``_merge_workflows`` 一致：计数降、标签升
    for label in sorted(unknown, key=lambda name: (-counts[name], name)):
        entries.append({"key": label, "label": label, "total": counts[label]})
    return entries


def tag_labels() -> tuple[str, ...]:
    """合法标签 label，用于参数校验（未知 label → 422）。"""
    return tuple(entry["label"] for entry in catalog()["tags"])


def search(
    q: str | None = None,
    tag: str | None = None,
    extra: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """按关键字 + 标签过滤，返回仍在目录顺序里的条目。

    ``q`` 是**字面子串**、大小写不敏感（``casefold()``），匹配 ``name`` /
    ``description``；``tag`` 是标签 label 的**精确**匹配（标签是枚举值，
    模糊匹配只会让人找不到自己点的那一个）。

    ``extra`` 是用户发布并经审核通过的案例（服务端查库拼出来的同构条目）。
    给了就**整体排在构建产物之前**：本地案例没有点赞（``like_count`` 恒 0），
    混排会被目录里带点赞的案例压到后面，等于"发布了但很难被看到"。
    不传 ``extra`` 时行为与以前逐字相同（逐条遍历 ``catalog()["list"]``）。
    """
    items: list[Any] = list(extra or [])
    items.extend(catalog()["list"])
    keyword = (q or "").strip().casefold()
    out: list[dict[str, Any]] = []
    for item in items:
        if tag is not None and tag not in item["tags"]:
            continue
        if keyword:
            haystack = "\n".join(
                item.get(field) or "" for field in ("name", "description")
            ).casefold()
            if keyword not in haystack:
                continue
        out.append(item)
    return out


def summary_of(item: dict[str, Any]) -> dict[str, Any]:
    """目录条目 → 列表项（字段与客户端 ``CaseSummary`` 同构，snake_case）。"""
    return {
        "id": item["id"],
        "name": item["name"],
        "description": item["description"],
        "cover_url": item["cover_url"],
        "final_output": item["final_output"],
        "author": item["author"],
        "like_count": item["like_count"],
        "tags": list(item["tags"]),
        "published_at": item["published_at"],
        # 只有部分案例有工作流（官方流程 + 将来「把我的画布发布为案例」），
        # 没有就明确给 None，让客户端不必区分"字段缺失"和"没有流程"。
        "workflow": item.get("workflow"),
    }
