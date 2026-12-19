"""素材库删除：被画布节点/结果历史/未终态任务引用时 409，行与文件都保留。

先说清事实：``canvas_nodes.asset_id`` 与 ``tasks.asset_id`` **都不是外键**
（models.py 里只有 ``owner_id``/``canvas_id`` 之类才有 FK），所以删素材**不会**
触发外键 500；真正的风险是"静默悬空"——文件没了、画布节点还挂着这个 id，
用户看到的作品变成 404，且刷新后不可恢复。

因此按真实引用关系加 409：被任何画布节点引用、或被未终态任务引用 → 明确
「素材正在使用」，保留行与文件；终态任务不算（只是审计记录），但节点结果历史算真实引用。
共享素材/用户上传都不做级联删除。
"""

import json
import uuid

from sqlalchemy import select

from app.models import Asset, Canvas, CanvasNode, CanvasSnapshot, Project, Task, User


def _make_canvas(session, user: User | None = None) -> uuid.UUID:
    """构造满足外键约束的最小画布。"""
    owner = user or session.scalar(select(User).where(User.account == "alice"))
    if owner is None:
        owner = User(account=f"u-{uuid.uuid4().hex[:8]}", password_hash="x")
        session.add(owner)
        session.flush()
    proj = Project(owner_id=owner.id, name="素材引用测试项目")
    session.add(proj)
    session.flush()
    canvas = Canvas(project_id=proj.id, name="素材引用测试画布")
    session.add(canvas)
    session.flush()
    return canvas.id


def _upload(client, headers, name="ref.png", payload=None):
    png = payload or (b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
    res = client.post("/api/upload/image", headers=headers, files={"file": (name, png, "image/png")})
    assert res.status_code == 201, res.text
    return res.json()["asset_id"]


def _canvas_with_node(client, headers, asset_id):
    project = client.post("/api/projects", headers=headers, json={"name": "素材引用"}).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    nodes = [
        {
            "id": "image-ref-1",
            "kind": "image",
            "title": "参考图",
            "x": 0,
            "y": 0,
            "params": {},
            "asset_id": asset_id,
        }
    ]
    res = client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        headers=headers,
        json={"nodes": nodes, "edges": [], "groups": [], "viewport": {}},
    )
    assert res.status_code == 200, res.text
    return canvas["canvas_id"]


def test_delete_asset_used_by_canvas_node_is_blocked(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    _canvas_with_node(client, auth_headers, asset_id)

    res = client.delete(f"/api/library/{asset_id}", headers=auth_headers)
    assert res.status_code == 409
    assert res.json()["code"] == "asset_in_use"

    with session_factory() as session:
        asset = session.get(Asset, uuid.UUID(asset_id))
        assert asset is not None, "被引用的素材行不能删"
        node = session.scalar(select(CanvasNode).where(CanvasNode.id == "image-ref-1"))
        assert node is not None and str(node.asset_id) == asset_id
    # 文件仍在，画布还能读回
    assert client.get(f"/api/assets/{asset_id}", headers=auth_headers).status_code == 200


def test_delete_asset_used_by_pending_task_is_blocked(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        canvas_id = _make_canvas(session, user)
        session.add(
            Task(
                node_id="n-pending",
                canvas_id=canvas_id,
                user_id=user.id,
                model_id="m",
                status="pending",
                asset_id=uuid.UUID(asset_id),
            )
        )
        session.commit()

    res = client.delete(f"/api/library/{asset_id}", headers=auth_headers)
    assert res.status_code == 409
    assert res.json()["code"] == "asset_in_use"


def test_delete_unreferenced_asset_still_works(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    res = client.delete(f"/api/library/{asset_id}", headers=auth_headers)
    assert res.status_code == 204
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(asset_id)) is None
    assert client.get(f"/api/assets/{asset_id}", headers=auth_headers).status_code == 404


def test_delete_asset_referenced_only_by_result_history_is_blocked(
    client, auth_headers, session_factory
):
    historical = _upload(client, auth_headers, "historical.png")
    current = _upload(client, auth_headers, "current.png")
    with session_factory() as session:
        canvas_id = _make_canvas(session)
        session.add(
            CanvasNode(
                id="history-only-ref",
                canvas_id=canvas_id,
                kind="image",
                asset_id=uuid.UUID(current),
                params_json=json.dumps(
                    {
                        "result_versions": [
                            {"asset_id": historical},
                            {"asset_id": current},
                        ],
                        "selected_asset_id": current,
                    }
                ),
            )
        )
        session.commit()

    res = client.delete(f"/api/library/{historical}", headers=auth_headers)
    assert res.status_code == 409
    assert res.json()["code"] == "asset_in_use"
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(historical)) is not None
    assert client.get(f"/api/assets/{historical}", headers=auth_headers).status_code == 200


def test_delete_asset_referenced_only_by_snapshot_history_is_blocked(
    client, auth_headers, session_factory
):
    historical = _upload(client, auth_headers, "snapshot-only.png")
    current = _upload(client, auth_headers, "current.png")
    with session_factory() as session:
        canvas_id = _make_canvas(session)
        session.add(
            CanvasNode(
                id="current-only-ref",
                canvas_id=canvas_id,
                kind="image",
                asset_id=uuid.UUID(current),
                params_json=json.dumps(
                    {
                        "result_versions": [{"asset_id": current}],
                        "selected_asset_id": current,
                    }
                ),
            )
        )
        session.add(
            CanvasSnapshot(
                canvas_id=canvas_id,
                name="独占历史",
                snapshot_json=json.dumps(
                    {
                        "nodes": [
                            {
                                "id": "current-only-ref",
                                "asset_id": historical,
                                "params": {
                                    "result_versions": [{"asset_id": historical}],
                                    "selected_asset_id": historical,
                                },
                            }
                        ]
                    }
                ),
            )
        )
        session.commit()

    res = client.delete(f"/api/library/{historical}", headers=auth_headers)
    assert res.status_code == 409
    assert res.json()["code"] == "asset_in_use"
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(historical)) is not None


def test_terminal_task_history_does_not_block_delete(client, auth_headers, session_factory):
    """终态任务是历史记录，不该把素材永久钉死（画布上已经没有引用了）。"""
    asset_id = _upload(client, auth_headers)
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        canvas_id = _make_canvas(session, user)
        session.add(
            Task(
                node_id="n-done",
                canvas_id=canvas_id,
                user_id=user.id,
                model_id="m",
                status="succeeded",
                asset_id=uuid.UUID(asset_id),
            )
        )
        session.commit()

    assert client.delete(f"/api/library/{asset_id}", headers=auth_headers).status_code == 204


def test_cannot_delete_other_users_asset(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    res = client.delete(f"/api/library/{asset_id}", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 404
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(asset_id)) is not None
