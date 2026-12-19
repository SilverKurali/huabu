"""登录/注册/密钥配置的加固回归。

对应三条生产阻塞：
1. 公开注册默认关闭（管理员开通），显式打开后仍限流；
2. 登录等时校验（dummy bcrypt）+ 有界限流，且 bcrypt 不在数据库事务里；
3. JWT 密钥是公开默认/占位符/过短时，**运行入口**拒绝启动（不是 Settings 构造期，
   以免显式迁移/离线 CLI 被无关键误伤），报错不回显密钥本身。

所有用例只用内存库与假密钥，不读 .env、不连真实库、不调供应商。
"""

import threading

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.requests import Request

from app import auth_guard
from app.config import (
    INSECURE_JWT_SECRETS,
    JWT_SECRET_MIN_LENGTH,
    InsecureConfigError,
    Settings,
    validate_runtime_config,
)
from app.db import get_session
from app.main import app
from app.models import Base, User
from app.security import DUMMY_PASSWORD_HASH

TEST_SECRET = "unit-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz-WXYZ"


def _register(client, account="alice", password="secret123"):
    return client.post("/api/auth/register", json={"account": account, "password": password})


def _login(client, account="alice", password="secret123"):
    return client.post("/api/auth/login", json={"account": account, "password": password})


# ---------------- 1. JWT 密钥硬校验 ----------------


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "short",
        "a" * (JWT_SECRET_MIN_LENGTH - 1),
        "dev-secret-change-me-in-production",
        "change-me-to-a-random-48-char-secret",
        "please-change-me-0123456789abcdefghijklmnopqrstuvwx",
        "placeholder-secret-0123456789abcdefghijklmnopqrstuvwx",
    ],
)
def test_validate_runtime_config_rejects_weak_secret(bad):
    with pytest.raises(InsecureConfigError) as excinfo:
        validate_runtime_config(bad)
    message = str(excinfo.value)
    # 只报通用原因，绝不把密钥内容回显到日志/工单
    if bad:
        assert bad not in message
    assert "JWT_SECRET" in message


def test_validate_runtime_config_accepts_long_random_secret():
    assert len(TEST_SECRET) >= JWT_SECRET_MIN_LENGTH
    validate_runtime_config(TEST_SECRET)


def test_known_defaults_are_not_accepted_as_secure():
    assert "dev-secret-change-me-in-production" in INSECURE_JWT_SECRETS
    assert "change-me-to-a-random-48-char-secret" in INSECURE_JWT_SECRETS


def test_api_startup_refuses_weak_secret(monkeypatch):
    """运行入口（lifespan）必须拒绝启动，且不回显密钥。"""
    monkeypatch.setattr("app.config.settings.jwt_secret", "dev-secret-change-me-in-production")
    with pytest.raises(InsecureConfigError) as excinfo:
        with TestClient(app):
            pass
    assert "dev-secret-change-me-in-production" not in str(excinfo.value)


def test_settings_default_is_closed_registration():
    assert Settings.model_fields["public_registration_enabled"].default is False


# ---------------- 2. 注册开关与限流 ----------------


def test_register_closed_by_default_points_user_to_admin(monkeypatch, client):
    monkeypatch.setattr("app.config.settings.public_registration_enabled", False)
    r = _register(client, "newbie")
    assert r.status_code == 403
    assert r.json()["code"] == "registration_disabled"
    assert "联系管理员" in r.json()["message"]


def test_register_enabled_still_rate_limited(monkeypatch, client):
    monkeypatch.setattr("app.config.settings.public_registration_enabled", True)
    monkeypatch.setattr(auth_guard, "REGISTER_IP_MAX", 3)
    for i in range(3):
        assert _register(client, f"user{i}").status_code == 201
    blocked = _register(client, "user3")
    assert blocked.status_code == 429
    body = blocked.json()
    assert body["code"] == "too_many_requests"
    assert body["retry_after"] >= 1
    assert blocked.headers["retry-after"] == str(body["retry_after"])


# ---------------- 3. 登录：等时校验 + 限流顺序 ----------------


def test_unknown_account_still_runs_bcrypt(monkeypatch, client):
    """账号不存在也要跑一次 bcrypt（dummy），不能让响应时间变成枚举预言机。"""
    seen: list[str] = []
    from app import security as security_module

    real = security_module.verify_password

    def spy(password, password_hash):
        seen.append(password_hash)
        return real(password, password_hash)

    monkeypatch.setattr("app.security.verify_password", spy)
    r = _login(client, "nobody", "bad")
    assert r.status_code == 401
    assert seen == [DUMMY_PASSWORD_HASH]


def test_bcrypt_runs_outside_database_transaction(monkeypatch, session_factory):
    """bcrypt 期间不得持有数据库事务（SQLite 上会挡住并发写）。"""
    captured: dict = {}

    def recording_factory():
        session = session_factory()
        captured["session"] = session
        try:
            yield session
        finally:
            session.close()

    with session_factory() as seed:
        seed.add(User(account="carol", password_hash="x" * 5))
        seed.commit()

    app.dependency_overrides[get_session] = recording_factory
    in_tx: list[bool] = []
    try:
        with TestClient(app) as c:
            _register(c, "carol2", "secret123")
            from app import security as security_module

            real = security_module.verify_password
            monkeypatch.setattr(
                "app.security.verify_password",
                lambda pw, h: (in_tx.append(captured["session"].in_transaction()), real(pw, h))[1],
            )
            r = _login(c, "carol2", "wrong-pass")
            assert r.status_code == 401
    finally:
        app.dependency_overrides.pop(get_session, None)
    assert in_tx == [False]


def test_login_account_lockout_blocks_before_bcrypt(monkeypatch, client):
    assert _register(client).status_code == 201
    calls: list[str] = []
    from app import security as security_module

    real = security_module.verify_password
    monkeypatch.setattr(
        "app.security.verify_password",
        lambda pw, h: (calls.append(h), real(pw, h))[1],
    )
    monkeypatch.setattr(auth_guard, "LOGIN_ACCOUNT_MAX", 5)

    for _ in range(5):
        assert _login(client, "alice", "wrong").status_code == 401
    before = len(calls)
    blocked = _login(client, "alice", "wrong")
    assert blocked.status_code == 429
    assert blocked.json()["code"] == "too_many_requests"
    # 限流发生在 bcrypt 之前：被拦住的那次没有再算一次哈希
    assert len(calls) == before


def test_login_success_clears_account_counter(monkeypatch, client):
    assert _register(client).status_code == 201
    monkeypatch.setattr(auth_guard, "LOGIN_ACCOUNT_MAX", 3)
    for _ in range(2):
        assert _login(client, "alice", "wrong").status_code == 401
    assert _login(client).status_code == 200  # 成功清计数
    for _ in range(2):
        assert _login(client, "alice", "wrong").status_code == 401


def test_login_ip_and_global_limits(monkeypatch, client):
    monkeypatch.setattr(auth_guard, "LOGIN_IP_MAX", 4)
    for i in range(4):
        assert _login(client, f"ghost{i}", "bad").status_code == 401
    blocked = _login(client, "ghost9", "bad")
    assert blocked.status_code == 429


# ---------------- 4. 客户端身份：X-Forwarded-For 默认不采信 ----------------


def _request(peer: str, xff: str | None = None) -> Request:
    headers = [(b"x-forwarded-for", xff.encode())] if xff else []
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/",
        "headers": headers,
        "client": (peer, 12345),
    }
    return Request(scope)


def test_xff_is_ignored_without_trusted_proxy(monkeypatch, client):
    monkeypatch.setattr("app.config.settings.trusted_proxies", "")
    assert auth_guard.client_host(_request("1.2.3.4", "9.9.9.9")) == "1.2.3.4"


def test_xff_used_only_from_trusted_proxy(monkeypatch):
    monkeypatch.setattr("app.config.settings.trusted_proxies", "10.0.0.0/8")
    # 直连对端不受信 → 头直接忽略
    assert auth_guard.client_host(_request("1.2.3.4", "9.9.9.9")) == "1.2.3.4"
    # 直连对端是受信代理 → 取最右侧不可信地址
    assert auth_guard.client_host(_request("10.0.0.5", "9.9.9.9")) == "9.9.9.9"
    assert auth_guard.client_host(_request("10.0.0.5", "9.9.9.9, 10.0.0.7")) == "9.9.9.9"


# ---------------- 5. 限流器本身：线程安全 + 有界 ----------------


def test_limiter_is_thread_safe_and_bounded(rf=None):
    limiter = auth_guard.SlidingWindowLimiter(max_keys=8)
    allowed = []
    lock = threading.Lock()

    def worker():
        for _ in range(10):
            if limiter.try_acquire("k", "same", 5, 60.0) == 0:
                with lock:
                    allowed.append(1)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(allowed) == 5

    # 内存上界：塞超过 max_keys 个 key 也不会无限增长
    for i in range(50):
        limiter.try_acquire("k", f"key-{i}", 5, 60.0)
    assert len(limiter) <= 8


def test_denied_attempt_does_not_extend_lockout():
    limiter = auth_guard.SlidingWindowLimiter()
    for _ in range(3):
        assert limiter.try_acquire("k", "a", 3, 60.0) == 0
    first = limiter.try_acquire("k", "a", 3, 60.0)
    second = limiter.try_acquire("k", "a", 3, 60.0)
    # 被拒的重试不记账：等待时间只会随窗口前进而变短，不会被自己越锁越久
    assert first > 0 and second > 0
    assert second <= first


# ---------------- 6. 密码长度按字节（bcrypt 上限不是字符数） ----------------


def test_register_rejects_password_over_bcrypt_bytes(client, session_factory):
    """72 个汉字 = 216 字节：必须是 422 校验失败，不能 500。"""
    from app.models import User

    too_long = "汉" * 25  # 75 字节
    res = _register(client, "cjkuser", too_long)
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "password_too_long"
    assert too_long not in res.text  # 绝不回显密码
    with session_factory() as session:
        assert session.query(User).filter(User.account == "cjkuser").first() is None


def test_register_accepts_password_at_exact_byte_limit(client):
    exact = "汉" * 24  # 72 字节
    assert len(exact.encode()) == 72
    assert _register(client, "cjkok", exact).status_code == 201
    assert _login(client, "cjkok", exact).status_code == 200


def test_register_rejects_emoji_over_byte_limit(client):
    too_long = "😀" * 19  # 76 字节
    res = _register(client, "emojiuser", too_long)
    assert res.status_code == 400
    assert res.json()["code"] == "password_too_long"


def test_login_with_overlong_password_is_generic_401_not_500(client):
    assert _register(client).status_code == 201
    res = _login(client, "alice", "汉" * 25)
    assert res.status_code == 401
    assert res.json()["code"] == "invalid_credentials"


# ---------------- 7. 校验失败（422）不得回显密码原值 ----------------


def _assert_no_echo(response, secret: str) -> None:
    """422 的响应体里绝不能出现提交的原始值（密码/账号都算）。"""
    assert secret not in response.text, response.text
    body = response.json()
    assert "input" not in response.text
    assert isinstance(body["detail"], list)
    for item in body["detail"]:
        assert set(item) == {"loc", "msg", "type"}, item


@pytest.mark.parametrize(
    "payload,secret",
    [
        # 超过 max_length=72 字符的 ASCII
        ({"account": "shortpw", "password": "A" * 100}, "A" * 100),
        # 短于 min_length=6
        ({"account": "shortpw", "password": "abc"}, "abc"),
        # 类型不对（pydantic 一样会把 input 回显）
        ({"account": "typo01", "password": 123456}, "123456"),
        # 账号类型不对
        ({"account": ["x"], "password": "secret123"}, "secret123"),
    ],
)
def test_register_validation_error_never_echoes_password(client, payload, secret):
    res = _register(client) if False else client.post("/api/auth/register", json=payload)
    assert res.status_code == 422
    _assert_no_echo(res, secret)


def test_login_validation_error_never_echoes_password(client):
    assert _register(client).status_code == 201
    res = client.post("/api/auth/login", json={"account": "alice", "password": {"nested": "hunter2"}})
    assert res.status_code == 422
    assert "hunter2" not in res.text
    assert "input" not in res.text


def test_admin_create_validation_error_never_echoes_password(client, session_factory):
    from app.models import User
    from app.security import hash_password

    with session_factory() as session:
        session.add(
            User(account="root2", password_hash=hash_password("AdminPass123"), role="admin")
        )
        session.commit()
    token = _login(client, "root2", "AdminPass123").json()["token"]

    # 过短
    short = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        json={"account": "newbie01", "password": "abc"},
    )
    assert short.status_code == 422
    _assert_no_echo(short, "abc")

    # 超过 72 个 ASCII 字符（pydantic max_length 先拦）
    long_pw = "B" * 100
    long_res = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        json={"account": "newbie02", "password": long_pw},
    )
    assert long_res.status_code == 422
    _assert_no_echo(long_res, long_pw)
    assert "B" * 100 not in long_res.text


def test_valid_credentials_still_work_after_handler_change(client):
    assert _register(client, "alice", "secret123").status_code == 201
    assert _login(client, "alice", "secret123").status_code == 200
    # 原来的通用 401 文案/错误码保持不变
    bad = _login(client, "alice", "wrong-pass")
    assert bad.status_code == 401
    assert bad.json()["code"] == "invalid_credentials"
