"""素材库重命名 + 批量删除/打标签（R84）：属主、引用检查、明细分。"""

import json
import uuid
from io import BytesIO

from sqlalchemy import select

from app.models import Asset, Canvas, CanvasNode, Project, Task, User


def _make_canvas(session, user: User | None = None) -> uuid.UUID:
    """构造满足外键约束的最小画布。"""
    owner = user or session.scalar(select(User).where(User.account == "alice"))
    if owner is None:
        owner = User(account=f"u-{uuid.uuid4().hex[:8]}", password_hash="x")
        session.add(owner)
        session.flush()
    proj = Project(owner_id=owner.id, name="批量删除引用测试项目")
    session.add(proj)
    session.flush()
    canvas = Canvas(project_id=proj.id, name="批量删除引用测试画布")
    session.add(canvas)
    session.flush()
    return canvas.id


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _upload(client, headers, name="a.png"):
    data = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    r = client.post(
        "/api/upload/image", files={"file": (name, BytesIO(data), "image/png")}, headers=headers
    )
    assert r.status_code == 201, r.text
    return r.json()["asset_id"]


def _catalog_ids(client, headers):
    items = client.get("/api/library/catalog", headers=headers).json()["items"]
    return [i["id"] for i in items]


# ---------- 重命名 ----------


def test_rename_updates_label(auth_headers, client):
    asset_id = _upload(client, auth_headers, "旧名.png")
    r = client.patch(
        f"/api/library/{asset_id}/rename", json={"filename": "新名.png"}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["label"] == "新名.png"

    item = next(i for i in client.get("/api/library/catalog", headers=auth_headers).json()["items"] if i["id"] == asset_id)
    assert item["label"] == "新名.png"


def test_rename_strips_and_requires_non_empty(auth_headers, client):
    asset_id = _upload(client, auth_headers, "a.png")
    r = client.patch(
        f"/api/library/{asset_id}/rename", json={"filename": "  两侧空格.png  "}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["label"] == "两侧空格.png"

    empty = client.patch(
        f"/api/library/{asset_id}/rename", json={"filename": "   "}, headers=auth_headers
    )
    assert empty.status_code == 422
    assert empty.json()["code"] == "empty_filename"


def test_rename_requires_owner(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    bob = _register(client, "bob")
    r = client.patch(f"/api/library/{asset_id}/rename", json={"filename": "x"}, headers=bob)
    assert r.status_code == 404


def test_rename_too_long_rejected(auth_headers, client):
    asset_id = _upload(client, auth_headers)
    r = client.patch(
        f"/api/library/{asset_id}/rename", json={"filename": "x" * 256}, headers=auth_headers
    )
    assert r.status_code == 422


# ---------- 批量删除 ----------


def test_batch_delete_removes_owned_assets(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    a2 = _upload(client, auth_headers, "b.png")
    r = client.post(
        "/api/library/batch-delete", json={"asset_ids": [a1, a2]}, headers=auth_headers
    )
    assert r.status_code == 200
    body = r.json()
    assert body["deleted"] == 2
    assert body["skipped"] == 0
    assert body["blocked"] == []
    assert _catalog_ids(client, auth_headers) == []


def test_batch_delete_blocks_in_use(auth_headers, client, session_factory):
    free = _upload(client, auth_headers, "free.png")
    used = _upload(client, auth_headers, "used.png")
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "alice"))
        canvas_id = _make_canvas(session, user)
        session.add(
            Task(
                node_id="n-pending",
                canvas_id=canvas_id,
                user_id=user.id,
                model_id="m",
                status="pending",
                asset_id=uuid.UUID(used),
            )
        )
        session.commit()

    r = client.post(
        "/api/library/batch-delete", json={"asset_ids": [free, used]}, headers=auth_headers
    )
    assert r.status_code == 200
    body = r.json()
    assert body["deleted"] == 1
    assert body["skipped"] == 0
    assert [b["code"] for b in body["blocked"]] == ["asset_in_use"]
    assert body["blocked"][0]["asset_id"] == used
    # 被占用的行保留，能删的行删掉了
    assert _catalog_ids(client, auth_headers) == [used]


def test_batch_delete_blocks_result_history_reference(auth_headers, client, session_factory):
    free = _upload(client, auth_headers, "free.png")
    historical = _upload(client, auth_headers, "historical.png")
    current = _upload(client, auth_headers, "current.png")
    with session_factory() as session:
        canvas_id = _make_canvas(session)
        session.add(
            CanvasNode(
                id="batch-history-only-ref",
                canvas_id=canvas_id,
                kind="image",
                asset_id=uuid.UUID(current),
                params_json=json.dumps(
                    {
                        "result_versions": [
                            {"asset_id": historical},
                            {"asset_id": current},
                        ],
                        "selected_asset_id": current,
                    }
                ),
            )
        )
        session.commit()

    r = client.post(
        "/api/library/batch-delete",
        json={"asset_ids": [free, historical]},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["deleted"] == 1
    assert body["skipped"] == 0
    assert [(b["asset_id"], b["code"]) for b in body["blocked"]] == [
        (historical, "asset_in_use")
    ]
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(free)) is None
        assert session.get(Asset, uuid.UUID(historical)) is not None


def test_batch_delete_skips_other_and_invalid(auth_headers, client, session_factory):
    own = _upload(client, auth_headers, "own.png")
    bob = _register(client, "bob")
    bobs = _upload(client, bob, "bob.png")

    r = client.post(
        "/api/library/batch-delete",
        json={"asset_ids": [own, bobs, "not-a-uuid", own]},
        headers=auth_headers,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["deleted"] == 1
    # 他人所有计入 skipped；非法 UUID 在归一化阶段直接丢弃，不计数（与 validate-assets 同口径）
    assert body["skipped"] == 1
    assert body["blocked"] == []
    # 别人的素材没被删
    with session_factory() as session:
        assert session.get(Asset, uuid.UUID(bobs)) is not None


def test_batch_delete_too_many_ids(auth_headers, client):
    r = client.post(
        "/api/library/batch-delete",
        json={"asset_ids": [str(uuid.uuid4()) for _ in range(101)]},
        headers=auth_headers,
    )
    assert r.status_code == 400
    assert r.json()["code"] == "too_many_ids"


# ---------- 批量打标签 ----------


def test_batch_tags_sets_all_selected(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    a2 = _upload(client, auth_headers, "b.png")
    r = client.post(
        "/api/library/batch-tags",
        json={"asset_ids": [a1, a2], "tags": ["风景", " 人像 ", "  ", "风景"]},
        headers=auth_headers,
    )
    assert r.status_code == 200
    assert r.json() == {"updated": 2, "skipped": 0}

    items = client.get("/api/library/catalog", headers=auth_headers).json()["items"]
    for item in items:
        assert item["tags"] == ["风景", "人像"]


def test_batch_tags_skips_other_users(auth_headers, client):
    own = _upload(client, auth_headers, "own.png")
    bob = _register(client, "bob")
    bobs = _upload(client, bob, "bob.png")

    r = client.post(
        "/api/library/batch-tags",
        json={"asset_ids": [own, bobs], "tags": ["风景"]},
        headers=auth_headers,
    )
    assert r.status_code == 200
    assert r.json() == {"updated": 1, "skipped": 1}


def test_batch_tags_empty_clears(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    client.post("/api/library/batch-tags", json={"asset_ids": [a1], "tags": ["风景"]}, headers=auth_headers)
    r = client.post("/api/library/batch-tags", json={"asset_ids": [a1], "tags": []}, headers=auth_headers)
    assert r.status_code == 200
    items = client.get("/api/library/catalog", headers=auth_headers).json()["items"]
    assert next(i for i in items if i["id"] == a1)["tags"] == []


def test_batch_tags_rejects_too_long_tag(auth_headers, client):
    a1 = _upload(client, auth_headers, "a.png")
    r = client.post(
        "/api/library/batch-tags",
        json={"asset_ids": [a1], "tags": ["x" * 33]},
        headers=auth_headers,
    )
    assert r.status_code == 422
    assert r.json()["code"] == "tag_too_long"
