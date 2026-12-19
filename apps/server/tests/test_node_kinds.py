"""``script`` 节点借用 text 模型的生成通道（服务端侧）。

客户端有一份同义实现（``packages/shared/src/nodeKind.ts``），两边含义必须一致。
这里既钉住映射表本身，也用真 HTTP 接口证明：剧本节点能生成，且只认 text 模型。
"""

from app.models import Asset, Model, Provider, User
from app.node_kinds import MODEL_CHANNEL, model_channel
from app.providers.base import GenResult
from app.storage import asset_path


class FakeTextProvider:
    """同步文本适配器：worker 走 ``_call_sync`` 的 text 分支，不产生网络请求。"""

    name = "fake-text"

    def generate_text(self, model, prompt, reference_images=None):
        return GenResult(status="succeeded", text="第一场：雨夜，站台空无一人")


# ------------------------------------------------------------------ 映射表


def test_script_channel_is_text():
    assert model_channel("script") == "text"


def test_character_channel_is_image():
    # 角色卡生成的是定妆照（image asset），与客户端 nodeKind.ts 的 character: 'image' 对齐
    assert model_channel("character") == "image"


def test_registered_kind_keeps_itself():
    # 没登记的品类不得改道；image 是最容易被误加进表里的那个
    assert model_channel("image") == "image"
    assert model_channel("text") == "text"


def test_unknown_kind_returned_as_is():
    # 脏值不抛异常：交给既有的品类校验去拒绝，而不是在这里变成 500
    assert model_channel("bogus") == "bogus"
    assert model_channel("") == ""


def test_channel_table_only_redirects_documented_kinds():
    # 表里多一个键 = 又一个节点偷偷改道。那要先改契约与客户端同义实现，
    # 不能靠在这里加一行混过去，所以这条断言故意做成全表相等。
    assert MODEL_CHANNEL == {"script": "text", "director": "text", "character": "image"}


def test_channel_table_matches_client_copy():
    """跨层一致性：服务端表必须与 packages/shared/src/nodeKind.ts 的 MODEL_CHANNEL 逐键相同。

    这两份表是手写的同义实现，各自测试都把"当前状态"钉成期望值，所以历史漂移
    （character 只在客户端有）能够在两边同时绿的情况下存活。这条断言把两边绑在一起。
    """
    import json
    import re
    from pathlib import Path

    ts = (Path(__file__).resolve().parents[3] / "packages/shared/src/nodeKind.ts").read_text(
        encoding="utf-8")
    block = re.search(r"export const MODEL_CHANNEL[^{]*\{(.*?)\}", ts, re.S)
    assert block, "没能从 packages/shared/src/nodeKind.ts 里找到 MODEL_CHANNEL"
    pairs = dict(re.findall(r"(\w+)\s*:\s*'([^']+)'", block.group(1)))
    # 客户端把全部品类都列了出来（含恒等项），服务端只列改道项 —— 只比对改道项
    redirected = {k: v for k, v in pairs.items() if k != v}
    assert redirected == MODEL_CHANNEL, json.dumps(
        {"client_redirected": redirected, "server": MODEL_CHANNEL}, ensure_ascii=False)


# ------------------------------------------------------------------ 真接口


def _canvas_with_script_node(client, headers, session_factory):
    """建一个 script 节点 + 一个 text 模型 + 一个 image 模型（不碰真实供应商）。"""
    with session_factory() as s:
        s.add(Model(id="t1", provider="laozhang", display_name="文本", kind="text",
                    credit_rate=2, supports_image_input=True))
        s.add(Model(id="i1", provider="laozhang", display_name="图片", kind="image", credit_rate=5))
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    node = {
        "id": "script-1",
        "kind": "script",
        "title": "剧本节点 1",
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


def test_script_node_generates_with_text_model(
    client, auth_headers, session_factory, monkeypatch
):
    _canvas_with_script_node(client, auth_headers, session_factory)
    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (FakeTextProvider(), None, ""),
    )

    r = client.post(
        "/api/nodes/script-1/generate",
        json={"model_id": "t1", "prompt": "第一场：雨夜"},
        headers=auth_headers,
    )
    # 旧实现这里 400 model_kind_mismatch：剧本节点永远生成不了
    assert r.status_code == 200, r.text
    body = r.json()
    task = client.get(f"/api/tasks/{body['task_id']}", headers=auth_headers).json()
    assert task["status"] == "succeeded"
    assert task["error_code"] is None


def test_script_node_still_rejects_image_model(client, auth_headers, session_factory):
    _canvas_with_script_node(client, auth_headers, session_factory)

    r = client.post(
        "/api/nodes/script-1/generate",
        json={"model_id": "i1", "prompt": "第一场：雨夜"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    # 错误码与中文文案保持原样：这次改动只放宽通道，不重定义错误语义
    assert r.json()["code"] == "model_kind_mismatch"
    assert r.json()["message"] == "所选模型与节点类型不匹配"


def _give_asset(session_factory, kind: str, key: str) -> str:
    """给节点准备一份真实存在的上游素材（文件写到隔离的临时素材目录里）。"""
    with session_factory() as s:
        user = s.query(User).filter(User.account == "alice").one()
        asset = Asset(owner_id=user.id, kind=kind, storage_key=key, mime="image/png", bytes=3)
        s.add(asset)
        s.commit()
        asset_id = str(asset.id)
    path = asset_path(key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"png")
    return asset_id


def test_script_node_can_reference_text_channel_inputs(
    client, auth_headers, session_factory, monkeypatch
):
    # 白名单按通道取：script 的通道是 text，所以图片素材（text 通道允许）必须放行
    _canvas_with_script_node(client, auth_headers, session_factory)
    asset_id = _give_asset(session_factory, "image", "script-ref.png")
    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (FakeTextProvider(), None, ""),
    )

    r = client.post(
        "/api/nodes/script-1/generate",
        json={"model_id": "t1", "prompt": "第一场：雨夜", "reference_asset_ids": [asset_id]},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    task = client.get(f"/api/tasks/{r.json()['task_id']}", headers=auth_headers).json()
    assert task["status"] == "succeeded"


def test_script_node_rejects_assets_outside_text_channel(client, auth_headers, session_factory):
    # 通道只借 text：音频不在 text 白名单里，必须照旧 400（不是把白名单放宽成"全放行"）
    _canvas_with_script_node(client, auth_headers, session_factory)
    asset_id = _give_asset(session_factory, "audio", "script-voice.mp3")

    r = client.post(
        "/api/nodes/script-1/generate",
        json={"model_id": "t1", "prompt": "第一场：雨夜", "reference_asset_ids": [asset_id]},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "unsupported_input"


def _canvas_with_character_node(client, headers, session_factory):
    """建一个 character 节点 + 一个 image 模型 + 一个 text 模型（不碰真实供应商）。"""
    with session_factory() as s:
        s.add(Model(id="i1", provider="laozhang", display_name="图片", kind="image",
                    credit_rate=5))
        s.add(Model(id="t1", provider="laozhang", display_name="文本", kind="text",
                    credit_rate=2, supports_image_input=True))
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    node = {
        "id": "character-1",
        "kind": "character",
        "title": "角色卡 1",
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


def test_character_node_accepts_image_model(client, auth_headers, session_factory):
    """角色卡走 image 通道：选图片模型不能被通道校验挡下（曾经必 400 model_kind_mismatch）。"""
    _canvas_with_character_node(client, auth_headers, session_factory)

    r = client.post(
        "/api/nodes/character-1/generate",
        json={"model_id": "i1", "prompt": "定妆照：白衬衫，正面"},
        headers=auth_headers,
    )
    assert not (r.status_code == 400 and r.json().get("code") == "model_kind_mismatch"), r.text
    assert r.status_code in (200, 409, 503), r.text


def test_character_node_still_rejects_text_model(client, auth_headers, session_factory):
    _canvas_with_character_node(client, auth_headers, session_factory)

    r = client.post(
        "/api/nodes/character-1/generate",
        json={"model_id": "t1", "prompt": "定妆照：白衬衫，正面"},
        headers=auth_headers,
    )
    assert r.status_code == 400, r.text
    assert r.json()["code"] == "model_kind_mismatch"


# ------------------------------------------------------------------ edit 品类


class FakeImageProvider:
    """同步图片适配器：edit 节点走 worker image 分支，不产生网络请求。"""

    name = "fake-image"

    def generate_image(self, model, prompt, size="1024x1024", reference_images=None):
        return GenResult(status="succeeded", image_bytes=b"png", mime="image/png")


def _admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _seed_provider(session_factory) -> str:
    with session_factory() as s:
        p = Provider(
            name="edit-test-provider",
            adapter="chat_completions",
            base_url="http://127.0.0.1:9/v1",
            api_key="sk-edit-000000",
        )
        s.add(p)
        s.commit()
        return str(p.id)


def test_admin_can_create_edit_model(client, session_factory):
    headers = _admin_headers(client, session_factory)
    provider_id = _seed_provider(session_factory)

    r = client.post(
        "/api/admin/models",
        json={
            "id": "flux-edit-1",
            "provider_id": provider_id,
            "display_name": "Flux Edit",
            "kind": "edit",
            "credit_rate": 10,
            "supports_reference": True,
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["id"] == "flux-edit-1"
    assert body["ok"] is True

    with session_factory() as s:
        row = s.query(Model).filter(Model.id == "flux-edit-1").one()
        assert row.kind == "edit"
        assert row.supported_params and "ratios" in row.supported_params


def test_admin_can_bulk_create_edit_models(client, session_factory):
    headers = _admin_headers(client, session_factory)
    provider_id = _seed_provider(session_factory)

    r = client.post(
        "/api/admin/models/bulk",
        json={
            "provider_id": provider_id,
            "models": [
                {
                    "id": "edit-bulk-1",
                    "display_name": "Edit Bulk 1",
                    "kind": "edit",
                    "credit_rate": 10,
                    "supports_reference": True,
                }
            ],
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["created"] == 1
    assert body["skipped"] == 0
    assert body["models"][0]["id"] == "edit-bulk-1"
    assert body["models"][0]["created"] is True


def test_edit_node_generates_with_edit_model_and_rejects_text_model(
    client, auth_headers, session_factory, monkeypatch
):
    admin_hdrs = _admin_headers(client, session_factory)
    provider_id = _seed_provider(session_factory)

    create_resp = client.post(
        "/api/admin/models",
        json={
            "id": "edit-m1",
            "provider_id": provider_id,
            "display_name": "图像编辑模型",
            "kind": "edit",
            "credit_rate": 5,
            "supports_reference": True,
        },
        headers=admin_hdrs,
    )
    assert create_resp.status_code == 201, create_resp.text

    with session_factory() as s:
        s.add(
            Model(
                id="t1",
                provider="laozhang",
                display_name="文本",
                kind="text",
                credit_rate=2,
                supports_image_input=True,
            )
        )
        user = s.query(User).filter(User.account == "alice").one()
        user.credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=auth_headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    node = {
        "id": "edit-1",
        "kind": "edit",
        "title": "修图节点 1",
        "x": 10,
        "y": 20,
        "status": "idle",
        "params": {},
    }
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={"viewport": {"x": 0, "y": 0, "zoom": 1}, "nodes": [node], "edges": []},
        headers=auth_headers,
    )

    monkeypatch.setattr(
        "app.worker.self_provider",
        lambda session, ref: (FakeImageProvider(), None, ""),
    )

    ok_resp = client.post(
        "/api/nodes/edit-1/generate",
        json={"model_id": "edit-m1", "prompt": "把背景换成夕阳海滩"},
        headers=auth_headers,
    )
    assert ok_resp.status_code == 200, ok_resp.text
    task = client.get(f"/api/tasks/{ok_resp.json()['task_id']}", headers=auth_headers).json()
    assert task["status"] == "succeeded"
    assert task["error_code"] is None

    bad_resp = client.post(
        "/api/nodes/edit-1/generate",
        json={"model_id": "t1", "prompt": "把背景换成夕阳海滩"},
        headers=auth_headers,
    )
    assert bad_resp.status_code == 400, bad_resp.text
    assert bad_resp.json()["code"] == "model_kind_mismatch"
