"""案例发布（契约 ``docs/specs/2026-12-02-case-publish.md``）。

覆盖契约 §5 第 1 条列的每一件事：发布 / 覆盖回 pending / 标题长度 / 标签非法 /
封面素材非本人 / 流程太少 / 流程太大 / 占位提示词 / 撤回 / 他人撤回 404 /
审核通过后出现在 ``/api/cases`` / 驳回后不出现且作者能看到理由 / 重复审核 409 /
审计留痕 / 非管理员 403。

全部走 TestClient + 内存库，不调供应商、不读真实 ``.env``、不产生任何生成费用。
"""

import uuid

import pytest

from app import case_catalog
from app.admin_control_models import AdminActionAudit
from app.models import CaseSubmission, User

#: 与 ``apps/client/src/store/templates.ts`` 的 ``PLACEHOLDER_PROMPTS`` 同源。
#: 服务端没有那份常量（客户端源码不在服务端运行路径上），所以这里复制一个字面量
#: 来钉住"服务端确实认得这条占位语"。
TEMPLATE_PLACEHOLDER = "在这里写你要的画面（谁、在哪、做什么、什么光线）"

def _tag() -> str:
    """案例库里现有的一个标签（提交的标签必须来自这张表，不能自己造词）。"""
    return case_catalog.tag_labels()[0]


# --------------------------------------------------------------------------- #
# 夹具与工具
# --------------------------------------------------------------------------- #


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _make_admin(client, session_factory, account="root"):
    headers = _register(client, account)
    with session_factory() as s:
        user = s.query(User).filter(User.account == account).one()
        user.role = "admin"
        s.commit()
    return headers


@pytest.fixture()
def author(client):
    """发布者：一个项目 + 它的默认画布。"""
    headers = _register(client, "alice")
    project = client.post("/api/projects", json={"name": "短剧项目"}, headers=headers).json()
    state = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    return {
        "headers": headers,
        "project_id": project["id"],
        "canvas_id": state["canvas_id"],
    }


@pytest.fixture()
def admin(client, session_factory):
    return _make_admin(client, session_factory)


def _save_graph(client, headers, project_id, canvas_id, nodes, edges):
    """把节点/连线写进画布（版本号取当前值，避免 CAS 冲突）。"""
    state = client.get(f"/api/projects/{project_id}/canvas", headers=headers).json()
    response = client.put(
        f"/api/canvases/{canvas_id}",
        json={
            "viewport": {},
            "version": state["version"],
            "nodes": nodes,
            "edges": edges,
            "groups": [],
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text


def _node(node_id, kind, title="", prompt="", asset_id=None, x=0.0, y=0.0):
    """一个画布节点。

    ``x``/``y`` 不是可选的装饰：工作流按画布**阅读顺序** ``(y, x, id)`` 抽节点，
    真实画布上节点坐标互不相同，测试里也照这样摆，否则顺序会退化成按 id 排。
    """
    params = {}
    if prompt:
        params["prompt"] = prompt
    payload = {"id": node_id, "kind": kind, "title": title, "x": x, "y": y, "params": params}
    if asset_id:
        payload["asset_id"] = asset_id
    return payload


def _edge(edge_id, source, target):
    return {"id": edge_id, "source": source, "target": target}


def _chain(client, headers, project_id, canvas_id, first_prompt="一段真正写过的画面描述"):
    """3 个节点 / 2 条连线：文本 → 图片 → 视频。"""
    _save_graph(
        client,
        headers,
        project_id,
        canvas_id,
        [
            _node("text-1", "text", "画面描述", first_prompt, x=0),
            _node("image-1", "image", "出图", x=260),
            _node("video-1", "video", "首帧生视频", x=520),
        ],
        [_edge("e1", "text-1", "image-1"), _edge("e2", "image-1", "video-1")],
    )


def _publish(client, author, **overrides):
    body = {
        "project_id": author["project_id"],
        "canvas_id": author["canvas_id"],
        "title": "三幕短剧流水线",
        "description": "文本出图再让图动起来",
        "tags": [_tag()],
        "cover_asset_id": None,
    }
    body.update(overrides)
    return client.post(
        "/api/cases/submissions", json=body, headers=author["headers"]
    )


def _upload_image(client, headers):
    from io import BytesIO

    response = client.post(
        "/api/upload/image",
        files={"file": ("cover.png", BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 16), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


def _case_ids(client, headers, **params):
    response = client.get("/api/cases", params={"page_size": 48, **params}, headers=headers)
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()["items"]]


# --------------------------------------------------------------------------- #
# 用户侧：发布
# --------------------------------------------------------------------------- #


def test_publish_extracts_workflow(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])

    response = _publish(client, author)
    assert response.status_code == 201, response.text
    payload = response.json()
    assert payload["status"] == "pending"
    assert payload["node_count"] == 3
    assert payload["reject_reason"] == ""
    assert payload["title"] == "三幕短剧流水线"
    workflow = payload["workflow"]
    assert [node["kind"] for node in workflow["nodes"]] == ["text", "image", "video"]
    assert [node["title"] for node in workflow["nodes"]] == ["画面描述", "出图", "首帧生视频"]
    assert workflow["nodes"][0]["prompt"] == "一段真正写过的画面描述"
    assert workflow["edges"] == [[0, 1], [1, 2]]
    assert isinstance(workflow["note"], str)


def test_publish_twice_overwrites_and_returns_to_pending(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    first = _publish(client, author).json()

    approved = client.post(
        f"/api/admin/case-submissions/{first['id']}/approve", headers=admin
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"

    second = _publish(client, author, title="改了个名字")
    assert second.status_code == 201, second.text
    assert second.json()["id"] == first["id"]
    assert second.json()["status"] == "pending"
    assert second.json()["title"] == "改了个名字"
    assert second.json()["reject_reason"] == ""

    # 只有一行（同一画布覆盖，不是再来一条）
    mine = client.get("/api/cases/submissions/mine", headers=author["headers"]).json()
    assert len(mine["items"]) == 1
    # 回到 pending 就不该再出现在案例库里
    assert f"local:{first['id']}" not in _case_ids(client, author["headers"])


def test_publish_rejects_bad_title(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    for title in ("短", "长" * 65, ""):
        response = _publish(client, author, title=title)
        assert response.status_code == 422, title
        assert response.json()["code"] == "invalid_title"


def test_publish_rejects_bad_tags(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    tag = _tag()
    six = list(case_catalog.tag_labels()[:6])
    assert len(six) == 6
    for tags in ([], six, ["不存在的标签"], "短剧", [tag, 42]):
        response = _publish(client, author, tags=tags)
        assert response.status_code == 422, tags
        assert response.json()["code"] == "invalid_tags"


def test_publish_rejects_foreign_cover(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    other = _register(client, "mallory")
    foreign_asset = _upload_image(client, other)

    response = _publish(client, author, cover_asset_id=foreign_asset)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "invalid_cover"

    own_asset = _upload_image(client, author["headers"])
    ok = _publish(client, author, cover_asset_id=own_asset)
    assert ok.status_code == 201, ok.text


def test_publish_rejects_too_small_workflow(client, author):
    tag = _tag()
    # 单个节点
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [_node("text-1", "text", "画面描述", "真提示词")],
        [],
    )
    response = _publish(client, author, tags=[tag])
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "workflow_too_small"

    # 两个节点但没有连线
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [
            _node("text-1", "text", "画面描述", "真提示词", x=0),
            _node("image-1", "image", "出图", x=260),
        ],
        [],
    )
    response = _publish(client, author, tags=[tag])
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "workflow_too_small"


def test_publish_rejects_too_large_workflow(client, author):
    nodes = [_node(f"text-{index}", "text", f"第{index}段", "真提示词") for index in range(21)]
    edges = [_edge(f"e{index}", f"text-{index}", f"text-{index + 1}") for index in range(20)]
    _save_graph(
        client, author["headers"], author["project_id"], author["canvas_id"], nodes, edges
    )

    response = _publish(client, author)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "workflow_too_large"


def test_publish_rejects_placeholder_prompt(client, author):
    _chain(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        first_prompt=TEMPLATE_PLACEHOLDER,
    )
    response = _publish(client, author)
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "placeholder_prompt"
    assert "画面描述" in body["message"]


def test_publish_404_when_canvas_not_in_project(client, author):
    other = _register(client, "bob")
    other_project = client.post(
        "/api/projects", json={"name": "别人的项目"}, headers=other
    ).json()

    response = _publish(client, author, project_id=other_project["id"])
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


# --------------------------------------------------------------------------- #
# 用户侧：我的发布 / 撤回
# --------------------------------------------------------------------------- #


def test_mine_lists_status_and_reject_reason(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()
    client.post(
        f"/api/admin/case-submissions/{created['id']}/reject",
        json={"reason": "提示词太笼统，补一段具体画面再来"},
        headers=admin,
    )

    mine = client.get("/api/cases/submissions/mine", headers=author["headers"])
    assert mine.status_code == 200, mine.text
    items = mine.json()["items"]
    assert len(items) == 1
    assert items[0]["status"] == "rejected"
    assert items[0]["reject_reason"] == "提示词太笼统，补一段具体画面再来"


def test_withdraw_removes_submission(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()

    response = client.delete(
        f"/api/cases/submissions/{created['id']}", headers=author["headers"]
    )
    assert response.status_code == 204, response.text
    mine = client.get("/api/cases/submissions/mine", headers=author["headers"]).json()
    assert mine["items"] == []


def test_others_cannot_withdraw(client, author):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()
    other = _register(client, "bob")

    response = client.delete(f"/api/cases/submissions/{created['id']}", headers=other)
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


# --------------------------------------------------------------------------- #
# 运营侧：审核
# --------------------------------------------------------------------------- #


def test_admin_list_requires_admin(client, author):
    response = client.get("/api/admin/case-submissions", headers=author["headers"])
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "forbidden"


def test_admin_list_filters_by_status(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()

    pending = client.get(
        "/api/admin/case-submissions", params={"status": "pending"}, headers=admin
    )
    assert pending.status_code == 200, pending.text
    body = pending.json()
    assert [item["id"] for item in body["items"]] == [created["id"]]
    item = body["items"][0]
    # 账号三个别名都给（后台 admin api 的 CaseSubmissionRow 认 account/author，案例库认 author）
    assert item["account"] == item["author"] == "alice"
    assert item["node_count"] == 3
    assert item["workflow"]["edges"] == [[0, 1], [1, 2]]

    client.post(f"/api/admin/case-submissions/{created['id']}/approve", headers=admin)
    assert client.get(
        "/api/admin/case-submissions", params={"status": "pending"}, headers=admin
    ).json()["items"] == []
    assert len(
        client.get(
            "/api/admin/case-submissions", params={"status": "approved"}, headers=admin
        ).json()["items"]
    ) == 1


def test_approve_publishes_local_case(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()

    tags_before = {
        entry["label"]: entry["total"]
        for entry in client.get("/api/cases", headers=author["headers"]).json()["tags"]
    }

    approved = client.post(
        f"/api/admin/case-submissions/{created['id']}/approve", headers=admin
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"

    page = client.get("/api/cases", params={"page_size": 48}, headers=author["headers"])
    assert page.status_code == 200, page.text
    body = page.json()
    # 已通过的提交排在构建产物之前
    assert body["items"][0]["id"] == f"local:{created['id']}"
    local = body["items"][0]
    assert local["author"] == "alice"
    assert local["name"] == "三幕短剧流水线"
    assert local["description"] == "文本出图再让图动起来"
    assert local["tags"] == [_tag()]
    assert local["like_count"] == 0
    assert local["published_at"]
    assert local["workflow"]["edges"] == [[0, 1], [1, 2]]
    # 没有封面素材时至少是空串，不是 None
    assert isinstance(local["cover_url"], str)
    assert isinstance(local["final_output"], str)

    # 标签计数按合并后的集合重算
    tags_after = {
        entry["label"]: entry["total"] for entry in body["tags"]
    }
    chosen = _tag()
    assert tags_after[chosen] == tags_before[chosen] + 1


def test_rejected_case_is_not_published(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()

    rejected = client.post(
        f"/api/admin/case-submissions/{created['id']}/reject",
        json={"reason": "节点标题全是默认值"},
        headers=admin,
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["status"] == "rejected"
    assert rejected.json()["reject_reason"] == "节点标题全是默认值"

    assert f"local:{created['id']}" not in _case_ids(client, author["headers"])
    mine = client.get("/api/cases/submissions/mine", headers=author["headers"]).json()
    assert mine["items"][0]["reject_reason"] == "节点标题全是默认值"


def test_reject_requires_reason(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()

    response = client.post(
        f"/api/admin/case-submissions/{created['id']}/reject",
        json={"reason": "  "},
        headers=admin,
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "invalid_reason"

    too_long = client.post(
        f"/api/admin/case-submissions/{created['id']}/reject",
        json={"reason": "长" * 201},
        headers=admin,
    )
    assert too_long.status_code == 422, too_long.text
    assert too_long.json()["code"] == "invalid_reason"


def test_second_review_conflicts(client, author, admin):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()
    client.post(f"/api/admin/case-submissions/{created['id']}/approve", headers=admin)

    again = client.post(
        f"/api/admin/case-submissions/{created['id']}/approve", headers=admin
    )
    assert again.status_code == 409, again.text
    assert again.json()["code"] == "already_reviewed"

    rejected = client.post(
        f"/api/admin/case-submissions/{created['id']}/reject",
        json={"reason": "想改成驳回"},
        headers=admin,
    )
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["code"] == "already_reviewed"


def test_review_is_audited(client, author, admin, session_factory):
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()
    client.post(f"/api/admin/case-submissions/{created['id']}/approve", headers=admin)

    with session_factory() as s:
        rows = s.query(AdminActionAudit).filter(
            AdminActionAudit.action == "case.approve"
        ).all()
        assert len(rows) == 1
        row = rows[0]
        assert row.source == "manual"
        assert row.actor_account == "root"
        assert created["title"] in row.summary
        assert row.proposal_id is None

    second = _publish(client, author, title="再发一次")
    assert second.status_code == 201, second.text
    client.post(
        f"/api/admin/case-submissions/{second.json()['id']}/reject",
        json={"reason": "重复内容"},
        headers=admin,
    )
    with session_factory() as s:
        reject_rows = s.query(AdminActionAudit).filter(
            AdminActionAudit.action == "case.reject"
        ).all()
        assert len(reject_rows) == 1
        assert "重复内容" in reject_rows[0].summary


def test_submission_snapshot_survives_canvas_edit(client, author, admin):
    """发布的是快照：之后改画布不影响已上架的工作流。"""
    _chain(client, author["headers"], author["project_id"], author["canvas_id"])
    created = _publish(client, author).json()
    client.post(f"/api/admin/case-submissions/{created['id']}/approve", headers=admin)

    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [_node("text-1", "text", "完全换掉", "另一段提示词")],
        [],
    )
    page = client.get("/api/cases", params={"page_size": 48}, headers=author["headers"])
    local = page.json()["items"][0]
    assert local["id"] == f"local:{created['id']}"
    assert len(local["workflow"]["nodes"]) == 3

    canvas = client.get(
        f"/api/canvases/{author['canvas_id']}", headers=author["headers"]
    )
    assert canvas.status_code == 200
    assert [node["id"] for node in canvas.json()["nodes"]] == ["text-1"]


def test_workflow_ignores_unknown_kinds(client, author):
    """白名单外的节点不进工作流；连线按下标重排。"""
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [
            _node("text-1", "text", "画面描述", "真提示词", x=0),
            _node("unknown-1", "mystery", "神秘节点", "x", x=260),
            _node("image-1", "image", "出图", x=520),
        ],
        [_edge("e1", "text-1", "unknown-1"), _edge("e2", "text-1", "image-1")],
    )
    response = _publish(client, author)
    assert response.status_code == 201, response.text
    workflow = response.json()["workflow"]
    assert [node["kind"] for node in workflow["nodes"]] == ["text", "image"]
    assert workflow["edges"] == [[0, 1]]
    assert response.json()["node_count"] == 2


def test_title_falls_back_to_kind_label(client, author):
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [
            _node("text-1", "text", "", "真提示词", x=0),
            _node("image-1", "image", "", x=260),
        ],
        [_edge("e1", "text-1", "image-1")],
    )
    workflow = _publish(client, author).json()["workflow"]
    assert [node["title"] for node in workflow["nodes"]] == ["文本", "图片"]


def test_prompt_is_truncated(client, author):
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [
            _node("text-1", "text", "长提示词", "长" * 2100, x=0),
            _node("image-1", "image", "出图", x=260),
        ],
        [_edge("e1", "text-1", "image-1")],
    )
    workflow = _publish(client, author).json()["workflow"]
    assert len(workflow["nodes"][0]["prompt"]) == 2000


def test_cover_falls_back_to_first_image_product(client, author, session_factory):
    image_asset = _upload_image(client, author["headers"])
    _save_graph(
        client,
        author["headers"],
        author["project_id"],
        author["canvas_id"],
        [
            _node("text-1", "text", "画面描述", "真提示词", x=0),
            _node("image-1", "image", "出图", asset_id=image_asset, x=260),
        ],
        [_edge("e1", "text-1", "image-1")],
    )
    created = _publish(client, author).json()

    with session_factory() as s:
        row = s.get(CaseSubmission, uuid.UUID(created["id"]))
        assert str(row.cover_asset_id) == image_asset


def test_mine_requires_login(client):
    assert client.get("/api/cases/submissions/mine").status_code == 401
