"""上传的**真正**有界内存 + 原子落盘回归。

三个必须成立的性质（旧实现一条都不成立，所以这些用例先红后绿）：

1. 405/413 级别的拒绝发生在 multipart 解析**之前**（ASGI 层按路径限死），
   不是端点先 ``await file.read()`` 把整包收进内存再判大小；
2. 端点分块读取（每次请求量 <= ``CHUNK_BYTES``），累计计数越界即中止；
3. 落盘走"同盘临时文件 → ``os.replace`` 原子改名"，失败/提交异常/取消都不留
   临时文件或孤儿产物。

512MB 视频的合法路径与既有响应字段（asset_id/kind/mime/bytes/filename）保持不变，
由 ``tests/test_studio_uploads.py`` 继续覆盖。
"""

import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.body_limit import BodySizeLimitMiddleware
from app.db import get_session
from app.main import app
from app.models import Asset

PNG_HEAD = b"\x89PNG\r\n\x1a\n"
MINIMAL_MP4_HEAD = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2\x00\x00\x00\x08free"


def _png(size: int) -> bytes:
    return PNG_HEAD + b"\x00" * (size - len(PNG_HEAD))


def _temp_files(asset_dir):
    return sorted(p.name for p in asset_dir.glob(".upload-*"))


def _all_files(asset_dir):
    return sorted(p.name for p in asset_dir.iterdir()) if asset_dir.exists() else []


# ---------------- 1. ASGI 层：解析前拒绝 ----------------


def test_body_limit_rejects_declared_oversize_before_parsing(
    client, session_factory, tmp_path, auth_headers
):
    """Content-Length 超限 → 413，且一个字节都不读、不写库、不留文件。"""
    big = _png(12 * 1024 * 1024)  # 超过 /api/upload/image 的 10MB+1MB 上限
    res = client.post(
        "/api/upload/image",
        headers=auth_headers,
        files={"file": ("big.png", big, "image/png")},
    )
    assert res.status_code == 413
    body = res.json()
    assert body["code"] == "request_too_large"
    assert body["limit_bytes"] > 0
    with session_factory() as session:
        assert session.scalar(select(Asset).where(Asset.kind == "image")) is None
    assert _all_files(tmp_path / "assets") == []


def test_body_limit_raises_http_413_from_receive_without_content_length():
    """没有 Content-Length（chunked/伪造）时：从 receive 抛 HTTPException(413)。

    这里断言的是"抛 413"而不是"自己发 413"：只有 HTTPException 才能穿透
    FastAPI 的 body 解析（它 `except HTTPException: raise`，其它异常会被包成 400），
    从而保证**端点不会被执行**。
    """
    received = {"count": 0}
    body_seen = {"bytes": 0}

    async def app_reading_body(scope, receive, send):  # pragma: no cover - 走到就是失败
        while True:
            message = await receive()  # 越过上限的那一次会抛 HTTPException
            body_seen["bytes"] += len(message.get("body") or b"")
            received["count"] += 1
            if not message.get("more_body"):
                break
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def receive():
        return {"type": "http.request", "body": b"x" * 8, "more_body": True}

    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    middleware = BodySizeLimitMiddleware(
        app_reading_body, path_limits=(("/api/upload/image", 10),)
    )
    scope = {"type": "http", "method": "POST", "path": "/api/upload/image", "headers": []}

    import asyncio

    from fastapi import HTTPException

    with pytest.raises(HTTPException) as excinfo:
        asyncio.run(middleware(scope, receive, send))
    assert excinfo.value.status_code == 413
    assert excinfo.value.detail["code"] == "request_too_large"
    # 10 字节上限 / 每次 8 字节：第二次就超了，绝不可能把整条流读完
    assert received["count"] <= 2
    # 关键不变量：进入应用 body 的字节数永远不超过上限（越过的那一刻直接抛断）
    assert body_seen["bytes"] <= 10
    assert sent == []


def test_body_limit_ignores_forged_small_content_length():
    """声明 2 字节、实际几十 MB 的伪造长度同样被流式计数拦住。"""

    async def app_reading_body(scope, receive, send):  # pragma: no cover
        while True:
            message = await receive()
            if not message.get("more_body"):
                break
        await send({"type": "http.response.start", "status": 200, "headers": []})

    chunks = [b"y" * 1024 for _ in range(64)]  # 64KB 实际字节
    state = {"i": 0}

    async def receive():
        i = state["i"]
        state["i"] += 1
        body = chunks[i] if i < len(chunks) else b""
        return {"type": "http.request", "body": body, "more_body": i < len(chunks) - 1}

    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    middleware = BodySizeLimitMiddleware(app_reading_body, path_limits=(("/x", 4096),))
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/x",
        "headers": [(b"content-length", b"2")],  # 伪造的声明长度
    }

    import asyncio

    from fastapi import HTTPException

    with pytest.raises(HTTPException) as excinfo:
        asyncio.run(middleware(scope, receive, send))
    assert excinfo.value.status_code == 413


def test_limit_for_covers_video_and_defaults():
    from app.body_limit import DEFAULT_LIMIT, limit_for

    assert limit_for("/api/upload/video") == 512 * 1024 * 1024 + 1024 * 1024
    assert limit_for("/api/upload/image") == 10 * 1024 * 1024 + 1024 * 1024
    assert limit_for("/api/projects/p1/canvas") == DEFAULT_LIMIT
    # 前缀不能被别的路径蹭到
    assert limit_for("/api/upload/videox") == DEFAULT_LIMIT


# ---------------- 2. 端点分块读取（内存上界） ----------------


def test_upload_reads_in_chunks_never_whole_file(
    monkeypatch, client, session_factory, auth_headers
):
    """记录每次 ``UploadFile.read`` 请求的字节数：必须是分块，且块大小有上限。"""
    from starlette.datastructures import UploadFile

    monkeypatch.setattr("app.routers.upload.CHUNK_BYTES", 1024)
    requested: list[int | None] = []
    real_read = UploadFile.read

    async def spy_read(self, size: int = -1):
        requested.append(size)
        return await real_read(self, size)

    monkeypatch.setattr(UploadFile, "read", spy_read)

    payload = _png(4000)  # 4 块
    res = client.post(
        "/api/upload/image", headers=auth_headers, files={"file": ("a.png", payload, "image/png")}
    )
    assert res.status_code == 201, res.text
    # 旧实现是 `await file.read()`（size=-1，一次吞完）；这里必须全是"有界块"
    assert requested and all(size is not None and 0 < size <= 1024 for size in requested)
    assert len(requested) >= 2


def test_upload_over_limit_leaves_no_temp_file(
    monkeypatch, client, tmp_path, session_factory, auth_headers
):
    monkeypatch.setattr("app.routers.upload.MAX_IMAGE_MB", 1)
    payload = _png(1536 * 1024)  # 1.5MB > 1MB，但小于 ASGI 层 11MB 上限
    res = client.post(
        "/api/upload/image", headers=auth_headers, files={"file": ("big.png", payload, "image/png")}
    )
    assert res.status_code == 400
    assert res.json()["code"] == "too_large"
    assert _all_files(tmp_path / "assets") == []
    with session_factory() as session:
        assert session.scalar(select(Asset)) is None


def test_magic_mismatch_rejected_and_cleaned(client, tmp_path, session_factory, auth_headers):
    res = client.post(
        "/api/upload/image",
        headers=auth_headers,
        files={"file": ("fake.png", MINIMAL_MP4_HEAD, "image/png")},
    )
    assert res.status_code == 400
    assert res.json()["code"] == "invalid_content"
    assert _all_files(tmp_path / "assets") == []
    with session_factory() as session:
        assert session.scalar(select(Asset)) is None


def test_upload_stores_exact_bytes_with_atomic_rename(
    monkeypatch, client, tmp_path, auth_headers
):
    monkeypatch.setattr("app.routers.upload.CHUNK_BYTES", 512)
    payload = _png(3000) + b"tail-marker"
    res = client.post(
        "/api/upload/image", headers=auth_headers, files={"file": ("a.png", payload, "image/png")}
    )
    assert res.status_code == 201
    body = res.json()
    assert body["bytes"] == len(payload)
    assert _temp_files(tmp_path / "assets") == []
    stored = [p for p in (tmp_path / "assets").iterdir() if not p.name.startswith(".upload-")]
    assert len(stored) == 1
    assert stored[0].read_bytes() == payload


def test_commit_failure_removes_promoted_file(session_factory, monkeypatch, tmp_path):
    """数据库提交失败时，已改名落盘的文件必须被删掉（不留孤儿产物）。"""

    class FailingCommitSession:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def commit(self):
            raise RuntimeError("commit boom")

    def failing_factory():
        with session_factory() as session:
            yield FailingCommitSession(session)

    app.dependency_overrides[get_session] = failing_factory
    try:
        with TestClient(app, raise_server_exceptions=False) as c:
            # 先登录拿 token（登录也用同一个 session 代理，所以单独放开注册/登录）
            app.dependency_overrides.pop(get_session, None)
            c.post("/api/auth/register", json={"account": "dana", "password": "secret123"})
            token = c.post(
                "/api/auth/login", json={"account": "dana", "password": "secret123"}
            ).json()["token"]
            app.dependency_overrides[get_session] = failing_factory
            res = c.post(
                "/api/upload/image",
                headers={"Authorization": f"Bearer {token}"},
                files={"file": ("a.png", _png(2048), "image/png")},
            )
            assert res.status_code >= 500
    finally:
        app.dependency_overrides.pop(get_session, None)
    assert _all_files(tmp_path / "assets") == []


# ---------------- 3. 真实 FastAPI 集成：分块（无 Content-Length）超限必须是 413 ----------------

BOUNDARY = "----leadboundary9f2a"


def _chunked_multipart(payload: bytes, filename="a.png", mime="image/png"):
    head = (
        f"--{BOUNDARY}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: {mime}\r\n\r\n"
    ).encode()
    tail = f"\r\n--{BOUNDARY}--\r\n".encode()
    body = head + payload + tail
    # 用迭代器喂 body：httpx 不发 Content-Length，走 Transfer-Encoding: chunked
    def chunks():
        for i in range(0, len(body), 4096):
            yield body[i : i + 4096]

    return chunks, {"content-type": f"multipart/form-data; boundary={BOUNDARY}"}


def _small_path_limits(monkeypatch, limit=4096):
    monkeypatch.setattr(
        "app.body_limit.PATH_LIMITS", (("/api/upload/image", limit),)
    )


def test_real_fastapi_chunked_over_limit_returns_413(
    client, auth_headers, tmp_path, session_factory, monkeypatch
):
    """真实 FastAPI + File 解析路径下的超限必须 413。

    曾经的坑：ASGI 层从 receive 里抛异常 → FastAPI 把任何 body 解析异常
    统一包成 400「There was an error parsing the body」，客户端看到的不是
    「文件太大」。fake-ASGI 单测发现不了，必须走真实 app。
    """
    _small_path_limits(monkeypatch, 8192)
    chunks, headers = _chunked_multipart(b"\x89PNG\r\n\x1a\n" + b"\x00" * 65536)
    res = client.post("/api/upload/image", headers={**auth_headers, **headers}, content=chunks())
    assert res.status_code == 413, (res.status_code, res.text[:200])
    assert res.json()["code"] == "request_too_large"
    assert _all_files(tmp_path / "assets") == []
    with session_factory() as session:
        assert session.scalar(select(Asset)) is None


def test_real_fastapi_chunked_within_limit_still_works(client, auth_headers, monkeypatch):
    _small_path_limits(monkeypatch, 32 * 1024)
    chunks, headers = _chunked_multipart(_png(2048))
    res = client.post("/api/upload/image", headers={**auth_headers, **headers}, content=chunks())
    assert res.status_code == 201, res.text
    assert res.json()["bytes"] == 2048


# ---------------- 4. 上传路径：解析前先要求有效 Bearer ----------------

UPLOAD_NO_AUTH = (
    ("/api/upload/image", "image/png"),
    ("/api/upload/audio", "audio/mpeg"),
    ("/api/upload/video", "video/mp4"),
)


@pytest.mark.parametrize("path,mime", UPLOAD_NO_AUTH)
def test_upload_requires_valid_bearer_before_body(
    client, path, mime, tmp_path, session_factory, monkeypatch
):
    """没登录也要先被拒：不能让解析器先吃下 512MB 再回 401。"""
    _small_path_limits(monkeypatch, 8192)
    chunks, headers = _chunked_multipart(b"\x00" * 65536, mime=mime)
    res = client.post(path, headers=headers, content=chunks())
    assert res.status_code == 401, (res.status_code, res.text[:200])
    assert res.json()["code"] == "unauthorized"
    assert _all_files(tmp_path / "assets") == []
    with session_factory() as session:
        assert session.scalar(select(Asset)) is None


def test_upload_rejects_forged_bearer_before_body(client, monkeypatch):
    _small_path_limits(monkeypatch, 8192)
    chunks, headers = _chunked_multipart(b"\x00" * 65536)
    res = client.post(
        "/api/upload/image",
        headers={**headers, "Authorization": "Bearer not-a-real-token"},
        content=chunks(),
    )
    assert res.status_code == 401
    assert res.json()["code"] == "unauthorized"


def test_early_auth_middleware_never_reads_body():
    """ASGI 层直接证明：未认证请求连一个字节都不读。"""
    import asyncio

    from app.early_auth import EarlyBearerMiddleware

    read_calls = []

    async def app(scope, receive, send):  # pragma: no cover - 走到就是越权
        await receive()
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def receive():
        read_calls.append(1)
        return {"type": "http.request", "body": b"x", "more_body": False}

    sent = []

    async def send(message):
        sent.append(message)

    middleware = EarlyBearerMiddleware(app)
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/upload/video",
        "headers": [(b"content-type", b"multipart/form-data; boundary=x")],
    }
    asyncio.run(middleware(scope, receive, send))
    assert read_calls == []
    start = next(m for m in sent if m["type"] == "http.response.start")
    assert start["status"] == 401


def test_early_auth_middleware_ignores_non_upload_paths():
    import asyncio

    from app.early_auth import EarlyBearerMiddleware

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok", "more_body": False})

    sent = []

    async def send(message):
        sent.append(message)

    async def receive():  # pragma: no cover
        return {"type": "http.request", "body": b"", "more_body": False}

    middleware = EarlyBearerMiddleware(app)
    scope = {"type": "http", "method": "GET", "path": "/api/health", "headers": []}
    asyncio.run(middleware(scope, receive, send))
    assert next(m for m in sent if m["type"] == "http.response.start")["status"] == 200


# ---------------- 5. 超限必须"端点零执行"，不能靠改响应掩盖已发生的写入 ----------------

MARKER = "synthetic-marker-must-not-persist"


def _chunked_json_then_spaces(body_prefix: bytes, filler_chunks: int = 5):
    def chunks():
        yield body_prefix
        for _ in range(filler_chunks):
            yield b" " * (1024 * 1024)

    return chunks


def test_json_write_endpoint_does_not_mutate_when_body_over_limit(
    client, auth_headers, session_factory, monkeypatch
):
    """合法 JSON 前缀 + 超限空白尾巴：必须 413，且项目**没有**被创建。

    这正是"喂空 body 结束 + 拦响应"旧实现的洞：截断后的 body 仍然合法，
    端点先写库、中间件再把响应改成 413，客户端看到被拒而数据已改。
    """
    from app.models import Project

    monkeypatch.setattr("app.body_limit.PATH_LIMITS", (("/api/projects", 8192),))
    payload = json.dumps({"name": MARKER}).encode("utf-8")
    with session_factory() as session:
        before = session.query(Project).count()

    res = client.post(
        "/api/projects",
        headers={**auth_headers, "content-type": "application/json"},
        content=_chunked_json_then_spaces(payload)(),
    )
    assert res.status_code == 413, (res.status_code, res.text[:200])
    assert res.json()["code"] == "request_too_large"

    with session_factory() as session:
        assert session.query(Project).count() == before, "413 之后不得留下任何新行"
        assert session.query(Project).filter(Project.name == MARKER).count() == 0
    listed = client.get("/api/projects", headers=auth_headers).json()
    assert all(item["name"] != MARKER for item in listed)


def test_multipart_with_valid_part_then_oversize_tail_creates_nothing(
    client, auth_headers, tmp_path, session_factory, monkeypatch
):
    """完整合法 part + 超限尾巴：parser 已经能产出文件，也绝不能落素材。"""
    _small_path_limits(monkeypatch, 8192)
    head = (
        f"--{BOUNDARY}\r\n"
        'Content-Disposition: form-data; name="file"; filename="a.png"\r\n'
        "Content-Type: image/png\r\n\r\n"
    ).encode()
    tail = f"\r\n--{BOUNDARY}--\r\n".encode()

    def chunks():
        yield head + _png(1024) + tail  # 一个**完整合法**的 part
        for _ in range(3):
            yield b" " * (1024 * 1024)  # 之后的超限尾巴

    res = client.post(
        "/api/upload/image",
        headers={**auth_headers, "content-type": f"multipart/form-data; boundary={BOUNDARY}"},
        content=chunks(),
    )
    assert res.status_code == 413, (res.status_code, res.text[:200])
    with session_factory() as session:
        assert session.scalar(select(Asset)) is None
    assert _all_files(tmp_path / "assets") == []


def test_content_length_precheck_also_skips_endpoint(client, auth_headers, session_factory, monkeypatch):
    """快路径（声明长度超限）同样不能执行端点。"""
    from app.models import Project

    monkeypatch.setattr("app.body_limit.PATH_LIMITS", (("/api/projects", 1024),))
    with session_factory() as session:
        before = session.query(Project).count()
    res = client.post(
        "/api/projects",
        headers={**auth_headers, "content-type": "application/json"},
        content=json.dumps({"name": "x" * 4096}).encode(),
    )
    assert res.status_code == 413
    with session_factory() as session:
        assert session.query(Project).count() == before
