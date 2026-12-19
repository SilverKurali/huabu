"""使用真实 HTTP 路由、worker、账本和素材存储，只有模型供应商由离线实现替代。"""
import hashlib
import json
import uuid

import pytest

from app.models import Asset, CanvasNode, CanvasSnapshot, Ledger, Model, Task, User
from scripts.mock_provider import MockProvider, mock_png


@pytest.fixture()
def workflow(client, auth_headers, session_factory, monkeypatch, tmp_path):
    provider = MockProvider()
    monkeypatch.setattr("app.worker.SessionLocal", session_factory)
    monkeypatch.setattr("app.worker.self_provider", lambda *_: (provider, None, ""))
    monkeypatch.setattr("app.storage.ASSET_DIR", tmp_path)
    # 意外绕过模拟 Provider 时立即失败，避免测试消耗真实模型额度。
    monkeypatch.setattr("socket.create_connection", lambda *_a, **_k: pytest.fail("离线测试禁止网络连接"))
    with session_factory() as session:
        session.query(User).filter(User.account == "alice").one().credits = 100
        for kind in ("text", "image", "video", "audio", "transcribe"):
            session.add(Model(id=f"mock-{kind}", provider="mock", kind=kind, display_name=f"模拟{kind}", credit_rate=5,
                              supports_reference=True, supports_image_input=True))
        session.commit()
    project = client.post("/api/projects", json={"name": "离线流程验收"}, headers=auth_headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    nodes = [{"id": kind, "kind": kind, "title": kind, "x": 0, "y": 0, "status": "idle", "params": {}}
             for kind in ("text", "image", "video", "audio", "transcribe")]
    response = client.put(f"/api/canvases/{canvas['canvas_id']}", json={"nodes": nodes, "edges": [], "viewport": {}}, headers=auth_headers)
    assert response.status_code == 200
    return provider, nodes


def submit(client, headers, kind, prompt="", refs=None, **extra):
    response = client.post(f"/api/nodes/{kind}/generate", headers=headers,
                           json={"model_id": f"mock-{kind}", "prompt": prompt, "reference_asset_ids": refs or [], **extra})
    assert response.status_code == 200, response.text
    task = client.get(f"/api/tasks/{response.json()['task_id']}", headers=headers).json()
    return task


def test_text_image_video_passes_actual_text_and_image_bytes(workflow, client, auth_headers):
    provider, _ = workflow
    text = submit(client, auth_headers, "text", "红色苹果")
    image = submit(client, auth_headers, "image", "正方形", [text["asset_id"]])
    video = submit(client, auth_headers, "video", "缓慢旋转", [image["asset_id"], text["asset_id"]])
    assert [call["kind"] for call in provider.calls] == ["text", "image", "video"]
    assert provider.calls[1]["prompt"] == "【模拟文案】红色苹果\n\n正方形"
    assert provider.calls[1]["reference_hashes"] == []
    assert provider.calls[2]["prompt"] == "【模拟文案】红色苹果\n\n缓慢旋转"
    assert provider.calls[2]["reference_hashes"] == [hashlib.sha256(mock_png()).hexdigest()]
    output = client.get(f"/api/assets/{video['asset_id']}", headers=auth_headers)
    assert output.headers["content-type"] == "video/mp4"
    assert b"ftyp" in output.content[:32]


def test_text_audio_transcribe_reuses_upstream_text_and_audio(workflow, client, auth_headers):
    provider, _ = workflow
    text = submit(client, auth_headers, "text", "暮色四合，远山如黛。")
    audio = submit(client, auth_headers, "audio", "不要读这句话", [text["asset_id"]], voice="mock-voice")
    transcription = submit(client, auth_headers, "transcribe", refs=[audio["asset_id"]])
    assert provider.calls[1]["prompt"] == "【模拟文案】暮色四合，远山如黛。"
    assert provider.calls[1]["voice"] == "mock-voice"
    audio_bytes = client.get(f"/api/assets/{audio['asset_id']}", headers=auth_headers).content
    assert provider.calls[2]["audio_hash"] == hashlib.sha256(audio_bytes).hexdigest()
    assert client.get(f"/api/assets/{transcription['asset_id']}", headers=auth_headers).text == "【模拟文案】暮色四合，远山如黛。"


def test_mock_failure_refunds_and_creates_no_asset(workflow, client, auth_headers, session_factory):
    task = submit(client, auth_headers, "video", "[fail]")
    assert task["status"] == "failed"
    assert task["error_code"] == "mock_failure"
    with session_factory() as session:
        assert session.query(User).filter(User.account == "alice").one().credits == 100
        # 只看付费钱包：免费钱包可能有当日常规 free_grant（07:00 之后物化），
        # 它与"这一次预扣 + 退款"无关。
        paid_kinds = [
            row.kind for row in session.query(Ledger).filter(Ledger.wallet == "paid")
        ]
        assert sorted(paid_kinds) == ["consume", "refund"]
        assert session.query(Asset).count() == 0


@pytest.mark.parametrize("refs,code", [([str(uuid.uuid4())], "invalid_reference"), (["not-a-uuid"], "invalid_reference"), ([str(uuid.uuid4())] * 4, None)])
def test_rejects_invalid_inputs_before_charging(workflow, client, auth_headers, session_factory, refs, code):
    response = client.post("/api/nodes/image/generate", headers=auth_headers,
                           json={"model_id": "mock-image", "prompt": "画图", "reference_asset_ids": refs})
    assert response.status_code == (400 if code else 422)
    if code:
        assert response.json()["code"] == code
    with session_factory() as session:
        assert session.query(Task).count() == 0
        assert session.query(Ledger).filter(Ledger.wallet == "paid").count() == 0


def test_video_cannot_be_silently_treated_as_reference_image(workflow, client, auth_headers):
    video = submit(client, auth_headers, "video", "模拟片段")
    response = client.post("/api/nodes/image/generate", headers=auth_headers,
                           json={"model_id": "mock-image", "prompt": "画图", "reference_asset_ids": [video["asset_id"]]})
    assert response.status_code == 400
    assert response.json()["code"] == "unsupported_input"


# ---------- 运行中刷新：节点任务 id 的读取与恢复 ----------


def _canvas_id(session_factory):
    from app.models import Canvas

    with session_factory() as session:
        return session.query(Canvas).one().id


def _alice_id(session_factory):
    with session_factory() as session:
        return session.query(User).filter(User.account == "alice").one().id


def _owned_asset_ids(session_factory, count):
    user_id = _alice_id(session_factory)
    with session_factory() as session:
        assets = [
            Asset(
                owner_id=user_id,
                kind="image",
                storage_key=f"{uuid.uuid4().hex}.png",
                mime="image/png",
                bytes=1,
            )
            for _ in range(count)
        ]
        session.add_all(assets)
        session.commit()
        return [str(asset.id) for asset in assets]


def test_canvas_state_exposes_running_task_and_clears_finished(workflow, client, auth_headers, session_factory):
    """GET/PUT 画布都要告诉客户端"哪个节点还有任务在跑"，否则刷新就只能重复提交。"""
    canvas_id = _canvas_id(session_factory)
    with session_factory() as session:
        task = Task(node_id="image", canvas_id=canvas_id, user_id=_alice_id(session_factory),
                    model_id="mock-image", provider="mock", status="running", credit_cost=0,
                    params_json="{}")
        session.add(task)
        session.commit()
        task_id = str(task.id)

    state = client.get(f"/api/canvases/{canvas_id}", headers=auth_headers).json()
    by_id = {n["id"]: n for n in state["nodes"]}
    assert by_id["image"]["task_id"] == task_id
    assert by_id["text"]["task_id"] is None

    # 保存接口复用同一个读函数，返回里同样要带上
    saved = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "edges": [],
              "nodes": [{"id": n["id"], "kind": n["kind"], "title": n["title"], "x": n["x"], "y": n["y"],
                         "status": n["status"], "params": n["params"]} for n in state["nodes"]]},
        headers=auth_headers,
    )
    assert saved.status_code == 200
    assert {n["id"]: n for n in saved.json()["nodes"]}["image"]["task_id"] == task_id

    # 任务结束（成功或失败）后不再回传，客户端就不会一直轮询
    with session_factory() as session:
        row = session.get(Task, uuid.UUID(task_id))
        row.status = "succeeded"
        session.commit()
    after = client.get(f"/api/canvases/{canvas_id}", headers=auth_headers).json()
    assert {n["id"]: n for n in after["nodes"]}["image"]["task_id"] is None


def test_task_id_is_response_only_not_client_input(workflow, client, auth_headers, session_factory):
    """task_id 不能变成客户端可保存的输入：伪造的 id 不得写进节点。"""
    canvas_id = _canvas_id(session_factory)
    bogus = str(uuid.uuid4())
    response = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "edges": [],
              "nodes": [{"id": "image", "kind": "image", "title": "图", "x": 0, "y": 0, "status": "queued",
                         "params": {}, "task_id": bogus}]},
        headers=auth_headers,
    )
    assert response.status_code == 200
    assert response.json()["nodes"][0]["task_id"] is None
    with session_factory() as session:
        from app.models import CanvasNode

        assert bogus not in (session.get(CanvasNode, "image").params_json or "")


def test_state_read_uses_one_task_query_for_the_whole_canvas(workflow, client, auth_headers, session_factory):
    """每节点一次查询就是 N+1：整块画布只允许一条 tasks 查询。"""
    from sqlalchemy import event

    canvas_id = _canvas_id(session_factory)
    for node_id in ("text", "image", "video"):
        with session_factory() as session:
            session.add(Task(node_id=node_id, canvas_id=canvas_id, user_id=_alice_id(session_factory),
                             model_id="mock-image", provider="mock", status="pending", credit_cost=0,
                             params_json="{}"))
            session.commit()

    engine = session_factory.kw["bind"]
    statements: list[str] = []

    def record(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        state = client.get(f"/api/canvases/{canvas_id}", headers=auth_headers).json()
    finally:
        event.remove(engine, "before_cursor_execute", record)

    assert sum("FROM tasks" in s for s in statements) == 1
    assert len([n for n in state["nodes"] if n["task_id"]]) == 3


def test_transcribe_requires_exactly_one_audio_reference(workflow, client, auth_headers, session_factory):
    """转写节点提交两份音频（手动 + 上游叠加）必须被拒绝，而不是静默取一份。"""
    audio = submit(client, auth_headers, "audio", "念一句")
    for refs in ([], [audio["asset_id"], audio["asset_id"]]):
        response = client.post("/api/nodes/transcribe/generate", headers=auth_headers,
                               json={"model_id": "mock-transcribe", "prompt": "", "reference_asset_ids": refs})
        assert response.status_code == 400
        assert response.json()["code"] == "no_audio_input"
    with session_factory() as session:
        # 只有最开始那次配音任务落库，被拒绝的转写请求没有建任务也没有扣费
        assert session.query(Task).count() == 1


# ---------- 生成状态以服务端 Task/worker 为权威 ----------


def _state(client, headers, canvas_id):
    return {n["id"]: n for n in client.get(f"/api/canvases/{canvas_id}", headers=headers).json()["nodes"]}


def _put_nodes(client, headers, canvas_id, nodes):
    return client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "edges": [],
              "nodes": [{"id": n["id"], "kind": n["kind"], "title": n["title"], "x": n["x"], "y": n["y"],
                         "status": n["status"], "params": n["params"], "asset_id": n.get("asset_id")}
                        for n in nodes]},
        headers=headers,
    )


def test_consecutive_success_appends_result_versions(workflow, client, auth_headers, session_factory):
    first = submit(client, auth_headers, "image", "第一版")
    with session_factory() as session:
        first_task = session.get(Task, uuid.UUID(first["id"]))
        first_task_params = first_task.params_json

    second = submit(client, auth_headers, "image", "第二版")
    node = _state(client, auth_headers, _canvas_id(session_factory))["image"]
    versions = node["params"]["result_versions"]
    assert [v["asset_id"] for v in versions] == [first["asset_id"], second["asset_id"]]
    assert [v["task_id"] for v in versions] == [first["id"], second["id"]]
    assert all(v["created_at"] for v in versions)
    assert node["params"]["selected_asset_id"] == second["asset_id"]
    assert node["asset_id"] == second["asset_id"]

    with session_factory() as session:
        old_task = session.get(Task, uuid.UUID(first["id"]))
        assert str(old_task.asset_id) == first["asset_id"]
        assert old_task.params_json == first_task_params
        row = session.get(CanvasNode, "image")
        assert str(row.asset_id) == second["asset_id"]


def test_select_old_result_version_put_and_get(workflow, client, auth_headers, session_factory):
    first = submit(client, auth_headers, "image", "第一版")
    second = submit(client, auth_headers, "image", "第二版")
    canvas_id = _canvas_id(session_factory)
    state = _state(client, auth_headers, canvas_id)
    selected = dict(state["image"])
    selected["params"] = dict(selected["params"], selected_asset_id=first["asset_id"])
    selected["asset_id"] = first["asset_id"]
    nodes = [selected if n["id"] == "image" else n for n in state.values()]

    response = _put_nodes(client, auth_headers, canvas_id, nodes)
    assert response.status_code == 200, response.text
    assert {n["id"]: n for n in response.json()["nodes"]}["image"]["asset_id"] == first["asset_id"]
    after = _state(client, auth_headers, canvas_id)["image"]
    assert after["asset_id"] == first["asset_id"]
    assert after["params"]["selected_asset_id"] == first["asset_id"]
    assert [v["asset_id"] for v in after["params"]["result_versions"]] == [
        first["asset_id"], second["asset_id"]
    ]
    with session_factory() as session:
        assert str(session.get(CanvasNode, "image").asset_id) == first["asset_id"]


def test_stale_v1_snapshot_cannot_roll_back_worker_v2_selection(
    workflow, client, auth_headers, session_factory
):
    first = submit(client, auth_headers, "image", "V1")
    canvas_id = _canvas_id(session_factory)
    stale_state = _state(client, auth_headers, canvas_id)
    second = submit(client, auth_headers, "image", "V2")

    response = _put_nodes(client, auth_headers, canvas_id, list(stale_state.values()))
    assert response.status_code == 200, response.text
    after = _state(client, auth_headers, canvas_id)["image"]
    assert after["asset_id"] == second["asset_id"]
    assert after["params"]["selected_asset_id"] == second["asset_id"]
    assert [v["asset_id"] for v in after["params"]["result_versions"]] == [
        first["asset_id"], second["asset_id"]
    ]


def test_old_client_save_without_result_fields_keeps_history(
    workflow, client, auth_headers, session_factory
):
    first = submit(client, auth_headers, "image", "第一版")
    second = submit(client, auth_headers, "image", "第二版")
    canvas_id = _canvas_id(session_factory)
    state = _state(client, auth_headers, canvas_id)
    stale = dict(state["image"])
    stale["params"] = {"prompt": "旧客户端只认识这个字段"}
    stale["asset_id"] = first["asset_id"]
    nodes = [stale if n["id"] == "image" else n for n in state.values()]

    response = _put_nodes(client, auth_headers, canvas_id, nodes)
    assert response.status_code == 200, response.text
    with session_factory() as session:
        row = session.get(CanvasNode, "image")
        params = json.loads(row.params_json)
        assert [v["asset_id"] for v in params["result_versions"]] == [
            first["asset_id"], second["asset_id"]
        ]
        assert params["selected_asset_id"] == second["asset_id"]
        assert str(row.asset_id) == second["asset_id"]


def test_invalid_result_selection_does_not_attach_arbitrary_asset(
    workflow, client, auth_headers, session_factory
):
    current = submit(client, auth_headers, "image", "当前版本")
    with session_factory() as session:
        row = session.get(CanvasNode, "image")
        row.params_json = "{}"
        session.commit()
    bogus = str(uuid.uuid4())
    canvas_id = _canvas_id(session_factory)
    state = _state(client, auth_headers, canvas_id)
    invalid = dict(state["image"])
    invalid["params"] = dict(invalid["params"], selected_asset_id=bogus)
    invalid["asset_id"] = bogus
    nodes = [invalid if n["id"] == "image" else n for n in state.values()]

    response = _put_nodes(client, auth_headers, canvas_id, nodes)
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "invalid_asset_reference"
    after = _state(client, auth_headers, canvas_id)["image"]
    assert after["asset_id"] == current["asset_id"]
    assert after["params"]["selected_asset_id"] == current["asset_id"]
    assert bogus not in [v["asset_id"] for v in after["params"]["result_versions"]]
    with session_factory() as session:
        assert str(session.get(CanvasNode, "image").asset_id) == current["asset_id"]


def test_legacy_malformed_params_get_single_version_without_500(
    workflow, client, auth_headers, session_factory
):
    task = submit(client, auth_headers, "image", "老数据")
    with session_factory() as session:
        row = session.get(CanvasNode, "image")
        row.params_json = "not-json"
        session.commit()

    response = client.get(f"/api/canvases/{_canvas_id(session_factory)}", headers=auth_headers)
    assert response.status_code == 200, response.text
    node = {n["id"]: n for n in response.json()["nodes"]}["image"]
    assert [v["asset_id"] for v in node["params"]["result_versions"]] == [task["asset_id"]]
    assert node["params"]["selected_asset_id"] == task["asset_id"]
    assert node["asset_id"] == task["asset_id"]


def test_result_history_limit_keeps_latest_and_valid_selection(
    workflow, client, auth_headers, session_factory
):
    canvas_id = _canvas_id(session_factory)
    state = _state(client, auth_headers, canvas_id)
    ids = _owned_asset_ids(session_factory, 55)
    image = dict(state["image"])
    image["params"] = {
        "result_versions": [{"asset_id": asset_id} for asset_id in ids],
        "selected_asset_id": ids[0],
    }
    image["asset_id"] = ids[0]
    nodes = [image if n["id"] == "image" else n for n in state.values()]

    response = _put_nodes(client, auth_headers, canvas_id, nodes)
    assert response.status_code == 200, response.text
    node = {n["id"]: n for n in response.json()["nodes"]}["image"]
    versions = node["params"]["result_versions"]
    assert len(versions) == 50
    assert versions[0]["asset_id"] == ids[0]
    assert versions[-1]["asset_id"] == ids[-1]
    assert node["params"]["selected_asset_id"] == ids[0]
    assert node["asset_id"] == ids[0]


def test_restore_legacy_snapshot_pins_v1_against_latest_task_v2(
    workflow, client, auth_headers, session_factory
):
    first = submit(client, auth_headers, "image", "V1")
    canvas_id = _canvas_id(session_factory)
    snapshot = client.post(
        f"/api/canvases/{canvas_id}/snapshots",
        json={"name": "旧格式"},
        headers=auth_headers,
    ).json()
    with session_factory() as session:
        row = session.get(CanvasSnapshot, uuid.UUID(snapshot["id"]))
        data = json.loads(row.snapshot_json)
        image = next(n for n in data["nodes"] if n["id"] == "image")
        image["params"] = {}
        image["asset_id"] = first["asset_id"]
        row.snapshot_json = json.dumps(data)
        session.commit()
    second = submit(client, auth_headers, "image", "V2")

    restored = client.post(
        f"/api/canvases/{canvas_id}/snapshots/{snapshot['id']}/restore",
        headers=auth_headers,
    )
    assert restored.status_code == 200, restored.text
    image = {n["id"]: n for n in restored.json()["nodes"]}["image"]
    assert image["asset_id"] == first["asset_id"]
    assert image["asset_id"] != second["asset_id"]
    assert image["params"]["selected_asset_id"] == first["asset_id"]
    assert [v["asset_id"] for v in image["params"]["result_versions"]] == [first["asset_id"]]
    with session_factory() as session:
        row = session.get(CanvasNode, "image")
        params = json.loads(row.params_json)
        assert str(row.asset_id) == first["asset_id"]
        assert params["selected_asset_id"] == first["asset_id"]


def test_late_old_client_save_cannot_roll_back_worker_result(workflow, client, auth_headers, session_factory):
    """运行中发出的旧快照晚于 worker 落库到达，也不能把终态和产物盖回去。"""
    from app.models import CanvasNode

    canvas_id = _canvas_id(session_factory)
    task = submit(client, auth_headers, "image", "画个红苹果")
    assert task["status"] == "succeeded"
    asset_id = task["asset_id"]

    before = _state(client, auth_headers, canvas_id)
    assert before["image"]["status"] == "succeeded"
    assert before["image"]["asset_id"] == asset_id

    # 1) 旧快照：状态还是 queued，产物是空的
    stale = [dict(n, status="queued" if n["id"] == "image" else n["status"],
                  asset_id=None if n["id"] == "image" else n["asset_id"]) for n in before.values()]
    assert _put_nodes(client, auth_headers, canvas_id, stale).status_code == 200
    after = _state(client, auth_headers, canvas_id)
    assert after["image"]["status"] == "succeeded"
    assert after["image"]["asset_id"] == asset_id
    assert after["image"]["task_id"] is None

    # 2) 旧快照谎报别的终态和别的产物，同样不生效
    other_asset = _owned_asset_ids(session_factory, 1)[0]
    lying = [dict(n, status="failed" if n["id"] == "image" else n["status"],
                  asset_id=other_asset if n["id"] == "image" else n["asset_id"])
             for n in after.values()]
    assert _put_nodes(client, auth_headers, canvas_id, lying).status_code == 200
    lied = _state(client, auth_headers, canvas_id)
    assert lied["image"]["status"] == "succeeded"
    assert lied["image"]["asset_id"] == asset_id

    # 3) 节点行本身被写脏（旧版本代码留下的数据）时，读取也以最新任务为准
    with session_factory() as session:
        row = session.get(CanvasNode, "image")
        row.status = "idle"
        row.asset_id = None
        session.commit()
    healed = _state(client, auth_headers, canvas_id)
    assert healed["image"]["status"] == "succeeded"
    assert healed["image"]["asset_id"] == asset_id


def test_client_cannot_persist_node_status(workflow, client, auth_headers, session_factory):
    """没有任务支撑时，客户端写什么 status 都不算数：状态只由服务端推进。"""
    canvas_id = _canvas_id(session_factory)
    response = _put_nodes(client, auth_headers, canvas_id, [
        {"id": "video", "kind": "video", "title": "视频", "x": 0, "y": 0,
         "status": "succeeded", "params": {}},
    ])
    assert response.status_code == 200
    assert response.json()["nodes"][0]["status"] == "idle"
    assert _state(client, auth_headers, canvas_id)["video"]["status"] == "idle"
