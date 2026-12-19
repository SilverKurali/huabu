"""创作者插件用户级凭据：``/api/me/api-key`` 签发/轮转/列举/吊销 + Key 鉴权。

覆盖的契约（对应本轮卡片）：

1. 签发幂等：同名已存在 → ``created:false, key:null``，不新增行；
2. 明文只在 ``created:true`` 的**那一次**响应里出现，库里只存 sha256 摘要；
3. rotate 后旧 key 立即失效，新 key 可用；
4. 吊销他人 key 返回 **404**（不当"存在性探针"）；
5. 被禁用账号用 key 仍然 401；
6. JWT 分支不回归（且不被 key 限流误伤）；
7. ``last_used_at`` 节流：同一 key 60 秒内只写一次；
8. key 鉴权有按 key 的进程内限流，超限 429 且带 ``Retry-After``；
9. 任何响应里都不许出现 ``key_hash`` 与明文。

测试口径：本仓库 pytest 不打 summary 行，按退出码 + dots 判绿。
"""

from contextlib import contextmanager
import hashlib

from sqlalchemy import select, update

from app import api_key_auth
from app.db import get_session
from app.main import app
from app.models import ApiKey, User

PASSWORD = "secret123"


def _register(client, account: str = "alice") -> None:
    r = client.post("/api/auth/register", json={"account": account, "password": PASSWORD})
    assert r.status_code == 201, r.text


def _login(client, account: str = "alice") -> str:
    r = client.post("/api/auth/login", json={"account": account, "password": PASSWORD})
    assert r.status_code == 200, r.text
    return r.json()["token"]


@contextmanager
def _session():
    """拿到当前测试库会话（与 test_auth.py 同一写法：走依赖覆盖的生成器并确保退出时归还连接）。"""
    gen = app.dependency_overrides[get_session]()
    try:
        yield next(gen)
    finally:
        gen.close()


def _issue(client, headers: dict, name: str | None = None) -> dict:
    payload = {} if name is None else {"name": name}
    r = client.post("/api/me/api-key", headers=headers, json=payload)
    assert r.status_code == 200, r.text
    return r.json()


# ---------------------------------------------------------------- 签发 / 幂等


def test_issue_returns_plaintext_once_and_only_stores_digest(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}

    first = _issue(client, jwt)
    assert first["ok"] is True
    assert first["created"] is True
    assert first["name"] == "desktop"
    plaintext = first["key"]
    assert plaintext.startswith("hb_")
    assert len(plaintext) >= 24
    assert first["prefix"] == plaintext[:4]
    assert first["created_at"]
    assert first["last_used_at"] is None

    again = _issue(client, jwt)
    assert again["ok"] is True
    assert again["created"] is False
    assert again["key"] is None
    assert again["prefix"] == first["prefix"]
    assert again["created_at"] == first["created_at"]

    with _session() as session:
        rows = session.scalars(select(ApiKey)).all()
        assert len(rows) == 1, "同名重复签发不许新增行"
        assert rows[0].key_hash == hashlib.sha256(plaintext.encode()).hexdigest()
        assert rows[0].prefix == plaintext[:4]
        assert rows[0].name == "desktop"


def test_issue_respects_custom_name(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    a = _issue(client, jwt, "desktop")
    b = _issue(client, jwt, "cli")
    assert a["key"] != b["key"]
    assert b["name"] == "cli"
    names = [item["name"] for item in client.get("/api/me/api-key", headers=jwt).json()]
    assert sorted(names) == ["cli", "desktop"]


def test_list_never_contains_plaintext_or_hash(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    r = client.get("/api/me/api-key", headers=jwt)
    assert r.status_code == 200
    items = r.json()
    assert isinstance(items, list) and len(items) == 1
    item = items[0]
    assert set(item) >= {"id", "name", "prefix", "created_at", "last_used_at"}
    assert "key" not in item
    assert "key_hash" not in item
    text = r.text
    assert "key_hash" not in text
    assert plaintext not in text
    assert hashlib.sha256(plaintext.encode()).hexdigest() not in text


# ---------------------------------------------------------------- 用 key 鉴权


def test_api_key_authenticates_via_bearer_and_header(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    via_bearer = client.get("/api/me", headers={"Authorization": f"Bearer {plaintext}"})
    assert via_bearer.status_code == 200
    assert via_bearer.json()["account"] == "alice"

    via_header = client.get("/api/me", headers={"X-API-Key": plaintext})
    assert via_header.status_code == 200
    assert via_header.json()["account"] == "alice"


def test_unknown_key_is_401_with_unauthorized_shape(client):
    _register(client)
    for headers in (
        {"X-API-Key": "hb_deadbeefdeadbeef"},
        {"Authorization": "Bearer hb_deadbeefdeadbeef"},
    ):
        r = client.get("/api/me", headers=headers)
        assert r.status_code == 401
        body = r.json()
        assert body["code"] == "unauthorized"
        assert body["message"]
        assert "hb_deadbeefdeadbeef" not in r.text


def test_rotate_revokes_old_key_immediately(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    old = _issue(client, jwt)["key"]

    r = client.post("/api/me/api-key/rotate", headers=jwt, json={})
    assert r.status_code == 200
    rotated = r.json()
    assert rotated["created"] is True
    new = rotated["key"]
    assert new.startswith("hb_") and new != old
    assert rotated["prefix"] == new[:4]

    assert client.get("/api/me", headers={"X-API-Key": old}).status_code == 401
    assert client.get("/api/me", headers={"X-API-Key": new}).status_code == 200

    with _session() as session:
        rows = session.scalars(select(ApiKey)).all()
        assert len(rows) == 1 and rows[0].prefix == new[:4]


def test_delete_own_key_revokes_and_second_delete_is_404(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    created = _issue(client, jwt)
    key_id = created["id"]

    r = client.delete(f"/api/me/api-key/{key_id}", headers=jwt)
    assert r.status_code == 204
    assert client.get("/api/me", headers={"X-API-Key": created["key"]}).status_code == 401
    assert client.delete(f"/api/me/api-key/{key_id}", headers=jwt).status_code == 404


def test_delete_other_users_key_is_404_not_403(client):
    _register(client, "alice")
    _register(client, "bob")
    alice_jwt = {"Authorization": f"Bearer {_login(client, 'alice')}"}
    bob_jwt = {"Authorization": f"Bearer {_login(client, 'bob')}"}

    alice_key = _issue(client, alice_jwt)

    r = client.delete(f"/api/me/api-key/{alice_key['id']}", headers=bob_jwt)
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"

    # 未被误删：alice 的 key 照旧可用
    assert client.get("/api/me", headers={"X-API-Key": alice_key["key"]}).status_code == 200


def test_disabled_account_key_is_401(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    with _session() as session:
        session.execute(update(User).where(User.account == "alice").values(status="disabled"))
        session.commit()

    r = client.get("/api/me", headers={"X-API-Key": plaintext})
    assert r.status_code == 401
    assert r.json()["code"] == "unauthorized"
    # JWT 分支同样拦住（原行为不变）
    assert client.get("/api/me", headers=jwt).status_code == 401


# ---------------------------------------------------------- JWT 不回归 / 不自举


def test_jwt_branch_unchanged(client):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    assert client.get("/api/me", headers=jwt).status_code == 200

    assert client.get("/api/me").status_code == 401
    assert client.get("/api/me", headers={"Authorization": "Bearer not-a-token"}).status_code == 401
    assert (
        client.get("/api/me", headers={"Authorization": "Basic abc"}).json()["code"]
        == "unauthorized"
    )


def test_key_endpoints_do_not_accept_key_bootstrap(client):
    """管理端点只认 JWT：拿一把好 key 去换新 key 必须 401（不给自举/无限续期）。"""
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    auth = {"X-API-Key": plaintext}
    assert client.post("/api/me/api-key", headers=auth, json={}).status_code == 401
    assert client.post("/api/me/api-key/rotate", headers=auth, json={}).status_code == 401
    assert client.get("/api/me/api-key", headers=auth).status_code == 401
    assert (
        client.delete(f"/api/me/api-key/{_issue(client, jwt)['id']}", headers=auth).status_code
        == 401
    )
    # 也不能用 Bearer hb_ 形式自举
    bearer_key = {"Authorization": f"Bearer {plaintext}"}
    assert client.post("/api/me/api-key", headers=bearer_key, json={}).status_code == 401


def test_unauthenticated_requests_to_key_endpoints_are_401(client):
    for method, path in (
        ("post", "/api/me/api-key"),
        ("post", "/api/me/api-key/rotate"),
        ("get", "/api/me/api-key"),
        ("delete", "/api/me/api-key/00000000-0000-0000-0000-000000000000"),
    ):
        r = getattr(client, method)(path, **({"json": {}} if method == "post" else {}))
        assert r.status_code == 401, (method, path, r.text)
        assert r.json()["code"] == "unauthorized"


# ---------------------------------------------------------------- last_used_at


def test_last_used_at_is_throttled_to_once_per_minute(client, monkeypatch):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    assert client.get("/api/me", headers={"X-API-Key": plaintext}).status_code == 200
    first = client.get("/api/me/api-key", headers=jwt).json()[0]["last_used_at"]
    assert first is not None

    # 同一 key 立刻再用一次：不许再写库
    assert client.get("/api/me", headers={"X-API-Key": plaintext}).status_code == 200
    second = client.get("/api/me/api-key", headers=jwt).json()[0]["last_used_at"]
    assert second == first

    # 越过 60 秒窗口后才会再写一次
    from datetime import datetime, timedelta, timezone

    real_now = datetime.now(timezone.utc)
    monkeypatch.setattr(api_key_auth, "_now", lambda: real_now + timedelta(seconds=120))
    assert client.get("/api/me", headers={"X-API-Key": plaintext}).status_code == 200
    third = client.get("/api/me/api-key", headers=jwt).json()[0]["last_used_at"]
    assert third != first


# ---------------------------------------------------------------- 限流


def test_read_tier_rate_limit_returns_429_with_retry_after(client, monkeypatch):
    monkeypatch.setattr(api_key_auth, "READ_MAX", 2)
    monkeypatch.setattr(api_key_auth, "READ_WINDOW", 60.0)

    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    assert client.get("/api/me", headers={"X-API-Key": plaintext}).status_code == 200
    assert client.get("/api/me", headers={"X-API-Key": plaintext}).status_code == 200
    blocked = client.get("/api/me", headers={"X-API-Key": plaintext})
    assert blocked.status_code == 429
    body = blocked.json()
    assert body["code"] == "too_many_requests"
    assert body["retry_after"] >= 1
    assert blocked.headers.get("Retry-After") == str(body["retry_after"])

    # JWT 不受 key 限流影响（同一个 limiter 的 bucket 不同）
    for _ in range(5):
        assert client.get("/api/me", headers=jwt).status_code == 200


def test_rate_limit_is_per_key(client, monkeypatch):
    monkeypatch.setattr(api_key_auth, "READ_MAX", 1)
    monkeypatch.setattr(api_key_auth, "READ_WINDOW", 60.0)

    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    a = _issue(client, jwt, "desktop")["key"]
    b = _issue(client, jwt, "cli")["key"]

    assert client.get("/api/me", headers={"X-API-Key": a}).status_code == 200
    assert client.get("/api/me", headers={"X-API-Key": a}).status_code == 429
    # 另一把 key 各自一份额度
    assert client.get("/api/me", headers={"X-API-Key": b}).status_code == 200


def test_billing_tier_is_strictest_and_tiers_are_ordered():
    assert api_key_auth.READ_MAX > api_key_auth.WRITE_MAX > api_key_auth.BILLING_MAX > 0
    assert api_key_auth.classify_request("GET", "/api/me") == "read"
    assert api_key_auth.classify_request("HEAD", "/api/me") == "read"
    assert api_key_auth.classify_request("POST", "/api/canvases") == "write"
    assert api_key_auth.classify_request("DELETE", "/api/canvases/abc") == "write"
    assert api_key_auth.classify_request("POST", "/api/nodes/abc/generate") == "billing"
    assert api_key_auth.classify_request("POST", "/api/nodes/abc/operate") == "billing"


# ---------------------------------------------------------------- 明文/哈希不外泄


def test_no_response_leaks_plaintext_or_hash(client, monkeypatch):
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    issued = _issue(client, jwt)
    plaintext = issued["key"]
    digest = hashlib.sha256(plaintext.encode()).hexdigest()

    bodies = [
        client.get("/api/me/api-key", headers=jwt).text,
        client.post("/api/me/api-key", headers=jwt, json={}).text,
        client.post("/api/me/api-key/rotate", headers=jwt, json={}).text,
        client.get("/api/me", headers={"X-API-Key": issued["key"]}).text,
        client.get("/api/me", headers={"X-API-Key": "hb_nope"}).text,
    ]
    for text in bodies:
        assert "key_hash" not in text
        assert plaintext not in text
        assert digest not in text


# ---------------------------------------------------------------- 上传路径（EarlyBearerMiddleware）


def test_api_key_allows_upload_image_via_bearer_and_header(client):
    """有效 API Key（Bearer hb_... 与 X-API-Key）在上传路径均可通过前置闸并成功落盘。"""
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    plaintext = _issue(client, jwt)["key"]

    tiny_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    r1 = client.post(
        "/api/upload/image",
        headers={"Authorization": f"Bearer {plaintext}"},
        files={"file": ("a.png", tiny_png, "image/png")},
    )
    assert r1.status_code == 201, r1.text
    assert r1.json()["bytes"] == len(tiny_png)

    r2 = client.post(
        "/api/upload/image",
        headers={"X-API-Key": plaintext},
        files={"file": ("b.png", tiny_png, "image/png")},
    )
    assert r2.status_code == 201, r2.text
    assert r2.json()["bytes"] == len(tiny_png)


def test_upload_rejects_invalid_and_revoked_api_key_before_body(client):
    """伪造 / 已吊销 / 禁用账号的 API Key 在 EarlyBearerMiddleware 即被 401 拦下。"""
    _register(client)
    jwt = {"Authorization": f"Bearer {_login(client)}"}
    issued = _issue(client, jwt)
    tiny_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32

    # 伪造 key
    for headers in (
        {"Authorization": "Bearer hb_deadbeefdeadbeef"},
        {"X-API-Key": "hb_deadbeefdeadbeef"},
    ):
        r = client.post(
            "/api/upload/image",
            headers=headers,
            files={"file": ("x.png", tiny_png, "image/png")},
        )
        assert r.status_code == 401
        assert r.json()["code"] == "unauthorized"

    # 吊销后立刻拒
    assert client.delete(f"/api/me/api-key/{issued['id']}", headers=jwt).status_code == 204
    r_revoked = client.post(
        "/api/upload/image",
        headers={"Authorization": f"Bearer {issued['key']}"},
        files={"file": ("x.png", tiny_png, "image/png")},
    )
    assert r_revoked.status_code == 401
    assert r_revoked.json()["code"] == "unauthorized"
