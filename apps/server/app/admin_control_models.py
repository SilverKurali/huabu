"""管理控制台的两张表：变更提案 + 执行审计。

**这个模块单独存在的原因**：核心 ``app/models.py`` 由钱包/计费会话负责，
管理控制台的表不能塞进去抢文件。两张表共用同一个 ``Base``（从 ``.models`` 导入），
所以只要这个模块被 import 过一次，SQLAlchemy 的 metadata 里就会有它们。

注册约定（两条都要满足，缺一条就会出问题）：

1. ``app/main.py`` 在导入 ``schema_init`` **之前**显式 import 本模块 —— 因为
   ``schema_init.REQUIRED_TABLES`` 是模块级快照（``schema_init.py:21``），
   晚注册的表不会被纳入"空库建表 / 已有库校验"的清单。
2. 迁移脚本（钱包会话负责）需要把本模块的两张表纳入显式迁移。
   本模块**不会**、也不应该在任何启动路径上偷偷 ``create_all`` —— 那会让
   "旧库结构不一致时拒绝启动"的保护失效。

命名与契约见 ``/tmp/huabu-vnext-contract.md``：
``admin_change_proposals`` / ``admin_action_audits``。
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    Uuid,
)
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


# 提案状态机：pending → executed / expired / superseded / failed
# pending   : 已生成，等人工确认
# executed  : 已执行并审计（终态；重放返回这里存的结果）
# expired   : 超过 expires_at 未确认（终态）
# superseded: 确认时发现 before 值已被别人改掉，拒绝执行（终态，绝不覆盖新值）
# failed    : 预留。本版本不用：执行异常时整体回滚并保持 pending，允许重试
PROPOSAL_PENDING = "pending"
PROPOSAL_EXECUTED = "executed"
PROPOSAL_EXPIRED = "expired"
PROPOSAL_SUPERSEDED = "superseded"
PROPOSAL_FAILED = "failed"
PROPOSAL_STATES = (
    PROPOSAL_PENDING,
    PROPOSAL_EXECUTED,
    PROPOSAL_EXPIRED,
    PROPOSAL_SUPERSEDED,
    PROPOSAL_FAILED,
)

# 审计来源：MVP 只写 agent。人工改价当前**没有**审计，接口文案不得声称覆盖人工操作。
AUDIT_SOURCE_AGENT = "agent"
AUDIT_SOURCE_MANUAL = "manual"


class AdminChangeProposal(Base):
    """管理 Agent 生成的待确认变更提案。

    **提案本身不含任何业务写入**：生成时只做只读校验 + 计算 before/after 并落这一行，
    真正的写发生在确认时（见 ``admin_actions.confirm_proposal``）。
    这是"聊天不写配置"这条要求在数据层的落点。
    """

    __tablename__ = "admin_change_proposals"
    __table_args__ = (
        # 确认令牌全局唯一：一个 token 只能指向一个提案
        Index("ix_admin_change_proposals_token", "confirm_token", unique=True),
        # 列表/清理按 (actor, created_at) 走
        Index("ix_admin_change_proposals_actor_created", "actor_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    #: 发起提案的管理员。确认时 actor 必须与它一致，否则拒绝（他人不能用别人的 token）
    actor_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    #: 账号快照：用户被改名/删除后审计仍可读
    actor_account: Mapped[str] = mapped_column(String(64), default="")
    #: 一次性确认令牌。只回给发起者；任何列表/他人视图都不带它
    confirm_token: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16), default=PROPOSAL_PENDING, index=True)
    #: 动作名（model.update / settings.update_notice）。落库而不是从 changes 反推，
    #: 反推在字段扩展后会静默错判，而错判的动作名会直接写进审计。
    action: Mapped[str] = mapped_column(String(64), default="")
    #: 管理员原话（审计与刷新恢复都要能看到"当初问的是什么"）
    request_text: Mapped[str] = mapped_column(Text, default="")
    #: 服务端生成的摘要（不是模型原文）
    summary: Mapped[str] = mapped_column(String(255), default="")
    #: [{target_id, target_label, field, before, after, apply, meta}] —— before/after 由服务端读库算
    changes_json: Mapped[str] = mapped_column(Text, default="[]")
    #: 生成提案时用的文本模型（可追溯到哪条模型给出的建议）
    model_id: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    #: 过期时刻（UTC）。确认时以数据库/注入的 now 判断，不看客户端时间
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    #: 终态时刻（executed/expired/superseded/failed 之一）
    settled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 终态说明：给前端显示"为什么没执行"
    settle_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)


class AdminActionAudit(Base):
    """管理动作审计。

    MVP 覆盖范围：**只记录管理 Agent 经提案确认执行的动作**（``source='agent'``）。
    现有 ``routers/admin.py`` 的人工改价/改设置没有审计，本表不假装覆盖它们；
    后台"Agent 操作记录"页的文案必须与此一致。

    ``proposal_id`` 上有唯一约束：一个提案最多产生一条审计 —— 这是
    "并发/重复确认只执行一次"在数据库层的第二道保险（第一道是提案状态 CAS）。
    """

    __tablename__ = "admin_action_audits"
    __table_args__ = (
        Index("ix_admin_action_audits_proposal", "proposal_id", unique=True),
        Index("ix_admin_action_audits_created", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    actor_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    actor_account: Mapped[str] = mapped_column(String(64), default="")
    #: 'agent' | 'manual'（本模块当前只写 agent）
    source: Mapped[str] = mapped_column(String(16), default=AUDIT_SOURCE_AGENT)
    #: 动作名，与工具白名单一一对应，例如 model.update / settings.update_notice
    action: Mapped[str] = mapped_column(String(64))
    summary: Mapped[str] = mapped_column(String(255), default="")
    #: 实际写入的 before/after（执行后按库里真实值回填，不是提案里的预计值）
    changes_json: Mapped[str] = mapped_column(Text, default="[]")
    #: 'executed' | 'failed'
    status: Mapped[str] = mapped_column(String(16), default="executed")
    proposal_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("admin_change_proposals.id"), nullable=True
    )
    #: 关联请求的原始自然语言（便于复盘"它是怎么被要求这么做的"）
    request_text: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class AdminAgentSession(Base):
    """管理 Agent 会话（R92）：多会话 + 服务端持久化。

    为什么放服务端而不是前端 localStorage：会话里的"当时查到了什么、
    当时提案了什么"是运营过程的留痕，换浏览器/换机器也要能接上；
    且 history 喂给模型必须由服务端从库里读，前端传回的 history 不可信。
    """

    __tablename__ = "admin_agent_sessions"
    __table_args__ = (
        Index("ix_admin_agent_sessions_actor", "actor_id", "updated_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    actor_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    #: 会话标题：首条消息截断而来，运营可在列表里认出这是哪件事
    title: Mapped[str] = mapped_column(String(120), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class AdminAgentMessage(Base):
    """会话内一条消息。user/assistant 两种角色；data_json 存查询表格。"""

    __tablename__ = "admin_agent_messages"
    __table_args__ = (
        Index("ix_admin_agent_messages_session", "session_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("admin_agent_sessions.id"), index=True
    )
    role: Mapped[str] = mapped_column(String(16))  # user | assistant
    content: Mapped[str] = mapped_column(Text, default="")
    #: 查询工具带回的表格（columns/rows/note 的 JSON）；纯文本消息为 NULL
    data_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


__all__ = [
    "AdminActionAudit",
    "AdminAgentMessage",
    "AdminAgentSession",
    "AdminChangeProposal",
    "AUDIT_SOURCE_AGENT",
    "AUDIT_SOURCE_MANUAL",
    "PROPOSAL_STATES",
    "PROPOSAL_PENDING",
    "PROPOSAL_EXECUTED",
    "PROPOSAL_EXPIRED",
    "PROPOSAL_SUPERSEDED",
    "PROPOSAL_FAILED",
]
