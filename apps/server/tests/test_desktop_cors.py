"""安装包的真实Origin必须被默认服务端接受，避免开发端可用、安装包登录失败。"""
import os
from pathlib import Path
import subprocess
import sys


def test_clean_server_accepts_desktop_origin_without_wildcard(tmp_path):
    result = subprocess.run(
        [sys.executable, "-c", '''
from fastapi.testclient import TestClient
from app.main import app
with TestClient(app) as client:
    headers = {"Origin":"app://huabu", "Access-Control-Request-Method":"POST", "Access-Control-Request-Headers":"authorization,content-type"}
    response = client.options("/api/auth/login",headers=headers)
    assert response.status_code == 200, (response.status_code,response.text)
    assert response.headers["access-control-allow-origin"] == "app://huabu"
    headers["Origin"] = "https://untrusted.invalid"
    response = client.options("/api/auth/login",headers=headers)
    assert response.status_code == 400
    assert "access-control-allow-origin" not in response.headers
'''],
        cwd=tmp_path,
        env={
            "PATH": os.environ.get("PATH", ""),
            "PYTHONPATH": str(Path(__file__).resolve().parents[1]),
            "DATABASE_URL": "sqlite:///" + str(tmp_path / "cors.db"),
            "ASSET_DIR": str(tmp_path / "assets"),
            "JWT_SECRET": "isolated-desktop-cors-test-more-than-32-bytes",
        },
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
