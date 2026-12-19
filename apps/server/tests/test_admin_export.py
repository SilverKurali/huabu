"""管理控制台 CSV 导出：任务 / 账本。"""

from datetime import datetime, timedelta, timezone

import pytest

from app.models import Canvas, CanvasNode, Ledger, Project, Task, User


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _seed(session_factory) -> None:
    with session_factory() as s:
        user = User(account="zoe", password_hash="x", role="user")
        s.add(user)
        s.flush()
        proj = Project(owner_id=user.id, name="p")
        s.add(proj)
        s.flush()
        canvas = Canvas(project_id=proj.id, name="c")
        s.add(canvas)
        s.flush()
        s.add(CanvasNode(id="n1", canvas_id=canvas.id, kind="text", title="n"))

        now = _utcnow()
        s.add(Task(
            node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="gpt-x",
            provider="p1", status="failed", credit_cost=10, wallet="paid",
            error_code="provider_error", error_message="上游 500", created_at=now,
        ))
        s.add(Ledger(
            user_id=user.id, kind="consume", amount=-10, balance_after=-10,
            ref_type="task", ref_id="t1", wallet="paid", note="测试流水", created_at=now,
        ))
        s.commit()


def test_export_tasks_csv(client, admin_headers, session_factory):
    _seed(session_factory)
    r = client.get("/api/admin/console/tasks/export", headers=admin_headers)
    assert r.status_code == 200
    assert "text/csv" in r.headers["content-type"]
    text = r.content.decode("utf-8")
    assert "用户" in text  # 表头
    assert "gpt-x" in text  # 数据行
    assert "provider_error" in text


def test_export_ledger_csv(client, admin_headers, session_factory):
    _seed(session_factory)
    r = client.get("/api/admin/console/ledger/export", headers=admin_headers)
    assert r.status_code == 200
    assert "text/csv" in r.headers["content-type"]
    text = r.content.decode("utf-8")
    assert "类型" in text  # 表头
    assert "consume" in text  # 数据行


def test_export_non_admin_forbidden(client, auth_headers):
    assert client.get("/api/admin/console/tasks/export", headers=auth_headers).status_code == 403
    assert client.get("/api/admin/console/ledger/export", headers=auth_headers).status_code == 403
