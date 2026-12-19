"""审计 6-6 ~ 6-8 覆盖缺口回归测试。

覆盖：
- 6-6：GET /api/app-config 公开读取默认配置与管理员修改后的同步更新
- 6-7：GET /api/admin/platform-templates 鉴权（401/403）与列表字段契约
- 6-8：4 条路径参数路由的 404 / 400 / 422 / 越权边界：
  - POST /api/nodes/{node_id}/operate
  - GET /api/admin/ledger/health/{rule}
  - PUT /api/admin/models/{model_id} & DELETE /api/admin/models/{model_id}
  - DELETE /api/voices/favorites/{voice_id}
"""

import uuid

import pytest

from app.models import Model, User


@pytest.fixture()
def admin_headers(client, session_factory):
    """创建并登录管理员账号并返回鉴权头。"""
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _register_and_login(client, account: str, password: str = "secret123") -> dict[str, str]:
    reg = client.post("/api/auth/register", json={"account": account, "password": password})
    assert reg.status_code in (200, 201)
    token = client.post(
        "/api/auth/login", json={"account": account, "password": password}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _create_canvas_with_nodes(client, headers, nodes: list[dict]) -> str:
    project = client.post("/api/projects", json={"name": "测试项目"}, headers=headers).json()
    canvas = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    res = client.put(
        f"/api/canvases/{canvas['canvas_id']}",
        json={"viewport": {"x": 0, "y": 0, "zoom": 1}, "nodes": nodes, "edges": []},
        headers=headers,
    )
    assert res.status_code == 200
    return canvas["canvas_id"]


# --------------------------------------------------------------------------- #
# 6-6 GET /api/app-config
# --------------------------------------------------------------------------- #


def test_app_config_public_defaults(client):
    """无需鉴权即可读取 /api/app-config，且默认字段与语义正确。"""
    r = client.get("/api/app-config")
    assert r.status_code == 200
    body = r.json()
    assert body["feature_video"] is False
    assert body["feature_recharge"] is True
    assert body["client_notice"] == ""
    assert body["desktop_update_url"] == ""


def test_app_config_reflects_admin_updates(client, admin_headers):
    """管理员修改配置后，GET /api/app-config 立即读到更新后的值。"""
    put_res = client.put(
        "/api/admin/settings",
        json={
            "feature_video": True,
            "feature_recharge": False,
            "client_notice": "系统维护公告",
        },
        headers=admin_headers,
    )
    assert put_res.status_code == 200

    r = client.get("/api/app-config")
    assert r.status_code == 200
    assert r.json() == {
        "feature_video": True,
        "feature_recharge": False,
        "client_notice": "系统维护公告",
        "desktop_update_url": "",
    }


# --------------------------------------------------------------------------- #
# 6-7 GET /api/admin/platform-templates
# --------------------------------------------------------------------------- #


def test_platform_templates_auth_and_contract(client, auth_headers, admin_headers):
    """platform-templates：无 token 401、普通用户 403、管理员 200 且结构完整。"""
    assert client.get("/api/admin/platform-templates").status_code == 401
    assert (
        client.get("/api/admin/platform-templates", headers=auth_headers).status_code == 403
    )

    r = client.get("/api/admin/platform-templates", headers=admin_headers)
    assert r.status_code == 200
    items = r.json()
    assert isinstance(items, list)
    assert len(items) > 0
    for item in items:
        assert {"id", "name", "base_url", "adapter"} <= item.keys()
        assert item["id"]
        assert item["name"]
        assert item["base_url"]
        assert item["adapter"]


# --------------------------------------------------------------------------- #
# 6-8 路径参数路由边界：POST /api/nodes/{node_id}/operate
# --------------------------------------------------------------------------- #


def test_operate_missing_node_returns_404(client, auth_headers):
    r = client.post(
        "/api/nodes/nonexistent-node/operate",
        json={"operation": "upscale", "source_node_id": "image-1"},
        headers=auth_headers,
    )
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"


def test_operate_non_image_target_returns_unsupported_input(client, auth_headers):
    _create_canvas_with_nodes(
        client,
        auth_headers,
        nodes=[
            {
                "id": "text-1",
                "kind": "text",
                "title": "文本节点",
                "x": 0,
                "y": 0,
                "status": "idle",
                "params": {},
            },
            {
                "id": "image-src",
                "kind": "image",
                "title": "图片源节点",
                "x": 200,
                "y": 0,
                "status": "idle",
                "params": {},
            },
        ],
    )
    r = client.post(
        "/api/nodes/text-1/operate",
        json={"operation": "upscale", "source_node_id": "image-src"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "unsupported_input"


def test_operate_unknown_operator_returns_400(client, auth_headers):
    _create_canvas_with_nodes(
        client,
        auth_headers,
        nodes=[
            {
                "id": "image-target",
                "kind": "image",
                "title": "目标图片节点",
                "x": 0,
                "y": 0,
                "status": "idle",
                "params": {},
            }
        ],
    )
    r = client.post(
        "/api/nodes/image-target/operate",
        json={"operation": "nonexistent_op", "source_node_id": "image-target"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "unknown_operator"


def test_operate_missing_source_node_returns_no_source(client, auth_headers):
    _create_canvas_with_nodes(
        client,
        auth_headers,
        nodes=[
            {
                "id": "image-target",
                "kind": "image",
                "title": "目标图片节点",
                "x": 0,
                "y": 0,
                "status": "idle",
                "params": {},
            }
        ],
    )
    r = client.post(
        "/api/nodes/image-target/operate",
        json={"operation": "upscale", "source_node_id": "missing-source-node"},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "no_source"


# --------------------------------------------------------------------------- #
# 6-8 路径参数路由边界：GET /api/admin/ledger/health/{rule}
# --------------------------------------------------------------------------- #


def test_ledger_health_rule_unknown_and_forbidden(client, auth_headers, admin_headers):
    r_user = client.get("/api/admin/ledger/health/balance_gap", headers=auth_headers)
    assert r_user.status_code == 403

    r_missing = client.get(
        "/api/admin/ledger/health/nonexistent_rule", headers=admin_headers
    )
    assert r_missing.status_code == 404
    assert r_missing.json()["code"] == "unknown_rule"


# --------------------------------------------------------------------------- #
# 6-8 路径参数路由边界：PUT / DELETE /api/admin/models/{model_id}
# --------------------------------------------------------------------------- #


def test_admin_model_missing_returns_404(client, admin_headers):
    missing_id = str(uuid.uuid4())
    r_put = client.put(
        f"/api/admin/models/{missing_id}",
        json={"credit_rate": 20},
        headers=admin_headers,
    )
    assert r_put.status_code == 404
    assert r_put.json()["code"] == "not_found"

    r_del = client.delete(f"/api/admin/models/{missing_id}", headers=admin_headers)
    assert r_del.status_code == 404
    assert r_del.json()["code"] == "not_found"


def test_admin_model_put_invalid_unit_and_negative_credit_rate(
    client, admin_headers, session_factory
):
    with session_factory() as s:
        model = Model(
            id="test-image-model",
            provider="laozhang",
            display_name="Test Image Model",
            kind="image",
            credit_rate=15,
        )
        s.add(model)
        s.commit()
        model_uid = str(model.uid)

    r_unit = client.put(
        f"/api/admin/models/{model_uid}",
        json={"cost_unit": "invalid_unit_xyz"},
        headers=admin_headers,
    )
    assert r_unit.status_code == 400
    assert r_unit.json()["code"] == "invalid_unit"

    r_neg = client.put(
        f"/api/admin/models/{model_uid}",
        json={"credit_rate": -5},
        headers=admin_headers,
    )
    assert r_neg.status_code == 422


# --------------------------------------------------------------------------- #
# 6-8 路径参数路由边界：DELETE /api/voices/favorites/{voice_id}
# --------------------------------------------------------------------------- #


def test_unfavorite_voice_not_found_and_cross_user_isolation(client, auth_headers):
    r_missing = client.delete("/api/voices/favorites/voice-not-saved", headers=auth_headers)
    assert r_missing.status_code == 404
    assert r_missing.json()["code"] == "not_found"

    r_fav = client.post(
        "/api/voices/favorites",
        json={"voice_id": "voice-alice-1", "voice_label": "清澈女声"},
        headers=auth_headers,
    )
    assert r_fav.status_code == 201

    bob_headers = _register_and_login(client, "bob")
    r_cross = client.delete("/api/voices/favorites/voice-alice-1", headers=bob_headers)
    assert r_cross.status_code == 404
    assert r_cross.json()["code"] == "not_found"

    r_list = client.get("/api/voices/favorites", headers=auth_headers)
    assert r_list.status_code == 200
    assert [item["voice_id"] for item in r_list.json()] == ["voice-alice-1"]
