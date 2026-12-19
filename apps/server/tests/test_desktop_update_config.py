"""企业桌面端增量更新源（desktop_update_url）服务端配置与校验测试。

覆盖：
- 默认空串（AppSetting KV 零迁移，公开 /api/app-config 与管理员 /api/admin/settings 一致）
- 鉴权拦截（未登录 401、普通用户 403）
- 合法 HTTPS 与本机回环 HTTP（localhost / 127.0.0.1 / [::1]）的保存、规范化与清空
- 非法输入严格 422（非 HTTPS 远端、伪装回环、file/javascript/ftp 协议、空白与控制字符、
  反斜杠、内嵌凭据、#fragment、超长 >512、非法端口、非字符串类型）
- 校验失败原子性：同批提交的其它配置项不被部分写入
- 部分更新保留已有 desktop_update_url
"""

import pytest

from app.models import AppSetting, User


@pytest.fixture()
def admin_headers(client, session_factory):
    """创建并登录管理员账号并返回鉴权头。"""
    client.post("/api/auth/register", json={"account": "updater_admin", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "updater_admin").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "updater_admin", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_desktop_update_url_defaults_empty(client, admin_headers):
    pub = client.get("/api/app-config")
    assert pub.status_code == 200
    assert pub.json()["desktop_update_url"] == ""

    adm = client.get("/api/admin/settings", headers=admin_headers)
    assert adm.status_code == 200
    assert adm.json()["desktop_update_url"] == ""


def test_desktop_update_url_requires_admin(client, auth_headers):
    payload = {"desktop_update_url": "https://updates.example.com/huabu"}
    assert client.put("/api/admin/settings", json=payload).status_code == 401
    assert (
        client.put("/api/admin/settings", json=payload, headers=auth_headers).status_code == 403
    )


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("https://updates.example.com/huabu", "https://updates.example.com/huabu"),
        ("https://updates.example.com/huabu/", "https://updates.example.com/huabu"),
        ("https://updates.example.com/huabu///", "https://updates.example.com/huabu"),
        ("https://updates.example.com/", "https://updates.example.com"),
        (
            "  HTTPS://Updates.Example.COM/Huabu/Release/  ",
            "https://updates.example.com/Huabu/Release",
        ),
        ("https://updates-internal:8443/feed/", "https://updates-internal:8443/feed"),
        ("http://localhost:8080/huabu/", "http://localhost:8080/huabu"),
        ("http://LOCALHOST/updates/", "http://localhost/updates"),
        ("http://127.0.0.1:9000/updates/", "http://127.0.0.1:9000/updates"),
        ("http://[::1]:8080/updates/", "http://[::1]:8080/updates"),
        ("http://[::1]/", "http://[::1]"),
        ("https://updates.example.com/" + "a" * (512 - len("https://updates.example.com/")),
         "https://updates.example.com/" + "a" * (512 - len("https://updates.example.com/"))),
    ],
)
def test_desktop_update_url_valid_and_normalized(
    client, admin_headers, session_factory, raw, expected
):
    res = client.put(
        "/api/admin/settings",
        json={"desktop_update_url": raw},
        headers=admin_headers,
    )
    assert res.status_code == 200, res.text
    assert res.json()["desktop_update_url"] == expected

    # 公开 /api/app-config 立即同步生效
    pub = client.get("/api/app-config")
    assert pub.status_code == 200
    assert pub.json()["desktop_update_url"] == expected

    # 确通过既有 AppSetting KV 持久化（零表结构迁移）
    with session_factory() as s:
        row = s.get(AppSetting, "desktop_update_url")
        assert row is not None


@pytest.mark.parametrize("clear_value", ["", "   ", "\t  \t"])
def test_desktop_update_url_can_be_cleared(client, admin_headers, clear_value):
    set_res = client.put(
        "/api/admin/settings",
        json={"desktop_update_url": "https://updates.example.com/huabu"},
        headers=admin_headers,
    )
    assert set_res.status_code == 200
    assert set_res.json()["desktop_update_url"] == "https://updates.example.com/huabu"

    clear_res = client.put(
        "/api/admin/settings",
        json={"desktop_update_url": clear_value},
        headers=admin_headers,
    )
    assert clear_res.status_code == 200
    assert clear_res.json()["desktop_update_url"] == ""
    assert client.get("/api/app-config").json()["desktop_update_url"] == ""


@pytest.mark.parametrize(
    "bad_value",
    [
        # 非 HTTPS 远端地址
        "http://updates.example.com/huabu",
        "http://192.168.1.10/huabu",
        "http://10.0.0.5:8080/huabu",
        # 伪装回环主机名
        "http://localhost.evil.com/huabu",
        "http://127.0.0.1.evil.com/huabu",
        "http://127.0.0.1@evil.com/huabu",
        "http://[::1].evil.com/huabu",
        # 危险与非法协议
        "file:///etc/passwd",
        "javascript:alert(1)",
        "ftp://updates.example.com/huabu",
        "data:text/plain;base64,SGVsbG8=",
        # 缺失协议或畸形 URL
        "/huabu/updates",
        "updates.example.com/huabu",
        "https://",
        "http://",
        "https:updates.example.com/huabu",
        "https://[invalid/huabu",
        "https://[not-an-ip]/huabu",
        "https://.example.com/huabu",
        "https://example..com/huabu",
        # 内嵌凭据或锚点
        "https://user:pass@updates.example.com/huabu",
        "https://token@updates.example.com/huabu",
        "https://updates.example.com/huabu#section",
        # 非法端口
        "https://updates.example.com:99999/huabu",
        "https://updates.example.com:0/huabu",
        "https://updates.example.com:abc/huabu",
        # 空白字符、控制字符、反斜杠
        "https://updates.example.com/hua bu",
        "https://updates.example.com/a\tb",
        "https://updates.example.com/huabu\r\nX-Injected: 1",
        "https://updates.example.com/huabu\n",
        "https://updates.example.com/huabu\x00",
        "https://updates.example.com/huabu\x7f",
        "http://localhost\\evil.com/huabu",
        # 超过 512 字符上限
        "https://updates.example.com/" + "a" * (513 - len("https://updates.example.com/")),
        # 非字符串类型
        None,
        12345,
        True,
        ["https://updates.example.com/huabu"],
        {"url": "https://updates.example.com/huabu"},
    ],
)
def test_desktop_update_url_rejects_invalid_with_422(client, admin_headers, bad_value):
    res = client.put(
        "/api/admin/settings",
        json={"desktop_update_url": bad_value},
        headers=admin_headers,
    )
    assert res.status_code == 422, f"expected 422 for {bad_value!r}, got {res.status_code}: {res.text}"
    body = res.json()
    assert body["code"] == "invalid_desktop_update_url"
    assert isinstance(body["message"], str) and body["message"]


def test_desktop_update_url_422_is_atomic_and_preserves_other_settings(client, admin_headers):
    """desktop_update_url 校验失败时，同批提交的其它配置项也不能被落库。"""
    seed = client.put(
        "/api/admin/settings",
        json={
            "client_notice": "原有公告",
            "desktop_update_url": "https://updates.example.com/stable",
        },
        headers=admin_headers,
    )
    assert seed.status_code == 200

    bad = client.put(
        "/api/admin/settings",
        json={
            "client_notice": "不应写入的公告",
            "feature_video": True,
            "desktop_update_url": "http://insecure.example.com/huabu",
        },
        headers=admin_headers,
    )
    assert bad.status_code == 422

    after = client.get("/api/admin/settings", headers=admin_headers).json()
    assert after["client_notice"] == "原有公告"
    assert after["feature_video"] is False
    assert after["desktop_update_url"] == "https://updates.example.com/stable"


def test_partial_settings_update_keeps_existing_desktop_update_url(client, admin_headers):
    """只更新公告或开关时，不影响已保存的 desktop_update_url。"""
    r1 = client.put(
        "/api/admin/settings",
        json={"desktop_update_url": "https://updates.example.com/enterprise/"},
        headers=admin_headers,
    )
    assert r1.status_code == 200
    assert r1.json()["desktop_update_url"] == "https://updates.example.com/enterprise"

    r2 = client.put(
        "/api/admin/settings",
        json={"client_notice": "只改公告"},
        headers=admin_headers,
    )
    assert r2.status_code == 200
    assert r2.json()["client_notice"] == "只改公告"
    assert r2.json()["desktop_update_url"] == "https://updates.example.com/enterprise"
