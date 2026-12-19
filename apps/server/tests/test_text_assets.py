"""客户端字符串 → 文本素材（``POST /api/assets/text``）。

为什么这个端点需要自己的测试文件：它是**第一处接受调用方任意文本内容**并直接
落盘成素材的入口。保存路径（``storage.save_asset``）不收费、不计配额、不进存储
账本，所以体积上限与归属戳记就是仅有的两道约束，必须逐条钉住、双向验证。

本文件的写法约束（防自欺）
--------------------------
1. 上限一律写字面量 ``262_144``，**不引用** ``MAX_TEXT_ASSET_BYTES``——否则把
   常量改小时用例会跟着缩小而永不失败。常量本身由
   ``test_cap_constant_is_pinned_to_a_literal`` 单独钉住。
2. 每条规则都测两个方向：上限内成功 / 上限外失败、空白被拒 / 非空被收、
   本人可读 / 他人不可读、admin 可读。
3. 断言落在数据库行与目录清单上，不只看状态码——"返回 400 但已经建了行"
   和"返回 400 什么都没做"必须能被区分。
4. 期望值来自本地 ``encode("utf-8")`` 与手写字符串，不来自被测端点的返回体。
"""

import uuid
from pathlib import Path

import pytest
from sqlalchemy import select

from app import storage
from app.models import Asset, User
from app.routers.generate import MAX_TEXT_ASSET_BYTES
from app.worker import _load_references

#: 端点上限的**字面量**副本（不引用常量，理由见模块 docstring）。
CAP_BYTES = 262_144

MANY_LINES = "  第二镜：开场白改成「各位晚上好」\r\n\r\n上次那句太生硬了。\n  "


def _create(client, headers, text):
    return client.post("/api/assets/text", headers=headers, json={"text": text})


def _asset_files() -> list[str]:
    """``ASSET_DIR`` 下的文件名清单（isolate_engine 已把它指到临时目录）。

    没有 key 可核对时，目录清单就是"到底有没有落文件"的唯一证据。
    """
    root: Path = storage.ASSET_DIR
    if not root.exists():
        return []
    return sorted(p.name for p in root.iterdir())


def _asset_rows(session_factory) -> list[Asset]:
    with session_factory() as s:
        return list(s.scalars(select(Asset)))


def _second_user_headers(client):
    client.post("/api/auth/register", json={"account": "bob", "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": "bob", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        user = s.query(User).filter(User.account == "root").one()
        user.role = "admin"
        user.credits = 0
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_cap_constant_is_pinned_to_a_literal():
    """把上限本身钉成字面量：有人改了数字，这条会红并迫使他解释换算。

    256 KiB 的推导写在 ``routers/generate.py`` 的注释里（1 小时中文转写约
    1.5 万字 ≈ 45 KB，3 小时整场 ≈ 150 KB，emoji 4 字节/字符仍在余量内）。
    """
    assert MAX_TEXT_ASSET_BYTES == 262_144


def test_cjk_and_emoji_round_trip_byte_for_byte(client, auth_headers):
    """中文 + emoji 逐字节往返：写进去的字节 = 读出来的字节。"""
    text = "第一镜：大家好 🎬 我是配音员～\n第二镜：这里有个转场🎞️"
    expected = text.encode("utf-8")

    created = _create(client, auth_headers, text)
    assert created.status_code == 201, created.text
    asset_id = created.json()["asset_id"]

    fetched = client.get(f"/api/assets/{asset_id}", headers=auth_headers)
    assert fetched.status_code == 200
    # 字节层面相等，不只是"字符串看起来一样"：UTF-8 编码一旦被悄悄换掉
    # （比如改成 latin-1 或做了 Unicode 归一化），这里就会红。
    assert fetched.content == expected
    assert fetched.content.decode("utf-8") == text
    assert fetched.headers["content-type"].startswith("text/plain")


def test_response_shape_is_exactly_the_four_keys(client, auth_headers, session_factory):
    """返回体形状与上传端点一致，且键名是客户端读的 ``asset_id``。"""
    res = _create(client, auth_headers, "一段转写")
    assert res.status_code == 201
    body = res.json()

    assert set(body) == {"asset_id", "kind", "mime", "bytes"}
    assert body["kind"] == "text"
    assert body["mime"] == "text/plain; charset=utf-8"
    assert body["bytes"] == len("一段转写".encode("utf-8"))
    # 可解析成 uuid 才说明它真能当 `assetId` 用（前端把它塞进节点 data）
    assert uuid.UUID(body["asset_id"])

    with session_factory() as s:
        row = s.get(Asset, uuid.UUID(body["asset_id"]))
        assert row is not None
        assert row.kind == "text"
        assert row.mime == "text/plain; charset=utf-8"
        assert row.bytes == len("一段转写".encode("utf-8"))


def test_content_is_preserved_without_stripping(client, auth_headers):
    """首尾空白、CRLF、空行都原样保存——校验不许顺手改动产物。"""
    created = _create(client, auth_headers, MANY_LINES)
    assert created.status_code == 201
    asset_id = created.json()["asset_id"]

    fetched = client.get(f"/api/assets/{asset_id}", headers=auth_headers)
    assert fetched.content.decode("utf-8") == MANY_LINES
    assert fetched.content != MANY_LINES.strip().encode("utf-8")


def test_empty_string_is_rejected_and_creates_nothing(client, auth_headers, session_factory):
    """空串 → 400，且**既没有行、也没有文件**（不能先落盘再判）。"""
    res = _create(client, auth_headers, "")
    assert res.status_code == 400
    assert res.json()["code"] == "empty_text"
    assert _asset_rows(session_factory) == []
    assert _asset_files() == []


def test_whitespace_only_is_rejected_and_creates_nothing(
    client, auth_headers, session_factory
):
    """纯空白（空格/换行/制表符）同样拒绝——它在下游只会变成空参考。"""
    res = _create(client, auth_headers, "   \n\t \r\n  ")
    assert res.status_code == 400
    assert res.json()["code"] == "empty_text"
    assert _asset_rows(session_factory) == []
    assert _asset_files() == []


def test_single_visible_character_is_accepted(client, auth_headers):
    """反方向：只有一个可见字符也必须收下（不能把"短"当"空"）。"""
    res = _create(client, auth_headers, "a")
    assert res.status_code == 201
    assert res.json()["bytes"] == 1


def test_exactly_at_cap_is_accepted(client, auth_headers, session_factory):
    """恰好等于上限 → 201（上界是闭区间）。"""
    text = "a" * CAP_BYTES
    assert len(text.encode("utf-8")) == CAP_BYTES

    res = _create(client, auth_headers, text)
    assert res.status_code == 201, res.text
    assert res.json()["bytes"] == CAP_BYTES
    assert len(_asset_files()) == 1


def test_one_byte_over_cap_is_rejected_and_creates_nothing(
    client, auth_headers, session_factory
):
    """上限 +1 字节 → 400 too_large，行与文件都不许出现（不静默截断）。"""
    text = "a" * (CAP_BYTES + 1)

    res = _create(client, auth_headers, text)
    assert res.status_code == 400
    assert res.json()["code"] == "too_large"
    assert res.json()["limit_bytes"] == CAP_BYTES
    assert "256KB" in res.json()["message"]
    assert _asset_rows(session_factory) == []
    assert _asset_files() == []
    # 明确证明"没有静默截断"：库里连一条 256KB 的行都没有
    assert not [a for a in _asset_rows(session_factory) if a.bytes == CAP_BYTES]


def test_limit_counts_bytes_not_characters(client, auth_headers, session_factory):
    """上限按 UTF-8 **字节**算：字符数远小于上限也要被拦。

    中文每字 3 字节，87_500 个汉字只有 87_500 个字符（"看起来很小"），
    实际 262_500 字节，越界 356 字节。如果实现按字符数判，这条会绿，
    也就是它真的在测"字节判据"这件事本身。
    """
    over = "话" * 87_500
    assert len(over) == 87_500 < CAP_BYTES
    assert len(over.encode("utf-8")) == 262_500 > CAP_BYTES

    res = _create(client, auth_headers, over)
    assert res.status_code == 400
    assert res.json()["code"] == "too_large"
    assert _asset_rows(session_factory) == []
    assert _asset_files() == []

    # 反方向：少一个汉字就落进上限内，必须成功
    under = "话" * 87_381
    assert len(under.encode("utf-8")) == 262_143
    ok = _create(client, auth_headers, under)
    assert ok.status_code == 201
    assert ok.json()["bytes"] == 262_143


def test_owner_is_the_caller(client, auth_headers, session_factory):
    """归属戳记来自登录态：行上的 owner 必须是调用者本人。"""
    res = _create(client, auth_headers, "属于 alice 的转写")
    assert res.status_code == 201

    with session_factory() as s:
        alice = s.query(User).filter(User.account == "alice").one()
        row = s.get(Asset, uuid.UUID(res.json()["asset_id"]))
        assert row.owner_id == alice.id
        assert row.storage_key.endswith(".txt")


def test_other_user_cannot_read_the_text_asset(client, auth_headers):
    """他人拿不到这段转写：沿用 ``GET /api/assets/{id}`` 的既有权限判据。"""
    created = _create(client, auth_headers, "机密转写内容")
    asset_id = created.json()["asset_id"]
    bob = _second_user_headers(client)

    # 本人可读（反方向）
    assert client.get(f"/api/assets/{asset_id}", headers=auth_headers).status_code == 200
    # 他人 403，且响应里没有内容
    forbidden = client.get(f"/api/assets/{asset_id}", headers=bob)
    assert forbidden.status_code == 403
    assert "机密转写内容".encode("utf-8") not in forbidden.content


def test_admin_can_read_it_via_the_same_check(client, auth_headers, session_factory):
    """admin 放行走的是同一条判据（``user.role == "admin"``），不是另写一套。"""
    created = _create(client, auth_headers, "管理员可见")
    asset_id = created.json()["asset_id"]
    admin = _admin_headers(client, session_factory)

    res = client.get(f"/api/assets/{asset_id}", headers=admin)
    assert res.status_code == 200
    assert res.content.decode("utf-8") == "管理员可见"


@pytest.mark.parametrize("path,method", [("/api/assets/text", "post")])
def test_unauthenticated_is_rejected(client, path, method):
    """没有 Bearer 直接拒绝，且不落任何文件。"""
    res = getattr(client, method)(path, json={"text": "匿名写入"})
    assert res.status_code in (401, 403)
    assert _asset_files() == []


def test_missing_text_field_is_rejected(client, auth_headers, session_factory):
    """请求体不给 ``text`` → 422（pydantic），同样什么都不落。"""
    res = client.post("/api/assets/text", headers=auth_headers, json={})
    assert res.status_code == 422
    assert _asset_rows(session_factory) == []
    assert _asset_files() == []


def test_worker_reads_it_as_reference_text(client, auth_headers, session_factory):
    """下游链路证明：``worker._load_references`` 把这段素材读成 ``ref_texts``。

    这是本端点存在的全部理由——客户端字符串必须能变成"下游节点吃得下的
    参考文本"。这条用例读的是 worker 的真函数，不是它的替身。
    """
    text = "上游转写：这次发布会讲三件事。"
    created = _create(client, auth_headers, text)
    asset_id = created.json()["asset_id"]

    with session_factory() as s:
        images, texts, audios = _load_references(s, {"reference_asset_ids": [asset_id]})

    assert texts == [text]
    assert images == []
    assert audios == []


def test_text_asset_does_not_show_up_in_library(client, auth_headers):
    """不进素材墙：``LIBRARY_KINDS`` 只含 image/audio/video。

    两个方向都验：同一用户传一张图（该出现）与一段文本（不该出现）。
    只断言"列表里没有 text"是不够的——列表本来就可能是空的（比如过滤条件写错
    成"什么都不返回"），所以必须同时证明"图片确实在里面"。
    """
    created = _create(client, auth_headers, "不该出现在素材库")
    text_id = created.json()["asset_id"]

    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
    uploaded = client.post(
        "/api/upload/image",
        headers=auth_headers,
        files={"file": ("ref.png", png, "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    image_id = uploaded.json()["asset_id"]

    lib = client.get("/api/library", headers=auth_headers)
    assert lib.status_code == 200
    items = lib.json()
    ids = [item["id"] for item in items]

    assert image_id in ids           # 反方向：图片照常出现在素材墙
    assert text_id not in ids        # 文本素材不出现
    assert [i["kind"] for i in items] == ["image"]
