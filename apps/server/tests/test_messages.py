"""R81 站内私信：管理员定向发信，用户收信 + 标已读。"""

import pytest

from app.models import User


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def bob_headers(client):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _send(client, admin_headers, account="alice", title="你好", content="正文"):
    return client.post(
        "/api/admin/messages",
        json={"recipient_account": account, "title": title, "content": content},
        headers=admin_headers,
    )


def test_me_messages_requires_auth(client):
    assert client.get("/api/me/messages").status_code == 401


def test_me_messages_empty(client, auth_headers):
    r = client.get("/api/me/messages", headers=auth_headers)
    assert r.status_code == 200
    assert r.json() == {"items": [], "total": 0, "unread": 0}


def test_admin_send_and_recipient_sees_unread(client, auth_headers, admin_headers):
    r = _send(client, admin_headers)
    assert r.status_code == 201
    assert r.json()["title"] == "你好"

    me = client.get("/api/me/messages", headers=auth_headers).json()
    assert me["total"] == 1
    assert me["unread"] == 1
    item = me["items"][0]
    assert item["title"] == "你好"
    assert item["content"] == "正文"
    assert item["read"] is False


def test_admin_send_to_unknown_account(client, admin_headers):
    r = _send(client, admin_headers, account="nobody")
    assert r.status_code == 404
    assert r.json()["code"] == "recipient_not_found"


def test_admin_send_empty_fields(client, auth_headers, admin_headers):
    r = _send(client, admin_headers, title="  ", content="  ")
    assert r.status_code == 422
    assert r.json()["code"] == "empty_field"


def test_admin_endpoints_require_admin(client, auth_headers):
    assert client.get("/api/admin/messages", headers=auth_headers).status_code == 403
    assert (
        client.post(
            "/api/admin/messages",
            json={"recipient_account": "alice", "title": "x", "content": "y"},
            headers=auth_headers,
        ).status_code
        == 403
    )


def test_mark_read_idempotent(client, auth_headers, admin_headers):
    _send(client, admin_headers)
    mid = client.get("/api/me/messages", headers=auth_headers).json()["items"][0]["id"]

    r = client.post(f"/api/me/messages/{mid}/read", headers=auth_headers)
    assert r.status_code == 200

    me = client.get("/api/me/messages", headers=auth_headers).json()
    assert me["unread"] == 0
    assert me["items"][0]["read"] is True

    # 幂等：再标一次仍 ok
    assert client.post(f"/api/me/messages/{mid}/read", headers=auth_headers).status_code == 200


def test_mark_read_wrong_user_forbidden(client, auth_headers, admin_headers, bob_headers):
    _send(client, admin_headers, account="alice")
    mid = client.get("/api/me/messages", headers=auth_headers).json()["items"][0]["id"]

    # bob 不能把发给 alice 的私信标已读，也不泄露其存在
    r = client.post(f"/api/me/messages/{mid}/read", headers=bob_headers)
    assert r.status_code == 404


def test_admin_list_and_delete(client, auth_headers, admin_headers):
    _send(client, admin_headers, account="alice", title="通知1")
    _send(client, admin_headers, account="alice", title="通知2")

    lst = client.get("/api/admin/messages", headers=admin_headers).json()
    assert lst["total"] == 2
    # 倒序：最新在前
    assert lst["items"][0]["title"] == "通知2"
    assert lst["items"][0]["recipient_account"] == "alice"

    r = client.delete(f"/api/admin/messages/{lst['items'][0]['id']}", headers=admin_headers)
    assert r.status_code == 200
    assert client.get("/api/me/messages", headers=auth_headers).json()["total"] == 1


def test_delete_message_not_found(client, admin_headers):
    r = client.delete(
        "/api/admin/messages/00000000-0000-0000-0000-000000000000", headers=admin_headers
    )
    assert r.status_code == 404
