"""案例工作流（``app/data/case_workflows.json``）：旁挂合并、校验与下发。

案例库原本只有成片与封面，点「插入」只能得到一个提示词节点。要让「把这条流程放到
画布」成立，数据里必须有 ``nodes + edges``——主目录 ``case_catalog.json`` 是构建产物，
重新构建会整份覆盖，所以工作流住在一个独立旁挂表里，加载期合并。

这里盯四件事：① 合法工作流能合进来并随列表下发 ② 脏数据被丢掉而不是让整个案例库
报错 ③ 未知 case_id 跳过（目录重建后 id 会变）④ 官方案例带来的新标签计入标签计数。
"""

import json

import pytest

from app import case_catalog


def _write_sidecar(path, payload):
    """把内容写进旁挂表（``path`` 是 fixture 给的最终文件名，不再拼目录）。"""
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return path


@pytest.fixture()
def sidecar(tmp_path, monkeypatch):
    """把旁挂表指向临时文件；每个用例自己写内容。"""
    path = tmp_path / "case_workflows.json"
    monkeypatch.setattr(case_catalog, "WORKFLOW_FILE", path)
    case_catalog.reset_cache()
    yield path
    case_catalog.reset_cache()


def test_shipped_sidecar_has_official_flows():
    """仓库自带的旁挂表：两条官方流程都能合进来，且连线下标都在范围内。"""
    case_catalog.reset_cache()
    items = case_catalog.catalog()["list"]
    flows = [item for item in items if item.get("workflow")]
    assert len(flows) >= 2
    for item in flows:
        workflow = item["workflow"]
        count = len(workflow["nodes"])
        assert count >= 2
        assert workflow["nodes"], item["id"]
        for source, target in workflow["edges"]:
            assert 0 <= source < count and 0 <= target < count
            assert source != target
        for node in workflow["nodes"]:
            assert node["kind"] in case_catalog.WORKFLOW_KINDS
            assert node["title"].strip()


def test_cases_without_flow_have_null_workflow():
    """主目录的示例案例没有工作流，显式 null（客户端不必猜字段缺失）。"""
    case_catalog.reset_cache()
    plain = [item for item in case_catalog.catalog()["list"] if not item.get("workflow")]
    assert plain
    assert all(case_catalog.summary_of(item)["workflow"] is None for item in plain[:20])


def test_unknown_case_id_is_skipped(sidecar):
    """目录重建后 id 变了 → 这条跳过，绝不能让整个案例库起不来。"""
    _write_sidecar(sidecar, {
        "schema_version": 1,
        "workflows": [{
            "case_id": "no-such-case-id",
            "nodes": [{"kind": "text", "title": "x", "prompt": ""}],
            "edges": [],
        }],
    })
    case_catalog.reset_cache()
    items = case_catalog.catalog()["list"]
    assert all("workflow" not in item for item in items if item["id"] != "official-text-image-video"
               or "workflow" in item)


def test_dirty_workflow_is_dropped(sidecar):
    """品类不在白名单 / 连线越界 / 自环 —— 三种脏数据都丢掉，不抛异常。"""
    _write_sidecar(sidecar, {
        "schema_version": 1,
        "local_cases": [
            {"id": "bad-kind", "workflow": {
                "nodes": [{"kind": "wormhole", "title": "x", "prompt": ""}], "edges": []}},
            {"id": "bad-edge", "workflow": {
                "nodes": [{"kind": "text", "title": "a", "prompt": ""},
                          {"kind": "image", "title": "b", "prompt": ""}],
                "edges": [[0, 5]]}},
            {"id": "self-loop", "workflow": {
                "nodes": [{"kind": "text", "title": "a", "prompt": ""}], "edges": [[0, 0]]}},
            {"id": "no-title", "workflow": {
                "nodes": [{"kind": "text", "title": "  ", "prompt": ""}], "edges": []}},
        ],
    })
    case_catalog.reset_cache()
    ids = {item["id"] for item in case_catalog.catalog()["list"]}
    for bad in ("bad-kind", "bad-edge", "self-loop", "no-title"):
        assert bad not in ids


def test_local_case_brings_new_tag_with_count(sidecar):
    """官方案例带来的新标签要进标签栏，且计数按全部条目重算。"""
    _write_sidecar(sidecar, {
        "schema_version": 1,
        "local_cases": [{
            "id": "official-x", "name": "官方示例", "description": "", "tags": ["官方流程"],
            "workflow": {"nodes": [{"kind": "text", "title": "a", "prompt": ""},
                                   {"kind": "image", "title": "b", "prompt": ""}],
                         "edges": [[0, 1]]},
        }],
    })
    case_catalog.reset_cache()
    labels = {entry["label"]: entry["total"] for entry in case_catalog.tags()}
    assert labels["官方流程"] >= 1
    # 主目录原有标签的计数也要跟着重算，不能是 0
    assert max(labels.values()) > 1


def test_missing_sidecar_still_loads(sidecar, tmp_path, monkeypatch):
    """旁挂表不存在 = 没有工作流，案例库照常可用。"""
    monkeypatch.setattr(case_catalog, "WORKFLOW_FILE", tmp_path / "nope.json")
    case_catalog.reset_cache()
    items = case_catalog.catalog()["list"]
    assert len(items) >= 12
    assert all(not item.get("workflow") for item in items)


def test_api_sends_workflow_for_official_flow(client, auth_headers):
    """``GET /api/cases`` 把工作流下发给已登录用户。"""
    case_catalog.reset_cache()
    # 按新标签过滤：官方案例 like_count 为 0，按默认排序排在带点赞的示例案例之后，
    # 用标签取它们同时也验证了「旁挂表带来的新标签能当筛选条件用」。
    resp = client.get("/api/cases?tag=官方流程&page_size=48", headers=auth_headers)
    assert resp.status_code == 200
    item = next(
        (i for i in resp.json()["items"] if i.get("workflow")),
        None,
    )
    assert item is not None
    workflow = item["workflow"]
    assert workflow["nodes"] and isinstance(workflow["edges"], list)
    assert set(workflow["nodes"][0]) == {"kind", "title", "prompt"}
    assert set(item) == {
        "id", "name", "description", "cover_url", "final_output", "author",
        "like_count", "tags", "published_at", "workflow",
    }
