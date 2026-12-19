"""服务端构建身份：只读随构建冻结的静态文件，运行时不查询 git。

镜像里没有 ``.git``，源码启动时仓库也可能不在（客户包），所以缺失/损坏一律降级为
``null``（未知），绝不回显文件路径，也绝不拿运行时 HEAD 或镜像 tag 顶替。
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any

from .version import VERSION

# 源码布局是 apps/server/build_info.json；镜像里 app/ 被拷到 /app/app，
# 父目录正好是 /app，所以同一个表达式在两种布局下都指向“服务端根目录”。
BUILD_INFO_FILE = Path(__file__).resolve().parent.parent / "build_info.json"

_REVISION = re.compile(r"^[0-9a-f]{7,40}$")
_BUILT_AT = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def _revision(value: Any) -> str | None:
    if isinstance(value, str) and _REVISION.match(value.strip().lower()):
        return value.strip().lower()
    return None


def _built_at(value: Any) -> str | None:
    if not isinstance(value, str) or not _BUILT_AT.match(value.strip()):
        return None
    try:
        datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return value.strip()


def _dirty(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


def load(path: Path | None = None) -> dict[str, Any]:
    """读取冻结的构建元数据；任何异常都退化成“未知”，不抛给健康检查。"""
    payload: dict[str, Any] = {"revision": None, "built_at": None, "dirty": None}
    file = Path(path) if path is not None else BUILD_INFO_FILE
    try:
        raw = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return payload
    if not isinstance(raw, dict):
        return payload
    return {
        "revision": _revision(raw.get("revision")),
        "built_at": _built_at(raw.get("built_at")),
        "dirty": _dirty(raw.get("dirty")),
    }


def current() -> dict[str, Any]:
    """健康接口里的 ``build`` 字段：版本来自代码常量，其余来自冻结文件。"""
    return {"version": VERSION, **load()}
