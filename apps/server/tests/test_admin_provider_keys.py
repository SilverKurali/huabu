"""供应商密钥四端点的回归（2026-11-30 补，审计 6-1 指出这块原本零测试）。

测的是「钱和凭据」这条链路最容易被改坏的四件事：
1. 明文永远不出现在响应里（列表 / 新增 / 改，三条路径都要守住）；
2. 老数据（只有 ``Provider.api_key``、没有 ``ProviderKey`` 行）要能被面板看到；
3. ``reset_cooldown`` 真的把冷却与失败计数清干净；
4. key 的 provider 归属对不上时必须 404，而不是"照改不误"。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select

from app.models import Provider, ProviderKey, User

PLAINTEXT = "sk-provider-abcdefghijklmnop-0123456789"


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
def user_headers(client, admin_headers, session_factory):
    """普通用户：用来证明四个端点都不是"登录即可"。"""
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def provider(session_factory):
    with session_factory() as s:
        row = Provider(name="老张中转", adapter="chat_completions", base_url="http://127.0.0.1:9999/v1")
        s.add(row)
        s.commit()
        s.refresh(row)
        return row


def _mk_key(session_factory, provider_id, *, name="k1", key=PLAINTEXT, enabled=True):
    with session_factory() as s:
        row = ProviderKey(provider_id=provider_id, name=name, api_key=key, enabled=enabled)
        s.add(row)
        s.commit()
        s.refresh(row)
        return row.id


def test_list_masks_and_never_leaks_plaintext(client, admin_headers, provider, session_factory):
    _mk_key(session_factory, provider.id)

    r = client.get(f"/api/admin/providers/{provider.id}/keys", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    assert len(body) == 1
    item = body[0]
    assert item["api_key_masked"].endswith("…6789")
    assert "./srv" not in item["api_key_masked"]
    # 整个响应体里不许出现明文，也不许出现只差掩码的完整串
    assert PLAINTEXT not in r.text
    assert "api_key" not in item, "响应字段只能是 api_key_masked，不能带明文键"


def test_list_backfills_legacy_provider_key(client, admin_headers, provider, session_factory):
    """老数据只有主表 api_key 时，面板也得看得到——否则用户以为 key 丢了。"""
    with session_factory() as s:
        row = s.get(Provider, provider.id)
        row.api_key = "legacy-plaintext-key-0001"
        s.commit()

    r = client.get(f"/api/admin/providers/{provider.id}/keys", headers=admin_headers)
    assert r.status_code == 200
    rows = r.json()
    assert len(rows) == 1, "主表里的老 key 要自动补成一条默认 Key"
    assert rows[0]["name"] == "默认"
    assert "legacy-plaintext-key-0001" not in r.text

    # 幂等：再查一次不该越长越多
    again = client.get(f"/api/admin/providers/{provider.id}/keys", headers=admin_headers).json()
    assert len(again) == 1


def test_add_key_returns_masked_only(client, admin_headers, provider, session_factory):
    r = client.post(
        f"/api/admin/providers/{provider.id}/keys",
        json={"name": "  主力  ", "api_key": f"  {PLAINTEXT}  "},
        headers=admin_headers,
    )
    assert r.status_code == 201
    body = r.json()
    assert body["name"] == "主力", "名字要 strip"
    assert PLAINTEXT not in r.text

    with session_factory() as s:
        row = s.scalars(select(ProviderKey).where(ProviderKey.provider_id == provider.id)).one()
    assert row.api_key == PLAINTEXT, "入库前要 strip，且存的是原文（调用上游要用）"


def test_add_key_rejects_short_secret_and_unknown_provider(client, admin_headers, provider):
    short = client.post(
        f"/api/admin/providers/{provider.id}/keys",
        json={"api_key": "short"},
        headers=admin_headers,
    )
    assert short.status_code == 422, "太短的 key 在入口就挡掉，不写库"

    ghost = client.post(
        f"/api/admin/providers/{uuid.uuid4()}/keys",
        json={"api_key": PLAINTEXT},
        headers=admin_headers,
    )
    assert ghost.status_code == 404
    assert ghost.json()["code"] == "not_found"


def test_patch_key_updates_fields_and_resets_cooldown(client, admin_headers, provider, session_factory):
    key_id = _mk_key(session_factory, provider.id, enabled=False)
    past = datetime.now(timezone.utc) - timedelta(minutes=5)
    with session_factory() as s:
        row = s.get(ProviderKey, key_id)
        row.fail_count = 7
        row.cooldown_until = past + timedelta(minutes=10)  # 仍在冷却中
        s.commit()

    before = client.get(f"/api/admin/providers/{provider.id}/keys", headers=admin_headers).json()[0]
    assert before["in_cooldown"] is True
    assert before["fail_count"] == 7

    r = client.patch(
        f"/api/admin/providers/{provider.id}/keys/{key_id}",
        json={"name": "备用", "enabled": True, "reset_cooldown": True},
        headers=admin_headers,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["name"] == "备用"
    assert body["enabled"] is True
    assert body["in_cooldown"] is False
    assert body["fail_count"] == 0, "reset_cooldown 必须同时清失败计数，否则下次一失败立刻再进冷却"
    assert PLAINTEXT not in r.text


def test_patch_key_can_rotate_secret(client, admin_headers, provider, session_factory):
    key_id = _mk_key(session_factory, provider.id)
    r = client.patch(
        f"/api/admin/providers/{provider.id}/keys/{key_id}",
        json={"api_key": "sk-rotated-0123456789abcdef"},
        headers=admin_headers,
    )
    assert r.status_code == 200
    assert "sk-rotated-0123456789abcdef" not in r.text
    with session_factory() as s:
        assert s.get(ProviderKey, key_id).api_key == "sk-rotated-0123456789abcdef"


def test_patch_and_delete_reject_cross_provider_access(client, admin_headers, provider, session_factory):
    """key 属于 A，却从 B 的路径改/删 —— 必须 404，且行要原封不动。"""
    with session_factory() as s:
        other = Provider(name="另一个", adapter="chat_completions", base_url="http://127.0.0.1:9998/v1")
        s.add(other)
        s.commit()
        other_id = other.id

    key_id = _mk_key(session_factory, provider.id)

    patched = client.patch(
        f"/api/admin/providers/{other_id}/keys/{key_id}",
        json={"enabled": False},
        headers=admin_headers,
    )
    assert patched.status_code == 404
    assert patched.json()["code"] == "not_found"

    deleted = client.delete(f"/api/admin/providers/{other_id}/keys/{key_id}", headers=admin_headers)
    assert deleted.status_code == 404

    with session_factory() as s:
        row = s.get(ProviderKey, key_id)
    assert row is not None and row.enabled is True, "越权请求不许改动目标行"


def test_delete_key_removes_row(client, admin_headers, provider, session_factory):
    key_id = _mk_key(session_factory, provider.id)
    r = client.delete(f"/api/admin/providers/{provider.id}/keys/{key_id}", headers=admin_headers)
    assert r.status_code == 204
    with session_factory() as s:
        assert s.get(ProviderKey, key_id) is None

    again = client.delete(f"/api/admin/providers/{provider.id}/keys/{key_id}", headers=admin_headers)
    assert again.status_code == 404, "删两次第二次 404，不能 500"


def test_list_keys_unknown_provider_404(client, admin_headers):
    r = client.get(f"/api/admin/providers/{uuid.uuid4()}/keys", headers=admin_headers)
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"


def test_key_endpoints_are_admin_only(client, user_headers, provider, session_factory):
    key_id = _mk_key(session_factory, provider.id)
    base = f"/api/admin/providers/{provider.id}/keys"
    assert client.get(base, headers=user_headers).status_code == 403
    assert client.post(base, json={"api_key": PLAINTEXT}, headers=user_headers).status_code == 403
    assert client.patch(f"{base}/{key_id}", json={"enabled": False}, headers=user_headers).status_code == 403
    assert client.delete(f"{base}/{key_id}", headers=user_headers).status_code == 403

    with session_factory() as s:
        row = s.get(ProviderKey, key_id)
    assert row is not None and row.enabled is True, "非管理员的四次调用一个都不许生效"


def test_mask_keeps_prefix_and_suffix_only(client, admin_headers, provider, session_factory):
    """掩码形态是契约：前 6 + … + 后 4；太短的直接 ***（避免 6+4 就把整串吐出来）。"""
    _mk_key(session_factory, provider.id, name="long", key="sk-abcdefghijklmnop")
    _mk_key(session_factory, provider.id, name="short", key="sk-abcdefg")

    rows = client.get(f"/api/admin/providers/{provider.id}/keys", headers=admin_headers).json()
    by_name = {r["name"]: r["api_key_masked"] for r in rows}
    assert by_name["long"] == "sk-abc…mnop"
    assert by_name["short"] == "***", "12 位以内不露前 6 后 4，否则等于把 key 拼回去"
