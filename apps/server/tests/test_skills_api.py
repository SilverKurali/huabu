"""``GET /api/skills`` 与 ``GET /api/skills/{id}``：只读技能目录。

为什么需要这组接口：画布技能库窗口要「搜索 + 分类 + 分页 + 详情正文」，不能每次请求
都重新解析 Markdown 源目录，也不能把正文全量下发（平均数 KB/条）。
服务端只读构建产物（``apps/server/app/data``），过滤/排序都在内存里做。

边界（与契约 §4 一致）：

- 两个接口都要登录，未带 token → 401；
- ``q`` 是 ``name``/``description``/``scenario``/``keywords`` 的**字面子串**（``%`` / ``_`` 不当
  通配符，内存过滤不是 SQL ``LIKE``），大小写不敏感，超过 60 字 → 422；
- ``category`` 必须是 14 个 key 之一，未知 key → 422；
- ``page >= 1``、``page_size`` 1..48（默认 24），越界页返回空 items + 真实 total；
- 排序 ``use_pv`` 降、``like_count`` 降、``id`` 升；分类计数始终是全量的 14 条。

用例直接对仓库里的构建产物断言（47 条 MIT 许可 Toonflow 方法论，全部带正文），
因为产物随仓库提交；需要"独立算一遍"的地方在测试里重新实现，不复用被测函数。
"""

import json

from app import skill_catalog

#: 契约 §3 的 9 个分类 + Toonflow 语料新增的 5 个 = 14 个分类，顺序即前端标签栏顺序
#: （前 9 个 key 与顺序对 LibTV 那批条目是冻结的，新增类目只能追加在后面，``other`` 永远最后）
CATEGORY_KEYS = (
    "audio",
    "prompt",
    "shot",
    "script",
    "character",
    "commerce",
    "video",
    "image",
    "director",
    "lighting",
    "narrative",
    "asset",
    "pipeline",
    "other",
)

#: 列表项字段（与客户端 ``SkillSummary`` 同构）
SUMMARY_FIELDS = {
    "id",
    "name",
    "description",
    "category",
    "category_label",
    "node_kind",
    "scenario",
    "cover_url",
    "author",
    "like_count",
    "use_pv",
    "has_doc",
    # 分条关系（长文档切片）：入口条目这两项是空串
    "parent",
    "part",
    # 折叠时注入：本卡片命中的小节 token
    "matched_parts",
}

#: 详情在列表字段之外多出来的字段（客户端 ``SkillDetail``）
DETAIL_FIELDS = SUMMARY_FIELDS | {
    "version",
    "result_type",
    "input_spec",
    "output_spec",
    "eval_result",
    "doc",
    "doc_truncated",
    # 入口条目的分条导航（详情页里的小节跳转）
    "parts",
}

#: 开源发行目录规模：仅保留 MIT 许可的 Toonflow 方法论 47 条
#: （34 篇源文件，其中 workflow/SKILL.md 拆成 1 个入口条 + 13 个分条，全部带正文、0 截断）。
#:
#: 口径（Lead 裁定）：服务端**不折**分条，``total`` 是产物里的条目总数（含 13 条
#: 带 ``parent`` 的分条）。折叠成卡片是**前端渲染**的选择，不能改写 ``total``——
#: 否则 ``sum(categories) == total`` 这条自洽断言在数学上不可能成立。
EXPECTED_TOTAL = 47
EXPECTED_WITH_DOC = 47
EXPECTED_TRUNCATED = 0


def _skills(client, headers, **params):
    return client.get("/api/skills", headers=headers, params=params)


def _blob(item):
    """搜索命中字段的拼接串（改造前服务端只匹配这三个字段）。"""
    return "\n".join(item[field] or "" for field in ("name", "description", "scenario"))


def _searchable(item):
    """服务端**现在**实际匹配的串 = 三个文本字段 + ``keywords`` 词表。"""
    return "\n".join([_blob(item), *[word for word in item.get("keywords") or [] if isinstance(word, str)]])


def _catalog_items():
    return skill_catalog.catalog()["list"]


def test_requires_login(client):
    """目录与详情都要求登录：未带 token 一律 401（不做匿名爬取入口）。"""
    assert client.get("/api/skills").status_code == 401
    assert client.get("/api/skills/whatever").status_code == 401


def test_default_page_shape(client, auth_headers):
    """默认一页：24 条、真实 total、分页回显，列表项字段一个不多一个不少。"""
    res = _skills(client, auth_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert set(body) == {"items", "total", "page", "page_size", "categories"}
    assert body["total"] == EXPECTED_TOTAL
    assert body["page"] == 1
    assert body["page_size"] == 24
    assert len(body["items"]) == 24
    for item in body["items"]:
        assert set(item) == SUMMARY_FIELDS
        assert item["node_kind"] in {"text", "image", "video", "audio"}
        assert isinstance(item["has_doc"], bool)

    # category_label 必须与 categories 里的文案一致（不能出现第二份分类文案）
    labels = {entry["key"]: entry["label"] for entry in body["categories"]}
    for item in body["items"]:
        assert item["category_label"] == labels[item["category"]]


def test_categories_cover_all_14_and_sum_to_total(client, auth_headers):
    """14 个分类全部出现、顺序固定、计数合计等于 total（47，未折叠口径）。"""
    body = _skills(client, auth_headers).json()
    categories = body["categories"]
    assert tuple(entry["key"] for entry in categories) == CATEGORY_KEYS
    for entry in categories:
        assert set(entry) == {"key", "label", "total"}
        assert entry["label"]
        assert isinstance(entry["total"], int) and entry["total"] >= 0
    assert sum(entry["total"] for entry in categories) == EXPECTED_TOTAL
    assert body["total"] == EXPECTED_TOTAL


def test_category_filter_and_pagination(client, auth_headers):
    """按分类过滤：total 等于该分类计数，页内全是该分类；越界页回空。"""
    body = _skills(client, auth_headers, category="shot", page_size=5).json()
    declared = {e["key"]: e["total"] for e in body["categories"]}
    assert body["total"] == declared["shot"]
    assert 0 < body["total"] < EXPECTED_TOTAL
    assert len(body["items"]) == 5
    assert all(item["category"] == "shot" for item in body["items"])

    # 分类计数不受过滤影响：换一个分类，categories 里的数字不变
    other = _skills(client, auth_headers, category="image").json()
    assert {e["key"]: e["total"] for e in other["categories"]} == declared
    assert other["total"] == declared["image"]

    # 越界页：空 items + 该分类的真实 total
    beyond = _skills(client, auth_headers, category="shot", page=999).json()
    assert beyond["items"] == []
    assert beyond["total"] == declared["shot"]


def test_unknown_category_is_422(client, auth_headers):
    """未知分类显式 422：静默忽略会让"筛选没生效"看起来像"这个分类没内容"。"""
    for bad in ("bogus", "", "AUDIO", "全部"):
        res = _skills(client, auth_headers, category=bad)
        assert res.status_code == 422, (bad, res.text)
        assert res.json()["code"] == "unknown_category"


def test_q_hits_and_misses(client, auth_headers):
    """``q`` 命中：total 与目录里自算的一致；不命中：空列表 + total 0。"""
    keyword = "提示词"
    expected = [item for item in _catalog_items() if keyword in _searchable(item)]
    assert expected, "构建产物里应当有含该关键词的技能"

    body = _skills(client, auth_headers, q=keyword, page_size=48).json()
    assert body["total"] == len(expected)
    assert body["items"]
    # ``keywords`` 是只用于检索、不下发到列表响应的字段，所以按目录原条目核验命中来源
    assert all(
        keyword in _searchable(skill_catalog.find(item["id"])) or item["matched_parts"]
        for item in body["items"]
    )

    miss = _skills(client, auth_headers, q="这条技能肯定不存在zzz").json()
    assert miss["total"] == 0
    assert miss["items"] == []


def test_parts_stay_in_list_with_parent(client, auth_headers):
    """分条**留在**列表里：47 条里恰有 13 条带 ``parent``，且都指向存在的入口条目。

    折叠是前端渲染的选择；数据事实必须完整（将来「Agent 检索塞上下文」要取得到）。
    """
    items = _catalog_items()
    parts = [item for item in items if item.get("parent")]
    assert len(parts) == 13, len(parts)
    ids = {item["id"] for item in items}
    for item in parts:
        assert item["parent"] in ids, item["id"]
        assert item["part"], item["id"]
        # 父条目自己不分条（只有一层）
        assert not skill_catalog.find(item["parent"]).get("parent")

    body = _skills(client, auth_headers, page_size=48).json()
    assert body["total"] == EXPECTED_TOTAL
    assert sum(entry["total"] for entry in body["categories"]) == EXPECTED_TOTAL


def test_q_hits_part_title_marks_parent(client, auth_headers):
    """按小节标题能搜到：命中的分条把 token 记到入口条目的 ``matched_parts`` 上。"""
    parts = [item for item in _catalog_items() if item.get("part") == "A5"]
    assert parts, "构建产物里应当有第 A5 条分条"
    part = parts[0]
    # 分条名形如「A5 站位：世界坐标 + 画面坐标」，取小节标题里的一个词来搜
    keyword = "站位"
    assert keyword in part["name"]

    body = _skills(client, auth_headers, q=keyword, page_size=48).json()
    assert body["total"] >= 1
    hit_ids = {item["id"] for item in body["items"]}
    assert part["id"] in hit_ids or part["parent"] in hit_ids
    parent = next(
        (item for item in body["items"] if item["id"] == part["parent"]),
        None,
    )
    if parent is not None:
        # 父条目自己不含「站位」时，靠 matched_parts 告诉前端命中的是哪一节
        assert ("站位" in _blob(parent)) or ("A5" in parent["matched_parts"]), parent


def test_matched_parts_are_backed_by_part_docs(client, auth_headers):
    """补偿断言：``matched_parts`` 必须指得出证据——被标记的分条正文里真有这个词。

    为什么需要它：``test_q_hits_and_misses`` 允许「条目自己不含关键词、但带了
    ``matched_parts``」也算命中（分条折进父条目之后的正常行为）。这条把「带标记」
    翻译回「哪份正文包含关键词」，否则把 ``annotate_hits`` 写成无脑全打标也照样绿。
    """
    for keyword in ("站位", "轴线", "配音", "分镜"):
        body = _skills(client, auth_headers, q=keyword, page_size=48).json()
        for item in body["items"]:
            if not item["matched_parts"]:
                continue
            parts = {entry["part"]: entry for entry in skill_catalog.parts_of(item["id"])}
            assert parts, f"{item['id']} 带了 matched_parts 却没有分条"
            for token in item["matched_parts"]:
                part = parts.get(token)
                assert part is not None, f"{item['id']} 标记了不存在的分条 {token}"
                part_item = skill_catalog.find(part["id"])
                assert part_item is not None, f"分条 {part['id']} 不在目录里"
                haystack = "\n".join([part_item["name"], skill_catalog.detail_of(part_item)["doc"]])
                assert keyword in haystack, (
                    f"{item['id']} 标记 {token} 命中「{keyword}」，"
                    f"但分条 {part['id']} 的标题与正文都没有这个词"
                )


def test_absent_keyword_hits_and_marks_nothing(client, auth_headers):
    """反向不变式：任何标题/正文里都不存在的词，不能凭空命中、更不能打标。

    这是同一处放宽的另一半保险：全打标（不管词在不在）会让上一条也绿，只有
    「不存在的词零命中零标记」能把这种退化钉死。
    """
    keyword = "紫电青霜录"
    assert all(keyword not in _blob(item) for item in _catalog_items()), "构建产物里不该有这个词"
    body = _skills(client, auth_headers, q=keyword).json()
    assert body["total"] == 0
    assert body["items"] == []


def test_q_is_case_insensitive(client, auth_headers):
    """大小写不敏感：同一关键词的小写/大写命中数一致。"""
    lower = _skills(client, auth_headers, q="ai").json()["total"]
    upper = _skills(client, auth_headers, q="AI").json()["total"]
    assert lower == upper
    assert lower > 0


def test_q_is_literal_substring_not_wildcard(client, auth_headers):
    """``%`` / ``_`` 是普通字符：命中数远小于总数，且命中的条目真的含这个字符。"""
    total = len(_catalog_items())
    for wildcard in ("%", "_"):
        expected = [item for item in _catalog_items() if wildcard in _searchable(item)]
        body = _skills(client, auth_headers, q=wildcard, page_size=48).json()
        assert body["total"] == len(expected), wildcard
        assert body["total"] < total, f"{wildcard} 被当成通配符了"
        assert all(
            wildcard in _searchable(skill_catalog.find(item["id"])) or item["matched_parts"]
            for item in body["items"]
        ), wildcard


def test_q_length_limit(client, auth_headers):
    """``q`` 超过 60 字 → 422（中文文案）；正好 60 字 → 200。"""
    too_long = _skills(client, auth_headers, q="a" * 61)
    assert too_long.status_code == 422
    assert too_long.json()["code"] == "invalid_q"
    assert "60" in too_long.json()["message"]
    assert _skills(client, auth_headers, q="a" * 60).status_code == 200


def test_page_out_of_range_keeps_total(client, auth_headers):
    """``page`` 越界：200 + 空 items + 真实 total（不夹到最后一页、不 404）。"""
    res = _skills(client, auth_headers, page=100000)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["items"] == []
    assert body["total"] == EXPECTED_TOTAL
    assert body["page"] == 100000


def test_page_and_page_size_bounds(client, auth_headers):
    """``page >= 1``、``page_size`` 1..48；越界 422（中文文案），合法边界照常返回。"""
    assert _skills(client, auth_headers, page=0).json()["code"] == "invalid_page"
    assert _skills(client, auth_headers, page=-3).status_code == 422
    assert _skills(client, auth_headers, page_size=0).json()["code"] == "invalid_page_size"
    assert _skills(client, auth_headers, page_size=49).status_code == 422
    assert _skills(client, auth_headers, page_size=1000).status_code == 422
    # 文案是给用户看的，必须是中文（pydantic 默认文案是英文，这里刻意换成自己的）
    message = _skills(client, auth_headers, page_size=49).json()["message"]
    assert "48" in message and "page_size" in message

    widest = _skills(client, auth_headers, page_size=48).json()
    assert widest["page_size"] == 48
    assert len(widest["items"]) == min(48, EXPECTED_TOTAL)

    single = _skills(client, auth_headers, page_size=1).json()
    assert single["page_size"] == 1
    assert len(single["items"]) == 1


def test_sorting_is_use_pv_then_like_then_id(client, auth_headers):
    """排序：``use_pv`` 降、``like_count`` 降、``id`` 升（跨页也稳定）。"""
    items = _skills(client, auth_headers, page_size=48).json()["items"]
    assert items, "目录不应为空"

    for prev, cur in zip(items, items[1:]):
        assert prev["use_pv"] >= cur["use_pv"], (prev["id"], cur["id"])
        if prev["use_pv"] == cur["use_pv"]:
            assert prev["like_count"] >= cur["like_count"], (prev["id"], cur["id"])
            if prev["like_count"] == cur["like_count"]:
                assert prev["id"] < cur["id"], (prev["id"], cur["id"])

    # 分页切分与"一次取 48 条"完全一致：翻页不重不漏、顺序不变
    page1 = _skills(client, auth_headers, page=1).json()["items"]
    page2 = _skills(client, auth_headers, page=2).json()["items"]
    assert [item["id"] for item in page1 + page2] == [item["id"] for item in items]


def test_detail_with_doc(client, auth_headers):
    """详情 200：字段齐全、正文非空且不超过 20000 字。"""
    with_doc = next(item for item in _catalog_items() if item["has_doc"])
    res = client.get(f"/api/skills/{with_doc['id']}", headers=auth_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert set(body) == DETAIL_FIELDS
    assert body["id"] == with_doc["id"]
    assert body["has_doc"] is True
    assert body["doc"]
    assert len(body["doc"]) <= 20000
    assert isinstance(body["doc_truncated"], bool)
    assert isinstance(body["result_type"], int)
    assert isinstance(body["version"], str)
    # 列表字段在详情里必须逐字一致（同一份元数据，不是第二份投影）
    for field in ("name", "description", "category", "scenario", "use_pv", "like_count"):
        assert body[field] == with_doc[field]


def test_detail_without_doc(client, auth_headers, tmp_path, monkeypatch):
    """没有正文的技能：``doc`` 空串、``doc_truncated`` False，元数据照常可看。"""
    cat_file = tmp_path / "skill_catalog.json"
    docs_file = tmp_path / "skill_docs.jsonl"
    cat_file.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "source": "synthetic",
                "sources": [],
                "total": 1,
                "categories": [{"key": "shot", "label": "分镜与镜头", "total": 1}],
                "list": [
                    {
                        "id": "synthetic-no-doc",
                        "name": "无正文示例技能",
                        "description": "验证无正文返回空串",
                        "version": "1.0.0",
                        "result_type": 1,
                        "node_kind": "text",
                        "category": "shot",
                        "scenario": "",
                        "input_spec": "",
                        "output_spec": "",
                        "eval_result": "",
                        "cover_url": "",
                        "author": "huabu",
                        "like_count": 0,
                        "use_pv": 0,
                        "source": "toonflow",
                        "keywords": [],
                        "has_doc": False,
                        "doc_chars": 0,
                    }
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    docs_file.write_text("", encoding="utf-8")
    monkeypatch.setattr(skill_catalog, "CATALOG_FILE", cat_file)
    monkeypatch.setattr(skill_catalog, "DOCS_FILE", docs_file)
    skill_catalog.reset_cache()
    try:
        body = client.get("/api/skills/synthetic-no-doc", headers=auth_headers).json()
        assert body["has_doc"] is False
        assert body["doc"] == ""
        assert body["doc_truncated"] is False
    finally:
        skill_catalog.reset_cache()


def test_detail_counts_match_docs_file(client, auth_headers):
    """正文口径统一：有正文的 47 条条目、被截断 0 条，列表与详情文件不能各说各话。"""
    with_doc = [item for item in _catalog_items() if item["has_doc"]]
    assert len(with_doc) == EXPECTED_WITH_DOC

    docs = skill_catalog._load_docs()
    assert len(docs) == EXPECTED_WITH_DOC
    assert set(docs) == {item["id"] for item in with_doc}

    truncated = [item for item in with_doc if docs[item["id"]]["truncated"]]
    assert len(truncated) == EXPECTED_TRUNCATED
    for item in with_doc:
        # doc_chars 就是实际能取到的正文字符数（截断后），两者必须对得上
        assert item["doc_chars"] == len(docs[item["id"]]["doc"])
        assert item["doc_chars"] > 0
    for item in truncated:
        assert item["doc_chars"] == 20000


def test_detail_unknown_id_is_404(client, auth_headers):
    """未知 id → 404（不静默回空对象，否则客户端会渲染一张空卡片）。"""
    res = client.get("/api/skills/0123456789abcdef0123456789abcdef", headers=auth_headers)
    assert res.status_code == 404
    assert res.json()["code"] == "not_found"


def test_detail_doc_matches_build_artifact(client, auth_headers):
    """详情里的正文与产物逐字一致：服务端不做二次加工（不加头、不重排）。"""
    with_doc = next(item for item in _catalog_items() if item["has_doc"])
    body = client.get(f"/api/skills/{with_doc['id']}", headers=auth_headers).json()
    assert body["doc"] == skill_catalog._load_docs()[with_doc["id"]]["doc"]


# --------------------------------------------------------------------------- 检索面
#
# 33 个**真实创作口语**词（与 `docs/verification/skill-search-2026-11-15.md` 同一张表）：
# 这些是用户会真的往搜索框里敲的词，不是从文档标题里抄的。
SEARCH_TERMS = (
    "分镜", "运镜", "景别", "镜头运动", "轴线", "180度", "站位", "走位", "时长", "秒数",
    "台词", "对白", "配音", "微表情", "情绪", "转场", "硬切", "跳切", "连续性", "穿帮",
    "参考图", "首帧", "人物一致性", "光线", "影调", "画幅", "竖屏", "横屏", "道具", "服装",
    "动作衔接", "声音设计", "节奏",
)


def _text_haystack(item):
    """改造前 `search()` 匹配的三个字段（不含 `keywords`）拼成的串。"""
    return "\n".join(item.get(field) or "" for field in ("name", "description", "scenario"))


def test_no_proprietary_liblib_entries_and_empty_keywords_semantics(tmp_path, monkeypatch):
    """开源产物不含第三方搬运 ``liblib`` 条目；无 ``keywords`` 条目只按三文本字段匹配。"""
    liblib = [item for item in _catalog_items() if item.get("source") == "liblib"]
    assert liblib == [], f"开源产物不应包含 liblib 条目，实际仍有 {len(liblib)} 条"

    cat_file = tmp_path / "skill_catalog.json"
    cat_file.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "source": "synthetic",
                "sources": [],
                "total": 2,
                "categories": [{"key": "shot", "label": "分镜与镜头", "total": 2}],
                "list": [
                    {
                        "id": "plain-1",
                        "name": "分镜构图参考",
                        "description": "镜头运动基础说明",
                        "scenario": "",
                        "category": "shot",
                        "node_kind": "text",
                        "cover_url": "",
                        "author": "huabu",
                        "like_count": 0,
                        "use_pv": 10,
                        "has_doc": False,
                        "source": "toonflow",
                        "keywords": [],
                    },
                    {
                        "id": "plain-2",
                        "name": "音频节奏",
                        "description": "环境音效说明",
                        "scenario": "",
                        "category": "shot",
                        "node_kind": "audio",
                        "cover_url": "",
                        "author": "huabu",
                        "like_count": 0,
                        "use_pv": 5,
                        "has_doc": False,
                        "source": "toonflow",
                        "keywords": [],
                    },
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(skill_catalog, "CATALOG_FILE", cat_file)
    skill_catalog.reset_cache()
    try:
        for term in ("分镜", "镜头运动", "环境音", "越轴"):
            expected = [
                item["id"]
                for item in _catalog_items()
                if term.casefold() in _text_haystack(item).casefold()
            ]
            got = [item["id"] for item in skill_catalog.search(q=term)]
            assert got == expected, term
    finally:
        skill_catalog.reset_cache()


def test_keywords_make_methodology_findable():
    """`keywords` 只对 Toonflow 那 47 条生效，且能召回正文里才有的术语。

    「越轴」是典型例子：`workflow/SKILL.md` 的 A5.4 整节在讲它，但入口条目的
    name/description/scenario 里都没有这个词 —— 只有 `keywords` 有。
    """
    toonflow = [item for item in _catalog_items() if item.get("source") == "toonflow"]
    assert len(toonflow) == 47
    assert all(item.get("keywords") for item in toonflow), "方法论条目应当都带检索词"

    hits = skill_catalog.search(q="越轴")
    parents = [item for item in hits if item["id"] == "toonflow-workflow-skill"]
    assert parents, "「越轴」应当命中方法论入口条目"
    parent = parents[0]
    # 三个文本字段里没有，只有 keywords 有 —— 证明命中的确来自扩出来的匹配面
    assert "越轴" not in _text_haystack(parent)
    assert "越轴" in "\n".join(parent["keywords"])


def test_source_filter_segments(client, auth_headers):
    """`source` 分段：只接受 liblib / toonflow，两段之和等于全量，拼错 → 422。"""
    toonflow_total = len([i for i in _catalog_items() if i.get("source") == "toonflow"])
    liblib_total = len([i for i in _catalog_items() if i.get("source") == "liblib"])
    assert toonflow_total == 47
    assert liblib_total == 0

    body = _skills(client, auth_headers, source="toonflow").json()
    assert body["total"] == toonflow_total == 47
    lib = _skills(client, auth_headers, source="liblib").json()
    assert lib["total"] == liblib_total == 0
    assert body["total"] + lib["total"] == EXPECTED_TOTAL
    # 分类计数仍然是全量口径，不跟着来源变
    assert sum(entry["total"] for entry in body["categories"]) == EXPECTED_TOTAL

    # 空串 == 不传：Query 描述承诺「留空返回全部」，第三方按文档发空串必须拿到全量，
    # 而不是莫名其妙吃 422。这里比的是**整份响应**，不只是「没报错」。
    blank = _skills(client, auth_headers, source="")
    assert blank.status_code == 200
    assert blank.json() == _skills(client, auth_headers).json()
    assert blank.json()["total"] == EXPECTED_TOTAL

    # 拼错的来源必须报错：静默当「全部」会让「筛选没生效」看起来像「这条来源没有内容」
    bad = _skills(client, auth_headers, source="liblibxx")
    assert bad.status_code == 422
    assert bad.json()["code"] == "unknown_source"
    # 大小写敏感保持现状：`LIBLIB` 同样 422（严格比宽松好排查）
    assert _skills(client, auth_headers, source="LIBLIB").status_code == 422


def test_matched_parts_are_in_section_order(client, auth_headers):
    """``matched_parts`` 与详情页导航都按**小节号自然序**排，不是命中序/字符串序。

    为什么必须钉住：卡片上那排「命中小节 A0/A3/A12」芯片照这个数组顺序渲染；
    字符串序会把第 12 节排到第 3 节前面（``"A12" < "A3"`` 为真），用户看得见。
    期望值写成具体列表，不做「排过序就行」的弱断言 —— 那样单元素场景也会绿。
    """
    expectations = {"时长": ["A0", "A3", "A12"], "连续性": ["A8", "A12"]}
    for term, want in expectations.items():
        # 必须把**整份命中结果**交给 annotate_hits：标记来自同批结果里的分条，
        # 只传父条目自己会得到空列表（那样等于没测）
        hits = skill_catalog.annotate_hits(skill_catalog.search(q=term))
        parent = next(
            (item for item in hits if item["id"] == "toonflow-workflow-skill"), None
        )
        assert parent is not None, term
        assert parent["matched_parts"] == want, f"{term}：{parent['matched_parts']}"

    # 接口出口（annotate_hits → summary_of → 响应）也不能乱
    body = _skills(client, auth_headers, q="时长", page_size=48).json()
    card = next(item for item in body["items"] if item["id"] == "toonflow-workflow-skill")
    assert card["matched_parts"] == ["A0", "A3", "A12"]

    # 详情页导航：`catalog` 按热度排，`A10` 会排到 `A2` 前面，必须同样按小节号排
    assert [entry["part"] for entry in skill_catalog.parts_of("toonflow-workflow-skill")] == [
        f"A{index}" for index in range(13)
    ]
    assert sorted(["1", "10", "2", "13", "3"], key=skill_catalog._part_order) == [
        "1", "2", "3", "10", "13"
    ]
