"""创作者插件下载端点。

被断言的六件事，每件都对应一个真实会踩的坑：

1. 200 + ``text/javascript``：Agent/浏览器拿到的东西必须能直接当脚本跑；
2. ``X-Plugin-Sha256`` 与内容真实摘要一致：用户拿它核对"我下的是不是这份"；
3. ``Content-Disposition: attachment``：浏览器点链接要下载，不能在标签里渲染一坨代码；
4. ``X-Plugin-Version`` 来自同步时写下的 ``VERSION.json``：出问题要能问"你跑的是哪版"；
5. 产物缺失时 **404** 而不是空文件：空文件会被当成"插件坏了"排查半天；
6. 公开可下载（不需要 Authorization）：首次安装不该先登录。
"""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import plugin_download

URL = "/download/huabu-plugin.mjs"


@pytest.fixture()
def client() -> TestClient:
    return TestClient(app)


def _real_plugin_dir() -> Path:
    return plugin_download.plugin_dir()


def test_repo_artifact_is_present() -> None:
    """仓库里必须带一份产物 —— 否则客户装完服务端就没有东西可下。"""
    path = plugin_download.plugin_file()
    assert path.is_file(), f"缺 {path}；先跑 node tools/creator-plugin/build.mjs 再 node scripts/sync-plugin-dist.mjs"
    meta = json.loads((path.parent / "VERSION.json").read_text("utf-8"))
    assert meta["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()


def test_download_returns_the_artifact(client: TestClient) -> None:
    disk = plugin_download.plugin_file().read_bytes()
    resp = client.get(URL)
    assert resp.status_code == 200
    assert resp.content == disk
    assert resp.headers["content-type"].startswith("text/javascript")
    assert resp.headers["x-plugin-sha256"] == hashlib.sha256(disk).hexdigest()
    assert "attachment" in resp.headers["content-disposition"]
    assert resp.headers["x-plugin-version"] == json.loads(
        (plugin_download.plugin_dir() / "VERSION.json").read_text("utf-8")
    )["version"]


def test_download_needs_no_authorization(client: TestClient) -> None:
    """不带任何凭据也能下（首次安装时用户还没有 key）。"""
    resp = client.get(URL, headers={})
    assert resp.status_code != 401


def test_missing_artifact_is_404(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """产物缺失 → 404 + 中文说明，绝不给空文件。"""
    monkeypatch.setenv(plugin_download.PLUGIN_DIST_ENV, str(tmp_path))
    resp = TestClient(app).get(URL)
    assert resp.status_code == 404
    assert resp.json()["code"] == "not_found"
    assert "插件" in resp.json()["message"]


def test_version_header_absent_when_meta_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """只有产物、没有 VERSION.json 时照样能下，只是不带版本头（不编造假版本号）。"""
    shutil.copyfile(_real_plugin_dir() / "huabu-plugin.mjs", tmp_path / "huabu-plugin.mjs")
    monkeypatch.setenv(plugin_download.PLUGIN_DIST_ENV, str(tmp_path))
    resp = TestClient(app).get(URL)
    assert resp.status_code == 200
    assert "x-plugin-version" not in resp.headers
    assert resp.headers["x-plugin-sha256"]
