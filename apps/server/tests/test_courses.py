"""课程 / 学院：列表、详情。"""

import pytest

from app.models import Course


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _seed(session_factory):
    with session_factory() as s:
        s.add(Course(category="tutorial", title="如何做第一支短剧", description="入门", body="## 第一步\n..."))
        s.add(Course(category="masterclass", title="大师课：分镜节奏", description="进阶", body="## 节奏\n..."))
        s.commit()


def test_list_and_detail(client, session_factory):
    _seed(session_factory)
    items = client.get("/api/courses").json()
    assert len(items) == 2
    assert all("body" not in i for i in items)  # 列表不返回正文

    course = items[0]
    detail = client.get(f"/api/courses/{course['id']}").json()
    assert detail["body"]  # 详情返回正文
    assert detail["title"] == course["title"]


def test_category_filter(client, session_factory):
    _seed(session_factory)
    items = client.get("/api/courses?category=masterclass").json()
    assert len(items) == 1
    assert items[0]["category"] == "masterclass"


def test_invalid_category(client):
    assert client.get("/api/courses?category=bogus").status_code == 422


def test_course_not_found(client):
    import uuid
    assert client.get(f"/api/courses/{uuid.uuid4()}").status_code == 404
