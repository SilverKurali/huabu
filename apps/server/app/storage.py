"""产物存储。V0.2 落本地磁盘；V0.4 换 MinIO，接口保持不变。

两类写入路径：

- ``save_asset(bytes, ext)``：调用方**已经有完整字节**（worker 的产物、
  充值截图）。换成分块写法没有意义，反而会把内存里已有的字节再抄一遍。
- ``temp_asset_path()`` / ``promote_temp()`` / ``discard_temp()``：上传专用。
  用户上传先分块写到**同盘**临时文件（``.upload-*.tmp``），成功后再
  ``os.replace`` 原子改名成正式 key。同盘 rename 是原子的：要么没有文件，
  要么是完整文件，读者看不到半个产物；失败/取消/提交异常时删临时文件。
"""

import os
import uuid
from pathlib import Path

from .config import settings

ASSET_DIR = Path(settings.asset_dir)

#: 分块大小：上传时单次进内存的上限（不是文件上限）
CHUNK_BYTES = 1024 * 1024


def save_asset(data: bytes, ext: str = "png") -> tuple[str, int]:
    ASSET_DIR.mkdir(parents=True, exist_ok=True)
    key = f"{uuid.uuid4().hex}.{ext}"
    path = ASSET_DIR / key
    path.write_bytes(data)
    return key, len(data)


def asset_path(key: str) -> Path:
    """存储 key → 绝对路径。

    **不信任 `key` 里的任何路径成分**：本函数被若干"key 来自 URL"的路由间接使用，
    一旦某处漏了形态校验，`../` 就能读到存储目录之外的任意文件。这里统一兜一道，
    越界直接 ValueError（路由层各自翻 404）。
    """
    if not key or key.startswith(("/", ".")) or "\\" in key or ".." in key.split("/"):
        raise ValueError(f"invalid storage key: {key!r}")
    path = ASSET_DIR / key
    try:
        path.resolve().relative_to(ASSET_DIR.resolve())
    except ValueError as exc:  # 解析后跳出存储目录（软链接、额外分隔符）
        raise ValueError(f"storage key escapes asset dir: {key!r}") from exc
    return path


def temp_asset_path() -> Path:
    """同盘临时文件：``os.replace`` 只有在同一文件系统内才是原子的。"""
    ASSET_DIR.mkdir(parents=True, exist_ok=True)
    return ASSET_DIR / f".upload-{uuid.uuid4().hex}.tmp"


def promote_temp(temp: Path, ext: str) -> tuple[str, int]:
    """把写完的临时文件原子改名成正式产物，返回 ``(storage_key, 字节数)``。"""
    ASSET_DIR.mkdir(parents=True, exist_ok=True)
    key = f"{uuid.uuid4().hex}.{ext}"
    final = ASSET_DIR / key
    os.replace(temp, final)
    return key, final.stat().st_size


def discard_temp(temp: Path) -> None:
    """删临时文件；不存在或删不掉都不影响主流程（不能因为清理失败把请求搞崩）。"""
    try:
        temp.unlink()
    except OSError:
        pass


def discard_key(key: str) -> None:
    """删已经落盘的产物（数据库提交失败时回滚文件系统，避免孤儿文件）。"""
    discard_temp(ASSET_DIR / key)


#: 头像公开访问路径前缀（R79）。<img> 标签带不上 Authorization 头，
#: 所以头像按"不可猜的随机 key"公开读；key 由 ``promote_temp`` 生成
#: （32 位 hex），公开端点再用正则白名单挡路径穿越。
AVATAR_URL_PREFIX = "/api/avatars"


def avatar_url(key: str | None) -> str | None:
    """把存储 key 变成可访问路径；未设置头像返回 None。"""
    return f"{AVATAR_URL_PREFIX}/{key}" if key else None
