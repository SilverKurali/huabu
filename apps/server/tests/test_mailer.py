"""SMTP 加密方式选择：465 走隐式 SSL（SMTPS），其余端口按 STARTTLS 开关。

后台「发件邮箱」给了 QQ/163/Outlook/Gmail 等服务商模板，其中 465 是隐式 TLS；
如果只做 STARTTLS，模板填 465 会直接连不上。这里用假 smtplib 锁住这条路由。
"""

import smtplib
from types import SimpleNamespace

from app import mailer


def _box(**overrides):
    values = {
        "smtp_host": "smtp.example.com",
        "smtp_port": 587,
        "smtp_username": "u@example.com",
        "smtp_password": "secret",
        "from_email": "u@example.com",
        "from_name": "",
        "use_tls": True,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


class _FakeServer:
    def __init__(self, calls, kind):
        self.calls = calls
        self.kind = kind
        self.calls.append((kind, "connect"))

    def starttls(self):
        self.calls.append((self.kind, "starttls"))

    def login(self, username, password):
        self.calls.append((self.kind, "login", username))

    def send_message(self, msg):
        self.calls.append((self.kind, "send_message"))

    def quit(self):
        self.calls.append((self.kind, "quit"))


def _install(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(
        smtplib, "SMTP", lambda host, port, timeout: _FakeServer(calls, "smtp")
    )
    monkeypatch.setattr(
        smtplib, "SMTP_SSL", lambda host, port, timeout: _FakeServer(calls, "smtp_ssl")
    )
    return calls


def test_port_465_uses_implicit_ssl(monkeypatch):
    calls = _install(monkeypatch)
    mailer._smtp_send(_box(smtp_port=465, use_tls=False), "to@example.com", "s", "<p>x</p>", "x")
    assert ("smtp_ssl", "connect") in calls
    assert ("smtp_ssl", "starttls") not in calls
    assert ("smtp_ssl", "send_message") in calls
    assert ("smtp", "connect") not in calls


def test_port_587_with_tls_uses_starttls(monkeypatch):
    calls = _install(monkeypatch)
    mailer._smtp_send(_box(smtp_port=587, use_tls=True), "to@example.com", "s", "<p>x</p>", "x")
    assert ("smtp", "connect") in calls
    assert ("smtp", "starttls") in calls
    assert ("smtp_ssl", "connect") not in calls


def test_plain_port_without_tls_skips_starttls(monkeypatch):
    calls = _install(monkeypatch)
    mailer._smtp_send(_box(smtp_port=25, use_tls=False), "to@example.com", "s", "<p>x</p>", "x")
    assert ("smtp", "connect") in calls
    assert ("smtp", "starttls") not in calls
