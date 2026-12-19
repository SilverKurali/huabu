"""项目级批量导出：聚合项目所有画布产物打包 ZIP。"""

from io import BytesIO


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload(client, headers, name="cover.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    r = client.post(
        "/api/upload/image", files={"file": (name, BytesIO(data), "image/png")}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _mk_project_with_assets(client, headers, name="我的项目"):
    proj = client.post("/api/projects", json={"name": name}, headers=headers).json()
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    asset_id = _upload(client, headers)
    node = {"id": "img1", "kind": "image", "title": "封面", "x": 0.0, "y": 0.0,
            "status": "idle", "params": {}, "asset_id": asset_id}
    client.put(
        f"/api/canvases/{state['canvas_id']}",
        json={"viewport": {}, "version": state["version"], "nodes": [node], "edges": [], "groups": []},
        headers=headers,
    )
    return proj["id"]


def test_project_export_zip(auth_headers, client):
    proj_id = _mk_project_with_assets(client, auth_headers)
    r = client.post(f"/api/export/projects/{proj_id}/export", headers=auth_headers)
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/zip"
    assert int(r.headers["x-exported-count"]) >= 1


def test_project_export_requires_owner(auth_headers, client):
    proj_id = _mk_project_with_assets(client, auth_headers)
    bob = _register(client, "bob")
    assert client.post(f"/api/export/projects/{proj_id}/export", headers=bob).status_code == 403


def test_project_export_empty(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "空项目"}, headers=auth_headers).json()
    r = client.post(f"/api/export/projects/{proj['id']}/export", headers=auth_headers)
    assert r.status_code == 409


def test_project_export_not_found(auth_headers, client):
    import uuid
    assert client.post(
        f"/api/export/projects/{uuid.uuid4()}/export", headers=auth_headers
    ).status_code == 404
