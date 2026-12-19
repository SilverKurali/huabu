"""R82/R86 媒体编辑能力：数据驱动的图片/视频/人声端点。

R86 起按「操作 = 后台一条 Model 行（media_operation 非空）」从库解析供应商/模型名，
不再硬编码 adapter=="liblibai"。这里验证：鉴权、参数/素材校验、media_not_configured、
media_adapter_unsupported，以及成功/失败路径（monkeypatch 解析器避免真网络）。
"""

import uuid
from types import SimpleNamespace

from app.models import Model, Provider
from app.routers import media as media_mod

_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
_MP4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isom" + b"\x00" * 40
_WAV = b"RIFF\x00\x00\x00\x00WAVE" + b"\x00" * 32


def _upload_image(client, headers, content=_PNG, mime="image/png"):
    r = client.post(
        "/api/upload/image", files={"file": ("a.png", content, mime)}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _upload_video(client, headers):
    r = client.post(
        "/api/upload/video", files={"file": ("a.mp4", _MP4, "video/mp4")}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _upload_audio(client, headers):
    r = client.post(
        "/api/upload/audio", files={"file": ("a.wav", _WAV, "audio/wav")}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _seed_media_model(session_factory, operation, adapter="liblibai", model_id="upstream-model"):
    """在库里种一条媒体编辑能力 Model 行，指向一个指定 adapter 的供应商。"""
    with session_factory() as session:
        provider = Provider(
            name="media-test",
            adapter=adapter,
            base_url="https://example.com/v1",
            api_key="test-key",
            enabled=True,
        )
        session.add(provider)
        session.commit()
        session.refresh(provider)
        session.add(
            Model(
                id=model_id,
                provider=str(provider.id),
                provider_id=provider.id,
                display_name=model_id,
                kind="image",
                media_operation=operation,
                enabled=True,
            )
        )
        session.commit()


class _FakeResult:
    def __init__(self, status, image_bytes=None, error_code=None):
        self.status = status
        self.image_bytes = image_bytes
        self.error_code = error_code
        self.mime = "image/png"


class _FakeProvider:
    media_capable = True

    def __init__(self, result):
        self._result = result
        self.last_call = None

    def edit_image(self, operation, image, model=None, **params):
        self.last_call = (operation, image, model, params)
        return self._result


class _FakeVideoProvider:
    media_capable = True

    def __init__(self, result):
        self._result = result

    def edit_video(self, operation, video, model=None, **params):
        return self._result


class _FakeAudioProvider:
    media_capable = True

    def __init__(self, result):
        self._result = result

    def separate_audio(self, audio, model=None):
        return self._result


class _StemResult:
    def __init__(self, stems, error_code=None):
        self.status = "succeeded" if stems else "failed"
        self.stems = stems
        self.error_code = error_code


def _fake_resolve(provider):
    row = SimpleNamespace(id=uuid.uuid4(), api_key="k", bridge_url=None)
    model = SimpleNamespace(id="upstream-model")
    return lambda session, operation: (provider, row, "test-key", model)


# ---- 鉴权 / 参数 / 素材校验 ----


def test_edit_requires_auth(client):
    r = client.post(
        "/api/media/image/00000000-0000-0000-0000-000000000000/edit",
        json={"operation": "upscale"},
    )
    assert r.status_code == 401


def test_edit_invalid_operation(client, auth_headers):
    asset_id = _upload_image(client, auth_headers)
    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "hack"},
        headers=auth_headers,
    )
    assert r.status_code == 422
    assert r.json()["code"] == "invalid_operation"


def test_edit_asset_not_found(client, auth_headers):
    r = client.post(
        "/api/media/image/00000000-0000-0000-0000-000000000000/edit",
        json={"operation": "upscale"},
        headers=auth_headers,
    )
    assert r.status_code == 404


# ---- 数据驱动解析（R86） ----


def test_edit_media_not_configured(client, auth_headers):
    """没配对应 media_operation 的模型行 → 400 media_not_configured（不再硬编码 liblibai）。"""
    asset_id = _upload_image(client, auth_headers)
    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "upscale"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "media_not_configured"


def test_edit_media_adapter_unsupported(client, auth_headers, session_factory):
    """模型行指向非媒体适配器（chat_completions）→ 400 media_adapter_unsupported。"""
    _seed_media_model(session_factory, "upscale", adapter="chat_completions")
    asset_id = _upload_image(client, auth_headers)
    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "upscale"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "media_adapter_unsupported"


# ---- 成功 / 失败路径（monkeypatch 解析器，避免真网络） ----


def test_edit_success_creates_new_asset(client, auth_headers, monkeypatch):
    asset_id = _upload_image(client, auth_headers)
    provider = _FakeProvider(_FakeResult("succeeded", image_bytes=b"RESULT-PNG"))
    monkeypatch.setattr(media_mod, "_resolve_media_provider", _fake_resolve(provider))

    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "upscale", "scale": 4},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["asset_id"] != asset_id
    assert body["mime"] == "image/png"
    assert body["bytes"] == len(b"RESULT-PNG")
    op, image, model, params = provider.last_call
    assert op == "upscale"
    assert image == _PNG
    assert model == "upstream-model"  # 后台配置的上游模型名透传给适配器
    assert params == {"scale": 4}


def test_edit_upstream_failure_maps_code(client, auth_headers, monkeypatch):
    asset_id = _upload_image(client, auth_headers)
    provider = _FakeProvider(_FakeResult("failed", error_code="provider_empty"))
    monkeypatch.setattr(media_mod, "_resolve_media_provider", _fake_resolve(provider))

    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "matting"},
        headers=auth_headers,
    )
    assert r.status_code == 502
    assert r.json()["code"] == "provider_empty"


def test_edit_unknown_upstream_error_uses_generic_code(client, auth_headers, monkeypatch):
    asset_id = _upload_image(client, auth_headers)
    provider = _FakeProvider(_FakeResult("failed", error_code="some_vendor_specific_code"))
    monkeypatch.setattr(media_mod, "_resolve_media_provider", _fake_resolve(provider))

    r = client.post(
        f"/api/media/image/{asset_id}/edit",
        json={"operation": "matting"},
        headers=auth_headers,
    )
    assert r.status_code == 502
    assert r.json()["code"] == "media_upstream_error"


def test_video_edit_success_creates_new_video(client, auth_headers, monkeypatch):
    asset_id = _upload_video(client, auth_headers)
    provider = _FakeVideoProvider(_FakeResult("succeeded", image_bytes=b"VIDEO-BYTES"))
    monkeypatch.setattr(media_mod, "_resolve_media_provider", _fake_resolve(provider))

    r = client.post(
        f"/api/media/video/{asset_id}/edit",
        json={"operation": "subtitle_erase"},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["asset_id"] != asset_id
    assert body["mime"] == "image/png"  # 适配器默认 mime，真 Key 联调时是 video/mp4
    assert body["bytes"] == len(b"VIDEO-BYTES")


def test_video_edit_not_video(client, auth_headers):
    image_id = _upload_image(client, auth_headers)
    r = client.post(
        f"/api/media/video/{image_id}/edit",
        json={"operation": "subtitle_erase"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "not_video"


def test_video_edit_invalid_operation(client, auth_headers):
    asset_id = _upload_video(client, auth_headers)
    r = client.post(
        f"/api/media/video/{asset_id}/edit",
        json={"operation": "hack"},
        headers=auth_headers,
    )
    assert r.status_code == 422


def test_audio_separate_success(client, auth_headers, monkeypatch):
    asset_id = _upload_audio(client, auth_headers)
    provider = _FakeAudioProvider(
        _StemResult([("vocals", b"VOCALS"), ("background", b"BG")])
    )
    monkeypatch.setattr(media_mod, "_resolve_media_provider", _fake_resolve(provider))

    r = client.post(f"/api/media/audio/{asset_id}/separate", headers=auth_headers)
    assert r.status_code == 200, r.text
    stems = r.json()["stems"]
    assert [s["name"] for s in stems] == ["vocals", "background"]
    assert all(s["mime"] == "audio/mpeg" for s in stems)
    assert all(s["asset_id"] for s in stems)


def test_audio_separate_not_audio(client, auth_headers):
    video_id = _upload_video(client, auth_headers)
    r = client.post(f"/api/media/audio/{video_id}/separate", headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "not_audio"
