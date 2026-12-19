"""R73 发件邮箱管理（admin）CRUD + 测试发送。"""

import uuid

import pytest

from app.models import Mailbox, User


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


MAILBOX_PAYLOAD = {
    "name": "main",
    "smtp_host": "smtp.example.com",
    "smtp_port": 587,
    "smtp_username": "sender@example.com",
    "smtp_password": "secret",
    "from_email": "sender@example.com",
    "from_name": "画布",
    "use_tls": True,
    "enabled": True,
}


def test_non_admin_forbidden(client, auth_headers):
    assert client.get("/api/admin/mailboxes", headers=auth_headers).status_code == 403


def test_list_empty(client, admin_headers):
    r = client.get("/api/admin/mailboxes", headers=admin_headers)
    assert r.status_code == 200
    assert r.json()["total"] == 0
    assert r.json()["items"] == []


def test_create_and_list_redacts_password(client, admin_headers):
    r = client.post("/api/admin/mailboxes", json=MAILBOX_PAYLOAD, headers=admin_headers)
    assert r.status_code == 201
    body = r.json()
    assert body["name"] == "main"
    assert "smtp_password" not in body
    assert body["enabled"] is True

    lst = client.get("/api/admin/mailboxes", headers=admin_headers).json()
    assert lst["total"] == 1
    assert "smtp_password" not in lst["items"][0]


def test_update_keeps_password_when_omitted(client, admin_headers, session_factory):
    mid = client.post(
        "/api/admin/mailboxes", json=MAILBOX_PAYLOAD, headers=admin_headers
    ).json()["id"]

    payload = {**MAILBOX_PAYLOAD, "name": "renamed"}
    payload.pop("smtp_password")  # 不传 = 保持原密码
    r = client.put(f"/api/admin/mailboxes/{mid}", json=payload, headers=admin_headers)
    assert r.status_code == 200
    assert r.json()["name"] == "renamed"

    with session_factory() as s:
        m = s.get(Mailbox, uuid.UUID(mid))
        assert m.smtp_password == "secret"


def test_delete(client, admin_headers):
    mid = client.post(
        "/api/admin/mailboxes", json=MAILBOX_PAYLOAD, headers=admin_headers
    ).json()["id"]
    r = client.delete(f"/api/admin/mailboxes/{mid}", headers=admin_headers)
    assert r.status_code == 204
    assert client.get("/api/admin/mailboxes", headers=admin_headers).json()["total"] == 0


def test_test_mailbox_ok(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.mailer.send_test_email", lambda m: None)
    mid = client.post(
        "/api/admin/mailboxes", json=MAILBOX_PAYLOAD, headers=admin_headers
    ).json()["id"]
    r = client.post(f"/api/admin/mailboxes/{mid}/test", headers=admin_headers)
    assert r.status_code == 200
    assert r.json()["ok"] is True


def test_test_mailbox_failure(client, admin_headers, monkeypatch):
    def boom(_mailbox):
        raise RuntimeError("SMTP connect timeout")

    monkeypatch.setattr("app.mailer.send_test_email", boom)
    mid = client.post(
        "/api/admin/mailboxes", json=MAILBOX_PAYLOAD, headers=admin_headers
    ).json()["id"]
    r = client.post(f"/api/admin/mailboxes/{mid}/test", headers=admin_headers)
    assert r.status_code == 502
    assert "SMTP connect timeout" in r.json()["message"]
