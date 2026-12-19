"""图片 AI 描述：成功、asset 不存在、无 vision 模型、上游失败。"""

import uuid

from fastapi import HTTPException
from sqlalchemy import select

import app.storage as storage
from app.models import Asset, User
from app.routers import prompt as prompt_mod


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeModel:
    def __init__(self, id="m1"):
        self.id = id
        self.kind = "text"
        self.enabled = True


def _make_image(session_factory) -> str:
    """创建一张测试图片 asset + 假文件，返回 asset_id。"""
    with session_factory() as s:
        user = s.scalar(select(User).where(User.account == "alice"))
        asset_id = uuid.uuid4()
        s.add(
            Asset(
                id=asset_id,
                owner_id=user.id,
                kind="image",
                storage_key=f"{asset_id}.png",
                mime="image/png",
                bytes=8,
            )
        )
        s.commit()
    path = storage.ASSET_DIR / f"{asset_id}.png"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x89PNG\r\n\x1a\n")
    return str(asset_id)


def test_describe_success(client, auth_headers, session_factory, monkeypatch):
    asset_id = _make_image(session_factory)
    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", lambda s: FakeModel("v1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text",
        lambda s, m, p, reference_images=None: FakeResult("succeeded", "一张红蓝分界的色块图"),
    )
    r = client.post("/api/prompt/describe-image", json={"asset_id": asset_id}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["description"] == "一张红蓝分界的色块图"


def test_describe_asset_not_found(client, auth_headers):
    r = client.post(
        "/api/prompt/describe-image", json={"asset_id": str(uuid.uuid4())}, headers=auth_headers
    )
    assert r.status_code == 404


def test_describe_no_vision_model(client, auth_headers, session_factory, monkeypatch):
    asset_id = _make_image(session_factory)

    def raise_no_model(_s):
        raise HTTPException(status_code=400, detail={"code": "no_vision_model", "message": "没有视觉模型"})

    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", raise_no_model)
    r = client.post("/api/prompt/describe-image", json={"asset_id": asset_id}, headers=auth_headers)
    assert r.status_code == 400


def test_describe_upstream_failure(client, auth_headers, session_factory, monkeypatch):
    asset_id = _make_image(session_factory)
    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", lambda s: FakeModel("v1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text",
        lambda s, m, p, reference_images=None: FakeResult("failed", error_code="provider_bad_response"),
    )
    r = client.post("/api/prompt/describe-image", json={"asset_id": asset_id}, headers=auth_headers)
    assert r.status_code == 502
