"""运营替用户取消任务（审计 4-5）· 契约测试。

背景：用户侧的 ``POST /api/tasks/{id}/cancel`` 只认自己的任务；运营在任务日志里
看到某个用户卡在排队的任务时毫无办法。新增 ``POST /api/admin/tasks/{id}/cancel``。

必须钉住的四件事：

1. 运营能取消**别人**的排队任务，且退款走的是与用户自助取消完全同一份代码
   （paid 回付费钱包、账本只有 consume + refund 两行、``credit_cost`` 归零）；
2. 非 admin 一律 403（不能拿运营接口当"取消任意人任务"的后门）；
3. 已交给上游 409 ``task_already_submitted``、已终态 409 ``task_not_cancellable``，
   两者都**一分钱不退**；
4. 每次成功取消写一条人工审计（``admin_action_audits``，``source="manual"``）。

全部合成数据 + 内存库，不联网、不调上游、不扣真实钱。
"""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select

from app.admin_control_models import AdminActionAudit
from app.models import Ledger, Model, Task, User

CANCEL_ERROR_CODE = "cancelled_by_user"


def _make_admin(client, session_factory, account="root"):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == account).one()
        u.role = "admin"
        u.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def admin_headers(client, session_factory):
    return _make_admin(client, session_factory)


def _setup_node(client, headers, session_factory, *, model_id="m1", rate=15) -> str:
    with session_factory() as s:
        s.add(
            Model(
                id=model_id,
                provider="laozhang",
                display_name=model_id.upper(),
                kind="image",
                credit_rate=rate,
            )
        )
        s.query(User).filter(User.account == "alice").one().credits = 100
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


def _start_task(client, headers, monkeypatch, model_id="m1") -> str:
    """造一条排队中的任务（不让它真的执行）。返回 task_id。"""
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": model_id, "prompt": "a cat"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    return r.json()["task_id"]


def _credits(session_factory, account="alice") -> int:
    with session_factory() as s:
        return s.query(User).filter(User.account == account).one().credits


def _force_task(session_factory, task_id, **values):
    with session_factory() as s:
        task = s.get(Task, uuid.UUID(str(task_id)))
        for key, value in values.items():
            setattr(task, key, value)
        s.commit()


def _cancel(client, headers, task_id):
    return client.post(f"/api/admin/tasks/{task_id}/cancel", headers=headers)


# --------------------------------------------------------------------------- #
# 1. 运营取消别人的排队任务：全额退还、账本与用户自助取消同款
# --------------------------------------------------------------------------- #


def test_admin_cancels_other_users_queued_task_and_refunds(
    client, auth_headers, admin_headers, session_factory, monkeypatch
):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)
    assert _credits(session_factory) == 85  # 预扣 15

    resp = _cancel(client, admin_headers, task_id)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["task_id"] == task_id
    assert body["account"] == "alice"
    assert body["status"] == "failed"
    assert body["error_code"] == CANCEL_ERROR_CODE
    assert body["refunded"] == 15

    with session_factory() as s:
        task = s.get(Task, uuid.UUID(task_id))
        assert task.status == "failed"
        assert task.error_code == CANCEL_ERROR_CODE
        assert task.credit_cost == 0
        assert task.finished_at is not None

    # 钱真的回到了用户身上，且记账与用户自助取消一致
    assert _credits(session_factory) == 100
    with session_factory() as s:
        rows = list(s.query(Ledger).filter(Ledger.wallet == "paid").all())
        assert sorted(row.kind for row in rows) == ["consume", "refund"]

    # 人工审计留痕
    with session_factory() as s:
        audits = list(
            s.scalars(select(AdminActionAudit).where(AdminActionAudit.action == "task.cancel"))
        )
        assert len(audits) == 1
        assert audits[0].source == "manual"
        assert audits[0].actor_account == "root"
        assert task_id in audits[0].summary


# --------------------------------------------------------------------------- #
# 2. 权限
# --------------------------------------------------------------------------- #


def test_non_admin_cannot_cancel_others_task(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 403, resp.text
    assert resp.json()["code"] == "forbidden"

    # 一条都没动：任务还在排队，钱还是预扣后的数
    with session_factory() as s:
        assert s.get(Task, uuid.UUID(task_id)).status == "pending"
    assert _credits(session_factory) == 85


def test_requires_login(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)
    assert _cancel(client, {}, task_id).status_code == 401


# --------------------------------------------------------------------------- #
# 3. 找不到就是 404（运营看得见全量任务，不存在只可能是 id 不对）
# --------------------------------------------------------------------------- #


def test_unknown_and_malformed_id_are_404(client, admin_headers):
    assert _cancel(client, admin_headers, uuid.uuid4().hex).status_code == 404
    r = _cancel(client, admin_headers, "not-a-uuid")
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"


# --------------------------------------------------------------------------- #
# 4. 已交给上游 / 已终态：409，一分钱不退
# --------------------------------------------------------------------------- #


def test_already_submitted_is_409_without_refund(
    client, auth_headers, admin_headers, session_factory, monkeypatch
):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)
    _force_task(
        session_factory,
        task_id,
        status="running",
        phase="submitted",
        provider_task_id="up-1",
    )

    resp = _cancel(client, admin_headers, task_id)
    assert resp.status_code == 409, resp.text
    assert resp.json()["code"] == "task_already_submitted"

    assert _credits(session_factory) == 85  # 不退
    with session_factory() as s:
        assert s.get(Task, uuid.UUID(task_id)).status == "running"
        assert s.query(AdminActionAudit).filter_by(action="task.cancel").count() == 0


def test_terminal_task_is_409(client, auth_headers, admin_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)
    _force_task(
        session_factory,
        task_id,
        status="succeeded",
        phase="finalizing",
        finished_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(seconds=5),
    )

    resp = _cancel(client, admin_headers, task_id)
    assert resp.status_code == 409, resp.text
    assert resp.json()["code"] == "task_not_cancellable"


# --------------------------------------------------------------------------- #
# 5. 连点两次：第二次 409，绝不二次退款
# --------------------------------------------------------------------------- #


def test_double_cancel_refunds_once(
    client, auth_headers, admin_headers, session_factory, monkeypatch
):
    _setup_node(client, auth_headers, session_factory)
    task_id = _start_task(client, auth_headers, monkeypatch)

    assert _cancel(client, admin_headers, task_id).status_code == 200
    second = _cancel(client, admin_headers, task_id)
    assert second.status_code == 409, second.text
    assert second.json()["code"] == "task_not_cancellable"

    assert _credits(session_factory) == 100  # 只退了一次
    with session_factory() as s:
        refunds = [row for row in s.query(Ledger).all() if row.kind == "refund"]
        assert len(refunds) == 1
