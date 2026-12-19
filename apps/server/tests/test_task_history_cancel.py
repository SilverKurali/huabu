"""取消任务 · 任务历史可读性（`cancelled_by_user` 的安全中文文案）。

单独一个文件，因为它验的是**另一件事**：`app/task_history.py` 的文案白名单。
取消把任务写成 `failed` + `error_code='cancelled_by_user'`，而任务历史 API 的
`error_message` **不是**直接透出 `Task.error_message`（那是可能带上游原文的自由文本），
而是按 code 从 `SAFE_ERROR_MESSAGES` 翻。所以这条 code 没有白名单条目时，
用户只会看到"生成失败，请联系管理员并提供任务编号"——等于取消这件事实被吞掉。

本文件断言：

1. 取消过的任务在 `GET /api/tasks` 里 `error_code == 'cancelled_by_user'`；
2. `error_message` 是**专门的取消文案**，不是兜底文案；
3. 有退款才允许承诺退款：这条文案与"没退款的那两种 409"不会混淆——
   409 分支根本不写这个 error_code（见 `tests/test_task_cancel.py`）；
4. 状态集合仍然只有四个真实值，不引入虚构的 `cancelled`。
"""

import uuid

import pytest

from app.models import Model, User

CANCEL_ERROR_CODE = "cancelled_by_user"
#: 取消成功（**确实退过款**）才允许这么说。
CANCEL_TEXT = "已取消：本次未提交上游，预扣积分已原路退回"


def _setup_node(client, headers, session_factory, *, rate: int = 15) -> None:
    with session_factory() as s:
        s.add(
            Model(
                id="m1",
                provider="laozhang",
                display_name="M1",
                kind="image",
                credit_rate=rate,
            )
        )
        s.query(User).filter(User.account == "alice").one().credits = 100
        s.commit()

    project = client.post("/api/projects", json={"name": "P"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={
            "viewport": {"x": 0, "y": 0, "zoom": 1},
            "nodes": [
                {
                    "id": "image-1",
                    "kind": "image",
                    "title": "图片节点 1",
                    "x": 10,
                    "y": 20,
                    "status": "idle",
                    "params": {},
                }
            ],
            "edges": [],
        },
        headers=headers,
    )


def test_cancelled_code_has_its_own_safe_message():
    """白名单本身：有专门的取消文案，且不是兜底文案。"""
    from app.task_history import GENERIC_ERROR_MESSAGE, SAFE_ERROR_MESSAGES

    assert CANCEL_ERROR_CODE in SAFE_ERROR_MESSAGES
    assert SAFE_ERROR_MESSAGES[CANCEL_ERROR_CODE] == CANCEL_TEXT
    assert SAFE_ERROR_MESSAGES[CANCEL_ERROR_CODE] != GENERIC_ERROR_MESSAGE


def test_cancelled_reason_is_readable_in_history(client, auth_headers, session_factory, monkeypatch):
    """端到端：取消过的任务在历史里原因可读。"""
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]

    resp = client.post(f"/api/tasks/{task_id}/cancel", headers=auth_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()["refunded"] == 15  # 这条路径真的退过款

    page = client.get("/api/tasks", headers=auth_headers).json()
    item = [row for row in page["items"] if row["id"] == task_id][0]
    assert item["status"] == "failed"
    assert item["error_code"] == CANCEL_ERROR_CODE
    assert item["error_message"] == CANCEL_TEXT
    # 历史里的账本口径也自证退过款：净扣 0、有退款行
    charges = item["charges"]
    assert charges["has_records"] is True
    assert sum(entry["net"] for entry in charges["entries"]) == 0
    assert any(entry["refunded"] > 0 for entry in charges["entries"])


def test_task_detail_separates_task_message_from_safe_history_text(
    client, auth_headers, session_factory, monkeypatch
):
    """两条文案各司其职：任务行自己那条不承诺退款，历史白名单那条才承诺。"""
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    assert client.post(f"/api/tasks/{task_id}/cancel", headers=auth_headers).status_code == 200

    detail = client.get(f"/api/tasks/{task_id}", headers=auth_headers).json()
    assert detail["status"] == "failed"
    assert detail["error_code"] == CANCEL_ERROR_CODE
    assert detail["error_message"] == "已取消：本次未提交上游"
    assert "已退回" not in detail["error_message"]


def test_cancel_does_not_invent_a_status(client, auth_headers, session_factory, monkeypatch):
    """四态不变：任务历史只接受 pending/running/succeeded/failed。"""
    from app.task_history import STATUSES

    assert STATUSES == ("pending", "running", "succeeded", "failed")
    assert "cancelled" not in STATUSES

    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    assert client.post(f"/api/tasks/{task_id}/cancel", headers=auth_headers).status_code == 200

    # status 过滤参数只认四态：cancelled 会被当成非法参数 400，而不是悄悄返回空页
    bad = client.get("/api/tasks?status=cancelled", headers=auth_headers)
    assert bad.status_code == 400

    page = client.get("/api/tasks?status=failed", headers=auth_headers).json()
    assert [row["id"] for row in page["items"]] == [task_id]
    assert page["items"][0]["error_code"] == CANCEL_ERROR_CODE


def test_unknown_task_is_not_mistaken_for_cancelled(client, auth_headers):
    """404 路径不会被写成 cancelled_by_user（那条文案只属于真的退款路径）。"""
    resp = client.post(f"/api/tasks/{uuid.uuid4()}/cancel", headers=auth_headers)
    assert resp.status_code == 404
    from app.task_history import SAFE_ERROR_MESSAGES

    # 反向断言：白名单里没有为"没退款的取消"准备的条目
    assert "cancelled_unsubmitted" not in SAFE_ERROR_MESSAGES
    assert "cancel_unavailable" not in SAFE_ERROR_MESSAGES
