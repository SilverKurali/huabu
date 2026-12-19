"""``GET /api/library/catalog``：只读素材目录分页。

为什么需要这个接口：旧 ``GET /api/library`` 硬顶 100 条、不支持搜索、也没有
总数，素材中心（分页浏览 + 文件名搜索 + 跨页勾选）没法用它。catalog 只做
**只读**分页查询，旧接口的响应结构/默认 limit/非法 kind 静默忽略全部保持原样。

边界（与设计文档「API与数据」一致）：

- 只列 ``owner_id == 当前用户`` 且 ``kind in (image, audio, video)``；管理员同样
  只看自己的（不做 admin 特例）；
- ``kind`` 非法 → 422；``q`` 是 **filename 字面子串**（``%`` / ``_`` 不当中）；
- ``page >= 1``、``page_size`` 1..48（默认 24）；按 ``created_at DESC, id DESC``
  稳定排序；空页合法（返回空 items + 真实 total，不夹到最后一页、不 404）。

本文件用的都是 conftest 里的内存 sqlite + 临时目录 + 测试专用假密钥，
不读本机开发库、不碰真实媒体文件。
"""

import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.models import Asset, User

#: 各类素材的扩展名（label 回退分支会读 storage_key 的后缀）
_EXTS = {"image": "png", "audio": "mp3", "video": "mp4", "text": "txt"}

_BASE_TIME = datetime(2026, 1, 1, 8, 0, 0, tzinfo=timezone.utc)


def _asset(
    session_factory,
    owner_id,
    kind="image",
    *,
    filename=None,
    created_at=None,
    ext=None,
):
    """直接构造 Asset 行。

    catalog 不读文件（缺失文件照样可以在目录里列出，预览时才如实失败），
    所以这里不落盘，只给一个合法的 storage_key。
    """
    suffix = ext or _EXTS.get(kind, "bin")
    with session_factory() as session:
        asset = Asset(
            owner_id=owner_id,
            kind=kind,
            storage_key=f"{uuid.uuid4().hex}.{suffix}",
            mime=f"{kind}/{'png' if kind == 'image' else suffix}",
            bytes=1024,
            filename=filename,
            created_at=created_at or _BASE_TIME,
        )
        session.add(asset)
        session.commit()
        return asset.id


def _uid(session_factory, account="alice"):
    with session_factory() as session:
        return session.scalar(select(User).where(User.account == account)).id


def _catalog(client, headers, **params):
    return client.get("/api/library/catalog", headers=headers, params=params)


def _register(client, account, password="secret123"):
    client.post("/api/auth/register", json={"account": account, "password": password})
    return client.post(
        "/api/auth/login", json={"account": account, "password": password}
    ).json()["token"]


def test_only_own_media_kinds_are_listed(client, session_factory, auth_headers):
    """本人的 image/audio/video 全在；text 与别人的素材都不进目录。"""
    alice = _uid(session_factory)
    bob_token = _register(client, "bob")
    bob = _uid(session_factory, "bob")

    image = _asset(session_factory, alice, "image", filename="cat.png")
    audio = _asset(session_factory, alice, "audio", filename="loop.mp3")
    video = _asset(session_factory, alice, "video", filename="clip.mp4")
    text = _asset(session_factory, alice, "text", filename="note.txt")
    theirs = _asset(session_factory, bob, "image", filename="bob.png")

    res = _catalog(client, auth_headers)
    assert res.status_code == 200, res.text
    body = res.json()
    assert set(body) == {"items", "total", "page", "page_size"}
    assert body["total"] == 3
    assert body["page"] == 1
    assert body["page_size"] == 24
    ids = [item["id"] for item in body["items"]]
    assert set(ids) == {str(image), str(audio), str(video)}
    assert str(text) not in ids
    assert str(theirs) not in ids
    # items 与 LibraryItem 完全同构
    assert set(body["items"][0]) == {"id", "kind", "mime", "bytes", "created_at", "label", "tags", "rating", "rating_count"}

    # bob 只看到自己的那一条
    bob_body = _catalog(client, {"Authorization": f"Bearer {bob_token}"}).json()
    assert bob_body["total"] == 1
    assert [item["id"] for item in bob_body["items"]] == [str(theirs)]


def test_admin_sees_only_own_assets(client, session_factory):
    """管理员也走同一个 owner 过滤：不做"可看他人素材"的特例。"""
    from app.security import hash_password

    _register(client, "alice")
    alice = _uid(session_factory)
    mine = _asset(session_factory, alice, "image", filename="alice.png")
    with session_factory() as session:
        session.add(
            User(account="root3", password_hash=hash_password("AdminPass123"), role="admin")
        )
        session.commit()

    token = _register(client, "root3", "AdminPass123")
    body = _catalog(client, {"Authorization": f"Bearer {token}"}).json()
    assert body["total"] == 0
    assert body["items"] == []

    # 管理员自己上传的才看得见
    root_id = _uid(session_factory, "root3")
    own = _asset(session_factory, root_id, "image", filename="root.png")
    body = _catalog(client, {"Authorization": f"Bearer {token}"}).json()
    assert [item["id"] for item in body["items"]] == [str(own)]
    assert str(mine) not in [item["id"] for item in body["items"]]


def test_kind_filter_and_invalid_kind(client, session_factory, auth_headers):
    alice = _uid(session_factory)
    image = _asset(session_factory, alice, "image", filename="a.png")
    audio = _asset(session_factory, alice, "audio", filename="b.mp3")
    video = _asset(session_factory, alice, "video", filename="c.mp4")

    for kind, expected in (
        ("image", [str(image)]),
        ("audio", [str(audio)]),
        ("video", [str(video)]),
    ):
        body = _catalog(client, auth_headers, kind=kind).json()
        assert [item["id"] for item in body["items"]] == expected
        assert body["total"] == 1

    # 不在三分类里的值一律 422（text 是合法 kind 但不进素材库目录）
    for bad in ("text", "document", "", "IMAGE"):
        res = _catalog(client, auth_headers, kind=bad)
        assert res.status_code == 422, (bad, res.text)


def test_q_is_literal_filename_substring(client, session_factory, auth_headers):
    """``q`` 按 filename 字面子串匹配：``%`` 和 ``_`` 都是普通字符，不当通配符。"""
    alice = _uid(session_factory)
    percent = _asset(session_factory, alice, "image", filename="折50%off.png")
    underscore = _asset(session_factory, alice, "image", filename="snake_case.png")
    plain = _asset(session_factory, alice, "image", filename="cat.png")
    both = _asset(session_factory, alice, "image", filename="a_b%c.png")
    no_name = _asset(session_factory, alice, "image", filename=None)

    # q='%' 只命中真的含 % 的两条（若 % 被当通配符，会命中全部）
    body = _catalog(client, auth_headers, q="%").json()
    assert {item["id"] for item in body["items"]} == {str(percent), str(both)}
    assert body["total"] == 2

    # q='_' 只命中真的含下划线的两条（若 _ 被当通配符，会命中全部四个有名字的）
    body = _catalog(client, auth_headers, q="_").json()
    assert {item["id"] for item in body["items"]} == {str(underscore), str(both)}
    assert body["total"] == 2

    # 普通子串
    body = _catalog(client, auth_headers, q="cat").json()
    assert [item["id"] for item in body["items"]] == [str(plain)]

    # filename 为 NULL 的永远不会被 q 命中
    dropped = _catalog(client, auth_headers, q="png").json()
    assert str(no_name) not in {item["id"] for item in dropped["items"]}
    assert str(no_name) not in {
        item["id"] for item in _catalog(client, auth_headers, q="%").json()["items"]
    }

    # 空串视同不过滤：五条全回
    assert _catalog(client, auth_headers, q="").json()["total"] == 5

    # sqlite 的 LIKE 对 ASCII 不区分大小写（这是数据库默认行为，本轮不额外 lower）
    upper = _catalog(client, auth_headers, q="CAT").json()
    assert [item["id"] for item in upper["items"]] == [str(plain)]

    # 超长 q → 422
    assert _catalog(client, auth_headers, q="a" * 101).status_code == 422
    assert _catalog(client, auth_headers, q="a" * 100).status_code == 200


def test_same_created_at_sorted_by_id_desc_and_repeatable(client, session_factory, auth_headers):
    """同刻素材按 id DESC 兜底排序：两次请求顺序必须完全一致。"""
    alice = _uid(session_factory)
    ids = [
        _asset(session_factory, alice, "image", filename=f"same-{i}.png") for i in range(6)
    ]

    first = _catalog(client, auth_headers).json()["items"]
    second = _catalog(client, auth_headers).json()["items"]
    order = [item["id"] for item in first]
    assert order == [item["id"] for item in second]
    assert order == [str(i) for i in sorted(ids, reverse=True)]
    assert len(order) == len(ids)


def test_pagination_over_100_and_legacy_endpoint(client, session_factory, auth_headers):
    """120 条素材：分页边界正确、total 真实、旧 GET /api/library 仍是默认 100 条。"""
    alice = _uid(session_factory)
    ids = [
        _asset(
            session_factory,
            alice,
            "image",
            filename=f"shot-{i:03d}.png",
            created_at=_BASE_TIME + timedelta(seconds=i),
        )
        for i in range(120)
    ]
    # 显式按 created_at 递增造数据，所以 "最新在前" 就是 ids 的反转
    newest_first = [str(i) for i in reversed(ids)]

    page1 = _catalog(client, auth_headers).json()
    assert page1["total"] == 120
    assert page1["page"] == 1 and page1["page_size"] == 24
    assert [item["id"] for item in page1["items"]] == newest_first[:24]

    page2 = _catalog(client, auth_headers, page=2).json()
    assert [item["id"] for item in page2["items"]] == newest_first[24:48]
    assert page2["total"] == 120

    page5 = _catalog(client, auth_headers, page=5).json()
    assert [item["id"] for item in page5["items"]] == newest_first[96:120]
    assert page5["total"] == 120

    # 五页拼起来正好是全部 120 条，不重不漏
    seen = []
    for page in range(1, 6):
        seen.extend(
            item["id"] for item in _catalog(client, auth_headers, page=page).json()["items"]
        )
    assert seen == newest_first
    assert len(set(seen)) == 120

    # 旧接口行为不变：默认最多 100 条
    legacy = client.get("/api/library", headers=auth_headers).json()
    assert isinstance(legacy, list)
    assert len(legacy) == 100


def test_legacy_endpoint_contract_unchanged(client, session_factory, auth_headers):
    """旧接口：list、kind 过滤仍生效、非法 kind 仍静默忽略（不 422）。"""
    alice = _uid(session_factory)
    image = _asset(session_factory, alice, "image", filename="a.png")
    audio = _asset(session_factory, alice, "audio", filename="b.mp3")

    everything = client.get("/api/library", headers=auth_headers).json()
    assert isinstance(everything, list)
    assert {item["id"] for item in everything} == {str(image), str(audio)}

    images = client.get("/api/library", headers=auth_headers, params={"kind": "image"}).json()
    assert [item["id"] for item in images] == [str(image)]

    ignored = client.get("/api/library", headers=auth_headers, params={"kind": "bogus"})
    assert ignored.status_code == 200
    assert {item["id"] for item in ignored.json()} == {str(image), str(audio)}


def test_labels_match_legacy_library(client, session_factory, auth_headers):
    """label 规则与旧接口一致：有 filename 用 filename，否则 ``EXT · MM-DD HH:MM``。"""
    alice = _uid(session_factory)
    named = _asset(session_factory, alice, "image", filename="名字.png")
    unnamed = _asset(
        session_factory,
        alice,
        "audio",
        filename=None,
        created_at=datetime(2026, 3, 4, 5, 6, 7, tzinfo=timezone.utc),
    )

    catalog = {item["id"]: item for item in _catalog(client, auth_headers).json()["items"]}
    assert catalog[str(named)]["label"] == "名字.png"

    fallback = catalog[str(unnamed)]
    # 时间串按响应里的 created_at 反推，避免时区/序列化细节影响断言
    stamp = datetime.fromisoformat(fallback["created_at"]).strftime("%m-%d %H:%M")
    assert fallback["label"] == f"MP3 · {stamp}"

    legacy = {item["id"]: item for item in client.get("/api/library", headers=auth_headers).json()}
    for asset_id, item in catalog.items():
        assert legacy[asset_id]["label"] == item["label"]


def test_pagination_param_bounds(client, session_factory, auth_headers):
    alice = _uid(session_factory)
    for _ in range(3):
        _asset(session_factory, alice, "image", filename="a.png")

    assert _catalog(client, auth_headers, page=0).status_code == 422
    assert _catalog(client, auth_headers, page_size=0).status_code == 422
    assert _catalog(client, auth_headers, page_size=49).status_code == 422

    ok = _catalog(client, auth_headers, page_size=48)
    assert ok.status_code == 200
    assert ok.json()["page_size"] == 48
    assert len(ok.json()["items"]) == 3

    assert _catalog(client, auth_headers, page=1, page_size=1).json()["page"] == 1


def test_out_of_range_page_is_empty_not_error(client, session_factory, auth_headers):
    """page 超出范围：200 + 空 items + 真实 total（不夹到最后一页、不 404）。"""
    alice = _uid(session_factory)
    for _ in range(3):
        _asset(session_factory, alice, "image", filename="a.png")

    res = _catalog(client, auth_headers, page=99)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["items"] == []
    assert body["total"] == 3
    assert body["page"] == 99


def test_requires_login(client):
    assert client.get("/api/library/catalog").status_code == 401
