"""广场：已分享项目的聚合、排序、搜索、计数、封面。"""

from io import BytesIO


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload_image(client, headers, name="cover.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    r = client.post("/api/upload/image", files={"file": (name, BytesIO(data), "image/png")}, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _share(client, headers, name="我的项目", with_cover=False):
    proj = client.post("/api/projects", json={"name": name}, headers=headers).json()
    if with_cover:
        asset_id = _upload_image(client, headers)
        state = client.get(f"/api/projects/{proj['id']}/canvas", headers=headers).json()
        node = {"id": "image-1", "kind": "image", "title": "封面", "x": 0.0, "y": 0.0,
                "status": "idle", "params": {}, "asset_id": asset_id}
        client.put(f"/api/canvases/{state['canvas_id']}",
                   json={"viewport": {}, "version": state["version"], "nodes": [node], "edges": [], "groups": []},
                   headers=headers)
    token = client.post(f"/api/projects/{proj['id']}/share", headers=headers).json()["share_token"]
    return proj, token


def test_explore_lists_only_shared(auth_headers, client):
    _share(client, auth_headers, "已分享的项目")
    # 未分享的项目
    client.post("/api/projects", json={"name": "私有项目"}, headers=auth_headers)

    page = client.get("/api/explore", headers=auth_headers).json()
    assert page["total"] == 1
    assert page["items"][0]["project_name"] == "已分享的项目"


def test_explore_counts(auth_headers, client):
    proj, token = _share(client, auth_headers, "计数项目")
    bob = _register(client, "bob")
    client.post(f"/api/share/{token}/like", headers=bob)
    client.post(f"/api/share/{token}/favorite", headers=bob)
    client.post(f"/api/share/{token}/comments", json={"content": "好"}, headers=bob)

    item = client.get("/api/explore", headers=auth_headers).json()["items"][0]
    assert (item["like_count"], item["favorite_count"], item["comment_count"]) == (1, 1, 1)


def test_explore_search(auth_headers, client):
    _share(client, auth_headers, "修仙短剧")
    _share(client, auth_headers, "甜宠短剧")

    hit = client.get("/api/explore", params={"q": "修仙"}, headers=auth_headers).json()
    assert hit["total"] == 1
    assert hit["items"][0]["project_name"] == "修仙短剧"


def test_explore_sort_hot_and_latest(auth_headers, client):
    first, token_a = _share(client, auth_headers, "老项目")
    second, _ = _share(client, auth_headers, "新项目")

    # 给老项目点赞，让它热度更高
    bob = _register(client, "bob")
    client.post(f"/api/share/{token_a}/like", headers=bob)

    hot = client.get("/api/explore", params={"sort": "hot"}, headers=auth_headers).json()
    assert hot["items"][0]["project_name"] == "老项目"  # 热度高排前面

    latest = client.get("/api/explore", params={"sort": "latest"}, headers=auth_headers).json()
    assert latest["items"][0]["project_name"] == "新项目"  # 后创建排前面


def test_explore_cover(auth_headers, client):
    proj, token = _share(client, auth_headers, "有封面", with_cover=True)
    item = client.get("/api/explore", headers=auth_headers).json()["items"][0]
    assert item["cover_asset_id"] is not None
    # 封面能通过分享 token 公开读取
    assert client.get(f"/api/share/{token}/assets/{item['cover_asset_id']}").status_code == 200


def test_explore_cover_null_when_no_image(auth_headers, client):
    _share(client, auth_headers, "无封面")
    item = client.get("/api/explore", headers=auth_headers).json()["items"][0]
    assert item["cover_asset_id"] is None
