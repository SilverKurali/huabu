"""剧本文档上传（``POST /api/upload/document``）：格式判定、解码、双检与边界。

为什么这组用例长这样
------------------
这个端点的风险全在"看起来成功了"：一个 GBK 剧本按 UTF-8 硬解、一个改了扩展名的
``.docx``、一个 5MB 的乱码文件——它们都能返回 201 并把内容插进文本节点，用户只会
觉得"上传完就坏了"。所以每条规则都**两个方向**：能读的必须真读对（连字节一起核），
不能读的必须给出能看懂的原因码。

期望值一律在测试里独立算（``"剧本正文".encode("gb18030")`` 这种），不拿被测模块的
常量回凑——否则表写错了测试会跟着一起错。
"""

import pytest

from app.body_limit import DOC_UPLOAD_LIMIT, MiB, limit_for
from app.routers.upload import MAX_DOC_MB, sniff_binary_document

#: 一集短剧的剧本片段（中文，UTF-8 里每字 3 字节，GB18030 里 2 字节）
SCRIPT = "第1集\n场1 日 内 咖啡馆\n林晚：你迟到了。\n顾言：路上堵。\n"


def _upload(client, headers, data: bytes, name="剧本.txt", mime="text/plain"):
    return client.post(
        "/api/upload/document", headers=headers, files={"file": (name, data, mime)}
    )


def _fetch(client, headers, asset_id):
    return client.get(f"/api/assets/{asset_id}", headers=headers)


def test_upload_plain_text_roundtrips(client, auth_headers):
    """UTF-8 纯文本：入库、读回、字节与内容逐字一致，且按 text/* 渲染。"""
    data = SCRIPT.encode("utf-8")
    res = _upload(client, auth_headers, data, name="第一集.txt")
    assert res.status_code == 201, res.text
    body = res.json()

    assert body["kind"] == "text"
    assert body["mime"] == "text/plain; charset=utf-8"
    assert body["chars"] == len(SCRIPT)
    assert body["encoding"] == "utf-8"
    assert body["bytes"] == len(data)
    assert body["head"] == SCRIPT[:4000]

    got = _fetch(client, auth_headers, body["asset_id"])
    assert got.status_code == 200
    # 前端 useAsset 只把 text/* 当正文渲染；下游 worker 也按 UTF-8 解码
    assert got.headers["content-type"].startswith("text/plain")
    assert got.text == SCRIPT


def test_gbk_script_is_transcoded_to_utf8(client, auth_headers):
    """GBK 剧本（中文 Windows 的常态）：解对了，而且**落盘改成 UTF-8**。

    只断言"能上传"是不够的：留原字节的话，前端按 UTF-8 渲染、worker 按 UTF-8
    解码，用户看到的就是乱码。这里直接读回字节核。
    """
    data = SCRIPT.encode("gb18030")
    assert data != SCRIPT.encode("utf-8")  # 前提：两种编码的字节确实不同

    res = _upload(client, auth_headers, data, name="剧本-国标.txt")
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["encoding"] == "gb18030"
    assert body["chars"] == len(SCRIPT)
    assert body["bytes"] == len(SCRIPT.encode("utf-8"))

    got = _fetch(client, auth_headers, body["asset_id"])
    assert got.content == SCRIPT.encode("utf-8")
    assert got.text == SCRIPT


def test_bom_utf16_is_decoded(client, auth_headers):
    """带 BOM 的 UTF-16LE（Windows 记事本"Unicode"）：靠 BOM 认出编码。"""
    data = b"\xff\xfe" + SCRIPT.encode("utf-16-le")
    res = _upload(client, auth_headers, data, name="剧本-u16.txt")
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["encoding"] == "utf-16-le"
    assert body["chars"] == len(SCRIPT)
    assert _fetch(client, auth_headers, body["asset_id"]).text == SCRIPT


def test_crlf_is_normalized(client, auth_headers):
    """Windows 换行归一成 LF：否则节点里的行数统计与按行切分都会多算。"""
    data = "场1\r\n场2\r\n".encode("utf-8")
    res = _upload(client, auth_headers, data, name="剧本-crlf.txt")
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["chars"] == len("场1\n场2\n")
    assert _fetch(client, auth_headers, body["asset_id"]).text == "场1\n场2\n"


def test_uppercase_extension_is_accepted(client, auth_headers):
    """``剧本.TXT``：扩展名必须先归一成小写再查表，Windows 上这种文件名很常见。"""
    res = _upload(client, auth_headers, SCRIPT.encode("utf-8"), name="剧本.TXT")
    assert res.status_code == 201, res.text
    assert res.json()["chars"] == len(SCRIPT)


def test_missing_extension_falls_back_to_mime(client, auth_headers):
    """没有扩展名时按声明的 MIME 兜底（浏览器对无后缀文件只会给 MIME）。"""
    res = _upload(client, auth_headers, SCRIPT.encode("utf-8"), name="剧本", mime="text/plain")
    assert res.status_code == 201, res.text
    assert res.json()["chars"] == len(SCRIPT)


def test_extension_wins_over_wrong_mime(client, auth_headers):
    """扩展名优先：``.md`` 被错误报成 octet-stream 时仍按 md 收（上游踩过的坑）。"""
    res = _upload(
        client,
        auth_headers,
        "# 分镜表\n".encode("utf-8"),
        name="分镜.md",
        mime="application/octet-stream",
    )
    assert res.status_code == 201, res.text
    assert res.json()["chars"] == len("# 分镜表\n")


@pytest.mark.parametrize("ext", ["srt", "vtt", "ass", "ssa", "csv", "json"])
def test_curated_extensions_accepted(client, auth_headers, ext):
    """字幕与配置类是短剧的实际输入，逐个确认在白名单里。"""
    res = _upload(client, auth_headers, b"1\n00:00:01,000 --> 00:00:02,000\nhi\n", name=f"a.{ext}")
    assert res.status_code == 201, f"{ext} 应当被接受：{res.text}"


def test_unknown_extension_lists_what_is_supported(client, auth_headers):
    """未知扩展名显式拒绝，并把支持列表回给用户（不能只说"上传失败"）。"""
    res = _upload(client, auth_headers, b"hello", name="剧本.xyz")
    assert res.status_code == 400
    detail = res.json()
    assert detail["code"] == "unsupported_document"
    for ext in ("txt", "md", "srt"):
        assert ext in detail["message"]


def test_binary_document_extension_says_stage_two(client, auth_headers):
    """``.docx`` 明确说"这一版还不能读"，而不是含糊的"不支持"。"""
    res = _upload(client, auth_headers, b"PK\x03\x04rest", name="剧本.docx")
    assert res.status_code == 400
    detail = res.json()
    assert detail["code"] == "unsupported_binary_document"
    assert "docx" in detail["message"]


def test_renamed_binary_is_rejected_by_magic(client, auth_headers):
    """``.doc`` 改名成 ``.txt``：扩展名过得去，魔数过不去。"""
    doc_bytes = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 512
    res = _upload(client, auth_headers, doc_bytes, name="剧本.txt")
    assert res.status_code == 400
    detail = res.json()
    assert detail["code"] == "invalid_content"
    assert "OLE2" in detail["message"]


def test_binary_guard_rejects_nul_bytes(client, auth_headers):
    """既不是已知魔数、又满是 NUL 的文件同样要挡（二进制护栏）。"""
    res = _upload(client, auth_headers, b"abc\x00\x00def", name="剧本.txt")
    assert res.status_code == 400
    assert res.json()["code"] == "binary_content"


def test_undecodable_bytes_fail_explicitly(client, auth_headers):
    """既不是 UTF-8 也不是 GB18030：明说解不开，不要"尽力而为"出乱码。"""
    res = _upload(client, auth_headers, b"\xff\xff\xff\x81\x40\xff", name="剧本.txt")
    assert res.status_code == 400
    assert res.json()["code"] == "undecodable"


def test_empty_file_rejected(client, auth_headers):
    res = _upload(client, auth_headers, b"", name="剧本.txt")
    assert res.status_code == 400
    assert res.json()["code"] == "empty"


def test_document_is_stored_as_text_asset_not_library_kind(client, auth_headers):
    """存成 ``kind="text"``：下游 ``_load_references`` 认它，素材库不认它。"""
    res = _upload(client, auth_headers, SCRIPT.encode("utf-8"), name="剧本.txt")
    assert res.status_code == 201
    asset_id = res.json()["asset_id"]

    # GET /api/library 返回的是数组（response_model=list[LibraryItem]），参数是 limit 不是 page_size
    listed = client.get("/api/library", headers=auth_headers, params={"limit": 500})
    assert listed.status_code == 200
    assert isinstance(listed.json(), list)
    assert asset_id not in {item["id"] for item in listed.json()}

    # 按 kind=text 主动去查也查不到（素材库那边只认 image/audio/video）
    filtered = client.get("/api/library", headers=auth_headers, params={"kind": "text"})
    assert filtered.status_code == 200
    assert filtered.json() == []


def test_sniff_binary_document_labels():
    """魔数识别本身（含"认不出就是 None"的反方向）。"""
    assert sniff_binary_document(b"%PDF-1.7") == "PDF"
    assert sniff_binary_document(b"PK\x03\x04") == "ZIP 容器（docx / xlsx / pptx / epub）"
    assert sniff_binary_document(b"{\\rtf1\\ansi") == "RTF"
    assert sniff_binary_document(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") == "OLE2 容器（doc / xls / ppt）"
    assert sniff_binary_document(SCRIPT.encode("utf-8")) is None


def test_body_limit_covers_document_endpoint():
    """ASGI 层的闸要认得这个路径，否则 5MB 剧本会在解析前被 4MB 默认值 413 掉。"""
    assert MAX_DOC_MB == 5
    assert limit_for("/api/upload/document") == DOC_UPLOAD_LIMIT == 5 * MiB + 1 * MiB
    assert limit_for("/api/upload/document/extra") == DOC_UPLOAD_LIMIT
    # 反向：别的路径不受影响
    assert limit_for("/api/canvas/canvas-1") == 4 * MiB


def test_oversized_document_reports_the_limit(client, auth_headers):
    """超限要说出上限是多少（"6000000 字节"这类），不是光秃秃一个 413。"""
    big = b"a" * (DOC_UPLOAD_LIMIT + 1024)
    res = _upload(client, auth_headers, big, name="剧本.txt")
    assert res.status_code == 413
    detail = res.json()
    assert detail["code"] == "request_too_large"
    assert detail["limit_bytes"] == DOC_UPLOAD_LIMIT
    assert "6MB" in detail["message"]
