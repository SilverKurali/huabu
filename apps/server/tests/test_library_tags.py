"""素材库标签：设置、标签云、catalog 筛选、权限。"""

from io import BytesIO


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload(client, headers, name="a.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    r = client.post(
        "/api/upload/image", files={"file": (name, BytesIO(data), "image/png")}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def test_set_tags_and_read_catalog(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    r = client.put(
        f"/api/library/{asset_id}/tags", json={"tags": ["风景", " 风景 ", "  ", "人像"]}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["tags"] == ["风景", "人像"]  # trim + 去空 + 去重

    items = client.get("/api/library/catalog", headers=auth_headers).json()["items"]
    item = next(i for i in items if i["id"] == asset_id)
    assert item["tags"] == ["风景", "人像"]


def test_tag_cloud_sorted_by_count(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    a2 = _upload(client, auth_headers, "b.png")
    client.put(f"/api/library/{a1}/tags", json={"tags": ["风景"]}, headers=auth_headers)
    client.put(f"/api/library/{a2}/tags", json={"tags": ["风景", "人像"]}, headers=auth_headers)

    tags = client.get("/api/library/tags", headers=auth_headers).json()
    assert tags == ["风景", "人像"]  # 风景×2 > 人像×1


def test_catalog_tag_filter(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    a2 = _upload(client, auth_headers, "b.png")
    client.put(f"/api/library/{a1}/tags", json={"tags": ["风景"]}, headers=auth_headers)
    client.put(f"/api/library/{a2}/tags", json={"tags": ["人像"]}, headers=auth_headers)

    hit = client.get("/api/library/catalog", params={"tag": "风景"}, headers=auth_headers).json()
    assert hit["total"] == 1
    assert hit["items"][0]["id"] == a1


def test_tag_too_long_rejected(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    r = client.put(
        f"/api/library/{asset_id}/tags", json={"tags": ["x" * 33]}, headers=auth_headers
    )
    assert r.status_code == 422


def test_tag_requires_owner(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    bob = _register(client, "bob")
    assert client.put(
        f"/api/library/{asset_id}/tags", json={"tags": ["x"]}, headers=bob
    ).status_code == 404


def test_tags_empty_clears(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    client.put(f"/api/library/{asset_id}/tags", json={"tags": ["风景"]}, headers=auth_headers)
    client.put(f"/api/library/{asset_id}/tags", json={"tags": []}, headers=auth_headers)
    items = client.get("/api/library/catalog", headers=auth_headers).json()["items"]
    assert next(i for i in items if i["id"] == asset_id)["tags"] == []
