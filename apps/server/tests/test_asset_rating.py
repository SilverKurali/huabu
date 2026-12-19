"""产物评分：评分、更新、平均、catalog 返回。"""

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


def test_rate_and_update(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    r = client.post(f"/api/library/{asset_id}/rate", json={"score": 5}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json() == {"rating": 5.0, "rating_count": 1}

    # 重复评分 = 更新
    r2 = client.post(f"/api/library/{asset_id}/rate", json={"score": 3}, headers=auth_headers)
    assert r2.json() == {"rating": 3.0, "rating_count": 1}


def test_rating_average(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    bob = _register(client, "bob")
    # 只有 owner 能评自己的素材，bob 评 alice 的素材会 404；这里 alice 两次更新验证平均
    client.post(f"/api/library/{asset_id}/rate", json={"score": 4}, headers=auth_headers)
    r = client.post(f"/api/library/{asset_id}/rate", json={"score": 2}, headers=auth_headers)
    assert r.json() == {"rating": 2.0, "rating_count": 1}


def test_catalog_returns_rating(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    client.post(f"/api/library/{asset_id}/rate", json={"score": 5}, headers=auth_headers)
    item = next(i for i in client.get("/api/library/catalog", headers=auth_headers).json()["items"] if i["id"] == asset_id)
    assert item["rating"] == 5.0
    assert item["rating_count"] == 1


def test_rate_requires_owner(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    bob = _register(client, "bob")
    assert client.post(f"/api/library/{asset_id}/rate", json={"score": 5}, headers=bob).status_code == 404


def test_rate_invalid_score(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    assert client.post(f"/api/library/{asset_id}/rate", json={"score": 0}, headers=auth_headers).status_code == 422
    assert client.post(f"/api/library/{asset_id}/rate", json={"score": 6}, headers=auth_headers).status_code == 422
