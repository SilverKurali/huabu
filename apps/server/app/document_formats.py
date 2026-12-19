"""文档格式表与纯文本解码（上传通道的「文档」类）。

出处
----
格式表与解码策略移植自 Toonflow-app 的 ``apps/server/src/lib/documentFormats.ts``
（``MIT License, Copyright (c) 2026 HBAI-Ltd``）。命名、注释与错误文案按本仓库风格
重写（蛇形命名、中文说明）；逻辑保持等价，改动处见函数文档。

为什么单独一个模块
------------------
上传通道原先只收 image / audio / video，短剧用户的剧本是 ``.txt`` / ``.md`` / ``.csv``，
只能复制粘贴。这里给出**「扩展名 ↔ MIME」的单一事实来源**与**解字节成文本的顺序**，
两者都是踩过坑的地方：

- ``.docm`` / ``.xlsm`` / ``.pptm`` / ``.ppsx`` / ``.epub`` 这类扩展名最容易在
  「只列了常见几种」的表里被漏掉；
- 中文 Windows 上的剧本十有八九是 **GBK** 而不是 UTF-8，按 UTF-8 硬解出来是乱码，
  用户会直接判定"这个功能坏了"。

阶段 1 的范围（改动前先读）
--------------------------
- **只读纯文本类**：即 :data:`TEXT_FORMATS` 里的 22 种。``.docx`` / ``.pdf`` /
  ``.xls`` 等二进制文档要真能读得在 Python 侧做抽取，那是**阶段 2**的事（候选库比对
  见 ``docs/verification``）；本文件只保留它们的 MIME 映射（:data:`DOCUMENT_FORMATS`）
  供阶段 2 复用，**阶段 1 一个都不读**。
- **故意不收**（三条都写在这儿，免得以后有人"顺手补上"）：

  1. **源代码后缀**（``.py`` / ``.rs`` / ``.go`` / ``.ps1`` …）。一个面向短剧创作的
     产品没有任何理由让人上传任意源码，那只是凭空多一类可执行内容的落盘面。
  2. ``.html`` / ``.htm``。它是标记语言不是文本：原样塞进文本节点出来的是满屏标签。
  3. ``.rtf``。同上，且 RTF 的控制字（``\\rtf1\\ansi…``）比 HTML 更难剥。标签剥离
     属于阶段 2 的真抽取器，不该在这里用正则临时糊一把。

- **未知扩展名显式拒绝**，并把支持列表回给用户：不静默当文本收下，也不给一句
  "上传失败"让人猜。
"""

from __future__ import annotations

from dataclasses import dataclass

#: 纯文本类格式：扩展名 → 规范 MIME。
#:
#: 收的都是「用户手里真会有的创作/配置/字幕文件」。字幕三兄弟
#: （``srt`` / ``vtt`` / ``ass`` / ``ssa``）是短剧、漫剧的处理主路径，不能漏。
TEXT_FORMATS: dict[str, str] = {
    "txt": "text/plain",
    "md": "text/markdown",
    "markdown": "text/markdown",
    "csv": "text/csv",
    "tsv": "text/tab-separated-values",
    "json": "application/json",
    "jsonl": "application/x-ndjson",
    "xml": "application/xml",
    "yaml": "application/yaml",
    "yml": "application/yaml",
    "toml": "application/toml",
    "ini": "text/plain",
    "cfg": "text/plain",
    "conf": "text/plain",
    "env": "text/plain",
    "properties": "text/plain",
    "log": "text/plain",
    "rst": "text/x-rst",
    "adoc": "text/asciidoc",
    "srt": "application/x-subrip",
    "vtt": "text/vtt",
    "ass": "text/x-ssa",
    "ssa": "text/x-ssa",
}

#: 二进制文档格式：扩展名 → 规范 MIME。
#:
#: **阶段 1 只用来识别并给出「这是文档，但还不能读」的明确提示**，不解析内容。
#: 表照上游原样保留（21 条），阶段 2 接 ``mammoth`` / ``pypdf`` 时不用再补一遍。
DOCUMENT_FORMATS: dict[str, str] = {
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "docm": "application/vnd.ms-word.document.macroEnabled.12",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
    "xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
    "ppt": "application/vnd.ms-powerpoint",
    "pps": "application/vnd.ms-powerpoint",
    "pot": "application/vnd.ms-powerpoint",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    "ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
    "ppsm": "application/vnd.ms-powerpoint.slideshow.macroEnabled.12",
    "odt": "application/vnd.oasis.opendocument.text",
    "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "odp": "application/vnd.oasis.opendocument.presentation",
    "rtf": "application/rtf",
    "epub": "application/epub+zip",
    "csv": "text/csv",
    "pdf": "application/pdf",
}

#: MIME → 扩展名（纯文本类）。``TEXT_FORMATS`` 里多个扩展名共用一个 MIME 时取先出现的，
#: 这样 ``text/markdown`` 归一成 ``md``、``application/yaml`` 归一成 ``yaml``。
TEXT_MIME_EXT: dict[str, str] = {}
for _ext, _mime in TEXT_FORMATS.items():
    TEXT_MIME_EXT.setdefault(_mime, _ext)
del _ext, _mime

#: 浏览器/系统常报的别名 MIME。没有这张表，``text/x-markdown`` 这类声明会被判成未知格式。
TEXT_MIME_ALIAS: dict[str, str] = {
    "text/x-markdown": "text/markdown",
    "text/x-yaml": "application/yaml",
    "application/x-yaml": "application/yaml",
    "text/yaml": "application/yaml",
    "application/toml": "application/toml",
    "text/x-toml": "application/toml",
    "application/x-ndjson": "application/x-ndjson",
    "application/jsonlines": "application/x-ndjson",
    "application/xml": "application/xml",
    "text/xml": "application/xml",
    "application/x-subrip": "application/x-subrip",
    "text/srt": "application/x-subrip",
    "application/x-ssa": "text/x-ssa",
    "text/x-ass": "text/x-ssa",
    "text/x-rst": "text/x-rst",
    "application/x-properties": "text/plain",
    "text/x-ini": "text/plain",
}

#: MIME → 扩展名（二进制文档），阶段 1 只用于给出明确提示。
DOCUMENT_MIME_EXT: dict[str, str] = {}
for _ext, _mime in DOCUMENT_FORMATS.items():
    if _mime not in TEXT_FORMATS.values():
        DOCUMENT_MIME_EXT.setdefault(_mime, _ext)
del _ext, _mime

#: BOM 表：**长的放前面**。``\\xff\\xfe\\x00\\x00`` 是 UTF-32LE，若先匹配 ``\\xff\\xfe``
#: 就会被误判成 UTF-16LE，解出来每个字符前面多一个 NUL。
_BOMS: tuple[tuple[bytes, str], ...] = (
    (b"\xff\xfe\x00\x00", "utf-32-le"),
    (b"\x00\x00\xfe\xff", "utf-32-be"),
    (b"\xef\xbb\xbf", "utf-8-sig"),
    (b"\xff\xfe", "utf-16-le"),
    (b"\xfe\xff", "utf-16-be"),
)

#: 无 BOM 时的解码尝试顺序。GB18030 是 GBK/GB2312 的超集，中文剧本的兜底就在这里。
_NO_BOM_CODECS: tuple[str, ...] = ("utf-8", "gb18030")

#: 允许出现的控制字符（制表、换行、回车、换页、垂直制表），其余控制字符算「看着像二进制」。
_TEXT_CONTROL_BYTES = frozenset((0x09, 0x0A, 0x0C, 0x0D, 0x0B))

#: 控制字符占比超过这个比例就判定为二进制。5% 远高于正常文本（正常文本通常 0%），
#: 又低到能抓住「改了个扩展名的 .doc」这类手滑。
BINARY_CONTROL_RATIO = 0.05


class DocumentDecodeError(ValueError):
    """解不出文本。``code`` 供接口层映射成 400 的错误码，``message`` 给人看。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class DecodedText:
    """解码结果：正文 + 实际用的编码（写进日志便于排查乱码投诉）。"""

    text: str
    encoding: str


def normalize_mime(value: str | None) -> str:
    """MIME 归一：去掉 ``;charset=…`` 之类的参数、去空白、转小写。"""
    if not value:
        return ""
    return value.split(";", 1)[0].strip().lower()


def extension_of(filename: str | None) -> str:
    """取文件名扩展名（小写、不带点）。没有扩展名返回空串。

    **必须转小写**：Windows 上 ``剧本.TXT`` 很常见，大小写不归一这张表就形同虚设。
    """
    name = (filename or "").strip()
    if "." not in name:
        return ""
    return name.rsplit(".", 1)[1].strip().lower()


def text_extension(filename: str | None, mime: str | None) -> str | None:
    """判定该文件是不是**阶段 1 能读的纯文本**，是则返回规范扩展名。

    判定顺序照上游：**扩展名优先，MIME 兜底**。扩展名优先是因为它比浏览器的
    ``content_type`` 可靠得多 —— Windows 经常把 ``.md`` 报成 ``application/octet-stream``，
    而 ``.json`` 有时被报成 ``text/plain``。
    """
    ext = extension_of(filename)
    if ext in TEXT_FORMATS:
        return ext
    if ext:
        # 有扩展名但不认识：**显式拒绝**，不再看 MIME。
        # 否则 `剧本.xyz` 只要浏览器报 text/plain 就会被当成纯文本收下，
        # 用户拿到一个"上传成功但内容不对"的结果，比直接说"不支持 .xyz"糟得多。
        return None
    # 只有"根本没有扩展名"才看 MIME（例如拖进来的无后缀文件）
    normalized = normalize_mime(mime)
    return TEXT_MIME_EXT.get(TEXT_MIME_ALIAS.get(normalized, normalized))


def binary_document_extension(filename: str | None, mime: str | None) -> str | None:
    """该文件是不是「二进制文档」（阶段 2 才读）。用于给出明确提示而不是「不支持」。"""
    ext = extension_of(filename)
    if ext in DOCUMENT_FORMATS and ext not in TEXT_FORMATS:
        return ext
    if ext:
        # 有扩展名就不拿 MIME 反推（同 text_extension：扩展名比 content_type 可靠）
        return None
    normalized = normalize_mime(mime)
    if normalized == "text/rtf":
        # 上游的特例：RTF 的内容是纯 ASCII，但 MIME 常报 text/rtf
        return "rtf"
    return DOCUMENT_MIME_EXT.get(normalized)


def supported_text_extensions() -> str:
    """支持列表（给错误文案用），按字母序拼成一行。"""
    return "、".join(sorted(TEXT_FORMATS))


def _looks_binary(data: bytes) -> bool:
    """粗判二进制：含 NUL，或控制字符占比过高。

    为什么要有这道闸：有人会把 ``.doc`` 改名成 ``.txt`` 拖进来。没有它，200KB
    的乱码会被原样塞进文本节点，用户只会觉得"上传完就坏了"。
    """
    if b"\x00" in data:
        return True
    if not data:
        return False
    control = sum(1 for byte in data if byte < 0x20 and byte not in _TEXT_CONTROL_BYTES)
    return control / len(data) > BINARY_CONTROL_RATIO


def _reject_binary() -> DocumentDecodeError:
    return DocumentDecodeError("binary_content", "这看起来是二进制文件，不是文本；请上传 txt/md/csv 等纯文本格式")


def _normalize_newlines(text: str) -> str:
    """统一换行：``\\r\\n`` / 单独的 ``\\r`` 都归成 ``\\n``。

    字幕（SRT/ASS）与 Windows 上导出的剧本大量使用 ``\\r\\n``；不归一的话，节点里
    的行数统计、后续按行切分都会多算一个字符。
    """
    return text.replace("\r\n", "\n").replace("\r", "\n")


def decode_text(data: bytes) -> DecodedText:
    """把文件字节解成文本。

    顺序：**BOM 嗅探 → UTF-8 严格 → GB18030 → 明确失败**。

    为什么最后一步不"尽力而为"：``latin-1`` 之类对任何字节都不会失败，它会把
    GBK 剧本解成一屏乱码还报告成功 —— 那是最难排查的一种坏。
    """
    if not data:
        raise DocumentDecodeError("empty", "文件为空")

    for bom, codec in _BOMS:
        if data.startswith(bom):
            # BOM 本身要先切掉：用 "utf-16-le" 这类显式编码解带 BOM 的字节，
            # BOM 会变成正文第一个字符 U+FEFF（字数 +1、复制粘贴时带一个隐形字符）。
            # 带 BOM 的文件允许正文里出现 NUL（UTF-16/32 每个字符都带），所以先解再看文本
            try:
                text = data[len(bom):].decode(codec)
            except UnicodeDecodeError as exc:
                raise DocumentDecodeError("undecodable", f"按 BOM 指示的 {codec} 解不开：{exc.reason}") from exc
            if "\x00" in text:
                raise _reject_binary()
            return DecodedText(text=_normalize_newlines(text), encoding=codec)

    if _looks_binary(data):
        raise _reject_binary()

    for codec in _NO_BOM_CODECS:
        try:
            text = data.decode(codec)
        except UnicodeDecodeError:
            continue
        return DecodedText(text=_normalize_newlines(text), encoding=codec)

    raise DocumentDecodeError(
        "undecodable",
        "无法识别文件编码（已尝试 UTF-8、GB18030）；请另存为 UTF-8 后重试",
    )
# >>> rust-anything: document-formats-rs is on. `rust-anything disable ../rust/document-formats-rs` removes this block.
def _rust_anything_document_formats_rs():
    import importlib, os, sys
    mode = os.environ.get("RUST_ANYTHING_MODE")
    if mode == "old" or os.environ.get("RUST_ANYTHING_UNIT_DOCUMENT_FORMATS") == "original":
        return
    at = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../rust/document-formats-rs/python"))
    sys.path.insert(0, at)
    try:
        native = importlib.import_module("document_formats_rs")
    except ImportError:
        if mode == "new":
            raise
        return
    finally:
        sys.path.remove(at)
    globals().update({name: getattr(native, name) for name in ["normalize_mime", "extension_of", "text_extension", "binary_document_extension", "supported_text_extensions", "decode_text"]})


_rust_anything_document_formats_rs()
del _rust_anything_document_formats_rs
# <<< rust-anything: document-formats-rs
