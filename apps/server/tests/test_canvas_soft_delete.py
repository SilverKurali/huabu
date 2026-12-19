"""画布/项目软删除契约：真实文件库 + ``foreign_keys=ON``。

为什么不能复用 conftest 的内存夹具：内存库（StaticPool）不会真的执行
``PRAGMA foreign_keys=ON``，于是本模块要守的东西根本看不见——旧的硬删实现
在真库里会撞 ``canvas_groups.canvas_id`` / ``tasks.canvas_id`` 这两个真外键，
IntegrityError 直接变成 500，而内存库里"看起来是好的"。所以这里自建
文件库夹具，并显式断言 PRAGMA 真的是 1。

覆盖：
1. 项目软删：204、行全留、``deleted_at`` 非空、group/task/asset/ledger 行数不变、素材文件仍在。
2. 画布软删：同上（只软删这一块）。
3. 活动任务（pending/running）挡住 删画布 / 删项目 / PUT 隐式删节点，且**零修改**（整库快照比对）。
4. 软删后 GET/PUT/PATCH/DELETE 该画布 404，列表/默认画布/项目列表不再出现（管理员也一样）。
5. ``last_canvas`` 只统计未软删的画布。
"""

import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app import auth_guard
from app import storage
from app.db import configure_sqlite_engine, get_session
from app.main import app
from app.models import (
    Asset,
    Base,
    Canvas,
    CanvasEdge,
    CanvasGroup,
    CanvasNode,
    Ledger,
    Project,
    Task,
    User,
)
from app.security import hash_password

#: 快照比对用的表（行数 / 行内容都不许变）。users 也带上：软删不该动账号。
TABLES = (
    "projects",
    "canvases",
    "canvas_nodes",
    "canvas_edges",
    "canvas_groups",
    "tasks",
    "assets",
    "ledgers",
    "users",
)


# --------------------------------------------------------------------------- #
# 夹具：真实文件库 + FK + 自建 TestClient
# --------------------------------------------------------------------------- #


@pytest.fixture()
def disk(tmp_path, monkeypatch):
    engine = configure_sqlite_engine(
        create_engine(
            f"sqlite:///{tmp_path / 'soft_delete.db'}",
            connect_args={"check_same_thread": False, "timeout": 30},
        )
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.db.engine", engine)
    monkeypatch.setattr("app.db.SessionLocal", Session)
    monkeypatch.setattr("app.worker.SessionLocal", Session)
    monkeypatch.setattr("app.queue_worker.SessionLocal", Session)
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path / "assets")
    auth_guard.limiter.reset()
    yield SimpleNamespace(engine=engine, Session=Session, tmp=tmp_path)
    app.dependency_overrides.pop(get_session, None)
    engine.dispose()


@pytest.fixture()
def http(disk):
    def override():
        with disk.Session() as session:
            yield session

    app.dependency_overrides[get_session] = override
    with TestClient(app) as client:
        yield client
    app.dependency_overrides.pop(get_session, None)


# --------------------------------------------------------------------------- #
# 工具
# --------------------------------------------------------------------------- #


def _new_user(Session, account, role="user"):
    with Session() as session:
        user = User(account=account, password_hash=hash_password("secret123"), role=role)
        session.add(user)
        session.commit()
        return user.id


def _login(http, account):
    response = http.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


@pytest.fixture()
def alice(disk, http):
    return SimpleNamespace(id=_new_user(disk.Session, "alice"), headers=_login(http, "alice"))


def _node(node_id, title):
    return {
        "id": node_id,
        "kind": "image",
        "title": title,
        "x": 0,
        "y": 0,
        "status": "idle",
        "params": {"prompt": title},
    }


def _add_task(Session, canvas_id, user_id, node_id, *, status="pending", asset_id=None):
    with Session() as session:
        task = Task(
            node_id=node_id,
            canvas_id=uuid.UUID(str(canvas_id)),
            user_id=user_id,
            model_id="gpt-image-1",
            provider="laozhang",
            status=status,
            params_json="{}",
            asset_id=asset_id,
        )
        session.add(task)
        session.commit()
        return task.id


def _make_scene(disk, http, user):
    """一个项目 + 两块画布；第二块带节点/边/分组/已完成任务/素材/流水。"""
    Session = disk.Session
    project = http.post("/api/projects", json={"name": "软删场景"}, headers=user.headers).json()
    default = http.get(f"/api/projects/{project['id']}/canvas", headers=user.headers).json()
    second = http.post(
        f"/api/projects/{project['id']}/canvases",
        json={"name": "画布 2"},
        headers=user.headers,
    ).json()
    saved = http.put(
        f"/api/canvases/{second['id']}",
        json={
            "viewport": {"zoom": 1.5},
            "nodes": [_node("image-1", "A")],
            "edges": [{"id": "edge-1", "source": "image-1", "target": "image-1"}],
            "groups": [
                {
                    "id": "group-1",
                    "name": "第一组",
                    "x": 0,
                    "y": 0,
                    "w": 100,
                    "h": 100,
                    "member_ids": ["image-1"],
                }
            ],
        },
        headers=user.headers,
    )
    assert saved.status_code == 200, saved.text

    key, size = storage.save_asset(b"\x89PNG\r\n\x1a\n", "png")
    with Session() as session:
        asset = Asset(
            owner_id=user.id, kind="image", storage_key=key, mime="image/png", bytes=size
        )
        session.add(asset)
        session.commit()
        asset_id = asset.id
    task_id = _add_task(
        Session, second["id"], user.id, "image-1", status="succeeded", asset_id=asset_id
    )
    with Session() as session:
        session.add(
            Ledger(
                user_id=user.id,
                kind="consume",
                amount=-15,
                balance_after=85,
                ref_type="task",
                ref_id=str(task_id),
            )
        )
        session.commit()

    return SimpleNamespace(
        project=project, default=default, second=second, asset_key=key, task_id=task_id
    )


def _snapshot(engine):
    """整库快照：每张表按主键排序的全部行。用来断言"这次请求零修改"。"""
    with engine.connect() as conn:
        return {
            table: [
                tuple(row)
                for row in conn.exec_driver_sql(f"SELECT * FROM {table} ORDER BY 1")
            ]
            for table in TABLES
        }


def _counts(engine):
    with engine.connect() as conn:
        return {
            table: conn.exec_driver_sql(f"SELECT COUNT(*) FROM {table}").scalar()
            for table in TABLES
        }


# --------------------------------------------------------------------------- #
# 0. 夹具本身：FK 必须真的开着（否则下面全是假绿）
# --------------------------------------------------------------------------- #


def test_disk_fixture_enables_foreign_keys(disk):
    with disk.engine.connect() as conn:
        assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1


# --------------------------------------------------------------------------- #
# 1. 删项目 = 软删
# --------------------------------------------------------------------------- #


def test_delete_project_soft_deletes_and_keeps_history(disk, http, alice):
    scene = _make_scene(disk, http, alice)
    before = _counts(disk.engine)

    response = http.delete(f"/api/projects/{scene.project['id']}", headers=alice.headers)
    assert response.status_code == 204, response.text

    # 行数一行都没少：项目/画布/节点/边/分组/任务/素材/流水全留
    assert _counts(disk.engine) == before
    assert (storage.ASSET_DIR / scene.asset_key).exists()

    with disk.Session() as session:
        project = session.get(Project, uuid.UUID(scene.project["id"]))
        assert project is not None and project.deleted_at is not None
        canvases = list(
            session.scalars(select(Canvas).where(Canvas.project_id == project.id))
        )
        assert len(canvases) == 2
        assert all(canvas.deleted_at is not None for canvas in canvases)
        # 历史负载一行没删
        assert session.scalar(select(func.count()).select_from(CanvasNode)) == 1
        assert session.scalar(select(func.count()).select_from(CanvasEdge)) == 1
        assert session.scalar(select(func.count()).select_from(CanvasGroup)) == 1
        assert session.scalar(select(func.count()).select_from(Task)) == 1
        # 只数**付费**流水：免费钱包在 07:00 之后会多一条当日常规 free_grant，
        # 那是合法发放，既不该被删，也不该让这条断言随运行时刻变化。
        assert (
            session.scalar(
                select(func.count()).select_from(Ledger).where(Ledger.wallet == "paid")
            )
            == 1
        )
        free_kinds = set(
            session.scalars(select(Ledger.kind).where(Ledger.wallet == "free"))
        )
        assert free_kinds <= {"free_grant"}, "本轮删除不该产生除每日免费发放之外的 free 流水"

    # 全部入口都看不见了
    assert http.get("/api/projects", headers=alice.headers).json() == []
    assert http.get(f"/api/projects/{scene.project['id']}/canvases", headers=alice.headers).status_code == 404
    assert http.get(f"/api/projects/{scene.project['id']}/canvas", headers=alice.headers).status_code == 404
    assert (
        http.post(
            f"/api/projects/{scene.project['id']}/canvases",
            json={"name": "x"},
            headers=alice.headers,
        ).status_code
        == 404
    )
    canvas_id = scene.second["id"]
    assert http.get(f"/api/canvases/{canvas_id}", headers=alice.headers).status_code == 404
    assert (
        http.put(
            f"/api/canvases/{canvas_id}",
            json={"viewport": {}, "nodes": [], "edges": []},
            headers=alice.headers,
        ).status_code
        == 404
    )
    assert (
        http.patch(
            f"/api/canvases/{canvas_id}", json={"name": "y"}, headers=alice.headers
        ).status_code
        == 404
    )
    assert http.delete(f"/api/canvases/{canvas_id}", headers=alice.headers).status_code == 404


# --------------------------------------------------------------------------- #
# 2. 删画布 = 软删
# --------------------------------------------------------------------------- #


def test_delete_canvas_soft_deletes_and_keeps_history(disk, http, alice):
    scene = _make_scene(disk, http, alice)
    canvas_id = scene.second["id"]
    before = _counts(disk.engine)

    response = http.delete(f"/api/canvases/{canvas_id}", headers=alice.headers)
    assert response.status_code == 204, response.text
    assert _counts(disk.engine) == before
    assert (storage.ASSET_DIR / scene.asset_key).exists()

    with disk.Session() as session:
        canvas = session.get(Canvas, uuid.UUID(canvas_id))
        assert canvas is not None and canvas.deleted_at is not None
        assert session.scalar(select(func.count()).select_from(CanvasNode)) == 1
        assert session.scalar(select(func.count()).select_from(CanvasEdge)) == 1
        assert session.scalar(select(func.count()).select_from(CanvasGroup)) == 1
        assert session.scalar(select(func.count()).select_from(Task)) == 1

    # 项目还在，只是列表里少了这一块
    assert [p["id"] for p in http.get("/api/projects", headers=alice.headers).json()] == [
        scene.project["id"]
    ]
    remaining = http.get(
        f"/api/projects/{scene.project['id']}/canvases", headers=alice.headers
    ).json()
    assert [c["id"] for c in remaining] == [scene.default["canvas_id"]]
    # 默认画布回落到未软删的那一块
    default = http.get(f"/api/projects/{scene.project['id']}/canvas", headers=alice.headers)
    assert default.status_code == 200
    assert default.json()["canvas_id"] == scene.default["canvas_id"]
    # 被软删的那块自身全部入口 404
    assert http.get(f"/api/canvases/{canvas_id}", headers=alice.headers).status_code == 404


# --------------------------------------------------------------------------- #
# 3. 活动任务：三处入口都得 409 且零修改
# --------------------------------------------------------------------------- #


def test_active_task_blocks_delete_canvas(disk, http, alice):
    scene = _make_scene(disk, http, alice)
    _add_task(disk.Session, scene.second["id"], alice.id, "image-1", status="pending")
    before = _snapshot(disk.engine)

    response = http.delete(f"/api/canvases/{scene.second['id']}", headers=alice.headers)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "task_in_progress"
    assert "任务正在运行" in body["message"]
    assert _snapshot(disk.engine) == before


def test_active_task_blocks_delete_project(disk, http, alice):
    scene = _make_scene(disk, http, alice)
    _add_task(disk.Session, scene.second["id"], alice.id, "image-1", status="running")
    before = _snapshot(disk.engine)

    response = http.delete(f"/api/projects/{scene.project['id']}", headers=alice.headers)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "task_in_progress"
    assert "任务正在运行" in body["message"]
    assert _snapshot(disk.engine) == before


def test_active_task_blocks_implicit_node_delete(disk, http, alice):
    project = http.post("/api/projects", json={"name": "隐式删除"}, headers=alice.headers).json()
    state = http.get(f"/api/projects/{project['id']}/canvas", headers=alice.headers).json()
    canvas_id = state["canvas_id"]
    saved = http.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {},
            "nodes": [_node("image-1", "A"), _node("image-2", "B")],
            "edges": [],
            "version": state["version"],
        },
        headers=alice.headers,
    )
    assert saved.status_code == 200, saved.text
    task_id = _add_task(disk.Session, canvas_id, alice.id, "image-2", status="pending")
    before = _snapshot(disk.engine)

    # 省略 image-2 = 本次要 session.delete 的旧节点，且有活动任务
    response = http.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {},
            "nodes": [_node("image-1", "A")],
            "edges": [],
            "version": saved.json()["version"],
        },
        headers=alice.headers,
    )
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "task_in_progress"
    assert body["task_id"] == str(task_id)
    assert "任务正在运行" in body["message"]

    # 零修改：节点、版本、deleted_at 全都没动
    assert _snapshot(disk.engine) == before
    with disk.Session() as session:
        canvas = session.get(Canvas, uuid.UUID(canvas_id))
        assert canvas.version == saved.json()["version"]
        assert canvas.deleted_at is None
        assert session.scalar(select(func.count()).select_from(CanvasNode)) == 2


# --------------------------------------------------------------------------- #
# 4. 可见性：软删后所有入口统一消失（含管理员列表）
# --------------------------------------------------------------------------- #


def test_soft_deleted_canvas_and_project_are_invisible(disk, http, alice):
    scene = _make_scene(disk, http, alice)
    _new_user(disk.Session, "root", role="admin")
    admin_headers = _login(http, "root")

    # 基线：管理员能看到别人的项目
    assert [p["id"] for p in http.get("/api/projects", headers=admin_headers).json()] == [
        scene.project["id"]
    ]

    canvas_id = scene.second["id"]
    assert http.delete(f"/api/canvases/{canvas_id}", headers=alice.headers).status_code == 204
    # 画布级软删：管理员也拿不到这块画布
    assert http.get(f"/api/canvases/{canvas_id}", headers=admin_headers).status_code == 404
    listed = http.get(
        f"/api/projects/{scene.project['id']}/canvases", headers=admin_headers
    ).json()
    assert [c["id"] for c in listed] == [scene.default["canvas_id"]]

    # 项目级软删：管理员列表同样过滤
    assert (
        http.delete(f"/api/projects/{scene.project['id']}", headers=alice.headers).status_code
        == 204
    )
    assert http.get("/api/projects", headers=admin_headers).json() == []
    assert http.get("/api/projects", headers=alice.headers).json() == []
    assert (
        http.get(f"/api/projects/{scene.project['id']}/canvas", headers=admin_headers).status_code
        == 404
    )
    assert http.get(f"/api/canvases/{scene.default['canvas_id']}", headers=admin_headers).status_code == 404


# --------------------------------------------------------------------------- #
# 5. last_canvas 只统计未软删的画布
# --------------------------------------------------------------------------- #


def test_last_canvas_rule_counts_only_live_canvases(disk, http, alice):
    project = http.post("/api/projects", json={"name": "最后一画布"}, headers=alice.headers).json()
    first = http.get(f"/api/projects/{project['id']}/canvas", headers=alice.headers).json()
    second = http.post(
        f"/api/projects/{project['id']}/canvases", json={"name": "画布 2"}, headers=alice.headers
    ).json()
    third = http.post(
        f"/api/projects/{project['id']}/canvases", json={"name": "画布 3"}, headers=alice.headers
    ).json()

    assert http.delete(f"/api/canvases/{third['id']}", headers=alice.headers).status_code == 204
    assert http.delete(f"/api/canvases/{second['id']}", headers=alice.headers).status_code == 204

    # 剩下唯一一块未软删的画布：不许删（软删的两块不算数）
    blocked = http.delete(f"/api/canvases/{first['canvas_id']}", headers=alice.headers)
    assert blocked.status_code == 400, blocked.text
    assert blocked.json()["code"] == "last_canvas"

    # 行还在，只是被标记
    with disk.Session() as session:
        assert session.scalar(select(func.count()).select_from(Canvas)) == 3
        live = session.scalar(
            select(func.count())
            .select_from(Canvas)
            .where(Canvas.deleted_at.is_(None))
        )
        assert live == 1

    # 新建一块后又能删了
    fourth = http.post(
        f"/api/projects/{project['id']}/canvases", json={"name": "画布 4"}, headers=alice.headers
    )
    assert fourth.status_code == 201
    assert http.delete(f"/api/canvases/{first['canvas_id']}", headers=alice.headers).status_code == 204
    assert http.delete(f"/api/canvases/{fourth.json()['id']}", headers=alice.headers).status_code == 400
