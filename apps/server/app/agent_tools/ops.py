"""Agent 的 op 词汇表：严格校验 + 提示词片段。

为什么不是 function calling：本项目支持十几家供应商，各家工具调用格式不一，
而"输出一段严格 JSON"所有模型都能做到。这个取舍在 ``routers/agent.py`` 文件头
写明了，本模块只负责**词汇与边界**，不改变输出协议本身。

分工（谁执行）：

- 画布读/写 op：前端执行（画布状态在前端，含未落库的本地编辑）；
- ``asset_operator``：查 / 改名 / 打标签 / 取链接由前端执行，走既有 ``/api/library``
  接口 —— 归属校验、引用检查这些服务端本来就有，不在 Agent 侧重写一份；
  **``delete`` 是例外**：素材在本项目是硬删，删了找不回来，所以它必须由服务端
  （``agent_tools/assets.py``）执行"快照 + 暂存区"的可恢复删除，并且**要用户点确认**
  —— 模型自己写 ``confirm:true`` 不算数（见 ``assets.py`` 文件头）；
- ``web_fetch``：服务端执行（网络边界必须在服务端，见 ``web.py``）；
- ``ask_user``：前端渲染结构化提问卡。

上下文防爆三条规则（照抄 Toonflow 的思路）：
1. ``get_canvas`` 只给概览，要看细节必须按范围调 ``find_nodes`` / ``get_nodes`` / ``get_edges``；
2. 已知 ID 时直接读目标，不要全量拉；
3. 分批处理时只保留摘要和游标（cursor），不要把每页详情都堆回上下文。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field as dc_field
from typing import Any

#: 老 op：**原样放行**，不做字段级校验（改它们的校验等于改行为，本轮禁止）
LEGACY_OPS = frozenset({"add_node", "connect", "set_prompt", "set_model", "run"})

#: 只读画布 op（前端执行）
READ_OPS = frozenset({"get_canvas", "find_nodes", "get_nodes", "get_edges", "get_node_tools"})

#: 局部修改 op（前端执行，全部可撤销/幂等）
WRITE_OPS = frozenset(
    {"move_nodes", "rename_nodes", "delete_nodes", "delete_edges", "select_nodes"}
)

#: 需要"工具轮"的 op：结果要回灌给模型才能用得上
TOOL_OPS = frozenset({"web_fetch", "asset_operator", "ask_user"})

#: 单轮 op 总数上限（模型抽风时别把整批塞进来）
MAX_OPS_PER_TURN = 40

#: 节点投影字段（``get_nodes`` 的 fields / path 首段）
PROJECTION_FIELDS = ("label", "type", "position", "ports", "data", "outputs")

#: ``asset_operator`` 允许的动作。
#:
#: ``get`` 是"按 id 读一条"的动作名（简报里写作 ``read``，两个都收，内部统一成
#: ``get``：前端执行器与既有实现用 ``get``，改名字等于改行为）。
#:
#: ``delete`` 放开了，但**不是硬删**：服务端 ``assets.py`` 会把行快照 + 文件挪进
#: 暂存区（可 ``restore`` 回来），并且要求用户在前端点确认后才执行。模型自己在
#: JSON 里写 ``confirm:true`` 不构成授权 —— 那个字段只表示"我认为需要删"，
#: 真正的确认来自用户点击（``POST /api/agent/asset/delete`` 才会传 ``confirm``）。
ASSET_ACTIONS = ("list", "get", "get_url", "rename", "tag", "delete")

#: 动作别名：简报里的 ``read`` 归一化成实现里的 ``get``。
#: 别名也要进 ``action`` 的 enum，否则校验先一步拒掉 ``read``，
#: 归一化永远轮不到执行（这个顺序踩过一次）。
_ASSET_ACTION_ALIASES = {"read": "get"}
_ASSET_ACTION_VALUES = ASSET_ACTIONS + tuple(_ASSET_ACTION_ALIASES)

#: 提问卡字段类型（与前端 askUser 执行器一致）
QUESTION_TYPES = ("input", "textarea", "radio", "checkbox", "select", "inputNumber", "switch")


class OpError(ValueError):
    """单条 op 不合契约。``reason`` 是给用户看的中文短句，不含内部细节。"""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class F:
    """一个参数的类型与边界。

    kind:
    - ``str`` / ``int`` / ``bool``：标量；
    - ``str_list``：字符串数组（可限定枚举、去重、条数）；
    - ``obj_list``：对象数组（``item_fields`` 描述每个对象的字段）。
    """

    kind: str
    required: bool = False
    enum: tuple[str, ...] | None = None
    lo: int | None = None
    hi: int | None = None
    max_chars: int | None = None
    max_items: int | None = None
    item_enum: tuple[str, ...] | None = None
    unique: bool = False
    default: Any = None
    item_fields: dict[str, "F"] = dc_field(default_factory=dict)


@dataclass(frozen=True)
class OpSpec:
    group: str
    fields: dict[str, F]


#: 每条 op 都可以带 ``op_id``：前端按它去重，重放同一段 JSON 不会二次生效
_OP_ID = F("str", max_chars=64)

#: ``get_nodes`` 的 path：最多 64 段、首段必须是投影字段、序列化后 ≤2048 字节
_PATH = F("str_list", max_items=64, max_chars=256)

OP_SPECS: dict[str, OpSpec] = {
    # ---------- 只读 ----------
    "get_canvas": OpSpec(
        "read",
        {
            "include": F("str_list", max_items=2, item_enum=("canvases", "node_types")),
            "limit": F("int", lo=1, hi=100, default=30),
            "cursor": F("str", max_chars=4096),
        },
    ),
    "find_nodes": OpSpec(
        "read",
        {
            "query": F("str", max_chars=200),
            "types": F("str_list", max_items=20, max_chars=64, unique=True),
            "selected_only": F("bool"),
            "limit": F("int", lo=1, hi=100, default=30),
            "cursor": F("str", max_chars=4096),
        },
    ),
    "get_nodes": OpSpec(
        "read",
        {
            "node_ids": F("str_list", required=True, max_items=20, max_chars=256, unique=True),
            "fields": F("str_list", max_items=6, item_enum=PROJECTION_FIELDS),
            "data_keys": F("str_list", max_items=20, max_chars=256, unique=True),
            "path": _PATH,
            "value_offset": F("int", lo=0, hi=1_000_000, default=0),
            "value_limit": F("int", lo=1, hi=100, default=30),
            "text_offset": F("int", lo=0, hi=10_000_000, default=0),
            "text_limit": F("int", lo=1, hi=4000, default=1000),
            "cursor": F("str", max_chars=4096),
        },
    ),
    "get_edges": OpSpec(
        "read",
        {
            "node_ids": F("str_list", max_items=20, max_chars=256, unique=True),
            "direction": F("str", enum=("incoming", "outgoing", "both"), default="both"),
            "limit": F("int", lo=1, hi=200, default=100),
            "cursor": F("str", max_chars=4096),
        },
    ),
    "get_node_tools": OpSpec(
        "read",
        {"node_ids": F("str_list", required=True, max_items=20, max_chars=256, unique=True)},
    ),
    # ---------- 局部修改 ----------
    "move_nodes": OpSpec(
        "write",
        {
            "moves": F(
                "obj_list",
                required=True,
                max_items=20,
                item_fields={
                    "id": F("str", required=True, max_chars=256),
                    "x": F("int", required=True, lo=-1_000_000, hi=1_000_000),
                    "y": F("int", required=True, lo=-1_000_000, hi=1_000_000),
                },
            )
        },
    ),
    "rename_nodes": OpSpec(
        "write",
        {
            "renames": F(
                "obj_list",
                required=True,
                max_items=20,
                item_fields={
                    "id": F("str", required=True, max_chars=256),
                    "title": F("str", required=True, max_chars=128),
                },
            )
        },
    ),
    # 删除有硬上限：单轮 ≤10，且前端还会拒绝"有下游连线"和"正在运行"的节点
    "delete_nodes": OpSpec(
        "write",
        {"ids": F("str_list", required=True, max_items=10, max_chars=256, unique=True)},
    ),
    "delete_edges": OpSpec(
        "write",
        {"edge_ids": F("str_list", required=True, max_items=10, max_chars=256, unique=True)},
    ),
    "select_nodes": OpSpec(
        "write",
        {"ids": F("str_list", max_items=50, max_chars=256, unique=True)},
    ),
    # ---------- 工具 ----------
    "web_fetch": OpSpec("tool", {"url": F("str", required=True, max_chars=2048)}),
    "asset_operator": OpSpec(
        "tool",
        {
            "action": F("str", required=True, enum=_ASSET_ACTION_VALUES),
            "asset_id": F("str", max_chars=64),
            "kind": F("str", enum=("image", "audio", "video")),
            "query": F("str", max_chars=200),
            # 改名只改显示名（服务端 PATCH /rename），不动 storage_key 与文件
            "filename": F("str", max_chars=255),
            # 打标签是整体替换语义（与服务端 PUT /tags 一致）
            "tags": F("str_list", max_items=20, max_chars=40, unique=True),
            "cursor": F("str", max_chars=1024),
            "limit": F("int", lo=1, hi=50, default=20),
            # 只是模型"我觉得该删"的意图声明，**不构成授权**：真正的确认由用户在
            # 前端的确认卡上点击产生（见 agent_tools/assets.py 与 AgentPanel）
            "confirm": F("bool"),
        },
    ),
    "ask_user": OpSpec(
        "tool",
        {
            "questions": F(
                "obj_list",
                required=True,
                max_items=4,
                item_fields={
                    "field": F("str", required=True, max_chars=64),
                    "title": F("str", required=True, max_chars=200),
                    "type": F("str", required=True, enum=QUESTION_TYPES),
                    "options": F("str_list", max_items=20, max_chars=300, unique=True),
                    "required": F("bool"),
                },
            )
        },
    ),
}

#: 全部合法 op（老 + 新）。``routers/agent.py`` 的放行集合就是它。
ALL_OPS = LEGACY_OPS | READ_OPS | WRITE_OPS | TOOL_OPS


# ---------------------------------------------------------------- 提示词片段

#: 紧凑目录：一行一个 op，只写参数名，不写示例值。
#:
#: 这是**唯一**常驻注入的部分；参数细节按用户消息分组注入（见 ``DETAIL_GROUPS``）。
#: 目的是把系统提示词涨幅压在 1.5 倍以内 —— 这段约 600 字符。
OP_CATALOG = """读：get_canvas{include[],limit?,cursor?} 概览；include 用数组，别写 "all"
  find_nodes{query?,types?,limit?} 搜索 · get_edges{node_ids?,direction?} 连线
  get_nodes{node_ids[],fields?} 详情（data_keys/path 少用）· get_node_tools{node_ids[]} 可用 op
建：add_node 的 id 只给本批 connect 引用(落库换新 id)；别重复建同名节点，改就用 set_prompt/rename_nodes
改：move_nodes{moves[{id,x,y}]} · rename_nodes{renames[{id,title}]} · select_nodes{ids[]}
  delete_nodes{ids[]} 单轮≤10，有下游连线或在跑的删不掉 · delete_edges{edge_ids[]} 唯一输入边删不掉
工具：web_fetch{url} 只抓公开网页(禁内网/本机) · asset_operator{action,asset_id?,query?,filename?,tags?}
  action=list|get|get_url|rename|tag|delete；delete 只产确认卡要用户点，别重复发
  ask_user{questions[{field,title,type,options?}]} 缺关键信息时问，最多 3 轮"""

#: 分组详情：只在用户消息命中关键词时追加，避免一股脑塞进提示词。
DETAIL_GROUPS: dict[str, str] = {
    "read": """读画布规则：
1. get_canvas 只有概览，看内容要按范围调 find_nodes/get_nodes/get_edges。
2. 已知 ID 直接 get_nodes，别先全量列举。
3. 分批只留摘要和 cursor，别把每页详情堆回来。
4. 读的结果下一轮回灌，本轮别假设已看到内容。""",
    "write": """改画布规则：
1. 改已有节点用 move_nodes / rename_nodes，别删了重建（会丢提示词和产物）。
2. delete_nodes 单轮≤10；有下游连线或正在运行的节点删不掉，那就说明原因别硬删。
3. 每个写 op 带唯一 op_id，重放不二次生效。""",
    "tool": """工具规则：
1. web_fetch 只抓公开 http/https 网页，不支持内网/本机/file://。
2. asset_operator 可以查看/取链接/改名/打标签；delete 会先弹确认卡给用户，
   你写 confirm:true 也不算授权，所以别反复发同一个 delete。
3. 关键信息缺失（比例/时长/风格/预算）用 ask_user 一次问清，别编造；最多连续 3 轮。""",
}

#: 关键词 → 分组。命中即注入该组详情。
_GROUP_KEYWORDS: dict[str, tuple[str, ...]] = {
    "read": (
        "看", "查", "现有", "已有", "画布上", "哪些", "列表", "详情", "连线",
        "节点", "搜索", "概览", "什么", "读",
    ),
    "write": (
        "移动", "挪", "位置", "排版", "布局", "改名", "重命名", "删除", "删掉",
        "删了", "移除", "选中", "整理",
    ),
    "tool": (
        "素材", "图片库", "素材库", "网页", "链接", "网址", "抓取", "联网",
        "资料", "参考", "追问", "问我", "确认一下", "不清楚",
    ),
}

#: 详情注入上限：**一组**。
#:
#: 实测（同一 fixture：3 节点 / 3 模型 / 典型中文短句）：
#: 老提示词 1406 字符 ≈ 754 tokens；本目录 → 一组详情 2133 字符 ≈ 1144 tokens；
#: 两组 2362 字符 ≈ 1267 tokens —— 超了「典型 ≤1.12k」的预算，所以砍到一组，
#: 并把删素材要确认、web_fetch 只抓公开网页、ask_user 轮数这些**安全条款**
#: 压成 ``OP_CATALOG`` 里的一行短句（目录永远注入），不靠详情组兜底。
MAX_DETAIL_GROUPS = 1

#: 命中超过上限时的保留优先级：读组必须留，其次是工具组（联网/追问的边界规则
#: 写错会直接出安全问题），最后才是写组（写组规则服务端也会兜住）。
_GROUP_PRIORITY = ("read", "tool", "write")


def select_detail_groups(message: str) -> list[str]:
    """按用户消息挑要注入的详情分组。

    **安全默认：读组永远注入**。实测「帮我把第二镜改一下」这类话可能不含任何
    预设关键词，而 Agent 看不见画布就什么也做不了 —— 所以宁可多花一点提示词，
    也不能出现"一组都没命中"的裸奔状态。
    """
    text = (message or "").lower()
    hit = [
        name
        for name in _GROUP_PRIORITY
        if name == "read" or any(w in text for w in _GROUP_KEYWORDS[name])
    ]
    return hit[:MAX_DETAIL_GROUPS]


# ---------------------------------------------------------------- 校验

_SNAKE = re.compile(r"(?<!^)(?=[A-Z])")


def _snake(key: str) -> str:
    """``nodeIds`` → ``node_ids``：模型常照抄驼峰，统一归一化后再校验。"""
    return _SNAKE.sub("_", key).lower()


def _norm_enum_value(value: str) -> str:
    """枚举值也归一化：``nodeTypes`` → ``node_types``，``both`` 保持原样。"""
    return _snake(value)


def _as_int(value: Any) -> int | None:
    """只接受真整数（或值恰为整数的浮点）；``True`` 不算 1。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _check_str(name: str, value: Any, spec: F) -> str:
    if not isinstance(value, str):
        raise OpError(f"{name} 必须是字符串")
    if spec.max_chars is not None and len(value) > spec.max_chars:
        raise OpError(f"{name} 超过 {spec.max_chars} 字符上限")
    if spec.enum is not None:
        normalized = _norm_enum_value(value)
        if normalized not in spec.enum:
            raise OpError(f"{name} 只能是 {'/'.join(spec.enum)}")
        return normalized
    return value


def _check_str_list(name: str, value: Any, spec: F) -> list[str]:
    if not isinstance(value, list):
        raise OpError(f"{name} 必须是字符串数组")
    if spec.max_items is not None and len(value) > spec.max_items:
        raise OpError(f"{name} 最多 {spec.max_items} 项")
    out: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise OpError(f"{name} 的每一项都必须是字符串")
        if spec.max_chars is not None and len(item) > spec.max_chars:
            raise OpError(f"{name} 的单项超过 {spec.max_chars} 字符上限")
        if spec.item_enum is not None:
            normalized = _norm_enum_value(item)
            if normalized not in spec.item_enum:
                raise OpError(f"{name} 的取值只能是 {'/'.join(spec.item_enum)}")
            item = normalized
        out.append(item)
    if spec.unique:
        # 重复项**去重**而不是报错：模型经常把同一个 id 写两遍，
        # 为此丢掉整条 op 不划算，而去重后语义完全一致（写 op 也是幂等的）。
        seen: set[str] = set()
        out = [x for x in out if not (x in seen or seen.add(x))]
    return out


def _check_obj_list(name: str, value: Any, spec: F) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise OpError(f"{name} 必须是对象数组")
    if spec.max_items is not None and len(value) > spec.max_items:
        raise OpError(f"{name} 最多 {spec.max_items} 项")
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(value):
        if not isinstance(item, dict):
            raise OpError(f"{name}[{idx}] 必须是对象")
        flat = {_snake(str(k)): v for k, v in item.items()}
        out.append(_validate_fields(flat, spec.item_fields, where=f"{name}[{idx}]."))
    return out


def _validate_fields(raw: dict[str, Any], specs: dict[str, F], *, where: str = "") -> dict[str, Any]:
    """按 spec 校验并归一化一份字段表。

    未知键**忽略**（不报错）：模型偶尔多写一个 ``why``/``note``，为此丢掉整条 op
    代价太大；契约的硬约束在"已知键的类型与边界"上。
    """
    out: dict[str, Any] = {}
    for name, spec in specs.items():
        if name not in raw or raw[name] is None:
            if spec.required:
                raise OpError(f"缺少必填参数 {where}{name}")
            if spec.default is not None:
                out[name] = spec.default
            continue
        value = raw[name]
        if spec.kind == "str":
            out[name] = _check_str(f"{where}{name}", value, spec)
        elif spec.kind == "int":
            parsed = _as_int(value)
            if parsed is None:
                raise OpError(f"{where}{name} 必须是整数")
            if spec.lo is not None and parsed < spec.lo:
                raise OpError(f"{where}{name} 不能小于 {spec.lo}")
            if spec.hi is not None and parsed > spec.hi:
                raise OpError(f"{where}{name} 不能大于 {spec.hi}")
            out[name] = parsed
        elif spec.kind == "bool":
            if not isinstance(value, bool):
                raise OpError(f"{where}{name} 必须是布尔值")
            out[name] = value
        elif spec.kind == "str_list":
            out[name] = _check_str_list(f"{where}{name}", value, spec)
        elif spec.kind == "obj_list":
            out[name] = _check_obj_list(f"{where}{name}", value, spec)
        else:  # pragma: no cover - spec 写错才会到这里
            raise OpError(f"{where}{name} 的参数定义非法")
    return out


def _check_path(op: dict[str, Any]) -> None:
    """``path`` 的三条额外约束：首段是投影字段、≤64 段、序列化 ≤2048 字节。"""
    path = op.get("path")
    if path is None:
        if (op.get("text_offset") or 0) > 0 or (op.get("value_offset") or 0) > 0:
            raise OpError("text_offset/value_offset 大于 0 时必须提供 path")
        return
    if path[0] not in PROJECTION_FIELDS:
        raise OpError(f"path 首段必须是 {'/'.join(PROJECTION_FIELDS)} 之一")
    encoded = json.dumps(path, ensure_ascii=False).encode("utf-8")
    if len(encoded) > 2048:
        raise OpError("path 序列化后不能超过 2048 字节")


def validate_op(raw: dict[str, Any]) -> dict[str, Any]:
    """校验一条**新** op，返回归一化后的副本（键统一 snake_case）。"""
    op_name = raw.get("op")
    spec = OP_SPECS.get(op_name)
    if spec is None:
        raise OpError(f"不认识的 op：{op_name}")
    flat = {_snake(str(k)): v for k, v in raw.items()}
    fields = dict(spec.fields)
    fields["op_id"] = _OP_ID
    out = _validate_fields(flat, fields)
    out["op"] = op_name
    if op_name == "get_nodes":
        _check_path(out)
    if op_name == "ask_user":
        for idx, question in enumerate(out["questions"]):
            if question["type"] in ("radio", "checkbox", "select") and not question.get("options"):
                raise OpError(f"questions[{idx}] 是选择类，必须提供 options")
    if op_name == "asset_operator":
        action = _ASSET_ACTION_ALIASES.get(out["action"], out["action"])
        out["action"] = action
        # 动作与必填参数的配对校验：改名没名字、打标签没标签都是白跑一趟
        if action in ("get", "rename", "tag", "get_url", "delete") and not out.get("asset_id"):
            raise OpError(f"action={action} 必须提供 asset_id")
        if action == "rename" and not out.get("filename"):
            raise OpError("action=rename 必须提供 filename")
        if action == "tag" and not out.get("tags"):
            raise OpError("action=tag 必须提供 tags")
        if action == "get_url" and not out.get("asset_id"):
            raise OpError("action=get_url 必须提供 asset_id")
        # 删除必须点名删哪一个：不提供 asset_id 的 delete 一律当危险操作拒掉
        if action == "delete" and not out.get("asset_id"):
            raise OpError("action=delete 必须提供 asset_id（不能批量删素材）")
    return out


def clean_ops(
    raw_ops: Any, *, tool_round: int = 0, ask_round: int = 0
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """过滤模型给的 operations：只放行已知 op，坏的丢弃并记录原因。

    返回 ``(保留的 op, 丢弃回执)``。丢弃回执给前端展示（"模型想做的 X 被拒绝：原因"），
    绝不静默吞掉 —— 用户有权知道 Agent 想干什么但被挡了。

    老 5 个 op **原样透传**（不校验字段），行为与改造前完全一致。
    """
    kept: list[dict[str, Any]] = []
    dropped: list[dict[str, str]] = []
    if not isinstance(raw_ops, list):
        return kept, dropped
    for item in raw_ops:
        if len(kept) >= MAX_OPS_PER_TURN:
            dropped.append({"op": "?", "reason": f"单轮最多 {MAX_OPS_PER_TURN} 个操作，其余已忽略"})
            break
        if not isinstance(item, dict):
            dropped.append({"op": "?", "reason": "操作必须是对象"})
            continue
        name = item.get("op")
        if not isinstance(name, str) or name not in ALL_OPS:
            dropped.append({"op": str(name)[:32], "reason": "不支持的操作"})
            continue
        if name in LEGACY_OPS:
            kept.append(item)
            continue
        # 工具轮已到上限：工具类 op 不再执行，直接告诉模型原因
        if name in TOOL_OPS and tool_round >= MAX_TOOL_ROUNDS:
            dropped.append({"op": name, "reason": f"工具调用已达 {MAX_TOOL_ROUNDS} 轮上限"})
            continue
        # 追问轮已到上限：第 4 次 ask_user 直接丢弃，别让对话卡在提问上
        if name == "ask_user" and ask_round >= MAX_ASK_ROUNDS:
            dropped.append({"op": name, "reason": f"追问已达 {MAX_ASK_ROUNDS} 轮上限，请按默认假设继续"})
            continue
        try:
            kept.append(validate_op(item))
        except OpError as exc:
            dropped.append({"op": name, "reason": exc.reason})
    return kept, dropped


#: 单次对话里允许的"工具轮"上限（每轮都是一次真实模型调用，会再计费）
MAX_TOOL_ROUNDS = 2

#: 连续追问上限：第 4 次 ask_user 会被丢弃（用户不回答也要能继续干活）
MAX_ASK_ROUNDS = 3
