"""技能库目录的进程内只读索引（数据来自 ``scripts/build-skill-catalog.mjs`` 的产物）。

为什么是"文件 + 惰性内存索引"而不是数据库表：这批目录是**只读快照**（1581 条元数据
+ 789 份 Markdown 正文），没有任何写入路径、也不随用户变化。放 SQLite 只是把一份
不会变的数据搬进另一个文件，还要处理迁移与并发；直接读构建产物更简单，也更容易
审计"这份目录到底是哪次构建的"。

两条取舍（改动前先读）：

- **惰性**：首次请求才读盘，之后进程内复用。启动期不读，是为了让服务端在没有
  目录产物（比如精简部署）时仍能正常起来——真被请求到了再明确报错，比启动即崩好定位。
- **正文单独存**：``skill_docs.jsonl`` 约 8.5MB，列表接口一页只要元数据。正文只在
  取详情时按 id 查，加载后是一张 dict，单条查询是 O(1)。

排序与分类都在**加载期**做一次：请求期只剩过滤 + 切片。实测（本机、1581 条）：
无关键字的一次 ``search()`` 约 0.03ms，带关键字约 1.7ms（开销在把三个字段拼起来
做 ``casefold``），与响应序列化相比可以忽略，所以不再单独建倒排索引。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

#: 目录产物所在目录（构建脚本默认写这里）
DATA_DIR = Path(__file__).resolve().parent / "data"
CATALOG_FILE = DATA_DIR / "skill_catalog.json"
DOCS_FILE = DATA_DIR / "skill_docs.jsonl"

#: 搜索词长度上限：技能名+场景拼起来也就一两百字，60 字以外必然是误输入
MAX_Q = 60
#: 一页默认条数（24 = 4/6 列网格的整屏量）
DEFAULT_PAGE_SIZE = 24
#: 一页上限：列表项小，但一次要 1000 条只会让客户端白渲染
MAX_PAGE_SIZE = 48

#: 进程内缓存：None 表示"还没读过盘"。测试替换数据文件后可以调 ``reset_cache()``。
_catalog: dict[str, Any] | None = None
_docs: dict[str, dict[str, Any]] | None = None
#: 分条导航索引：``入口条目 id → [{id, part, title}]``（加载期建一次）
_parts: dict[str, list[dict[str, str]]] | None = None


def reset_cache() -> None:
    """丢弃进程内缓存（只给测试用：换掉数据文件后需要重新读盘）。"""
    global _catalog, _docs, _parts
    _catalog = None
    _docs = None
    _parts = None


#: 分条 token 的自然序键：`A0 < A3 < A12`、`1 < 2 < 13`、`p1 < p2 < p10`。
#: **不能直接比字符串**——`"A12" < "A3"` 为真，会把第 12 节排到第 3 节前面，
#: 而这一串 token 会原样渲染成卡片上那排「命中小节 A0/A3/A12」芯片，顺序错了用户看得见。
_PART_TOKEN_RE = re.compile(r"^([A-Za-z]*)(\d+)")


def _part_order(token: str) -> tuple[str, int, str]:
    """分条 token → 排序键（字母前缀、数字、原文兜底）。"""
    match = _PART_TOKEN_RE.match(token)
    if match is None:
        # 没有数字的 token（理论上不该出现）排在同前缀的数字项之后，按原文稳定排序
        return (token, 0, token)
    return (match.group(1), int(match.group(2)), token)


def _sort_items(items: list[dict[str, Any]]) -> None:
    """原地按契约 §4.1 排序：``use_pv`` 降、``like_count`` 降、``id`` 升。

    三段式**稳定**排序（先按 id 升序打底，再依次按次级键倒排），而不是把三个键
    塞进一个元组——``id`` 是最后一级且要升序，混在一个 key 里还得取负号/反转字符串，
    反倒容易写错。
    """
    items.sort(key=lambda item: item["id"])
    items.sort(key=lambda item: item["like_count"], reverse=True)
    items.sort(key=lambda item: item["use_pv"], reverse=True)


def catalog() -> dict[str, Any]:
    """加载并缓存整份目录（首次调用读盘，之后直接返回同一个对象）。"""
    global _catalog
    if _catalog is None:
        if not CATALOG_FILE.is_file():
            raise RuntimeError(
                f"技能目录产物不存在：{CATALOG_FILE}；请先运行 "
                "`node scripts/build-skill-catalog.mjs`"
            )
        with CATALOG_FILE.open(encoding="utf-8") as fp:
            payload = json.load(fp)
        items = payload.get("list")
        if not isinstance(items, list):
            raise RuntimeError(f"技能目录产物结构不对（缺少 list）：{CATALOG_FILE}")
        _sort_items(items)
        _catalog = payload
    return _catalog


def categories() -> list[dict[str, Any]]:
    """14 个分类及其**全量**计数（顺序由构建产物固定，前端标签栏据此稳定）。

    计数不受 ``q``/``category`` 过滤影响：它描述的是整个目录的分布，
    跟着过滤条件变会让标签栏在搜索时不停跳动。
    """
    return [dict(entry) for entry in catalog()["categories"]]


def category_keys() -> tuple[str, ...]:
    """合法分类 key（顺序与 ``categories()`` 一致），用于参数校验。"""
    return tuple(entry["key"] for entry in catalog()["categories"])


def category_label(key: str) -> str:
    """分类 key → 中文标签；未知 key 原样返回（正常不会走到，校验在前面拦住了）。"""
    for entry in catalog()["categories"]:
        if entry["key"] == key:
            return entry["label"]
    return key


#: 合法来源 id（构建产物 `sources` 里的顺序即前端分段顺序）
SOURCE_IDS = ("liblib", "toonflow")

#: ``q`` 匹配的文本字段。``keywords`` 是**只用于检索、不在界面展示**的词表：
#: 方法论正文里的术语（轴线/越轴/时长预算…）原本落在 `search()` 看不到的地方，
#: 塞进 ``description`` 会把机器产物漏到详情页，所以单开一个字段。
SEARCH_TEXT_FIELDS = ("name", "description", "scenario")


def search(
    q: str | None = None,
    category: str | None = None,
    source: str | None = None,
) -> list[dict[str, Any]]:
    """按关键字 + 分类 + 来源过滤，返回仍在目录顺序里的条目。

    ``q`` 是**字面子串**、大小写不敏感（``casefold()``，中文与 ASCII 通吃）：
    这是内存过滤，不是 SQL ``LIKE``，所以 ``%`` / ``_`` 就是普通字符，无需转义。
    匹配字段：``name`` / ``description`` / ``scenario`` + ``keywords``（词表，可选）。

    ``keywords`` 只对 Toonflow 那 47 条非空（LibTV 的 1601 条恒为空列表），
    因此扩匹配面**不改变 LibTV 条目的命中集合与顺序**——这条不变式有测试钉住
    （``test_liblib_hits_unchanged_after_keywords``）。
    """
    items = catalog()["list"]
    keyword = (q or "").strip().casefold()
    out: list[dict[str, Any]] = []
    for item in items:
        if category is not None and item.get("category") != category:
            continue
        if source is not None and item.get("source") != source:
            continue
        if keyword:
            fields = [item.get(field) or "" for field in SEARCH_TEXT_FIELDS]
            fields.extend(word for word in (item.get("keywords") or []) if isinstance(word, str))
            if keyword not in "\n".join(fields).casefold():
                continue
        out.append(item)
    return out


def annotate_hits(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """给命中的条目标上 ``matched_parts``（命中的是哪些小节），**不改条数与顺序**。

    这里刻意**不折叠**：分条留在列表里，因为折叠是**展示选择**、不是数据事实——
    将来做「Agent 检索塞上下文」时那 33 条分条必须还取得到；而且服务端与前端各折
    一次，两套口径很容易对不上（``total`` 折了、``categories`` 没折就会自相矛盾）。
    折叠由客户端在渲染时做（``SkillLibraryDialog``），服务端只负责把「命中落在哪一节」
    这个信息带过去。

    返回**浅拷贝**：``catalog()`` 的条目是进程内共享缓存，不能写脏。
    """
    hit_parts: dict[str, list[str]] = {}
    for item in items:
        parent_id = item.get("parent") or ""
        part = item.get("part") or ""
        if parent_id and part:
            hit_parts.setdefault(parent_id, []).append(part)
    # 命中小节按**小节号**排（不是命中顺序、也不是字符串序）：客户端按这个数组顺序
    # 渲染「命中小节 A0/A3/A12」芯片，顺序错了是用户看得见的错序。
    for tokens in hit_parts.values():
        tokens.sort(key=_part_order)
    out: list[dict[str, Any]] = []
    for item in items:
        copy = dict(item)
        copy["matched_parts"] = hit_parts.get(item["id"], [])
        out.append(copy)
    return out


def _part_title(item: dict[str, Any], parent_name: str) -> str:
    """分条条目名 → 小节标题（剥掉「父条目名 · 分条 · 」或「分条 」前缀）。

    数据文件里只有拼好的 ``name``，没有独立的标题字段。与其为了这一处展示在产物
    里多加一个字段（会动构建产物的形状），不如按构建脚本 ``assembleSplit`` 写死的
    同一套命名约定剥前缀；剥不出来就原样返回，只影响导航按钮上的文案。
    """
    name = item.get("name") or ""
    part = item.get("part") or ""
    prefixes = [f"{part} "]
    if parent_name:
        prefixes.insert(0, f"{parent_name} · {part} · ")
    for prefix in prefixes:
        if part and name.startswith(prefix):
            return name[len(prefix) :]
    return name


def parts_of(skill_id: str) -> list[dict[str, str]]:
    """入口条目的分条导航 ``[{id, part, title}]``；没有分条返回空列表。

    索引在首次调用时建一次（1648 条扫一遍是微秒级），之后 O(1) 查表。
    """
    global _parts
    if _parts is None:
        index: dict[str, list[dict[str, str]]] = {}
        names = {item["id"]: item["name"] for item in catalog()["list"]}
        for item in catalog()["list"]:
            parent_id = item.get("parent") or ""
            if not parent_id:
                continue
            index.setdefault(parent_id, []).append(
                {
                    "id": item["id"],
                    "part": item.get("part") or "",
                    "title": _part_title(item, names.get(parent_id, "")),
                }
            )
        # 导航列表同样按小节号排：catalog 是按热度排的，`A10` 会排到 `A2` 前面
        for entries in index.values():
            entries.sort(key=lambda entry: _part_order(entry["part"]))
        _parts = index
    return [dict(entry) for entry in _parts.get(skill_id, [])]


def summary_of(item: dict[str, Any]) -> dict[str, Any]:
    """目录条目 → 列表项（只挑客户端卡片要的字段，正文与规格不进列表）。

    ``category_label`` 是派生字段：数据文件只存 ``category`` key，标签在
    ``categories`` 里，所以这里查一次表，避免产物里出现第二份分类文案。

    ``parent`` / ``part`` 描述分条关系（长文档被拆成的小节，见构建脚本的
    ``splitMarkdown``）：入口条目这两个字段是空串，分条才有值。客户端据此把分条
    折进它的入口条目再渲染，不让 33 张碎卡片冒到网格里。
    """
    return {
        "id": item["id"],
        "name": item["name"],
        "description": item["description"],
        "category": item["category"],
        "category_label": category_label(item["category"]),
        "node_kind": item["node_kind"],
        "scenario": item["scenario"],
        "cover_url": item["cover_url"],
        "author": item["author"],
        "like_count": item["like_count"],
        "use_pv": item["use_pv"],
        "has_doc": item["has_doc"],
        "parent": item.get("parent") or "",
        "part": item.get("part") or "",
        # 搜索命中时由 `annotate_hits()` 注入（命中的小节 token）；其余情况是空列表
        "matched_parts": list(item.get("matched_parts") or []),
    }


def _load_docs() -> dict[str, dict[str, Any]]:
    """把正文 JSONL 读成 ``id → {doc, truncated}`` 的字典（首次取详情时才读）。

    坏行（不是合法 JSON、缺 ``id``）直接抛错而不是跳过：正文是构建产物，
    出现坏行说明产物被截断或写坏了，静默跳过只会让详情页莫名少一段正文。
    """
    global _docs
    if _docs is None:
        if not DOCS_FILE.is_file():
            raise RuntimeError(
                f"技能正文产物不存在：{DOCS_FILE}；请先运行 "
                "`node scripts/build-skill-catalog.mjs`"
            )
        loaded: dict[str, dict[str, Any]] = {}
        with DOCS_FILE.open(encoding="utf-8") as fp:
            for lineno, line in enumerate(fp, start=1):
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise RuntimeError(f"{DOCS_FILE} 第 {lineno} 行不是合法 JSON：{exc}") from exc
                skill_id = row.get("id")
                if not isinstance(skill_id, str) or not skill_id:
                    raise RuntimeError(f"{DOCS_FILE} 第 {lineno} 行缺少 id")
                loaded[skill_id] = {
                    "doc": row.get("doc") or "",
                    "truncated": bool(row.get("truncated")),
                }
        _docs = loaded
    return _docs


def detail_of(item: dict[str, Any]) -> dict[str, Any]:
    """目录条目 + 正文 → 详情（列表字段 + 版本/规格/评审 + Markdown 正文）。

    ``parts`` 是入口条目的分条导航（详情页里的小节跳转）；分条自己调时它是空列表
    ——分条不再往下拆，它的 ``parent`` 已经指回入口条目。
    """
    payload = summary_of(item)
    body = _load_docs().get(item["id"]) or {"doc": "", "truncated": False}
    payload.update(
        {
            "version": item["version"],
            "result_type": item["result_type"],
            "input_spec": item["input_spec"],
            "output_spec": item["output_spec"],
            "eval_result": item["eval_result"],
            "doc": body["doc"],
            "doc_truncated": body["truncated"],
            "parts": parts_of(item["id"]),
        }
    )
    return payload


def find(skill_id: str) -> dict[str, Any] | None:
    """按 id 取目录条目；不存在返回 None（由路由翻成 404）。

    这里走的是线性查找：1581 条的 dict 列表，一次比较就是几微秒，
    为此建二级索引只会多一处需要维护的缓存。
    """
    for item in catalog()["list"]:
        if item["id"] == skill_id:
            return item
    return None
