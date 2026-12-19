"""音色收藏：收藏、列表、取消、幂等。"""


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_favorite_list_unfavorite(auth_headers, client):
    r = client.post(
        "/api/voices/favorites",
        json={"voice_id": "v1", "voice_label": "温柔女声"},
        headers=auth_headers,
    )
    assert r.status_code == 201

    listed = client.get("/api/voices/favorites", headers=auth_headers).json()
    assert len(listed) == 1
    assert listed[0]["voice_id"] == "v1"
    assert listed[0]["voice_label"] == "温柔女声"

    # 取消
    assert client.delete("/api/voices/favorites/v1", headers=auth_headers).status_code == 204
    assert client.get("/api/voices/favorites", headers=auth_headers).json() == []


def test_favorite_idempotent(auth_headers, client):
    client.post("/api/voices/favorites", json={"voice_id": "v1", "voice_label": "a"}, headers=auth_headers)
    r = client.post("/api/voices/favorites", json={"voice_id": "v1", "voice_label": "b"}, headers=auth_headers)
    assert r.status_code == 201
    assert client.get("/api/voices/favorites", headers=auth_headers).json()[0]["voice_id"] == "v1"


def test_unfavorite_missing(auth_headers, client):
    assert client.delete("/api/voices/favorites/nope", headers=auth_headers).status_code == 404


def test_favorite_empty_id(auth_headers, client):
    assert client.post(
        "/api/voices/favorites", json={"voice_id": "  ", "voice_label": "x"}, headers=auth_headers
    ).status_code == 422


def test_favorites_isolated_per_user(auth_headers, client):
    client.post("/api/voices/favorites", json={"voice_id": "v1", "voice_label": "a"}, headers=auth_headers)
    bob = _register(client, "bob")
    assert client.get("/api/voices/favorites", headers=bob).json() == []
