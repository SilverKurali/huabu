"""工作室上传/素材库回归：视频上传、容器校验、归属、尺寸上限、回存不覆盖原件。

这些用例只碰测试内存库与临时素材目录（conftest 已隔离），
不读真实业务库、不调用真实供应商。
"""

import pytest

# 最小合法 mp4：ftyp box（brand isom）+ free box，够魔数校验用
MINIMAL_MP4 = (
    b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2"
    b"\x00\x00\x00\x08free"
)
# 最小合法 mov：ftyp brand 'qt  '
MINIMAL_MOV = b"\x00\x00\x00\x14ftypqt  \x00\x00\x02\x00qt  " + b"\x00\x00\x00\x08free"
# 最小 WebM/Matroska：EBML magic + 一小段头
MINIMAL_WEBM = b"\x1aE\xdf\xa3\x42\x86\x81\x01\x42\xf7\x81\x01" + b"\x00" * 32
NOT_A_CONTAINER = b"this is definitely not a video container"


def _upload_video(client, headers, data=MINIMAL_MP4, mime="video/mp4", name="clip.mp4"):
    return client.post(
        "/api/upload/video",
        headers=headers,
        files={"file": (name, data, mime)},
    )


def _upload_image(client, headers, name="ref.png"):
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
    return client.post(
        "/api/upload/image", headers=headers, files={"file": (name, png, "image/png")}
    )


def _second_user(client):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_upload_video_creates_readable_asset(client, auth_headers):
    res = _upload_video(client, auth_headers, name="拍摄素材.mp4")
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["kind"] == "video"
    assert body["mime"] == "video/mp4"
    assert body["bytes"] == len(MINIMAL_MP4)
    assert body["filename"] == "拍摄素材.mp4"

    # 落库后必须能原样读回（客户端 useAsset 就靠这个播放）
    got = client.get(f"/api/assets/{body['asset_id']}", headers=auth_headers)
    assert got.status_code == 200
    assert got.headers["content-type"].startswith("video/mp4")
    assert got.content == MINIMAL_MP4


def test_upload_video_accepts_mov_and_webm_containers(client, auth_headers):
    mov = _upload_video(client, auth_headers, data=MINIMAL_MOV, mime="video/quicktime", name="a.mov")
    assert mov.status_code == 201, mov.text
    assert mov.json()["mime"] == "video/quicktime"

    webm = _upload_video(client, auth_headers, data=MINIMAL_WEBM, mime="video/webm", name="a.webm")
    assert webm.status_code == 201, webm.text
    assert webm.json()["mime"] == "video/webm"


def test_upload_video_normalizes_m4v_alias(client, auth_headers):
    res = _upload_video(client, auth_headers, mime="video/x-m4v", name="alias.m4v")
    assert res.status_code == 201, res.text
    assert res.json()["mime"] == "video/mp4"


@pytest.mark.parametrize(
    "mime",
    ["text/plain", "application/octet-stream", "image/png", "video/avi", ""],
)
def test_upload_video_rejects_non_video_mime(client, auth_headers, mime):
    res = _upload_video(client, auth_headers, mime=mime)
    assert res.status_code == 400
    assert res.json()["code"] == "invalid_type"


@pytest.mark.parametrize(
    ("data", "mime"),
    [
        (NOT_A_CONTAINER, "video/mp4"),
        (NOT_A_CONTAINER, "video/webm"),
        (MINIMAL_MP4, "video/webm"),  # 声明与真实容器不一致
        (MINIMAL_WEBM, "video/mp4"),
        (b"", "video/mp4"),
    ],
)
def test_upload_video_rejects_content_mismatch(client, auth_headers, data, mime):
    res = _upload_video(client, auth_headers, data=data, mime=mime)
    assert res.status_code == 400
    assert res.json()["code"] in {"invalid_content", "empty"}


def test_upload_video_size_limit_is_enforced(client, auth_headers, monkeypatch):
    monkeypatch.setattr("app.routers.upload.MAX_VIDEO_MB", 1)
    oversized = MINIMAL_MP4 + b"\x00" * (1024 * 1024)
    res = _upload_video(client, auth_headers, data=oversized)
    assert res.status_code == 400
    assert res.json()["code"] == "too_large"


def test_upload_video_sanitizes_filename(client, auth_headers):
    res = _upload_video(client, auth_headers, name="../../etc/evil.mp4")
    assert res.status_code == 201, res.text
    assert res.json()["filename"] == "evil.mp4"


def test_library_lists_and_filters_video(client, auth_headers):
    assert _upload_image(client, auth_headers).status_code == 201
    assert _upload_video(client, auth_headers).status_code == 201

    everything = client.get("/api/library", headers=auth_headers).json()
    assert {item["kind"] for item in everything} == {"image", "video"}

    videos = client.get("/api/library?kind=video", headers=auth_headers).json()
    assert [item["kind"] for item in videos] == ["video"]
    assert videos[0]["mime"] == "video/mp4"
    assert videos[0]["label"] == "clip.mp4"

    images = client.get("/api/library?kind=image", headers=auth_headers).json()
    assert [item["kind"] for item in images] == ["image"]

    audio = client.get("/api/library?kind=audio", headers=auth_headers).json()
    assert audio == []

    # 未知 kind 不报错，退回「全部」（保持旧行为）
    bogus = client.get("/api/library?kind=bogus", headers=auth_headers).json()
    assert {item["kind"] for item in bogus} == {"image", "video"}


def test_library_and_assets_respect_ownership(client, auth_headers):
    bob_headers = _second_user(client)
    bob_asset = _upload_video(client, bob_headers, name="bob.mp4").json()["asset_id"]

    alice_library = client.get("/api/library?kind=video", headers=auth_headers).json()
    assert alice_library == []

    bob_library = client.get("/api/library?kind=video", headers=bob_headers).json()
    assert [item["id"] for item in bob_library] == [bob_asset]

    # 读别人的素材 → 403；删别人的素材 → 404（不泄露存在性）
    assert client.get(f"/api/assets/{bob_asset}", headers=auth_headers).status_code == 403
    assert (
        client.delete(f"/api/library/{bob_asset}", headers=auth_headers).status_code == 404
    )


def test_export_roundtrip_creates_new_asset_without_overwriting(client, auth_headers):
    original = _upload_video(client, auth_headers, name="原片.mp4").json()
    exported = _upload_video(
        client,
        auth_headers,
        data=MINIMAL_MP4 + b"\x00\x00\x00\x08free",
        name="剪辑导出.mp4",
    ).json()

    assert exported["asset_id"] != original["asset_id"]
    # 原件字节完全没被改动
    original_bytes = client.get(f"/api/assets/{original['asset_id']}", headers=auth_headers).content
    assert original_bytes == MINIMAL_MP4
    exported_bytes = client.get(f"/api/assets/{exported['asset_id']}", headers=auth_headers).content
    assert len(exported_bytes) == len(MINIMAL_MP4) + 8

    videos = client.get("/api/library?kind=video", headers=auth_headers).json()
    assert len(videos) == 2


def test_image_upload_still_uses_its_own_limits(client, auth_headers):
    """视频接入不能放宽/改动既有图片上传：超过 10MB 仍然拒绝。"""
    big_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * (10 * 1024 * 1024 + 1)
    res = client.post(
        "/api/upload/image",
        headers=auth_headers,
        files={"file": ("big.png", big_png, "image/png")},
    )
    assert res.status_code == 400
    assert res.json()["code"] == "too_large"


def test_upload_image_accepts_gif(client, auth_headers):
    """R85：视频剪辑台导出的 GIF 回存走图片上传，GIF87a/GIF89a 两种签名都要收。"""
    for magic in (b"GIF87a", b"GIF89a"):
        payload = magic + b"\x00" * 16
        res = client.post(
            "/api/upload/image",
            headers=auth_headers,
            files={"file": ("clip.gif", payload, "image/gif")},
        )
        assert res.status_code == 201, res.text
        body = res.json()
        assert body["kind"] == "image"
        assert body["mime"] == "image/gif"
        got = client.get(f"/api/assets/{body['asset_id']}", headers=auth_headers)
        assert got.status_code == 200
        assert got.headers["content-type"].startswith("image/gif")
        assert got.content == payload


def test_upload_image_rejects_gif_content_mismatch(client, auth_headers):
    res = client.post(
        "/api/upload/image",
        headers=auth_headers,
        files={"file": ("fake.gif", b"definitely not a gif", "image/gif")},
    )
    assert res.status_code == 400
    assert res.json()["code"] == "invalid_content"
