import json
import uuid

import pytest

from app.models import Asset, Ledger, Model, Task, User
from app.providers.base import GenResult

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 64


class FakeProvider:
    name = "fake"

    def __init__(self, result: GenResult):
        self.result = result

    def generate_image(
        self,
        model: str,
        prompt: str,
        size: str = "1024x1024",
        reference_images: list[bytes] | None = None,
    ) -> GenResult:
        return self.result


def _setup_canvas_with_node(client, headers, session_factory):
    with session_factory() as s:
        s.add(Model(id="m1", provider="laozhang", display_name="M1", kind="image", credit_rate=15))
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    node = {
        "id": "image-1",
        "kind": "image",
        "title": "图片节点 1",
        "x": 10,
        "y": 20,
        "status": "idle",
        "params": {},
    }
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={"viewport": {"x": 0, "y": 0, "zoom": 1}, "nodes": [node], "edges": []},
        headers=headers,
    )
    return canvas["canvas_id"]


def test_generate_success_flow(client, auth_headers, session_factory, monkeypatch):
    canvas_id = _setup_canvas_with_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (
            FakeProvider(GenResult(status="succeeded", image_bytes=PNG_BYTES)),
            None,
            "",
        ),
    )

    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["credit_cost"] == 15
    assert body["credits_left"] == 85

    task = client.get(f"/api/tasks/{body['task_id']}", headers=auth_headers).json()
    assert task["status"] == "succeeded"
    assert task["asset_id"]

    state = client.get(f"/api/projects/{uuid.UUID('0'*32)}/canvas", headers=auth_headers)
    # 用真实 project id 重新读一次
    projects = client.get("/api/projects", headers=auth_headers).json()
    state = client.get(f"/api/projects/{projects[0]['id']}/canvas", headers=auth_headers).json()
    assert state["nodes"][0]["status"] == "succeeded"
    assert state["nodes"][0]["asset_id"]

    with session_factory() as s:
        assert s.query(Asset).count() == 1
        assert s.query(User).filter(User.account == "alice").one().credits == 85


def test_generate_failure_refunds(client, auth_headers, session_factory, monkeypatch):
    _setup_canvas_with_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (
            FakeProvider(GenResult(status="failed", error_code="provider_busy", error_message="上游饱和")),
            None,
            "",
        ),
    )

    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    )
    assert r.json()["credits_left"] == 85  # 预扣后

    task = client.get(f"/api/tasks/{r.json()['task_id']}", headers=auth_headers).json()
    assert task["status"] == "failed"
    assert task["error_code"] == "provider_busy"

    with session_factory() as s:
        assert s.query(User).filter(User.account == "alice").one().credits == 100
        paid_kinds = [
            e.kind for e in s.query(Ledger).filter(Ledger.wallet == "paid").all()
        ]
        assert sorted(paid_kinds) == ["consume", "refund"]


def test_generate_insufficient_credits(client, auth_headers, session_factory, monkeypatch):
    _setup_canvas_with_node(client, auth_headers, session_factory)
    with session_factory() as s:
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 3
        s.commit()

    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    )
    assert r.status_code == 402
    assert r.json()["code"] == "insufficient_credits"

    with session_factory() as s:
        assert s.query(Task).count() == 0
        assert s.query(User).filter(User.account == "alice").one().credits == 3


def test_canvas_roundtrip_persists_nodes_and_edges(client, auth_headers, session_factory):
    canvas_id = _setup_canvas_with_node(client, auth_headers, session_factory)
    r = client.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {"x": 5, "y": 6, "zoom": 1.2},
            "nodes": [
                {"id": "image-1", "kind": "image", "title": "A", "x": 1, "y": 2, "status": "idle", "params": {"prompt": "p"}},
                {"id": "video-1", "kind": "video", "title": "B", "x": 3, "y": 4, "status": "idle", "params": {}},
            ],
            "edges": [{"id": "e1", "source": "image-1", "target": "video-1"}],
        },
        headers=auth_headers,
    )
    assert r.status_code == 200
    projects = client.get("/api/projects", headers=auth_headers).json()
    state = client.get(f"/api/projects/{projects[0]['id']}/canvas", headers=auth_headers).json()
    assert len(state["nodes"]) == 2
    assert state["edges"] == [{"id": "e1", "source": "image-1", "target": "video-1"}]
    assert state["viewport"]["zoom"] == 1.2


def test_operate_upscale_creates_task(client, auth_headers, session_factory, monkeypatch):
    canvas_id = _setup_canvas_with_node(client, auth_headers, session_factory)
    from sqlalchemy import select

    with session_factory() as s:
        if not s.scalar(select(Model).where(Model.id == "gemini-2.5-flash-image")):
            s.add(Model(id="gemini-2.5-flash-image", provider="laozhang", display_name="G", kind="image",
                        credit_rate=10, supports_reference=True))
            s.commit()
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (
            FakeProvider(GenResult(status="succeeded", image_bytes=PNG_BYTES)),
            None,
            "",
        ),
    )

    # 先给源节点造一个产物（直接写库，省去真实生成；文件也必须真的存在，
    # 否则 operate 会在"参考图已丢失"处直接拒绝）
    from app.models import Asset, CanvasNode
    import uuid as _uuid
    from app.storage import asset_path

    with session_factory() as s:
        node = s.get(CanvasNode, "image-1")
        asset = Asset(
            owner_id=node and s.query(User).filter(User.account == "alice").one().id,
            kind="image",
            storage_key="unit-test.png",
            mime="image/png",
            bytes=len(PNG_BYTES),
        )
        s.add(asset)
        s.flush()
        node.asset_id = asset.id
        s.commit()
        source_asset = str(asset.id)
        storage_key = asset.storage_key

    path = asset_path(storage_key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(PNG_BYTES)

    # 目标节点（前端会先建好再调算子）
    client.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {},
            "nodes": [
                {"id": "image-1", "kind": "image", "title": "源", "x": 0, "y": 0, "status": "succeeded", "params": {}, "asset_id": source_asset},
                {"id": "image-2", "kind": "image", "title": "目标", "x": 400, "y": 0, "status": "idle", "params": {}},
            ],
            "edges": [],
        },
        headers=auth_headers,
    )

    r = client.post(
        "/api/nodes/image-2/operate",
        json={"operation": "upscale", "source_node_id": "image-1"},
        headers=auth_headers,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["credit_cost"] == 10

    task = client.get(f"/api/tasks/{body['task_id']}", headers=auth_headers).json()
    assert task["status"] == "succeeded"


def test_operate_rejects_unknown_operation_and_missing_source(client, auth_headers, session_factory):
    canvas_id = _setup_canvas_with_node(client, auth_headers, session_factory)
    r = client.post(
        "/api/nodes/image-1/operate",
        json={"operation": "nope", "source_node_id": "image-1"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] in ("unknown_operator", "no_source")


def _seed_params_canvas(client, headers, session_factory, nodes: list[dict]):
    """建一个画布，节点各自带**已保存的真实参数**（模拟客户端保存过的 model/refs/voice）。"""
    with session_factory() as s:
        s.add(Model(id="m1", provider="laozhang", display_name="M1", kind="image", credit_rate=15))
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    r = client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={
            "viewport": {"x": 0, "y": 0, "zoom": 1},
            "nodes": [
                {
                    "id": one["id"],
                    "kind": "image",
                    "title": f"图片节点 {one['id']}",
                    "x": 0,
                    "y": 0,
                    "status": "idle",
                    "params": one["params"],
                }
                for one in nodes
            ],
            "edges": [],
        },
        headers=headers,
    )
    assert r.status_code == 200
    return project["id"], canvas["canvas_id"]


def _node_params_of(client, headers, project_id: str, node_id: str) -> dict:
    state = client.get(f"/api/projects/{project_id}/canvas", headers=headers).json()
    return next(node for node in state["nodes"] if node["id"] == node_id)["params"]


@pytest.mark.real_queue
def test_generate_keeps_saved_node_params(client, auth_headers, session_factory):
    """生成入队后，不靠客户端补保存，GET canvas 原 model / 手动 refs / voice / 未知参数仍在。

    这里刻意用 ``real_queue``：任务留在队列里（不内联执行），验证的正是
    "提交只冻结 prompt/size，不整块替换 node.params_json" 这一层。
    """
    saved = {
        "prompt": "旧提示词",
        "model_id": "m1",
        "ref_asset_ids": ["asset-manual-1"],
        "voice": "voice-a",
        "style_preset": {"tone": "film", "grain": 0.4},
    }
    project_id, _ = _seed_params_canvas(
        client, auth_headers, session_factory, [{"id": "image-1", "params": saved}]
    )

    r = client.post(
        "/api/nodes/image-1/generate",
        json={
            "model_id": "m1",
            "prompt": "新提示词",
            "size": "768x768",
            # 本次请求的参考素材（可能是上游产物）：绝不能写成节点的"手动参考图"
            "reference_asset_ids": [],
        },
        headers=auth_headers,
    )
    assert r.status_code == 200
    task_id = r.json()["task_id"]

    params = _node_params_of(client, auth_headers, project_id, "image-1")
    assert params["prompt"] == "新提示词"
    assert params["size"] == "768x768"
    assert params["model_id"] == "m1"
    assert params["ref_asset_ids"] == ["asset-manual-1"]
    assert params["voice"] == "voice-a"
    assert params["style_preset"] == {"tone": "film", "grain": 0.4}

    # 任务自己的 payload 仍然是服务端权威的一份完整快照，没被这次窄修改掉
    with session_factory() as s:
        task = s.get(Task, uuid.UUID(task_id))
        payload = json.loads(task.params_json)
    assert payload["prompt"] == "新提示词"
    assert payload["size"] == "768x768"
    assert payload["reference_asset_ids"] == []


@pytest.mark.real_queue
@pytest.mark.parametrize("broken", ["[]", "null", "not-json", "", '{"prompt": "旧"}'])
def test_generate_tolerates_corrupt_node_params(client, auth_headers, session_factory, broken):
    """老数据里的参数可能是数组 / null / 坏 JSON：生成不能 500，只补 prompt/size。"""
    project_id, _ = _seed_params_canvas(
        client, auth_headers, session_factory, [{"id": "image-1", "params": {"prompt": "旧"}}]
    )
    from app.models import CanvasNode

    with session_factory() as s:
        row = s.get(CanvasNode, "image-1")
        assert row is not None
        row.params_json = broken
        s.commit()

    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "新提示词", "size": "512x512"},
        headers=auth_headers,
    )
    assert r.status_code == 200

    params = _node_params_of(client, auth_headers, project_id, "image-1")
    assert params["prompt"] == "新提示词"
    assert params["size"] == "512x512"
    # R90 起 _params_with_submission 也冻结 duration（0 = 未指定），键恒在
    if broken == '{"prompt": "旧"}':
        # 合法 dict 里的其他字段当然要留着（这里只有 prompt，被新值覆盖）
        assert params == {"prompt": "新提示词", "size": "512x512", "duration": 0}
    else:
        assert params == {"prompt": "新提示词", "size": "512x512", "duration": 0}


@pytest.mark.real_queue
def test_generate_video_freezes_size_and_duration(client, auth_headers, session_factory):
    """R90：视频提交把 size/duration 冻结进任务快照；图片默认档不冒充视频档。

    - 显式传了 size（1280x720）+ duration（10）→ 快照原样带下去，worker 能转成
      上游的比例/时长字段；
    - schema 默认 size "1024x1024"（图片档）对视频视为"未指定"，存空串，
      适配器用自家默认，不把 1024x1024 塞给视频上游；
    - duration 不传 = 0（未指定），同样不进 payload 语义。
    """
    with session_factory() as s:
        s.add(Model(id="m-video", provider="agnes", display_name="V", kind="video", credit_rate=15))
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()
    project = client.post("/api/projects", json={"name": "PV"}, headers=auth_headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={
            "viewport": {"x": 0, "y": 0, "zoom": 1},
            "nodes": [
                {"id": "v1", "kind": "video", "title": "V1", "x": 0, "y": 0, "status": "idle", "params": {}},
                {"id": "v2", "kind": "video", "title": "V2", "x": 0, "y": 0, "status": "idle", "params": {}},
            ],
            "edges": [],
        },
        headers=auth_headers,
    )

    r1 = client.post(
        "/api/nodes/v1/generate",
        json={"model_id": "m-video", "prompt": "镜头", "size": "1280x720", "duration": 10},
        headers=auth_headers,
    )
    assert r1.status_code == 200
    # v2 不传 size/duration：走 schema 默认（1024x1024 / 0）
    r2 = client.post(
        "/api/nodes/v2/generate",
        json={"model_id": "m-video", "prompt": "镜头"},
        headers=auth_headers,
    )
    assert r2.status_code == 200

    with session_factory() as s:
        rows = {
            n: json.loads(s.get(Task, uuid.UUID(t)).params_json)
            for t, n in ((r1.json()["task_id"], "v1"), (r2.json()["task_id"], "v2"))
        }
    assert rows["v1"]["size"] == "1280x720"
    assert rows["v1"]["duration"] == 10
    # 视频默认：图片档被归一成空串；duration 0 = 未指定
    assert rows["v2"]["size"] == ""
    assert rows["v2"]["duration"] == 0
