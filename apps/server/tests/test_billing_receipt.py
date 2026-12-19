"""转账截图读取端点的归属与形态回归（2026-11-30 补，审计 6-2~6-5）。

修之前：只要登录，就能用任意 key 读任意转账截图——两个账号实测 B 能 200 拿到 A 的。
截图里有收款方、金额、备注，是用户隐私，必须按归属放行；key 的形态也必须校验，
否则"key 来自 URL"这种入口迟早被 `../` 穿出去。
"""

import zlib
from struct import pack

import pytest

from app.models import User

ADMIN_ID = None  # 由 fixture 填


def _tiny_png() -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        body = tag + data
        return pack(">I", len(data)) + body + pack(">I", zlib.crc32(body))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"\x00\xff\xff\xff"))
        + chunk(b"IEND", b"")
    )


@pytest.fixture()
def two_users(client, session_factory):
    """一对普通用户：alice 上传截图，bob 试图越权读。"""
    for account in ("alice", "bob"):
        client.post("/api/auth/register", json={"account": account, "password": "secret123"})

    def token(account: str) -> str:
        return client.post(
            "/api/auth/login", json={"account": account, "password": "secret123"}
        ).json()["token"]

    return {
        "alice": {"Authorization": f"Bearer {token('alice')}"},
        "bob": {"Authorization": f"Bearer {token('bob')}"},
    }


@pytest.fixture()
def admin_headers(client, session_factory, two_users):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload(client, headers) -> str:
    r = client.post(
        "/api/billing/upload-receipt",
        files={"file": ("r.png", _tiny_png(), "image/png")},
        headers=headers,
    )
    assert r.status_code == 201, r.text
    return r.json()["screenshot_key"]


def test_owner_can_read_own_receipt(client, two_users):
    key = _upload(client, two_users["alice"])
    r = client.get(f"/api/billing/receipt/{key}", headers=two_users["alice"])
    assert r.status_code == 200
    assert r.content == _tiny_png()


def test_other_user_cannot_read_receipt(client, two_users):
    """这就是修掉的那个洞：同一条 key，换个账号必须 404。"""
    key = _upload(client, two_users["alice"])
    r = client.get(f"/api/billing/receipt/{key}", headers=two_users["bob"])
    assert r.status_code == 404
    assert r.json()["code"] == "not_found", "越权要报 404，不能给 403 泄漏存在性"


def test_anonymous_cannot_read_receipt(client, two_users):
    key = _upload(client, two_users["alice"])
    assert client.get(f"/api/billing/receipt/{key}").status_code == 401


def test_admin_can_read_any_receipt(client, two_users, admin_headers):
    """后台预览靠这条：运营要能看到别人的截图才能审单。"""
    key = _upload(client, two_users["alice"])
    r = client.get(f"/api/billing/receipt/{key}", headers=admin_headers)
    assert r.status_code == 200


@pytest.mark.parametrize(
    "bad_key",
    [
        "../data/huabu.db",
        "..%2Fdata%2Fhuabu.db",
        "abc.png",                      # 形态不对（不是 32 位 hex + receipt-<uid8>）
        "0" * 32 + ".png",              # 缺 receipt- 段
        "0" * 32 + ".receipt-00000000.gif",  # 扩展名不在白名单
        "0" * 32 + ".receipt-00000000.png",  # 形态对但文件不存在
    ],
)
def test_bad_or_missing_keys_are_404(client, two_users, bad_key):
    assert client.get(f"/api/billing/receipt/{bad_key}", headers=two_users["alice"]).status_code == 404


def test_asset_path_refuses_escape(tmp_path, monkeypatch):
    """存储层兜底：key 解析后不许跳出素材目录（路由层漏校验时的最后一道）。"""
    from app import storage

    monkeypatch.setattr(storage, "ASSET_DIR", tmp_path)
    (tmp_path / "ok.png").write_bytes(b"x")

    assert storage.asset_path("ok.png") == tmp_path / "ok.png"
    for bad in ("../x.png", "/etc/passwd", "a/../../x.png", ".hidden", "a\\b.png"):
        with pytest.raises(ValueError):
            storage.asset_path(bad)
