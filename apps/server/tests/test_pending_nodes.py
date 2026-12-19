"""待生成节点列表（批量生产用）。"""

from io import BytesIO

import pytest

from app.models import Canvas, CanvasNode, Project, User


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload(client, headers):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    return client.post(
        "/api/upload/image", files={"file": ("a.png", BytesIO(data), "image/png")}, headers=headers
    ).json()["asset_id"]


def _mk_project(client, headers, nodes):
    proj = client.post("/api/projects", json={"name": "短剧"}, headers=headers).json()
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    client.put(
        f"/api/canvases/{state['canvas_id']}",
        json={"viewport": {}, "version": state["version"], "nodes": nodes, "edges": [], "groups": []},
        headers=headers,
    )
    return proj["id"]


def _node(id_, kind, params, asset_id=None):
    return {"id": id_, "kind": kind, "title": id_, "x": 0.0, "y": 0.0,
            "status": "idle", "params": params, "asset_id": asset_id}


def test_pending_nodes_lists_media_without_asset(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    proj_id = _mk_project(client, auth_headers, [
        _node("img1", "image", {"model_id": "m1", "prompt": "图"}),
        _node("vid1", "video", {"model_id": "m2", "prompt": "视频"}),
        _node("txt1", "text", {"model_id": "m3", "prompt": "文"}),
        _node("done1", "image", {"model_id": "m1", "prompt": "已完成"}, asset_id=asset_id),
    ])

    r = client.get(f"/api/projects/{proj_id}/pending-nodes", headers=auth_headers)
    assert r.status_code == 200
    body = r.json()
    ids = {item["node_id"] for item in body["items"]}
    assert ids == {"img1", "vid1"}  # 只列无产物的媒体节点，text 与已有产物的不算
    assert body["total"] == 2
    img = next(i for i in body["items"] if i["node_id"] == "img1")
    assert img["model_id"] == "m1"
    assert img["prompt"] == "图"


def test_pending_nodes_requires_owner(auth_headers, client):
    proj_id = _mk_project(client, auth_headers, [_node("img1", "image", {"model_id": "m1"})])
    bob = _register(client, "bob")
    assert client.get(f"/api/projects/{proj_id}/pending-nodes", headers=bob).status_code == 404


def test_pending_nodes_not_found(auth_headers, client):
    import uuid
    assert client.get(
        f"/api/projects/{uuid.uuid4()}/pending-nodes", headers=auth_headers
    ).status_code == 404
