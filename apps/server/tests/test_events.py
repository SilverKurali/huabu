"""活动 / 比赛：列表、详情、投稿、投稿列表。"""

from datetime import datetime, timedelta, timezone

import pytest

from app.models import Event, EventEntry, Project, User


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _mk_project(client, headers, name="我的项目"):
    return client.post("/api/projects", json={"name": name}, headers=headers).json()


def _seed_event(session_factory, name="AI 视频节", start_delta=-1, end_delta=1):
    with session_factory() as s:
        event = Event(
            name=name,
            description="比赛说明",
            start_at=_now() + timedelta(hours=start_delta),
            end_at=_now() + timedelta(hours=end_delta),
        )
        s.add(event)
        s.commit()
        return str(event.id)


def test_list_and_detail(auth_headers, client, session_factory):
    event_id = _seed_event(session_factory, "AI 视频节")
    r = client.get("/api/events", headers=auth_headers)
    assert r.status_code == 200
    items = r.json()
    assert any(i["id"] == event_id for i in items)
    item = next(i for i in items if i["id"] == event_id)
    assert item["status"] == "ongoing"
    assert item["entry_count"] == 0


def test_enter_and_entries(auth_headers, client, session_factory):
    event_id = _seed_event(session_factory)
    proj = _mk_project(client, auth_headers)

    r = client.post(
        f"/api/events/{event_id}/enter", json={"project_id": proj["id"]}, headers=auth_headers
    )
    assert r.status_code == 201
    assert r.json()["project_name"] == "我的项目"

    # 重复投稿 409
    assert client.post(
        f"/api/events/{event_id}/enter", json={"project_id": proj["id"]}, headers=auth_headers
    ).status_code == 409

    # 投稿列表
    entries = client.get(f"/api/events/{event_id}/entries", headers=auth_headers).json()
    assert len(entries) == 1
    assert entries[0]["project_name"] == "我的项目"


def test_enter_requires_own_project(auth_headers, client, session_factory):
    event_id = _seed_event(session_factory)
    proj = _mk_project(client, auth_headers)
    bob = _register(client, "bob")
    assert client.post(
        f"/api/events/{event_id}/enter", json={"project_id": proj["id"]}, headers=bob
    ).status_code == 403


def test_enter_ended_event(auth_headers, client, session_factory):
    event_id = _seed_event(session_factory, "已结束", start_delta=-3, end_delta=-1)
    proj = _mk_project(client, auth_headers)
    assert client.post(
        f"/api/events/{event_id}/enter", json={"project_id": proj["id"]}, headers=auth_headers
    ).status_code == 400


def test_event_not_found(auth_headers, client):
    import uuid
    assert client.get(f"/api/events/{uuid.uuid4()}", headers=auth_headers).status_code == 404
