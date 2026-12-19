"""复制项目：深拷贝为「xxx 副本」。"""


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _mk_project_with_graph(client, headers, name="我的项目"):
    proj = client.post("/api/projects", json={"name": name}, headers=headers).json()
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    nodes = [
        {"id": "image-1", "kind": "image", "title": "图", "x": 10.0, "y": 20.0, "status": "idle", "params": {}},
        {"id": "video-1", "kind": "video", "title": "视频", "x": 100.0, "y": 200.0, "status": "idle", "params": {}},
    ]
    edges = [{"id": "e1", "source": "image-1", "target": "video-1"}]
    groups = [{"id": "g1", "name": "第一场", "x": 0.0, "y": 0.0, "w": 100.0, "h": 100.0, "member_ids": ["image-1", "video-1"]}]
    client.put(
        f"/api/canvases/{state['canvas_id']}",
        json={"viewport": {}, "version": state["version"], "nodes": nodes, "edges": edges, "groups": groups},
        headers=headers,
    )
    return proj["id"]


def test_copy_project_duplicates_graph(auth_headers, client):
    proj_id = _mk_project_with_graph(client, auth_headers)

    r = client.post(f"/api/projects/{proj_id}/copy", headers=auth_headers)
    assert r.status_code == 201
    copy = r.json()
    assert copy["name"] == "我的项目 副本"
    assert copy["id"] != proj_id

    state = client.get(f"/api/projects/{copy['id']}/canvas", headers=auth_headers).json()
    kinds = {n["kind"] for n in state["nodes"]}
    assert kinds == {"image", "video"}
    # 节点 id 是全局主键，复制必须重生成
    assert "image-1" not in {n["id"] for n in state["nodes"]}
    by_kind = {n["kind"]: n["id"] for n in state["nodes"]}
    edge = state["edges"][0]
    assert edge["source"] == by_kind["image"]
    assert edge["target"] == by_kind["video"]
    assert state["groups"][0]["member_ids"] == [by_kind["image"], by_kind["video"]]
    # 执行态不复制：节点一律 idle
    assert all(n["status"] == "idle" for n in state["nodes"])


def test_copy_project_appears_in_list(auth_headers, client):
    proj_id = _mk_project_with_graph(client, auth_headers)
    client.post(f"/api/projects/{proj_id}/copy", headers=auth_headers)

    projects = client.get("/api/projects", headers=auth_headers).json()
    assert {p["name"] for p in projects} == {"我的项目", "我的项目 副本"}


def test_copy_requires_owner(auth_headers, client):
    proj_id = _mk_project_with_graph(client, auth_headers)
    bob = _register(client, "bob")
    assert client.post(f"/api/projects/{proj_id}/copy", headers=bob).status_code == 403


def test_copy_empty_project(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "空项目"}, headers=auth_headers).json()
    r = client.post(f"/api/projects/{proj['id']}/copy", headers=auth_headers)
    assert r.status_code == 201
    state = client.get(f"/api/projects/{r.json()['id']}/canvas", headers=auth_headers).json()
    assert state["nodes"] == []
