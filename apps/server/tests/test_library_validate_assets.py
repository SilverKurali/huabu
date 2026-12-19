"""``POST /api/library/validate-assets``：导入流程备份时校验素材归属。

为什么需要这个接口：``GET /api/library`` 只回最近 100 条且只含 image/audio/video，
用它判断"引用是否有效"会把合法老图、text 产物误删。这里按 id 批量校验，
只回当前用户自己拥有、且文件仍在的 ``{id, kind}``；不返回字节/URL，
不存在、他人所有、非法 id 一律不可区分地不出现。
"""

import uuid

from sqlalchemy import select

from app.models import Asset, User
from app.routers.library import VALIDATE_MAX_IDS
from app.storage import save_asset


def _asset(session_factory, owner_id, kind="image", *, with_file=True, ext="png"):
    if with_file:
        key, size = save_asset(b"\x89PNG\r\n\x1a\n" + kind.encode(), ext)
    else:
        key, size = f"missing-{uuid.uuid4().hex}.{ext}", 1
    with session_factory() as session:
        asset = Asset(owner_id=owner_id, kind=kind, storage_key=key, mime="image/png", bytes=size)
        session.add(asset)
        session.commit()
        return asset.id


def _uid(session_factory, account="alice"):
    with session_factory() as session:
        return session.scalar(select(User).where(User.account == account)).id


def _validate(client, headers, ids):
    return client.post("/api/library/validate-assets", headers=headers, json={"asset_ids": ids})


def test_returns_own_assets_for_all_kinds_in_request_order(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    image = _asset(session_factory, owner, "image")
    text = _asset(session_factory, owner, "text", ext="txt")
    audio = _asset(session_factory, owner, "audio", ext="mp3")
    video = _asset(session_factory, owner, "video", ext="mp4")

    res = _validate(
        client,
        auth_headers,
        [str(video), str(image), str(text), str(audio)],
    )
    assert res.status_code == 200, res.text
    assert res.json()["assets"] == [
        {"id": str(video), "kind": "video"},
        {"id": str(image), "kind": "image"},
        {"id": str(text), "kind": "text"},
        {"id": str(audio), "kind": "audio"},
    ]


def test_other_users_assets_are_not_returned(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    bob = _uid(session_factory, "bob")
    mine = _asset(session_factory, owner)
    theirs = _asset(session_factory, bob)

    body = _validate(client, auth_headers, [str(mine), str(theirs)]).json()
    assert [a["id"] for a in body["assets"]] == [str(mine)]


def test_admin_does_not_see_other_users_assets(client, session_factory):
    """管理员也走同一个 owner 过滤：不做"可看他人素材"的特例。"""
    from app.security import hash_password

    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    alice = _uid(session_factory)
    with session_factory() as session:
        session.add(
            User(account="root3", password_hash=hash_password("AdminPass123"), role="admin")
        )
        session.commit()
    asset_id = _asset(session_factory, alice)

    token = client.post(
        "/api/auth/login", json={"account": "root3", "password": "AdminPass123"}
    ).json()["token"]
    body = _validate(client, {"Authorization": f"Bearer {token}"}, [str(asset_id)]).json()
    assert body["assets"] == []


def test_missing_file_and_invalid_ids_are_silently_excluded(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    ok = _asset(session_factory, owner)
    lost = _asset(session_factory, owner, with_file=False)
    stranger = uuid.uuid4()
    body = _validate(
        client, auth_headers, [str(ok), str(lost), str(stranger), "not-a-uuid", ""]
    ).json()
    assert [a["id"] for a in body["assets"]] == [str(ok)]


def test_duplicates_are_deduped(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    asset_id = _asset(session_factory, owner)
    body = _validate(client, auth_headers, [str(asset_id)] * 3).json()
    assert body["assets"] == [{"id": str(asset_id), "kind": "image"}]


def test_more_than_limit_is_rejected(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    asset_id = str(_asset(session_factory, owner))
    too_many = [asset_id] * (VALIDATE_MAX_IDS + 1)
    res = _validate(client, auth_headers, too_many)
    assert res.status_code == 400
    assert res.json()["code"] == "too_many_ids"


def test_exactly_limit_is_accepted(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    asset_id = str(_asset(session_factory, owner))
    res = _validate(client, auth_headers, [asset_id] * VALIDATE_MAX_IDS)
    assert res.status_code == 200
    assert res.json()["assets"] == [{"id": asset_id, "kind": "image"}]


def test_validates_old_assets_beyond_library_page_limit(client, session_factory, auth_headers):
    """超过素材库 100 条的分页上限，也能逐个校验（这正是不能用 GET /api/library 的原因）。"""
    owner = _uid(session_factory)
    ids = [_asset(session_factory, owner) for _ in range(120)]
    listed = client.get("/api/library?limit=100", headers=auth_headers).json()
    assert len(listed) == 100

    body = _validate(client, auth_headers, [str(i) for i in ids]).json()
    assert len(body["assets"]) == 120
    assert {a["id"] for a in body["assets"]} == {str(i) for i in ids}


def test_response_has_no_bytes_or_url(client, session_factory, auth_headers):
    owner = _uid(session_factory)
    asset_id = _asset(session_factory, owner)
    item = _validate(client, auth_headers, [str(asset_id)]).json()["assets"][0]
    assert set(item) == {"id", "kind"}
    assert "url" not in str(item).lower()
    assert "storage" not in str(item).lower()


def test_requires_login(client):
    res = client.post("/api/library/validate-assets", json={"asset_ids": []})
    assert res.status_code == 401
