"""本机隔离预览入口（scripts/preview-admin.py）的定向测试。

这些用例只碰**新建的临时目录**：不读 `.env`、不碰业务库、不调用真实供应商。
子进程环境一律由 `preview.child_environment()` 的显式白名单构造。

关于"构建产物"：公开的 `api` 子命令**固定**托管 `apps/admin/dist`（不提供
`--admin-dist`，否则等于给"看旧后台"开后门）。需要临时产物的用例把脚本复制一份、
只改模块级 `ADMIN_DIST` 常量来驱动 —— 这是测试脚手架，不是生产开关。
"""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = REPO_ROOT / "scripts" / "preview-admin.py"
SERVER_DIR = REPO_ROOT / "apps" / "server"
FIXTURES = SERVER_DIR / "tests" / "fixtures"


def load_preview():
    spec = importlib.util.spec_from_file_location("preview_admin", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


preview = load_preview()


# ------------------------------------------------------------------ 工具函数


def run_cli(args, *, env=None, cwd=None, timeout=180, script: Path | None = None):
    return subprocess.run(
        [sys.executable, str(script or SCRIPT), *args],
        env=env if env is not None else preview.child_environment(os.environ),
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def sandbox_script(tmp_path: Path, *, admin_dist: Path | None = None) -> Path:
    """复制一份脚本并改写 ADMIN_DIST：让"构建产物缺失/自定义目录"可被测试。"""
    source = SCRIPT.read_text(encoding="utf-8")
    source = source.replace(
        "ROOT = Path(__file__).resolve().parents[1]",
        f'ROOT = Path(r"{REPO_ROOT}")',
    )
    if admin_dist is not None:
        source = source.replace(
            'ADMIN_DIST = ROOT / "apps" / "admin" / "dist"',
            f'ADMIN_DIST = Path(r"{admin_dist}")',
        )
    target = tmp_path / "sandbox-preview-admin.py"
    target.write_text(source, encoding="utf-8")
    return target


def stub_pnpm(tmp_path: Path, exit_code: int) -> dict[str, str]:
    """PATH 里放一个假 pnpm：只记录是否被调用，并按需返回退出码。"""
    binary_dir = tmp_path / "stub-bin"
    binary_dir.mkdir(exist_ok=True)
    marker = tmp_path / "pnpm-called.txt"
    stub = binary_dir / "pnpm"
    stub.write_text(f'#!/bin/sh\necho "$@" >> "{marker}"\nexit {exit_code}\n')
    stub.chmod(0o755)
    env = preview.child_environment(os.environ)
    env["PATH"] = f"{binary_dir}:{env['PATH']}"
    return env


def make_dist(root: Path, *, marker: str = "new-admin") -> Path:
    dist = root / "dist"
    (dist / "assets").mkdir(parents=True, exist_ok=True)
    (dist / "index.html").write_text(f'<!doctype html><div id="{marker}"></div>')
    (dist / "assets" / "app.js").write_text(f'console.log("{marker}")')
    (dist / "build-info.json").write_text(
        '{"version":"0.1.0","revision":null,"built_at":null,"dirty":null}'
    )
    return dist


def command_env() -> dict[str, str]:
    return preview.child_environment(os.environ)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_json(url: str, token: str | None = None, payload: dict | None = None, method=None):
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        url, data=data, method=method or ("POST" if data is not None else "GET")
    )
    request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=10) as response:
        body = response.read()
        return json.loads(body) if body else None


def http_bytes(url: str, token: str | None = None) -> bytes:
    request = urllib.request.Request(url)
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=10) as response:
        return response.read()


def wait_health(port: int, timeout: float = 45.0) -> None:
    deadline = time.time() + timeout
    last: Exception | None = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2):
                return
        except (urllib.error.URLError, ConnectionError, OSError) as exc:  # 还在启动
            last = exc
            time.sleep(0.2)
    raise AssertionError(f"API 未在 {timeout}s 内就绪：{last}")


def start_api(data: Path, dist: Path, port: int):
    return subprocess.Popen(
        [
            sys.executable,
            str(SCRIPT),
            "run-api",
            "--data-dir",
            str(data),
            "--admin-dist",
            str(dist),
            "--port",
            str(port),
            "--host",
            "127.0.0.1",
            "--cors-origins",
            preview.cors_origins([5187], []),
        ],
        env=command_env(),
        cwd=str(data),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def stop(process: subprocess.Popen) -> None:
    process.terminate()
    try:
        process.wait(timeout=30)
    except subprocess.TimeoutExpired:  # pragma: no cover - 兜底
        process.kill()
        process.wait(timeout=10)


# ------------------------------------------------------------------ 参数契约


def test_api_requires_explicit_demo_flag(tmp_path):
    data = tmp_path / "demo"
    result = run_cli(["api", "--data-dir", str(data)])
    assert result.returncode == 2
    assert "--demo" in result.stderr
    assert "preview:admin" in result.stderr, "要给完整示例，而不是只说缺参数"
    assert not data.exists(), "参数不合格时不能创建数据目录"


def test_api_requires_data_dir(tmp_path):
    result = run_cli(["api", "--demo"])
    assert result.returncode == 2
    assert "--data-dir" in result.stderr
    assert "preview:admin" in result.stderr


def test_api_rejects_public_admin_dist_override(tmp_path):
    """公开入口不允许指定别的托管目录（否则能指着历史 admin_dist 冒充新后台）。"""
    data = tmp_path / "demo"
    result = run_cli(
        ["api", "--demo", "--data-dir", str(data), "--admin-dist", str(make_dist(tmp_path))]
    )
    assert result.returncode == 2
    assert "admin-dist" in result.stderr
    assert not data.exists()


def test_api_only_accepts_loopback_host(tmp_path):
    data = tmp_path / "demo"
    result = run_cli(["api", "--demo", "--data-dir", str(data), "--host", "0.0.0.0"])
    assert result.returncode == 2
    assert "回环" in result.stderr
    assert not data.exists()


def test_api_rejects_remote_client_origin(tmp_path):
    data = tmp_path / "demo"
    result = run_cli(
        [
            "api",
            "--demo",
            "--data-dir",
            str(data),
            "--client-origin",
            "http://example.com",
        ]
    )
    assert result.returncode == 2
    assert "回环" in result.stderr
    assert not data.exists()


def test_api_rejects_invalid_ports(tmp_path):
    data = tmp_path / "demo"
    for args in (["--port", "70000"], ["--client-port", "0"]):
        result = run_cli(["api", "--demo", "--data-dir", str(data), *args])
        assert result.returncode == 2, args
        assert "1-65535" in result.stderr
    assert not data.exists()


# ------------------------------------------------------------------ 构建门


def test_build_failure_stops_before_creating_data(tmp_path):
    data = tmp_path / "demo"
    env = stub_pnpm(tmp_path, exit_code=1)
    script = sandbox_script(tmp_path, admin_dist=make_dist(tmp_path))
    result = run_cli(
        ["api", "--demo", "--data-dir", str(data)], env=env, script=script
    )
    assert result.returncode == 1
    assert "构建失败" in result.stderr
    assert (tmp_path / "pnpm-called.txt").is_file(), "必须真的尝试构建"
    assert not data.exists(), "构建失败时不能准备数据目录，更不能起服务"


def test_build_success_but_missing_dist_stops(tmp_path):
    data = tmp_path / "demo"
    empty_dist = tmp_path / "empty-dist"
    empty_dist.mkdir()
    env = stub_pnpm(tmp_path, exit_code=0)
    script = sandbox_script(tmp_path, admin_dist=empty_dist)
    result = run_cli(["api", "--demo", "--data-dir", str(data)], env=env, script=script)
    assert result.returncode == 1
    assert "构建产物缺失" in result.stderr
    assert not data.exists()


def test_refuses_unmarked_non_empty_dir(tmp_path):
    data = tmp_path / "demo"
    data.mkdir()
    (data / "someone-elses-file.txt").write_text("keep me")
    env = stub_pnpm(tmp_path, exit_code=0)
    script = sandbox_script(tmp_path, admin_dist=make_dist(tmp_path))
    result = run_cli(["api", "--demo", "--data-dir", str(data)], env=env, script=script)
    assert result.returncode == 1
    assert "演示首次启动" in result.stderr or "不属于本演示包" in result.stderr
    assert (data / "someone-elses-file.txt").read_text() == "keep me"
    assert not (data / "demo-state.json").exists(), "未标记目录不能被接管"


def test_refuses_symlinked_data_dir(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    env = stub_pnpm(tmp_path, exit_code=0)
    script = sandbox_script(tmp_path, admin_dist=make_dist(tmp_path))
    result = run_cli(["api", "--demo", "--data-dir", str(link)], env=env, script=script)
    assert result.returncode == 1
    assert "符号链接" in result.stderr
    assert not (real / "demo-state.json").exists()


# ------------------------------------------------------------------ init / 标记校验


def test_init_creates_nested_missing_directory(tmp_path):
    """回归：cwd 指向未创建的嵌套目录时曾经直接 FileNotFoundError。"""
    data = tmp_path / "a" / "b" / "demo"
    result = run_cli(["init", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 0, result.stderr
    assert (data / "demo-state.json").is_file()
    assert "演示数据已就绪" in result.stdout


def test_init_refuses_symlinked_dir(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    result = run_cli(["init", "--demo", "--data-dir", str(link)], env=command_env())
    assert result.returncode == 1
    assert "符号链接" in result.stderr
    assert not (real / "demo-state.json").exists()


def _initialized(tmp_path: Path) -> Path:
    data = tmp_path / "demo"
    result = run_cli(["init", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 0, result.stderr
    return data


def test_credentials_rejects_marker_symlink(tmp_path):
    data = _initialized(tmp_path)
    marker = data / "demo-state.json"
    secret = tmp_path / "elsewhere.json"
    marker.rename(secret)
    marker.symlink_to(secret)
    result = run_cli(["credentials", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 1
    assert "符号链接" in result.stderr


def test_credentials_rejects_db_symlink(tmp_path):
    data = _initialized(tmp_path)
    (data / "demo.db").write_text("")
    (data / "demo.db").unlink()
    (data / "demo.db").symlink_to(tmp_path / "not-here.db")
    result = run_cli(["credentials", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 1
    assert "符号链接" in result.stderr


def test_credentials_rejects_incomplete_marker(tmp_path):
    data = tmp_path / "demo"
    data.mkdir()
    (data / "demo-state.json").write_text(json.dumps({"kind": "huabu-local-demo/1"}))
    result = run_cli(["credentials", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 1
    assert "标记不完整" in result.stderr or "不属于本演示包" in result.stderr


def test_worker_requires_initialized_dir(tmp_path):
    data = tmp_path / "demo"
    data.mkdir()
    result = run_cli(["worker", "--demo", "--data-dir", str(data)], env=command_env())
    assert result.returncode == 1
    assert "还没初始化" in result.stderr
    assert list(data.iterdir()) == [], "worker 不允许顺手创建/初始化数据目录"


# ------------------------------------------------------------------ .env 拒绝


def test_api_refuses_env_in_initialized_dir_before_building(tmp_path):
    data = _initialized(tmp_path)
    (data / ".env").write_text("DATABASE_URL=sqlite:////real/business.db\n")
    env = stub_pnpm(tmp_path, exit_code=0)
    script = sandbox_script(tmp_path, admin_dist=make_dist(tmp_path))
    result = run_cli(["api", "--demo", "--data-dir", str(data)], env=env, script=script)
    assert result.returncode == 1
    assert ".env" in result.stderr
    assert not (tmp_path / "pnpm-called.txt").exists(), "有 .env 就不该浪费一次构建"


def test_restart_refuses_env_added_after_init_and_keeps_data(tmp_path):
    data = _initialized(tmp_path)
    db_files = [data / "demo.db", data / "demo.db-wal", data / "demo.db-shm"]
    (data / ".env").write_text("JWT_SECRET=not-used\n")
    before = {p.name: (p.read_bytes() if p.exists() else None) for p in db_files}

    result = run_cli(
        [
            "run-api",
            "--data-dir",
            str(data),
            "--admin-dist",
            str(make_dist(tmp_path)),
            "--port",
            str(free_port()),
            "--host",
            "127.0.0.1",
            "--cors-origins",
            preview.cors_origins([5187], []),
        ],
        env=command_env(),
        cwd=data,
    )
    assert result.returncode == 1
    assert ".env" in result.stderr
    after = {p.name: (p.read_bytes() if p.exists() else None) for p in db_files}
    assert after == before, "拒绝启动时不能改动演示库"


def test_env_symlink_is_refused_without_reading_target(tmp_path):
    data = _initialized(tmp_path)
    target = tmp_path / "fake.env"
    target.write_text("JWT_SECRET=synthetic\n")
    (data / ".env").symlink_to(target)
    result = run_cli(
        [
            "run-api",
            "--data-dir",
            str(data),
            "--admin-dist",
            str(make_dist(tmp_path)),
            "--port",
            str(free_port()),
            "--host",
            "127.0.0.1",
            "--cors-origins",
            preview.cors_origins([5187], []),
        ],
        env=command_env(),
        cwd=data,
    )
    assert result.returncode == 1
    assert "符号链接" in result.stderr


# ------------------------------------------------------------------ run-* 门槛


def test_run_commands_require_child_context(tmp_path):
    """run-* 是父进程专用通道：没有父进程注入的环境标记就直接拒绝。"""
    data = _initialized(tmp_path)
    dist = make_dist(tmp_path)
    env = {k: v for k, v in os.environ.items() if k not in {"HUABU_PREVIEW_CHILD", "HUABU_DEMO_MODE"}}
    commands = {
        "run-api": [
            "--data-dir", str(data),
            "--admin-dist", str(dist),
            "--port", str(free_port()),
            "--host", "127.0.0.1",
            "--cors-origins", preview.cors_origins([5187], []),
        ],
        "run-init": ["--data-dir", str(data)],
        "run-worker": ["--data-dir", str(data)],
    }
    for command, args in commands.items():
        result = run_cli([command, *args], env=env)
        assert result.returncode == 2, command
        assert "HUABU_PREVIEW_CHILD" in result.stderr, command


# ------------------------------------------------------------------ 环境隔离


def test_child_environment_drops_inherited_business_config():
    parent = {
        "PATH": "/usr/bin",
        "DATABASE_URL": "sqlite:////real/business.db",
        "JWT_SECRET": "real-secret",
        "PROVIDER_API_KEY": "sk-real",
        "HTTP_PROXY": "http://proxy.invalid:8080",
        "LANG": "zh_CN.UTF-8",
        "HOME": "/home/someone",
    }
    env = preview.child_environment(parent)
    for leaked in ("DATABASE_URL", "JWT_SECRET", "PROVIDER_API_KEY", "HTTP_PROXY", "HOME"):
        assert leaked not in env, f"{leaked} 不能继承到子进程"
    assert env["HUABU_DEMO_MODE"] == "1"
    assert env["PYTHONPATH"] == str(SERVER_DIR)
    assert env["PATH"] == "/usr/bin"


def test_cors_defaults_to_local_client_port():
    value = preview.cors_origins([5187], [])
    assert "http://localhost:5187" in value
    assert "http://127.0.0.1:5187" in value
    assert "app://huabu" in value
    assert "0.0.0.0" not in value


# ------------------------------------------------------------------ 托管目录


def test_mount_admin_serves_given_dir_only(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.main import mount_admin

    new_dist = make_dist(tmp_path, marker="new-admin")
    old_dist = make_dist(tmp_path / "old", marker="old-admin")

    app = FastAPI()
    assert mount_admin(app, new_dist) is True
    client = TestClient(app)

    assert client.get("/admin").content == (new_dist / "index.html").read_bytes()
    assert client.get("/admin/assets/app.js").content == (new_dist / "assets" / "app.js").read_bytes()
    assert client.get("/admin/build-info.json").content == (new_dist / "build-info.json").read_bytes()
    assert client.get("/admin/any/spa/route").content == (new_dist / "index.html").read_bytes()
    assert client.get("/admin/assets/old.js").status_code == 404
    assert b"old-admin" not in client.get("/admin").content
    assert (old_dist / "index.html").read_text() != (new_dist / "index.html").read_text()


def test_main_honours_admin_dist_env(tmp_path):
    dist = make_dist(tmp_path)
    env = {
        "PATH": os.environ.get("PATH", os.defpath),
        "PYTHONPATH": str(SERVER_DIR),
        "HUABU_ADMIN_DIST": str(dist),
    }
    probe = "from app.main import admin_dist_dir; print(admin_dist_dir())"
    result = subprocess.run(
        [sys.executable, "-c", probe],
        env=env,
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == str(dist.resolve())


def test_main_refuses_missing_override_dir(tmp_path):
    missing = tmp_path / "no-dist"
    env = {
        "PATH": os.environ.get("PATH", os.defpath),
        "PYTHONPATH": str(SERVER_DIR),
        "HUABU_ADMIN_DIST": str(missing),
    }
    result = subprocess.run(
        [sys.executable, "-c", "import app.main"],
        env=env,
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode != 0
    assert "HUABU_ADMIN_DIST" in result.stderr
    assert "拒绝启动" in result.stderr


# ------------------------------------------------------------------ 供应商 guard


def test_worker_refuses_non_offline_provider(tmp_path):
    data = tmp_path / "demo"
    data.mkdir()
    code = (
        "import importlib.util, sys\n"
        f"spec = importlib.util.spec_from_file_location('preview_admin', r'{SCRIPT}')\n"
        "module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)\n"
        "provider, resolver = module.install_offline_provider()\n"
        "from app import worker\n"
        "chosen, _, reference = resolver(None, 'offline-mock')\n"
        "assert chosen is provider, '离线 mock 必须可用'\n"
        "try:\n"
        "    resolver(None, 'laozhang')\n"
        "except worker.ProviderUnavailable as exc:\n"
        "    print('REJECTED', 'offline-mock' in str(exc))\n"
        "else:\n"
        "    raise SystemExit('guard missing: 非 offline-mock 竟然被放行')\n"
    )
    env = command_env()
    result = subprocess.run(
        [sys.executable, "-c", code],
        env=env,
        cwd=str(data),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert "REJECTED True" in result.stdout


def http_status(url: str, token: str | None, payload: dict) -> tuple[int, dict]:
    """发一次 POST，返回 (状态码, JSON)；4xx 也当数据返回，方便断言稳定错误码。"""
    request = urllib.request.Request(
        url, data=json.dumps(payload).encode(), method="POST"
    )
    request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read()
            return response.status, (json.loads(body) if body else {})
    except urllib.error.HTTPError as exc:
        body = exc.read()
        return exc.code, (json.loads(body) if body else {})


def test_agent_provider_guard_only_allows_offline_mock(tmp_path):
    """install_offline_provider 也要钉死 Agent 的供应商解析，绝不只保护 worker。"""
    data = tmp_path / "demo"
    data.mkdir()
    code = (
        "import importlib.util\n"
        "from types import SimpleNamespace\n"
        f"spec = importlib.util.spec_from_file_location('preview_admin', r'{SCRIPT}')\n"
        "module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)\n"
        "provider, _resolver = module.install_offline_provider()\n"
        "from app.routers import agent\n"
        "built = []\n"
        "def boom(*a, **k):\n"
        "    built.append(1); raise AssertionError('拒绝路径不得构造真实供应商')\n"
        "agent.build_provider = boom\n"
        "agent.pick_key = boom\n"
        "demo = agent._provider_for(None, SimpleNamespace(provider='offline-mock', provider_id=None))\n"
        "assert demo is provider, '离线 mock 的模型必须能用同一个 mock 实例'\n"
        "for bad in (SimpleNamespace(provider='laozhang', provider_id=None),\n"
        "            SimpleNamespace(provider='offline-mock', provider_id='some-real-provider'),\n"
        "            SimpleNamespace(provider='openai_compatible', provider_id='p')):\n"
        "    try:\n"
        "        agent._provider_for(None, bad)\n"
        "    except Exception as exc:\n"
        "        assert 'offline-mock' in str(exc), str(exc)\n"
        "    else:\n"
        "        raise SystemExit('guard missing: agent 放行了非离线模型')\n"
        "assert built == [], '拒绝时必须直接返回，不得尝试联网/取 Key'\n"
        "print('AGENT_GUARD_OK')\n"
    )
    env = command_env()
    result = subprocess.run(
        [sys.executable, "-c", code],
        env=env,
        cwd=str(data),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert "AGENT_GUARD_OK" in result.stdout


# ------------------------------------------------------------------ 端到端


def test_run_api_serves_ai_storyboard_split_on_offline_mock(tmp_path):
    """run-api 子进程里 AI 自动拆镜真的可用：证明保护装在了启动路径上（不是死代码）。"""
    data = tmp_path / "demo"
    data.mkdir()
    dist = make_dist(tmp_path, marker="e2e-storyboard")
    port = free_port()
    process = start_api(data, dist, port)
    base = f"http://127.0.0.1:{port}"
    try:
        wait_health(port)
        state = json.loads((data / "demo-state.json").read_text(encoding="utf-8"))
        token = http_json(
            base + "/api/auth/login",
            payload={"account": "demo", "password": state["password"]},
        )["token"]
        models = http_json(base + "/api/models", token)
        text_models = [model for model in models if model["kind"] == "text"]
        assert text_models, models
        text_uid = text_models[0]["uid"]

        before = http_json(base + "/api/me", token)["credits"]
        status, body = http_status(
            base + "/api/agent/storyboard",
            token,
            # 无空行：本地分段规则一个镜头都给不出来，只能靠模型
            {"script": "雨夜的巷口停留\n她收起伞\n他抬头看她", "context": "民国巷口",
             "model_id": text_uid},
        )
        assert status == 200, body
        assert len(body["shots"]) == 2, body
        assert all(set(shot) == {"title", "prompt", "motion"} for shot in body["shots"])
        assert all(shot["title"] and shot["prompt"] for shot in body["shots"])
        assert body["wallet"] == "paid"
        assert body["credit_cost"] == 1
        assert http_json(base + "/api/me", token)["credits"] == before - 1

        # 老 /chat 仍走同一套离线 mock（marker 分支不能误伤它）
        status, chat = http_status(
            base + "/api/agent/chat", token, {"message": "帮我搭流程", "model_id": text_uid}
        )
        assert status == 200, chat
        assert "【模拟文案】" in chat["raw"]

        # 非 uid（同 id 的另一条挂载）和图片模型都在扣费前被拦下
        image_uid = next(model["uid"] for model in models if model["kind"] == "image")
        status, _ = http_status(
            base + "/api/agent/storyboard", token,
            {"script": "任意脚本", "model_id": "demo-text"},
        )
        assert status == 400
        status, refused = http_status(
            base + "/api/agent/storyboard", token,
            {"script": "任意脚本", "model_id": image_uid},
        )
        assert status == 400
        assert refused["code"] == "need_text_model"
    finally:
        stop(process)


def test_api_and_worker_process_synthetic_task_and_survive_restart(tmp_path):
    """真进程、真 HTTP、真 worker：出图、出视频，并验证重启不重置数据。"""
    data = tmp_path / "demo"
    data.mkdir()
    dist = make_dist(tmp_path, marker="e2e-admin")
    port = free_port()

    process = start_api(data, dist, port)
    base = f"http://127.0.0.1:{port}"
    try:
        wait_health(port)

        # 托管的是本次构建：HTML / JS / build-info 逐字节一致
        assert http_bytes(base + "/admin") == (dist / "index.html").read_bytes()
        assert http_bytes(base + "/admin/assets/app.js") == (dist / "assets" / "app.js").read_bytes()
        assert http_bytes(base + "/admin/build-info.json") == (dist / "build-info.json").read_bytes()

        health = http_json(base + "/api/health")
        assert health["status"] == "ok"
        assert health["build"]["revision"] is None  # 本用例没写服务端构建元数据

        state = json.loads((data / "demo-state.json").read_text(encoding="utf-8"))
        token = http_json(
            base + "/api/auth/login",
            payload={"account": "demo", "password": state["password"]},
        )["token"]

        models = http_json(base + "/api/models", token)
        assert {model["id"] for model in models} >= {"demo-image", "demo-video"}

        me_before = http_json(base + "/api/me", token)
        credits_before = me_before["credits"]

        image_task = http_json(
            base + "/api/nodes/demo-image/generate",
            token,
            {"model_id": "demo-image", "prompt": "端到端模拟出图"},
        )["task_id"]
        worker = subprocess.run(
            [sys.executable, str(SCRIPT), "run-worker", "--data-dir", str(data), "--once"],
            env=command_env(),
            cwd=str(data),
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert worker.returncode == 0, worker.stdout + worker.stderr

        image = wait_task(base, token, image_task)
        assert image["status"] == "succeeded", image
        assert http_bytes(base + f"/api/assets/{image['asset_id']}", token).startswith(
            b"\x89PNG\r\n\x1a\n"
        )

        # 视频走的是 fixtures 里的真实字节
        video_task = http_json(
            base + "/api/nodes/demo-video/generate",
            token,
            {"model_id": "demo-video", "prompt": "端到端模拟出视频"},
        )["task_id"]
        worker = subprocess.run(
            [sys.executable, str(SCRIPT), "run-worker", "--data-dir", str(data), "--once"],
            env=command_env(),
            cwd=str(data),
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert worker.returncode == 0, worker.stdout + worker.stderr
        video = wait_task(base, token, video_task)
        assert video["status"] == "succeeded", video
        video_bytes = http_bytes(base + f"/api/assets/{video['asset_id']}", token)
        assert video_bytes == (FIXTURES / "mock-video.mp4").read_bytes()

        # 编辑画布：加一个节点，重启后必须还在
        projects = http_json(base + "/api/projects", token)
        canvas_id = http_json(base + f"/api/projects/{projects[0]['id']}/canvases", token)[0]["id"]
        canvas = http_json(base + f"/api/canvases/{canvas_id}", token)
        nodes = [
            {key: node[key] for key in ("id", "kind", "title", "x", "y", "params")}
            for node in canvas["nodes"]
        ]
        nodes.append(
            {"id": "edit-1", "kind": "text", "title": "重启保留验证", "x": 900, "y": 120, "params": {}}
        )
        saved = http_json(
            base + f"/api/canvases/{canvas_id}",
            token,
            {"viewport": canvas["viewport"], "version": canvas["version"], "nodes": nodes,
             "edges": canvas["edges"], "groups": canvas.get("groups", [])},
            method="PUT",
        )
        assert saved["version"] == canvas["version"] + 1

        credits_after_work = http_json(base + "/api/me", token)["credits"]
        assert credits_after_work < credits_before, "付费模型应实际扣积分"
    finally:
        stop(process)

    # 同一目录重启：余额不回填、画布编辑不重置
    restarted = start_api(data, dist, port)
    try:
        wait_health(port)
        token = http_json(
            base + "/api/auth/login",
            payload={"account": "demo", "password": state["password"]},
        )["token"]
        assert http_json(base + "/api/me", token)["credits"] == credits_after_work
        assert http_json(base + "/api/me", token)["credits"] != credits_before

        canvas = http_json(base + f"/api/canvases/{canvas_id}", token)
        title_by_id = {node["id"]: node["title"] for node in canvas["nodes"]}
        assert title_by_id.get("edit-1") == "重启保留验证"

        marker = json.loads((data / "demo-state.json").read_text(encoding="utf-8"))
        assert marker["kind"] == "huabu-local-demo/1"
    finally:
        stop(restarted)


def wait_task(base: str, token: str, task_id: str) -> dict:
    deadline = time.time() + 30
    task: dict | None = None
    while time.time() < deadline:
        task = http_json(base + f"/api/tasks/{task_id}", token)
        if task["status"] not in {"pending", "running"}:
            return task
        time.sleep(0.2)
    raise AssertionError(f"任务未在 30s 内结束：{task}")


# ---------------------------------------------------------- 相对 data-dir 不重复拼接


def _capture_run_child(monkeypatch):
    """把 run_child 换成记录器：只验证父进程**转发**给孩子的东西，不真的起进程。"""
    calls: list[tuple[list[str], Path]] = []

    def fake(argv, *, env, cwd):
        calls.append((list(argv), Path(cwd)))
        return 0

    monkeypatch.setattr(preview, "run_child", fake)
    return calls


def test_init_relative_data_dir_does_not_double_join(tmp_path):
    """回归：相对 data-dir 曾在 cwd=data_dir 的 child 里被再次拼接成 <dir>/<dir>。"""
    result = run_cli(["init", "--demo", "--data-dir", "demo-rel"], cwd=tmp_path, env=command_env())

    assert result.returncode == 0, result.stderr
    assert (tmp_path / "demo-rel" / "demo-state.json").is_file()
    assert not (tmp_path / "demo-rel" / "demo-rel").exists()


def test_init_forwards_resolved_absolute_data_dir(tmp_path, monkeypatch):
    calls = _capture_run_child(monkeypatch)
    monkeypatch.chdir(tmp_path)

    code = preview.command_init(SimpleNamespace(data_dir="demo-rel"))

    assert code == 0
    argv, cwd = calls[0]
    resolved = (tmp_path / "demo-rel").resolve()
    assert cwd == resolved
    assert argv[argv.index("--data-dir") + 1] == str(resolved)
    # 原始（未解析）路径只用于父进程的标记/符号链接校验，不能传给子进程
    assert argv[argv.index("--data-dir") + 1] != "demo-rel"


def test_worker_forwards_resolved_absolute_data_dir(tmp_path, monkeypatch):
    assert run_cli(
        ["init", "--demo", "--data-dir", "demo-rel"], cwd=tmp_path, env=command_env()
    ).returncode == 0
    calls = _capture_run_child(monkeypatch)
    monkeypatch.chdir(tmp_path)

    code = preview.command_worker(
        SimpleNamespace(data_dir="demo-rel", once=True, wait_one=False, max_tasks=None)
    )

    assert code == 0
    argv, cwd = calls[0]
    resolved = (tmp_path / "demo-rel").resolve()
    assert cwd == resolved
    assert argv[argv.index("--data-dir") + 1] == str(resolved)
    assert "--once" in argv
