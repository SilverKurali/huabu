"""``asset_operator`` 的删除/恢复：双校验、用户确认、引用闸门、可恢复。

三条不变量（改这里之前先读 ``app/agent_tools/assets.py`` 的模块 docstring）：

1. **确认只能来自用户**：模型在 JSON 里写 ``confirm:true`` 不走这条路由；
   ``delete_asset`` 只认请求体上的 ``confirm``，缺了就是 ``confirm_required``。
2. **双校验**：``owner_id`` 必须是自己，``storage_key`` 必须是真实形态且解析后
   仍在素材目录内 —— 后者防的是历史脏数据里的 ``../../etc/passwd``。
3. **可恢复**：删除 = 快照 + 文件挪进 ``.agent-trash``，``restore`` 能把行和文件
   一起放回同一个 id。没有第 3 条，"Agent 删素材"就是个不可逆操作，不该给它。
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from sqlalchemy import select

from app import storage
from app.agent_tools import (
    AssetOpError,
    asset_in_use,
    delete_asset,
    resolve_asset,
    restore_asset,
)
from app.agent_tools.assets import TRASH_DIRNAME, check_storage_key
from app.models import Asset, Canvas, CanvasNode, Project, User

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16


def _upload(client, headers, name="shot.png") -> str:
    res = client.post("/api/upload/image", headers=headers, files={"file": (name, PNG, "image/png")})
    assert res.status_code == 201, res.text
    return res.json()["asset_id"]


def _user(session_factory, account: str) -> User:
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == account))
        assert user is not None
        session.expunge(user)
        return user


def _other_user_headers(client) -> dict[str, str]:
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _asset_row(session_factory, asset_id: str) -> Asset | None:
    with session_factory() as session:
        return session.get(Asset, uuid.UUID(asset_id))


def _disk(key: str) -> Path:
    return Path(storage.ASSET_DIR) / key


# ---------------------------------------------------------------- storage_key 双校验


@pytest.mark.parametrize(
    "key",
    [
        uuid.uuid4().hex + ".png",
        uuid.uuid4().hex + ".mp4",
        uuid.uuid4().hex + ".jpeg",
    ],
)
def test_real_looking_keys_pass(key):
    assert check_storage_key(key) == key


@pytest.mark.parametrize(
    "key",
    [
        "../../etc/passwd",
        "/etc/passwd",
        "..%2f..%2fetc/passwd",
        "abc.png",  # 不是 32 位 hex
        uuid.uuid4().hex.upper() + ".png",  # 大写
        uuid.uuid4().hex + ".tooooooolong",
        uuid.uuid4().hex + ".pn/g",
        uuid.uuid4().hex,  # 没有扩展名
        "",
    ],
)
def test_suspicious_keys_are_rejected(key):
    """形态这一关就挡住 ``/``、``..``、绝对路径写法。"""
    with pytest.raises(AssetOpError) as err:
        check_storage_key(key)
    assert err.value.code == "bad_storage_key"


def test_resolve_asset_hides_other_users_assets(client, auth_headers, session_factory):
    """「不存在」和「不是你的」返回同一个 404：不泄露 id 是否存在。"""
    other = _other_user_headers(client)
    asset_id = _upload(client, other)

    alice = _user(session_factory, "alice")
    with session_factory() as session:
        with pytest.raises(AssetOpError) as err:
            resolve_asset(session, asset_id=asset_id, user=alice)
    assert err.value.status == 404
    assert err.value.code == "asset_not_found"

    with session_factory() as session:
        with pytest.raises(AssetOpError):
            resolve_asset(session, asset_id=str(uuid.uuid4()), user=alice)
        with pytest.raises(AssetOpError):
            resolve_asset(session, asset_id="not-a-uuid", user=alice)


# ---------------------------------------------------------------- 确认闸门


def test_delete_requires_user_confirmation(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    key = _asset_row(session_factory, asset_id).storage_key
    alice = _user(session_factory, "alice")

    with session_factory() as session:
        with pytest.raises(AssetOpError) as err:
            delete_asset(session, asset_id=asset_id, user=alice, confirm=False)
    assert err.value.code == "confirm_required"
    # 拒绝之后什么都不该变
    assert _asset_row(session_factory, asset_id) is not None
    assert _disk(key).is_file()


def test_delete_with_confirm_moves_to_trash_and_is_restorable(
    client, auth_headers, session_factory
):
    asset_id = _upload(client, auth_headers)
    key = _asset_row(session_factory, asset_id).storage_key
    alice = _user(session_factory, "alice")

    with session_factory() as session:
        out = delete_asset(session, asset_id=asset_id, user=alice, confirm=True)
    assert out["restorable"] is True
    assert out["file_trashed"] is True
    assert out["label"]

    # 行没了、原文件位置空了、文件进了暂存区、快照还在
    assert _asset_row(session_factory, asset_id) is None
    assert not _disk(key).exists()
    assert (Path(storage.ASSET_DIR) / TRASH_DIRNAME / "files" / key).is_file()
    assert (Path(storage.ASSET_DIR) / TRASH_DIRNAME / f"{asset_id}.json").is_file()

    with session_factory() as session:
        restored = restore_asset(session, asset_id=asset_id, user=alice)
    assert restored["id"] == asset_id
    assert restored["storage_key"] == key
    row = _asset_row(session_factory, asset_id)
    assert row is not None and row.storage_key == key
    assert _disk(key).is_file(), "恢复必须把文件也放回去，只恢复行等于交付一个 404"
    # 快照用完即删，避免同一 id 能被无限"恢复"
    assert not (Path(storage.ASSET_DIR) / TRASH_DIRNAME / f"{asset_id}.json").exists()


def test_delete_in_use_asset_is_blocked(client, auth_headers, session_factory):
    """被画布节点引用 → 409，行与文件都必须留着。"""
    asset_id = _upload(client, auth_headers)
    key = _asset_row(session_factory, asset_id).storage_key
    project = client.post("/api/projects", headers=auth_headers, json={"name": "引用"}).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    nodes = [
        {
            "id": "n-img",
            "kind": "image",
            "title": "参考",
            "x": 0,
            "y": 0,
            "params": {},
            "asset_id": asset_id,
        }
    ]
    res = client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        headers=auth_headers,
        json={"nodes": nodes, "edges": [], "groups": [], "viewport": {}},
    )
    assert res.status_code == 200, res.text

    alice = _user(session_factory, "alice")
    with session_factory() as session:
        asset = resolve_asset(session, asset_id=asset_id, user=alice)
        assert asset_in_use(session, asset)["nodes"] == 1
        with pytest.raises(AssetOpError) as err:
            delete_asset(session, asset_id=asset_id, user=alice, confirm=True)
    assert err.value.code == "asset_in_use"
    assert err.value.status == 409
    assert _asset_row(session_factory, asset_id) is not None
    assert _disk(key).is_file()


def test_agent_delete_result_history_reference_is_blocked(
    client, auth_headers, session_factory
):
    historical = _upload(client, auth_headers, "historical.png")
    current = _upload(client, auth_headers, "current.png")
    key = _asset_row(session_factory, historical).storage_key
    with session_factory() as session:
        owner = session.scalar(select(User).where(User.account == "alice"))
        assert owner is not None
        proj = Project(owner_id=owner.id, name="素材引用测试项目")
        session.add(proj)
        session.flush()
        canvas = Canvas(project_id=proj.id, name="素材引用测试画布")
        session.add(canvas)
        session.flush()
        session.add(
            CanvasNode(
                id="agent-history-only-ref",
                canvas_id=canvas.id,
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

    alice = _user(session_factory, "alice")
    with session_factory() as session:
        asset = resolve_asset(session, asset_id=historical, user=alice)
        assert asset_in_use(session, asset)["result_versions"] == 1
        with pytest.raises(AssetOpError) as err:
            delete_asset(session, asset_id=historical, user=alice, confirm=True)
    assert err.value.code == "asset_in_use"
    assert err.value.status == 409
    assert _asset_row(session_factory, historical) is not None
    assert _disk(key).is_file()


def test_delete_other_users_asset_is_404(client, auth_headers, session_factory):
    other = _other_user_headers(client)
    asset_id = _upload(client, other)
    alice = _user(session_factory, "alice")
    with session_factory() as session:
        with pytest.raises(AssetOpError) as err:
            delete_asset(session, asset_id=asset_id, user=alice, confirm=True)
    assert err.value.status == 404
    assert _asset_row(session_factory, asset_id) is not None


# ---------------------------------------------------------------- 恢复的边界


def test_restore_without_snapshot_is_404(client, auth_headers, session_factory):
    alice = _user(session_factory, "alice")
    with session_factory() as session:
        with pytest.raises(AssetOpError) as err:
            restore_asset(session, asset_id=str(uuid.uuid4()), user=alice)
    assert err.value.code == "snapshot_not_found"
    assert err.value.status == 404


def test_restore_rejects_other_users_snapshot(client, auth_headers, session_factory):
    """快照里的 owner_id 要重新校验，否则拿别人的快照就能往自己库塞行。"""
    asset_id = _upload(client, auth_headers)
    alice = _user(session_factory, "alice")
    with session_factory() as session:
        delete_asset(session, asset_id=asset_id, user=alice, confirm=True)

    bob = _other_user_headers(client)  # noqa: F841 - 只为建用户
    bob_user = _user(session_factory, "bob")
    with session_factory() as session:
        with pytest.raises(AssetOpError) as err:
            restore_asset(session, asset_id=asset_id, user=bob_user)
    assert err.value.code == "snapshot_not_found"
    assert _asset_row(session_factory, asset_id) is None


def test_restore_twice_conflicts(client, auth_headers, session_factory):
    asset_id = _upload(client, auth_headers)
    alice = _user(session_factory, "alice")
    with session_factory() as session:
        delete_asset(session, asset_id=asset_id, user=alice, confirm=True)
    with session_factory() as session:
        restore_asset(session, asset_id=asset_id, user=alice)
    # 再删一次并伪造一份快照，模拟"行还在但快照也在"
    with session_factory() as session:
        delete_asset(session, asset_id=asset_id, user=alice, confirm=True)
    with session_factory() as session:
        session.add(
            Asset(
                id=uuid.UUID(asset_id),
                owner_id=alice.id,
                kind="image",
                storage_key="0" * 32 + ".png",
                mime="image/png",
                bytes=1,
                tags_json="[]",
            )
        )
        session.commit()
        with pytest.raises(AssetOpError) as err:
            restore_asset(session, asset_id=asset_id, user=alice)
    assert err.value.code == "asset_exists"
    assert err.value.status == 409


def test_restore_survives_corrupt_created_at(client, auth_headers, session_factory):
    """快照里的 created_at 坏掉时恢复照样成功，且时间是"现在"而不是空值。"""
    import json

    asset_id = _upload(client, auth_headers)
    alice = _user(session_factory, "alice")
    with session_factory() as session:
        delete_asset(session, asset_id=asset_id, user=alice, confirm=True)

    snap = Path(storage.ASSET_DIR) / TRASH_DIRNAME / f"{asset_id}.json"
    data = json.loads(snap.read_text())
    data["created_at"] = "2026-13-45 99:99"  # 故意不合 ISO 格式
    snap.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    with session_factory() as session:
        restore_asset(session, asset_id=asset_id, user=alice)
    row = _asset_row(session_factory, asset_id)
    assert row is not None
    # 解析失败不能把恢复整体搞死，也不能留一个 None 进库（列默认接管）
    assert row.created_at is not None


# ---------------------------------------------------------------- HTTP 路由


def test_http_delete_requires_auth(client):
    res = client.post("/api/agent/asset/delete", json={"asset_id": str(uuid.uuid4()), "confirm": True})
    assert res.status_code in (401, 403)


def test_http_delete_without_confirm_returns_400(client, auth_headers):
    asset_id = _upload(client, auth_headers)
    res = client.post("/api/agent/asset/delete", headers=auth_headers, json={"asset_id": asset_id})
    assert res.status_code == 400
    # 本项目自定义 HTTPException 处理器会把 {"code","message"} 摊平到顶层
    assert res.json()["code"] == "confirm_required"


def test_http_delete_then_restore_round_trip(client, auth_headers, session_factory):
    """前端确认卡点「确认」→ 这条请求；点「撤销」→ restore。"""
    asset_id = _upload(client, auth_headers)
    res = client.post(
        "/api/agent/asset/delete",
        headers=auth_headers,
        json={"asset_id": asset_id, "confirm": True},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is True and body["restorable"] is True and body["file_trashed"] is True
    assert body["label"]

    res = client.post(
        "/api/agent/asset/restore", headers=auth_headers, json={"asset_id": asset_id}
    )
    assert res.status_code == 200, res.text
    assert res.json() == {"ok": True, "id": asset_id}
    assert _asset_row(session_factory, asset_id) is not None

    # 再恢复一次：没有快照了
    res = client.post(
        "/api/agent/asset/restore", headers=auth_headers, json={"asset_id": asset_id}
    )
    assert res.status_code == 404


def test_http_delete_in_use_returns_409(client, auth_headers):
    asset_id = _upload(client, auth_headers)
    project = client.post("/api/projects", headers=auth_headers, json={"name": "占用"}).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=auth_headers).json()
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        headers=auth_headers,
        json={
            "nodes": [
                {
                    "id": "n1",
                    "kind": "image",
                    "title": "t",
                    "x": 0,
                    "y": 0,
                    "params": {},
                    "asset_id": asset_id,
                }
            ],
            "edges": [],
            "groups": [],
            "viewport": {},
        },
    )
    res = client.post(
        "/api/agent/asset/delete",
        headers=auth_headers,
        json={"asset_id": asset_id, "confirm": True},
    )
    assert res.status_code == 409
    assert res.json()["code"] == "asset_in_use"


def test_http_delete_does_not_charge_credits(client, auth_headers):
    """删素材不调模型，所以不该扣费（这条路由不碰钱包）。"""
    before = client.get("/api/wallet/summary", headers=auth_headers)
    asset_id = _upload(client, auth_headers)
    res = client.post(
        "/api/agent/asset/delete", headers=auth_headers, json={"asset_id": asset_id, "confirm": True}
    )
    assert res.status_code == 200
    after = client.get("/api/wallet/summary", headers=auth_headers)
    if before.status_code == 200 and after.status_code == 200:
        assert before.json().get("credits") == after.json().get("credits")
