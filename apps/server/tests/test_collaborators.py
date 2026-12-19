"""项目协作者：加/删/列表，协作者读写画布但不能删项目。"""

from io import BytesIO


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload_image(client, headers):
    response = client.post(
        "/api/upload/image",
        files={"file": ("asset.png", BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 16), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


def _mk_project(client, headers):
    proj = client.post("/api/projects", json={"name": "协作短剧"}, headers=headers).json()
    # 拿到默认画布 id
    canvases = client.get(f"/api/projects/{proj['id']}/canvases", headers=headers).json()
    return proj["id"], canvases[0]["id"]


def test_add_list_collaborator(auth_headers, client):
    proj_id, _ = _mk_project(client, auth_headers)
    bob = _register(client, "bob")

    r = client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "bob"}, headers=auth_headers
    )
    assert r.status_code == 201
    assert r.json()["account"] == "bob"

    listed = client.get(f"/api/projects/{proj_id}/collaborators", headers=auth_headers).json()
    assert len(listed) == 1
    assert listed[0]["account"] == "bob"

    # 幂等
    assert client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "bob"}, headers=auth_headers
    ).status_code == 201


def test_collaborator_can_open_canvas_but_not_delete(auth_headers, client):
    proj_id, canvas_id = _mk_project(client, auth_headers)
    bob = _register(client, "bob")
    client.post(f"/api/projects/{proj_id}/collaborators", json={"account": "bob"}, headers=auth_headers)

    # 协作者能打开画布
    assert client.get(f"/api/canvases/{canvas_id}", headers=bob).status_code == 200

    # 协作者的项目出现在列表
    ids = [p["id"] for p in client.get("/api/projects", headers=bob).json()]
    assert proj_id in ids

    # 协作者不能删项目
    assert client.delete(f"/api/projects/{proj_id}", headers=bob).status_code == 403


def test_collaborator_can_keep_project_assets_and_add_own_assets(auth_headers, client):
    proj_id, canvas_id = _mk_project(client, auth_headers)
    owner_asset = _upload_image(client, auth_headers)
    node = {
        "id": "image-1",
        "kind": "image",
        "params": {
            "result_versions": [{"asset_id": owner_asset}],
            "selected_asset_id": owner_asset,
        },
        "asset_id": owner_asset,
    }
    saved = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "nodes": [node], "edges": [], "groups": []},
        headers=auth_headers,
    )
    assert saved.status_code == 200, saved.text

    bob = _register(client, "bob")
    client.post(f"/api/projects/{proj_id}/collaborators", json={"account": "bob"}, headers=auth_headers)
    retained = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "nodes": [node], "edges": [], "groups": []},
        headers=bob,
    )
    assert retained.status_code == 200, retained.text

    bob_asset = _upload_image(client, bob)
    node["params"]["result_versions"].append({"asset_id": bob_asset})
    node["params"]["selected_asset_id"] = bob_asset
    node["asset_id"] = bob_asset
    added = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "nodes": [node], "edges": [], "groups": []},
        headers=bob,
    )
    assert added.status_code == 200, added.text


def test_remove_collaborator_revokes(auth_headers, client):
    proj_id, canvas_id = _mk_project(client, auth_headers)
    bob = _register(client, "bob")
    uid = client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "bob"}, headers=auth_headers
    ).json()["user_id"]

    assert client.delete(
        f"/api/projects/{proj_id}/collaborators/{uid}", headers=auth_headers
    ).status_code == 204

    # 移除后打不开画布
    assert client.get(f"/api/canvases/{canvas_id}", headers=bob).status_code == 403


def test_add_requires_owner(auth_headers, client):
    proj_id, _ = _mk_project(client, auth_headers)
    bob = _register(client, "bob")
    carol = _register(client, "carol")
    assert client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "carol"}, headers=bob
    ).status_code == 403


def test_add_self_or_missing(auth_headers, client):
    proj_id, _ = _mk_project(client, auth_headers)
    assert client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "alice"}, headers=auth_headers
    ).status_code == 400  # 自己是 alice
    assert client.post(
        f"/api/projects/{proj_id}/collaborators", json={"account": "nobody"}, headers=auth_headers
    ).status_code == 404
