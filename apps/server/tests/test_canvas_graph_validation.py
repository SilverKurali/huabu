"""画布保存的**请求内自洽性**校验：坏图 400，不留 500、不改任何行。

背景（真实备份追加导入暴露）：客户端导入时没有重映射 id，同一份请求里会出现
重复的 ``edge.id`` / ``node.id`` / ``group.id``，或者边指向本次提交之外的节点。
旧实现直接按请求批量 INSERT：重复 id 撞主键 → ``IntegrityError`` → **500**，
前端只显示"网络错误"；悬空端点则会静默落成"幽灵边"。

现在的契约：这类请求在版本 CAS 与任何写入**之前**被拒绝，
返回 ``400 invalid_canvas_graph`` + 中文原因，version 不推进、行数与内容零变化。
正常有效图必须照旧保存成功（本文件最后两条即守护这一点）。
"""

import uuid

import pytest
from sqlalchemy import func, select

from app.models import Canvas, CanvasEdge, CanvasGroup, CanvasNode


def _new_canvas(client, headers) -> tuple[str, int]:
    project = client.post("/api/projects", headers=headers, json={"name": "图校验"}).json()
    state = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    return state["canvas_id"], state["version"]


def _snapshot(session_factory, canvas_id: str) -> dict:
    with session_factory() as session:
        canvas = session.get(Canvas, uuid.UUID(canvas_id))
        return {
            "version": canvas.version,
            "viewport": canvas.viewport_json,
            "nodes": session.scalar(
                select(func.count())
                .select_from(CanvasNode)
                .where(CanvasNode.canvas_id == canvas.id)
            ),
            "edges": session.scalar(
                select(func.count())
                .select_from(CanvasEdge)
                .where(CanvasEdge.canvas_id == canvas.id)
            ),
            "groups": session.scalar(
                select(func.count())
                .select_from(CanvasGroup)
                .where(CanvasGroup.canvas_id == canvas.id)
            ),
        }


def _node(node_id: str) -> dict:
    return {"id": node_id, "kind": "image", "title": node_id, "x": 0, "y": 0, "params": {}}


def _edges(*pairs: tuple[str, str, str]) -> list[dict]:
    return [{"id": eid, "source": src, "target": dst} for eid, src, dst in pairs]


def _put(client, headers, canvas_id: str, body: dict):
    return client.put(f"/api/canvases/{canvas_id}", headers=headers, json=body)


@pytest.mark.parametrize(
    "body_part,expected_text",
    [
        ({"nodes": [_node("n1"), _node("n1")]}, "节点 id 重复"),
        (
            {
                "nodes": [_node("n1"), _node("n2")],
                "edges": _edges(("e1", "n1", "n2"), ("e1", "n2", "n1")),
            },
            "连线 id 重复",
        ),
        (
            {
                "nodes": [_node("n1")],
                "groups": [
                    {"id": "g1", "member_ids": ["n1"]},
                    {"id": "g1", "member_ids": ["n1"]},
                ],
            },
            "分组 id 重复",
        ),
        (
            {"nodes": [_node("n1")], "edges": _edges(("e1", "n1", "ghost"))},
            "端点不在本次提交的节点里",
        ),
        (
            {"nodes": [_node("n1")], "groups": [{"id": "g1", "member_ids": ["n1", "ghost"]}]},
            "引用了不存在的节点",
        ),
    ],
)
def test_invalid_graph_is_rejected_without_any_write(
    client, auth_headers, session_factory, body_part, expected_text
):
    canvas_id, version = _new_canvas(client, auth_headers)
    before = _snapshot(session_factory, canvas_id)

    res = _put(client, auth_headers, canvas_id, {"version": version, **body_part})

    assert res.status_code == 400, res.text
    body = res.json()
    assert body["code"] == "invalid_canvas_graph"
    assert expected_text in body["message"]
    # 零修改：version 不推进，节点/边/分组行数与内容都没变
    assert _snapshot(session_factory, canvas_id) == before


def test_duplicate_edge_id_does_not_500_after_valid_first_save(client, auth_headers, session_factory):
    """先存一张有效图，再用"重复 edge id"的坏图覆盖：必须 400 且保留原图。"""
    canvas_id, version = _new_canvas(client, auth_headers)
    good = {
        "version": version,
        "nodes": [_node("n1"), _node("n2")],
        "edges": _edges(("e1", "n1", "n2")),
    }
    saved = _put(client, auth_headers, canvas_id, good)
    assert saved.status_code == 200, saved.text
    after_good = _snapshot(session_factory, canvas_id)
    assert after_good["edges"] == 1 and after_good["nodes"] == 2

    bad = {
        "version": saved.json()["version"],
        "nodes": [_node("n1"), _node("n2")],
        "edges": _edges(("e1", "n1", "n2"), ("e1", "n2", "n1")),
    }
    res = _put(client, auth_headers, canvas_id, bad)
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "invalid_canvas_graph"
    assert _snapshot(session_factory, canvas_id) == after_good


def test_valid_graph_with_connective_group_still_saves(client, auth_headers, session_factory):
    """正常图（含连线与分组）照旧保存成功，version 照旧 +1。"""
    canvas_id, version = _new_canvas(client, auth_headers)
    body = {
        "version": version,
        "viewport": {"x": 10, "y": 20, "zoom": 1},
        "nodes": [_node("n1"), _node("n2")],
        "edges": _edges(("e1", "n1", "n2")),
        "groups": [{"id": "g1", "name": "组", "member_ids": ["n1", "n2"]}],
    }
    res = _put(client, auth_headers, canvas_id, body)
    assert res.status_code == 200, res.text
    state = res.json()
    assert state["version"] == version + 1
    assert sorted(n["id"] for n in state["nodes"]) == ["n1", "n2"]
    assert [e["id"] for e in state["edges"]] == ["e1"]
    assert state["groups"][0]["member_ids"] == ["n1", "n2"]

    snap = _snapshot(session_factory, canvas_id)
    assert snap["version"] == version + 1
    assert (snap["nodes"], snap["edges"], snap["groups"]) == (2, 1, 1)


def test_valid_graph_without_version_still_saves(client, auth_headers):
    """兼容路径：不传 version（None）时仍然能保存，且版本 +1。"""
    canvas_id, version = _new_canvas(client, auth_headers)
    res = _put(client, auth_headers, canvas_id, {"nodes": [_node("n1")], "edges": []})
    assert res.status_code == 200, res.text
    assert res.json()["version"] == version + 1
