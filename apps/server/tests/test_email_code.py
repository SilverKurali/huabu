"""R73 邮箱验证码 + 注册完整流程（依赖 email_verification_enabled=True）。"""

import pytest

from app import captcha
from app.models import Mailbox, User


@pytest.fixture()
def verification_on(monkeypatch):
    """开启完整邮箱验证码 + 人机验证路径。"""
    monkeypatch.setattr("app.config.settings.email_verification_enabled", True)


@pytest.fixture()
def mock_mailer(monkeypatch):
    sent = {}

    def fake_send(_mailbox, to, code):
        sent["to"] = to
        sent["code"] = code

    monkeypatch.setattr("app.mailer.send_verification_email", fake_send)
    return sent


@pytest.fixture()
def mailbox(session_factory):
    with session_factory() as s:
        m = Mailbox(
            name="main",
            smtp_host="smtp.example.com",
            smtp_username="u",
            smtp_password="p",
            from_email="from@example.com",
            enabled=True,
        )
        s.add(m)
        s.commit()
        return m.id


def test_captcha_endpoint(client, verification_on):
    r = client.get("/api/auth/captcha")
    assert r.status_code == 200
    data = r.json()
    assert data["captcha_id"]
    assert data["svg"].startswith("data:image/svg+xml;base64,")
    assert data["expires_in"] == 300


def test_send_email_code_success(client, verification_on, mailbox, mock_mailer):
    r = client.post("/api/auth/send-email-code", json={"email": "new@example.com"})
    assert r.status_code == 200
    assert r.json()["ok"] is True
    assert mock_mailer["to"] == "new@example.com"
    assert len(mock_mailer["code"]) == 6


def test_send_email_code_taken(client, verification_on, mailbox, session_factory):
    with session_factory() as s:
        s.add(User(account="alice", password_hash="x", email="alice@example.com"))
        s.commit()
    r = client.post("/api/auth/send-email-code", json={"email": "alice@example.com"})
    assert r.status_code == 400
    assert r.json()["code"] == "email_taken"


def test_send_email_code_no_mailbox(client, verification_on):
    r = client.post("/api/auth/send-email-code", json={"email": "new@example.com"})
    assert r.status_code == 503
    assert r.json()["code"] == "mailbox_unavailable"


def test_register_full_flow(client, verification_on, mailbox, mock_mailer):
    client.post("/api/auth/send-email-code", json={"email": "bob@example.com"})
    code = mock_mailer["code"]
    captcha_id, _svg, answer = captcha.generate_captcha()

    r = client.post(
        "/api/auth/register",
        json={
            "account": "bob",
            "email": "bob@example.com",
            "phone": "13800138000",
            "password": "secret123",
            "email_code": code,
            "captcha_id": captcha_id,
            "captcha_answer": answer,
        },
    )
    assert r.status_code == 201
    data = r.json()
    assert data["account"] == "bob"
    assert data["email"] == "bob@example.com"
    assert data["phone"] == "13800138000"


def test_register_wrong_email_code(client, verification_on, mailbox):
    captcha_id, _svg, answer = captcha.generate_captcha()
    r = client.post(
        "/api/auth/register",
        json={
            "account": "carol",
            "email": "carol@example.com",
            "password": "secret123",
            "email_code": "000000",
            "captcha_id": captcha_id,
            "captcha_answer": answer,
        },
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_code_invalid"


def test_register_wrong_captcha(client, verification_on, mailbox):
    r = client.post(
        "/api/auth/register",
        json={
            "account": "dave",
            "email": "dave@example.com",
            "password": "secret123",
            "email_code": "123456",
            "captcha_id": "nonexistent",
            "captcha_answer": "abcd",
        },
    )
    assert r.status_code == 400
    assert r.json()["code"] == "captcha_invalid"


def test_register_bad_email_format(client, verification_on, mailbox):
    r = client.post(
        "/api/auth/register",
        json={"account": "eve", "email": "not-an-email", "password": "secret123"},
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_required"
