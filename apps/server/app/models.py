import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    Boolean,
    Index,
    UniqueConstraint,
    Float,
    DateTime,
    ForeignKey,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    account: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16), default="user")
    credits: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(16), default="active")
    # R73 注册登录：邮箱（收验证码，唯一）与手机号（联系信息）
    email: Mapped[str | None] = mapped_column(String(255), unique=True, index=True, nullable=True)
    phone: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # R79 账号完善：头像产物 key（storage 生成的 uuid hex.ext）；NULL = 未设置，
    # 客户端回退显示账号首字母。不建 FK 到 assets（头像不占素材库）。
    avatar_key: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class EmailCode(Base):
    """邮箱验证码（注册/找回）。一次性：校验后写 used_at。"""

    __tablename__ = "email_codes"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(255), index=True)
    code: Mapped[str] = mapped_column(String(8))
    purpose: Mapped[str] = mapped_column(String(16), default="register")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Mailbox(Base):
    """发件邮箱（SMTP）。管理面板可配多个，发送验证码时轮番使用。"""

    __tablename__ = "mailboxes"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(64))
    smtp_host: Mapped[str] = mapped_column(String(128))
    smtp_port: Mapped[int] = mapped_column(Integer, default=587)
    smtp_username: Mapped[str] = mapped_column(String(128))
    smtp_password: Mapped[str] = mapped_column(String(255))
    from_email: Mapped[str] = mapped_column(String(255))
    from_name: Mapped[str | None] = mapped_column(String(64), nullable=True)
    use_tls: Mapped[bool] = mapped_column(Boolean, default=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String(128), default="未命名项目")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    #: 软删除时刻（NULL = 正常）。删项目不再 DELETE 行：``tasks.canvas_id`` 与
    #: ``canvas_groups.canvas_id`` 都是真 FK，硬删会把历史任务/分组一起带走（审计
    #: 与统计要用），而漏删它们又会 IntegrityError 500。软删零孤儿、零 500，
    #: 列表/默认画布/归属检查统一按 ``deleted_at IS NULL`` 过滤。
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 分享 token（非空 = 已开启分享）。secrets.token_urlsafe(24)，不可枚举。
    share_token: Mapped[str | None] = mapped_column(String(64), nullable=True)
    #: 文件夹分组（自由字符串，默认空 = 未分组）。只做展示分组，不建表、不做树。
    folder: Mapped[str] = mapped_column(String(64), default="")


class Canvas(Base):
    __tablename__ = "canvases"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    name: Mapped[str] = mapped_column(String(128), default="画布 1")
    viewport_json: Mapped[str] = mapped_column(Text, default="{}")
    # 乐观锁：每次保存 +1，客户端提交旧版本即视为冲突
    version: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    #: 软删除时刻（NULL = 正常）；项目软删时旗下画布在同事务里一并标记。
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class CanvasNode(Base):
    """画布节点。id 由前端生成（如 image-1），同一画布内唯一。"""

    __tablename__ = "canvas_nodes"
    __table_args__ = (UniqueConstraint("canvas_id", "id", name="uq_node_canvas_id"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    canvas_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("canvases.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16))
    title: Mapped[str] = mapped_column(String(128), default="")
    x: Mapped[float] = mapped_column(default=0.0)
    y: Mapped[float] = mapped_column(default=0.0)
    status: Mapped[str] = mapped_column(String(16), default="idle")
    params_json: Mapped[str] = mapped_column(Text, default="{}")
    asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )


class CanvasGroup(Base):
    """画布分组：框选出来的一块区域，命名后可在侧边栏快速定位。

    只存几何位置和名字，组内成员由「节点中心是否落在框内」动态判定，
    这样拖动节点进出框会自动生效，不需要维护成员列表。
    """

    __tablename__ = "canvas_groups"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    canvas_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("canvases.id"), index=True)
    name: Mapped[str] = mapped_column(String(64), default="分组")
    x: Mapped[float] = mapped_column(default=0.0)
    y: Mapped[float] = mapped_column(default=0.0)
    w: Mapped[float] = mapped_column(default=0.0)
    h: Mapped[float] = mapped_column(default=0.0)
    # 成员节点 id 列表（JSON）。框的位置由成员实时算包围盒得出，
    # 所以节点移动时框会自动贴合，不需要手动调。
    member_ids_json: Mapped[str] = mapped_column(Text, default="[]")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class CanvasEdge(Base):
    __tablename__ = "canvas_edges"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    canvas_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("canvases.id"), index=True)
    source: Mapped[str] = mapped_column(String(64))
    target: Mapped[str] = mapped_column(String(64))


class Provider(Base):
    """供应商配置：适配器类型 + 端点 + Key + 限流。

    适配器（adapter）决定调用协议，base_url 和 key 由管理员在后台填写。
    """

    __tablename__ = "providers"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(64))
    adapter: Mapped[str] = mapped_column(String(32), default="openai_compatible")
    base_url: Mapped[str] = mapped_column(String(255))
    api_key: Mapped[str] = mapped_column(String(255), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    rpm_limit: Mapped[int] = mapped_column(Integer, default=10)
    #: 网关推理域名（媒体编辑 /gateway/*/inference 的宿主；空则回退 settings.liblibai_bridge_url）
    bridge_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ProviderKey(Base):
    """供应商下的多条 Key：多个账号凑额度、或做故障切换。"""

    __tablename__ = "provider_keys"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    provider_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("providers.id"), index=True)
    name: Mapped[str] = mapped_column(String(64), default="默认")
    api_key: Mapped[str] = mapped_column(String(255))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    fail_count: Mapped[int] = mapped_column(Integer, default=0)
    cooldown_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Model(Base):
    """上架模型。

    同一个模型 ID 可以在多个供应商下分别上架（例如老张中转和 OpenAI 官方都有
    gpt-image-1，价格不同）。因此主键是自增的 uid，(provider_id, id) 唯一。
    对外暴露的标识用 uid，model_id 只表示供应商侧的模型名。
    """

    __tablename__ = "models"
    __table_args__ = (UniqueConstraint("provider_id", "id", name="uq_model_provider_model"),)

    uid: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    id: Mapped[str] = mapped_column(String(64), index=True)
    provider: Mapped[str] = mapped_column(String(64), default="laozhang")
    provider_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    display_name: Mapped[str] = mapped_column(String(64))
    kind: Mapped[str] = mapped_column(String(16), default="image")
    credit_rate: Mapped[int] = mapped_column(Integer, default=15)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    sort: Mapped[int] = mapped_column(Integer, default=0)
    # 是否支持以参考图（图生图）方式调用
    supports_reference: Mapped[bool] = mapped_column(Boolean, default=False)
    # 是否支持图片输入（多模态理解：读图 → 输出文本）
    supports_image_input: Mapped[bool] = mapped_column(Boolean, default=False)
    # 官方成本：按 cost_unit 解释
    cost_input: Mapped[float] = mapped_column(Float, default=0.0)
    cost_output: Mapped[float] = mapped_column(Float, default=0.0)
    cost_unit: Mapped[str] = mapped_column(String(24), default="per_image")
    margin: Mapped[float] = mapped_column(Float, default=1.2)
    is_free: Mapped[bool] = mapped_column(Boolean, default=False)
    #: 免费通道每次调用扣多少免费积分（默认 1，可在后台调整；不影响付费定价）
    free_credit_rate: Mapped[int] = mapped_column(Integer, default=1)
    #: 媒体编辑能力（R86）：非空 = 该行是「媒体编辑能力」而非生成模型，取值见
    #: MEDIA_OPERATIONS（remove_background / matting / … / audio_separate）。
    #: id=上游模型名，kind=输入媒体类型(image/video/audio)，provider_id=服务它的供应商。
    media_operation: Mapped[str | None] = mapped_column(String(32), nullable=True)
    #: 模型支持的生成参数（R90）：{"ratios": [...], "resolutions": [...], "durations": [...]}
    #: 后台创建时自动匹配（model_catalog.guess_capabilities），也可手动编辑。
    #: 空 = 未声明，前端用通用默认值兜底。
    supported_params: Mapped[dict | None] = mapped_column(JSON, nullable=True)


class Task(Base):
    __tablename__ = "tasks"
    #: 任务列表与任务汇总都按 ``ORDER BY created_at DESC, id DESC`` 翻页（游标分页拿这两列
    #: 做复合比较）、按 ``status`` 计数、按用户看「这人最近跑什么」，所以三列组合各来一条：
    #: ``(created_at, id)`` / ``(status, created_at)`` / ``(user_id, created_at)``。
    #: 旧库靠 ``app/migrate.py`` 的 ``V_NEXT_INDEXES`` 幂等补建，两处必须同时改。
    __table_args__ = (
        Index("ix_tasks_created_at_id", "created_at", "id"),
        Index("ix_tasks_status_created_at", "status", "created_at"),
        Index("ix_tasks_user_id_created_at", "user_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    node_id: Mapped[str] = mapped_column(String(64), index=True)
    canvas_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("canvases.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    model_id: Mapped[str] = mapped_column(String(64))
    # 指向 models.uid，区分"同一个模型 ID 挂在哪个供应商下"
    model_uid: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    provider: Mapped[str] = mapped_column(String(64), default="laozhang")
    params_json: Mapped[str] = mapped_column(Text, default="{}")
    status: Mapped[str] = mapped_column(String(16), default="pending")
    provider_task_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    #: 本次任务走的钱包：paid（付费，可欠款）/ free（每日免费额度）
    wallet: Mapped[str] = mapped_column(String(8), default="paid")
    credit_cost: Mapped[int] = mapped_column(Integer, default=0)
    # 用量统计（文本类有 token，图片/视频只有次数）
    prompt_tokens: Mapped[int] = mapped_column(Integer, default=0)
    completion_tokens: Mapped[int] = mapped_column(Integer, default=0)
    latency_ms: Mapped[int] = mapped_column(Integer, default=0)
    asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # ---- 持久队列（Task 即队列；语义见 app/task_queue.py） ----
    #: 执行阶段：queued / claimed / submitting / submitted / finalizing
    phase: Mapped[str] = mapped_column(String(24), default="queued")
    #: fence token：每次领取 +1，**永不重置**；旧 owner 的写入靠它被拒
    attempt: Mapped[int] = mapped_column(Integer, default=0)
    #: 当前持有者 token 与租约（NULL = 未被领取）
    lease_owner: Mapped[str | None] = mapped_column(String(64), nullable=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 总截止时间：创建时写死，跨重启/重领/回收都不重置
    deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 下一次允许轮询的时刻（退避）；NULL = 立即可轮询
    next_poll_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 异步远端任务提交成功的本地时刻
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: 提交时用的账户句柄（provider_keys.id，不是密钥）与漂移指纹（不可逆）
    provider_key_ref: Mapped[str | None] = mapped_column(String(64), nullable=True)
    provider_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)


class Asset(Base):
    __tablename__ = "assets"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16), default="image")
    storage_key: Mapped[str] = mapped_column(String(255))
    mime: Mapped[str] = mapped_column(String(64), default="image/png")
    bytes: Mapped[int] = mapped_column(Integer, default=0)
    width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 上传时的原始文件名，素材库里用来区分同名同尺寸的文件
    filename: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 素材标签（JSON 数组字符串），素材库分类/筛选用
    tags_json: Mapped[str] = mapped_column(Text, default="[]")
    # 产物评分：平均分（0 = 未评分）+ 评分人数（冗余在 Asset 上，列表直接读）
    rating: Mapped[float] = mapped_column(Float, default=0)
    rating_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class AppSetting(Base):
    """系统设置键值对（值以 JSON 字符串存储）。"""

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="null")


class RechargeRequest(Base):
    """线下转账充值工单：用户提交截图，运营在后台确认后发放积分。"""

    __tablename__ = "recharge_requests"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    amount_cny: Mapped[int] = mapped_column(Integer)
    credits: Mapped[int] = mapped_column(Integer)
    screenshot_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="pending")  # pending/approved/rejected
    operator_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    reject_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    handled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Ledger(Base):
    """积分流水。kind: consume / refund / recharge / adjust。

    (ref_type, ref_id, kind) 唯一，保证同一任务不会重复退款。
    """

    __tablename__ = "ledgers"
    #: 索引只服务于「列表 / 对账 / 体检」这三种读法，见三处消费点：
    #: 1. ``(created_at, id)``：后台账本列表与体检页都按 ``ORDER BY created_at DESC, id DESC``
    #:    翻页（游标分页就是拿这两列做复合比较），没有它每翻一页都要全表排序；
    #: 2. ``(user_id, created_at)``：体检的逐用户顺序扫描（balance_gap / user_drift）与
    #:    「某用户的流水」筛选；
    #: 3. ``(bucket)``：免费额度的日期桶（dup_grant / bucket_cross_day 与按桶对账）。
    #: 旧库靠 ``app/migrate.py`` 的 ``V_NEXT_INDEXES`` 白名单幂等补建，两处必须同时改。
    __table_args__ = (
        UniqueConstraint("ref_type", "ref_id", "kind", name="uq_ledger_ref_kind"),
        Index("ix_ledgers_created_at_id", "created_at", "id"),
        Index("ix_ledgers_user_id_created_at", "user_id", "created_at"),
        Index("ix_ledgers_bucket", "bucket"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16))
    amount: Mapped[int] = mapped_column(Integer)
    balance_after: Mapped[int] = mapped_column(Integer)
    ref_type: Mapped[str] = mapped_column(String(32), default="task")
    ref_id: Mapped[str] = mapped_column(String(64))
    #: 资金池：paid（users.credits）/ free（日期桶免费额度）
    wallet: Mapped[str] = mapped_column(String(8), default="paid")
    #: 免费额度的日期桶（YYYY-MM-DD，Asia/Shanghai）；付费行为 NULL
    bucket: Mapped[str | None] = mapped_column(String(10), nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    operator_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ProjectTemplate(Base):
    """用户发布的画布项目模板（模板市场）。

    ``snapshot_json`` 是发布那一刻的完整快照（项目所有未软删画布的图），
    复制时从快照还原，不引用源项目：源项目后续改动、软删都不影响模板。
    ``source_project_id`` 唯一——一个项目对应一个模板，再次发布 = 更新。
    """

    __tablename__ = "project_templates"
    __table_args__ = (
        UniqueConstraint("source_project_id", name="uq_template_source_project"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    source_project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"))
    name: Mapped[str] = mapped_column(String(64))
    description: Mapped[str] = mapped_column(String(200), default="")
    cover_asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    #: 快照里的画布数（冗余列：列表接口直接读列，不 parse 大快照）
    canvas_count: Mapped[int] = mapped_column(Integer, default=0)
    like_count: Mapped[int] = mapped_column(Integer, default=0)
    copy_count: Mapped[int] = mapped_column(Integer, default=0)
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class TemplateLike(Base):
    """模板点赞：``(owner_id, template_id)`` 唯一，保证一人一赞。"""

    __tablename__ = "template_likes"
    __table_args__ = (
        UniqueConstraint("owner_id", "template_id", name="uq_template_like"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    template_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("project_templates.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class CharacterAsset(Base):
    """社区角色资产：把画布角色卡（名字 + 设定 + 参考图 + 音色）分享到社区。

    快照式：发布时把角色卡四字段快照存下，兑换从快照返回，源节点后续改动/删除
    都不影响已发布资产。分享 = 创建新资产（无更新语义）。
    """

    __tablename__ = "character_assets"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String(64))
    description: Mapped[str] = mapped_column(String(200), default="")
    setting: Mapped[str] = mapped_column(Text, default="")
    ref_asset_ids_json: Mapped[str] = mapped_column(Text, default="[]")
    voice: Mapped[str] = mapped_column(String(64), default="")
    # 定价：price=0 免费；否则按 currency 计价
    price: Mapped[int] = mapped_column(Integer, default=0)
    currency: Mapped[str] = mapped_column(String(8), default="paid")  # free | paid
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    total_quantity: Mapped[int | None] = mapped_column(Integer, nullable=True)
    remaining: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 给服务器贡献的百分比（0-100），其余归分享者
    donation_percent: Mapped[int] = mapped_column(Integer, default=0)
    copy_count: Mapped[int] = mapped_column(Integer, default=0)
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class CharacterRedemption(Base):
    """角色兑换记录：谁兑换了哪个角色、实付多少、分享者与服务器各得多少。"""

    __tablename__ = "character_redemptions"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    asset_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("character_assets.id"), index=True)
    buyer_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    currency: Mapped[str] = mapped_column(String(8), default="none")  # free | paid | none
    price: Mapped[int] = mapped_column(Integer, default=0)
    owner_share: Mapped[int] = mapped_column(Integer, default=0)
    donation: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ProjectComment(Base):
    """项目评论（挂在分享项目上，经 share_token 访问）。``parent_id`` 非空 = 回复。"""

    __tablename__ = "project_comments"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    content: Mapped[str] = mapped_column(String(500))
    parent_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ProjectLike(Base):
    """项目点赞：``(project_id, user_id)`` 唯一，一人一赞。"""

    __tablename__ = "project_likes"
    __table_args__ = (
        UniqueConstraint("project_id", "user_id", name="uq_project_like"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ProjectFavorite(Base):
    """项目收藏：``(project_id, user_id)`` 唯一，一人一次。"""

    __tablename__ = "project_favorites"
    __table_args__ = (
        UniqueConstraint("project_id", "user_id", name="uq_project_favorite"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class CanvasSnapshot(Base):
    """画布手动快照（版本）：用户「保存版本」时存一份，回滚时用快照覆盖画布。"""

    __tablename__ = "canvas_snapshots"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    canvas_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("canvases.id"), index=True)
    name: Mapped[str] = mapped_column(String(64), default="")
    snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Event(Base):
    """运营活动 / 比赛（AI 视频节、动漫大赛、导演挑战）。"""

    __tablename__ = "events"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(Text, default="")
    cover_asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    start_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    end_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class EventEntry(Base):
    """活动投稿：一个用户把某个项目投给一个活动，``(event_id, project_id)`` 唯一。"""

    __tablename__ = "event_entries"
    __table_args__ = (
        UniqueConstraint("event_id", "project_id", name="uq_event_entry"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    event_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("events.id"), index=True)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Course(Base):
    """课程 / 学院：教用户怎么做 AI 短剧的图文教程。"""

    __tablename__ = "courses"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    category: Mapped[str] = mapped_column(String(16), default="tutorial")
    title: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(Text, default="")
    body: Mapped[str] = mapped_column(Text, default="")
    cover_asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Report(Base):
    """举报：内容治理。同一用户对同一对象只记一次。"""

    __tablename__ = "reports"
    __table_args__ = (
        UniqueConstraint("target_type", "target_id", "reporter_id", name="uq_report"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    target_type: Mapped[str] = mapped_column(String(16), default="project")
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, index=True)
    reporter_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    reason: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(16), default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Feedback(Base):
    """意见反馈：登录用户提交建议/问题，管理员在后台查看并标记处理状态。"""

    __tablename__ = "feedbacks"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    content: Mapped[str] = mapped_column(Text)
    contact: Mapped[str | None] = mapped_column(String(255), nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )


class Announcement(Base):
    """站内公告：管理员发布，广播给所有用户。与单条 client_notice 并存。"""

    __tablename__ = "announcements"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    title: Mapped[str] = mapped_column(String(255))
    content: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )


class AnnouncementRead(Base):
    """公告已读：按 (user_id, announcement_id) 记录每个用户读过哪条公告。"""

    __tablename__ = "announcement_reads"
    __table_args__ = (
        UniqueConstraint("user_id", "announcement_id", name="uq_announcement_read"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    announcement_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("announcements.id"), index=True
    )
    read_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Message(Base):
    """站内私信（R81）：管理员定向发给单个用户的私信。

    与公告（广播给所有人）不同，私信是一对一的，已读状态直接落在消息行上
    （``read_at`` 可空 = 未读），不需要单独的已读表。
    """

    __tablename__ = "messages"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    sender_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    recipient_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    title: Mapped[str] = mapped_column(String(255))
    content: Mapped[str] = mapped_column(Text, default="")
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ForumCategory(Base):
    """论坛版块：Linux.do 式论坛的版块。帖子归入版块。"""

    __tablename__ = "forum_categories"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(100), unique=True)
    description: Mapped[str] = mapped_column(String(500), default="")
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ForumTopic(Base):
    """论坛帖子（主题）：发帖人 + 版块 + 标题 + 首帖内容。"""

    __tablename__ = "forum_topics"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    category_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("forum_categories.id"), index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    title: Mapped[str] = mapped_column(String(200))
    content: Mapped[str] = mapped_column(Text, default="")
    view_count: Mapped[int] = mapped_column(Integer, default=0)
    reply_count: Mapped[int] = mapped_column(Integer, default=0)
    # R80 论坛增强：点赞数（去归一化，与 view_count/reply_count 同口径）。
    like_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )


class ForumPost(Base):
    """论坛回复：帖子下的回帖。"""

    __tablename__ = "forum_posts"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    topic_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("forum_topics.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    content: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ForumTopicLike(Base):
    """帖子点赞（R80）：``(user_id, topic_id)`` 唯一，一人一帖一点。"""

    __tablename__ = "forum_topic_likes"
    __table_args__ = (
        UniqueConstraint("user_id", "topic_id", name="uq_forum_topic_like"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    topic_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("forum_topics.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ForumTopicFavorite(Base):
    """帖子收藏（R80）：``(user_id, topic_id)`` 唯一，用户收藏自己感兴趣的帖子。"""

    __tablename__ = "forum_topic_favorites"
    __table_args__ = (
        UniqueConstraint("user_id", "topic_id", name="uq_forum_topic_favorite"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    topic_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("forum_topics.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class VoiceFavorite(Base):
    """音色收藏：把常用音色固定下来跨项目复用。``(user_id, voice_id)`` 唯一。"""

    __tablename__ = "voice_favorites"
    __table_args__ = (
        UniqueConstraint("user_id", "voice_id", name="uq_voice_favorite"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    voice_id: Mapped[str] = mapped_column(String(64))
    voice_label: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class AssetRating(Base):
    """产物评分：``(asset_id, user_id)`` 唯一，重复评分 = 更新分数。"""

    __tablename__ = "asset_ratings"
    __table_args__ = (
        UniqueConstraint("asset_id", "user_id", name="uq_asset_rating"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    asset_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("assets.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    score: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ApiKey(Base):
    """开放平台 API Key：只存 SHA-256 摘要，明文创建时返回一次。"""

    __tablename__ = "api_keys"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String(64), default="")
    key_hash: Mapped[str] = mapped_column(String(64), unique=True)
    prefix: Mapped[str] = mapped_column(String(4), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ProjectCollaborator(Base):
    """项目协作者：owner 邀请他人协作编辑画布。``(project_id, user_id)`` 唯一。"""

    __tablename__ = "project_collaborators"
    __table_args__ = (
        UniqueConstraint("project_id", "user_id", name="uq_project_collaborator"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("projects.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class CaseSubmission(Base):
    """把画布发布为案例（契约 ``docs/specs/2026-12-02-case-publish.md`` §1）。

    一次发布 = 一行；同一画布再次发布会覆盖同一行并回到 ``pending``。内容全部是
    **发布那一刻的快照**（``workflow_json`` 是抽取后的工作流，不是画布的引用），
    所以之后改画布、删项目都不影响已上架内容——项目软删只打 ``deleted_at``，
    这里的外键因此不会连带消失。

    为什么 ``workflow_json`` 用 ``Text`` 存 JSON 而不是新列/子表：案例库里的工作流
    （``case_workflows.json``）本来就是"``{note, nodes[{kind,title,prompt}], edges}``"
    这一个形状，存成文本可以原样喂给 ``case_catalog`` 的校验器；拆成两张表只会让
    "从构建产物 + 用户提交合并同一个列表"多两次 join。
    """

    __tablename__ = "case_submissions"
    __table_args__ = (
        # 同一用户 + 同一项目 + 同一画布只有一行：重复发布是"覆盖"，不是"再来一条"。
        UniqueConstraint(
            "owner_id", "project_id", "canvas_id", name="uq_case_submission_canvas"
        ),
        # 运营列表按状态筛、按提交时间倒序翻页。
        Index("ix_case_submissions_status_created", "status", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("users.id"), index=True)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("projects.id"), index=True
    )
    #: 来源画布 id（``canvases.id`` 的 hex 形态，64 字符以内）
    canvas_id: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(64))
    description: Mapped[str] = mapped_column(String(200), default="")
    #: JSON 数组字符串（1–5 个标签，取值必须来自案例库现有标签表）
    tags_json: Mapped[str] = mapped_column(Text, default="[]")
    #: 封面素材；为空时发布那一刻取画布上第一张图片节点的产物
    cover_asset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    #: ``{note, nodes[{kind,title,prompt}], edges[[from,to]]}``，与案例库工作流同构
    workflow_json: Mapped[str] = mapped_column(Text, default="{}")
    node_count: Mapped[int] = mapped_column(Integer, default=0)
    #: pending / approved / rejected
    status: Mapped[str] = mapped_column(String(16), default="pending")
    #: 驳回理由；``approved`` 时清空
    reject_reason: Mapped[str] = mapped_column(String(200), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )
    reviewed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    reviewer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
