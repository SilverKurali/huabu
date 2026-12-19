"""首次安装的启动路径：真实 lifespan、真实路由、临时 SQLite 文件库，不碰本机开发库。

这些用例先于实现存在：空库启动必须在建表之后才去查任务表，且绝不自动 seed
演示账号、积分、供应商或模型。
"""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import sessionmaker

from app.main import app, mount_admin
from app.models import Base, Model, Project, Provider, User

EXPECTED_TABLES = set(Base.metadata.tables)


def _no_real_provider(*_args, **_kwargs):
    raise RuntimeError("启动测试禁止调用真实供应商")


@pytest.fixture()
def fresh_db(tmp_path, monkeypatch):
    """一个全新的空 SQLite 文件库，模拟客户第一次安装。"""
    db_path = tmp_path / "data" / "huabu.db"
    url = f"sqlite:///{db_path}"
    engine = create_engine(url, connect_args={"check_same_thread": False})
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", factory)
    monkeypatch.setattr("app.worker.SessionLocal", factory)
    monkeypatch.setattr("app.worker.build_provider", _no_real_provider)
    monkeypatch.setattr("app.worker.get_provider", _no_real_provider)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    yield engine, factory, db_path
    engine.dispose()


def _counts(factory) -> dict[str, int]:
    with factory() as session:
        return {
            "users": session.query(User).count(),
            "models": session.query(Model).count(),
            "providers": session.query(Provider).count(),
            "projects": session.query(Project).count(),
        }


def test_first_start_creates_schema_without_any_seed(fresh_db):
    engine, factory, db_path = fresh_db
    assert not db_path.exists()

    with TestClient(app) as client:
        assert client.get("/api/health").status_code == 200
        # 空库不 seed：没有演示账号、没有模型目录、没有供应商、没有积分流水
        assert _counts(factory) == {"users": 0, "models": 0, "providers": 0, "projects": 0}
        assert client.post(
            "/api/auth/login", json={"account": "demo", "password": "demo1234"}
        ).status_code == 401

    # 建表发生在启动阶段，且表结构完整
    assert db_path.exists()
    assert set(inspect(engine).get_table_names()) == EXPECTED_TABLES


def test_second_start_is_idempotent_and_keeps_existing_data(fresh_db):
    engine, factory, _ = fresh_db
    with TestClient(app):
        pass

    # 模拟客户已经在用的数据（只有临时库，不碰真实业务库）
    with factory() as session:
        session.add(User(account="owner", password_hash="x", credits=7, role="admin"))
        session.add(Model(id="mock-image", provider="mock", display_name="模拟图", kind="image"))
        session.add(Provider(name="mock", adapter="openai_compatible", base_url="http://127.0.0.1:1"))
        session.commit()
    before = _counts(factory)
    with factory() as session:
        credits = session.query(User).filter(User.account == "owner").one().credits

    # 再次启动：幂等建表，不清空、不补 seed
    with TestClient(app) as client:
        assert client.get("/api/health").status_code == 200

    assert _counts(factory) == before
    with factory() as session:
        assert session.query(User).filter(User.account == "owner").one().credits == credits == 7
        assert session.query(User).filter(User.account == "demo").count() == 0
    assert set(inspect(engine).get_table_names()) == EXPECTED_TABLES


def test_existing_partial_database_is_not_silently_upgraded(fresh_db):
    """旧库不会被 create_all 偷偷补齐：缺表必须报错并让人先备份/走迁移。"""
    engine, _, db_path = fresh_db
    # 旧安装的库文件是存在的（目录也已存在），只是表不全
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE users (id TEXT PRIMARY KEY)"))
    assert "tasks" not in set(inspect(engine).get_table_names())

    with pytest.raises(Exception) as excinfo:
        with TestClient(app):
            pass

    message = str(excinfo.value)
    assert "huabu" in message or "迁移" in message or "备份" in message
    # 没有把缺的表补出来，也没有动已有表
    assert set(inspect(engine).get_table_names()) == {"users"}


def test_existing_database_with_missing_columns_is_not_reported_ready(fresh_db):
    """表都在但某张表缺字段的旧库，不能被当成"已就绪"。"""
    engine, _, _ = fresh_db
    with TestClient(app):
        pass  # 先得到一个结构完整的库

    # 把 tasks 重建成旧版本的形状：表在、字段缺
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE tasks"))
        conn.execute(text("CREATE TABLE tasks (id TEXT PRIMARY KEY, node_id TEXT, status TEXT)"))
    stale_columns = {c["name"] for c in inspect(engine).get_columns("tasks")}
    assert stale_columns == {"id", "node_id", "status"}

    with pytest.raises(Exception) as excinfo:
        with TestClient(app):
            pass

    message = str(excinfo.value)
    assert "字段" in message
    assert "tasks" in message
    assert "备份" in message  # 坏库不静默补：提示从备份恢复/人工修复
    # 没有偷偷改表：仍然缺字段
    assert {c["name"] for c in inspect(engine).get_columns("tasks")} == stale_columns


def test_fresh_install_serves_theme(fresh_db):
    """主题是随代码发布的必需资源，空库启动就该能用。"""
    with TestClient(app) as client:
        theme = client.get("/api/public/theme")
        assert theme.status_code == 200
        assert theme.json()["brand"]["name"]


def test_admin_spa_is_served_from_a_build_directory(tmp_path):
    """用临时目录验证 /admin 托管，不依赖仓库里是否已有构建产物。"""
    admin_dir = tmp_path / "admin_dist"
    (admin_dir / "assets").mkdir(parents=True)
    (admin_dir / "index.html").write_text("<!doctype html><title>控制台</title>", encoding="utf-8")
    (admin_dir / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")

    demo = FastAPI()
    assert mount_admin(demo, admin_dir) is True
    with TestClient(demo) as client:
        root = client.get("/admin")
        assert root.status_code == 200
        assert "text/html" in root.headers["content-type"]
        assert "控制台" in root.text
        # 前端路由的深层链接回落到 index.html
        deep = client.get("/admin/models/123")
        assert deep.status_code == 200
        assert "控制台" in deep.text
        asset = client.get("/admin/assets/app.js")
        assert asset.status_code == 200
        assert asset.text == "console.log(1)"


def _admin_app(tmp_path):
    admin_dir = tmp_path / "admin_dist"
    (admin_dir / "assets").mkdir(parents=True)
    (admin_dir / "index.html").write_text("<!doctype html><title>控制台</title>", encoding="utf-8")
    (admin_dir / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")
    # 构建目录之外的"机密"标记文件：任何越界读取都必须拿不到它
    outside = tmp_path / "outside-proof.txt"
    outside.write_text("OUTSIDE-MARKER", encoding="utf-8")
    demo = FastAPI()
    assert mount_admin(demo, admin_dir) is True
    return demo, admin_dir, outside


def test_admin_spa_rejects_percent_encoded_traversal(tmp_path):
    """%2e%2e 之类的编码不能被当成"贴图目录里的文件"。"""
    demo, _, outside = _admin_app(tmp_path)
    with TestClient(demo) as client:
        for path in (
            "/admin/%2e%2e/outside-proof.txt",
            "/admin/..%2foutside-proof.txt",
            "/admin/%2e%2e%2foutside-proof.txt",
            "/admin/./../outside-proof.txt",
        ):
            response = client.get(path)
            assert response.status_code == 404, (path, response.status_code)
            assert "OUTSIDE-MARKER" not in response.text, path
        # 目录外的文件确实存在，只是拿不到
        assert outside.read_text(encoding="utf-8") == "OUTSIDE-MARKER"


def test_admin_spa_rejects_absolute_and_symlink_escapes(tmp_path):
    demo, admin_dir, outside = _admin_app(tmp_path)
    (admin_dir / "leak.txt").symlink_to(outside)
    (admin_dir / "nested").mkdir()
    (admin_dir / "nested" / "leak2.txt").symlink_to(outside)
    with TestClient(demo) as client:
        for path in ("/admin/leak.txt", "/admin/nested/leak2.txt"):
            response = client.get(path)
            assert response.status_code == 404, (path, response.status_code)
            assert "OUTSIDE-MARKER" not in response.text, path


def test_admin_spa_serves_real_files_and_falls_back_for_routes(tmp_path):
    demo, _, _ = _admin_app(tmp_path)
    with TestClient(demo) as client:
        # 目录内的真实文件照常返回
        assert client.get("/admin/assets/app.js").text == "console.log(1)"
        assert "控制台" in client.get("/admin").text
        # 前端路由（不存在的文件）回落到 index.html
        fallback = client.get("/admin/models/123")
        assert fallback.status_code == 200
        assert "控制台" in fallback.text


def test_admin_routes_are_absent_without_build_artifacts(tmp_path):
    """没有构建产物时不注册 /admin，避免上线一个只会 500 的空壳。"""
    demo = FastAPI()
    assert mount_admin(demo, tmp_path / "missing") is False
    with TestClient(demo) as client:
        assert client.get("/admin").status_code == 404


def test_schema_failure_blocks_startup(fresh_db, monkeypatch):
    """建表/校验失败必须挡住启动（否则后面所有查询都是假的"健康"）。"""
    engine, factory, db_path = fresh_db
    db_path.parent.mkdir(parents=True, exist_ok=True)  # 目录本来由 ensure_schema 建

    def boom(*_args, **_kwargs) -> None:
        raise RuntimeError("模拟 schema 校验失败")

    monkeypatch.setattr("app.main.ensure_schema", boom)

    with pytest.raises(Exception) as excinfo:
        with TestClient(app):
            pass
    assert "模拟 schema 校验失败" in str(excinfo.value)
    # 启动被挡住 = 一张表都没建、也没有任何 seed
    assert inspect(engine).get_table_names() == []


def test_api_startup_never_touches_task_state(fresh_db):
    """Web 进程启动**不再**碰任务状态：多开一个进程不会误杀活任务。

    旧实现会在 lifespan 里把所有 pending/running 判死并退款——多开一个 Web 进程、
    或者做一个滚动重启，就会把 worker 正在跑的任务连退款一起做掉。现在恢复责任
    完全归 worker，API 只建库/校验 schema。
    """
    engine, factory, _db_path = fresh_db
    engine.dispose()
    from app.main import app as fastapi_app  # noqa: F401  (确保路由已注册)
    from app.models import Canvas, Project, Task, User
    from app import task_queue

    with TestClient(app):
        pass  # 先让 lifespan 把表建好

    factory = None
    from app.db import SessionLocal as _SessionLocal  # lifespan 之后指向测试库

    now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc)
    with _SessionLocal() as session:
        user = User(account="alice", password_hash="x", credits=100)
        session.add(user)
        session.flush()
        project = Project(owner_id=user.id, name="P")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="C")
        session.add(canvas)
        session.flush()
        live = Task(
            node_id="live",
            canvas_id=canvas.id,
            user_id=user.id,
            model_id="m1",
            provider="mock",
            params_json="{}",
            status="running",
            phase=task_queue.PHASE_SUBMITTED,
            attempt=2,
            provider_task_id="remote-live",
            lease_owner="worker-a",
            lease_expires_at=now + __import__("datetime").timedelta(seconds=300),
            heartbeat_at=now,
            credit_cost=10,
            deadline_at=now + __import__("datetime").timedelta(seconds=600),
        )
        queued = Task(
            node_id="queued",
            canvas_id=canvas.id,
            user_id=user.id,
            model_id="m1",
            provider="mock",
            params_json="{}",
            status="pending",
            phase=task_queue.PHASE_QUEUED,
            attempt=0,
            credit_cost=10,
            deadline_at=now + __import__("datetime").timedelta(seconds=600),
        )
        session.add_all([live, queued])
        session.commit()
        live_id, queued_id = live.id, queued.id

    # 再起两次 Web（模拟多进程/滚动重启）：活任务一个都不许被改
    for _ in range(2):
        with TestClient(app) as client:
            assert client.get("/api/health").status_code == 200

    with _SessionLocal() as session:
        live_row = session.get(Task, live_id)
        assert live_row.status == "running", "Web 启动不得把活任务判死"
        assert live_row.lease_owner == "worker-a"
        assert live_row.provider_task_id == "remote-live"
        assert live_row.finished_at is None
        assert session.get(Task, queued_id).status == "pending"
        assert len(list(session.query(__import__("app.models", fromlist=["Ledger"]).Ledger))) == 0


def test_suite_engine_never_points_at_local_development_database():
    """测试夹具必须把 app.db 指向临时库，否则会误读/误写本机开发库。"""
    from app import db

    assert str(db.engine.url.database) not in ("./data/huabu.db", "data/huabu.db")
