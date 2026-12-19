"""画布级 3D 场景（``viewport.studios``）在保存路径上的三条语义。

用户选的是"场景跟着画布走"，而坐落在服务端的那一层必须做到**缺省即保留**：

- 请求里没有 ``studios`` 键 → 沿用库里那份（已发布的老客户端不知道这个键，
  它们的保存请求里根本没有它，缺省清零等于让旧窗口保存一次就抹掉用户的活）；
- 显式 ``studios: null`` → 真删（唯一能清场景的方式）；
- 显式给对象 → 整份替换。

同时要证明回滚端点**没有被带偏**：回滚的语义是"精确恢复成快照那一份"，
所以 ``_keep_studios_if_absent`` 只在 ``save_canvas`` 上调用，不放进 ``_apply_state``。
"""

import json
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import auth_guard
from app.db import configure_sqlite_engine, get_session
from app.main import app
from app.models import Base, User
from app.security import hash_password

SCENE = {"director3d": {"minClient": 2, "scene": {"version": 2, "sceneId": "scene-1"}}}


@pytest.fixture()
def disk(tmp_path, monkeypatch):
    engine = configure_sqlite_engine(
        create_engine(
            f"sqlite:///{tmp_path / 'studios.db'}",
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


@pytest.fixture()
def alice(disk, http):
    with disk.Session() as session:
        user = User(account="alice", password_hash=hash_password("secret123"))
        session.add(user)
        session.commit()
        user_id = user.id
    token = http.post(
        "/api/auth/login", json={"account": "alice", "password": "secret123"}
    ).json()["token"]
    return SimpleNamespace(id=user_id, headers={"Authorization": f"Bearer {token}"})


def _new_canvas(http, headers):
    project = http.post("/api/projects", json={"name": "场景画布"}, headers=headers).json()
    return http.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()


def _node(node_id="image-1", x=0.0):
    return {"id": node_id, "kind": "image", "title": "图", "x": x, "y": 0.0, "params": {}}


def _save(http, headers, state, viewport, nodes=None):
    body = {
        "viewport": viewport,
        "version": state["version"],
        "nodes": nodes if nodes is not None else [_node()],
        "edges": [],
        "groups": [],
    }
    return http.put(f"/api/canvases/{state['canvas_id']}", json=body, headers=headers)


def test_save_without_studios_key_keeps_the_scene(disk, http, alice):
    """老客户端（请求里没有 studios 键）保存一次，场景必须还在 —— 这是本摊的验收核心。"""
    state = _new_canvas(http, alice.headers)

    first = _save(http, alice.headers, state, {"x": 0, "y": 0, "zoom": 1, "studios": SCENE})
    assert first.status_code == 200, first.text
    state = first.json()
    assert state["viewport"]["studios"] == SCENE

    # 只挪一个节点，viewport 里什么都不提（就像发布出去的老客户端那样）
    second = _save(http, alice.headers, state, {"x": 0, "y": 0, "zoom": 1}, [_node(x=240.0)])
    assert second.status_code == 200, second.text
    saved = second.json()
    assert saved["viewport"]["studios"] == SCENE, "缺省保存把场景抹掉了"
    assert saved["nodes"][0]["x"] == 240.0


def test_explicit_null_deletes_the_scene(disk, http, alice):
    state = _new_canvas(http, alice.headers)
    state = _save(http, alice.headers, state, {"studios": SCENE}).json()

    cleared = _save(http, alice.headers, state, {"studios": None})
    assert cleared.status_code == 200, cleared.text
    assert "studios" not in cleared.json()["viewport"], "显式 null 应当真删，而不是留个 null"


def test_explicit_object_replaces_the_scene(disk, http, alice):
    state = _new_canvas(http, alice.headers)
    state = _save(http, alice.headers, state, {"studios": SCENE}).json()

    other = {"director3d": {"minClient": 2, "scene": {"version": 2, "sceneId": "scene-2"}}}
    replaced = _save(http, alice.headers, state, {"studios": other})
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["viewport"]["studios"] == other


def test_viewport_unknown_keys_survive_a_roundtrip(disk, http, alice):
    """viewport 是自由 JSON：客户端以前压成 {x,y,zoom}，等于丢掉所有画布级附加信息。"""
    state = _new_canvas(http, alice.headers)
    payload = {"x": 12, "y": -3, "zoom": 0.5, "minimap": {"open": True}, "studios": SCENE}

    saved = _save(http, alice.headers, state, payload)
    assert saved.status_code == 200, saved.text
    viewport = saved.json()["viewport"]
    assert viewport["minimap"] == {"open": True}
    assert viewport["studios"] == SCENE


def test_rollback_restores_the_snapshot_exactly_without_the_scene(disk, http, alice):
    """回滚是"精确恢复"，绝不能顺手把场景留在原地。"""
    state = _new_canvas(http, alice.headers)
    # 快照时画布上没有场景
    snapshot = http.post(
        f"/api/canvases/{state['canvas_id']}/snapshots", json={"name": "无场景"}, headers=alice.headers
    )
    assert snapshot.status_code == 201, snapshot.text

    # 之后才写入场景
    state = _save(http, alice.headers, state, {"studios": SCENE}).json()
    assert state["viewport"]["studios"] == SCENE

    restored = http.post(
        f"/api/canvases/{state['canvas_id']}/snapshots/{snapshot.json()['id']}/restore",
        headers=alice.headers,
    )
    assert restored.status_code == 200, restored.text
    assert "studios" not in restored.json()["viewport"], "回滚被『缺省即保留』带偏了"


def test_helper_semantics_in_isolation():
    """helper 本身的三条语义（不经过 HTTP，便于定位）。"""
    from app.routers.canvas import _keep_studios_if_absent

    existing = json.dumps({"studios": SCENE})
    assert _keep_studios_if_absent(existing, {"x": 1}) == {"x": 1, "studios": SCENE}
    assert _keep_studios_if_absent(existing, {"studios": None}) == {}
    other = {"studios": {"director3d": None}}
    assert _keep_studios_if_absent(existing, other) == other
    # 库里没有场景、请求里也没有：什么都不加
    assert _keep_studios_if_absent(None, {"x": 1}) == {"x": 1}
    # 库里的 viewport_json 坏了也不能把请求改脏
    assert _keep_studios_if_absent("{not json", {"x": 1}) == {"x": 1}
