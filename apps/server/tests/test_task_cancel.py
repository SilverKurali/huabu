"""取消任务（用户发起）· 契约测试（红→绿）。

产品需求：用户可以取消"还没交给上游"的生成任务，预扣积分按真实记账全额退回。

覆盖：

1. ``pending/queued`` 取消 → 200，付费钱包全额退到 ``users.credits``，流水只有
   一笔 ``kind='consume'`` + 一笔 ``kind='refund'``；
2. ``running/claimed``、``running/submitting``（还没有 ``provider_task_id``）也可以取消；
   **并且** worker 拿着旧租约续租/写阶段必须被 ``Fenced`` 拒绝——这是"取消真的会
   中止执行链"的可执行证据，而不是靠读代码猜；
3. 已提交（有 ``provider_task_id``，或 ``phase`` 已到 submitted/finalizing）
   → 409 ``task_already_submitted``，一分钱不退；
4. 已终态 → 409 ``task_not_cancellable``；重复取消同样 409，**绝不二次退款**；
5. 不存在 / 别人的任务 → 404（不泄漏存在性）；
6. ``wallet='free'`` 的退款只回**原来的日期桶**，不会漏进当日可用额度；
7. 取消后该节点立刻可以再发起生成（不再被 ``task_in_progress`` 挡住）。

（"历史接口里原因可读"在 ``tests/test_task_history_cancel.py``：它验的是
``app/task_history.py`` 的文案白名单，属于独立的一步。）

全部用合成数据 + 内存库，不联网、不调上游、不扣真实钱。
"""

import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select

from app import task_queue, wallet as freewallet
from app.models import CanvasNode, Ledger, Model, Task, User
from app.security import create_token, hash_password

CANCEL_ERROR_CODE = "cancelled_by_user"
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 64


def _naive_future(seconds: int = 300) -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(seconds=seconds)


def _setup_node(client, headers, session_factory, *, model_id: str = "m1", rate: int = 15) -> str:
    """建模型 + 画布节点，把 alice 的付费余额设成 100。返回 canvas_id。"""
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


def _load(session_factory, task_id: str) -> Task:
    with session_factory() as s:
        return s.get(Task, uuid.UUID(str(task_id)))


def _alice_id(session_factory) -> uuid.UUID:
    with session_factory() as s:
        return s.query(User).filter(User.account == "alice").one().id


def _credits(session_factory, account: str = "alice") -> int:
    with session_factory() as s:
        return s.query(User).filter(User.account == account).one().credits


def _ledger_rows(session_factory, wallet: str = "paid") -> list[Ledger]:
    with session_factory() as s:
        return list(s.query(Ledger).filter(Ledger.wallet == wallet).all())


def _force_task(session_factory, task_id: str, **values) -> None:
    """把任务摆到指定状态（模拟 worker 已经领走 / 上游已经接受）。"""
    with session_factory() as s:
        task = s.get(Task, uuid.UUID(str(task_id)))
        for key, value in values.items():
            setattr(task, key, value)
        s.commit()


def _cancel(client, headers, task_id):
    return client.post(f"/api/tasks/{task_id}/cancel", headers=headers)


# --------------------------------------------------------------------------- #
# 1. pending / queued：可以取消，全额退款
# --------------------------------------------------------------------------- #


def test_cancel_pending_refunds_paid_wallet(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    r = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    task_id = r.json()["task_id"]
    assert _credits(session_factory) == 85  # 预扣 15

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "ok": True,
        "task_id": task_id,
        "status": "failed",
        "error_code": CANCEL_ERROR_CODE,
        "refunded": 15,
    }

    task = _load(session_factory, task_id)
    assert task.status == "failed"
    assert task.error_code == CANCEL_ERROR_CODE
    assert task.error_message == "已取消：本次未提交上游"
    assert task.finished_at is not None
    assert task.provider_task_id is None
    # 净扣记 0：与 worker 失败退款路径同一套记账（credit_cost 归零）
    assert task.credit_cost == 0

    assert _credits(session_factory) == 100
    paid = _ledger_rows(session_factory, "paid")
    assert sorted(row.kind for row in paid) == ["consume", "refund"]
    refund_row = [row for row in paid if row.kind == "refund"][0]
    assert refund_row.amount == 15
    assert refund_row.ref_type == "task"
    assert refund_row.ref_id == str(task_id)

    # 节点状态不再挂"排队中"
    with session_factory() as s:
        node = s.query(CanvasNode).filter(CanvasNode.id == "image-1").one()
        assert node.status == "failed"

    # 任务查询接口语义不变：还是那条 failed 任务，净扣 0
    detail = client.get(f"/api/tasks/{task_id}", headers=auth_headers).json()
    assert detail["status"] == "failed"
    assert detail["error_code"] == CANCEL_ERROR_CODE
    assert detail["credit_cost"] == 0


def test_cancel_frees_node_for_next_generate(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    first = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]

    # 取消前：同节点再发一条会被原子占位挡住
    blocked = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a dog"},
        headers=auth_headers,
    )
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "task_in_progress"

    assert _cancel(client, auth_headers, first).status_code == 200

    # 取消后：节点空闲，可以重新发起
    again = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a dog"},
        headers=auth_headers,
    )
    assert again.status_code == 200, again.text
    assert again.json()["credits_left"] == 85  # 100 - 15（上一笔已退回）


# --------------------------------------------------------------------------- #
# 2. running / claimed / submitting：可以取消，且 worker 的写入会被 fence 挡住
# --------------------------------------------------------------------------- #


def test_cancel_claimed_task_aborts_worker_writes(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]

    lease = task_queue.Lease(
        task_id=uuid.UUID(task_id), owner="worker-1", attempt=1, expires_at=_naive_future()
    )
    _force_task(
        session_factory,
        task_id,
        status="running",
        phase="claimed",
        attempt=1,
        lease_owner="worker-1",
        lease_expires_at=_naive_future(),
        started_at=datetime.now(timezone.utc).replace(tzinfo=None),
    )

    # 对照：取消之前，这个租约是能写的（否则下面的 Fenced 什么都证明不了）
    with session_factory() as s:
        task_queue.renew(s, lease)
        s.commit()

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 200, resp.text
    assert resp.json()["refunded"] == 15
    assert _credits(session_factory) == 100

    # 结论：status 不再等于 running，worker 的每一次副作用写入都被拒 → 执行链中止
    with session_factory() as s:
        with pytest.raises(task_queue.Fenced):
            task_queue.renew(s, lease)
        with pytest.raises(task_queue.Fenced):
            task_queue.set_phase(s, lease, task_queue.PHASE_SUBMITTING)
        with pytest.raises(task_queue.Fenced):
            task_queue.finish(
                s, lease, status=task_queue.STATUS_SUCCEEDED, values={"asset_id": None}
            )
        s.rollback()

    task = _load(session_factory, task_id)
    assert task.status == "failed"
    assert task.phase == "claimed"  # 阶段不虚构前进，状态已经说明一切
    assert task.lease_owner is None  # 租约被清掉，不会再被心跳续上


def test_cancel_submitting_task_without_provider_id(client, auth_headers, session_factory, monkeypatch):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    _force_task(
        session_factory,
        task_id,
        status="running",
        phase="submitting",
        attempt=2,
        lease_owner="worker-2",
        lease_expires_at=_naive_future(),
    )

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 200, resp.text
    assert resp.json()["refunded"] == 15
    assert _load(session_factory, task_id).status == "failed"
    assert _credits(session_factory) == 100


# --------------------------------------------------------------------------- #
# 3. 已交给上游 → 409，一分钱不退
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "phase,provider_task_id",
    [("submitted", "remote-1"), ("finalizing", "remote-1"), ("submitted", None)],
)
def test_cancel_submitted_task_conflicts_409(
    client, auth_headers, session_factory, monkeypatch, phase, provider_task_id
):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    _force_task(
        session_factory,
        task_id,
        status="running",
        phase=phase,
        provider_task_id=provider_task_id,
        lease_owner="worker-3",
        lease_expires_at=_naive_future(),
    )

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 409, resp.text
    assert resp.json() == {
        "code": "task_already_submitted",
        "message": "任务已提交给上游，无法取消；它会正常结算",
    }

    task = _load(session_factory, task_id)
    assert task.status == "running"
    assert task.error_code is None
    assert task.credit_cost == 15
    assert _credits(session_factory) == 85  # 没有退款
    assert sorted(row.kind for row in _ledger_rows(session_factory, "paid")) == ["consume"]


def test_cancel_phase_submitting_with_provider_id_conflicts_409(
    client, auth_headers, session_factory, monkeypatch
):
    """阶段还是 submitting、但远端 ID 已经落库：仍然按"已提交"处理。"""
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    _force_task(
        session_factory,
        task_id,
        status="running",
        phase="submitting",
        provider_task_id="remote-9",
        lease_owner="worker-4",
        lease_expires_at=_naive_future(),
    )

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 409
    assert resp.json()["code"] == "task_already_submitted"
    assert _credits(session_factory) == 85


# --------------------------------------------------------------------------- #
# 4. 已终态 / 重复取消 → 409，绝不二次退款
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("status", ["succeeded", "failed"])
def test_cancel_finished_task_conflicts_409(client, auth_headers, session_factory, monkeypatch, status):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]
    _force_task(session_factory, task_id, status=status, phase="finalizing", credit_cost=15)

    resp = _cancel(client, auth_headers, task_id)
    assert resp.status_code == 409
    assert resp.json() == {"code": "task_not_cancellable", "message": "任务已结束，无法取消"}
    assert _credits(session_factory) == 85
    assert sorted(row.kind for row in _ledger_rows(session_factory, "paid")) == ["consume"]


def test_cancel_twice_is_idempotent_and_never_double_refunds(
    client, auth_headers, session_factory, monkeypatch
):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]

    first = _cancel(client, auth_headers, task_id)
    assert first.status_code == 200
    assert first.json()["refunded"] == 15
    assert _credits(session_factory) == 100

    second = _cancel(client, auth_headers, task_id)
    assert second.status_code == 409
    assert second.json() == {"code": "task_not_cancellable", "message": "任务已结束，无法取消"}

    assert _credits(session_factory) == 100  # 没有第二次退款
    paid = _ledger_rows(session_factory, "paid")
    assert sorted(row.kind for row in paid) == ["consume", "refund"]
    assert len([row for row in paid if row.kind == "refund"]) == 1


# --------------------------------------------------------------------------- #
# 5. 不存在 / 别人的任务 → 404
# --------------------------------------------------------------------------- #


def test_cancel_unknown_task_is_404(client, auth_headers):
    resp = client.post(f"/api/tasks/{uuid.uuid4()}/cancel", headers=auth_headers)
    assert resp.status_code == 404
    assert resp.json() == {"code": "not_found", "message": "任务不存在"}


def test_cancel_other_users_task_is_404_and_changes_nothing(
    client, auth_headers, session_factory, monkeypatch
):
    _setup_node(client, auth_headers, session_factory)
    monkeypatch.setattr("app.routers.generate._dispatch", lambda task_id: None)
    task_id = client.post(
        "/api/nodes/image-1/generate",
        json={"model_id": "m1", "prompt": "a cat"},
        headers=auth_headers,
    ).json()["task_id"]

    with session_factory() as s:
        bob = User(
            id=uuid.uuid4(),
            account="bob",
            password_hash=hash_password("secret123"),
            role="user",
            credits=0,
        )
        s.add(bob)
        s.commit()
        bob_id = bob.id
    bob_headers = {"Authorization": f"Bearer {create_token(str(bob_id))}"}

    resp = _cancel(client, bob_headers, task_id)
    assert resp.status_code == 404  # 不是 403：不泄漏任务是否存在
    assert resp.json() == {"code": "not_found", "message": "任务不存在"}

    task = _load(session_factory, task_id)
    assert task.status == "pending"
    assert task.error_code is None
    assert _credits(session_factory) == 85
    assert sorted(row.kind for row in _ledger_rows(session_factory, "paid")) == ["consume"]


# --------------------------------------------------------------------------- #
# 6. free 钱包：退款只回原日期桶
# --------------------------------------------------------------------------- #


def test_cancel_free_task_refunds_original_bucket_only(client, auth_headers, session_factory):
    canvas_id = _setup_node(client, auth_headers, session_factory)
    alice_id = _alice_id(session_factory)
    bucket = "2026-01-02"  # 已经过去的日期桶
    task_id = uuid.uuid4()
    with session_factory() as s:
        s.add(
            Task(
                id=task_id,
                node_id="image-1",
                canvas_id=uuid.UUID(str(canvas_id)),
                user_id=alice_id,
                model_id="m1",
                provider="laozhang",
                params_json=json.dumps(
                    {
                        "prompt": "a cat",
                        "billing": {
                            "mode": "free_call",
                            "wallet": "free",
                            "bucket": bucket,
                            "prepaid": 2,
                        },
                    }
                ),
                status="pending",
                phase="queued",
                wallet="free",
                credit_cost=2,
            )
        )
        # 免费桶里本来有 3 分，任务预扣了 2 分 → 剩 1 分
        s.add(
            Ledger(
                user_id=alice_id,
                kind=freewallet.FREE_GRANT_KIND,
                amount=3,
                balance_after=3,
                ref_type="free_grant",
                ref_id=bucket,
                wallet=freewallet.WALLET_FREE,
                bucket=bucket,
            )
        )
        s.add(
            Ledger(
                user_id=alice_id,
                kind=freewallet.FREE_CONSUME_KIND,
                amount=-2,
                balance_after=1,
                ref_type="task",
                ref_id=str(task_id),
                wallet=freewallet.WALLET_FREE,
                bucket=bucket,
            )
        )
        s.commit()

    today = freewallet.active_day().isoformat() if freewallet.active_day() else None
    with session_factory() as s:
        before_today = freewallet.free_balance(s, alice_id, freewallet.active_day())

    resp = _cancel(client, auth_headers, str(task_id))
    assert resp.status_code == 200, resp.text
    assert resp.json()["refunded"] == 2

    with session_factory() as s:
        task = s.get(Task, task_id)
        assert task.status == "failed"
        assert task.wallet == "free"
        assert task.credit_cost == 0
        rows = [
            row
            for row in s.query(Ledger)
            .filter(Ledger.wallet == freewallet.WALLET_FREE)
            .all()
        ]
        refunds = [row for row in rows if row.kind == freewallet.FREE_REFUND_KIND]
        assert len(refunds) == 1
        assert refunds[0].amount == 2
        assert refunds[0].bucket == bucket  # 原路：回到那个日期桶
        assert refunds[0].ref_type == "task"
        assert refunds[0].ref_id == str(task_id)
        # 原桶余额回到 3
        from datetime import date as _date

        assert freewallet.free_balance(s, alice_id, _date.fromisoformat(bucket)) == 3
        # 当日可用额度**没有**被这笔退款抬高（过期桶不退成新额度）
        if today is not None:
            assert freewallet.free_balance(s, alice_id, freewallet.active_day()) == before_today
    # 付费钱包一分没动
    assert _credits(session_factory) == 100

