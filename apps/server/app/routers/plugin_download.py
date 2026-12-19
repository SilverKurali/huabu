"""创作者插件下载。

**为什么由服务端提供**：插件（`huabu-plugin.mjs`，CLI + MCP 双入口的单文件）是用户
机器上的东西，但它的唯一可信来源是服务端：

- 远端部署的网页版用户，机器上没有仓库，只能下载；
- 桌面端如果把插件塞进安装包，同一台机器就会出现"打包的一份 + 下载的一份"，
  版本一漂用户就会问"我明明更新了，Agent 怎么还用旧的"。

所以：**只有服务端这一份**。产物入库 `apps/server/plugin_dist/`（沿用
`admin_dist` 的先例），用 `node scripts/sync-plugin-dist.mjs` 同步。

**为什么公开可下载（不要求登录）**：插件源码里没有任何秘密——凭据是用户自己的
`hb_…` key，攻击面靠"key 必须登录签发 + 每次生成扣自己额度 + 按 key 限流 + 可吊销"
收敛，不靠藏代码。要求登录下载只会让首次安装多一道无意义的坎，挡不住任何真实威胁。
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response

router = APIRouter()

#: 显式指定目录（测试与"用本次构建跑预览"用它），不设则用仓库里的 plugin_dist。
PLUGIN_DIST_ENV = "HUABU_PLUGIN_DIST"
_DEFAULT_DIR = Path(__file__).resolve().parent.parent.parent / "plugin_dist"

#: 下载路径。放在 `/download/` 下而不是 `/api/`：它不是 API，不该进 API 命名空间，
#: 也不该被客户端的 `apiRequest` 拦住（那会带上 token、并把 JSON 当响应解析）。
DOWNLOAD_PATH = "/download/huabu-plugin.mjs"


def plugin_dir() -> Path:
    override = os.environ.get(PLUGIN_DIST_ENV, "").strip()
    if override:
        return Path(override).expanduser().resolve()
    return _DEFAULT_DIR


def plugin_file() -> Path:
    return plugin_dir() / "huabu-plugin.mjs"


def _version_meta() -> dict[str, object]:
    """读同步时写下的 VERSION.json；损坏或缺失都当作"没有版本信息"，不影响下载。"""
    try:
        raw = json.loads((plugin_dir() / "VERSION.json").read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


@router.get(DOWNLOAD_PATH, include_in_schema=False)
async def download_plugin() -> Response:
    """把插件产物整份吐出去，并带上版本与摘要，方便排查"用户跑的是哪一版"。"""
    path = plugin_file()
    try:
        data = path.read_bytes()
    except OSError:
        # 没随服务端发布就明说，不要回一个空文件让人以为是插件坏了。
        raise HTTPException(
            status_code=404,
            detail={"code": "not_found", "message": "插件产物未随服务端发布，请联系管理员"},
        ) from None

    digest = hashlib.sha256(data).hexdigest()
    meta = _version_meta()
    headers = {
        "X-Plugin-Sha256": digest,
        "Content-Disposition": 'attachment; filename="huabu-plugin.mjs"',
        # 内容随版本变，缓存 5 分钟够用；带 ETag 让重复下载走 304。
        "Cache-Control": "public, max-age=300",
        "ETag": f'"{digest[:32]}"',
    }
    version = meta.get("version")
    if isinstance(version, str) and version:
        headers["X-Plugin-Version"] = version

    return Response(content=data, media_type="text/javascript; charset=utf-8", headers=headers)
