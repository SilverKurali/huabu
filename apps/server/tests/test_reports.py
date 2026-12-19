"""举报：举报已分享作品、列表、处理。"""

import pytest

from app.models import User


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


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


def _share_project(client, headers, name="我的项目"):
    proj = client.post("/api/projects", json={"name": name}, headers=headers).json()
    token = client.post(f"/api/projects/{proj['id']}/share", headers=headers).json()["share_token"]
    return proj["id"], token


def test_report_and_resolve(auth_headers, admin_headers, client):
    proj_id, share_token = _share_project(client, auth_headers)

    r = client.post(
        "/api/reports",
        json={"target_type": "project", "target_id": proj_id, "reason": "内容不当"},
        headers=auth_headers,
    )
    assert r.status_code == 201
    report_id = r.json()["id"]
    assert r.json()["status"] == "pending"

    # 重复举报 409
    assert client.post(
        "/api/reports",
        json={"target_type": "project", "target_id": proj_id, "reason": "再举报"},
        headers=auth_headers,
    ).status_code == 409

    # 管理后台列表
    listed = client.get("/api/admin/reports", headers=admin_headers).json()
    assert listed["total"] == 1
    assert listed["items"][0]["id"] == report_id
    assert listed["items"][0]["share_token"] == share_token

    # 处理
    r2 = client.post(f"/api/admin/reports/{report_id}/resolve", headers=admin_headers)
    assert r2.status_code == 200
    assert r2.json()["status"] == "resolved"


def test_report_requires_shared_project(auth_headers, client):
    proj = client.post("/api/projects", json={"name": "未分享"}, headers=auth_headers).json()
    assert client.post(
        "/api/reports",
        json={"target_type": "project", "target_id": proj["id"], "reason": "x"},
        headers=auth_headers,
    ).status_code == 404


def test_report_requires_reason(auth_headers, client):
    proj_id, _ = _share_project(client, auth_headers)
    assert client.post(
        "/api/reports",
        json={"target_type": "project", "target_id": proj_id, "reason": "  "},
        headers=auth_headers,
    ).status_code == 422


def test_report_list_requires_admin(auth_headers, client):
    assert client.get("/api/admin/reports", headers=auth_headers).status_code == 403


@pytest.mark.parametrize("unavailable", ["share_closed", "project_deleted"])
def test_report_list_omits_share_token_when_content_is_unavailable(
    auth_headers, admin_headers, client, unavailable
):
    proj_id, _ = _share_project(client, auth_headers)
    created = client.post(
        "/api/reports",
        json={"target_type": "project", "target_id": proj_id, "reason": "内容不当"},
        headers=auth_headers,
    )
    assert created.status_code == 201

    suffix = "/share" if unavailable == "share_closed" else ""
    removed = client.delete(f"/api/projects/{proj_id}{suffix}", headers=auth_headers)
    assert removed.status_code == 204

    item = client.get("/api/admin/reports", headers=admin_headers).json()["items"][0]
    assert item["share_token"] is None
