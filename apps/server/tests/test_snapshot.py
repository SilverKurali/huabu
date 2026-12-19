"""画布快照（版本）：保存、列表、回滚、权限。"""

import json
import uuid

from sqlalchemy import select

from app.models import Asset, CanvasNode, User


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _mk_canvas(client, headers, name="我的项目"):
    proj = client.post("/api/projects", json={"name": name}, headers=headers).json()
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    return state["canvas_id"], state["version"]


def _save(client, headers, canvas_id, version, nodes, edges=None, groups=None):
    return client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "version": version, "nodes": nodes, "edges": edges or [], "groups": groups or []},
        headers=headers,
    )


TEXT = {"id": "t1", "kind": "text", "title": "第一场", "x": 0.0, "y": 0.0, "status": "idle", "params": {}}


def _owned_asset_ids(session_factory, count):
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        assets = [
            Asset(
                owner_id=user.id,
                kind="image",
                storage_key=f"{uuid.uuid4().hex}.png",
                mime="image/png",
                bytes=1,
            )
            for _ in range(count)
        ]
        session.add_all(assets)
        session.commit()
        return [str(asset.id) for asset in assets]


def test_snapshot_save_list_restore(auth_headers, client):
    canvas_id, v0 = _mk_canvas(client, auth_headers)
    v1 = _save(client, auth_headers, canvas_id, v0, [TEXT]).json()["version"]

    snap = client.post(
        f"/api/canvases/{canvas_id}/snapshots", json={"name": "初稿"}, headers=auth_headers
    ).json()
    assert snap["name"] == "初稿"

    listed = client.get(f"/api/canvases/{canvas_id}/snapshots", headers=auth_headers).json()
    assert [s["id"] for s in listed] == [snap["id"]]

    # 改坏：清空节点
    v2 = _save(client, auth_headers, canvas_id, v1, []).json()["version"]
    assert v2 > v1

    restored = client.post(
        f"/api/canvases/{canvas_id}/snapshots/{snap['id']}/restore", headers=auth_headers
    ).json()
    assert [n["id"] for n in restored["nodes"]] == ["t1"]
    assert restored["version"] > v2  # 回滚也推进 version


def test_restore_snapshot_does_not_merge_current_result_history(
    auth_headers, client, session_factory
):
    canvas_id, v0 = _mk_canvas(client, auth_headers)
    old_asset, *later_assets = _owned_asset_ids(session_factory, 3)
    old_node = {
        "id": "image-1",
        "kind": "image",
        "title": "快照时的版本",
        "params": {
            "result_versions": [{"asset_id": old_asset}],
            "selected_asset_id": old_asset,
        },
        "asset_id": old_asset,
    }
    v1 = _save(client, auth_headers, canvas_id, v0, [old_node]).json()["version"]
    snap = client.post(
        f"/api/canvases/{canvas_id}/snapshots", json={"name": "旧版本"}, headers=auth_headers
    ).json()

    current_node = dict(old_node)
    current_node["params"] = {
        "result_versions": [{"asset_id": asset_id} for asset_id in [old_asset, *later_assets]],
        "selected_asset_id": later_assets[-1],
    }
    current_node["asset_id"] = later_assets[-1]
    _save(client, auth_headers, canvas_id, v1, [current_node])

    restored = client.post(
        f"/api/canvases/{canvas_id}/snapshots/{snap['id']}/restore", headers=auth_headers
    )
    assert restored.status_code == 200, restored.text
    node = restored.json()["nodes"][0]
    assert node["params"] == old_node["params"]
    assert node["asset_id"] == old_asset
    with session_factory() as session:
        row = session.get(CanvasNode, "image-1")
        assert json.loads(row.params_json) == old_node["params"]
        assert str(row.asset_id) == old_asset


def test_snapshot_list_desc(auth_headers, client):
    canvas_id, v0 = _mk_canvas(client, auth_headers)
    client.post(f"/api/canvases/{canvas_id}/snapshots", json={"name": "a"}, headers=auth_headers)
    client.post(f"/api/canvases/{canvas_id}/snapshots", json={"name": "b"}, headers=auth_headers)

    listed = client.get(f"/api/canvases/{canvas_id}/snapshots", headers=auth_headers).json()
    assert [s["name"] for s in listed] == ["b", "a"]


def test_snapshot_requires_owner(auth_headers, client):
    canvas_id, _ = _mk_canvas(client, auth_headers)
    bob = _register(client, "bob")
    assert client.get(f"/api/canvases/{canvas_id}/snapshots", headers=bob).status_code == 403
    assert client.post(
        f"/api/canvases/{canvas_id}/snapshots", json={"name": "x"}, headers=bob
    ).status_code == 403


def test_restore_snapshot_not_found(auth_headers, client):
    canvas_id, _ = _mk_canvas(client, auth_headers)
    import uuid
    assert client.post(
        f"/api/canvases/{canvas_id}/snapshots/{uuid.uuid4()}/restore", headers=auth_headers
    ).status_code == 404


def test_snapshot_preserves_edges_and_groups(auth_headers, client):
    canvas_id, v0 = _mk_canvas(client, auth_headers)
    img = {"id": "img1", "kind": "image", "title": "图", "x": 0.0, "y": 0.0, "status": "idle", "params": {}}
    vid = {"id": "vid1", "kind": "video", "title": "视频", "x": 200.0, "y": 0.0, "status": "idle", "params": {}}
    edges = [{"id": "e1", "source": "img1", "target": "vid1"}]
    groups = [{"id": "g1", "name": "第一场", "x": 0.0, "y": 0.0, "w": 100.0, "h": 100.0, "member_ids": ["img1", "vid1"]}]
    v1 = _save(client, auth_headers, canvas_id, v0, [img, vid], edges, groups).json()["version"]

    snap = client.post(f"/api/canvases/{canvas_id}/snapshots", json={"name": "成片"}, headers=auth_headers).json()
    _save(client, auth_headers, canvas_id, v1, [])

    restored = client.post(
        f"/api/canvases/{canvas_id}/snapshots/{snap['id']}/restore", headers=auth_headers
    ).json()
    assert {n["id"] for n in restored["nodes"]} == {"img1", "vid1"}
    assert restored["edges"][0]["source"] == "img1"
    assert restored["groups"][0]["member_ids"] == ["img1", "vid1"]
