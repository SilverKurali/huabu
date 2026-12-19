"""工作台趋势端点：按小时聚合任务数 + 失败数。"""

from datetime import datetime, timedelta, timezone

import pytest

from app.models import Canvas, CanvasNode, Project, Task, User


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


def _seed_tasks(session_factory) -> None:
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
        s.add_all([
            Task(node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="gpt-x",
                 provider="p1", status="succeeded", credit_cost=10, wallet="paid",
                 created_at=now - timedelta(minutes=10)),
            Task(node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="gpt-x",
                 provider="p1", status="failed", credit_cost=2, wallet="paid",
                 created_at=now - timedelta(minutes=20)),
            # 上一小时的任务：验证按小时分桶而不是全压进一个桶
            Task(node_id="n1", canvas_id=canvas.id, user_id=user.id, model_id="gpt-x",
                 provider="p1", status="failed", credit_cost=2, wallet="paid",
                 created_at=now - timedelta(hours=2)),
        ])
        s.commit()


def test_trends_aggregates(client, admin_headers, session_factory):
    _seed_tasks(session_factory)
    r = client.get("/api/admin/trends", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    assert body["hours"] == 24
    points = body["points"]
    assert points
    assert sum(p["tasks"] for p in points) == 3
    assert sum(p["failed"] for p in points) == 2
    # 桶按时间升序，ts 是 ISO 格式
    assert all(p["ts"] for p in points)
    assert points == sorted(points, key=lambda p: p["ts"])


def test_trends_hours_param(client, admin_headers):
    assert client.get("/api/admin/trends?hours=48", headers=admin_headers).json()["hours"] == 48


def test_trends_non_admin_forbidden(client, auth_headers):
    assert client.get("/api/admin/trends", headers=auth_headers).status_code == 403


def test_trends_hours_bounds(client, admin_headers):
    assert client.get("/api/admin/trends?hours=0", headers=admin_headers).status_code == 422
    assert client.get("/api/admin/trends?hours=169", headers=admin_headers).status_code == 422
