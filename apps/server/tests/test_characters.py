"""社区角色路由测试：发布 / 市场 / 兑换 / 下架。"""

import uuid
from datetime import datetime, timedelta, timezone
from io import BytesIO

from sqlalchemy import select

from app import wallet
from app.models import CharacterAsset, CharacterRedemption, Ledger, User
from app.security import hash_password


def _headers(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post("/api/auth/login", json={"account": account, "password": "secret123"}).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _body(**updates):
    body = {
        "name": "小满",
        "description": "甜美女主角",
        "setting": "短发，白裙，性格温柔",
        "ref_asset_ids": [],
        "voice": "冰糖",
        "price": 0,
        "currency": "paid",
        "expires_at": None,
        "total_quantity": None,
        "donation_percent": 0,
    }
    body.update(updates)
    return body


def test_share_list_detail_and_unshare(auth_headers, client):
    response = client.post("/api/community/characters", json=_body(), headers=auth_headers)
    assert response.status_code == 200, response.text
    created = response.json()
    assert created["name"] == "小满"
    assert created["status"] == "available"
    assert created["owned"] is True

    page = client.get("/api/community/characters", headers=auth_headers).json()
    assert page["total"] == 1
    assert page["items"][0]["author"] == "alice"

    detail = client.get(f"/api/community/characters/{created['id']}", headers=auth_headers).json()
    assert detail["setting"] == "短发，白裙，性格温柔"
    assert detail["voice"] == "冰糖"

    assert client.delete(f"/api/community/characters/{created['id']}", headers=auth_headers).status_code == 204
    assert client.get("/api/community/characters", headers=auth_headers).json()["total"] == 0
    assert client.get(f"/api/community/characters/{created['id']}", headers=auth_headers).status_code == 404


def test_share_validation_and_limits(auth_headers, client):
    cases = [
        (_body(name=" "), 400, "invalid_name"),
        (_body(currency="none"), 400, "invalid_currency"),
        (_body(price=41, currency="free"), 400, "price_too_high"),
        (_body(total_quantity=0), 400, "invalid_quantity"),
        (_body(donation_percent=101), 422, None),
        (_body(expires_at="2000-01-01T00:00:00+00:00"), 400, "already_expired"),
    ]
    for body, status, code in cases:
        response = client.post("/api/community/characters", json=body, headers=auth_headers)
        assert response.status_code == status, response.text
        if code:
            assert response.json()["code"] == code

    response = client.post(
        "/api/community/characters",
        json=_body(price=1, currency="free", expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat()),
        headers=auth_headers,
    )
    assert response.status_code == 200
    assert response.json()["status"] == "available"


def test_share_rejects_foreign_reference_asset(auth_headers, client, session_factory):
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        user.credits = 0
        other = User(account="owner", password_hash=hash_password("secret123"))
        session.add(other)
        session.flush()
        from app.models import Asset
        asset = Asset(owner_id=other.id, kind="image", storage_key="foreign.png")
        session.add(asset)
        session.commit()
        foreign_id = str(asset.id)

    response = client.post(
        "/api/community/characters", json=_body(ref_asset_ids=[foreign_id]), headers=auth_headers
    )
    assert response.status_code == 400
    assert response.json()["code"] == "foreign_asset"


def _upload_image(client, headers, name="ref.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    response = client.post(
        "/api/upload/image",
        files={"file": (name, BytesIO(data), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


def test_redeem_free_copies_owned_images_and_no_money(auth_headers, client, session_factory):
    image_id = _upload_image(client, auth_headers)
    created = client.post(
        "/api/community/characters", json=_body(ref_asset_ids=[image_id]), headers=auth_headers
    ).json()
    bob = _headers(client, "bob")

    response = client.post(f"/api/community/characters/{created['id']}/redeem", headers=bob)
    assert response.status_code == 200, response.text
    redeemed = response.json()
    assert redeemed["name"] == "小满"
    assert len(redeemed["ref_asset_ids"]) == 1
    assert redeemed["ref_asset_ids"][0] != image_id

    copied = client.get(f"/api/assets/{redeemed['ref_asset_ids'][0]}", headers=bob)
    assert copied.status_code == 200
    assert copied.content.startswith(b"\x89PNG")

    detail = client.get(f"/api/community/characters/{created['id']}", headers=bob).json()
    assert detail["copy_count"] == 1


def test_paid_redeem_splits_income_and_donation(auth_headers, client, session_factory):
    with session_factory() as session:
        alice = session.scalar(select(User).where(User.account == "alice"))
        alice.credits = 0
        bob = User(account="bob", password_hash=hash_password("secret123"), credits=100)
        session.add(bob)
        session.commit()

    created = client.post(
        "/api/community/characters", json=_body(price=100, donation_percent=30), headers=auth_headers
    ).json()
    bob_headers = _headers(client, "bob")
    response = client.post(f"/api/community/characters/{created['id']}/redeem", headers=bob_headers)
    assert response.status_code == 200, response.text

    with session_factory() as session:
        alice = session.scalar(select(User).where(User.account == "alice"))
        bob = session.scalar(select(User).where(User.account == "bob"))
        assert alice.credits == 70
        assert bob.credits == 0
        redemption = session.scalar(select(CharacterRedemption))
        assert (redemption.price, redemption.owner_share, redemption.donation) == (100, 70, 30)
        kinds = {row.kind for row in session.scalars(select(Ledger))}
        assert "consume" in kinds
        assert "adjust" in kinds


def test_free_redeem_credits_today_bucket_and_validates_limit(auth_headers, client, session_factory, monkeypatch):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    now = datetime(2026, 11, 2, 10, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
    monkeypatch.setattr(wallet, "local_now", lambda value=None: now)
    with session_factory() as session:
        alice = session.scalar(select(User).where(User.account == "alice"))
        alice.credits = 0
        bob = User(account="bob", password_hash=hash_password("secret123"), credits=0)
        session.add(bob)
        session.commit()

    created = client.post(
        "/api/community/characters",
        json=_body(price=40, currency="free", donation_percent=50, total_quantity=1),
        headers=auth_headers,
    ).json()
    bob_headers = _headers(client, "bob")
    response = client.post(f"/api/community/characters/{created['id']}/redeem", headers=bob_headers)
    assert response.status_code == 200, response.text

    with session_factory() as session:
        alice = session.scalar(select(User).where(User.account == "alice"))
        bob = session.scalar(select(User).where(User.account == "bob"))
        assert wallet.free_balance(session, alice.id, wallet.active_day()) == 60
        assert wallet.free_balance(session, bob.id, wallet.active_day()) == 0
        asset = session.get(CharacterAsset, uuid.UUID(created["id"]))
        assert asset.remaining == 0

    sold_out = client.post(f"/api/community/characters/{created['id']}/redeem", headers=_headers(client, "carol"))
    assert sold_out.status_code == 400
    assert sold_out.json()["code"] == "sold_out"


def test_redeem_rejects_own_expired_and_insufficient(auth_headers, client, session_factory):
    own = client.post("/api/community/characters", json=_body(), headers=auth_headers).json()
    response = client.post(f"/api/community/characters/{own['id']}/redeem", headers=auth_headers)
    assert response.status_code == 400
    assert response.json()["code"] == "cannot_redeem_own"

    with session_factory() as session:
        alice = session.scalar(select(User).where(User.account == "alice"))
        alice.credits = 100
        session.commit()
    paid = client.post("/api/community/characters", json=_body(price=50), headers=auth_headers).json()
    bob_headers = _headers(client, "bob")
    insufficient = client.post(f"/api/community/characters/{paid['id']}/redeem", headers=bob_headers)
    assert insufficient.status_code == 400
    assert insufficient.json()["code"] == "insufficient_credits"


def test_expired_asset_is_visible_but_not_redeemable(auth_headers, client, session_factory):
    created = client.post("/api/community/characters", json=_body(price=0), headers=auth_headers).json()
    with session_factory() as session:
        asset = session.get(CharacterAsset, uuid.UUID(created["id"]))
        asset.expires_at = datetime(2000, 1, 1, tzinfo=timezone.utc)
        session.commit()
    detail = client.get(f"/api/community/characters/{created['id']}", headers=auth_headers).json()
    assert detail["status"] == "expired"
    response = client.post(f"/api/community/characters/{created['id']}/redeem", headers=_headers(client, "bob"))
    assert response.status_code == 400
    assert response.json()["code"] == "expired"
