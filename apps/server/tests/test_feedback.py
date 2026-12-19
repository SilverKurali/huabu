"""R76 意见反馈：提交 + 管理列表 + 状态更新。"""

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


def test_create_feedback_ok(client, auth_headers):
    r = client.post(
        "/api/feedback",
        json={"content": "希望支持批量导出", "contact": "alice@example.com"},
        headers=auth_headers,
    )
    assert r.status_code == 201
    body = r.json()
    assert body["content"] == "希望支持批量导出"
    assert body["contact"] == "alice@example.com"
    assert body["status"] == "pending"
    assert "created_at" in body


def test_create_feedback_strips_and_defaults_contact(client, auth_headers):
    # alice 无邮箱，contact 缺省回退为空串
    r = client.post(
        "/api/feedback",
        json={"content": "  界面很棒  "},
        headers=auth_headers,
    )
    assert r.status_code == 201
    assert r.json()["content"] == "界面很棒"
    assert r.json()["contact"] == ""


def test_create_feedback_empty_content_rejected(client, auth_headers):
    r = client.post(
        "/api/feedback", json={"content": "   "}, headers=auth_headers
    )
    assert r.status_code == 422
    assert r.json()["code"] == "empty_content"


def test_create_feedback_requires_auth(client):
    r = client.post("/api/feedback", json={"content": "hi"})
    assert r.status_code == 401


def test_admin_list(client, auth_headers, admin_headers):
    client.post("/api/feedback", json={"content": "第一条反馈"}, headers=auth_headers)
    client.post("/api/feedback", json={"content": "第二条反馈"}, headers=auth_headers)

    r = client.get("/api/admin/feedback", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 2
    assert body["items"][0]["content"] == "第二条反馈"  # 倒序
    assert body["items"][0]["account"] == "alice"


def test_admin_list_forbidden(client, auth_headers):
    assert client.get("/api/admin/feedback", headers=auth_headers).status_code == 403


def test_update_status(client, auth_headers, admin_headers):
    fid = client.post(
        "/api/feedback", json={"content": "待处理"}, headers=auth_headers
    ).json()["id"]

    r = client.put(
        f"/api/admin/feedback/{fid}", json={"status": "resolved"}, headers=admin_headers
    )
    assert r.status_code == 200
    assert r.json()["status"] == "resolved"


def test_update_status_invalid_value(client, auth_headers, admin_headers):
    fid = client.post(
        "/api/feedback", json={"content": "x"}, headers=auth_headers
    ).json()["id"]
    r = client.put(
        f"/api/admin/feedback/{fid}", json={"status": "bogus"}, headers=admin_headers
    )
    assert r.status_code == 422


def test_update_not_found(client, admin_headers):
    r = client.put(
        f"/api/admin/feedback/{uuid.uuid4()}", json={"status": "resolved"}, headers=admin_headers
    )
    assert r.status_code == 404
