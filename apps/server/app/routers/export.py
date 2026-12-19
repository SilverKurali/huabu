"""批量导出成片（ZIP）：``POST /api/export/zip``。

为什么需要这个端点：画布上每个节点只有自己的「下载」按钮，用户要把一整条
分镜链交给客户、上传平台或存档时只能一个个点。这里把选中的素材按**请求顺序**
打进一个 zip，一次拿走。

设计取舍（对应 ``docs/specs/2026-11-02-r22-export-zip-contract.md`` §2）：

- **归属规则与 ``GET /api/assets/{id}`` 逐字一致**（``owner_id == user.id``
  或 ``role == 'admin'``）。越权是**整批 403**，不是静默跳过：部分成功会让
  调用方看不出自己已经被拒，越权探测反而变得"看起来能用"。
- **"素材不存在/文件丢了" 与 "越权" 必须区别对待**：素材行还在、磁盘文件被
  清理或迁移掉是运维现实，跳过这一项并在 ``_导出说明.txt`` 里写清原因；
  但如果一项都导不出就**不返回空 zip**，而是 409，否则用户拿到一个空包还以为
  导出成功了。
- **先量体积再动 zip**：边写边发现超限时响应已经发出去一半，客户端只会拿到
  坏包。所以先把每个文件 ``stat`` 一遍，单文件/合计超限直接 409。
- **流式**：``zipfile`` 写进匿名临时文件（``tempfile.TemporaryFile``，磁盘而
  不是堆内存），再把临时文件**分块**喂给 ASGI。512MB 上限下"先拼 bytes 再响
  应"会直接把 2GB 的机器打爆。
- 端点是同步 ``def``：逐块读盘是阻塞 I/O，FastAPI 会把它放到线程池里跑，
  不占事件循环。
"""

import re
import tempfile
import time
import uuid
import zipfile
from collections.abc import Iterator
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import Asset, Canvas, CanvasNode, Project, User
from ..storage import asset_path

router = APIRouter(prefix="/api/export", tags=["export"])

#: 一次最多导出多少项：与客户端 ``MAX_EXPORT_ITEMS`` 一致（同步打包，不排队）
MAX_ITEMS = 50
#: 单文件上限
MAX_FILE_BYTES = 200 * 1024 * 1024
#: 合计上限（压缩前，按源文件字节算）
MAX_TOTAL_BYTES = 512 * 1024 * 1024
#: 读盘/吐响应的块大小：内存峰值由它决定，而不是由包体大小决定
COPY_CHUNK_BYTES = 1024 * 1024

#: 说明文件名。``_`` 前缀让它在解压出来的目录里排在最前面（文件管理器按字典序），
#: 同时提前占位：素材里如果有人叫这个名字，会被去重成 ``_导出说明 (2).txt``，
#: 说明文件永远不会被素材覆盖。
NOTE_FILENAME = "_导出说明.txt"

#: mime → 扩展名。表外的格式一律 ``.bin``：宁可名字难看，也不要让
#: "猜错的扩展名"导致系统用错程序打开素材。
MIME_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
}

_KNOWN_EXTS = frozenset(MIME_EXT.values())

#: 路径分隔符与控制字符。zip 条目名里的 ``/`` 会被当成目录：``a/b.png``
#: 解压后会落进子目录，构造得当还能写到目标目录外面（zip slip）。
_SEPARATORS = re.compile(r"[\\/\x00-\x1f\x7f]+")


class ExportItemIn(BaseModel):
    """请求里的一项。``asset_id`` 用 ``str`` 接住，UUID 校验自己做——
    交给 pydantic 会走进 ``RequestValidationError``，拿不到契约要求的
    ``code: invalid_asset_id``。"""

    asset_id: str
    name: str = ""


class ExportIn(BaseModel):
    # 缺省成空列表：``{}`` 与 ``{"items": []}`` 都应回 ``no_items`` 而不是
    # 框架级 422，客户端的错误提示才有中文原因可用。
    items: list[ExportItemIn] = Field(default_factory=list)


def _extension(asset: Asset) -> str:
    """``asset.mime`` → 扩展名；带参数（``;charset=utf-8``）或大小写都归一。"""
    mime = (asset.mime or "").split(";", 1)[0].strip().lower()
    return MIME_EXT.get(mime, ".bin")


def _sanitize(raw: str) -> str:
    """去掉路径分隔符与 ``..``，再掐掉首尾的点和空白。

    为什么不是"整段拒绝"：用户给的名字是「镜头 01 图片」这种自由文本，
    只要最终落在当前目录里的一个普通文件名上就是安全的；拒绝反而让人猜不出
    为什么导出失败。
    """
    name = _SEPARATORS.sub("_", raw or "")
    name = name.replace("..", "_")
    return name.strip().strip(".").strip()


def _has_known_ext(name: str) -> bool:
    idx = name.rfind(".")
    return idx > 0 and name[idx:].lower() in _KNOWN_EXTS


def _base_name(raw: str, asset: Asset) -> str:
    """请求里的 ``name`` → zip 条目名（不含同名去重）。

    空名兜底 ``asset-<id 前 8 位><ext>``：8 位十六进制足够在一次最多 50 项的
    导出里互不相同，又比整串 UUID 好认。名字已带已知扩展名就保留（用户写
    ``封面.png`` 不该变成 ``封面.png.png``），否则按 mime 补一个。
    """
    ext = _extension(asset)
    cleaned = _sanitize(raw)
    if not cleaned:
        return f"asset-{asset.id.hex[:8]}{ext}"
    if _has_known_ext(cleaned):
        return cleaned
    return f"{cleaned}{ext}"


def _dedupe(name: str, used: set[str]) -> str:
    """同名加 `` (2)`` / `` (3)``：zip 里同名条目互相覆盖，静默丢文件。"""
    if name not in used:
        return name
    stem, dot, ext = name.rpartition(".")
    if not dot or not stem:
        stem, ext, dot = name, "", ""
    suffix = f".{ext}" if dot else ""
    n = 2
    while f"{stem} ({n}){suffix}" in used:
        n += 1
    return f"{stem} ({n}){suffix}"


def _label(raw: str, asset_id: uuid.UUID, asset: Asset | None) -> str:
    """说明文件里指代这一项的名字：优先用户给的名字，其次兜底名。"""
    if asset is not None:
        return _base_name(raw, asset)
    cleaned = _sanitize(raw)
    return cleaned or f"asset-{asset_id.hex[:8]}"


def _iter_file(fp, chunk: int) -> Iterator[bytes]:
    """分块吐出已落盘的 zip；客户端中途断开时 ``finally`` 会关掉临时文件。"""
    try:
        while True:
            block = fp.read(chunk)
            if not block:
                return
            yield block
    finally:
        fp.close()


def _zip_info(path: Path, name: str) -> zipfile.ZipInfo:
    """条目时间用源文件的 mtime。

    ``zipfile`` 的 ``ZipInfo`` 默认时间戳是 1980-01-01，导出的整包素材看起来
    像"坏掉的空包"；归档用户也靠这个时间排序。zip 格式不支持 1980 之前的时间
    （``ZipInfo`` 会抛 ``ValueError``），拿不到合法时间就退回默认值——不能因为
    一个时间戳让整次导出失败。
    """
    try:
        stamp = time.localtime(path.stat().st_mtime)[:6]
        info = zipfile.ZipInfo(name, date_time=stamp)
    except (OSError, ValueError, OverflowError):
        info = zipfile.ZipInfo(name)
    # 显式传 ZipInfo 时 ``ZipFile`` 不会套用默认压缩方式，必须自己设。
    info.compress_type = zipfile.ZIP_DEFLATED
    return info


def _too_large(message: str) -> HTTPException:
    return HTTPException(status_code=409, detail={"code": "too_large", "message": message})


def _export_assets(
    session: Session,
    user: User,
    wanted: list[tuple[uuid.UUID, str]],
    download_name: str = "华埠导出",
) -> StreamingResponse:
    """把 ``(asset_id, name)`` 打包成 ZIP 下载（export_zip 与项目批量导出共用）。"""
    # 一次查全：50 项逐条 ``session.get`` 是 50 次往返，换成一条 ``IN`` 查询。
    rows = {
        row.id: row
        for row in session.scalars(select(Asset).where(Asset.id.in_([aid for aid, _ in wanted])))
    }

    planned: list[tuple[Path, str]] = []
    missing: list[str] = []
    used: set[str] = {NOTE_FILENAME}
    total = 0

    for asset_id, raw_name in wanted:
        asset = rows.get(asset_id)
        if asset is None:
            missing.append(f"- {_label(raw_name, asset_id, None)}：素材不存在")
            continue
        # 与 get_asset 逐字一致：别人的素材立刻整批失败。
        if asset.owner_id != user.id and user.role != "admin":
            raise HTTPException(
                status_code=403, detail={"code": "forbidden", "message": "无权导出该素材"}
            )

        path = asset_path(asset.storage_key)
        try:
            size = path.stat().st_size
            present = path.is_file()
        except OSError:
            # 磁盘抖动/权限问题都按"文件不可用"处理：跳过这一项比整包 500 有用。
            size, present = 0, False
        if not present:
            missing.append(f"- {_base_name(raw_name, asset)}：素材文件已丢失")
            continue
        if size > MAX_FILE_BYTES:
            raise _too_large(
                f"「{_base_name(raw_name, asset)}」{size} 字节，"
                f"超过单文件上限 {MAX_FILE_BYTES} 字节"
            )
        total += size
        if total > MAX_TOTAL_BYTES:
            raise _too_large(f"合计已超过 {MAX_TOTAL_BYTES} 字节上限，请分批导出")
        name = _dedupe(_base_name(raw_name, asset), used)
        used.add(name)
        planned.append((path, name))

    if not planned:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "nothing_exported",
                "message": "所选素材都没有导出成功：" + "；".join(line[2:] for line in missing),
            },
        )

    # 匿名临时文件：Linux 上立刻 unlink，进程崩了也不会留垃圾；且不占堆内存。
    fp = tempfile.TemporaryFile(dir=asset_path("x").parent)  # 与素材同盘：避开 tmpfs 把临时包变成内存
    try:
        # 从这一行的 ZipFile 开始就是"写盘不写内存"：每个成员用
        # ``zf.open(info, "w")`` 拿一个可写流，源文件按 COPY_CHUNK_BYTES 逐块
        # 拷进去，压缩也是流式做的，全程只驻留一个块。
        with zipfile.ZipFile(fp, "w", zipfile.ZIP_DEFLATED) as zf:
            for path, name in planned:
                info = _zip_info(path, name)
                with path.open("rb") as src, zf.open(info, "w") as dst:
                    while True:
                        block = src.read(COPY_CHUNK_BYTES)
                        if not block:
                            break
                        dst.write(block)
            if missing:
                note = "\n".join([f"以下 {len(missing)} 项没有导出：", *missing, ""])
                zf.writestr(NOTE_FILENAME, note)
        fp.seek(0)
    except BaseException:
        # 打包中途失败（磁盘满、文件被并发删除）不能把临时文件句柄漏掉。
        fp.close()
        raise

    stamp = datetime.now(timezone.utc).astimezone().strftime("%Y%m%d-%H%M")
    safe_name = _sanitize(download_name) or "华埠导出"
    download = f"{safe_name}-{stamp}.zip"
    headers = {
        # 文件名含中文：只给 ``filename`` 会让浏览器存成乱码或丢掉名字，
        # 所以按 RFC 5987 再带一个 ``filename*``（UTF-8 + percent-encoding）。
        "Content-Disposition": (
            f"attachment; filename=\"export-{stamp}.zip\"; "
            f"filename*=UTF-8''{quote(download, safe='')}"
        ),
        "X-Exported-Count": str(len(planned)),
        "X-Skipped-Count": str(len(missing)),
    }
    return StreamingResponse(
        _iter_file(fp, COPY_CHUNK_BYTES), media_type="application/zip", headers=headers
    )


@router.post("/zip")
def export_zip(
    body: ExportIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    items = body.items
    if not items:
        raise HTTPException(
            status_code=422, detail={"code": "no_items", "message": "没有选中要导出的素材"}
        )
    if len(items) > MAX_ITEMS:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "too_many_items",
                "message": f"一次最多导出 {MAX_ITEMS} 项，本次 {len(items)} 项",
            },
        )

    wanted: list[tuple[uuid.UUID, str]] = []
    for idx, item in enumerate(items):
        try:
            asset_id = uuid.UUID(item.asset_id.strip())
        except (AttributeError, TypeError, ValueError):
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "invalid_asset_id",
                    "message": f"第 {idx + 1} 项的素材 ID 不是合法 UUID",
                },
            ) from None
        wanted.append((asset_id, item.name))

    return _export_assets(session, user, wanted)


@router.post("/projects/{project_id}/export")
def export_project(
    project_id: uuid.UUID,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """项目级批量导出：聚合项目所有未软删画布的节点产物，打包 ZIP。"""
    project = session.scalar(
        select(Project).where(Project.id == project_id, Project.deleted_at.is_(None))
    )
    if project is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "项目不存在"})
    if project.owner_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "无权导出该项目"})

    canvases = session.scalars(
        select(Canvas)
        .where(Canvas.project_id == project.id, Canvas.deleted_at.is_(None))
        .order_by(Canvas.created_at)
    ).all()

    wanted: list[tuple[uuid.UUID, str]] = []
    seen: set[uuid.UUID] = set()
    for canvas in canvases:
        nodes = session.scalars(
            select(CanvasNode).where(
                CanvasNode.canvas_id == canvas.id, CanvasNode.asset_id.is_not(None)
            )
        ).all()
        for node in nodes:
            if node.asset_id is None or node.asset_id in seen:
                continue
            seen.add(node.asset_id)
            canvas_name = canvas.name.strip() or "画布"
            node_title = node.title.strip() or "节点"
            wanted.append((node.asset_id, f"{canvas_name}-{node_title}"))

    if len(wanted) > MAX_ITEMS:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "too_many_items",
                "message": f"项目共 {len(wanted)} 项产物，一次最多导出 {MAX_ITEMS} 项，请分批",
            },
        )
    if not wanted:
        raise HTTPException(
            status_code=409,
            detail={"code": "nothing_exported", "message": "项目还没有可导出的产物"},
        )

    return _export_assets(session, user, wanted, download_name=f"华埠导出-{project.name}")

