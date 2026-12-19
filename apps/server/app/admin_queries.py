"""管理 Agent 的只读查询工具（R91）。

设计约束：
- **只读**：这里绝不写库、绝不产生提案——"聊天不写配置"对查询同样成立，
  查询连审计都不落（审计只记录改变系统的动作）。
- **白名单 + 脱敏**：每个查询只回固定列。password_hash / api_key / 截图 key
  一律不出现在结果里；免费额度从 wallet 日期桶读，不从用户行猜。
- **限行数**：默认 20 行、上限 50。查询是喂给模型的上下文，不是导出接口；
  要全量数据仍去后台对应页面。

每个查询返回 ``(columns, rows, note)``：columns 是表头，rows 是字符串/数字
组成的矩阵（已经是最终展示形态，模型只负责转述，不负责计算）。
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .models import (
    Announcement,
    Feedback,
    ForumCategory,
    ForumPost,
    ForumTopic,
    Ledger,
    Model,
    Provider,
    RechargeRequest,
    Report,
    Task,
    User,
)
from .timeutil import as_utc
from .wallet import local_now, user_free_credits

#: 单次查询最大返回行数（模型 arg 里带 limit 也会被钳到这里）
MAX_ROWS = 50
DEFAULT_ROWS = 20


class QueryError(Exception):
    """查询参数/目标不合法。code 会透传给前端。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _rows_limit(args: dict) -> int:
    raw = args.get("limit")
    if not isinstance(raw, int) or isinstance(raw, bool):
        return DEFAULT_ROWS
    return max(1, min(raw, MAX_ROWS))


def _iso(value: datetime | None) -> str:
    if value is None:
        return ""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%m-%d %H:%M")


def _find_user(session: Session, args: dict) -> User:
    """按账号精确或用户 id 定位用户。找不到/歧义都报错，不静默回全量。"""
    account = args.get("account")
    user_id = args.get("user_id")
    if isinstance(account, str) and account.strip():
        user = session.scalar(select(User).where(User.account == account.strip()))
        if user is None:
            raise QueryError("user_not_found", f"没有找到账号「{account}」")
        return user
    if isinstance(user_id, str) and user_id:
        try:
            user = session.get(User, uuid.UUID(user_id))
        except (ValueError, TypeError):
            user = None
        if user is None:
            raise QueryError("user_not_found", f"没有找到用户 {user_id}")
        return user
    raise QueryError("user_required", "请给出账号（account）或用户 ID（user_id）")


# ---------- 各查询 ----------


def q_overview(session: Session, args: dict):
    """运营总览：用户/任务/积分/充值的当日与累计数。"""
    from . import admin_listing

    # 本地日期口径（Asia/Shanghai）：走时间窗区间比较，同时兼容 SQLite 与 PostgreSQL。
    today_window = admin_listing.resolve_window(window="today", today=local_now().date())
    users_total = session.scalar(select(func.count(User.id))) or 0
    users_today = (
        session.scalar(
            select(func.count(User.id)).where(
                *admin_listing.window_conditions(session, User.created_at, today_window)
            )
        )
        or 0
    )
    tasks_total = session.scalar(select(func.count(Task.id))) or 0
    tasks_today = (
        session.scalar(
            select(func.count(Task.id)).where(
                *admin_listing.window_conditions(session, Task.created_at, today_window)
            )
        )
        or 0
    )
    succeeded = (
        session.scalar(select(func.count(Task.id)).where(Task.status == "succeeded")) or 0
    )
    failed = (
        session.scalar(
            select(func.count(Task.id)).where(Task.status.in_(("failed", "provider_failed")))
        )
        or 0
    )
    pending_recharges = (
        session.scalar(
            select(func.count(RechargeRequest.id)).where(RechargeRequest.status == "pending")
        )
        or 0
    )
    credits_granted = (
        session.scalar(
            select(func.coalesce(func.sum(RechargeRequest.credits), 0)).where(
                RechargeRequest.status == "approved"
            )
        )
        or 0
    )
    columns = ["指标", "数值"]
    rows = [
        ["用户总数", users_total],
        ["今日新增用户", users_today],
        ["任务总数", tasks_total],
        ["今日任务", tasks_today],
        ["成功 / 失败任务", f"{succeeded} / {failed}"],
        ["待审充值工单", pending_recharges],
        ["累计充值发放积分", credits_granted],
    ]
    return columns, rows, "总览口径：本地日期（Asia/Shanghai）"


def q_users(session: Session, args: dict):
    """用户列表：按账号模糊 / 角色 / 状态筛选。"""
    stmt = select(User).order_by(User.created_at.desc())
    q = args.get("q")
    if isinstance(q, str) and q.strip():
        stmt = stmt.where(User.account.contains(q.strip()))
    role = args.get("role")
    if isinstance(role, str) and role in ("user", "admin"):
        stmt = stmt.where(User.role == role)
    status = args.get("status")
    if isinstance(status, str) and status in ("active", "disabled"):
        stmt = stmt.where(User.status == status)
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["账号", "角色", "状态", "付费积分", "免费积分(今日)", "注册时间"]
    rows = []
    for u in rows_raw:
        rows.append(
            [
                u.account,
                u.role,
                u.status,
                int(u.credits or 0),
                user_free_credits(session, u.id),
                _iso(u.created_at),
            ]
        )
    return columns, rows, "密码哈希/邮箱不出现在结果里"


def q_user(session: Session, args: dict):
    """单个用户详情：双钱包 + 最近流水。"""
    user = _find_user(session, args)
    entries = list(
        session.scalars(
            select(Ledger)
            .where(Ledger.user_id == user.id)
            .order_by(Ledger.created_at.desc())
            .limit(8)
        )
    )
    columns = ["账号", "角色", "状态", "付费积分", "免费积分(今日)", "最近流水(新→旧)"]
    flows = [
        f"{_iso(e.created_at)} {e.kind}{e.wallet} {e.amount:+d}" for e in entries
    ] or ["（无流水）"]
    rows = [
        [
            user.account,
            user.role,
            user.status,
            int(user.credits or 0),
            user_free_credits(session, user.id),
            "；".join(flows),
        ]
    ]
    return columns, rows, ""


def q_models(session: Session, args: dict):
    """模型目录：按名称/供应商/类型/启用筛选（含生成参数档位）。"""
    providers = {p.id: p.name for p in session.scalars(select(Provider))}
    stmt = select(Model).order_by(Model.sort, Model.id)
    q = args.get("q")
    if isinstance(q, str) and q.strip():
        like = f"%{q.strip()}%"
        stmt = stmt.where(
            Model.id.contains(q.strip()) | Model.display_name.contains(like)
        )
    kind = args.get("kind")
    if isinstance(kind, str) and kind in ("image", "video", "text", "audio", "transcribe", "edit"):
        stmt = stmt.where(Model.kind == kind)
    if args.get("enabled") is True:
        stmt = stmt.where(Model.enabled.is_(True))
    if args.get("enabled") is False:
        stmt = stmt.where(Model.enabled.is_(False))
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["模型ID", "名称", "供应商", "类型", "启用", "免费", "扣费", "生成参数"]
    rows = []
    for m in rows_raw:
        params = m.supported_params or {}
        summary = "/".join(
            part
            for part in (
                ",".join(params.get("ratios") or []) or "",
                ",".join(str(r) for r in params.get("resolutions") or []) or "",
                ",".join(f"{d}s" for d in params.get("durations") or []) or "",
            )
            if part
        )
        billing = (
            f"免费{m.free_credit_rate}/次" if m.is_free else f"{m.credit_rate}/次"
        )
        rows.append(
            [
                m.id,
                m.display_name,
                providers.get(m.provider_id, m.provider or ""),
                m.kind,
                "是" if m.enabled else "否",
                "是" if m.is_free else "否",
                billing,
                summary or "通用默认",
            ]
        )
    return columns, rows, "uid 请用 query.model_detail 取"


def q_model_detail(session: Session, args: dict):
    """单条模型详情（含 uid，供 model.update/delete 提案用）。"""
    raw = args.get("uid") or args.get("model_id")
    model = None
    if isinstance(raw, str) and raw:
        try:
            model = session.get(Model, uuid.UUID(raw))
        except (ValueError, TypeError):
            model = None
        if model is None:
            model = session.scalar(select(Model).where(Model.id == raw))
    if model is None:
        raise QueryError("model_not_found", f"没有找到模型「{raw}」；同名多条时请在后台列表确认 uid")
    provider = session.get(Provider, model.provider_id)
    params = model.supported_params or {}
    columns = ["字段", "值"]
    rows = [
        ["uid（提案用这个）", str(model.uid)],
        ["模型ID", model.id],
        ["名称", model.display_name],
        ["供应商", provider.name if provider else (model.provider or "")],
        ["类型", model.kind],
        ["启用", "是" if model.enabled else "否"],
        ["免费通道", f"是（{model.free_credit_rate}/次）" if model.is_free else "否"],
        ["付费扣费", f"{model.credit_rate}/次"],
        ["成本", f"{model.cost_input or 0}/{model.cost_output or 0} {model.cost_unit or ''}"],
        ["毛利", model.margin or 0],
        ["生成参数", str(params or "未声明（客户端用通用默认）")],
    ]
    return columns, rows, ""


def q_providers(session: Session, args: dict):
    """供应商：协议/地址/启用/Key 池计数（不回任何 Key 明文）。"""
    from .models import ProviderKey

    rows_raw = list(session.scalars(select(Provider).order_by(Provider.created_at)))
    columns = ["ID", "供应商", "adapter", "base_url", "启用", "Key数/启用/冷却"]
    rows = []
    for p in rows_raw:
        keys = list(
            session.scalars(select(ProviderKey).where(ProviderKey.provider_id == p.id))
        )
        now = datetime.now(timezone.utc)
        # 同上：库里读回来是 naive，不归一化就 TypeError（这一条会连带整张供应商表 500）
        cooling = sum(1 for k in keys if as_utc(k.cooldown_until) and as_utc(k.cooldown_until) > now)
        rows.append(
            [
                str(p.id)[:8],
                p.name,
                p.adapter,
                p.base_url,
                "是" if p.enabled else "否",
                f"{len(keys)}/{sum(1 for k in keys if k.enabled)}/{cooling}",
            ]
        )
    return columns, rows, "Key 明文只在后台 Key 池页管理，Agent 无法读取或写入"


def q_tasks(session: Session, args: dict):
    """最近任务：按状态/错误码/账号筛选。"""
    stmt = select(Task).order_by(Task.created_at.desc())
    status = args.get("status")
    if isinstance(status, str) and status:
        stmt = stmt.where(Task.status == status)
    error = args.get("error_code")
    if isinstance(error, str) and error:
        stmt = stmt.where(Task.error_code == error)
    account = args.get("account")
    if isinstance(account, str) and account.strip():
        stmt = stmt.join(User, User.id == Task.user_id).where(
            User.account.contains(account.strip())
        )
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["时间", "账号", "模型", "状态", "扣费", "错误"]
    out = []
    for t in rows_raw:
        user = session.get(User, t.user_id)
        out.append(
            [
                _iso(t.created_at),
                user.account if user else "?",
                t.model_id,
                t.status,
                int(t.credit_cost or 0),
                t.error_code or "",
            ]
        )
    return columns, out, ""


def q_ledger(session: Session, args: dict):
    """积分流水：按账号筛选。"""
    stmt = select(Ledger).order_by(Ledger.created_at.desc())
    account = args.get("account")
    if isinstance(account, str) and account.strip():
        stmt = stmt.join(User, User.id == Ledger.user_id).where(
            User.account.contains(account.strip())
        )
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["时间", "账号", "类型", "钱包", "金额", "余额", "备注"]
    out = []
    for e in rows_raw:
        user = session.get(User, e.user_id)
        out.append(
            [
                _iso(e.created_at),
                user.account if user else "?",
                e.kind,
                e.wallet,
                int(e.amount or 0),
                int(e.balance_after or 0),
                (e.note or "")[:40],
            ]
        )
    return columns, out, ""


def q_recharges(session: Session, args: dict):
    """充值工单：按状态筛选（pending/approved/rejected）。"""
    stmt = select(RechargeRequest).order_by(RechargeRequest.created_at.desc())
    status = args.get("status", "pending")
    if isinstance(status, str) and status:
        stmt = stmt.where(RechargeRequest.status == status)
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["工单ID", "账号", "金额(元)", "积分", "状态", "提交时间", "备注"]
    out = []
    for r in rows_raw:
        user = session.get(User, r.user_id)
        out.append(
            [
                str(r.id)[:8],
                user.account if user else "(已删除)",
                int(r.amount_cny or 0),
                int(r.credits or 0),
                r.status,
                _iso(r.created_at),
                (r.note or "")[:30],
            ]
        )
    return columns, out, "审批走 recharge.approve / recharge.reject 提案"


def q_audit(session: Session, args: dict):
    """管理 Agent 自己的执行审计（最近 N 条）。"""
    from .admin_control_models import AdminActionAudit

    rows_raw = list(
        session.scalars(
            select(AdminActionAudit).order_by(AdminActionAudit.created_at.desc()).limit(
                _rows_limit(args)
            )
        )
    )
    columns = ["时间", "操作人", "动作", "摘要", "原始要求"]
    out = []
    for a in rows_raw:
        out.append(
            [
                _iso(a.created_at),
                a.actor_account,
                a.action,
                a.summary[:60],
                (a.request_text or "")[:40],
            ]
        )
    return columns, out, ""


def q_announcements(session: Session, args: dict):
    rows_raw = list(
        session.scalars(
            select(Announcement).order_by(Announcement.created_at.desc()).limit(
                _rows_limit(args)
            )
        )
    )
    columns = ["ID", "标题", "内容", "发布时间"]
    out = [
        [str(a.id)[:8], a.title, (a.content or "")[:60], _iso(a.created_at)]
        for a in rows_raw
    ]
    return columns, out, ""


def q_feedback(session: Session, args: dict):
    stmt = select(Feedback).order_by(Feedback.created_at.desc())
    status = args.get("status")
    if isinstance(status, str) and status in ("pending", "resolved"):
        stmt = stmt.where(Feedback.status == status)
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["ID", "时间", "账号", "内容", "联系方式", "状态"]
    out = []
    for f in rows_raw:
        user = session.get(User, f.user_id)
        out.append(
            [
                str(f.id)[:8],
                _iso(f.created_at),
                user.account if user else "?",
                f.content[:60],
                f.contact or "",
                f.status,
            ]
        )
    return columns, out, ""


def q_reports(session: Session, args: dict):
    """内容举报：ID/对象/举报人/原因/状态。默认只看待处理。"""
    stmt = select(Report).order_by(Report.created_at.desc())
    status = args.get("status")
    if isinstance(status, str) and status in ("pending", "resolved"):
        stmt = stmt.where(Report.status == status)
    elif not isinstance(status, str):
        stmt = stmt.where(Report.status == "pending")
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["ID", "时间", "对象", "举报人", "原因", "状态"]
    out = []
    for r in rows_raw:
        user = session.get(User, r.reporter_id)
        out.append(
            [
                str(r.id)[:8],
                _iso(r.created_at),
                f"{r.target_type}:{str(r.target_id)[:8]}",
                user.account if user else "?",
                (r.reason or "")[:60],
                r.status,
            ]
        )
    return columns, out, ""


def q_forum_topics(session: Session, args: dict):
    """论坛帖子：ID/标题/版块/作者/回复/赞/时间。q 做标题模糊。"""
    stmt = select(ForumTopic).order_by(ForumTopic.created_at.desc())
    q = args.get("q")
    if isinstance(q, str) and q.strip():
        stmt = stmt.where(ForumTopic.title.contains(q.strip()))
    rows_raw = list(session.scalars(stmt.limit(_rows_limit(args))))
    columns = ["ID", "标题", "版块", "作者", "回复", "赞", "时间"]
    out = []
    for t in rows_raw:
        user = session.get(User, t.user_id)
        category = session.get(ForumCategory, t.category_id)
        out.append(
            [
                str(t.id)[:8],
                t.title[:60],
                category.name if category else "?",
                user.account if user else "?",
                t.reply_count or 0,
                t.like_count or 0,
                _iso(t.created_at),
            ]
        )
    return columns, out, ""


def q_forum_posts(session: Session, args: dict):
    """某帖子的回复：按 topic_id 前缀定位。"""
    from .admin_actions import _match_by_prefix

    topic = _match_by_prefix(session, ForumTopic, args.get("topic_id"), "帖子")
    rows_raw = list(
        session.scalars(
            select(ForumPost).where(ForumPost.topic_id == topic.id)
            .order_by(ForumPost.created_at).limit(_rows_limit(args))
        )
    )
    columns = ["ID", "作者", "内容", "时间"]
    out = []
    for p in rows_raw:
        user = session.get(User, p.user_id)
        out.append(
            [
                str(p.id)[:8],
                user.account if user else "?",
                (p.content or "")[:60],
                _iso(p.created_at),
            ]
        )
    return columns, out, ""


#: 查询名 → 执行器。表里没有的名字在 chat 里直接拒绝（不存在"任意 SQL"）。
QUERIES: dict[str, object] = {
    "overview": q_overview,
    "users": q_users,
    "user": q_user,
    "models": q_models,
    "model_detail": q_model_detail,
    "providers": q_providers,
    "tasks": q_tasks,
    "ledger": q_ledger,
    "recharges": q_recharges,
    "audit": q_audit,
    "announcements": q_announcements,
    "feedback": q_feedback,
    "reports": q_reports,
    "forum_topics": q_forum_topics,
    "forum_posts": q_forum_posts,
}


def run_query(session: Session, name: str, args: dict) -> dict:
    """执行白名单查询并返回前端可渲染的结构。查询异常翻译成 QueryError。"""
    fn = QUERIES.get(name)
    if fn is None:
        raise QueryError("unknown_query", f"没有这种查询：{name}")
    if not isinstance(args, dict):
        args = {}
    columns, rows, note = fn(session, args)
    return {"name": name, "columns": columns, "rows": rows, "note": note}
