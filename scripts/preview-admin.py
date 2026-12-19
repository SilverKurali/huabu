"""本机隔离预览入口：先构建本次管理后台，再用**合成数据目录**起 API / worker。

为什么要单独做一个入口，而不是 `pnpm server`：

- `app/config.py` 的 `Settings(env_file=".env")` 是按**当前工作目录**读 `.env` 的。
  在 `apps/server` 里直接 `uvicorn app.main:app` 会读到本机真实配置（供应商 Key、
  业务库路径），那不是"模拟预览"，而是半个生产服务。
- `app/main.py` 默认托管 `apps/server/admin_dist`（git 跟踪的历史构建）。
  子命令 `api` 会先在**本次**构建成功后才继续，并用 `HUABU_ADMIN_DIST` 明确指定
  `apps/admin/dist`；构建失败直接非零退出，绝不回退旧产物。

隔离手法（顺序不能改）：

1. 只做文件操作与子进程调度，**本进程从不 import `app`**；
2. 子进程的环境变量是**显式白名单**（`child_environment`），不继承调用者的
   `DATABASE_URL` / 供应商 Key / 代理变量；
3. 子进程先 `prepare_data()` 校验数据目录标记、再写死合成配置、再 `chdir` 到数据目录
   （那里没有 `.env`），**最后**才 `import app`。

数据目录规则复用 `deploy/customer/demo/runtime.py` 的 `prepare_data`：没有
`demo-state.json` 标记的非空目录一律拒绝；符号链接拒绝；已初始化目录重启不重置账号、
余额与画布。演示密码只写在数据目录里的 `demo-state.json`（0600），
`credentials` 子命令只在终端显示给本机使用者，不写日志、不进仓库。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
SERVER_DIR = ROOT / "apps" / "server"
ADMIN_DIST = ROOT / "apps" / "admin" / "dist"
DEMO_RUNTIME = ROOT / "deploy" / "customer" / "demo" / "runtime.py"
MOCK_PROVIDER_DIR = SERVER_DIR / "scripts"
FIXTURES_DIR = SERVER_DIR / "tests" / "fixtures"

STATE_FILE = "demo-state.json"
STATE_KIND = "huabu-local-demo/1"
LOOPBACK = "127.0.0.1"
DEFAULT_PORT = 8016
DEFAULT_CLIENT_PORT = 5187
ADMIN_DIST_ENV = "HUABU_ADMIN_DIST"

USAGE_EXAMPLE = (
    "pnpm preview:admin api --demo --data-dir /path/to/empty-demo-dir\n"
    "  （客户端另开：pnpm --filter @huabu/client exec vite --host 127.0.0.1 --port 5187 --strictPort）\n"
    "  （worker 另开：pnpm preview:admin worker --demo --data-dir /path/to/empty-demo-dir）"
)

#: 子进程环境里绝不允许继承的键：业务库、密钥、供应商地址、代理。
INHERITED_KEYS = (
    "DATABASE_URL",
    "ASSET_DIR",
    "JWT_SECRET",
    "PUBLIC_REGISTRATION_ENABLED",
    "CORS_ORIGINS",
    "TRUSTED_PROXIES",
    "PROVIDER_API_KEY",
    "PROVIDER_BASE_URL",
    "PROVIDER_TIMEOUT",
    "AGNES_API_KEY",
    "AGNES_BASE_URL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
)

#: 合成配置。真实供应商地址一律指向本机 9 端口（必然连不通），
#: 真正能被调用的只有离线 `offline-mock`。
OFFLINE_BASE_URL = "http://127.0.0.1:9/offline-mock"


class PreviewError(RuntimeError):
    """带退出码的预览错误：用法问题 2，构建/运行问题 1。"""

    def __init__(self, message: str, exit_code: int = 2) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def load_demo_runtime():
    """按路径加载 demo runtime：它只依赖标准库，导入阶段不会碰 app。"""
    if not DEMO_RUNTIME.is_file():
        raise PreviewError(f"缺少演示运行时：{DEMO_RUNTIME}", exit_code=1)
    spec = importlib.util.spec_from_file_location("huabu_demo_runtime", DEMO_RUNTIME)
    if spec is None or spec.loader is None:  # pragma: no cover - 环境损坏
        raise PreviewError(f"无法加载演示运行时：{DEMO_RUNTIME}", exit_code=1)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def server_python() -> str:
    override = os.environ.get("HUABU_PYTHON", "").strip()
    if override:
        return override
    candidate = SERVER_DIR / ".venv" / "bin" / "python"
    return str(candidate) if candidate.is_file() else sys.executable


def cors_origins(client_ports: list[int], extra: list[str]) -> str:
    """只放行本机客户端 origin（含 app://huabu 的桌面壳）。"""
    values: list[str] = []
    for port in client_ports:
        values.extend([f"http://localhost:{port}", f"http://127.0.0.1:{port}"])
    values.extend(origin.strip() for origin in extra if origin.strip())
    values.append("app://huabu")
    deduped: list[str] = []
    for value in values:
        if value not in deduped:
            deduped.append(value)
    return ",".join(deduped)


def child_environment(parent_env: dict[str, str]) -> dict[str, str]:
    """显式白名单环境：不继承业务配置、密钥或代理。

    只保留跑 Python 需要的 PATH（以及可选的 LANG）。其余键一律由子进程按
    合成数据目录重新写入，见 `bootstrap_child()`。
    """
    env = {
        "PATH": parent_env.get("PATH") or os.defpath,
        "PYTHONPATH": str(SERVER_DIR),
        "PYTHONUNBUFFERED": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "HUABU_PREVIEW_CHILD": "1",
        "HUABU_DEMO_MODE": "1",
    }
    lang = parent_env.get("LANG")
    if lang:
        env["LANG"] = lang
    return env


LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
LOOPBACK_ORIGIN_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


def ensure_loopback_host(host: str) -> str:
    """预览只允许回环地址：这不是"默认值"，而是硬约束（避免误暴露到局域网）。"""
    value = (host or "").strip()
    if value not in LOOPBACK_HOSTS:
        raise PreviewError(
            f"--host 只接受回环地址（127.0.0.1 / localhost / ::1），拒绝 {value!r}；"
            "本机预览不要监听 0.0.0.0 或局域网地址",
        )
    return value


def validate_port(value: object, label: str) -> int:
    try:
        port = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise PreviewError(f"{label} 必须是整数端口") from exc
    if not 1 <= port <= 65535:
        raise PreviewError(f"{label} 必须在 1-65535 之间（实际 {port}）")
    return port


def validate_client_origins(origins: list[str]) -> list[str]:
    """额外 origin 只能是本机回环；远程 origin 一律拒绝。"""
    checked: list[str] = []
    for origin in origins:
        value = origin.strip()
        if not value:
            continue
        parsed = urlparse(value)
        if parsed.scheme not in {"http", "https"}:
            raise PreviewError(f"--client-origin 只接受 http(s) 的本地地址，拒绝 {value!r}")
        host = (parsed.hostname or "").lower()
        if host not in LOOPBACK_ORIGIN_HOSTS:
            raise PreviewError(f"--client-origin 只能是本机回环地址，拒绝 {value!r}")
        if parsed.port is not None:
            validate_port(parsed.port, "--client-origin 端口")
        checked.append(value)
    return checked


def ensure_no_env_file(root: Path) -> None:
    """数据目录里不允许出现 `.env`（含符号链接）：不读内容，直接拒绝。

    只靠"chdir 到数据目录后没有 .env"是不够的 —— 目录初始化之后、重启之前，
    任何东西都可能往里面放一个 `.env`，那会被 `Settings(env_file=".env")` 读走。
    """
    candidate = root / ".env"
    if candidate.is_symlink():
        raise PreviewError(
            f"数据目录里出现符号链接 {candidate}：拒绝启动（不会去读它指向的文件）", exit_code=1
        )
    if candidate.exists():
        raise PreviewError(
            f"数据目录里出现 .env（{candidate}）：预览只接受合成配置，拒绝读取该文件",
            exit_code=1,
        )


def require_child_context() -> None:
    """run-* 是父进程专用通道：手工调用会把"已构建的 dist / 合成环境"绕开。"""
    if os.environ.get("HUABU_PREVIEW_CHILD") != "1" or os.environ.get("HUABU_DEMO_MODE") != "1":
        raise PreviewError(
            "run-* 子命令只能由 preview:admin 父进程以合成环境拉起（需要 "
            "HUABU_PREVIEW_CHILD=1 与 HUABU_DEMO_MODE=1）；请改用 api/worker/init/credentials",
        )


def read_state(data_dir: Path) -> dict:
    """只读校验已有数据目录的标记；**不创建**目录、不改文件。"""
    if data_dir.is_symlink():
        raise PreviewError("数据目录不能是符号链接", exit_code=1)
    marker = data_dir / STATE_FILE
    if marker.is_symlink():
        raise PreviewError(f"数据目录标记不能是符号链接：{marker}", exit_code=1)
    if (data_dir / "demo.db").is_symlink():
        raise PreviewError("演示数据库不能是符号链接，拒绝读取", exit_code=1)
    if not marker.is_file():
        raise PreviewError(
            f"数据目录还没初始化：{data_dir}\n"
            "先运行：pnpm preview:admin api --demo --data-dir "
            f"{data_dir}",
            exit_code=1,
        )
    try:
        state = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PreviewError(f"数据目录标记不可读：{marker}", exit_code=1) from exc
    # 与 prepare_data 同口径：只看 kind 不够，密钥/密码缺失或过短的标记同样不可信。
    if (
        not isinstance(state, dict)
        or state.get("kind") != STATE_KIND
        or not isinstance(state.get("jwt_secret"), str)
        or len(state["jwt_secret"]) < 48
        or not isinstance(state.get("password"), str)
        or len(state["password"]) < 16
    ):
        raise PreviewError("数据目录不属于本演示包（标记不完整或被改过），拒绝使用", exit_code=1)
    return state


def bootstrap_child(data_dir: Path) -> tuple[dict, object]:
    """子进程：校验数据目录 → 写死合成配置 → chdir → 注入 sys.path。

    必须在 `import app` **之前**调用：`Settings` 在导入时就按 cwd 读 `.env`。
    """
    raw_dir = data_dir.expanduser()
    runtime = load_demo_runtime()
    # 传未解析路径：复用「符号链接拒绝」这条规则（resolve 之后就看不出来了）
    try:
        state = runtime.prepare_data(raw_dir)
    except RuntimeError as exc:
        raise PreviewError(str(exc), exit_code=1) from exc
    data_dir = raw_dir.resolve()
    ensure_no_env_file(data_dir)  # 数据目录里被塞了 .env 就在 import app 之前退出
    for key in INHERITED_KEYS:
        os.environ.pop(key, None)
    os.environ.update(
        {
            "HUABU_DEMO_MODE": "1",
            "HUABU_DEMO_DATA": str(data_dir),
            "DATABASE_URL": "sqlite:///" + str(data_dir / "demo.db"),
            "ASSET_DIR": str(data_dir / "assets"),
            "JWT_SECRET": state["jwt_secret"],
            "PUBLIC_REGISTRATION_ENABLED": "false",
            "TRUSTED_PROXIES": "",
            "PROVIDER_API_KEY": "",
            "AGNES_API_KEY": "",
            "PROVIDER_BASE_URL": OFFLINE_BASE_URL,
            "AGNES_BASE_URL": OFFLINE_BASE_URL,
            "JOB_IDLE_SLEEP_SECONDS": "0.2",
            "JOB_RECOVER_INTERVAL_SECONDS": "2",
        }
    )
    os.chdir(data_dir)  # Settings(env_file=".env") 读 cwd；这里没有 .env
    if str(SERVER_DIR) not in sys.path:
        sys.path.insert(0, str(SERVER_DIR))
    return state, runtime


def install_offline_provider(
    scripts_dir: Path = MOCK_PROVIDER_DIR, fixtures_dir: Path = FIXTURES_DIR
):
    """把 worker **与 Agent** 的供应商解析都钉死成离线 mock（必须在合成 env 之后调用）。

    为什么要连 Agent 一起钉：`/api/agent/storyboard`、`/api/agent/chat` 走的是
    `routers/agent._provider_for`，**不是** worker 的 `self_provider`。
    只护 worker 的话，演示窗口里点一下 AI 拆镜就会按数据库里的真实供应商
    构造适配器（真实 base_url + Key 池）——那是真实的出站调用。
    所以这里把两条解析路径都换成"只认 offline-mock"，其它一律拒绝且不构造适配器。
    """
    sys.path.insert(0, str(scripts_dir))
    import mock_provider  # noqa: PLC0415  —— 依赖 sys.path，必须在函数内导入
    from fastapi import HTTPException  # noqa: PLC0415
    from app import worker as worker_module  # noqa: PLC0415
    from app.routers import agent as agent_module  # noqa: PLC0415

    mock_provider.FIXTURES = Path(fixtures_dir)
    provider = mock_provider.MockProvider(delay_seconds=0.2)

    def only_demo(_session, reference: str):
        if reference != "offline-mock":
            raise worker_module.ProviderUnavailable(
                "演示模式只允许离线模拟模型（offline-mock）；该任务指向的供应商已被禁用"
            )
        return provider, None, ""

    def only_demo_agent(_session, model):
        """Agent 的解析接缝：只放行 demo 数据里的 offline-mock 模型。"""
        if (
            getattr(model, "provider", "") != mock_provider.MockProvider.name
            or getattr(model, "provider_id", None) is not None
        ):
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "provider_unavailable",
                    "message": "演示模式只允许离线模拟模型（offline-mock）；该模型的供应商已被禁用",
                },
            )
        return provider

    worker_module.self_provider = only_demo
    agent_module._provider_for = only_demo_agent
    return provider, only_demo


def build_admin() -> None:
    """构建管理后台；失败直接非零退出，绝不继续启动旧产物。"""
    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise PreviewError("找不到 pnpm；请先安装 pnpm 12（packageManager 已锁定）", exit_code=1)
    print("… 构建 @huabu/admin（本次构建）", file=sys.stderr)
    completed = subprocess.run([pnpm, "--filter", "@huabu/admin", "build"], cwd=ROOT)
    if completed.returncode != 0:
        raise PreviewError(
            "admin 构建失败：已停止。不会启动，也不会回退到历史构建 apps/server/admin_dist",
            exit_code=1,
        )


def require_dist(path: Path) -> Path:
    index = path / "index.html"
    if not index.is_file():
        raise PreviewError(f"构建产物缺失：{index}；先成功构建 @huabu/admin", exit_code=1)
    return path.expanduser().resolve()


# --------------------------------------------------------------------- 子命令


def command_api(args: argparse.Namespace) -> int:
    # 先不要 resolve：prepare_data 要能看出「用户传的就是一个符号链接」。
    raw_dir = Path(args.data_dir).expanduser()
    host = ensure_loopback_host(args.host)
    port = validate_port(args.port, "--port")
    client_ports = [validate_port(item, "--client-port") for item in args.client_port]
    extra_origins = validate_client_origins(args.client_origin)
    ensure_no_env_file(raw_dir)  # 纯检查，不创建目录；有 .env 就不必浪费一次构建

    build_admin()
    # 托管目录固定为本次构建产物：不接受命令行指定别的目录（那等于给"看旧后台"开后门）。
    dist = require_dist(ADMIN_DIST)
    # 父进程先按同一套规则拒绝未标记目录：错误在起进程之前就暴露，数据目录也不会被创建。
    try:
        load_demo_runtime().prepare_data(raw_dir)
    except RuntimeError as exc:
        raise PreviewError(str(exc), exit_code=1) from exc
    data_dir = raw_dir.resolve()
    origins = cors_origins(client_ports, extra_origins)
    env = child_environment(os.environ)
    print(
        f"… API http://{host}:{port}/admin（托管 {dist}）\n"
        f"… CORS: {origins}\n… 数据目录: {data_dir}",
        file=sys.stderr,
    )
    return run_child(
        [
            "run-api",
            "--data-dir",
            str(data_dir),
            "--admin-dist",
            str(dist),
            "--port",
            str(port),
            "--host",
            host,
            "--cors-origins",
            origins,
        ],
        env=env,
        cwd=data_dir,
    )


def command_init(args: argparse.Namespace) -> int:
    # 与 api 同一顺序：先对**未解析**路径做符号链接/标记校验，再由 prepare_data 建目录，
    # 最后用 resolve() 后的真实目录当 cwd —— 直接用未创建的路径当 cwd 会 FileNotFoundError。
    raw_dir = Path(args.data_dir).expanduser()
    ensure_no_env_file(raw_dir)
    try:
        load_demo_runtime().prepare_data(raw_dir)
    except RuntimeError as exc:
        raise PreviewError(str(exc), exit_code=1) from exc
    data_dir = raw_dir.resolve()
    env = child_environment(os.environ)
    # 子进程 cwd 已经是 data_dir：必须转**解析后的绝对路径**，否则相对路径会被二次拼接
    return run_child(["run-init", "--data-dir", str(data_dir)], env=env, cwd=data_dir)


def command_worker(args: argparse.Namespace) -> int:
    # 必须先由 API 初始化：worker 不创建目录、不补数据。
    raw_dir = Path(args.data_dir).expanduser()
    read_state(raw_dir)
    data_dir = raw_dir.resolve()
    env = child_environment(os.environ)
    # 同 init：worker 的 cwd=data_dir，只能收绝对路径
    forwarded: list[str] = ["run-worker", "--data-dir", str(data_dir)]
    if args.once:
        forwarded.append("--once")
    if args.wait_one:
        forwarded.append("--wait-one")
    if args.max_tasks is not None:
        forwarded.extend(["--max-tasks", str(args.max_tasks)])
    return run_child(forwarded, env=env, cwd=data_dir)


def command_credentials(args: argparse.Namespace) -> int:
    raw_dir = Path(args.data_dir).expanduser()
    state = read_state(raw_dir)
    # 只打到终端：不写日志、不落文件、不进程间传递。
    print("仅本机演示使用，不适用于正式环境。")
    print("管理后台账号：admin；体验客户端账号：demo")
    print("本机首次启动生成的密码：" + state["password"])
    return 0


def command_run_api(args: argparse.Namespace) -> int:
    require_child_context()
    state, runtime = bootstrap_child(Path(args.data_dir))
    dist = require_dist(Path(args.admin_dist))
    os.environ[ADMIN_DIST_ENV] = str(dist)
    os.environ["CORS_ORIGINS"] = args.cors_origins
    runtime.install_network_guard()  # 演示模式禁止出站（真实供应商一律打不通）
    # API 进程同样要钉死供应商：Agent 走的是 routers.agent._provider_for，
    # 不在这里装保护，窗口里的 AI 拆镜就会按数据库配置构造真实适配器。
    install_offline_provider()

    import app.main as main_module  # noqa: PLC0415  —— 必须在 env/chdir 之后

    runtime.seed_demo(state)  # 幂等：已有用户就什么都不做（不补余额、不重置画布）
    import uvicorn  # noqa: PLC0415

    uvicorn.run(main_module.app, host=args.host, port=args.port, log_level="info")
    return 0


def command_run_init(args: argparse.Namespace) -> int:
    require_child_context()
    state, runtime = bootstrap_child(Path(args.data_dir))
    runtime.seed_demo(state)
    print("演示数据已就绪；重启不会重置账号、余额或画布。")
    return 0


def command_run_worker(args: argparse.Namespace) -> int:
    require_child_context()
    _, runtime = bootstrap_child(Path(args.data_dir))
    runtime.install_network_guard()
    install_offline_provider()
    from app.queue_worker import main as queue_worker_main  # noqa: PLC0415

    forwarded: list[str] = []
    if args.once:
        forwarded.append("--once")
    if args.wait_one:
        forwarded.append("--wait-one")
    if args.max_tasks is not None:
        forwarded.extend(["--max-tasks", str(args.max_tasks)])
    return queue_worker_main(forwarded)


def run_child(argv: list[str], *, env: dict[str, str], cwd: Path) -> int:
    """拉起隔离子进程，并把 Ctrl-C / SIGTERM 转发给它。

    不转发的话 `kill <父进程>` 会留下一个还在监听端口的孤儿 API —— 本机预览最常见的
    "端口被占用"就是这么来的。
    """
    process = subprocess.Popen(
        [server_python(), str(Path(__file__).resolve()), *argv],
        env=env,
        cwd=str(cwd),
    )

    def forward(signum: int, _frame) -> None:
        if process.poll() is None:
            process.send_signal(signum)

    previous: dict[int, object] = {}
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            previous[sig] = signal.signal(sig, forward)
        except (ValueError, OSError):  # 非主线程/不支持时忽略
            pass
    try:
        return process.wait()
    except KeyboardInterrupt:
        process.wait(timeout=30)
        return 130
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


# --------------------------------------------------------------------- CLI


class PreviewParser(argparse.ArgumentParser):
    """参数错误时也打印完整示例：只说 "required" 等于让使用者自己猜。"""

    def error(self, message: str):  # noqa: D102 - argparse 约定
        self.print_usage(sys.stderr)
        sys.stderr.write(f"{self.prog}: 错误：{message}\n\n{self.epilog or USAGE_EXAMPLE}\n")
        raise SystemExit(2)


def build_parser() -> argparse.ArgumentParser:
    parser = PreviewParser(
        prog="preview-admin.py",
        description="本机隔离预览（合成数据目录 + 离线 mock 模型）；不会读取真实 .env",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=USAGE_EXAMPLE,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(target: argparse.ArgumentParser) -> None:
        target.add_argument(
            "--demo",
            action="store_true",
            help="必填：显式声明这是离线模拟环境（不写就拒绝运行）",
        )
        target.add_argument("--data-dir", required=True, help="合成数据目录（必须是空目录或本工具初始化过的目录）")

    api = sub.add_parser("api", help="构建本次 admin 并启动 API（127.0.0.1）")
    add_common(api)
    api.add_argument("--port", type=int, default=DEFAULT_PORT)
    api.add_argument("--host", default=LOOPBACK, help="只接受回环地址（默认 127.0.0.1）")
    api.add_argument(
        "--client-port",
        type=int,
        action="append",
        default=None,
        help=f"允许的客户端端口（默认 {DEFAULT_CLIENT_PORT}，可重复）",
    )
    api.add_argument(
        "--client-origin",
        action="append",
        default=[],
        help="额外的本地 origin（必须是回环地址），可重复",
    )

    init = sub.add_parser("init", help="只初始化/校验合成数据目录（不启动服务）")
    add_common(init)

    worker = sub.add_parser("worker", help="用同一数据目录启动离线 worker")
    add_common(worker)
    worker.add_argument("--once", action="store_true", help="执行一个任务后退出")
    worker.add_argument("--wait-one", action="store_true", help="等到一个任务执行完再退出")
    worker.add_argument("--max-tasks", type=int, default=None)

    credentials = sub.add_parser("credentials", help="在终端显示本机演示账号（不写日志）")
    add_common(credentials)

    # 内部子命令：由上面的命令以白名单环境重新拉起，供调试时单独使用。
    run_api = sub.add_parser("run-api", help=argparse.SUPPRESS)
    run_api.add_argument("--data-dir", required=True)
    run_api.add_argument("--admin-dist", required=True)
    run_api.add_argument("--port", type=int, required=True)
    run_api.add_argument("--host", default=LOOPBACK)
    run_api.add_argument("--cors-origins", required=True)

    run_init = sub.add_parser("run-init", help=argparse.SUPPRESS)
    run_init.add_argument("--data-dir", required=True)

    run_worker = sub.add_parser("run-worker", help=argparse.SUPPRESS)
    run_worker.add_argument("--data-dir", required=True)
    run_worker.add_argument("--once", action="store_true")
    run_worker.add_argument("--wait-one", action="store_true")
    run_worker.add_argument("--max-tasks", type=int, default=None)

    return parser


def require_demo(args: argparse.Namespace) -> None:
    if getattr(args, "demo", False):
        return
    raise PreviewError(
        "必须显式传 --demo 才会启动离线模拟环境（不写模式就不会加载任何配置）。\n"
        + USAGE_EXAMPLE
    )


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    handlers = {
        "api": command_api,
        "init": command_init,
        "worker": command_worker,
        "credentials": command_credentials,
        "run-api": command_run_api,
        "run-init": command_run_init,
        "run-worker": command_run_worker,
    }
    try:
        if args.command in {"api", "init", "worker", "credentials"}:
            require_demo(args)
        if args.command == "api" and args.client_port is None:
            args.client_port = [DEFAULT_CLIENT_PORT]
        return handlers[args.command](args)
    except PreviewError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return exc.exit_code
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
