"""项目文件夹：设置、列表返回、权限。"""


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_set_folder_and_list(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "我的项目"}, headers=auth_headers).json()
    assert proj["folder"] == ""

    r = client.put(
        f"/api/projects/{proj['id']}/folder", json={"folder": " 连载中 "}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["folder"] == "连载中"  # trim

    listed = client.get("/api/projects", headers=auth_headers).json()
    assert next(p for p in listed if p["id"] == proj["id"])["folder"] == "连载中"


def test_set_folder_requires_owner(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "我的项目"}, headers=auth_headers).json()
    bob = _register(client, "bob")
    assert client.put(
        f"/api/projects/{proj['id']}/folder", json={"folder": "x"}, headers=bob
    ).status_code == 403


def test_folder_too_long(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "我的项目"}, headers=auth_headers).json()
    assert client.put(
        f"/api/projects/{proj['id']}/folder", json={"folder": "x" * 65}, headers=auth_headers
    ).status_code == 422
