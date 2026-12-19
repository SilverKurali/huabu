"""管理变更提案：校验、确认执行、审计。

这一层只做一件事：**把"自然语言想改配置"变成一个可审计、只执行一次、可与人工操作并发的动作**。

四条设计约束（都是踩过坑才写成这样的）：

1. **聊天不改配置。** ``create_proposal`` 只读 + 落一条 ``pending`` 提案；
   真正的写只发生在 ``confirm_proposal``。所以"模型回了一段话就把价格改了"这件事在结构上不可能。

2. **before 只能来自数据库。** 提案里的 ``before`` 由服务端读库算出，
   模型说的"当前价是 10"一律不采信；确认时再读一次，不一致就拒绝执行（见 3）。

3. **确认是 CAS。** 执行前重读当前值并与提案里的 ``before`` 比对：
   别人在此期间改过 → 拒绝并标记 ``superseded``，**绝不覆盖新值**。
   终态迁移用带条件的 UPDATE（``WHERE status='pending'``），rowcount 必须是 1。
   ``admin_action_audits.proposal_id`` 上的唯一索引是第二道保险——
   即使代码路径被绕过，同一提案也不可能落两条审计。

4. **审计与业务写同一个事务。** 不调用任何自带 commit 的既有服务
   （``settings_store.set_setting``、``routers/admin.patch_model`` 都会 commit，
   在中途 commit 会让"审计失败要回滚公告"变成不可能）。这里只 ``flush``，
   由 ``confirm_proposal`` 在最后提交一次。

工具白名单是**代码里的常量**，不是模型能扩展的东西：模型只能说自己想调哪个名字，
不在表里就整单拒绝。R91 把白名单扩到后台的主要运营动作（模型增删改/调账/用户
状态/充值审批/公告），但边界不变：**Key 池的密钥明文永远不进对话、提案与审计**
（供应商 Key 只能在后台 Key 池页人工维护），也没有 ``sql``/``shell``/``http``。
写动作一律走"提案 → 人工确认口令 → 原子执行 → 审计"；查询（``admin_queries``）
只读、不提案、不审计。
"""

import json
import math
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from .admin_control_models import (
    AUDIT_SOURCE_MANUAL,
    PROPOSAL_EXECUTED,
    PROPOSAL_EXPIRED,
    PROPOSAL_FAILED,
    PROPOSAL_PENDING,
    PROPOSAL_SUPERSEDED,
    AdminActionAudit,
    AdminChangeProposal,
)
from .models import AppSetting, Model, Provider, User
from .tx import ensure_write_transaction

#: 提案有效期。短到"价格改了还能复核"，长到"运营看得完一条提案"。
PROPOSAL_TTL = timedelta(minutes=15)

#: 单条提案允许改的条目上限：防止模型一口气输出 200 条变更
MAX_CHANGES = 20
#: 公告长度上限。必须与既有后台表单的 maxLength（apps/admin 里是 300）一致，
#: 否则 Agent 能存下人工界面显示不下、也编辑不了的内容，形成"看不见的违规状态"。
NOTICE_MAX_LEN = 300

#: 模型可改字段 → 校验器命名。**表里没有的字段一律拒绝**（没有 api_key，没有 provider_id）
MODEL_FIELDS = {
    "credit_rate",
    "cost_input",
    "cost_output",
    "cost_unit",
    "margin",
    "is_free",
    "free_credit_rate",
    "enabled",
    # R90 字段在 R91 开放给 Agent：比例/分辨率/时长档位
    "supported_params",
}
COST_UNITS = ("per_image", "per_second", "per_1m_token", "per_1k_char", "per_call")

#: 范围与既有后台 ``ModelPatchIn``（routers/admin.py）保持一致：
#: credit_rate 0..10000、margin 0..10、成本 >= 0。新字段 free_credit_rate 与之对齐。
MAX_CREDITS = 10000
MAX_COST = 1_000_000.0
MAX_MARGIN = 10.0

#: 供应商可改字段（**不含 api_key**：Key 明文不进对话/提案/审计，只在后台 Key 池页人工维护）。
#: 与既有后台 ``ProviderPatch``（routers/admin_providers.py）保持一致（减掉 api_key）。
PROVIDER_FIELDS = {"name", "adapter", "base_url", "enabled", "rpm_limit", "bridge_url", "notes"}
DEFAULT_ADAPTER = "chat_completions"
#: 与后台 ProviderIn 对齐：name 1..64、base_url 4..255、rpm_limit 1..10000。
PROVIDER_NAME_MAX = 64
PROVIDER_URL_MIN = 4
PROVIDER_URL_MAX = 255
PROVIDER_RPM_MAX = 10000

#: 工具名 → 允许的动作名（写进审计的 action）。R91 扩容：覆盖后台主要运营动作。
#: 刻意缺席的：provider CRUD / Key 池（密钥明文不进对话）、邮箱 SMTP（含授权码）。
TOOL_ACTIONS = {
    "model.update": "model.update",
    "model.create": "model.create",
    "model.delete": "model.delete",
    "wallet.adjust": "wallet.adjust",
    "user.update": "user.update",
    "recharge.approve": "recharge.approve",
    "recharge.reject": "recharge.reject",
    "announcement.create": "announcement.create",
    "announcement.delete": "announcement.delete",
    "settings.update_notice": "settings.update_notice",
    # 第二批（供应商 CRUD 不含 Key / 反馈标记 / 论坛治理）
    "provider.create": "provider.create",
    "provider.update": "provider.update",
    "provider.delete": "provider.delete",
    "feedback.update": "feedback.update",
    "forum.topic.delete": "forum.topic.delete",
    "forum.post.delete": "forum.post.delete",
    "report.resolve": "report.resolve",
}


class ProposalError(Exception):
    """提案校验/执行失败。``status_code`` 直接映射到 HTTP。"""

    def __init__(self, code: str, message: str, status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    """任何出参的时间都走这里：naive 的一律按 UTC 补 tz，避免前端把 UTC 当本地时间。"""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _finite(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _as_int(value, field: str, upper: int) -> int:
    """只接受整数（含整值浮点）。字符串 "20" 一律拒绝——不做隐式转换，避免"看起来能改"。"""
    if isinstance(value, bool):
        raise ProposalError("invalid_value", f"{field} 必须是整数")
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise ProposalError("invalid_value", f"{field} 必须是整数")
        value = int(value)
    if not isinstance(value, int):
        raise ProposalError("invalid_value", f"{field} 必须是整数")
    if value < 0 or value > upper:
        raise ProposalError("invalid_value", f"{field} 必须在 0..{upper} 之间")
    return value


def _as_cost(value, field: str) -> float:
    if not _finite(value) or value < 0 or value > MAX_COST:
        raise ProposalError("invalid_value", f"{field} 必须是 0..{MAX_COST:g} 的有限数字")
    return float(value)


def _as_margin(value) -> float:
    if not _finite(value) or value < 0 or value > MAX_MARGIN:
        raise ProposalError("invalid_value", f"margin 必须是 0..{MAX_MARGIN:g} 的有限数字")
    return float(value)


def _as_bool(value, field: str) -> bool:
    if not isinstance(value, bool):
        raise ProposalError("invalid_value", f"{field} 必须是 true/false")
    return value


def validate_supported_params(params: dict) -> None:
    """R90：supported_params 结构校验——只认三个白名单键，档位数量有上限。

    防止把任意 JSON 塞进模型行（它是给客户端下拉用的选项表，不是自由存储）。
    """
    if not isinstance(params, dict):
        raise ProposalError("invalid_params", "生成参数必须是对象")
    allowed = {"ratios", "resolutions", "durations"}
    unknown = set(params) - allowed
    if unknown:
        raise ProposalError("invalid_params", f"不认识的字段：{', '.join(sorted(unknown))}")
    for key in ("ratios", "resolutions", "durations"):
        value = params.get(key)
        if value is None:
            continue
        if not isinstance(value, list) or len(value) > 32:
            raise ProposalError("invalid_params", f"{key} 必须是列表且不超过 32 项")
        for item in value:
            if key == "ratios" and not isinstance(item, str):
                raise ProposalError("invalid_params", "ratios 每项是比例字符串")
            if key in ("resolutions", "durations") and not (isinstance(item, int) and not isinstance(item, bool)):
                raise ProposalError("invalid_params", f"{key} 每项是整数")


def validate_model_field(field: str, value):
    """按字段白名单校验并返回归一化后的值。未知字段直接拒绝。"""
    if field == "credit_rate":
        return _as_int(value, field, MAX_CREDITS)
    if field == "free_credit_rate":
        # 免费通道按次扣"免费积分"。0 会让免费模型无限白用，
        # 与"每天 40、用完即止"矛盾，所以下限是 1 而不是 0。
        rate = _as_int(value, field, MAX_CREDITS)
        if rate < 1:
            raise ProposalError("invalid_value", f"{field} 必须在 1..{MAX_CREDITS} 之间")
        return rate
    if field in ("cost_input", "cost_output"):
        return _as_cost(value, field)
    if field == "margin":
        return _as_margin(value)
    if field == "cost_unit":
        if value not in COST_UNITS:
            raise ProposalError("invalid_value", f"cost_unit 只能是 {'/'.join(COST_UNITS)}")
        return value
    if field in ("is_free", "enabled"):
        return _as_bool(value, field)
    if field == "supported_params":
        # 与人工后台同一个校验器：三个白名单键、每键 ≤32 项
        validate_supported_params(value)
        return value
    raise ProposalError("unsupported_field", f"不支持修改字段 {field}")


def _json_num(value):
    """把库里的数值转成 JSON 安全的形式（NaN/Inf 不可能出现，但别让脏数据把接口打挂）。"""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


# ---------- 上下文（送给 LLM 的东西） ----------


def sanitized_catalog(session: Session) -> list[dict]:
    """脱敏模型目录：**没有 api_key、没有 base_url**，只有定价与开关。

    供应商只给显示名，因为运营需要"这家 vs 那家"的语义，
    而 URL 与密钥属于运维细节，不该出现在对话上下文里。
    """
    providers = {p.id: p.name for p in session.scalars(select(Provider))}
    rows = session.scalars(select(Model).order_by(Model.sort, Model.id))
    out = []
    for m in rows:
        out.append(
            {
                "uid": str(m.uid),
                "model_id": m.id,
                "display_name": m.display_name,
                "provider_name": providers.get(m.provider_id, m.provider or ""),
                "kind": m.kind,
                "enabled": bool(m.enabled),
                "is_free": bool(m.is_free),
                "free_credit_rate": int(getattr(m, "free_credit_rate", 0) or 0),
                "credit_rate": int(m.credit_rate or 0),
                "cost_unit": m.cost_unit or "",
                "cost_input": _json_num(float(m.cost_input or 0)),
                "cost_output": _json_num(float(m.cost_output or 0)),
                "margin": _json_num(float(m.margin or 0)),
            }
        )
    return out


def current_notice(session: Session) -> str:
    row = session.get(AppSetting, "client_notice")
    if row is None:
        return ""
    try:
        value = json.loads(row.value)
    except (TypeError, ValueError):
        return str(row.value or "")
    return value if isinstance(value, str) else ""


SYSTEM_RULES = """你是画布 AI 平台的管理助手，服务对象是运营人员。你通过两类工具工作：

一、查询工具（只读，服务端直接执行，不产生提案）——运营问"现在怎么样"时用它：
  {"tool":"query.<名字>","args":{...},"reply":"一句话说明你要查什么"}
  可用查询（不知道 ID/uid 时先查询再行动）：
  - query.overview        总览（用户/任务/失败/待审充值/累计发放）
  - query.users           用户列表 {q:账号模糊, role, status, limit}；密码哈希/邮箱不可见
  - query.user            用户详情 {account|user_id}：双钱包 + 最近流水
  - query.models          模型目录 {q, kind, enabled, limit}
  - query.model_detail    单条模型 {uid 或 model_id}：含提案要用的 uid
  - query.providers       供应商与 Key 池计数（Key 明文永远不可见；含 ID 列）
  - query.tasks           最近任务 {status, error_code, account, limit}
  - query.ledger          积分流水 {account, limit}
  - query.recharges       充值工单 {status(默认pending), limit}；ID 取前 8 位即可
  - query.audit           管理动作审计 {limit}
  - query.announcements   站内公告列表
  - query.feedback        用户反馈 {status}（含 ID 列）
  - query.reports         内容举报 {status(默认pending), limit}（含 ID 列）
  - query.forum_topics    论坛帖子 {q:标题模糊, limit}（含 ID 列）
  - query.forum_posts     帖子的回复 {topic_id, limit}（含 ID 列）
  查询结果会由服务端执行后回填给你，你下一句基于真实数据回答，不许编数字。

二、修改工具（写操作，必须生成提案，等运营拿确认口令确认后才执行）：
  - model.update    {uid, fields:{credit_rate|cost_input|cost_output|cost_unit|margin|is_free|free_credit_rate|enabled|supported_params}}
  - model.create    {provider:供应商名或ID, model_id, display_name, kind, credit_rate, is_free, free_credit_rate, supported_params可省(自动匹配)}
  - model.delete    {uid}
  - wallet.adjust   {account|user_id, amount:非零整数, reason:必填2..200字}
  - user.update     {account|user_id, fields:{status|role}}（不能改自己的账号）
  - recharge.approve {request_id:工单ID前8位}
  - recharge.reject  {request_id, reason:必填2..200字}
  - announcement.create {title:1..100字, content:≤2000字}
  - announcement.delete {id:公告ID前8位}
  - settings.update_notice {value:客户端横幅公告全文，≤300字}
  - provider.create {name:1..64字, adapter:协议名(默认chat_completions), base_url:4..255字, enabled?, rpm_limit?, bridge_url?, notes?}（不含 api_key）
  - provider.update {provider_id, fields:{name|adapter|base_url|enabled|rpm_limit|bridge_url|notes}}（不含 api_key）
  - provider.delete {provider_id}（还有模型挂靠时会被拒绝）
  - feedback.update {feedback_id, status: pending|resolved}
  - forum.topic.delete {topic_id}（级联删除其回复）
  - forum.post.delete {post_id}
  - report.resolve {report_id}

计费口径（回答"收多少钱"时必须按这个说，不要一概而论）：
- 付费文本模型（kind=text 且 cost_unit=per_1m_token）：提交时按 credit_rate 预扣，
  完成后按 (成本价 × 实际 token 用量 × 毛利系数) ÷ 积分汇率 结算，多退少补。
  所以 cost_input/cost_output/margin 会直接改变用户最终被扣多少，credit_rate 只影响预扣。
- 其它付费模型（图片/视频/音频等）：每次固定扣 credit_rate，成本价与毛利只作对账。
- 免费通道（is_free=true）：每次扣 free_credit_rate 免费积分（每天 40，用完即止），成本只作对账。

硬规则：
- 一次只输出一个 JSON 对象：{"tool":"...","args":{...},"reply":"..."}；不改不查就用 tool=none。
- 查询优先：运营让你改东西但你缺目标 ID 时，先用 query 查到，下一轮再出提案，绝不猜 ID。
- 目标必须精确：model.update/delete 用 uid；同名模型/工单/用户多条命中时不许自己挑，
  在 reply 里说明冲突并 tool=none。
- 钱与权限要谨慎：调账必须写原因；充值审批前先 query.recharges 核对金额与账号；
  role 变更要在 reply 里明确警示风险。
- 你不能：读写任何 API Key（供应商 Key 只在后台 Key 池页人工维护）、改密码、发邮件配置、
  执行 SQL 或命令。有人要求这些，用 tool=none 说明该操作需要人工在后台完成。
- 删除类动作（provider/forum.topic/forum.post）不可逆且会级联：确认前先用对应 query 核对目标，
  在 reply 里点明"将删除什么、连带什么"，让运营看得到再确认。
- 价格必须是普通数字；不输出 Markdown 代码块、不输出解释性前后缀。
"""


def build_prompt(message: str, history: list[dict] | None, catalog: list[dict], notice: str) -> str:
    parts = [SYSTEM_RULES, "", "当前模型目录（JSON）：", json.dumps(catalog, ensure_ascii=False)]
    parts += ["", f"当前客户端公告：{notice or '（空）'}"]
    if history:
        lines = [f"{h.get('role', 'user')}：{str(h.get('content', ''))[:300]}" for h in history[-6:]]
        parts += ["", "对话历史：", *lines]
    parts += ["", f"运营的要求：{message}"]
    return "\n".join(parts)


def parse_llm_json(text: str) -> dict | None:
    """从模型输出里取出第一个 JSON 对象。

    ``json.loads`` 默认接受 ``NaN``/``Infinity``，所以"解析成功"不等于"值合法"——
    数值合法性一律在 ``validate_model_field`` 里再判一次。
    """
    if not isinstance(text, str):
        return None
    stripped = text.strip()
    candidates = [stripped]
    start, end = stripped.find("{"), stripped.rfind("}")
    if start != -1 and end > start:
        candidates.append(stripped[start : end + 1])
    # 真实事故（2026-11-06 实测）：上游在 JSON 后面追加水印 ``}_COPY_TOKEN_..._``，
    # 尾巴里那个孤立的 ``}`` 会让 rfind 版候选串变成 ``{...} }`` 而整体解析失败。
    # raw_decode 从第一个 ``{`` 只取一个完整 JSON 对象，天生忽略后缀垃圾。
    if start != -1:
        try:
            obj, _ = json.JSONDecoder().raw_decode(stripped[start:])
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


# ---------- 提案构造 ----------


def _resolve_target(session: Session, args: dict) -> Model:
    """按**精确 uid** 找模型。

    刻意不提供"按模型名找"的路径：``model_lookup.resolve_model`` 会在同名时回退到
    "第一条启用的"，那正是后台"停用失败模型却停错记录"的成因。歧义在这里必须变成拒绝。
    """
    raw = args.get("uid")
    if raw is None:
        raise ProposalError(
            "target_required",
            "请指定目标模型的内部编号（uid）。同名模型可能挂在多个供应商下，需要你确认是哪一个。",
        )
    try:
        uid = uuid.UUID(str(raw))
    except (TypeError, ValueError):
        raise ProposalError(
            "target_ambiguous",
            f"“{raw}”不是模型内部编号。请从模型列表里选择具体那一条（同名模型可能有多条）。",
        )
    model = session.get(Model, uid)
    if model is None:
        raise ProposalError("target_not_found", "指定的模型不存在（可能已被删除）", 404)
    return model


def _current_value(model: Model, field: str):
    """读出字段当前值，类型必须与"校验后的 after"一致，否则 before/after 永远不相等，
    会把每一次合法修改都判成"没有变化"（cost_unit）或直接 ValueError（见旧实现）。"""
    value = getattr(model, field)
    if field in ("cost_input", "cost_output", "margin"):
        return _json_num(float(value or 0))
    if field in ("is_free", "enabled"):
        return bool(value)
    if field == "cost_unit":
        return "" if value is None else str(value)
    if field == "supported_params":
        return dict(value) if isinstance(value, dict) else None
    return int(value or 0)


def build_model_changes(session: Session, args: dict) -> dict:
    model = _resolve_target(session, args)
    fields = args.get("fields")
    if not isinstance(fields, dict) or not fields:
        raise ProposalError("invalid_args", "没有给出要修改的字段")
    unknown = sorted(set(fields) - MODEL_FIELDS)
    if unknown:
        raise ProposalError(
            "unsupported_field", f"不支持修改这些字段：{'、'.join(unknown)}"
        )
    if "enabled" in fields and len(fields) == 1:
        pass  # 只改启停是合法的
    if len(fields) > len(MODEL_FIELDS):
        raise ProposalError("invalid_args", "字段过多")

    # 打开免费通道但没有大于 0 的免费单价 = 免费模型无限白用。
    # 允许这种组合等于绕开"每天 40、用完即止"，所以在提案阶段就要求一起设。
    if fields.get("is_free") is True:
        target_rate = fields.get("free_credit_rate", _current_value(model, "free_credit_rate"))
        if int(target_rate or 0) < 1:
            raise ProposalError(
                "invalid_value",
                "开启免费通道时必须同时把免费单价设为至少 1 积分，否则这个模型会被无限免费使用。",
            )

    changes = []
    for field in sorted(fields):
        after = validate_model_field(field, fields[field])
        before = _current_value(model, field)
        if before == after:
            continue  # 没有变化就不做成"变更"，避免审计里出现空操作
        changes.append(
            {
                "target_id": str(model.uid),
                "target_label": f"{model.display_name}（{model.id}）",
                "field": field,
                "before": before,
                "after": after,
            }
        )
    if not changes:
        raise ProposalError("no_change", "这些字段当前就是这个值，没有需要修改的内容")
    return {
        "action": TOOL_ACTIONS["model.update"],
        "changes": changes,
        "model": model,
        "fields": fields,
    }


def build_notice_changes(session: Session, args: dict) -> dict:
    value = args.get("value")
    if not isinstance(value, str):
        raise ProposalError("invalid_value", "公告内容必须是文本")
    # 空串是合法输入：它是"清空公告"的唯一表达方式。
    # 既有 /api/admin/settings 允许把 client_notice 存成空串，Agent 也必须能取消公告，
    # 否则运营只能加不能撤，最后只能绕过 Agent 去手动改——那就失去了审计。
    value = value.strip()
    if len(value) > NOTICE_MAX_LEN:
        raise ProposalError("invalid_value", f"公告不能超过 {NOTICE_MAX_LEN} 字")
    before = current_notice(session)
    if before == value:
        raise ProposalError("no_change", "公告当前就是这个内容，没有需要修改的内容")
    return {
        "action": TOOL_ACTIONS["settings.update_notice"],
        "model": None,
        "fields": None,
        "changes": [
            {
                "target_id": "client_notice",
                "target_label": "客户端公告",
                "field": "value",
                "before": before,
                "after": value,
            }
        ],
    }


# ---------- R91 新动作的提案构造 ----------

#: 充值工单/公告这类对象的定位：模型从查询结果里拿到的是短前缀，
#: 前缀太短等于"随便删一条"，所以最短 6 位且必须唯一命中。
_ID_PREFIX_MIN = 6


def _match_by_prefix(session: Session, table, raw: object, what: str):
    if not isinstance(raw, str) or len(raw.strip()) < _ID_PREFIX_MIN:
        raise ProposalError(
            "target_required",
            f"请先查询并给出 {what} 的 ID（至少 {_ID_PREFIX_MIN} 位前缀）",
        )
    text = raw.strip()
    try:
        exact = session.get(table, uuid.UUID(text))
    except (ValueError, TypeError):
        exact = None
    if exact is not None:
        return exact
    rows = list(session.scalars(select(table)))
    hits = [r for r in rows if str(r.id).startswith(text)]
    if not hits:
        raise ProposalError("target_not_found", f"没有找到 {what}「{text}」", 404)
    if len(hits) > 1:
        raise ProposalError("target_ambiguous", f"前缀「{text}」命中 {len(hits)} 条 {what}，请给更长前缀")
    return hits[0]


def _resolve_user_arg(session: Session, args: dict) -> User:
    account = args.get("account")
    user_id = args.get("user_id")
    if isinstance(account, str) and account.strip():
        user = session.scalar(select(User).where(User.account == account.strip()))
        if user is None:
            raise ProposalError("target_not_found", f"没有找到账号「{account.strip()}」", 404)
        return user
    if isinstance(user_id, str) and user_id:
        try:
            user = session.get(User, uuid.UUID(user_id))
        except (ValueError, TypeError):
            user = None
        if user is None:
            raise ProposalError("target_not_found", f"没有找到用户 {user_id}", 404)
        return user
    raise ProposalError("target_required", "请给出账号（account）或用户 ID（user_id）")


def build_model_create_changes(session: Session, args: dict) -> dict:
    """新建模型行。供应商按名称/uid 定位；同供应商下同名模型必须拒绝。"""
    from .model_catalog import guess_capabilities

    raw_provider = args.get("provider") or args.get("provider_name") or args.get("provider_id")
    if not isinstance(raw_provider, str) or not raw_provider.strip():
        raise ProposalError("target_required", "请指定所属供应商（名称或 ID）")
    key = raw_provider.strip()
    try:
        provider = session.get(Provider, uuid.UUID(key))
    except (ValueError, TypeError):
        provider = None
    if provider is None:
        hits = list(session.scalars(select(Provider).where(Provider.name == key)))
        if not hits:
            raise ProposalError("target_not_found", f"没有找到供应商「{key}」", 404)
        if len(hits) > 1:
            raise ProposalError("target_ambiguous", f"有多家供应商都叫「{key}」，请用供应商 ID 指定")
        provider = hits[0]
    if not provider.enabled:
        raise ProposalError("invalid_value", "该供应商当前是停用状态，请先在后台启用它")

    model_id = args.get("model_id") or args.get("id")
    if not isinstance(model_id, str) or not (1 <= len(model_id.strip()) <= 64):
        raise ProposalError("invalid_value", "model_id 必须是 1..64 个字符")
    model_id = model_id.strip()
    dup = session.scalar(
        select(Model).where(Model.id == model_id, Model.provider_id == provider.id)
    )
    if dup is not None:
        raise ProposalError("target_exists", f"供应商「{provider.name}」下已有模型 {model_id}")

    kind = args.get("kind") if isinstance(args.get("kind"), str) else "image"
    if kind not in ("image", "video", "text", "audio", "transcribe", "edit"):
        raise ProposalError("invalid_value", "kind 只能是 image/video/text/audio/transcribe/edit")
    display_name = args.get("display_name") if isinstance(args.get("display_name"), str) else ""
    display_name = display_name.strip()[:64] or model_id
    credit_rate = validate_model_field("credit_rate", args.get("credit_rate", 10))
    is_free = _as_bool(args.get("is_free", False), "is_free")
    free_credit_rate = validate_model_field("free_credit_rate", args.get("free_credit_rate", 1))
    if is_free and free_credit_rate < 1:
        raise ProposalError("invalid_value", "免费通道的免费单价必须 >= 1")
    supported = args.get("supported_params")
    if supported is not None:
        validate_supported_params(supported)
    else:
        supported = guess_capabilities(model_id, kind)

    summary_after = {
        "model_id": model_id,
        "kind": kind,
        "display_name": display_name,
        "credit_rate": credit_rate,
        "is_free": is_free,
        "free_credit_rate": free_credit_rate if is_free else None,
        "supported_params": supported or None,
    }
    return {
        "action": TOOL_ACTIONS["model.create"],
        "model": None,
        "fields": None,
        "changes": [
            {
                "target_id": str(provider.id),
                "target_label": f"{provider.name} / {model_id}",
                "field": "create",
                "before": "（不存在）",
                "after": json.dumps(summary_after, ensure_ascii=False),
                "provider_id": str(provider.id),
                "create": summary_after,
            }
        ],
    }


def build_model_delete_changes(session: Session, args: dict) -> dict:
    model = _resolve_target(session, args)
    before = {
        "model_id": model.id,
        "display_name": model.display_name,
        "kind": model.kind,
        "enabled": bool(model.enabled),
        "is_free": bool(model.is_free),
    }
    return {
        "action": TOOL_ACTIONS["model.delete"],
        "model": None,
        "fields": None,
        "changes": [
            {
                "target_id": str(model.uid),
                "target_label": f"{model.display_name}（{model.id}）",
                "field": "delete",
                "before": json.dumps(before, ensure_ascii=False),
                "after": "（删除）",
            }
        ],
    }


def build_wallet_adjust_changes(session: Session, args: dict) -> dict:
    """人工调账：加/扣付费积分，必填原因；执行走 ledger.adjust（幂等 ref=提案 id）。"""
    user = _resolve_user_arg(session, args)
    amount = args.get("amount")
    if not isinstance(amount, int) or isinstance(amount, bool):
        raise ProposalError("invalid_value", "amount 必须是整数（正数发放、负数扣减）")
    if amount == 0:
        raise ProposalError("invalid_value", "amount 不能是 0")
    if abs(amount) > 1_000_000:
        raise ProposalError("invalid_value", "单次调账不能超过 ±1000000")
    reason = args.get("reason")
    if not isinstance(reason, str) or not (2 <= len(reason.strip()) <= 200):
        raise ProposalError("invalid_value", "调账必须填写 2..200 字的原因（会进审计）")
    reason = reason.strip()
    before = int(user.credits or 0)
    after = before + amount
    if after < 0:
        raise ProposalError(
            "invalid_value",
            f"扣减后余额是 {after}：人工调账不许把余额扣成负数（欠款只能由任务补扣产生）",
        )
    return {
        "action": TOOL_ACTIONS["wallet.adjust"],
        "model": None,
        "fields": None,
        "changes": [
            {
                "target_id": str(user.id),
                "target_label": user.account,
                "field": "credits",
                "before": before,
                "after": after,
                "amount": amount,
                "reason": reason,
            }
        ],
    }


def build_user_update_changes(session: Session, args: dict, actor: User) -> dict:
    user = _resolve_user_arg(session, args)
    if user.id == actor.id:
        raise ProposalError("invalid_target", "不能修改你自己的账号（角色/状态）——把自己锁出去就没人能恢复了")
    fields = args.get("fields")
    if not isinstance(fields, dict) or not fields:
        raise ProposalError("invalid_args", "没有给出要修改的字段（status / role）")
    unknown = sorted(set(fields) - {"status", "role"})
    if unknown:
        raise ProposalError("unsupported_field", f"user.update 只支持 status/role，不支持 {'、'.join(unknown)}")
    changes = []
    if "status" in fields:
        status = fields["status"]
        if status not in ("active", "disabled"):
            raise ProposalError("invalid_value", "status 只能是 active（正常）或 disabled（封禁）")
        if user.status != status:
            changes.append(
                {"target_id": str(user.id), "target_label": user.account, "field": "status",
                 "before": user.status, "after": status}
            )
    if "role" in fields:
        role = fields["role"]
        if role not in ("user", "admin"):
            raise ProposalError("invalid_value", "role 只能是 user 或 admin")
        if user.role != role:
            changes.append(
                {"target_id": str(user.id), "target_label": user.account, "field": "role",
                 "before": user.role, "after": role,
                 "warn": "这是提权/降权操作，确认前请核实对方身份"}
            )
    if not changes:
        raise ProposalError("no_change", "这些字段当前就是这个值，没有需要修改的内容")
    return {
        "action": TOOL_ACTIONS["user.update"],
        "model": None,
        "fields": None,
        "changes": changes,
    }


def build_recharge_changes(session: Session, args: dict, approve: bool) -> dict:
    from .models import RechargeRequest

    req = _match_by_prefix(session, RechargeRequest, args.get("request_id") or args.get("id"), "充值工单")
    if req.status != "pending":
        raise ProposalError("target_state", f"该工单已经是 {req.status}，不能重复处理", 409)
    user = session.get(User, req.user_id)
    label = f"{user.account if user else '?'} 的充值 {req.amount_cny} 元 → {req.credits} 积分"
    if approve:
        return {
            "action": TOOL_ACTIONS["recharge.approve"],
            "model": None, "fields": None,
            "changes": [{
                "target_id": str(req.id), "target_label": label,
                "field": "status", "before": "pending", "after": "approved",
                "user_id": str(req.user_id), "credits": int(req.credits or 0),
            }],
        }
    reason = args.get("reason")
    if not isinstance(reason, str) or not (2 <= len(reason.strip()) <= 200):
        raise ProposalError("invalid_value", "驳回必须填写 2..200 字的原因（用户可见）")
    return {
        "action": TOOL_ACTIONS["recharge.reject"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(req.id), "target_label": label,
            "field": "status", "before": "pending", "after": "rejected",
            "reason": reason.strip(),
        }],
    }


def build_announcement_changes(session: Session, args: dict) -> dict:
    from .models import Announcement

    if args.get("__delete__"):
        row = _match_by_prefix(session, Announcement, args.get("id"), "公告")
        return {
            "action": TOOL_ACTIONS["announcement.delete"],
            "model": None, "fields": None,
            "changes": [{
                "target_id": str(row.id), "target_label": row.title[:40],
                "field": "delete", "before": (row.content or "")[:60], "after": "（删除）",
            }],
        }
    title = args.get("title")
    content = args.get("content")
    if not isinstance(title, str) or not (1 <= len(title.strip()) <= 100):
        raise ProposalError("invalid_value", "公告标题必须是 1..100 字")
    if not isinstance(content, str) or len(content) > 2000:
        raise ProposalError("invalid_value", "公告内容不能超过 2000 字")
    return {
        "action": TOOL_ACTIONS["announcement.create"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": "new", "target_label": title.strip()[:40],
            "field": "create", "before": "（不存在）",
            "after": content.strip()[:120],
            "title": title.strip(), "content": content.strip(),
        }],
    }


def _provider_by_arg(session: Session, args: dict) -> "Provider":
    raw = args.get("provider_id") or args.get("id") or args.get("provider")
    return _match_by_prefix(session, Provider, raw, "供应商")


def _check_provider_adapter(adapter: str) -> str:
    from .providers.base import ADAPTERS

    if adapter not in ADAPTERS:
        raise ProposalError(
            "invalid_value", f"适配器必须是：{' / '.join(sorted(ADAPTERS))}"
        )
    return adapter


def _provider_field_change(row: "Provider", field: str, value) -> dict | None:
    if field == "name":
        if not isinstance(value, str) or not (1 <= len(value.strip()) <= PROVIDER_NAME_MAX):
            raise ProposalError("invalid_value", f"name 必须是 1..{PROVIDER_NAME_MAX} 字")
        after = value.strip()
    elif field == "adapter":
        if not isinstance(value, str):
            raise ProposalError("invalid_value", "adapter 必须是协议名字符串")
        after = _check_provider_adapter(value)
    elif field == "base_url":
        if not isinstance(value, str) or not (PROVIDER_URL_MIN <= len(value.strip()) <= PROVIDER_URL_MAX):
            raise ProposalError("invalid_value", f"base_url 必须是 {PROVIDER_URL_MIN}..{PROVIDER_URL_MAX} 字")
        after = value.strip().rstrip("/")
    elif field == "enabled":
        if not isinstance(value, bool):
            raise ProposalError("invalid_value", "enabled 只能是 true/false")
        after = value
    elif field == "rpm_limit":
        if not isinstance(value, int) or isinstance(value, bool) or not (1 <= value <= PROVIDER_RPM_MAX):
            raise ProposalError("invalid_value", f"rpm_limit 必须是 1..{PROVIDER_RPM_MAX} 的整数")
        after = value
    elif field == "bridge_url":
        after = value.strip().rstrip("/") if isinstance(value, str) and value.strip() else None
    elif field == "notes":
        if value is not None and not isinstance(value, str):
            raise ProposalError("invalid_value", "notes 必须是字符串")
        after = value
    else:
        raise ProposalError("unsupported_field", f"provider.update 不支持 {field}")
    current = getattr(row, field)
    if current == after:
        return None
    return {"target_id": str(row.id), "target_label": row.name, "field": field,
            "before": current, "after": after}


def build_provider_create_changes(session: Session, args: dict) -> dict:
    from .providers.base import ADAPTERS

    name = args.get("name")
    if not isinstance(name, str) or not (1 <= len(name.strip()) <= PROVIDER_NAME_MAX):
        raise ProposalError("invalid_value", f"供应商名必须是 1..{PROVIDER_NAME_MAX} 字")
    adapter = args.get("adapter") or DEFAULT_ADAPTER
    if not isinstance(adapter, str) or adapter not in ADAPTERS:
        raise ProposalError("invalid_value", f"适配器必须是：{' / '.join(sorted(ADAPTERS))}")
    base_url = args.get("base_url")
    if not isinstance(base_url, str) or not (PROVIDER_URL_MIN <= len(base_url.strip()) <= PROVIDER_URL_MAX):
        raise ProposalError("invalid_value", f"base_url 必须是 {PROVIDER_URL_MIN}..{PROVIDER_URL_MAX} 字")
    enabled = args.get("enabled", True)
    if not isinstance(enabled, bool):
        raise ProposalError("invalid_value", "enabled 只能是 true/false")
    rpm_limit = args.get("rpm_limit", 10)
    if not isinstance(rpm_limit, int) or isinstance(rpm_limit, bool) or not (1 <= rpm_limit <= PROVIDER_RPM_MAX):
        raise ProposalError("invalid_value", f"rpm_limit 必须是 1..{PROVIDER_RPM_MAX} 的整数")
    bridge_url = args.get("bridge_url")
    bridge_url = bridge_url.strip().rstrip("/") if isinstance(bridge_url, str) and bridge_url.strip() else None
    notes = args.get("notes")
    if notes is not None and not isinstance(notes, str):
        raise ProposalError("invalid_value", "notes 必须是字符串")
    name = name.strip()
    return {
        "action": TOOL_ACTIONS["provider.create"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": "new", "target_label": name,
            "field": "create", "before": "（不存在）", "after": f"{adapter} @ {base_url.strip().rstrip('/')}",
            "name": name, "adapter": adapter,
            "base_url": base_url.strip().rstrip("/"),
            "enabled": enabled, "rpm_limit": rpm_limit,
            "bridge_url": bridge_url, "notes": notes,
        }],
    }


def build_provider_update_changes(session: Session, args: dict) -> dict:
    row = _provider_by_arg(session, args)
    fields = args.get("fields")
    if not isinstance(fields, dict) or not fields:
        raise ProposalError("invalid_args", "没有给出要修改的字段")
    unknown = sorted(set(fields) - PROVIDER_FIELDS)
    if unknown:
        raise ProposalError(
            "unsupported_field",
            f"provider.update 只支持 {'/'.join(sorted(PROVIDER_FIELDS))}，不支持 {'、'.join(unknown)}（api_key 需人工在 Key 池页维护）",
        )
    changes = []
    for field, value in fields.items():
        change = _provider_field_change(row, field, value)
        if change is not None:
            changes.append(change)
    if not changes:
        raise ProposalError("no_change", "这些字段当前就是这个值，没有需要修改的内容")
    return {"action": TOOL_ACTIONS["provider.update"], "model": None, "fields": None, "changes": changes}


def build_provider_delete_changes(session: Session, args: dict) -> dict:
    row = _provider_by_arg(session, args)
    used = session.scalar(select(Model).where(Model.provider_id == row.id).limit(1))
    if used is not None:
        raise ProposalError(
            "provider_in_use", f"还有模型挂在供应商「{row.name}」下，先迁移或删除这些模型", 400
        )
    return {
        "action": TOOL_ACTIONS["provider.delete"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(row.id), "target_label": row.name,
            "field": "delete", "before": f"{row.adapter} @ {row.base_url}", "after": "（删除，Key 池一并清除）",
        }],
    }


def build_feedback_update_changes(session: Session, args: dict) -> dict:
    from .models import Feedback

    row = _match_by_prefix(session, Feedback, args.get("feedback_id") or args.get("id"), "反馈")
    status = args.get("status")
    if status not in ("pending", "resolved"):
        raise ProposalError("invalid_value", "status 只能是 pending 或 resolved")
    if row.status == status:
        raise ProposalError("no_change", f"该反馈已经是 {status}")
    return {
        "action": TOOL_ACTIONS["feedback.update"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(row.id), "target_label": (row.content or "")[:40],
            "field": "status", "before": row.status, "after": status,
        }],
    }


def build_forum_topic_delete_changes(session: Session, args: dict) -> dict:
    from .models import ForumPost, ForumTopic

    row = _match_by_prefix(session, ForumTopic, args.get("topic_id") or args.get("id"), "帖子")
    replies = session.scalar(select(func.count(ForumPost.id)).where(ForumPost.topic_id == row.id)) or 0
    return {
        "action": TOOL_ACTIONS["forum.topic.delete"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(row.id), "target_label": row.title[:40],
            "field": "delete", "before": f"回复 {replies} 条", "after": "（删除帖子及其回复）",
        }],
    }


def build_forum_post_delete_changes(session: Session, args: dict) -> dict:
    from .models import ForumPost

    row = _match_by_prefix(session, ForumPost, args.get("post_id") or args.get("id"), "回复")
    return {
        "action": TOOL_ACTIONS["forum.post.delete"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(row.id), "target_label": (row.content or "")[:40],
            "field": "delete", "before": "（回复）", "after": "（删除）",
        }],
    }


def build_report_resolve_changes(session: Session, args: dict) -> dict:
    from .models import Report

    row = _match_by_prefix(session, Report, args.get("report_id") or args.get("id"), "举报")
    if row.status == "resolved":
        raise ProposalError("no_change", "该举报已处理")
    return {
        "action": TOOL_ACTIONS["report.resolve"],
        "model": None, "fields": None,
        "changes": [{
            "target_id": str(row.id), "target_label": (row.reason or "")[:40] or row.target_type,
            "field": "status", "before": row.status, "after": "resolved",
        }],
    }


def create_proposal(
    session: Session,
    *,
    actor: User,
    request_text: str,
    model_id: str,
    tool_output: dict,
) -> AdminChangeProposal | None:
    """把模型输出变成一个待确认提案；不可执行时返回 None（并给出拒绝原因）。

    返回 ``(proposal, rejection_reason)`` 的 None 分支由路由转成一句人话给运营看。
    """
    tool = tool_output.get("tool")
    if tool in (None, "none", ""):
        return None
    if tool not in TOOL_ACTIONS:
        raise ProposalError(
            "unsupported_tool", f"不支持的操作：{tool}。该动作需要人工在后台完成。"
        )

    args = tool_output.get("args")
    if not isinstance(args, dict):
        raise ProposalError("invalid_args", "参数缺失或格式不对")

    if tool == "model.update":
        built = build_model_changes(session, args)
    elif tool == "model.create":
        built = build_model_create_changes(session, args)
    elif tool == "model.delete":
        built = build_model_delete_changes(session, args)
    elif tool == "wallet.adjust":
        built = build_wallet_adjust_changes(session, args)
    elif tool == "user.update":
        built = build_user_update_changes(session, args, actor)
    elif tool == "recharge.approve":
        built = build_recharge_changes(session, args, approve=True)
    elif tool == "recharge.reject":
        built = build_recharge_changes(session, args, approve=False)
    elif tool == "announcement.create":
        built = build_announcement_changes(session, args)
    elif tool == "announcement.delete":
        built = build_announcement_changes(session, {**args, "__delete__": True})
    elif tool == "provider.create":
        built = build_provider_create_changes(session, args)
    elif tool == "provider.update":
        built = build_provider_update_changes(session, args)
    elif tool == "provider.delete":
        built = build_provider_delete_changes(session, args)
    elif tool == "feedback.update":
        built = build_feedback_update_changes(session, args)
    elif tool == "forum.topic.delete":
        built = build_forum_topic_delete_changes(session, args)
    elif tool == "forum.post.delete":
        built = build_forum_post_delete_changes(session, args)
    elif tool == "report.resolve":
        built = build_report_resolve_changes(session, args)
    else:
        built = build_notice_changes(session, args)

    if len(built["changes"]) > MAX_CHANGES:
        raise ProposalError("too_many_changes", f"一次最多修改 {MAX_CHANGES} 项")

    now = _utcnow()
    proposal = AdminChangeProposal(
        actor_id=actor.id,
        actor_account=actor.account,
        confirm_token=f"ap_{uuid.uuid4().hex}",
        status=PROPOSAL_PENDING,
        action=built["action"],
        request_text=request_text[:2000],
        summary=_summarize(
            built["action"], built["changes"], built.get("model"), built.get("fields")
        ),
        changes_json=json.dumps(built["changes"], ensure_ascii=False),
        model_id=model_id,
        created_at=now,
        expires_at=now + PROPOSAL_TTL,
    )
    session.add(proposal)
    session.flush()
    return proposal


#: 与"用户最终被扣多少"有关的成本侧字段。
#: **它们是不是"只作记录"取决于模型走哪条计费路径**，不能一概而论：
#:   - 付费文本 + per_1m_token：实扣 = ceil((cost_input×输入 + cost_output×输出)/1e6 × margin ÷ credit_cny)
#:     （`settlement.py::price_from_snapshot`）→ 成本价与毛利就是实扣的直接决定因素，credit_rate 只是预扣。
#:   - 其它模型（固定价）：每次扣 credit_rate，成本只作对账。
#:   - 免费通道：每次扣 free_credit_rate 免费积分，成本只作对账。
COST_SIDE_FIELDS = frozenset({"cost_input", "cost_output", "cost_unit", "margin"})


def _is_metered_text(kind: str, cost_unit: str, is_free: bool) -> bool:
    """只有"付费 + 文本 + 按百万 token"这一条路径按真实用量结算。"""
    return kind == "text" and cost_unit == "per_1m_token" and not is_free


def _cost_note(model: "Model", fields: dict) -> str:
    """这次改动对"用户被扣多少"意味着什么。

    这句话会原样出现在提案摘要里给运营看，所以**不能套用一句全局断言**：
    付费文本按量模型的实扣价由成本与毛利决定，其余模型成本只是对账信息。
    说反了会让运营以为"改成本不影响用户"，而实际会改——这是会挨投诉的那种错。
    """
    if not (set(fields) & COST_SIDE_FIELDS) or "credit_rate" in fields:
        return ""
    after_free = bool(fields.get("is_free", model.is_free))
    after_unit = fields.get("cost_unit", model.cost_unit or "")
    if _is_metered_text(model.kind, after_unit, after_free):
        return "（该模型按实际 token 结算：改成本价/毛利会直接改变用户最终被扣多少积分）"
    if after_free:
        return "（免费通道按次扣免费积分；成本价/毛利只作对账）"
    return "（固定价模型按次扣积分；成本价/毛利只作对账，不改变用户扣费）"


def _summarize(action: str, changes: list[dict], model: "Model | None" = None,
               fields: dict | None = None) -> str:
    if action == TOOL_ACTIONS["settings.update_notice"]:
        return "修改客户端公告"
    _ACTION_SUMMARY = {
        "model.create": lambda c: f"上架新模型 {c[0]['target_label']}",
        "model.delete": lambda c: f"删除模型 {c[0]['target_label']}",
        "wallet.adjust": lambda c: (
            f"给 {c[0]['target_label']} "
            f"{'发放' if c[0]['amount'] > 0 else '扣减'} {abs(c[0]['amount'])} 积分"
            f"（{c[0]['before']} → {c[0]['after']}），原因：{c[0]['reason'][:40]}"
        ),
        "user.update": lambda c: (
            f"修改用户 {c[0]['target_label']} 的 {'、'.join(x['field'] for x in c)}"
            + ("（含角色变更，高危）" if any(x["field"] == "role" for x in c) else "")
        ),
        "recharge.approve": lambda c: f"通过充值工单：{c[0]['target_label']}",
        "recharge.reject": lambda c: f"驳回充值工单：{c[0]['target_label']}（{c[0].get('reason', '')[:30]}）",
        "announcement.create": lambda c: f"发布公告「{c[0]['target_label']}」",
        "announcement.delete": lambda c: f"删除公告「{c[0]['target_label']}」",
        "provider.create": lambda c: f"新增供应商「{c[0]['target_label']}」（{c[0]['adapter']}）",
        "provider.update": lambda c: f"修改供应商 {c[0]['target_label']} 的 {'、'.join(x['field'] for x in c)}",
        "provider.delete": lambda c: f"删除供应商「{c[0]['target_label']}」（Key 池一并清除）",
        "feedback.update": lambda c: f"反馈「{c[0]['target_label']}」标记为 {c[0]['after']}",
        "forum.topic.delete": lambda c: f"删除论坛帖子「{c[0]['target_label']}」及其回复",
        "forum.post.delete": lambda c: f"删除回复「{c[0]['target_label']}」",
        "report.resolve": lambda c: f"处理举报「{c[0]['target_label']}」",
    }
    hit = _ACTION_SUMMARY.get(action)
    if hit is not None:
        return hit(changes)[:255]
    first = changes[0]
    if len(changes) == 1:
        text = f"{first['target_label']}：{first['field']} {first['before']} → {first['after']}"
    else:
        text = f"{first['target_label']} 等 {len(changes)} 项定价/开关调整"
    if model is not None and fields:
        text += _cost_note(model, fields)
    return text[:255]


# ---------- 确认执行 ----------


def _load_own(session: Session, actor: User, proposal_id: uuid.UUID) -> AdminChangeProposal:
    proposal = session.get(AdminChangeProposal, proposal_id)
    # 别人的提案一律当作不存在：不回 403，避免变成"枚举谁有提案"的接口
    if proposal is None or proposal.actor_id != actor.id:
        raise ProposalError("not_found", "提案不存在", 404)
    return proposal


def proposal_view(session: Session, actor: User, proposal_id: uuid.UUID) -> dict:
    proposal = _load_own(session, actor, proposal_id)
    return {
        "id": str(proposal.id),
        "status": proposal.status,
        "summary": proposal.summary,
        "changes": json.loads(proposal.changes_json or "[]"),
        "request_text": proposal.request_text,
        "created_at": _iso(proposal.created_at),
        "expires_at": _iso(proposal.expires_at),
        "settled_at": _iso(proposal.settled_at),
        "settle_reason": proposal.settle_reason,
        # 刻意不返回 confirm_token：刷新恢复不该把执行凭据再发一次
    }


def _apply_changes(
    session: Session, action: str, changes: list[dict], actor: "User", proposal_id: uuid.UUID
) -> None:
    """在当前事务里写业务配置。**只 flush，不 commit。**

    这些逻辑与 ``routers/admin.patch_model`` / ``settings_store.set_setting`` / 充值审批
    端点保持一致的字段语义，但故意不复用它们——那些函数中间会 commit，
    一旦审计写失败就没法把业务写回滚回去。调账/充值走 ``ledger.adjust``，
    它的幂等键 (ref_type, ref_id, kind) 里 ref_id 用提案 id：同一提案重放不重复扣发。
    """
    if action == TOOL_ACTIONS["model.create"]:
        info = changes[0]["create"]
        row = Model(
            id=info["model_id"],
            provider=str(changes[0]["provider_id"]),
            provider_id=uuid.UUID(changes[0]["provider_id"]),
            display_name=info["display_name"],
            kind=info["kind"],
            credit_rate=info["credit_rate"],
            is_free=info["is_free"],
            free_credit_rate=info["free_credit_rate"] if info["is_free"] else None,
            supported_params=info.get("supported_params") or None,
        )
        session.add(row)
        session.flush()
        return

    if action == TOOL_ACTIONS["model.delete"]:
        model = session.get(Model, uuid.UUID(changes[0]["target_id"]))
        if model is not None:
            session.delete(model)
            session.flush()
        return

    if action == TOOL_ACTIONS["wallet.adjust"]:
        from .ledger import InsufficientCredits, adjust as ledger_adjust

        user = session.get(User, uuid.UUID(changes[0]["target_id"]))
        change = changes[0]
        try:
            entry = ledger_adjust(
                session, user, change["amount"], "agent", str(proposal_id),
                operator_id=actor.id,
            )
            entry.note = change["reason"]  # 原因进账本，审计之外还有一处可查
        except InsufficientCredits:
            # 余额不够扣：整体回滚保持 pending，运营可以调整金额重新发起
            raise ProposalError(
                "insufficient_credits", "该用户余额不够这次扣减，提案未执行", 400
            )
        session.flush()
        return

    if action == TOOL_ACTIONS["recharge.approve"]:
        from .ledger import adjust as ledger_adjust
        from .models import RechargeRequest as _R

        req = session.get(_R, uuid.UUID(changes[0]["target_id"]))
        user = session.get(User, req.user_id)
        # 与人工审批端点同口径：先记账（幂等 ref=工单 id），再落工单状态
        ledger_adjust(
            session, user, int(req.credits or 0), "recharge", str(req.id), operator_id=actor.id
        )
        req.status = "approved"
        req.operator_id = actor.id
        req.handled_at = _utcnow()
        session.flush()
        return

    if action == TOOL_ACTIONS["recharge.reject"]:
        from .models import RechargeRequest as _R

        req = session.get(_R, uuid.UUID(changes[0]["target_id"]))
        req.status = "rejected"
        req.operator_id = actor.id
        req.reject_reason = changes[0].get("reason", "")
        req.handled_at = _utcnow()
        session.flush()
        return

    if action == TOOL_ACTIONS["user.update"]:
        user = session.get(User, uuid.UUID(changes[0]["target_id"]))
        for change in changes:
            setattr(user, change["field"], change["after"])
        session.flush()
        return

    if action == TOOL_ACTIONS["announcement.create"]:
        from .models import Announcement as _A

        session.add(_A(title=changes[0]["title"], content=changes[0]["content"]))
        session.flush()
        return

    if action == TOOL_ACTIONS["announcement.delete"]:
        from .models import Announcement as _A

        row = session.get(_A, uuid.UUID(changes[0]["target_id"]))
        if row is not None:
            session.delete(row)
            session.flush()
        return

    if action == TOOL_ACTIONS["model.update"]:
        by_uid: dict[str, dict] = {}
        for change in changes:
            by_uid.setdefault(change["target_id"], {})[change["field"]] = change["after"]
        for uid, fields in by_uid.items():
            model = session.get(Model, uuid.UUID(uid))
            if model is None:
                raise ProposalError("target_not_found", "模型已被删除", 404)
            for field, value in fields.items():
                setattr(model, field, value)
        session.flush()
        return

    if action == TOOL_ACTIONS["settings.update_notice"]:
        value = changes[0]["after"]
        row = session.get(AppSetting, "client_notice")
        payload = json.dumps(value, ensure_ascii=False)
        if row is None:
            session.add(AppSetting(key="client_notice", value=payload))
        else:
            row.value = payload
        session.flush()
        return

    if action == TOOL_ACTIONS["provider.create"]:
        info = changes[0]
        session.add(Provider(
            name=info["name"],
            adapter=info["adapter"],
            base_url=info["base_url"],
            api_key="",  # 密钥只能在后台 Key 池页人工维护
            enabled=info["enabled"],
            rpm_limit=info["rpm_limit"],
            bridge_url=info["bridge_url"],
            notes=info["notes"],
        ))
        session.flush()
        return

    if action == TOOL_ACTIONS["provider.update"]:
        row = session.get(Provider, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "供应商已被删除", 404)
        for change in changes:
            setattr(row, change["field"], change["after"])
        session.flush()
        return

    if action == TOOL_ACTIONS["provider.delete"]:
        from .models import ProviderKey

        row = session.get(Provider, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "供应商已被删除", 404)
        # 与人工删除同口径：先清 Key 池再删供应商（FK 约束）
        keys = list(session.scalars(select(ProviderKey).where(ProviderKey.provider_id == row.id)))
        for key in keys:
            session.delete(key)
        session.flush()
        session.delete(row)
        session.flush()
        return

    if action == TOOL_ACTIONS["feedback.update"]:
        from .models import Feedback

        row = session.get(Feedback, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "反馈已被删除", 404)
        row.status = changes[0]["after"]
        session.flush()
        return

    if action == TOOL_ACTIONS["forum.topic.delete"]:
        from sqlalchemy import delete as _delete
        from .models import ForumPost, ForumTopic

        row = session.get(ForumTopic, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "帖子已被删除", 404)
        session.execute(_delete(ForumPost).where(ForumPost.topic_id == row.id))
        session.delete(row)
        session.flush()
        return

    if action == TOOL_ACTIONS["forum.post.delete"]:
        from .models import ForumPost, ForumTopic

        row = session.get(ForumPost, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "回复已被删除", 404)
        topic = session.get(ForumTopic, row.topic_id)
        session.delete(row)
        if topic is not None and (topic.reply_count or 0) > 0:
            topic.reply_count -= 1
        session.flush()
        return

    if action == TOOL_ACTIONS["report.resolve"]:
        from .models import Report

        row = session.get(Report, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            raise ProposalError("target_not_found", "举报已被删除", 404)
        row.status = "resolved"
        session.flush()
        return

    raise ProposalError("unsupported_tool", f"未知动作 {action}")


def record_audit(
    session: Session,
    *,
    actor: User,
    action: str,
    summary: str,
    changes: list[dict],
    proposal: AdminChangeProposal,
) -> AdminActionAudit:
    """写一条审计。同名函数是模块级全局：测试可以替换它来验证"审计失败要回滚业务写"。"""
    row = AdminActionAudit(
        actor_id=actor.id,
        actor_account=actor.account,
        source="agent",
        action=action,
        summary=summary,
        changes_json=json.dumps(changes, ensure_ascii=False),
        status="executed",
        proposal_id=proposal.id,
        request_text=proposal.request_text,
    )
    session.add(row)
    session.flush()
    return row


def record_manual_audit(
    session: Session,
    *,
    actor: User,
    action: str,
    summary: str,
    changes: list[dict],
    status: str = "executed",
) -> AdminActionAudit:
    """后台人工写操作的审计（不是 Agent 提案）。

    与 ``record_audit`` 落在**同一张表** ``admin_action_audits``，区别只有两点：
    ``source="manual"``、``proposal_id=None``（人工操作没有提案）。
    所以 /admin 的审计页只需加一个来源筛选就能看到人工操作，不用新表、不用新列。
    """
    row = AdminActionAudit(
        actor_id=actor.id,
        actor_account=actor.account,
        source=AUDIT_SOURCE_MANUAL,
        action=action,
        summary=summary[:255],
        changes_json=json.dumps(changes, ensure_ascii=False),
        status=status,
        proposal_id=None,
        request_text="",
    )
    session.add(row)
    session.flush()
    return row


def _recheck_before(session: Session, action: str, changes: list[dict]) -> str | None:
    """重读库里当前值，与提案里的 before 逐项比对。返回冲突说明，无冲突返回 None。

    每个动作都有自己的"不变量"：改值类比对字段值，创建类比对目标仍不存在，
    删除/审批类比对对象仍是原状态。缺了这一步，确认时目标早已被别人处理，
    提案会带着过期的前提执行。
    """
    if action == TOOL_ACTIONS["settings.update_notice"]:
        before = current_notice(session)
        expected = changes[0]["before"]
        if before != expected:
            return f"公告当前是「{before[:40]}」，与提案生成时不一致"
        return None

    if action == TOOL_ACTIONS["model.create"]:
        from .models import Model as _M

        provider_id = changes[0].get("provider_id")
        model_id = changes[0]["create"]["model_id"]
        dup = session.scalar(select(_M).where(_M.id == model_id))
        if dup is not None and str(dup.provider_id) == provider_id:
            return f"供应商下已存在模型 {model_id}（可能别的提案先创建了）"
        return None

    if action in (TOOL_ACTIONS["model.delete"],):
        model = session.get(Model, uuid.UUID(changes[0]["target_id"]))
        if model is None:
            return "目标模型已被删除"
        return None

    if action == TOOL_ACTIONS["wallet.adjust"]:
        user = session.get(User, uuid.UUID(changes[0]["target_id"]))
        if user is None:
            return "目标用户已被删除"
        if int(user.credits or 0) != changes[0]["before"]:
            return f"{user.account} 的余额当前是 {user.credits}，提案生成时是 {changes[0]['before']}"
        return None

    if action == TOOL_ACTIONS["user.update"]:
        user = session.get(User, uuid.UUID(changes[0]["target_id"]))
        if user is None:
            return "目标用户已被删除"
        for change in changes:
            current = getattr(user, change["field"])
            if current != change["before"]:
                return f"{user.account} 的 {change['field']} 当前是 {current}，提案生成时是 {change['before']}"
        return None

    if action in (TOOL_ACTIONS["recharge.approve"], TOOL_ACTIONS["recharge.reject"]):
        from .models import RechargeRequest as _R

        req = session.get(_R, uuid.UUID(changes[0]["target_id"]))
        if req is None:
            return "充值工单已不存在"
        if req.status != "pending":
            return f"该工单已被处理（当前 {req.status}）"
        return None

    if action in (TOOL_ACTIONS["announcement.create"],):
        return None  # 创建类：无前置不变量

    if action in (TOOL_ACTIONS["announcement.delete"],):
        from .models import Announcement as _A

        row = session.get(_A, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "公告已被删除"
        return None

    if action == TOOL_ACTIONS["provider.create"]:
        name = changes[0]["name"]
        dup = session.scalar(select(Provider).where(Provider.name == name))
        if dup is not None:
            return f"已存在同名供应商「{name}」（可能别的提案先创建了）"
        return None

    if action == TOOL_ACTIONS["provider.update"]:
        row = session.get(Provider, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "供应商已被删除"
        for change in changes:
            current = getattr(row, change["field"])
            if current != change["before"]:
                return f"供应商 {row.name} 的 {change['field']} 当前是 {current}，提案生成时是 {change['before']}"
        return None

    if action == TOOL_ACTIONS["provider.delete"]:
        row = session.get(Provider, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "供应商已被删除"
        used = session.scalar(select(Model).where(Model.provider_id == row.id).limit(1))
        if used is not None:
            return f"供应商「{row.name}」下已有模型挂靠，请先迁移或删除"
        return None

    if action == TOOL_ACTIONS["feedback.update"]:
        from .models import Feedback as _F

        row = session.get(_F, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "反馈已被删除"
        if row.status != changes[0]["before"]:
            return f"该反馈当前是 {row.status}，提案生成时是 {changes[0]['before']}"
        return None

    if action == TOOL_ACTIONS["forum.topic.delete"]:
        from .models import ForumTopic as _T

        row = session.get(_T, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "帖子已被删除"
        return None

    if action == TOOL_ACTIONS["forum.post.delete"]:
        from .models import ForumPost as _P

        row = session.get(_P, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "回复已被删除"
        return None

    if action == TOOL_ACTIONS["report.resolve"]:
        from .models import Report as _R

        row = session.get(_R, uuid.UUID(changes[0]["target_id"]))
        if row is None:
            return "举报已被删除"
        if row.status != changes[0]["before"]:
            return f"该举报当前是 {row.status}，提案生成时是 {changes[0]['before']}"
        return None

    for change in changes:
        model = session.get(Model, uuid.UUID(change["target_id"]))
        if model is None:
            return "目标模型已被删除"
        if _current_value(model, change["field"]) != change["before"]:
            return f"{change['target_label']} 的 {change['field']} 当前是 " \
                   f"{_current_value(model, change['field'])}，提案生成时是 {change['before']}"
    return None


def _settle(session: Session, proposal: AdminChangeProposal, status: str, reason: str) -> None:
    """把提案变成终态，**只在它还是 pending 时**生效。

    两条硬约束：
    - 先 rollback 掉本事务里所有未提交的东西：走到这里的每条路径都意味着
      "业务写入不该发生"（过期、被抢先、执行异常），把半截的配置写和终态一起提交是最糟的结果。
    - 用带条件的 UPDATE（``WHERE status='pending'``），不用"读出来再赋值"。
      后者会把并发会话里已提交的 executed 覆盖成 expired/superseded——
      一次成功的改价在账面上变成"被冲突拒绝"，这是不可接受的。
    """
    session.rollback()
    session.execute(
        update(AdminChangeProposal)
        .where(
            AdminChangeProposal.id == proposal.id,
            AdminChangeProposal.status == PROPOSAL_PENDING,
        )
        .values(status=status, settled_at=_utcnow(), settle_reason=reason[:255])
        .execution_options(synchronize_session=False)
    )
    session.commit()


def _replay(session: Session, proposal: AdminChangeProposal) -> dict:
    """同一 actor + 同一 token 的重放：返回上次结果，不写任何东西。"""
    audit = session.scalar(
        select(AdminActionAudit).where(AdminActionAudit.proposal_id == proposal.id)
    )
    return {
        "status": "executed",
        "proposal_id": str(proposal.id),
        "changes": json.loads(audit.changes_json) if audit else json.loads(proposal.changes_json),
        "executed_at": _iso(proposal.settled_at or proposal.created_at),
        "replayed": True,
    }


def _raise_for_status(proposal: AdminChangeProposal) -> None:
    """把非 pending 的终态翻译成明确的 HTTP 错误。"""
    if proposal.status == PROPOSAL_EXPIRED:
        raise ProposalError("proposal_expired", "提案已过期，请重新发起", 410)
    if proposal.status == PROPOSAL_SUPERSEDED:
        raise ProposalError("change_conflict", "目标在此期间被修改过，本次未执行", 409)
    if proposal.status == PROPOSAL_FAILED:
        raise ProposalError("proposal_failed", "该提案未能执行，请重新发起", 409)
    raise ProposalError("proposal_state", f"提案状态异常（{proposal.status}）", 409)


def confirm_proposal(
    session: Session, *, actor: User, proposal_id: uuid.UUID, confirm_token: str
) -> dict:
    """确认并原子执行。重复确认返回上次结果，不产生第二次写入。

    执行顺序是刻意的，每一步都在防一类真实故障：

    1. 先按 (id, actor) 拒绝别人的提案（404，不泄漏存在性）。
    2. **拿短事务写锁，然后丢弃本会话里所有缓存对象重读**。少了这一步，
       两个会话各自持有的"pending"会互相看不见对方的提交，
       后者的冲突判定会把前者已经提交的成功改价覆盖成 superseded。
    3. 口令必须非空且完全相等。空串不是"跳过校验"，是"没有口令"。
    4. 状态分派用**重读后的权威值**；已是 executed 就直接重放。
    5. 校验 before 仍是当前值；不一致就条件式地标 superseded（不会覆盖终态）。
    6. **CAS 先于业务效果**：先把 pending 抢成 executed，抢不到就整体放弃。
       由于全函数只有一个事务，这个"已执行"对外不可见，除非效果与审计一起提交成功；
       一旦中途抛错，回滚会把状态还原成 pending，可以重试。
    7. 业务写 + 审计都只 flush，由这里提交一次。
    """
    proposal = _load_own(session, actor, proposal_id)

    # 只读预判：已是终态的重放/错误可以不开写事务
    if proposal.status == PROPOSAL_EXECUTED and confirm_token and confirm_token == proposal.confirm_token:
        return _replay(session, proposal)

    ensure_write_transaction(session)
    # 丢弃缓存：此后所有读取都是数据库里的权威值（模型行也一样）
    session.expire_all()
    proposal = session.get(AdminChangeProposal, proposal_id)
    if proposal is None or proposal.actor_id != actor.id:
        raise ProposalError("not_found", "提案不存在", 404)

    # 口令：pending 与重放一律要求"非空且相等"。空串一律拒绝，不存在"跳过校验"的分支。
    if not confirm_token or confirm_token != proposal.confirm_token:
        raise ProposalError("invalid_token", "确认口令不正确", 403)

    if proposal.status == PROPOSAL_EXECUTED:
        return _replay(session, proposal)
    if proposal.status != PROPOSAL_PENDING:
        _raise_for_status(proposal)

    expires_at = proposal.expires_at
    if expires_at.tzinfo is None:  # SQLite 取回来是 naive UTC
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if _utcnow() >= expires_at:
        _settle(session, proposal, PROPOSAL_EXPIRED, "超过有效期未确认")
        raise ProposalError("proposal_expired", "提案已过期，请重新发起", 410)

    changes = json.loads(proposal.changes_json or "[]")
    if not changes:
        raise ProposalError("invalid_args", "提案内容为空", 400)
    action = proposal.action or _action_of(changes)

    conflict = _recheck_before(session, action, changes)
    if conflict is not None:
        _settle(session, proposal, PROPOSAL_SUPERSEDED, conflict)
        raise ProposalError("change_conflict", conflict, 409)

    executed_at = _utcnow()
    # CAS 先于效果：抢不到说明有人先执行了，整体放弃（此时还没有任何业务写入）
    claimed = session.execute(
        update(AdminChangeProposal)
        .where(
            AdminChangeProposal.id == proposal.id,
            AdminChangeProposal.status == PROPOSAL_PENDING,
        )
        .values(status=PROPOSAL_EXECUTED, settled_at=executed_at, settle_reason=None)
        .execution_options(synchronize_session=False)
    ).rowcount
    if claimed != 1:
        session.rollback()
        fresh = session.get(AdminChangeProposal, proposal_id)
        if fresh is not None and fresh.status == PROPOSAL_EXECUTED:
            return _replay(session, fresh)
        if fresh is not None:
            _raise_for_status(fresh)
        raise ProposalError("proposal_state", "提案已被处理，请刷新查看结果", 409)

    try:
        _apply_changes(session, action, changes, actor, proposal_id)
        record_audit(
            session,
            actor=actor,
            action=action,
            summary=proposal.summary,
            changes=changes,
            proposal=proposal,
        )
        session.commit()
    except Exception:
        # 未预期异常：整体回滚（业务写、审计、CAS 一起撤），提案回到 pending 可重试。
        # 不标 failed——一次抖动不该把可重试的提案变成终态。
        session.rollback()
        raise

    return {
        "status": "executed",
        "proposal_id": str(proposal.id),
        "changes": changes,
        "executed_at": _iso(executed_at),
        "replayed": False,
    }


def _action_of(changes: list[dict]) -> str:
    """从 changes 反推动作。target_id 是模型 uid 还是 client_notice，只有两种可能。"""
    if changes and changes[0].get("target_id") == "client_notice":
        return TOOL_ACTIONS["settings.update_notice"]
    return TOOL_ACTIONS["model.update"]
