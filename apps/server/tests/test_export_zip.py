"""``POST /api/export/zip``：成片批量导出。

为什么这些用例必须真的解压：只断言 ``status_code`` 的话，"文件名被写坏"、
"条目顺序和请求不一致"、"内容拷错源文件"、"说明文件没写进去"这四类错误全都
能带着 200 通过。所以每个成功用例都 ``zipfile.ZipFile(io.BytesIO(...))``
打开返回体，逐条比对 ``namelist()`` 顺序和**字节内容**。

关于大文件上限的测法（``test_single_file_over_limit`` / ``test_total_over_limit``）：
真造 200MB/512MB 素材会让这个文件的运行时间从毫秒级变成几十秒、并且吃掉
CI 的磁盘与内存。上限本身只是两个模块常量，用 ``monkeypatch`` 把它们调小到
10 字节，走的仍是同一条判定分支（``size > MAX_FILE_BYTES`` / ``total >
MAX_TOTAL_BYTES``），只是把"超限"这个条件用 11 字节造出来。

路由注册：``app/main.py`` 由主会话负责挂载，本文件不碰它。为了让本文件能
独立跑（``pytest tests/test_export_zip.py``），下面用一个 module 级 autouse
夹具检查并按需 ``include_router``——已经挂过时什么都不做，不重复注册。
"""

import io
import uuid
import zipfile
from urllib.parse import unquote

import pytest
from sqlalchemy import select

from app import storage
from app.models import Asset, User
from app.security import hash_password

#: 说明文件名（与 app/routers/export.py 保持一致）
NOTE = "_导出说明.txt"


@pytest.fixture(scope="module", autouse=True)
def _mount_export_router():
    """主会话尚未在 ``main.py`` 注册 export router 时，本文件自己挂载一次。

    放在 module 级：它一定早于函数级的 ``client`` 夹具执行，保证每个用例
    进到 ``TestClient`` 时路由已经在了。
    """
    from app.main import app
    from app.routers import export

    paths = {getattr(route, "path", None) for route in app.routes}
    if "/api/export/zip" not in paths:
        app.include_router(export.router)


# ---------------------------------------------------------------- 夹具/工具


def _uid(session_factory, account="alice") -> uuid.UUID:
    with session_factory() as session:
        return session.scalar(select(User).where(User.account == account)).id


def _register(client, account, password="secret123") -> str:
    client.post("/api/auth/register", json={"account": account, "password": password})
    return client.post(
        "/api/auth/login", json={"account": account, "password": password}
    ).json()["token"]


def _headers(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def _asset(
    session_factory,
    owner_id,
    data: bytes = b"x",
    *,
    mime: str = "image/png",
    kind: str = "image",
    write: bool = True,
    ext: str | None = None,
) -> uuid.UUID:
    """造一条 Asset 行，并把字节落到（被夹具隔离到临时目录的）素材目录。

    ``write=False`` 用来模拟"素材行还在、磁盘文件已经没了"。
    """
    suffix = ext or (mime.rsplit("/", 1)[-1] if "/" in mime else "bin")
    key = f"{uuid.uuid4().hex}.{suffix}"
    storage.ASSET_DIR.mkdir(parents=True, exist_ok=True)
    path = storage.ASSET_DIR / key
    if write:
        path.write_bytes(data)
    with session_factory() as session:
        asset = Asset(
            owner_id=owner_id,
            kind=kind,
            storage_key=key,
            mime=mime,
            bytes=len(data),
        )
        session.add(asset)
        session.commit()
        return asset.id


def _export(client, headers, items):
    return client.post("/api/export/zip", headers=headers, json={"items": items})


def _open_zip(res) -> zipfile.ZipFile:
    assert res.headers["content-type"].startswith("application/zip"), res.text
    return zipfile.ZipFile(io.BytesIO(res.content))


# ---------------------------------------------------------------- 1. 登录


def test_requires_login(client, session_factory, auth_headers):
    """未登录 401：不能匿名把别人的素材捞走（owner 判定依赖 user.id）。"""
    alice = _uid(session_factory)
    asset = _asset(session_factory, alice, b"secret")

    res = client.post("/api/export/zip", json={"items": [{"asset_id": str(asset)}]})
    assert res.status_code == 401
    assert res.json()["code"] == "unauthorized"

    # 反向确认：带上登录态就能导出同一项（证明 401 不是别的原因造成的）
    ok = _export(client, auth_headers, [{"asset_id": str(asset), "name": "图"}])
    assert ok.status_code == 200, ok.text


# ---------------------------------------------------------------- 2. 条数


def test_no_items_422(client, auth_headers):
    """0 项 → 422 ``no_items``；``items`` 缺省也给同一个码。"""
    res = _export(client, auth_headers, [])
    assert res.status_code == 422
    assert res.json()["code"] == "no_items"

    empty = client.post("/api/export/zip", headers=auth_headers, json={})
    assert empty.status_code == 422
    assert empty.json()["code"] == "no_items"


def test_too_many_items_422(client, auth_headers):
    """51 项 → 422 ``too_many_items``；50 项仍然放行（边界不算越界）。"""
    fake = [{"asset_id": str(uuid.uuid4()), "name": f"第 {i} 张"} for i in range(51)]
    res = _export(client, auth_headers, fake)
    assert res.status_code == 422
    body = res.json()
    assert body["code"] == "too_many_items"
    assert "50" in body["message"]

    # 50 项全部不存在 → 不是 too_many_items，而是"啥也没导出来"
    ok = _export(client, auth_headers, fake[:50])
    assert ok.status_code == 409
    assert ok.json()["code"] == "nothing_exported"


# ---------------------------------------------------------------- 3. UUID


def test_invalid_asset_id_422(client, auth_headers):
    """非法 UUID → 422 ``invalid_asset_id``，且指出是第几项。"""
    res = _export(client, auth_headers, [{"asset_id": "not-a-uuid", "name": "坏 ID"}])
    assert res.status_code == 422
    body = res.json()
    assert body["code"] == "invalid_asset_id"
    assert "第 1 项" in body["message"]

    # 第二项才坏：同样是整批 422（不静默丢掉坏项）
    good = str(uuid.uuid4())
    res2 = _export(
        client, auth_headers, [{"asset_id": good}, {"asset_id": "123", "name": "x"}]
    )
    assert res2.status_code == 422
    assert res2.json()["code"] == "invalid_asset_id"
    assert "第 2 项" in res2.json()["message"]


# ---------------------------------------------------------------- 4. 越权


def test_foreign_asset_forbidden_whole_batch(client, session_factory, auth_headers):
    """别人的素材 → 403 ``forbidden``，**整批失败**：自己的也不导。"""
    alice = _uid(session_factory)
    theirs = _asset(session_factory, alice, b"alice-only")

    bob_token = _register(client, "bob")
    bob = _uid(session_factory, "bob")
    mine = _asset(session_factory, bob, b"bob-only")

    res = _export(
        client,
        _headers(bob_token),
        [
            {"asset_id": str(mine), "name": "我的"},
            {"asset_id": str(theirs), "name": "别人的"},
        ],
    )
    assert res.status_code == 403
    assert res.json()["code"] == "forbidden"
    # 整批失败 = 没有 zip 响应体，客户端拿不到任何文件
    assert "application/zip" not in res.headers.get("content-type", "")
    assert "X-Exported-Count" not in res.headers


def test_admin_may_export_others(client, session_factory):
    """admin 走与 ``get_asset`` 相同的例外：可以导出他人素材。"""
    _register(client, "alice")
    alice = _uid(session_factory)
    theirs = _asset(session_factory, alice, b"admin-can-take-this")

    with session_factory() as session:
        session.add(
            User(account="root9", password_hash=hash_password("AdminPass123"), role="admin")
        )
        session.commit()
    admin = _headers(_register(client, "root9", "AdminPass123"))

    res = _export(client, admin, [{"asset_id": str(theirs), "name": "接管"}])
    assert res.status_code == 200, res.text
    with _open_zip(res) as zf:
        assert zf.read("接管.png") == b"admin-can-take-this"


# ---------------------------------------------------------------- 5. 跳过


def test_missing_asset_and_lost_file_are_skipped(client, session_factory, auth_headers):
    """素材行不存在 / 文件已丢失 → 跳过并在 ``_导出说明.txt`` 里写原因。"""
    alice = _uid(session_factory)
    kept = _asset(session_factory, alice, b"real-bytes-1", mime="image/png")
    lost = _asset(session_factory, alice, b"gone", mime="audio/wav", write=False)
    ghost = uuid.uuid4()  # 库里根本没有这一行

    res = _export(
        client,
        auth_headers,
        [
            {"asset_id": str(kept), "name": "镜头 01 图片"},
            {"asset_id": str(lost), "name": "镜头 02 音频"},
            {"asset_id": str(ghost), "name": "镜头 03 视频"},
        ],
    )
    assert res.status_code == 200, res.text
    assert res.headers["X-Exported-Count"] == "1"
    assert res.headers["X-Skipped-Count"] == "2"

    with _open_zip(res) as zf:
        # 说明文件排在最后：素材顺序 = 请求顺序，附加文件不插队
        assert zf.namelist() == ["镜头 01 图片.png", NOTE]
        assert zf.read("镜头 01 图片.png") == b"real-bytes-1"
        note = zf.read(NOTE).decode("utf-8")
        # 存在但被跳过的那一项确实没进包
        assert not any("镜头 02" in name for name in zf.namelist())
    assert note.startswith("以下 2 项没有导出：")
    assert "- 镜头 02 音频.wav：素材文件已丢失" in note
    assert "- 镜头 03 视频：素材不存在" in note


def test_all_skipped_is_409_not_empty_zip(client, session_factory, auth_headers):
    """全部跳过 → 409 ``nothing_exported``，不返回空包（空包会骗人）。"""
    alice = _uid(session_factory)
    lost = _asset(session_factory, alice, b"gone", write=False)

    res = _export(
        client,
        auth_headers,
        [{"asset_id": str(lost), "name": "唯一一项"}, {"asset_id": str(uuid.uuid4())}],
    )
    assert res.status_code == 409
    body = res.json()
    assert body["code"] == "nothing_exported"
    assert "素材文件已丢失" in body["message"]
    assert "素材不存在" in body["message"]
    # 不是空 zip：连 zip 的 content-type 都不该出现
    assert "application/zip" not in res.headers.get("content-type", "")


# ---------------------------------------------------------------- 6. 顺序与字节


def test_order_and_bytes_match_request(client, session_factory, auth_headers):
    """``namelist()`` 顺序 = 请求顺序；每条内容与源文件逐字节相等。"""
    alice = _uid(session_factory)
    # 故意让"请求顺序"与"创建顺序"相反，也刻意用非字典序的名字
    third = _asset(session_factory, alice, b"C" * 3, mime="image/png")
    second = _asset(session_factory, alice, bytes(range(256)) * 8, mime="video/mp4")
    first = _asset(session_factory, alice, b"A", mime="image/webp")

    # 期望值按请求顺序写死：名字来自请求、扩展名来自 mime、内容来自各自源文件
    expected = [
        ("第三张.webp", b"A"),
        ("第二段.mp4", bytes(range(256)) * 8),
        ("第一张.png", b"C" * 3),
    ]
    res = _export(
        client,
        auth_headers,
        [
            {"asset_id": str(first), "name": "第三张"},  # 名字与创建顺序故意错开
            {"asset_id": str(second), "name": "第二段"},
            {"asset_id": str(third), "name": "第一张"},
        ],
    )
    assert res.status_code == 200, res.text
    with _open_zip(res) as zf:
        names = zf.namelist()
        assert names == [name for name, _ in expected]
        assert NOTE not in names
        for name, payload in expected:
            assert zf.read(name) == payload
        # 压缩方式确实是 DEFLATED（不是 STORED 的"假压缩"）
        assert zf.getinfo(names[1]).compress_type == zipfile.ZIP_DEFLATED
        # 条目时间取源文件 mtime，而不是 ZipInfo 默认的 1980-01-01
        assert zf.getinfo(names[0]).date_time[0] > 2000


# ---------------------------------------------------------------- 7. 文件名


def test_duplicate_names_get_numeric_suffix(client, session_factory, auth_headers):
    """同名（含同为空名）自动 `` (2)``：否则解压时互相覆盖、静默丢文件。"""
    alice = _uid(session_factory)
    a = _asset(session_factory, alice, b"first", mime="image/png")
    b = _asset(session_factory, alice, b"second", mime="image/png")
    c = _asset(session_factory, alice, b"third", mime="image/png")
    d = _asset(session_factory, alice, b"dup-of-a", mime="image/png")

    res = _export(
        client,
        auth_headers,
        [
            {"asset_id": str(a), "name": "同图"},
            {"asset_id": str(b), "name": "同图"},
            {"asset_id": str(c), "name": "同图"},
            {"asset_id": str(d), "name": "同图"},
        ],
    )
    assert res.status_code == 200, res.text
    with _open_zip(res) as zf:
        assert zf.namelist() == ["同图.png", "同图 (2).png", "同图 (3).png", "同图 (4).png"]
        assert zf.read("同图.png") == b"first"
        assert zf.read("同图 (2).png") == b"second"
        assert zf.read("同图 (3).png") == b"third"
        assert zf.read("同图 (4).png") == b"dup-of-a"


def test_empty_name_falls_back_to_asset_id_and_mime_ext(client, session_factory, auth_headers):
    """空名 → ``asset-<id 前 8 位><ext>``；扩展名按 mime 推，表外格式兜 ``.bin``。"""
    alice = _uid(session_factory)
    audio = _asset(session_factory, alice, b"wav-bytes", mime="audio/wav", kind="audio")
    blob = _asset(session_factory, alice, b"blob-bytes", mime="application/octet-stream")
    mov = _asset(session_factory, alice, b"mov-bytes", mime="video/quicktime", kind="video")

    res = _export(
        client,
        auth_headers,
        [
            {"asset_id": str(audio), "name": "   "},  # 只有空白 = 空
            {"asset_id": str(blob), "name": ""},
            {"asset_id": str(mov), "name": "无扩展名"},
        ],
    )
    assert res.status_code == 200, res.text
    expected = [
        f"asset-{audio.hex[:8]}.wav",
        f"asset-{blob.hex[:8]}.bin",
        "无扩展名.mov",
    ]
    with _open_zip(res) as zf:
        assert zf.namelist() == expected
        assert zf.read(expected[0]) == b"wav-bytes"
        assert zf.read(expected[1]) == b"blob-bytes"


def test_name_cannot_escape_or_carry_separators(client, session_factory, auth_headers):
    """``../``、``/``、``\\`` 一律洗掉：zip 条目名里的分隔符能写成 zip slip。"""
    alice = _uid(session_factory)
    one = _asset(session_factory, alice, b"1", mime="image/png")
    two = _asset(session_factory, alice, b"2", mime="image/png")

    res = _export(
        client,
        auth_headers,
        [
            {"asset_id": str(one), "name": "../etc/passwd"},
            {"asset_id": str(two), "name": "a\\b"},
        ],
    )
    assert res.status_code == 200, res.text
    with _open_zip(res) as zf:
        names = zf.namelist()
    assert len(names) == 2
    # 反斜杠被换成下划线，扩展名照 mime 补
    assert names[1] == "a_b.png"
    # "../etc/passwd" 洗成同一层里的普通名字：目录分隔符与 .. 都没了
    assert names[0].endswith(".png") and "passwd" in names[0]
    for name in names:
        assert "/" not in name and "\\" not in name and ".." not in name


# ---------------------------------------------------------------- 8. 上限


def test_single_file_over_limit_409(monkeypatch, client, session_factory, auth_headers):
    """单文件超限 → 409 ``too_large``，message 带实际字节数。

    上限调成 10 字节而不是造假 200MB：判定走的是同一个 ``size > MAX_FILE_BYTES``
    分支，构造成本从"几十秒 + 200MB 磁盘"降到 11 字节。
    """
    from app.routers import export

    monkeypatch.setattr(export, "MAX_FILE_BYTES", 10)
    alice = _uid(session_factory)
    big = _asset(session_factory, alice, b"x" * 11)
    small = _asset(session_factory, alice, b"x" * 10)  # 正好等于上限：不超

    res = _export(
        client,
        auth_headers,
        [{"asset_id": str(small), "name": "刚好"}, {"asset_id": str(big), "name": "太大"}],
    )
    assert res.status_code == 409
    body = res.json()
    assert body["code"] == "too_large"
    assert "11" in body["message"] and "10" in body["message"]

    # 边界内仍然能导出（证明拒绝的是 11 字节那个，不是所有请求）
    ok = _export(client, auth_headers, [{"asset_id": str(small), "name": "刚好"}])
    assert ok.status_code == 200, ok.text


def test_total_over_limit_409(monkeypatch, client, session_factory, auth_headers):
    """合计超限 → 409 ``too_large``；且是**写 zip 之前**就拒（不返回半个包）。"""
    from app.routers import export

    monkeypatch.setattr(export, "MAX_TOTAL_BYTES", 10)
    alice = _uid(session_factory)
    a = _asset(session_factory, alice, b"123456")  # 6
    b = _asset(session_factory, alice, b"abcdef")  # 6 → 合计 12 > 10

    res = _export(
        client,
        auth_headers,
        [{"asset_id": str(a), "name": "甲"}, {"asset_id": str(b), "name": "乙"}],
    )
    assert res.status_code == 409
    body = res.json()
    assert body["code"] == "too_large"
    assert "10" in body["message"]
    assert "application/zip" not in res.headers.get("content-type", "")


# ---------------------------------------------------------------- 9. 流式


def test_zip_body_is_streamed_in_bounded_chunks(
    monkeypatch, client, session_factory, auth_headers
):
    """响应体必须是**分块**产出的：每次吐出的字节数不超过 ``COPY_CHUNK_BYTES``。

    为什么这条要单独测：把断言只放在 ``resp.content`` 上，无法区分"边压边吐"
    和"先把整包拼成 bytes 再一次性 yield"——两者解压出来一模一样，但 512MB
    上限下后者直接把进程打爆。这里包住 ``_iter_file`` 记录每次产出的块。
    """
    import random

    from app.routers import export

    monkeypatch.setattr(export, "COPY_CHUNK_BYTES", 4096)
    alice = _uid(session_factory)
    # 64KB 随机字节：不可压缩，保证压缩后的包体远大于一块
    big = _asset(session_factory, alice, random.Random(0).randbytes(64 * 1024))

    sizes: list[int] = []
    real_iter = export._iter_file

    def spy(fp, chunk):
        for block in real_iter(fp, chunk):
            sizes.append(len(block))
            yield block

    monkeypatch.setattr(export, "_iter_file", spy)

    res = _export(client, auth_headers, [{"asset_id": str(big), "name": "大图"}])
    assert res.status_code == 200, res.text
    assert len(res.content) > 4096, "包体太小，块数断言会失去意义"
    assert len(sizes) >= 2
    assert max(sizes) <= 4096
    # 分块之后内容仍然完整
    assert sum(sizes) == len(res.content)
    with _open_zip(res) as zf:
        assert zf.namelist() == ["大图.png"]


# ---------------------------------------------------------------- 10. 响应头


def test_response_headers(client, session_factory, auth_headers):
    """``X-Exported-Count`` / ``X-Skipped-Count`` + RFC 5987 中文文件名。"""
    alice = _uid(session_factory)
    real = _asset(session_factory, alice, b"ok", mime="image/png")
    lost = _asset(session_factory, alice, b"gone", write=False)

    res = _export(
        client,
        auth_headers,
        [{"asset_id": str(real), "name": "留"}, {"asset_id": str(lost), "name": "丢"}],
    )
    assert res.status_code == 200
    assert res.headers["X-Exported-Count"] == "1"
    assert res.headers["X-Skipped-Count"] == "1"

    disposition = res.headers["Content-Disposition"]
    assert disposition.startswith("attachment;")
    assert "filename*=UTF-8''" in disposition
    encoded = disposition.split("filename*=UTF-8''", 1)[1]
    assert unquote(encoded).startswith("华埠导出-")
    assert unquote(encoded).endswith(".zip")


def test_cors_exposes_export_count_headers():
    """跨源时浏览器要能读到两个计数头，否则前端永远显示"跳过 0 项"。

    CORS 默认只放行简单响应头；不显式 expose，`response.headers.get('X-Skipped-Count')`
    在跨源场景下就是 null，与压缩包里「_导出说明.txt」的内容自相矛盾。
    """
    from app.main import app

    cors = [m for m in app.user_middleware if "CORSMiddleware" in str(m)]
    assert cors, "应用应当挂了 CORSMiddleware"
    exposed = cors[0].kwargs.get("expose_headers") or []
    assert "X-Exported-Count" in exposed
    assert "X-Skipped-Count" in exposed
