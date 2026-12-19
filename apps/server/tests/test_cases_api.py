"""``GET /api/cases``：只读案例目录（标签筛选 + 关键字搜索 + 分页）。

案例是"别人做出来的成片参考"，原站返回的每条都夹着一堆埋点（``recommendOtherRes.utLogMap``）
与内部 id（``ownerId`` / ``ownerUuid`` / ``auditBy`` / ``score``…）。服务端只发构建产物里
**白名单裁过**的字段，所以这里除了功能，还要盯住"内部字段不能漏出来"。

边界（与契约 §4.3 一致）：要求登录；``q`` 匹配 ``name``/``description`` 的字面子串
（``%``/``_`` 不当通配符）；``tag`` 是标签 label 精确匹配，未知 label → 422；
``page >= 1``、``page_size`` 1..48；排序 ``like_count`` 降、``published_at`` 倒序、
``id`` 升序；响应另带全量标签计数。
"""

import re

from app import case_catalog

#: 列表项字段（与客户端 ``CaseSummary`` 同构）
SUMMARY_FIELDS = {
    "id",
    "name",
    "description",
    "cover_url",
    "final_output",
    "author",
    "like_count",
    "tags",
    "published_at",
    # 2026-12-01 起列表项带可选工作流（官方流程 / 将来「把我的画布发布为案例」），
    # 没有流程的条目是显式 null，不是字段缺失。
    "workflow",
}

#: 契约 §2 要求丢弃的原站字段（出现在响应里就是泄漏）
BANNED_KEYS = {
    "recommendOtherRes",
    "utLogMap",
    "ownerId",
    "ownerUuid",
    "auditBy",
    "avatar",
    "snapshotId",
    "projectUuid",
    "isLike",
    "isTop",
    "score",
    "socialMediaUrl",
    "skillTemplateList",
    "skillKeyList",
}

#: 官方示例目录规模：12 条（``apps/server/app/data/case_catalog.json``）
ARTIFACT_TOTAL = 12


def _local_case_total() -> int:
    """旁挂表里收录的官方案例条数（``case_workflows.json`` 的 ``local_cases``）。

    这些是**我们自己的**案例（带工作流），不属于构建产物。两者相加才是目录规模，
    所以这里分开算：产物数量变更仍然会让用例红，加官方案例则自动跟上。
    """
    import json

    from app import case_catalog

    path = case_catalog.WORKFLOW_FILE
    if not path.is_file():
        return 0
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return 0
    return len(payload.get("local_cases") or [])


EXPECTED_TOTAL = ARTIFACT_TOTAL + _local_case_total()

#: 原站日期串形如 ``2026年10月26日 12:13``（有的月份补零、有的不补）
_PUBLISHED_AT = re.compile(r"(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})")


def _cases(client, headers, **params):
    return client.get("/api/cases", headers=headers, params=params)


def _blob(item):
    return "\n".join(item[field] or "" for field in ("name", "description"))


def _publish_key(value):
    match = _PUBLISHED_AT.search(value or "")
    assert match, value
    return tuple(int(part) for part in match.groups())


def _catalog_items():
    return case_catalog.catalog()["list"]


def _all_keys(node, acc):
    """递归收集响应里出现过的所有键名（键级判断，不受字符串内容误报影响）。"""
    if isinstance(node, dict):
        acc.update(node.keys())
        for value in node.values():
            _all_keys(value, acc)
    elif isinstance(node, list):
        for value in node:
            _all_keys(value, acc)
    return acc


def test_requires_login(client):
    assert client.get("/api/cases").status_code == 401


def test_default_page_shape(client, auth_headers):
    """默认一页：24 条、真实 total、分页回显，列表项字段与客户端同构。"""
    res = _cases(client, auth_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert set(body) == {"items", "total", "page", "page_size", "tags"}
    assert body["total"] == EXPECTED_TOTAL
    assert body["page"] == 1
    assert body["page_size"] == 24
    assert len(body["items"]) == min(24, EXPECTED_TOTAL)
    for item in body["items"]:
        assert set(item) == SUMMARY_FIELDS
        assert isinstance(item["tags"], list)
        assert all(isinstance(tag, str) and tag for tag in item["tags"])
        assert isinstance(item["cover_url"], str)
        assert isinstance(item["final_output"], str)
        assert "liblib" not in item["cover_url"]
        assert "liblib" not in item["final_output"]


def test_tags_are_full_catalog_counts(client, auth_headers):
    """标签计数是全量的：``key``/``label`` 同值，计数与按该标签过滤的 total 一致。"""
    body = _cases(client, auth_headers).json()
    tags = body["tags"]
    assert tags, "构建产物里应当有标签"
    for entry in tags:
        assert set(entry) == {"key", "label", "total"}
        assert entry["key"] == entry["label"]
        assert entry["total"] > 0

    top = tags[0]
    filtered = _cases(client, auth_headers, tag=top["label"]).json()
    assert filtered["total"] == top["total"]
    # 计数降序：第一个就是最热标签
    assert tags[0]["total"] >= tags[-1]["total"]


def test_tag_filter(client, auth_headers):
    """按标签精确过滤：页内每条都带该标签，total 等于该标签计数。"""
    tag = _cases(client, auth_headers).json()["tags"][0]["label"]
    body = _cases(client, auth_headers, tag=tag, page_size=48).json()
    assert body["total"] > 0
    assert body["items"]
    assert all(tag in item["tags"] for item in body["items"])

    beyond = _cases(client, auth_headers, tag=tag, page=999).json()
    assert beyond["items"] == []
    assert beyond["total"] == body["total"]


def test_unknown_tag_is_422(client, auth_headers):
    """未知标签 422：标签是枚举值，静默忽略等于骗用户"这个标签没有案例"。"""
    for bad in ("不存在的标签", "", "短片"):
        res = _cases(client, auth_headers, tag=bad)
        assert res.status_code == 422, (bad, res.text)
        assert res.json()["code"] == "unknown_tag"


def test_q_hits_and_misses(client, auth_headers):
    """``q`` 命中：与目录自算的条数一致；不命中：空 items + total 0。"""
    keyword = "剧"
    expected = [item for item in _catalog_items() if keyword in _blob(item)]
    assert expected

    body = _cases(client, auth_headers, q=keyword, page_size=48).json()
    assert body["total"] == len(expected)
    assert all(keyword in _blob(item) for item in body["items"])

    miss = _cases(client, auth_headers, q="这个案例肯定不存在zzz").json()
    assert miss["total"] == 0
    assert miss["items"] == []


def test_q_is_case_insensitive_and_literal(client, auth_headers):
    """大小写不敏感；``%`` / ``_`` 是普通字符（不是 SQL 通配符）。"""
    lower_total = _cases(client, auth_headers, q="ai").json()["total"]
    upper_total = _cases(client, auth_headers, q="AI").json()["total"]
    assert lower_total == upper_total
    assert lower_total > 0

    total = len(_catalog_items())
    for wildcard in ("%", "_"):
        expected = [item for item in _catalog_items() if wildcard in _blob(item)]
        body = _cases(client, auth_headers, q=wildcard, page_size=48).json()
        assert body["total"] == len(expected), wildcard
        assert body["total"] < total, f"{wildcard} 被当成通配符了"


def test_q_length_limit(client, auth_headers):
    """``q`` 超过 60 字 → 422（中文文案）；正好 60 字 → 200。"""
    too_long = _cases(client, auth_headers, q="a" * 61)
    assert too_long.status_code == 422
    assert too_long.json()["code"] == "invalid_q"
    assert _cases(client, auth_headers, q="a" * 60).status_code == 200


def test_page_out_of_range_keeps_total(client, auth_headers):
    res = _cases(client, auth_headers, page=100000)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["items"] == []
    assert body["total"] == EXPECTED_TOTAL
    assert body["page"] == 100000


def test_page_and_page_size_bounds(client, auth_headers):
    """``page >= 1``、``page_size`` 1..48；越界 422（与技能库同一套中文文案）。"""
    assert _cases(client, auth_headers, page=0).json()["code"] == "invalid_page"
    assert _cases(client, auth_headers, page=-1).status_code == 422
    assert _cases(client, auth_headers, page_size=0).json()["code"] == "invalid_page_size"
    assert _cases(client, auth_headers, page_size=49).status_code == 422

    widest = _cases(client, auth_headers, page_size=48).json()
    assert widest["page_size"] == 48
    assert len(widest["items"]) == min(48, EXPECTED_TOTAL)


def test_sorting_is_like_then_published_then_id(client, auth_headers):
    """排序：``like_count`` 降、``published_at`` 倒序、``id`` 升序（跨页稳定）。"""
    items = _cases(client, auth_headers, page_size=48).json()["items"]
    assert items
    for prev, cur in zip(items, items[1:]):
        assert prev["like_count"] >= cur["like_count"], (prev["id"], cur["id"])
        if prev["like_count"] == cur["like_count"]:
            assert _publish_key(prev["published_at"]) >= _publish_key(cur["published_at"])
            if _publish_key(prev["published_at"]) == _publish_key(cur["published_at"]):
                assert prev["id"] < cur["id"]

    page1 = _cases(client, auth_headers, page=1, page_size=5).json()["items"]
    page2 = _cases(client, auth_headers, page=2, page_size=5).json()["items"]
    assert len(page1) == 5 and len(page2) == 5
    assert [item["id"] for item in page1 + page2] == [item["id"] for item in items[:10]]


def test_no_internal_fields_leak(client, auth_headers):
    """响应里不能出现原站埋点/内部 id：键级检查 + 原始文本兜底。"""
    res = _cases(client, auth_headers, page_size=48)
    assert res.status_code == 200, res.text
    leaked = _all_keys(res.json(), set()) & BANNED_KEYS
    assert leaked == set(), leaked
    assert "utLogMap" not in res.text
    assert "ownerId" not in res.text
    assert "sr_final_score" not in res.text


def test_catalog_total_matches_artifact(client, auth_headers):
    """主目录 + 官方案例总数与产物一致，且每条都有 id/name/author（前端卡片必需字段）。"""
    items = _catalog_items()
    assert len(items) == EXPECTED_TOTAL
    assert len({item["id"] for item in items}) == EXPECTED_TOTAL
    for item in items:
        assert item["id"] and item["name"] and item["author"]
