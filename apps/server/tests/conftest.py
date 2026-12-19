import gc
import os
import threading

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import close_all_sessions, sessionmaker
from sqlalchemy.pool import StaticPool

#: 测试统一使用的**明确长 fake JWT 密钥**。
#:
#: 为什么不复用开发机 .env：那会把"本机恰好配了强密钥"变成测试通过的前提，
#: 而且启动校验一旦失败，失败原因会指向本机配置而不是被测代码。这里写死一个
#: 只属于测试的 64+ 字符串，永远不会被当成生产值。
TEST_JWT_SECRET = (
    "test-only-jwt-secret-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJKLMNOP"
)

from app.db import get_session
from app.main import app
from app.models import Base
from app.worker import run_generation_task


@pytest.fixture(autouse=True)
def safe_runtime_settings(monkeypatch):
    """所有测试的运行期配置基线：明确长 fake 密钥 + 显式打开公开注册 + 清空限流。

    - JWT：启动校验现在会拒绝默认/占位符/短密钥，测试不能依赖本机 .env；
    - 注册：生产默认 `PUBLIC_REGISTRATION_ENABLED=false`，绝大多数用例仍要能注册，
      所以这里**显式**打开；验证"关闭"行为的用例自己再 monkeypatch 成 False；
    - 限流：进程内计数器是跨用例共享的模块状态，不重置会让后一个用例莫名 429。
    """
    from app import auth_guard

    monkeypatch.setattr("app.config.settings.jwt_secret", TEST_JWT_SECRET)
    monkeypatch.setattr("app.config.settings.public_registration_enabled", True)
    # R73：默认关掉邮箱验证码/人机验证，旧用例走"纯账号+密码"简化注册路径；
    # 需要验证码流程的用例自己 monkeypatch 回 True。
    monkeypatch.setattr("app.config.settings.email_verification_enabled", False)
    monkeypatch.setattr("app.config.settings.trusted_proxies", "")
    auth_guard.limiter.reset()
    yield
    auth_guard.limiter.reset()


@pytest.fixture(autouse=True)
def reset_free_policy_cache():
    """免费额度策略的进程内快照（``app.free_policy``）是模块级状态。

    和 ``auth_guard.limiter`` 同理：前一个用例把 daily_grant 改成 88、或把免费通道关掉，
    后一个用例就会莫名少发/多发额度。每个用例前后都清一次，回到 config 默认值。
    """
    from app import free_policy

    free_policy.invalidate()
    yield
    free_policy.invalidate()


@pytest.fixture(scope="session")
def _external_db_engine():
    """可选的外部数据库引擎（用于 PostgreSQL 兼容验证）；未设置环境变量时保持 SQLite。"""
    url = os.environ.get("HUABU_TEST_DATABASE_URL", "").strip()
    if not url or url.startswith("sqlite"):
        yield None
        return
    # 注册管理端控制模型到 Base.metadata，确保全量表都在建表与清空范围内
    from app import admin_control_models as _admin_control_models  # noqa: F401

    engine = create_engine(url, pool_pre_ping=True)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture()
def session_factory(_external_db_engine):
    if _external_db_engine is not None:
        close_all_sessions()
        gc.collect()
        table_list = ", ".join(f'"{name}"' for name in Base.metadata.tables)
        if table_list:
            with _external_db_engine.begin() as conn:
                conn.execute(text("SET LOCAL lock_timeout = '5s'"))
                conn.execute(text(f"TRUNCATE TABLE {table_list} RESTART IDENTITY CASCADE"))
        return sessionmaker(bind=_external_db_engine, autoflush=False, expire_on_commit=False)

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    # 注：曾尝试与生产同口径全局开 FK，但历史测试 fixture 里有大量孤儿行
    # （tasks 引用不存在的 canvas/user），全局开启会让一批与外键无关的用例
    # 挂掉。外键语义由需要的模块局部开启（见 test_admin_providers.py）。
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


@pytest.fixture(autouse=True)
def isolate_engine(session_factory, monkeypatch, tmp_path):
    """任何测试都不许读到本机开发库（./data/huabu.db）。

    启动流程会通过 app.db.engine 建表/校验，所以这里把 app.db 的引擎和
    SessionLocal 统统指到本次测试的内存库，素材目录也隔离到临时目录。
    """
    engine = session_factory.kw["bind"]
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", session_factory)
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr("app.queue_worker.SessionLocal", session_factory)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")


@pytest.fixture(autouse=True)
def inline_worker(request, monkeypatch):
    """**测试夹具**：把"交给独立 worker"替换成"在本进程同步跑一次"。

    生产环境 ``app.routers.generate._dispatch`` 是空操作，任务留在 SQL 队列里等
    ``python -m app.queue_worker`` 领走；这里只是让既有用例不必真的起一个进程。

    要验证"提交后任务确实还在队列里、不会被本进程执行"的用例，加
    ``@pytest.mark.real_queue`` 退出这个夹具，然后显式调用 ``run_generation_task``
    或 ``app.queue_worker`` 的入口。
    """
    if request.node.get_closest_marker("real_queue"):
        yield None
        return
    monkeypatch.setattr(
        "app.routers.generate._dispatch",
        lambda task_id: run_generation_task(task_id),
    )
    yield run_generation_task


@pytest.fixture()
def client(session_factory, monkeypatch, tmp_path):
    # 包括 lifespan 的孤儿任务恢复也必须指向测试库，不能扫描开发数据库。
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")

    def no_real_provider(*_args, **_kwargs):
        raise RuntimeError("测试必须显式提供模拟模型，禁止调用真实供应商")

    monkeypatch.setattr("app.worker.build_provider", no_real_provider)
    monkeypatch.setattr("app.worker.get_provider", no_real_provider)
    def override():
        with session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture()
def auth_headers(client):
    client.post("/api/auth/register", json={"account": "alice", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "alice", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def queue_worker_thread(monkeypatch):
    """真起一个队列 worker 线程（等价于独立进程），供 ``real_queue`` 用例使用。

    为什么需要它：闸门类用例的前提是"HTTP 请求先返回、worker 卡在供应商调用里"。
    这要求执行**不在请求线程内**——所以这些用例必须标 ``real_queue``（关掉
    测试夹具的内联执行）并显式起一个 worker。

    ``SessionLocal`` 用 lambda 延迟解析：``app.worker.SessionLocal`` 常被各文件
    的 env 夹具替换，这里每次调用都取当前值，不依赖夹具的初始化顺序。
    """
    import app.worker as worker_module
    from app import queue_worker as queue_worker_module

    monkeypatch.setattr(
        queue_worker_module, "SessionLocal", lambda: worker_module.SessionLocal()
    )
    stop = threading.Event()
    thread = threading.Thread(
        target=lambda: queue_worker_module.run(stop=stop, drain_seconds=1, concurrency=2),
        name="test-queue-worker",
        daemon=True,
    )
    thread.start()
    try:
        yield thread
    finally:
        stop.set()
        thread.join(timeout=20)
