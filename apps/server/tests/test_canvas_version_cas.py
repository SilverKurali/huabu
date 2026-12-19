"""画布保存的**原子 CAS**版本检查（真实文件库 + 两个独立连接）。

契约：``PUT /api/canvases/{id}`` 带 ``version`` 时用条件更新
``UPDATE canvases SET version = version + 1 WHERE id=:id AND version=:expected AND deleted_at IS NULL``
拿版本号；``rowcount != 1`` → 回滚 → 409 ``canvas_conflict``。

为什么必须真库 + 真连接：内存库单连接（StaticPool）下两个 Session 其实是同一连接，
"先读后写"的竞态根本不会出现，旧实现（进程内比 ``body.version != canvas.version``）
会稳定通过——那正是它掩盖的缺陷：两个窗口都读到 version=1，都提交成功，
后写的把先写的节点/边/组整块覆盖。

先红证据：修复前这两条用例里第二个提交拿到 200 并覆盖第一个（详见报告）。
"""

import json
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app import auth_guard
from app.db import configure_sqlite_engine, get_session
from app.main import app
from app.models import Base, Canvas, CanvasEdge, CanvasGroup, CanvasNode, User
from app.routers.canvas import save_canvas
from app.schemas import CanvasStateIn, EdgeIn, GroupIn, NodeIn
from app.security import hash_password


@pytest.fixture()
def disk(tmp_path, monkeypatch):
    engine = configure_sqlite_engine(
        create_engine(
            f"sqlite:///{tmp_path / 'cas.db'}",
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


def _new_user(Session, account):
    with Session() as session:
        user = User(account=account, password_hash=hash_password("secret123"))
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


def _new_canvas(http, headers, name="并发画布"):
    project = http.post("/api/projects", json={"name": name}, headers=headers).json()
    return http.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()


def _node(node_id, title):
    return NodeIn(id=node_id, kind="image", title=title, params={"prompt": title})


# --------------------------------------------------------------------------- #
# 1. 两个独立连接都读到 version=1：只有一个能提交
# --------------------------------------------------------------------------- #


def test_two_connections_same_version_first_commit_wins(disk, http, alice):
    state = _new_canvas(http, alice.headers, "两连接")
    canvas_id = uuid.UUID(state["canvas_id"])
    assert state["version"] == 1

    session_a = disk.Session()
    session_b = disk.Session()
    try:
        # 两边都在各自的连接/会话里读到 version=1。
        # 用 ``session.get`` 并**持有对象引用**是刻意的：Session 的身份映射是弱引用，
        # 不持有引用会被回收、下次 get 重新查库，竞态就复现不出来；持有引用等价于
        # "两个并发请求各自在同一事务里先读到了那一行"。旧实现
        # （进程内比 ``body.version != canvas.version``）读的正是这份旧对象，
        # 于是两个旧版本都能通过校验——正是要复现的覆盖缺陷。新实现用数据库里的
        # 条件更新拿版本，同一交错下第二个必然 rowcount=0 → 409。
        canvas_a = session_a.get(Canvas, canvas_id)
        canvas_b = session_b.get(Canvas, canvas_id)
        assert canvas_a.version == 1
        assert canvas_b.version == 1
        assert session_b.get(Canvas, canvas_id) is canvas_b, "旧版本快照必须留在会话里"

        user_a = session_a.get(User, alice.id)
        user_b = session_b.get(User, alice.id)

        # A 先提交：version 1 → 2，写入自己的节点/边/组
        out_a = save_canvas(
            canvas_id,
            CanvasStateIn(
                viewport={"from": "a"},
                version=1,
                nodes=[_node("image-1", "A")],
                edges=[EdgeIn(id="edge-a", source="image-1", target="image-1")],
                groups=[GroupIn(id="group-a", name="甲", member_ids=["image-1"])],
            ),
            user_a,
            session_a,
        )
        assert out_a.version == 2, "CAS 成功后必须 refresh 出**新**版本号"
        assert [node.id for node in out_a.nodes] == ["image-1"]

        # B 拿着同一个旧版本提交：必须 409，且不得覆盖 A 的内容
        with pytest.raises(HTTPException) as err:
            save_canvas(
                canvas_id,
                CanvasStateIn(
                    viewport={"from": "b"},
                    version=1,
                    nodes=[_node("image-9", "B")],
                    edges=[],
                    groups=[],
                ),
                user_b,
                session_b,
            )
    finally:
        session_a.close()
        session_b.close()

    assert err.value.status_code == 409
    detail = err.value.detail
    assert detail["code"] == "canvas_conflict"
    assert "当前版本 2" in detail["message"]
    assert "你提交的是 1" in detail["message"]

    # 数据库里留的是 A 的整块内容：节点/边/组都没有被 B 覆盖
    with disk.Session() as session:
        canvas = session.get(Canvas, canvas_id)
        assert canvas.version == 2
        assert json.loads(canvas.viewport_json) == {"from": "a"}
        nodes = list(session.scalars(select(CanvasNode).where(CanvasNode.canvas_id == canvas_id)))
        edges = list(session.scalars(select(CanvasEdge).where(CanvasEdge.canvas_id == canvas_id)))
        groups = list(session.scalars(select(CanvasGroup).where(CanvasGroup.canvas_id == canvas_id)))
        assert [node.id for node in nodes] == ["image-1"]
        assert [edge.id for edge in edges] == ["edge-a"]
        assert [group.id for group in groups] == ["group-a"]


# --------------------------------------------------------------------------- #
# 2. 同一会话顺序提交旧版本：409 且 version 不变
# --------------------------------------------------------------------------- #


def test_stale_version_in_same_session_conflicts_and_keeps_version(disk, http, alice):
    state = _new_canvas(http, alice.headers, "顺序提交")
    canvas_id = state["canvas_id"]

    first = http.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "nodes": [{"id": "image-1", "kind": "image", "title": "A"}], "edges": [], "version": 1},
        headers=alice.headers,
    )
    assert first.status_code == 200, first.text
    assert first.json()["version"] == 2

    stale = http.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "nodes": [{"id": "image-9", "kind": "image", "title": "B"}], "edges": [], "version": 1},
        headers=alice.headers,
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "canvas_conflict"
    assert "当前版本 2" in stale.json()["message"]

    with disk.Session() as session:
        canvas = session.get(Canvas, uuid.UUID(canvas_id))
        assert canvas.version == 2, "冲突请求不许把版本推进"
        nodes = list(
            session.scalars(
                select(CanvasNode).where(CanvasNode.canvas_id == uuid.UUID(canvas_id))
            )
        )
        assert [node.id for node in nodes] == ["image-1"]


# --------------------------------------------------------------------------- #
# 3. 不带 version 的老客户端仍然可写，且版本照常 +1（兼容路径）
# --------------------------------------------------------------------------- #


def test_legacy_save_without_version_still_bumps_version(disk, http, alice):
    state = _new_canvas(http, alice.headers, "兼容路径")
    canvas_id = state["canvas_id"]
    payload = {"viewport": {}, "nodes": [{"id": "image-1", "kind": "image", "title": "A"}], "edges": []}

    first = http.put(f"/api/canvases/{canvas_id}", json=payload, headers=alice.headers)
    assert first.status_code == 200, first.text
    assert first.json()["version"] == 2

    second = http.put(f"/api/canvases/{canvas_id}", json=payload, headers=alice.headers)
    assert second.status_code == 200, second.text
    assert second.json()["version"] == 3
