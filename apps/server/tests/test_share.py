"""项目分享：开启/关闭分享、公开只读、公开素材读取。"""

import json
import uuid
from io import BytesIO

from app.models import CanvasNode, Project


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload_image(client, headers, name="frame.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    response = client.post(
        "/api/upload/image",
        files={"file": (name, BytesIO(data), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


def _mk_project_with_asset(client, headers):
    proj = client.post("/api/projects", json={"name": "我的项目"}, headers=headers).json()
    asset_id = _upload_image(client, headers)
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    node = {
        "id": "image-1", "kind": "image", "title": "成片", "x": 10.0, "y": 20.0,
        "status": "idle", "params": {}, "asset_id": asset_id,
    }
    client.put(
        f"/api/canvases/{state['canvas_id']}",
        json={"viewport": {}, "version": state["version"], "nodes": [node], "edges": [], "groups": []},
        headers=headers,
    )
    return proj["id"], asset_id


def test_open_share_is_idempotent_and_publicly_readable(auth_headers, client):
    proj_id, asset_id = _mk_project_with_asset(client, auth_headers)

    first = client.post(f"/api/projects/{proj_id}/share", headers=auth_headers).json()
    second = client.post(f"/api/projects/{proj_id}/share", headers=auth_headers).json()
    assert first["share_token"] == second["share_token"]
    token = first["share_token"]
    assert first["share_url"] == f"/#/share/{token}"

    # 公开只读：不带任何鉴权头
    shared = client.get(f"/api/share/{token}").json()
    assert shared["project_name"] == "我的项目"
    assert len(shared["canvases"]) == 1
    assert shared["canvases"][0]["items"][0]["asset_id"] == asset_id

    # 公开素材：不带鉴权头
    blob = client.get(f"/api/share/{token}/assets/{asset_id}")
    assert blob.status_code == 200
    assert blob.content.startswith(b"\x89PNG")


def test_close_share_invalidates_token(auth_headers, client):
    proj_id, _ = _mk_project_with_asset(client, auth_headers)
    token = client.post(f"/api/projects/{proj_id}/share", headers=auth_headers).json()["share_token"]

    assert client.delete(f"/api/projects/{proj_id}/share", headers=auth_headers).status_code == 204
    assert client.get(f"/api/share/{token}").status_code == 404


def test_share_requires_owner(auth_headers, client):
    proj_id, _ = _mk_project_with_asset(client, auth_headers)
    bob = _register(client, "bob")
    assert client.post(f"/api/projects/{proj_id}/share", headers=bob).status_code == 403
    assert client.delete(f"/api/projects/{proj_id}/share", headers=bob).status_code == 403


def test_shared_asset_must_belong_to_project(auth_headers, client, session_factory):
    proj_id, _ = _mk_project_with_asset(client, auth_headers)
    token = client.post(f"/api/projects/{proj_id}/share", headers=auth_headers).json()["share_token"]

    bob = _register(client, "bob")
    foreign_asset = _upload_image(client, bob, "foreign.png")

    assert client.get(f"/api/share/{token}/assets/{foreign_asset}").status_code == 404


def test_foreign_asset_injection_and_stale_dirty_share_are_rejected(
    auth_headers, client, session_factory
):
    bob = _register(client, "bob")
    foreign_asset = _upload_image(client, bob, "bob-private.png")
    project = client.post("/api/projects", json={"name": "攻击目标"}, headers=auth_headers).json()
    state = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    malicious = {
        "id": "foreign-asset",
        "kind": "image",
        "title": "注入",
        "params": {
            "result_versions": [{"asset_id": foreign_asset}],
            "selected_asset_id": foreign_asset,
        },
        "asset_id": foreign_asset,
    }

    saved = client.put(
        f"/api/canvases/{state['canvas_id']}",
        json={"viewport": {}, "nodes": [malicious], "edges": [], "groups": []},
        headers=auth_headers,
    )
    assert saved.status_code == 400, saved.text
    assert saved.json()["code"] == "invalid_asset_reference"
    with session_factory() as session:
        assert session.get(CanvasNode, "foreign-asset") is None
        session.add(
            CanvasNode(
                id="foreign-asset",
                canvas_id=uuid.UUID(state["canvas_id"]),
                kind="image",
                asset_id=uuid.UUID(foreign_asset),
                params_json=json.dumps(malicious["params"]),
            )
        )
        session.commit()

    token = client.post(
        f"/api/projects/{project['id']}/share", headers=auth_headers
    ).json()["share_token"]
    public = client.get(f"/api/share/{token}/assets/{foreign_asset}")
    assert public.status_code == 404


def test_unknown_token_returns_404(client):
    assert client.get("/api/share/does-not-exist").status_code == 404


def test_share_token_persists_on_project(auth_headers, client, session_factory):
    proj_id, _ = _mk_project_with_asset(client, auth_headers)
    token = client.post(f"/api/projects/{proj_id}/share", headers=auth_headers).json()["share_token"]
    with session_factory() as session:
        project = session.get(Project, uuid.UUID(proj_id))
        assert project.share_token == token


def _share(client, headers):
    proj_id, _ = _mk_project_with_asset(client, headers)
    token = client.post(f"/api/projects/{proj_id}/share", headers=headers).json()["share_token"]
    return proj_id, token


def test_comments_post_reply_and_list(auth_headers, client):
    _, token = _share(client, auth_headers)
    bob = _register(client, "bob")

    assert client.get(f"/api/share/{token}/comments").json() == []

    c1 = client.post(f"/api/share/{token}/comments", json={"content": "太棒了"}, headers=bob).json()
    assert c1["author"] == "bob"
    assert c1["parent_id"] is None

    c2 = client.post(
        f"/api/share/{token}/comments", json={"content": "回复", "parent_id": c1["id"]}, headers=bob
    ).json()
    assert c2["parent_id"] == c1["id"]

    comments = client.get(f"/api/share/{token}/comments").json()
    assert len(comments) == 2
    assert [c["author"] for c in comments] == ["bob", "bob"]


def test_comment_validation(auth_headers, client):
    _, token = _share(client, auth_headers)
    bob = _register(client, "bob")

    assert client.post(f"/api/share/{token}/comments", json={"content": "  "}, headers=bob).status_code == 400
    assert client.post(
        f"/api/share/{token}/comments",
        json={"content": "x", "parent_id": "00000000-0000-0000-0000-000000000000"},
        headers=bob,
    ).status_code == 400
    assert client.post(f"/api/share/{token}/comments", json={"content": "x"}).status_code == 401


def test_like_and_favorite_toggle(auth_headers, client):
    _, token = _share(client, auth_headers)
    bob = _register(client, "bob")

    assert client.post(f"/api/share/{token}/like", headers=bob).json() == {"liked": True, "like_count": 1}
    assert client.post(f"/api/share/{token}/like", headers=bob).json() == {"liked": False, "like_count": 0}
    assert client.post(f"/api/share/{token}/favorite", headers=bob).json() == {
        "favorited": True,
        "favorite_count": 1,
    }


def test_share_detail_counts_and_me(auth_headers, client):
    _, token = _share(client, auth_headers)
    bob = _register(client, "bob")

    client.post(f"/api/share/{token}/like", headers=bob)
    client.post(f"/api/share/{token}/favorite", headers=bob)
    client.post(f"/api/share/{token}/comments", json={"content": "好"}, headers=bob)

    detail = client.get(f"/api/share/{token}").json()
    assert detail["like_count"] == 1
    assert detail["favorite_count"] == 1
    assert detail["comment_count"] == 1

    assert client.get(f"/api/share/{token}/me", headers=bob).json() == {"liked": True, "favorited": True}
