"""视频剪辑：FFmpeg 无损截取生成新视频素材。"""

import shutil
import subprocess

import pytest

pytestmark = pytest.mark.skipif(
    shutil.which("ffmpeg") is None, reason="需要系统 ffmpeg 才能测试视频剪辑"
)


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _make_test_video(tmp_path) -> bytes:
    """生成 2 秒真实可播放的 mp4（有视频流，FFmpeg 才能裁剪）。"""
    out = tmp_path / "clip-source.mp4"
    proc = subprocess.run(
        [
            "ffmpeg", "-y",
            "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=2",
            "-c:v", "mpeg4", "-q:v", "4", str(out),
        ],
        capture_output=True,
    )
    assert proc.returncode == 0, proc.stderr.decode(errors="replace")
    return out.read_bytes()


def _upload_video(client, headers, data):
    return client.post(
        "/api/upload/video",
        files={"file": ("source.mp4", data, "video/mp4")},
        headers=headers,
    )


def test_clip_video_creates_new_asset(auth_headers, client, tmp_path):
    up = _upload_video(client, auth_headers, _make_test_video(tmp_path))
    assert up.status_code == 201
    asset_id = up.json()["asset_id"]

    r = client.post(
        f"/api/upload/assets/{asset_id}/clip", json={"start": 0, "end": 1}, headers=auth_headers
    )
    assert r.status_code == 201
    body = r.json()
    assert body["kind"] == "video"
    assert body["mime"] == "video/mp4"
    assert body["asset_id"] != asset_id  # 新素材，不覆盖源

    # 新素材可读
    got = client.get(f"/api/assets/{body['asset_id']}", headers=auth_headers)
    assert got.status_code == 200
    assert got.headers["content-type"].startswith("video/mp4")


def test_clip_requires_owner(auth_headers, client, tmp_path):
    up = _upload_video(client, auth_headers, _make_test_video(tmp_path))
    bob = _register(client, "bob")
    assert client.post(
        f"/api/upload/assets/{up.json()['asset_id']}/clip",
        json={"start": 0, "end": 1},
        headers=bob,
    ).status_code == 403


def test_clip_rejects_non_video(auth_headers, client):
    # 用图片素材测"只能剪辑视频"
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    up = client.post(
        "/api/upload/image", files={"file": ("a.png", data, "image/png")}, headers=auth_headers
    )
    assert client.post(
        f"/api/upload/assets/{up.json()['asset_id']}/clip",
        json={"start": 0, "end": 1},
        headers=auth_headers,
    ).status_code == 400


def test_clip_rejects_invalid_range(auth_headers, client, tmp_path):
    up = _upload_video(client, auth_headers, _make_test_video(tmp_path))
    asset_id = up.json()["asset_id"]
    assert client.post(
        f"/api/upload/assets/{asset_id}/clip", json={"start": 1, "end": 1}, headers=auth_headers
    ).status_code == 422
    assert client.post(
        f"/api/upload/assets/{asset_id}/clip", json={"start": 0, "end": 999}, headers=auth_headers
    ).status_code == 422  # 超 300 秒上限
