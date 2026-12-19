"""模板市场路由测试：发布 / 列表 / 详情 / 复制 / 点赞 / 取消发布。"""

import uuid


def _register(client, account: str) -> dict:
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _mk_project(client, headers, name="我的项目") -> dict:
    return client.post("/api/projects", json={"name": name}, headers=headers).json()


def _save_canvas(client, headers, canvas_id, nodes, edges=None, groups=None, version=None):
    body = {
        "viewport": {"x": 0, "y": 0, "zoom": 1},
        "nodes": nodes,
        "edges": edges or [],
        "groups": groups or [],
    }
    if version is not None:
        body["version"] = version
    return client.put(f"/api/canvases/{canvas_id}", json=body, headers=headers)


def _mk_project_with_nodes(client, headers, nodes, edges=None, groups=None) -> str:
    """建项目并在首画布写入节点，返回 project_id。"""
    proj = _mk_project(client, headers)
    state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
    _save_canvas(
        client,
        headers,
        state["canvas_id"],
        nodes,
        edges=edges,
        groups=groups,
        version=state["version"],
    )
    return proj["id"]


def _image_node(node_id="image-1", **overrides) -> dict:
    node = {
        "id": node_id,
        "kind": "image",
        "title": "图片节点",
        "x": 10.0,
        "y": 20.0,
        "status": "idle",
        "params": {"prompt": "一只猫"},
    }
    node.update(overrides)
    return node


def test_publish_and_detail(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])

    r = client.post(
        "/api/templates",
        json={"project_id": proj_id, "name": "玄幻修仙模板", "description": "20 集短剧"},
        headers=auth_headers,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["name"] == "玄幻修仙模板"
    assert body["author"] == "alice"
    assert body["canvas_count"] == 1
    assert body["copy_count"] == 0
    assert body["like_count"] == 0
    template_id = body["id"]

    detail = client.get(f"/api/templates/{template_id}", headers=auth_headers).json()
    assert detail["id"] == template_id
    assert detail["name"] == "玄幻修仙模板"
    assert detail["liked"] is False


def test_publish_updates_same_project(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])

    first = client.post(
        "/api/templates",
        json={"project_id": proj_id, "name": "第一版"},
        headers=auth_headers,
    ).json()

    second = client.post(
        "/api/templates",
        json={"project_id": proj_id, "name": "第二版", "description": "更新了"},
        headers=auth_headers,
    ).json()

    # 一项目一模板：再次发布 = 更新，id 不变、name 更新
    assert second["id"] == first["id"]
    assert second["name"] == "第二版"

    lst = client.get("/api/templates", headers=auth_headers).json()
    assert lst["total"] == 1


def test_publish_requires_owner(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])
    bob = _register(client, "bob")

    r = client.post(
        "/api/templates",
        json={"project_id": proj_id, "name": "别人的项目"},
        headers=bob,
    )
    assert r.status_code == 403
    assert r.json()["code"] == "forbidden"


def test_publish_rejects_blank_name(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])
    r = client.post(
        "/api/templates",
        json={"project_id": proj_id, "name": "   "},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_name"


def test_list_search_and_pagination(auth_headers, client):
    for i, name in enumerate(["修仙模板", "甜宠模板", "悬疑模板"]):
        proj_id = _mk_project_with_nodes(
            client, auth_headers, [_image_node(f"image-{i}")]
        )
        client.post(
            "/api/templates",
            json={"project_id": proj_id, "name": name},
            headers=auth_headers,
        )

    all_page = client.get("/api/templates", headers=auth_headers).json()
    assert all_page["total"] == 3

    hit = client.get("/api/templates", params={"q": "修仙"}, headers=auth_headers).json()
    assert hit["total"] == 1
    assert hit["items"][0]["name"] == "修仙模板"

    miss = client.get("/api/templates", params={"q": "不存在的关键词"}, headers=auth_headers).json()
    assert miss["total"] == 0
    assert miss["items"] == []


def test_copy_restores_graph(auth_headers, client):
    nodes = [
        _image_node("image-1"),
        {"id": "video-1", "kind": "video", "title": "视频", "x": 100, "y": 200,
         "status": "idle", "params": {}},
    ]
    edges = [{"id": "e1", "source": "image-1", "target": "video-1"}]
    groups = [{"id": "g1", "name": "第一场", "x": 0, "y": 0, "w": 100, "h": 100,
               "member_ids": ["image-1", "video-1"]}]
    proj_id = _mk_project_with_nodes(client, auth_headers, nodes, edges=edges, groups=groups)

    tpl = client.post(
        "/api/templates", json={"project_id": proj_id, "name": "完整模板"}, headers=auth_headers
    ).json()

    bob = _register(client, "bob")
    r = client.post(f"/api/templates/{tpl['id']}/copy", headers=bob)
    assert r.status_code == 200
    copied = r.json()
    assert copied["project_id"] != proj_id

    state = client.get(
        f"/api/projects/{copied['project_id']}/canvas", headers=bob
    ).json()
    kinds = {n["kind"] for n in state["nodes"]}
    assert kinds == {"image", "video"}
    by_kind = {n["kind"]: n["id"] for n in state["nodes"]}

    # 节点 id 是全局主键，复制必须重生成，不能沿用源项目里的 image-1 / video-1
    assert "image-1" not in {n["id"] for n in state["nodes"]}

    edge = state["edges"][0]
    assert edge["source"] == by_kind["image"]
    assert edge["target"] == by_kind["video"]

    assert state["groups"][0]["member_ids"] == [by_kind["image"], by_kind["video"]]
    # 执行态不还原：复制后节点一律 idle
    assert all(n["status"] == "idle" for n in state["nodes"])

    detail = client.get(f"/api/templates/{tpl['id']}", headers=bob).json()
    assert detail["copy_count"] == 1


def test_like_toggle(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])
    tpl = client.post(
        "/api/templates", json={"project_id": proj_id, "name": "点赞模板"}, headers=auth_headers
    ).json()
    bob = _register(client, "bob")

    like = client.post(f"/api/templates/{tpl['id']}/like", headers=bob).json()
    assert like == {"liked": True, "like_count": 1}

    unlike = client.post(f"/api/templates/{tpl['id']}/like", headers=bob).json()
    assert unlike == {"liked": False, "like_count": 0}


def test_delete_soft(auth_headers, client):
    proj_id = _mk_project_with_nodes(client, auth_headers, [_image_node()])
    tpl = client.post(
        "/api/templates", json={"project_id": proj_id, "name": "待删除"}, headers=auth_headers
    ).json()

    bob = _register(client, "bob")
    assert client.delete(f"/api/templates/{tpl['id']}", headers=bob).status_code == 403

    assert client.delete(f"/api/templates/{tpl['id']}", headers=auth_headers).status_code == 204

    # 软删后列表不再含、详情 404
    assert client.get("/api/templates", headers=auth_headers).json()["total"] == 0
    assert client.get(f"/api/templates/{tpl['id']}", headers=auth_headers).status_code == 404
