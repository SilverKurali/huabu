def _register(client, account="alice", password="secret123"):
    return client.post("/api/auth/register", json={"account": account, "password": password})


def test_register_then_login(client):
    assert _register(client).status_code == 201
    r = client.post("/api/auth/login", json={"account": "alice", "password": "secret123"})
    assert r.status_code == 200
    body = r.json()
    assert body["token"]
    assert body["user"]["account"] == "alice"
    assert body["user"]["credits"] == 0


def test_register_duplicate_account(client):
    _register(client)
    r = _register(client)
    assert r.status_code == 400
    assert r.json()["code"] == "account_exists"


def test_login_wrong_password_and_unknown_account_share_code(client):
    _register(client)
    wrong = client.post("/api/auth/login", json={"account": "alice", "password": "bad"})
    unknown = client.post("/api/auth/login", json={"account": "nobody", "password": "bad"})
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json()["code"] == unknown.json()["code"] == "invalid_credentials"


def test_login_disabled_account_uses_same_code(client):
    from sqlalchemy import update

    _register(client)
    # 通过依赖覆盖拿到测试库会话，直接把账号禁用
    from app.db import get_session
    from app.main import app

    gen = app.dependency_overrides[get_session]()
    try:
        session = next(gen)
        from app.models import User

        session.execute(update(User).where(User.account == "alice").values(status="disabled"))
        session.commit()
    finally:
        gen.close()

    r = client.post("/api/auth/login", json={"account": "alice", "password": "secret123"})
    assert r.status_code == 401
    assert r.json()["code"] == "invalid_credentials"


def test_me_requires_token(client):
    assert client.get("/api/me").status_code == 401
    assert client.get("/api/me", headers={"Authorization": "Bearer bad"}).status_code == 401


def test_me_returns_current_user(client):
    _register(client)
    token = client.post(
        "/api/auth/login", json={"account": "alice", "password": "secret123"}
    ).json()["token"]
    r = client.get("/api/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200
    assert r.json()["account"] == "alice"
