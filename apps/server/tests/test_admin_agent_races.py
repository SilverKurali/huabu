"""确认执行的并发与陈旧状态回归。

为什么单独一个文件、而且用**文件库 + 两个独立 Session**：
共享的 ``conftest`` 用的是 ``StaticPool`` 内存库，全测试共用一个连接，
"两个会话各自持有陈旧对象"这种故障在那里根本复现不出来。
这里是服务层直测（不过 HTTP），因为要压的就是"两个 Session 对同一行的可见性"。

真实故障长这样：两个会话先后读到 pending，A 先确认成功并提交；
B 手里的 proposal 对象还是 pending，它做完冲突判定后把状态写成 superseded，
于是一次**已经成功落库的改价**在账面上变成"被冲突拒绝"。
"""

import json
import threading
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app.admin_actions import ProposalError, confirm_proposal, create_proposal
from app.admin_control_models import AdminActionAudit, AdminChangeProposal
from app.models import Base, Model, User


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "race.db"
    engine = create_engine(
        f"sqlite:///{path}",
        connect_args={"check_same_thread": False, "timeout": 15},
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return factory


@pytest.fixture()
def seed(db):
    with db() as s:
        admin = User(account="root", password_hash="x", role="admin", credits=0)
        s.add(admin)
        s.flush()
        model = Model(uid=uuid.uuid4(), id="gpt-x", provider="p1", display_name="GPT X",
                      kind="image", credit_rate=10, cost_unit="per_image",
                      free_credit_rate=1, enabled=True)
        s.add(model)
        s.flush()
        proposal = create_proposal(
            s,
            actor=admin,
            request_text="把 GPT X 改成 20",
            model_id="mock-text",
            tool_output={
                "reply": "改价",
                "tool": "model.update",
                "args": {"uid": str(model.uid), "fields": {"credit_rate": 20}},
            },
        )
        s.commit()
        return {
            "admin_id": admin.id,
            "model_uid": model.uid,
            "proposal_id": proposal.id,
            "token": proposal.confirm_token,
        }


def _state(db, seed):
    with db() as s:
        proposal = s.get(AdminChangeProposal, seed["proposal_id"])
        return {
            "status": proposal.status,
            "rate": s.get(Model, seed["model_uid"]).credit_rate,
            "audits": s.scalar(
                select(func.count())
                .select_from(AdminActionAudit)
                .where(AdminActionAudit.proposal_id == proposal.id)
            ),
        }


def test_stale_session_cannot_overwrite_committed_success(db, seed):
    """A 先确认成功；B 拿着陈旧的 pending 对象再确认 → 只能重放，不能改状态、不能覆盖。"""
    with db() as s1, db() as s2:
        actor1 = s1.get(User, seed["admin_id"])
        actor2 = s2.get(User, seed["admin_id"])
        # 两边都先把提案读进各自的 identity map，模拟"两个后台标签页同时打开"
        stale = s2.get(AdminChangeProposal, seed["proposal_id"])
        assert stale.status == "pending"

        first = confirm_proposal(
            s1, actor=actor1, proposal_id=seed["proposal_id"], confirm_token=seed["token"]
        )
        assert first["replayed"] is False
        assert first["status"] == "executed"

        second = confirm_proposal(
            s2, actor=actor2, proposal_id=seed["proposal_id"], confirm_token=seed["token"]
        )
        assert second["status"] == "executed"
        assert second["replayed"] is True
        assert second["executed_at"] == first["executed_at"]

    state = _state(db, seed)
    assert state["status"] == "executed"     # 绝不能被后到的会话改成 superseded
    assert state["rate"] == 20
    assert state["audits"] == 1


def test_two_stale_sessions_racing_keep_success(db, seed):
    """两个会话都先读到 pending，再依次确认：第一次成功，第二次重放。"""
    s1, s2 = db(), db()
    try:
        a1, a2 = s1.get(User, seed["admin_id"]), s2.get(User, seed["admin_id"])
        s1.get(AdminChangeProposal, seed["proposal_id"])
        s2.get(AdminChangeProposal, seed["proposal_id"])   # 都把 pending 拉进内存

        confirm_proposal(s1, actor=a1, proposal_id=seed["proposal_id"],
                         confirm_token=seed["token"])
        replay = confirm_proposal(s2, actor=a2, proposal_id=seed["proposal_id"],
                                  confirm_token=seed["token"])
        assert replay["replayed"] is True
    finally:
        s1.close()
        s2.close()

    state = _state(db, seed)
    assert (state["status"], state["rate"], state["audits"]) == ("executed", 20, 1)


def test_real_concurrent_duplicate_confirm_executes_once(db, seed):
    """真并发：两个线程同时确认，只允许一次写入、一条审计。"""
    results: list[dict | str] = []
    barrier = threading.Barrier(2)

    def worker() -> None:
        with db() as s:
            actor = s.get(User, seed["admin_id"])
            barrier.wait(timeout=10)
            try:
                out = confirm_proposal(
                    s, actor=actor, proposal_id=seed["proposal_id"],
                    confirm_token=seed["token"],
                )
                results.append(out)
            except ProposalError as exc:
                results.append(exc.code)

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert all(not t.is_alive() for t in threads), "确认调用超时（可能死锁）"

    executed = [r for r in results if isinstance(r, dict) and r.get("replayed") is False]
    assert len(executed) == 1, f"必须恰好执行一次，实际 {results}"

    state = _state(db, seed)
    assert state["rate"] == 20
    assert state["status"] == "executed"
    assert state["audits"] == 1


def test_expiry_does_not_overwrite_committed_success(db, seed):
    """提案已执行，即使过期时间早于现在，也不能被标成 expired。"""
    with db() as s:
        actor = s.get(User, seed["admin_id"])
        confirm_proposal(s, actor=actor, proposal_id=seed["proposal_id"],
                         confirm_token=seed["token"])

    with db() as s:
        row = s.get(AdminChangeProposal, seed["proposal_id"])
        row.expires_at = _utcnow() - timedelta(hours=1)
        s.commit()

    with db() as s:
        actor = s.get(User, seed["admin_id"])
        out = confirm_proposal(s, actor=actor, proposal_id=seed["proposal_id"],
                               confirm_token=seed["token"])
        assert out["replayed"] is True

    assert _state(db, seed)["status"] == "executed"


def test_conflict_settles_only_pending(db, seed):
    """冲突标记也是条件式的：并发下不能把别人的成功改写成 superseded。"""
    with db() as s:
        s.get(Model, seed["model_uid"]).credit_rate = 77   # 别人先改了价
        s.commit()

    with db() as s:
        actor = s.get(User, seed["admin_id"])
        with pytest.raises(ProposalError) as exc:
            confirm_proposal(s, actor=actor, proposal_id=seed["proposal_id"],
                             confirm_token=seed["token"])
        assert exc.value.code == "change_conflict"

    state = _state(db, seed)
    assert state["status"] == "superseded"
    assert state["rate"] == 77       # 新值不被覆盖
    assert state["audits"] == 0


def test_wrong_actor_does_not_settle(db, seed):
    with db() as s:
        other = User(account="root2", password_hash="x", role="admin", credits=0)
        s.add(other)
        s.commit()
        other_id = other.id

    with db() as s:
        actor = s.get(User, other_id)
        with pytest.raises(ProposalError) as exc:
            confirm_proposal(s, actor=actor, proposal_id=seed["proposal_id"],
                             confirm_token=seed["token"])
        assert exc.value.status_code == 404

    state = _state(db, seed)
    assert state["status"] == "pending"   # 别人的尝试不该消耗掉提案
    assert state["rate"] == 10
