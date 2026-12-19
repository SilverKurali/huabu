"""画布 Agent 的工具层（**不是** function calling）。

本项目仍然只让模型输出一段严格 JSON（见 ``routers/agent.py`` 文件头），
这里提供三样东西：

- ``ops``：op 词汇表、参数边界校验、塞进系统提示词的分组片段；
- ``web``：``web_fetch`` 的唯一出口（协议/白名单/DNS/重定向/体积/类型/超时全部收口在这）；
- ``assets``：``asset_operator`` 的删除（快照 + 暂存区 + 用户确认）——素材的
  查/改名/打标签仍由前端调用既有 ``/api/library`` 接口执行，本包不重复实现权限逻辑。
"""

from .ops import (
    ALL_OPS,
    DETAIL_GROUPS,
    LEGACY_OPS,
    MAX_ASK_ROUNDS,
    MAX_DETAIL_GROUPS,
    MAX_OPS_PER_TURN,
    MAX_TOOL_ROUNDS,
    OP_CATALOG,
    READ_OPS,
    TOOL_OPS,
    WRITE_OPS,
    OpError,
    clean_ops,
    select_detail_groups,
    validate_op,
)
from .assets import (
    AssetOpError,
    asset_in_use,
    delete_asset,
    resolve_asset,
    restore_asset,
)
from .web import FetchResult, WebFetchError, fetch_url, validate_url

__all__ = [
    "ALL_OPS",
    "AssetOpError",
    "DETAIL_GROUPS",
    "FetchResult",
    "LEGACY_OPS",
    "MAX_ASK_ROUNDS",
    "MAX_DETAIL_GROUPS",
    "MAX_OPS_PER_TURN",
    "MAX_TOOL_ROUNDS",
    "OP_CATALOG",
    "OpError",
    "READ_OPS",
    "TOOL_OPS",
    "WRITE_OPS",
    "WebFetchError",
    "asset_in_use",
    "clean_ops",
    "delete_asset",
    "fetch_url",
    "resolve_asset",
    "restore_asset",
    "select_detail_groups",
    "validate_op",
    "validate_url",
]
