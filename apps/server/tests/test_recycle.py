"""回收站：软删项目/画布的列表与恢复。"""


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _mk_project(client, headers, name="我的项目"):
    return client.post("/api/projects", json={"name": name}, headers=headers).json()


def test_delete_project_then_restore(auth_headers, client):
    proj = _mk_project(client, auth_headers)
    assert client.delete(f"/api/projects/{proj['id']}", headers=auth_headers).status_code == 204

    # 软删后：列表不含、回收站含
    assert client.get("/api/projects", headers=auth_headers).json() == []
    recycle = client.get("/api/recycle", headers=auth_headers).json()
    assert [p["id"] for p in recycle["projects"]] == [proj["id"]]

    # 恢复
    assert client.post(f"/api/recycle/projects/{proj['id']}/restore", headers=auth_headers).status_code == 204

    # 恢复后：列表含、回收站空、旗下画布也恢复
    assert [p["id"] for p in client.get("/api/projects", headers=auth_headers).json()] == [proj["id"]]
    assert client.get("/api/recycle", headers=auth_headers).json()["projects"] == []
    canvases = client.get(f"/api/projects/{proj['id']}/canvases", headers=auth_headers).json()
    assert len(canvases) == 1


def test_delete_canvas_then_restore(auth_headers, client):
    proj = _mk_project(client, auth_headers)
    canvas = client.post(
        f"/api/projects/{proj['id']}/canvases", json={"name": "画布 2"}, headers=auth_headers
    ).json()
    assert client.delete(f"/api/canvases/{canvas['id']}", headers=auth_headers).status_code == 204

    recycle = client.get("/api/recycle", headers=auth_headers).json()
    assert recycle["projects"] == []
    assert [c["id"] for c in recycle["canvases"]] == [canvas["id"]]

    assert client.post(f"/api/recycle/canvases/{canvas['id']}/restore", headers=auth_headers).status_code == 204
    assert client.get("/api/recycle", headers=auth_headers).json()["canvases"] == []
    canvases = client.get(f"/api/projects/{proj['id']}/canvases", headers=auth_headers).json()
    canvas_ids = {c["id"] for c in canvases}
    assert canvas["id"] in canvas_ids
    assert len(canvas_ids) == 2  # 画布 1 + 恢复的画布 2


def test_restore_canvas_requires_project_first(auth_headers, client):
    proj = _mk_project(client, auth_headers)
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=auth_headers).json()
    canvas_id = state["canvas_id"]

    assert client.delete(f"/api/projects/{proj['id']}", headers=auth_headers).status_code == 204

    r = client.post(f"/api/recycle/canvases/{canvas_id}/restore", headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "restore_project_first"


def test_recycle_permission_isolation(auth_headers, client):
    proj = _mk_project(client, auth_headers)
    assert client.delete(f"/api/projects/{proj['id']}", headers=auth_headers).status_code == 204

    bob = _register(client, "bob")
    assert client.get("/api/recycle", headers=bob).json() == {"projects": [], "canvases": []}
    assert client.post(f"/api/recycle/projects/{proj['id']}/restore", headers=bob).status_code == 404


def test_restore_not_deleted(auth_headers, client):
    proj = _mk_project(client, auth_headers)
    r = client.post(f"/api/recycle/projects/{proj['id']}/restore", headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "not_deleted"
