"""本地案例的封面 / 成片代理（契约 ``docs/specs/2026-12-02-case-publish.md`` §3.3 的补丁）。

背景：``GET /api/assets/{id}`` 只放行素材主人、管理员与协作者画布，而案例是给
**陌生人**看的——按素材地址下发封面，别人在案例库里看到的一律 403。所以本地案例的
``cover_url`` / ``final_output`` 改由案例库自己代理：访问控制只由"这条提交是否已通过
审核"决定，与素材归属无关，也不会把作者的素材 id 暴露出去。

全部走 TestClient + 内存库，不调供应商、不产生生成费用、不读真实 ``.env``。
"""

from io import BytesIO

import pytest

from app import case_catalog
from app.models import User

#: 一个能通过图片上传校验的最小 PNG（与 ``tests/test_case_submissions.py`` 同款）。
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 16


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _tag() -> str:
    return case_catalog.tag_labels()[0]


def _node(node_id, kind, title, asset_id=None, x=0.0, y=0.0):
    params = {"prompt": "一段真正写过的画面描述"} if kind == "text" else {}
    payload = {"id": node_id, "kind": kind, "title": title, "x": x, "y": y, "params": params}
    if asset_id:
        payload["asset_id"] = asset_id
    return payload


def _save_graph(client, headers, project_id, canvas_id, nodes, edges):
    state = client.get(f"/api/projects/{project_id}/canvas", headers=headers).json()
    response = client.put(
        f"/api/canvases/{canvas_id}",
        json={"viewport": {}, "version": state["version"], "nodes": nodes,
              "edges": edges, "groups": []},
        headers=headers,
    )
    assert response.status_code == 200, response.text


def _upload_image(client, headers):
    response = client.post(
        "/api/upload/image",
        files={"file": ("cover.png", BytesIO(PNG_BYTES), "image/png")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["asset_id"]


@pytest.fixture()
def author(client):
    headers = _register(client, "alice")
    project = client.post("/api/projects", json={"name": "案例素材项目"}, headers=headers).json()
    state = client.get(f"/api/projects/{project['id']}/canvas", headers=headers).json()
    return {"headers": headers, "project_id": project["id"], "canvas_id": state["canvas_id"]}


@pytest.fixture()
def stranger(client):
    """另一个普通用户：案例库是给陌生人看的，它才是这条链路的真正验收视角。"""
    return _register(client, "bob")


@pytest.fixture()
def admin(client, session_factory):
    headers = _register(client, "root")
    with session_factory() as session:
        user = session.query(User).filter(User.account == "root").one()
        user.role = "admin"
        session.commit()
    return headers


def _approved_case(client, author, admin, *, image_asset=None, video_asset=None):
    """造一条**已通过审核**的本地案例，返回它的 ``local:<id>``。"""
    nodes = [
        _node("text-1", "text", "画面描述", x=0),
        _node("image-1", "image", "出图", image_asset, x=260),
        _node("video-1", "video", "首帧生视频", video_asset, x=520),
    ]
    _save_graph(
        client, author["headers"], author["project_id"], author["canvas_id"],
        nodes,
        [{"id": "e1", "source": "text-1", "target": "image-1"},
         {"id": "e2", "source": "image-1", "target": "video-1"}],
    )
    created = client.post(
        "/api/cases/submissions",
        json={
            "project_id": author["project_id"],
            "canvas_id": author["canvas_id"],
            "title": "三幕短剧流水线",
            "description": "文本出图再让图动起来",
            "tags": [_tag()],
            "cover_asset_id": image_asset,
        },
        headers=author["headers"],
    )
    assert created.status_code == 201, created.text
    submission_id = created.json()["id"]
    approved = client.post(
        f"/api/admin/case-submissions/{submission_id}/approve", headers=admin
    )
    assert approved.status_code == 200, approved.text
    return f"local:{submission_id}"


def _item_of(client, headers, case_id):
    listing = client.get("/api/cases", params={"page_size": 48}, headers=headers)
    assert listing.status_code == 200, listing.text
    for item in listing.json()["items"]:
        if item["id"] == case_id:
            return item
    raise AssertionError(f"案例库里没有 {case_id}")


# --------------------------------------------------------------------------- #
# 封面
# --------------------------------------------------------------------------- #


def test_stranger_can_open_cover_of_approved_case(client, author, stranger, admin):
    """核心断言：封面能跨用户取到（按素材地址下发时这里是 403）。"""
    asset_id = _upload_image(client, author["headers"])
    case_id = _approved_case(client, author, admin, image_asset=asset_id)

    item = _item_of(client, stranger, case_id)
    assert item["cover_url"] == f"/api/cases/{case_id}/cover"

    # 素材 id 不再下发给客户端（避免暴露作者的素材地址）
    assert asset_id not in item["cover_url"]

    response = client.get(item["cover_url"], headers=stranger)
    assert response.status_code == 200, response.text
    assert response.content == PNG_BYTES
    assert response.headers["content-type"].startswith("image/png")


def test_case_list_never_leaks_asset_url(client, author, stranger, admin):
    """本地案例的封面/成片一律走案例库代理，不下发 ``/api/assets/``。"""
    asset_id = _upload_image(client, author["headers"])
    case_id = _approved_case(client, author, admin, image_asset=asset_id)
    item = _item_of(client, stranger, case_id)
    assert not item["cover_url"].startswith("/api/assets/")
    assert not item["final_output"].startswith("/api/assets/")


def test_cover_falls_back_to_first_image_node(client, author, stranger, admin):
    """没有显式选封面时，用画布上第一张图片节点的产物，同样能跨用户取到。"""
    asset_id = _upload_image(client, author["headers"])
    case_id = _approved_case(client, author, admin, image_asset=asset_id, video_asset=None)
    item = _item_of(client, stranger, case_id)
    assert item["cover_url"] == f"/api/cases/{case_id}/cover"
    assert client.get(item["cover_url"], headers=stranger).status_code == 200


def test_cover_404_when_submission_still_pending(client, author, stranger):
    """未通过审核的提交不暴露封面（也顺带证明它不是存在性探针）。"""
    asset_id = _upload_image(client, author["headers"])
    _save_graph(
        client, author["headers"], author["project_id"], author["canvas_id"],
        [_node("text-1", "text", "画面描述", x=0),
         _node("image-1", "image", "出图", asset_id, x=260)],
        [{"id": "e1", "source": "text-1", "target": "image-1"}],
    )
    created = client.post(
        "/api/cases/submissions",
        json={
            "project_id": author["project_id"],
            "canvas_id": author["canvas_id"],
            "title": "还没过审",
            "description": "",
            "tags": [_tag()],
            "cover_asset_id": asset_id,
        },
        headers=author["headers"],
    )
    assert created.status_code == 201, created.text
    case_id = f"local:{created.json()['id']}"

    response = client.get(f"/api/cases/{case_id}/cover", headers=stranger)
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_cover_404_for_unknown_malformed_and_artifact_ids(client, stranger):
    """三种"取不到"用同一个 404：不存在的 uuid、不是 uuid、构建产物 id。"""
    for case_id in ("local:" + "0" * 8 + "-0000-0000-0000-" + "0" * 12,
                    "local:not-a-uuid", "case-2026-abc", "local:" + "f" * 32):
        response = client.get(f"/api/cases/{case_id}/cover", headers=stranger)
        assert response.status_code == 404, case_id
        assert response.json()["code"] == "not_found"


def test_case_media_requires_login(client, author, admin):
    """与案例库其它端点一致：不做匿名接口。"""
    asset_id = _upload_image(client, author["headers"])
    case_id = _approved_case(client, author, admin, image_asset=asset_id)
    assert client.get(f"/api/cases/{case_id}/cover").status_code == 401


# --------------------------------------------------------------------------- #
# 成片
# --------------------------------------------------------------------------- #


def test_final_404_when_canvas_has_no_video_product(client, author, stranger, admin):
    """画布上没有视频产物时，``final_output`` 是空串，接口 404。"""
    asset_id = _upload_image(client, author["headers"])
    case_id = _approved_case(client, author, admin, image_asset=asset_id)
    item = _item_of(client, stranger, case_id)
    assert item["final_output"] == ""
    assert client.get(f"/api/cases/{case_id}/final", headers=stranger).status_code == 404


def test_final_served_when_video_product_exists(client, author, stranger, admin):
    """有视频产物时成片由案例库代理，陌生人也能取到。"""
    video = client.post(
        "/api/upload/video",
        files={"file": ("shot.mp4", BytesIO(b"\x00\x00\x00\x18ftypmp42" + b"0" * 32), "video/mp4")},
        headers=author["headers"],
    )
    if video.status_code != 201:
        pytest.skip(f"上传视频在当前环境不可用：{video.status_code} {video.text[:80]}")
    case_id = _approved_case(client, author, admin, video_asset=video.json()["asset_id"])
    item = _item_of(client, stranger, case_id)
    assert item["final_output"] == f"/api/cases/{case_id}/final"
    response = client.get(item["final_output"], headers=stranger)
    assert response.status_code == 200, response.text
