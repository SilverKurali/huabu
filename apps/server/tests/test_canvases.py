from datetime import datetime, timezone
from io import BytesIO

from sqlalchemy import event, select

from app.models import CanvasNode, User


def _project(client, headers, name="P"):
    return client.post("/api/projects", json={"name": name}, headers=headers).json()


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload_image(client, headers):
    response = client.post(
        "/api/upload/image",
        files={"file": ("cover.png", BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 16), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


def _save_nodes(client, headers, project_id, nodes, canvas_id=None):
    if canvas_id is None:
        state = client.get(f"/api/projects/{project_id}/canvas", headers=headers).json()
        canvas_id = state["canvas_id"]
    else:
        state = client.get(f"/api/canvases/{canvas_id}", headers=headers).json()
    response = client.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {},
            "version": state["version"],
            "nodes": nodes,
            "edges": [],
            "groups": [],
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    return canvas_id


def _image_node(node_id, asset_id):
    return {"id": node_id, "kind": "image", "params": {}, "asset_id": asset_id}


def test_project_has_one_canvas_by_default(client, auth_headers):
    p = _project(client, auth_headers)
    r = client.get(f"/api/projects/{p['id']}/canvases", headers=auth_headers)
    assert r.status_code == 200
    assert len(r.json()) == 1
    assert r.json()[0]["name"] == "画布 1"


def test_create_multiple_canvases(client, auth_headers):
    p = _project(client, auth_headers)
    r1 = client.post(
        f"/api/projects/{p['id']}/canvases", json={"name": "画布 2"}, headers=auth_headers
    )
    assert r1.status_code == 201
    r2 = client.post(
        f"/api/projects/{p['id']}/canvases", json={"name": "画布 3"}, headers=auth_headers
    )
    assert r2.status_code == 201
    names = [c["name"] for c in client.get(f"/api/projects/{p['id']}/canvases", headers=auth_headers).json()]
    assert names == ["画布 1", "画布 2", "画布 3"]


def test_canvases_are_isolated(client, auth_headers):
    p = _project(client, auth_headers)
    c1 = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    c2 = client.post(
        f"/api/projects/{p['id']}/canvases", json={"name": "画布 2"}, headers=auth_headers
    ).json()
    client.put(
        f"/api/canvases/{c1['canvas_id']}",
        json={
            "viewport": {},
            "nodes": [{"id": "image-1", "kind": "image", "title": "A", "x": 0, "y": 0, "status": "idle", "params": {}}],
            "edges": [],
        },
        headers=auth_headers,
    )
    client.put(
        f"/api/canvases/{c2['id']}",
        json={
            "viewport": {},
            "nodes": [
                {"id": "image-9", "kind": "image", "title": "B", "x": 0, "y": 0, "status": "idle", "params": {}},
                {"id": "video-1", "kind": "video", "title": "C", "x": 0, "y": 0, "status": "idle", "params": {}},
            ],
            "edges": [],
        },
        headers=auth_headers,
    )
    a = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    assert [n["id"] for n in a["nodes"]] == ["image-1"]


def test_delete_project_cascades(client, auth_headers, session_factory):
    p = _project(client, auth_headers)
    c = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    client.put(
        f"/api/canvases/{c['canvas_id']}",
        json={
            "viewport": {},
            "nodes": [{"id": "image-1", "kind": "image", "title": "A", "x": 0, "y": 0, "status": "idle", "params": {}}],
            "edges": [],
        },
        headers=auth_headers,
    )
    assert client.delete(f"/api/projects/{p['id']}", headers=auth_headers).status_code == 204
    assert client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).status_code == 404
    assert client.get("/api/projects", headers=auth_headers).json() == []
    from app.models import Canvas, CanvasNode, Project

    # 软删除契约：行**保留**，只标记 deleted_at。硬删会撞 tasks.canvas_id /
    # canvas_groups.canvas_id 的真外键（500），也会毁掉历史任务与结算对账。
    with session_factory() as s:
        assert s.query(Project).count() == 1
        assert s.query(Canvas).count() == 1
        assert s.query(CanvasNode).count() == 1
        assert s.query(Project).one().deleted_at is not None
        assert s.query(Canvas).one().deleted_at is not None


def test_cannot_touch_other_users_project(client, auth_headers):
    p = _project(client, auth_headers)
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post("/api/auth/login", json={"account": "bob", "password": "secret123"}).json()["token"]
    bob = {"Authorization": f"Bearer {token}"}
    assert client.get(f"/api/projects/{p['id']}/canvases", headers=bob).status_code == 403
    assert client.post(f"/api/projects/{p['id']}/canvases", json={"name": "x"}, headers=bob).status_code == 403
    assert client.delete(f"/api/projects/{p['id']}", headers=bob).status_code == 403


def test_delete_canvas_and_keep_at_least_one(client, auth_headers, session_factory):
    p = _project(client, auth_headers)
    first = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    second = client.post(
        f"/api/projects/{p['id']}/canvases", json={"name": "画布 2"}, headers=auth_headers
    ).json()

    # 先给第二块画布塞一个节点，验证级联清理
    client.put(
        f"/api/canvases/{second['id']}",
        json={
            "viewport": {},
            "nodes": [{"id": "image-1", "kind": "image", "title": "A", "x": 0, "y": 0, "status": "idle", "params": {}}],
            "edges": [],
        },
        headers=auth_headers,
    )

    assert client.delete(f"/api/canvases/{second['id']}", headers=auth_headers).status_code == 204
    assert client.get(f"/api/canvases/{second['id']}", headers=auth_headers).status_code == 404
    names = [c["name"] for c in client.get(f"/api/projects/{p['id']}/canvases", headers=auth_headers).json()]
    assert names == ["画布 1"]

    # 只剩一块时不允许再删
    r = client.delete(f"/api/canvases/{first['canvas_id']}", headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "last_canvas"

    from app.models import Canvas, CanvasEdge, CanvasNode

    # 软删除契约：节点/边**不删**，只把画布标记 deleted_at（历史任务仍引用它们）
    with session_factory() as s:
        assert s.query(CanvasNode).count() == 1
        assert s.query(CanvasEdge).count() == 0
        assert s.query(Canvas).filter(Canvas.name == "画布 2").one().deleted_at is not None
        assert s.query(Canvas).filter(Canvas.name == "画布 1").one().deleted_at is None


def test_cannot_delete_other_users_canvas(client, auth_headers):
    p = _project(client, auth_headers)
    c = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post("/api/auth/login", json={"account": "bob", "password": "secret123"}).json()["token"]
    r = client.delete(f"/api/canvases/{c['canvas_id']}", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code in (400, 403)


def test_rename_canvas(client, auth_headers):
    p = _project(client, auth_headers)
    c = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    r = client.patch(
        f"/api/canvases/{c['canvas_id']}", json={"name": "第一集"}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["name"] == "第一集"
    names = [x["name"] for x in client.get(f"/api/projects/{p['id']}/canvases", headers=auth_headers).json()]
    assert names == ["第一集"]


def test_rename_rejects_blank(client, auth_headers):
    p = _project(client, auth_headers)
    c = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    r = client.patch(f"/api/canvases/{c['canvas_id']}", json={"name": "   "}, headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_name"


def test_canvas_version_conflict(client, auth_headers):
    p = _project(client, auth_headers)
    c = client.get(f"/api/projects/{p['id']}/canvas", headers=auth_headers).json()
    assert c["version"] == 1

    node = {"id": "image-1", "kind": "image", "title": "A", "x": 0, "y": 0, "status": "idle", "params": {}}
    r1 = client.put(
        f"/api/canvases/{c['canvas_id']}",
        json={"viewport": {}, "nodes": [node], "edges": [], "version": 1},
        headers=auth_headers,
    )
    assert r1.status_code == 200
    assert r1.json()["version"] == 2

    # 另一个窗口拿着 version=1 保存 → 冲突
    r2 = client.put(
        f"/api/canvases/{c['canvas_id']}",
        json={"viewport": {}, "nodes": [], "edges": [], "version": 1},
        headers=auth_headers,
    )
    assert r2.status_code == 409
    assert r2.json()["code"] == "canvas_conflict"

    # 不带 version 的旧客户端仍可写（向后兼容）
    r3 = client.put(
        f"/api/canvases/{c['canvas_id']}",
        json={"viewport": {}, "nodes": [node], "edges": []},
        headers=auth_headers,
    )
    assert r3.status_code == 200


def test_project_list_cover_uses_latest_asset_from_live_canvas(
    client, auth_headers, session_factory
):
    project = _project(client, auth_headers, "封面项目")
    old_asset = _upload_image(client, auth_headers)
    latest_asset = _upload_image(client, auth_headers)
    deleted_asset = _upload_image(client, auth_headers)

    _save_nodes(
        client,
        auth_headers,
        project["id"],
        [_image_node("image-old", old_asset)],
    )
    second = client.post(
        f"/api/projects/{project['id']}/canvases",
        json={"name": "第二画布"},
        headers=auth_headers,
    ).json()
    video_node = {"id": "video-new", "kind": "video", "params": {}, "asset_id": old_asset}
    _save_nodes(
        client,
        auth_headers,
        project["id"],
        [
            _image_node("image-latest", latest_asset),
            _image_node("image-pending", None),
            video_node,
        ],
        second["id"],
    )
    deleted = client.post(
        f"/api/projects/{project['id']}/canvases",
        json={"name": "待删画布"},
        headers=auth_headers,
    ).json()
    _save_nodes(
        client,
        auth_headers,
        project["id"],
        [_image_node("image-deleted", deleted_asset)],
        deleted["id"],
    )
    assert client.delete(f"/api/canvases/{deleted['id']}", headers=auth_headers).status_code == 204

    timestamps = {
        "image-old": datetime(2024, 1, 1, tzinfo=timezone.utc),
        "image-latest": datetime(2024, 1, 3, tzinfo=timezone.utc),
        "image-pending": datetime(2024, 1, 4, tzinfo=timezone.utc),
        "image-deleted": datetime(2024, 1, 5, tzinfo=timezone.utc),
        "video-new": datetime(2024, 1, 6, tzinfo=timezone.utc),
    }
    with session_factory() as session:
        for node in session.scalars(select(CanvasNode)):
            node.updated_at = timestamps[node.id]
        session.commit()

    listed = client.get("/api/projects", headers=auth_headers).json()
    assert listed[0]["cover_asset_id"] == latest_asset


def test_project_list_cover_is_null_without_image_output(client, auth_headers):
    project = _project(client, auth_headers, "无封面项目")
    video_asset = _upload_image(client, auth_headers)
    _save_nodes(
        client,
        auth_headers,
        project["id"],
        [
            _image_node("image-pending", None),
            {"id": "video-1", "kind": "video", "params": {}, "asset_id": video_asset},
        ],
    )

    listed = client.get("/api/projects", headers=auth_headers).json()
    assert listed[0]["cover_asset_id"] is None


def test_project_list_covers_are_isolated_and_use_one_query(
    client, auth_headers, session_factory
):
    projects = [_project(client, auth_headers, f"项目 {index}") for index in range(3)]
    assets = [_upload_image(client, auth_headers) for _ in range(2)]
    for project, asset in zip(projects[:2], assets, strict=True):
        _save_nodes(
            client,
            auth_headers,
            project["id"],
            [_image_node(f"image-{project['name']}", asset)],
        )
    _save_nodes(
        client,
        auth_headers,
        projects[2]["id"],
        [_image_node("image-empty", None)],
    )

    statements = []

    def record(_connection, _cursor, statement, _parameters, _context, _executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    engine = session_factory.kw["bind"]
    event.listen(engine, "before_cursor_execute", record)
    try:
        response = client.get("/api/projects", headers=auth_headers)
    finally:
        event.remove(engine, "before_cursor_execute", record)

    assert response.status_code == 200, response.text
    assert sum("FROM projects" in statement for statement in statements) == 1
    assert sum("FROM canvas_nodes" in statement for statement in statements) == 1
    covers = {item["id"]: item["cover_asset_id"] for item in response.json()}
    assert covers == {
        projects[0]["id"]: assets[0],
        projects[1]["id"]: assets[1],
        projects[2]["id"]: None,
    }


def test_project_list_cover_follows_existing_access_scope(
    client, auth_headers, session_factory
):
    project = _project(client, auth_headers, "权限封面")
    asset = _upload_image(client, auth_headers)
    _save_nodes(
        client,
        auth_headers,
        project["id"],
        [_image_node("image-1", asset)],
    )
    bob = _register(client, "bob")
    assert client.get("/api/projects", headers=bob).json() == []

    added = client.post(
        f"/api/projects/{project['id']}/collaborators",
        json={"account": "bob"},
        headers=auth_headers,
    )
    assert added.status_code == 201, added.text
    collaborated = client.get("/api/projects", headers=bob).json()
    assert [(item["id"], item["cover_asset_id"]) for item in collaborated] == [
        (project["id"], asset)
    ]
    shared_cover = client.get(f"/api/assets/{asset}", headers=bob)
    assert shared_cover.status_code == 200, shared_cover.text
    assert shared_cover.headers["content-type"].startswith("image/png")

    admin = _register(client, "root")
    with session_factory() as session:
        user = session.query(User).filter(User.account == "root").one()
        user.role = "admin"
        session.commit()
    admin_listed = client.get("/api/projects", headers=admin).json()
    assert [(item["id"], item["cover_asset_id"]) for item in admin_listed] == [
        (project["id"], asset)
    ]

    removed = client.delete(
        f"/api/projects/{project['id']}/collaborators/{added.json()['user_id']}",
        headers=auth_headers,
    )
    assert removed.status_code == 204
    assert client.get("/api/projects", headers=bob).json() == []
    assert client.get(f"/api/assets/{asset}", headers=bob).status_code == 403
