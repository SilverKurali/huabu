"""R77 站内公告：发布 / 列表 / 已读 / 删除。"""

import uuid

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


def test_list_requires_auth(client):
    assert client.get("/api/announcements").status_code == 401


def test_list_empty(client, auth_headers):
    r = client.get("/api/announcements", headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["items"] == []
    assert r.json()["total"] == 0
    assert r.json()["unread"] == 0


def test_admin_create_announcement(client, admin_headers):
    r = client.post(
        "/api/admin/announcements",
        json={"title": "版本更新", "content": "v0.4.0 上线"},
        headers=admin_headers,
    )
    assert r.status_code == 201
    body = r.json()
    assert body["title"] == "版本更新"
    assert body["content"] == "v0.4.0 上线"
    assert "created_at" in body


def test_create_announcement_rejects_empty(client, admin_headers):
    r = client.post(
        "/api/admin/announcements", json={"title": "  ", "content": "x"}, headers=admin_headers
    )
    assert r.status_code == 422
    assert r.json()["code"] == "empty_field"


def test_non_admin_cannot_create(client, auth_headers):
    r = client.post(
        "/api/admin/announcements",
        json={"title": "x", "content": "y"},
        headers=auth_headers,
    )
    assert r.status_code == 403


def test_user_sees_announcement_unread(client, auth_headers, admin_headers):
    client.post(
        "/api/admin/announcements",
        json={"title": "公告A", "content": "内容A"},
        headers=admin_headers,
    )
    r = client.get("/api/announcements", headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["total"] == 1
    assert r.json()["unread"] == 1
    item = r.json()["items"][0]
    assert item["title"] == "公告A"
    assert item["read"] is False


def test_mark_read_and_idempotent(client, auth_headers, admin_headers):
    aid = client.post(
        "/api/admin/announcements",
        json={"title": "公告B", "content": "内容B"},
        headers=admin_headers,
    ).json()["id"]

    assert client.post(f"/api/announcements/{aid}/read", headers=auth_headers).json()["ok"] is True
    # 幂等：重复标记不报错
    assert client.post(f"/api/announcements/{aid}/read", headers=auth_headers).json()["ok"] is True

    r = client.get("/api/announcements", headers=auth_headers)
    assert r.json()["unread"] == 0
    assert r.json()["items"][0]["read"] is True


def test_mark_read_not_found(client, auth_headers):
    r = client.post(f"/api/announcements/{uuid.uuid4()}/read", headers=auth_headers)
    assert r.status_code == 404


def test_admin_delete_announcement(client, auth_headers, admin_headers):
    aid = client.post(
        "/api/admin/announcements",
        json={"title": "要删的", "content": "内容"},
        headers=admin_headers,
    ).json()["id"]

    r = client.delete(f"/api/admin/announcements/{aid}", headers=admin_headers)
    assert r.status_code == 200

    lst = client.get("/api/announcements", headers=auth_headers)
    assert lst.json()["total"] == 0
