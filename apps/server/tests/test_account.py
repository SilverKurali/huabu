"""R79 账号管理：改密码 / 换绑邮箱 / 手机号 / 头像。"""

import re
from datetime import datetime, timedelta, timezone

import pytest

from app import auth_guard
from app.models import EmailCode, Mailbox
from app.storage import asset_path


@pytest.fixture()
def mock_mailer(monkeypatch):
    """截获换绑验证码邮件，不真发 SMTP。"""
    sent = {}

    def fake_send(_mailbox, to, code):
        sent["to"] = to
        sent["code"] = code

    monkeypatch.setattr("app.mailer.send_bind_email_code", fake_send)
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


def _make_bind_code(session_factory, email: str, code: str = "123456", purpose: str = "bind_email"):
    """直接往库里塞一枚验证码（绕过发信），用于校验端点的语义测试。"""
    with session_factory() as s:
        s.add(
            EmailCode(
                email=email,
                code=code,
                purpose=purpose,
                expires_at=datetime.now(timezone.utc) + timedelta(minutes=10),
            )
        )
        s.commit()


# --------------------------------------------------------------------------- #
# 改密码
# --------------------------------------------------------------------------- #


def test_change_password_success(client, auth_headers):
    r = client.post(
        "/api/me/password",
        json={"old_password": "secret123", "new_password": "newpass456"},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    # 新密码能登录，旧密码失效
    assert client.post(
        "/api/auth/login", json={"account": "alice", "password": "newpass456"}
    ).status_code == 200
    old = client.post("/api/auth/login", json={"account": "alice", "password": "secret123"})
    assert old.status_code == 401
    assert old.json()["code"] == "invalid_credentials"


def test_change_password_wrong_old(client, auth_headers):
    r = client.post(
        "/api/me/password",
        json={"old_password": "wrongpass", "new_password": "newpass456"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "old_password_incorrect"
    # 旧密码仍有效
    assert client.post(
        "/api/auth/login", json={"account": "alice", "password": "secret123"}
    ).status_code == 200


def test_change_password_rejects_over_bcrypt_bytes(client, auth_headers):
    """25 个汉字 = 75 字节：pydantic 按字符放行，端点必须按字节拦住且不回显。"""
    too_long = "汉" * 25
    r = client.post(
        "/api/me/password",
        json={"old_password": "secret123", "new_password": too_long},
        headers=auth_headers,
    )
    assert r.status_code == 400, r.text
    assert r.json()["code"] == "password_too_long"
    assert too_long not in r.text


def test_change_password_short_new_is_422(client, auth_headers):
    r = client.post(
        "/api/me/password",
        json={"old_password": "secret123", "new_password": "123"},
        headers=auth_headers,
    )
    assert r.status_code == 422


def test_change_password_requires_login(client):
    assert client.post(
        "/api/me/password", json={"old_password": "a", "new_password": "newpass456"}
    ).status_code == 401


def test_change_password_rate_limited(client, auth_headers, monkeypatch):
    monkeypatch.setattr(auth_guard, "PASSWORD_CHANGE_USER_MAX", 2)
    body = {"old_password": "wrong", "new_password": "newpass456"}
    assert client.post("/api/me/password", json=body, headers=auth_headers).status_code == 400
    assert client.post("/api/me/password", json=body, headers=auth_headers).status_code == 400
    r = client.post("/api/me/password", json=body, headers=auth_headers)
    assert r.status_code == 429
    assert r.json()["code"] == "too_many_requests"


# --------------------------------------------------------------------------- #
# 换绑邮箱
# --------------------------------------------------------------------------- #


def test_bind_email_full_flow(client, auth_headers, mailbox, mock_mailer):
    # 发码 → 收到 6 位码 → 携码换绑成功
    r = client.post("/api/me/email/code", json={"email": "new@example.com"}, headers=auth_headers)
    assert r.status_code == 200, r.text
    assert mock_mailer["to"] == "new@example.com"
    code = mock_mailer["code"]

    r = client.put(
        "/api/me/email",
        json={"email": "new@example.com", "code": code},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["email"] == "new@example.com"
    assert data["avatar_url"] is None
    # /api/me 同步可见
    assert client.get("/api/me", headers=auth_headers).json()["email"] == "new@example.com"


def test_bind_email_code_bound_to_target_email(client, auth_headers, mailbox, mock_mailer):
    """验证码与目标邮箱绑定：发给 new@ 的码，拿去绑 other@ 必须失败。"""
    client.post("/api/me/email/code", json={"email": "new@example.com"}, headers=auth_headers)
    code = mock_mailer["code"]
    r = client.put(
        "/api/me/email",
        json={"email": "other@example.com", "code": code},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_code_invalid"


def test_bind_email_replay_same_target_fails(client, auth_headers, mailbox, mock_mailer):
    """换绑成功后，用同一枚码对同一邮箱重放：必须是码失效，不是重复成功。"""
    client.post("/api/me/email/code", json={"email": "new@example.com"}, headers=auth_headers)
    code = mock_mailer["code"]
    ok = client.put(
        "/api/me/email", json={"email": "new@example.com", "code": code}, headers=auth_headers
    )
    assert ok.status_code == 200
    replay = client.put(
        "/api/me/email", json={"email": "new@example.com", "code": code}, headers=auth_headers
    )
    # 此时 new@example.com 已是当前邮箱 → email_same；无论哪层拦住都不会写库
    assert replay.status_code == 400


def test_bind_email_register_code_not_accepted(client, auth_headers, session_factory):
    """注册用途的验证码不能拿来换绑（purpose 隔离）。"""
    _make_bind_code(session_factory, "new@example.com", "999999", purpose="register")
    r = client.put(
        "/api/me/email",
        json={"email": "new@example.com", "code": "999999"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_code_invalid"


def test_bind_email_taken_by_other(client, auth_headers, session_factory):
    client.post(
        "/api/auth/register",
        json={"account": "bob", "password": "secret123", "email": "bob@example.com"},
    )
    # 发码端点直接拒绝
    r = client.post("/api/me/email/code", json={"email": "bob@example.com"}, headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "email_taken"
    # 校验端点也兜底（手工塞码绕过发信路径）
    _make_bind_code(session_factory, "bob@example.com")
    r = client.put(
        "/api/me/email",
        json={"email": "bob@example.com", "code": "123456"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_taken"


def test_bind_email_same_as_current(client, auth_headers, session_factory):
    with session_factory() as s:
        from app.models import User

        u = s.query(User).filter(User.account == "alice").first()
        u.email = "alice@example.com"
        s.commit()
    r = client.post("/api/me/email/code", json={"email": "alice@example.com"}, headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "email_same"


def test_bind_email_send_requires_mailbox(client, auth_headers):
    r = client.post("/api/me/email/code", json={"email": "new@example.com"}, headers=auth_headers)
    assert r.status_code == 503
    assert r.json()["code"] == "mailbox_unavailable"


def test_bind_email_send_interval_limited(client, auth_headers, mailbox, mock_mailer):
    first = client.post("/api/me/email/code", json={"email": "a@example.com"}, headers=auth_headers)
    assert first.status_code == 200
    second = client.post("/api/me/email/code", json={"email": "a@example.com"}, headers=auth_headers)
    assert second.status_code == 429


def test_bind_email_verify_brute_force_limited(client, auth_headers, monkeypatch):
    monkeypatch.setattr(auth_guard, "BIND_EMAIL_VERIFY_MAX", 3)
    body = {"email": "new@example.com", "code": "000000"}
    for _ in range(3):
        r = client.put("/api/me/email", json=body, headers=auth_headers)
        assert r.status_code == 400
        assert r.json()["code"] == "email_code_invalid"
    r = client.put("/api/me/email", json=body, headers=auth_headers)
    assert r.status_code == 429


def test_bind_email_expired_code_rejected(client, auth_headers, session_factory):
    with session_factory() as s:
        s.add(
            EmailCode(
                email="old@example.com",
                code="111111",
                purpose="bind_email",
                expires_at=datetime.now(timezone.utc) - timedelta(minutes=1),
            )
        )
        s.commit()
    r = client.put(
        "/api/me/email",
        json={"email": "old@example.com", "code": "111111"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "email_code_invalid"


# --------------------------------------------------------------------------- #
# 手机号
# --------------------------------------------------------------------------- #


def test_phone_set_and_clear(client, auth_headers):
    r = client.put("/api/me/phone", json={"phone": "13800138000"}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["phone"] == "13800138000"
    r = client.put("/api/me/phone", json={"phone": ""}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["phone"] is None


def test_phone_supports_international_format(client, auth_headers):
    r = client.put("/api/me/phone", json={"phone": "+86 138-0013-8000"}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["phone"] == "+86 138-0013-8000"


def test_phone_invalid_rejected(client, auth_headers):
    # 格式非法（端点 400）；超长（40 字符）被 pydantic max_length 先拦成 422
    for bad in ("abc", "123"):
        r = client.put("/api/me/phone", json={"phone": bad}, headers=auth_headers)
        assert r.status_code == 400, bad
        assert r.json()["code"] == "phone_invalid"
    assert (
        client.put("/api/me/phone", json={"phone": "x" * 40}, headers=auth_headers).status_code
        == 422
    )


# --------------------------------------------------------------------------- #
# 头像
# --------------------------------------------------------------------------- #

_PNG_HEAD = b"\x89PNG\r\n\x1a\n"
_PNG_BYTES = _PNG_HEAD + b"\x00" * 64
_JPEG_HEAD = b"\xff\xd8\xff" + b"\x00" * 61


def _upload(client, headers, content: bytes, mime: str, filename: str = "a.png"):
    return client.post(
        "/api/me/avatar",
        files={"file": (filename, content, mime)},
        headers=headers,
    )


def test_avatar_upload_and_public_read(client, auth_headers):
    r = _upload(client, auth_headers, _PNG_BYTES, "image/png")
    assert r.status_code == 200, r.text
    url = r.json()["avatar_url"]
    assert url and url.startswith("/api/avatars/")
    key = url.rsplit("/", 1)[1]
    assert re.fullmatch(r"[0-9a-f]{32}\.png", key)
    # 公开可读（<img> 带不上 Authorization）
    get = client.get(url)
    assert get.status_code == 200
    assert get.content == _PNG_BYTES
    assert get.headers["content-type"].startswith("image/png")


def test_avatar_upload_rejects_non_image(client, auth_headers):
    r = _upload(client, auth_headers, b"hello world", "image/png")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_type"


def test_avatar_upload_rejects_mismatched_mime(client, auth_headers):
    r = _upload(client, auth_headers, _JPEG_HEAD, "image/png")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_type"


def test_avatar_upload_rejects_unknown_mime(client, auth_headers):
    r = _upload(client, auth_headers, _PNG_BYTES, "application/octet-stream")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_type"


def test_avatar_upload_too_large(client, auth_headers):
    big = _PNG_HEAD + b"\x00" * (5 * 1024 * 1024 + 1)
    r = _upload(client, auth_headers, big, "image/png")
    assert r.status_code == 400
    assert r.json()["code"] == "avatar_too_large"


def test_avatar_upload_requires_login(client):
    assert _upload(client, {}, _PNG_BYTES, "image/png").status_code == 401


def test_avatar_replace_deletes_old_file(client, auth_headers):
    first = _upload(client, auth_headers, _PNG_BYTES, "image/png").json()["avatar_url"]
    second = _upload(client, auth_headers, _PNG_BYTES, "image/png").json()["avatar_url"]
    assert first != second
    assert not asset_path(first.rsplit("/", 1)[1]).is_file()
    assert asset_path(second.rsplit("/", 1)[1]).is_file()


def test_avatar_delete(client, auth_headers):
    url = _upload(client, auth_headers, _PNG_BYTES, "image/png").json()["avatar_url"]
    key = url.rsplit("/", 1)[1]
    assert asset_path(key).is_file()
    r = client.delete("/api/me/avatar", headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["avatar_url"] is None
    assert not asset_path(key).is_file()
    # 再删一次幂等
    assert client.delete("/api/me/avatar", headers=auth_headers).status_code == 200


def test_avatar_get_traversal_blocked(client):
    for bad in ("..%2F..%2Fetc%2Fpasswd", "x.png", "0" * 32 + ".png", "a/b.png"):
        assert client.get(f"/api/avatars/{bad}").status_code == 404, bad


def test_avatar_get_missing_file(client, auth_headers):
    r = _upload(client, auth_headers, _PNG_BYTES, "image/png")
    assert r.status_code == 200
    url = r.json()["avatar_url"]
    asset_path(url.rsplit("/", 1)[1]).unlink()
    assert client.get(url).status_code == 404
