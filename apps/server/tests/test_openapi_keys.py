"""开放平台 API Key：创建、列表、认证、删除。"""

import pytest

#: R97+ 对外 API 下线（openapi 路由未挂载）。恢复路由后删掉下面这行即可。
pytestmark = pytest.mark.skip(reason="openapi router unmounted by owner decision")


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_create_list_use_delete(auth_headers, client):
    r = client.post("/api/openapi/keys", json={"name": "生产 Key"}, headers=auth_headers)
    assert r.status_code == 201
    body = r.json()
    assert body["key"].startswith("hb_")
    assert len(body["key"]) == 3 + 40
    assert body["prefix"] == body["key"][:4]
    key_id = body["id"]

    # 列表不含明文/摘要
    listed = client.get("/api/openapi/keys", headers=auth_headers).json()
    assert len(listed) == 1
    assert listed[0]["id"] == key_id
    assert listed[0]["prefix"] == body["prefix"]
    assert "key" not in listed[0]
    assert "key_hash" not in listed[0]

    # 用 Key 调 /me
    me = client.get("/api/openapi/me", headers={"X-API-Key": body["key"]})
    assert me.status_code == 200
    assert me.json()["account"]

    # last_used_at 被刷新
    listed2 = client.get("/api/openapi/keys", headers=auth_headers).json()
    assert listed2[0]["last_used_at"] is not None

    # 删除后 /me 401
    assert client.delete(f"/api/openapi/keys/{key_id}", headers=auth_headers).status_code == 204
    assert client.get("/api/openapi/me", headers={"X-API-Key": body["key"]}).status_code == 401


def test_invalid_key(auth_headers, client):
    assert client.get("/api/openapi/me", headers={"X-API-Key": "hb_deadbeef"}).status_code == 401
    assert client.get("/api/openapi/me").status_code == 401


def test_keys_isolated_per_user(auth_headers, client):
    client.post("/api/openapi/keys", json={"name": "a"}, headers=auth_headers)
    bob = _register(client, "bob")
    assert client.get("/api/openapi/keys", headers=bob).json() == []


def test_delete_requires_owner(auth_headers, client):
    key_id = client.post("/api/openapi/keys", json={"name": "a"}, headers=auth_headers).json()["id"]
    bob = _register(client, "bob")
    assert client.delete(f"/api/openapi/keys/{key_id}", headers=bob).status_code == 404
