"""用户上传：音频（语音识别输入）、图片（图生图参考）、视频（剪辑台素材/导出回存）。

上传后返回 asset_id，客户端把它挂到节点的 reference_asset_ids 里再发起生成。

视频上传是「视频剪辑台」导出回存的落库入口：产物一律作为**新素材**写入，
调用方不许拿它覆盖原 asset。

内存边界（这是本文件最重要的一条）
--------------------------------
请求体在 ASGI 层（``app.body_limit``）先按路径限死，解析 multipart 之前就拒绝
超限请求；进到端点后这里**分块**（``storage.CHUNK_BYTES``）写到同盘临时文件，
累计计数超限即中止并删除临时文件。因此：

- 512MB 视频是合法路径，但进程不需要 512MB 连续内存；
- 超限/错格式/取消/数据库提交失败都不会留下半个产物或临时文件；
- 成功路径用 ``os.replace`` 原子改名，读者看不到未写完的文件。
"""

import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from sqlalchemy.orm import Session

from .. import clip_plan_srt as clip_plan_limits
from .. import document_formats
from ..db import get_session
from ..models import Asset, User
from ..schemas import ClipIn
from ..storage import (
    CHUNK_BYTES,
    asset_path,
    discard_key,
    discard_temp,
    promote_temp,
    temp_asset_path,
)
from .auth import get_current_user

router = APIRouter(prefix="/api/upload", tags=["upload"])

AUDIO_TYPES = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
}
IMAGE_TYPES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    # R85：视频剪辑台（FilmCraft）能导出 GIF，回存走图片上传
    "image/gif": "gif",
}
# 视频剪辑台（FilmCraft）能导出的容器。H.264/AAC 的 mp4 是主路径，
# mov/webm 用于上游 Export 的其它目的地。
VIDEO_TYPES = {
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
}
# 浏览器 / 客户端偶尔会给这些别名，统一落到规范 mime
VIDEO_MIME_ALIASES = {
    "video/x-m4v": "video/mp4",
    "video/mp4; codecs=avc1": "video/mp4",
    "application/mp4": "video/mp4",
}

MAX_AUDIO_MB = 25
MAX_IMAGE_MB = 10
# 与本项目工作台的单文件上限保持一致（apps/client/src/studios/media/files.ts）
MAX_VIDEO_MB = 512
# 文档（纯文本类）：5MB 纯文本约 250 万字，是一集剧本加批注的几十倍；再大只会把
# 画布和下游提示词一起拖死，而没有人会在节点里读 5MB 文本。与 ``body_limit`` 的
# ``DOC_UPLOAD_LIMIT``（6MB，留 1MB 给 multipart 边界）配对。
MAX_DOC_MB = 5
#: 文档素材落盘的 MIME：前端 ``useAsset`` 只把 ``text/*`` 当正文渲染，
#: 下游 ``worker._load_references`` 也按 UTF-8 解码，所以统一成这一种。
DOC_MIME = "text/plain; charset=utf-8"
#: 响应里回给调用方的正文前缀长度。等于 ``graphCodec.PARAM_PROMPT_MAX`` 与
#: ``GenerateIn.prompt`` 的 4000 上限——多给也没用，提示词字段装不下。
DOC_HEAD_CHARS = 4000

# ISO BMFF（mp4/mov）的品牌里，这些说明它确实是视频容器
_MP4_BRANDS = {
    b"isom",
    b"iso2",
    b"iso4",
    b"iso5",
    b"iso6",
    b"mp41",
    b"mp42",
    b"avc1",
    b"M4V ",
    b"M4A ",
    b"qt  ",
    b"dash",
    b"cmfc",
    b"MSNV",
    b"3gp4",
}
_EBML_MAGIC = b"\x1aE\xdf\xa3"


def sniff_video_container(data: bytes) -> str | None:
    """按魔数判断真实容器：'mp4' / 'webm' / None。

    mp4 与 mov 都是 ISO BMFF，``ftyp`` box 固定在偏移 4 处；WebM/Matroska 是 EBML。
    这样声明 MIME 与真实内容不一致的文件会被挡掉（不能靠扩展名/Content-Type 冒充）。
    """
    if len(data) >= 12 and data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand in _MP4_BRANDS:
            return "mp4"
        # 未列出的品牌仍然接受，但要能在后续 box 里看到 moov/mdat/free 之类
        tail = data[12:64]
        if b"moov" in tail or b"mdat" in tail or b"free" in tail:
            return "mp4"
        return None
    if data[:4] == _EBML_MAGIC:
        return "webm"
    return None


#: 魔数校验只读文件头部这么多字节：mp4 的 ftyp 在偏移 4、宽品牌回退窗口是 12–64，
#: PNG/JPEG/WebP/RIFF/ID3 全部落在前 12 字节内。**不要**为了"更稳"去读整个文件。
SNIFF_BYTES = 64

_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_JPEG_MAGIC = b"\xff\xd8\xff"
# GIF 头 6 字节是签名：GIF87a / GIF89a
_GIF_MAGICS = (b"GIF87a", b"GIF89a")


def sniff_image(head: bytes) -> str | None:
    """按头部魔数识别图片真实格式：``png`` / ``jpg`` / ``webp`` / ``gif`` / None。"""
    if head.startswith(_PNG_MAGIC):
        return "png"
    if head.startswith(_JPEG_MAGIC):
        return "jpg"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[:6] in _GIF_MAGICS:
        return "gif"
    return None


def sniff_audio(head: bytes) -> str | None:
    """按头部魔数识别音频：``mp3``（ID3 或 MPEG 帧同步）/ ``wav``（RIFF/WAVE）。"""
    if head[:3] == b"ID3":
        return "mp3"
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:
        return "mp3"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "wav"
    return None


def _check_image(expected_ext: str | None) -> Callable[[bytes], str | None]:
    def check(head: bytes) -> str | None:
        sniffed = sniff_image(head)
        if sniffed is None:
            return "文件内容不是可识别的 PNG / JPEG / WebP / GIF 图片"
        if expected_ext and sniffed != expected_ext:
            return f"声明为 {expected_ext}，但文件内容是 {sniffed}"
        return None

    return check


def _check_audio(expected_ext: str | None) -> Callable[[bytes], str | None]:
    def check(head: bytes) -> str | None:
        sniffed = sniff_audio(head)
        if sniffed is None:
            return "文件内容不是可识别的 mp3 / wav 音频"
        if expected_ext and sniffed != expected_ext:
            return f"声明为 {expected_ext}，但文件内容是 {sniffed}"
        return None

    return check


def _normalize_video_mime(raw: str | None) -> str:
    mime = (raw or "").split(";")[0].strip().lower()
    return VIDEO_MIME_ALIASES.get(mime, mime)


def _check_video(type_ext: str) -> Callable[[bytes], str | None]:
    """返回内容校验函数：声明 mp4/quicktime 必须是 ISO BMFF，webm 必须是 EBML。"""

    def check(data: bytes) -> str | None:
        sniffed = sniff_video_container(data)
        if sniffed is None:
            return "文件内容不是可识别的 mp4/mov/webm 容器"
        if type_ext in ("mp4", "mov") and sniffed != "mp4":
            return "声明为 mp4/mov，但文件内容不是 ISO BMFF 容器"
        if type_ext == "webm" and sniffed != "webm":
            return "声明为 webm，但文件内容不是 EBML 容器"
        return None

    return check


#: 声明成纯文本、内容却是这些二进制的文件一律挡掉。有人会把 ``.docx`` 改名成
#: ``.txt`` 拖进来；不挡的话，几万字节的 ZIP 会被当成"剧本"插进文本节点。
_BINARY_DOCUMENT_MAGICS: tuple[tuple[bytes, str], ...] = (
    (b"%PDF-", "PDF"),
    (b"PK\x03\x04", "ZIP 容器（docx / xlsx / pptx / epub）"),
    (b"PK\x05\x06", "ZIP 容器（空压缩包）"),
    (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", "OLE2 容器（doc / xls / ppt）"),
    (b"{\\rtf", "RTF"),
)


def sniff_binary_document(head: bytes) -> str | None:
    """按魔数认出「其实是二进制文档」的内容，返回人话类型名，认不出返回 None。"""
    for magic, label in _BINARY_DOCUMENT_MAGICS:
        if head.startswith(magic):
            return label
    return None


def _check_document() -> Callable[[bytes], str | None]:
    """内容校验：声明是纯文本，头几个字节就不能是已知的二进制文档魔数。

    这不是"扩展名黑名单"的重复——扩展名会被改名绕过，魔数不会。
    """

    def check(head: bytes) -> str | None:
        found = sniff_binary_document(head)
        if found is None:
            return None
        return f"这看起来是 {found} 文件，不是纯文本；请另存为 txt/md 后再上传"

    return check


def _discard_asset(session: Session, asset: Asset) -> None:
    """把刚入库的素材整体撤掉（解码失败时用）：不留孤儿行，也不留孤儿文件。"""
    key = asset.storage_key
    session.delete(asset)
    session.commit()
    discard_key(key)


async def _store(
    file: UploadFile,
    user: User,
    session: Session,
    allowed: dict[str, str],
    kind: str,
    max_mb: int,
    mime_override: str | None = None,
    content_check: Callable[[bytes], str | None] | None = None,
) -> Asset:
    """分块落盘 + 原子改名。

    内存上界是 ``CHUNK_BYTES``（1MB），不是文件大小；文件上限在累计计数里判，
    第一次越界就中止（不写、不读完整包）。任何失败路径都会删掉临时文件。
    """
    mime = mime_override or file.content_type
    if mime not in allowed:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_type",
                "message": f"不支持的格式 {file.content_type}。可接受：{', '.join(sorted(set(allowed)))}",
            },
        )
    limit = max_mb * 1024 * 1024
    ext = allowed[mime]
    too_large = HTTPException(
        status_code=400, detail={"code": "too_large", "message": f"文件不能超过 {max_mb}MB"}
    )

    temp = temp_asset_path()
    total = 0
    head = b""
    promoted = False
    try:
        with temp.open("wb") as out:
            while True:
                chunk = await file.read(CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise too_large
                if len(head) < SNIFF_BYTES:
                    head += chunk[: SNIFF_BYTES - len(head)]
                out.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail={"code": "empty", "message": "文件为空"})
        if content_check is not None:
            problem = content_check(head)
            if problem is not None:
                raise HTTPException(
                    status_code=400, detail={"code": "invalid_content", "message": problem}
                )

        key, size = promote_temp(temp, ext)
        promoted = True
        asset = Asset(
            owner_id=user.id,
            kind=kind,
            storage_key=key,
            mime=mime,
            bytes=size,
            filename=Path(file.filename or "").name or None,
        )
        session.add(asset)
        try:
            session.commit()
        except Exception:
            # 提交失败：文件已经改名落盘，必须回滚文件系统，不能留孤儿产物
            session.rollback()
            discard_key(key)
            raise
        session.refresh(asset)
        return asset
    finally:
        if not promoted:
            discard_temp(temp)


@router.post("/audio", status_code=201)
async def upload_audio(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """上传音频用于语音识别。只接受 mp3 / wav——ASR 模型只支持这两种。"""
    asset = await _store(
        file,
        user,
        session,
        AUDIO_TYPES,
        "audio",
        MAX_AUDIO_MB,
        content_check=_check_audio(AUDIO_TYPES.get(file.content_type or "")),
    )
    return {
        "asset_id": str(asset.id),
        "kind": "audio",
        "mime": asset.mime,
        "bytes": asset.bytes,
        "filename": Path(file.filename or "").name,
    }


@router.post("/image", status_code=201)
async def upload_image(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """上传图片作为图生图参考。"""
    asset = await _store(
        file,
        user,
        session,
        IMAGE_TYPES,
        "image",
        MAX_IMAGE_MB,
        content_check=_check_image(IMAGE_TYPES.get(file.content_type or "")),
    )
    return {
        "asset_id": str(asset.id),
        "kind": "image",
        "mime": asset.mime,
        "bytes": asset.bytes,
        "filename": Path(file.filename or "").name,
    }


@router.post("/video", status_code=201)
async def upload_video(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """上传视频素材 / 接收视频剪辑台的导出产物。

    校验三层：声明的 MIME 在白名单内、体积在上限内、**文件魔数与声明一致**。
    返回的 asset_id 直接可被 ``GET /api/assets/{id}`` 读回播放；
    调用方必须把它当作新素材，不许覆盖原 asset。
    """
    mime = _normalize_video_mime(file.content_type)
    ext = VIDEO_TYPES.get(mime)
    if ext is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_type",
                "message": f"不支持的视频格式 {file.content_type}。可接受：{', '.join(sorted(VIDEO_TYPES))}",
            },
        )
    asset = await _store(
        file,
        user,
        session,
        VIDEO_TYPES,
        "video",
        MAX_VIDEO_MB,
        mime_override=mime,
        content_check=_check_video(ext),
    )
    return {
        "asset_id": str(asset.id),
        "kind": "video",
        "mime": asset.mime,
        "bytes": asset.bytes,
        "filename": Path(file.filename or "").name,
    }


# 剪辑片段最长 5 分钟（FilmCraft 快捷剪辑的合理上限，避免一次截出整段长视频）。
# 数字定义在 clip_plan_srt：字幕方案阶段按同一个上限预检，两处不许各说各话。
MAX_CLIP_SECONDS = clip_plan_limits.MAX_CLIP_SECONDS


def _output_ext_for(asset: Asset) -> str:
    """源视频容器的输出扩展名（``-c copy`` 必须保持同一容器，否则流与容器不匹配）。"""
    ext = (asset.storage_key.rsplit(".", 1)[-1] or "").lower()
    return ext if ext in ("mp4", "mov", "webm") else "mp4"


@router.post("/assets/{asset_id}/clip", status_code=201)
def clip_video(
    asset_id: uuid.UUID,
    body: ClipIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """视频快捷剪辑：FFmpeg 无损截取 ``[start, end]`` 生成新视频素材（FilmCraft 剪辑台）。"""
    if shutil.which("ffmpeg") is None:
        raise HTTPException(
            status_code=503,
            detail={"code": "ffmpeg_unavailable", "message": "服务端未安装 FFmpeg，无法剪辑"},
        )

    source = session.get(Asset, asset_id)
    if source is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材不存在"})
    if source.owner_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权访问该素材"})
    if source.kind != "video":
        raise HTTPException(
            status_code=400, detail={"code": "not_video", "message": "只能剪辑视频素材"}
        )

    if body.start >= body.end:
        raise HTTPException(
            status_code=422, detail={"code": "invalid_range", "message": "入点必须小于出点"}
        )
    if body.end - body.start > MAX_CLIP_SECONDS:
        raise HTTPException(
            status_code=422,
            detail={"code": "clip_too_long", "message": f"剪辑片段最长 {MAX_CLIP_SECONDS} 秒"},
        )

    src_path = asset_path(source.storage_key)
    if not src_path.exists():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "素材文件已丢失"})

    ext = _output_ext_for(source)
    temp = temp_asset_path()
    promoted = False
    try:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-ss",
                str(body.start),
                "-to",
                str(body.end),
                "-i",
                str(src_path),
                "-c",
                "copy",
                "-f",
                ext,  # 临时文件无扩展名，必须显式指定容器，否则 FFmpeg 无法推断
                str(temp),
            ],
            capture_output=True,
        )
        if proc.returncode != 0:
            raise HTTPException(
                status_code=400,
                detail={"code": "clip_failed", "message": "剪辑失败，请检查视频格式与选区"},
            )

        key, size = promote_temp(temp, ext)
        promoted = True
        asset = Asset(
            owner_id=user.id,
            kind="video",
            storage_key=key,
            mime=source.mime,
            bytes=size,
            filename=f"{source.filename or 'video'} · 剪辑",
        )
        session.add(asset)
        try:
            session.commit()
        except Exception:
            session.rollback()
            discard_key(key)
            raise
        session.refresh(asset)
        return {
            "asset_id": str(asset.id),
            "kind": "video",
            "mime": asset.mime,
            "bytes": asset.bytes,
            "filename": asset.filename,
        }
    finally:
        if not promoted:
            discard_temp(temp)


@router.post("/document", status_code=201)
async def upload_document(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """上传剧本文档（纯文本类）→ ``kind="text"`` 文本素材。

    为什么复用 ``kind="text"`` 而不是新造一个 ``document``
    ----------------------------------------------------
    文本素材这条链路本项目已经有了：语音识别的转写结果就是
    ``kind="text"`` + ``text/plain; charset=utf-8``（``worker.py``）。节点正文读它
    （``NodeBody`` 按 ``content-type`` 是否 ``text/*`` 决定渲染成文本）、下载按钮读它、
    下游 ``reference_asset_ids`` 也读它。文档走同一种素材形态，就能**一条代码路径**
    拿到"可读 / 可下载 / 可被下游引用"，不需要新节点类型，也不需要新的读取分支。

    反过来说，若这里写 ``kind="document"``：``worker._load_references`` 只认
    ``text`` / ``audio`` / ``image``，别的 kind 会直接抛
    ``此任务不支持引用该类型的素材``——下游一连线就失败，比截断更糟。
    素材库那边也不会被污染：``LIBRARY_KINDS`` 本来就不含 ``text``。

    校验三层（照 video 端点的写法）
    ------------------------------
    1. **扩展名**优先、MIME 兜底地判定"这是不是纯文本类"（:mod:`app.document_formats`）；
    2. 体积上限 ``MAX_DOC_MB``（ASGI 层还有 ``body_limit`` 的第二道闸）；
    3. **魔数 vs 声明**：头几个字节是 ZIP/OLE2/PDF/RTF 的一律挡掉，改名骗不过去。

    解码顺序是 BOM → UTF-8 严格 → GB18030 → 明确失败；落盘统一转成 **UTF-8/LF**，
    因为前端按文本渲染、下游按 UTF-8 解码，留着 GBK 原字节等于埋一个乱码。
    """
    declared_mime = document_formats.normalize_mime(file.content_type)
    ext = document_formats.text_extension(file.filename, declared_mime)
    if ext is None:
        binary_ext = document_formats.binary_document_extension(file.filename, declared_mime)
        if binary_ext is not None:
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "unsupported_binary_document",
                    "message": (
                        f"暂不支持读取 {binary_ext} 这类二进制文档（要真读得在服务端做文本抽取）；"
                        "请另存为 txt/md 后再上传"
                    ),
                },
            )
        raise HTTPException(
            status_code=400,
            detail={
                "code": "unsupported_document",
                "message": (
                    "不支持的文档格式。可接受：" + document_formats.supported_text_extensions()
                ),
            },
        )

    asset = await _store(
        file,
        user,
        session,
        {DOC_MIME: ext},
        "text",
        MAX_DOC_MB,
        mime_override=DOC_MIME,
        content_check=_check_document(),
    )

    # 解码在落盘之后做：字节已经按块写在磁盘上（内存只占过 CHUNK_BYTES），
    # 5MB 的纯文本一次读回来是可以接受的；解不开就把整条素材撤掉再报错。
    path = asset_path(asset.storage_key)
    try:
        decoded = document_formats.decode_text(path.read_bytes())
    except document_formats.DocumentDecodeError as exc:
        _discard_asset(session, asset)
        raise HTTPException(
            status_code=400, detail={"code": exc.code, "message": exc.message}
        ) from exc

    payload = decoded.text.encode("utf-8")
    path.write_bytes(payload)
    asset.bytes = len(payload)
    session.commit()

    return {
        "asset_id": str(asset.id),
        "kind": "text",
        "mime": asset.mime,
        "bytes": asset.bytes,
        "filename": Path(file.filename or "").name,
        # 正文本身不回：5MB 塞进 JSON 没有意义，客户端要全文就 GET /api/assets/{id}
        "chars": len(decoded.text),
        "encoding": decoded.encoding,
        "head": decoded.text[:DOC_HEAD_CHARS],
    }
