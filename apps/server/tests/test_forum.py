"""R78 论坛：版块 + 帖子 + 回复，用户端与管理端。R80：点赞/收藏/内嵌图片。"""

import re

import pytest

from app.models import User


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


@pytest.fixture()
def category_id(client, admin_headers):
    r = client.post(
        "/api/admin/forum/categories",
        json={"name": "闲聊", "description": "随便聊", "sort_order": 1},
        headers=admin_headers,
    )
    assert r.status_code == 201
    return r.json()["id"]


def _make_topic(client, headers, category_id, title="第一个帖子", content="大家好"):
    r = client.post(
        "/api/forum/topics",
        json={"category_id": category_id, "title": title, "content": content},
        headers=headers,
    )
    assert r.status_code == 201
    return r.json()


# ---------- 版块 ----------


def test_categories_empty_requires_auth(client):
    assert client.get("/api/forum/categories").status_code == 401


def test_categories_list(client, auth_headers, admin_headers):
    client.post(
        "/api/admin/forum/categories",
        json={"name": "公告", "sort_order": 0},
        headers=admin_headers,
    )
    client.post(
        "/api/admin/forum/categories",
        json={"name": "闲聊", "sort_order": 1},
        headers=admin_headers,
    )
    r = client.get("/api/forum/categories", headers=auth_headers)
    assert r.status_code == 200
    items = r.json()["items"]
    assert [i["name"] for i in items] == ["公告", "闲聊"]
    assert all(i["topic_count"] == 0 for i in items)


# ---------- 发帖 ----------


def test_create_topic_ok(client, auth_headers, category_id):
    body = _make_topic(client, auth_headers, category_id)
    assert body["author"] == "alice"
    assert body["title"] == "第一个帖子"
    assert body["view_count"] == 0
    assert body["reply_count"] == 0


def test_create_topic_missing_category(client, auth_headers):
    r = client.post(
        "/api/forum/topics",
        json={
            "category_id": "00000000-0000-0000-0000-000000000000",
            "title": "x",
            "content": "y",
        },
        headers=auth_headers,
    )
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"


def test_create_topic_empty_fields(client, auth_headers, category_id):
    r = client.post(
        "/api/forum/topics",
        json={"category_id": category_id, "title": "  ", "content": "y"},
        headers=auth_headers,
    )
    assert r.status_code == 422
    assert r.json()["code"] == "empty_field"


def test_create_topic_requires_auth(client, category_id):
    r = client.post(
        "/api/forum/topics",
        json={"category_id": category_id, "title": "x", "content": "y"},
    )
    assert r.status_code == 401


# ---------- 帖子列表与详情 ----------


def test_topics_list_pagination(client, auth_headers, category_id):
    for i in range(3):
        _make_topic(client, auth_headers, category_id, title=f"帖子{i}", content="c")
    r = client.get(
        "/api/forum/topics",
        params={"category_id": category_id, "page": 1, "page_size": 2},
        headers=auth_headers,
    )
    body = r.json()
    assert body["total"] == 3
    assert len(body["items"]) == 2
    # 倒序：最新的在前
    assert body["items"][0]["title"] == "帖子2"


def test_topic_detail_increments_view(client, auth_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    r = client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["view_count"] == 1
    assert r.json()["author"] == "alice"
    assert r.json()["posts"] == []


def test_topic_detail_not_found(client, auth_headers):
    r = client.get(
        "/api/forum/topics/00000000-0000-0000-0000-000000000000", headers=auth_headers
    )
    assert r.status_code == 404


# ---------- 回复 ----------


def test_create_post_ok(client, auth_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    r = client.post(
        f"/api/forum/topics/{topic['id']}/posts",
        json={"content": "顶一个"},
        headers=auth_headers,
    )
    assert r.status_code == 201
    assert r.json()["author"] == "alice"

    detail = client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers).json()
    assert detail["reply_count"] == 1
    assert detail["posts"][0]["content"] == "顶一个"


def test_create_post_empty_rejected(client, auth_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    r = client.post(
        f"/api/forum/topics/{topic['id']}/posts",
        json={"content": "   "},
        headers=auth_headers,
    )
    assert r.status_code == 422
    assert r.json()["code"] == "empty_content"


def test_create_post_missing_topic(client, auth_headers):
    r = client.post(
        "/api/forum/topics/00000000-0000-0000-0000-000000000000/posts",
        json={"content": "x"},
        headers=auth_headers,
    )
    assert r.status_code == 404


# ---------- 管理端 ----------


def test_admin_create_category_duplicate(client, admin_headers):
    r = client.post(
        "/api/admin/forum/categories",
        json={"name": "重复版块"},
        headers=admin_headers,
    )
    assert r.status_code == 201
    r2 = client.post(
        "/api/admin/forum/categories",
        json={"name": "重复版块"},
        headers=admin_headers,
    )
    assert r2.status_code == 409
    assert r2.json()["code"] == "duplicate"


def test_admin_create_category_empty(client, admin_headers):
    r = client.post(
        "/api/admin/forum/categories", json={"name": "  "}, headers=admin_headers
    )
    assert r.status_code == 422


def test_admin_endpoints_require_admin(client, auth_headers):
    assert (
        client.post(
            "/api/admin/forum/categories", json={"name": "x"}, headers=auth_headers
        ).status_code
        == 403
    )


def test_admin_delete_category_cascades(client, auth_headers, admin_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    client.post(
        f"/api/forum/topics/{topic['id']}/posts",
        json={"content": "r"},
        headers=auth_headers,
    )
    r = client.delete(f"/api/admin/forum/categories/{category_id}", headers=admin_headers)
    assert r.status_code == 200
    assert client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers).status_code == 404


def test_admin_delete_topic_cascades_posts(client, auth_headers, admin_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    pr = client.post(
        f"/api/forum/topics/{topic['id']}/posts",
        json={"content": "r"},
        headers=auth_headers,
    )
    r = client.delete(f"/api/admin/forum/topics/{topic['id']}", headers=admin_headers)
    assert r.status_code == 200
    assert (
        client.delete(f"/api/admin/forum/posts/{pr.json()['id']}", headers=admin_headers).status_code
        == 404
    )


def test_admin_delete_post_decrements_reply(client, auth_headers, admin_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    pr = client.post(
        f"/api/forum/topics/{topic['id']}/posts",
        json={"content": "r"},
        headers=auth_headers,
    )
    r = client.delete(f"/api/admin/forum/posts/{pr.json()['id']}", headers=admin_headers)
    assert r.status_code == 200
    detail = client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers).json()
    assert detail["reply_count"] == 0
    assert detail["posts"] == []


# --------------------------------------------------------------------------- #
# R80 点赞 / 收藏
# --------------------------------------------------------------------------- #


def test_toggle_like_and_unlike(client, auth_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    url = f"/api/forum/topics/{topic['id']}/like"

    r = client.post(url, headers=auth_headers)
    assert r.status_code == 200
    assert r.json() == {"liked": True, "like_count": 1}

    detail = client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers).json()
    assert detail["liked"] is True
    assert detail["like_count"] == 1

    r2 = client.post(url, headers=auth_headers)
    assert r2.status_code == 200
    assert r2.json() == {"liked": False, "like_count": 0}


def test_like_requires_auth(client, category_id):
    r = client.post(
        "/api/forum/topics/00000000-0000-0000-0000-000000000000/like"
    )
    assert r.status_code == 401


def test_like_not_found(client, auth_headers):
    r = client.post(
        "/api/forum/topics/00000000-0000-0000-0000-000000000000/like",
        headers=auth_headers,
    )
    assert r.status_code == 404
    assert r.json()["code"] == "not_found"


def test_toggle_favorite_and_list(client, auth_headers, category_id):
    topic = _make_topic(client, auth_headers, category_id)
    url = f"/api/forum/topics/{topic['id']}/favorite"

    r = client.post(url, headers=auth_headers)
    assert r.status_code == 200
    assert r.json() == {"favorited": True}

    detail = client.get(f"/api/forum/topics/{topic['id']}", headers=auth_headers).json()
    assert detail["favorited"] is True

    fav = client.get("/api/forum/favorites", headers=auth_headers).json()
    assert fav["total"] == 1
    assert fav["items"][0]["id"] == topic["id"]

    r2 = client.post(url, headers=auth_headers)
    assert r2.json() == {"favorited": False}
    fav2 = client.get("/api/forum/favorites", headers=auth_headers).json()
    assert fav2["total"] == 0


def test_favorite_requires_auth(client):
    assert client.get("/api/forum/favorites").status_code == 401
    assert (
        client.post(
            "/api/forum/topics/00000000-0000-0000-0000-000000000000/favorite"
        ).status_code
        == 401
    )


# --------------------------------------------------------------------------- #
# R80 帖子内嵌图片
# --------------------------------------------------------------------------- #

_PNG_HEAD = b"\x89PNG\r\n\x1a\n"
_PNG_BYTES = _PNG_HEAD + b"\x00" * 64
_JPEG_HEAD = b"\xff\xd8\xff" + b"\x00" * 61


def _upload_image(client, headers, content: bytes, mime: str, filename: str = "a.png"):
    return client.post(
        "/api/forum/images",
        files={"file": (filename, content, mime)},
        headers=headers,
    )


def test_forum_image_upload_and_public_read(client, auth_headers):
    r = _upload_image(client, auth_headers, _PNG_BYTES, "image/png")
    assert r.status_code == 201, r.text
    url = r.json()["url"]
    assert url.startswith("/api/forum-images/")
    key = url.rsplit("/", 1)[1]
    assert re.fullmatch(r"[0-9a-f]{32}\.png", key)
    # 公开可读（帖子 <img> 带不上 Authorization）
    get = client.get(url)
    assert get.status_code == 200
    assert get.content == _PNG_BYTES
    assert get.headers["content-type"].startswith("image/png")


def test_forum_image_rejects_non_image(client, auth_headers):
    r = _upload_image(client, auth_headers, b"just text", "application/octet-stream")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_type"


def test_forum_image_rejects_mime_mismatch(client, auth_headers):
    # 声明 image/jpeg 但内容是 PNG 魔数
    r = _upload_image(client, auth_headers, _PNG_BYTES, "image/jpeg")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_type"


def test_forum_image_requires_auth(client):
    assert _upload_image(client, {}, _PNG_BYTES, "image/png").status_code == 401


def test_forum_image_public_read_blocks_bad_key(client):
    # 不是 32 位 hex + 白名单扩展名 → 404（正则白名单，防路径穿越）
    for key in ("../etc/passwd", "short", "z" * 32 + ".gif", "x" * 32 + ".png"):
        assert client.get(f"/api/forum-images/{key}").status_code == 404
