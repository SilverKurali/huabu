import uuid
from typing import Any

from pydantic import BaseModel, Field

from .security import MAX_PASSWORD_BYTES


#: 密码超长时给客户端的统一文案（**不回显密码本身**）
PASSWORD_TOO_LONG_MESSAGE = (
    f"密码不能超过 {MAX_PASSWORD_BYTES} 字节（一个汉字占 3 字节，约 24 个汉字）"
)


def password_fits_bcrypt(password: str) -> bool:
    """密码上限按**字节**算（bcrypt 限制），不是字符数。

    一个汉字 3 字节、emoji 4 字节：``max_length=72`` 的字符校验会让 72 个汉字
    （216 字节）通过，然后 bcrypt 抛 ValueError → 500。检查放在端点里做，
    而不是 pydantic validator：pydantic 的 422 会把 ``input`` 原值回显到响应体，
    等于把密码抄进日志/埋点。
    """
    return len(password.encode("utf-8")) <= MAX_PASSWORD_BYTES


# 简单的邮箱格式校验（不引入 email-validator 依赖，够用即可）
_EMAIL_PATTERN = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"


class RegisterIn(BaseModel):
    account: str = Field(min_length=3, max_length=64)
    # email/phone/验证码字段可选：email_verification_enabled=False（测试/简化部署）时
    # 注册退化为纯账号+密码；开启时端点会强制要求 email + email_code + captcha。
    email: str | None = Field(default=None, max_length=255)
    phone: str | None = Field(default=None, max_length=32)
    password: str = Field(min_length=6, max_length=72)
    email_code: str | None = Field(default=None, max_length=8)
    captcha_id: str | None = Field(default=None, max_length=64)
    captcha_answer: str | None = Field(default=None, max_length=8)


class SendEmailCodeIn(BaseModel):
    email: str = Field(min_length=3, max_length=255, pattern=_EMAIL_PATTERN)


class CaptchaOut(BaseModel):
    captcha_id: str
    svg: str
    expires_in: int = 300


class LoginIn(BaseModel):
    account: str
    password: str


class FreeWalletOut(BaseModel):
    """免费额度视图（日期桶）。时间都是带时区的 ISO 字符串。"""

    balance: int = 0
    daily_grant: int = 40
    day: str = ""
    timezone: str = "Asia/Shanghai"
    window_open: bool = False
    grant_at: str = ""
    expires_at: str = ""


class UserOut(BaseModel):
    id: uuid.UUID
    account: str
    role: str
    #: 付费钱包（可为负＝欠款）
    credits: int
    #: 当前可用免费积分（付费欠款不影响它）
    free_credits: int = 0
    free_wallet: FreeWalletOut | None = None
    #: R73 注册登录：邮箱 / 手机号（老账号可能为空）
    email: str | None = None
    phone: str | None = None
    #: R79 账号完善：头像访问路径（"/api/avatars/{key}"），未设置为 None
    avatar_url: str | None = None

    model_config = {"from_attributes": True}


class LoginOut(BaseModel):
    token: str
    user: UserOut


# ---------- 账号管理（R79：改密码 / 换绑邮箱 / 手机号） ----------


class ChangePasswordIn(BaseModel):
    #: 旧密码不加长度约束（库里可能存着历史策略的短密码，先验证再说）
    old_password: str = Field(max_length=256)
    new_password: str = Field(min_length=6, max_length=72)


class BindEmailIn(BaseModel):
    email: str = Field(min_length=3, max_length=255, pattern=_EMAIL_PATTERN)
    code: str = Field(min_length=1, max_length=8)


class UpdatePhoneIn(BaseModel):
    #: None / 空串 = 解绑；非空时须为 5-32 位的数字/+/-/空格
    phone: str | None = Field(default=None, max_length=32)


# ---------- 计费（只读视图） ----------


class TaskBillingOut(BaseModel):
    """任务的结算摘要：预扣、按用量算出的实价、实际净扣（可为负数＝欠款）。

    由服务端从 Task.params_json 里自己写的快照得出，客户端只能读。
    ``uncollected`` 是历史字段（旧策略的"未收差额"），新结算恒为 0。
    """

    version: int = 1
    #: metered（按 token）/ fixed（固定价）/ free（免费）/ legacy（无快照）
    mode: str = "fixed"
    #: settled | refunded | charged_extra | usage_unavailable | fixed | free | legacy | failed_refunded
    settlement: str = "settled"
    prepaid: int = 0
    actual: int | None = None
    charged: int = 0
    #: 历史字段：旧策略的"未收差额"，新结算恒为 0（欠款体现在 charged 与账户余额）
    uncollected: int = 0
    refunded: int = 0
    extra_charged: int = 0
    input_tokens: int | None = None
    output_tokens: int | None = None
    warning: str | None = None


# ---------- 画布 ----------


class ProjectOut(BaseModel):
    id: uuid.UUID
    name: str
    folder: str = ""
    cover_asset_id: uuid.UUID | None = None

    model_config = {"from_attributes": True}


class ProjectIn(BaseModel):
    name: str = Field(default="未命名项目", max_length=128)


class FolderIn(BaseModel):
    folder: str = Field(default="", max_length=64)


class NodeIn(BaseModel):
    id: str
    kind: str
    title: str = ""
    x: float = 0
    y: float = 0
    status: str = "idle"
    params: dict[str, Any] = {}
    asset_id: uuid.UUID | None = None


class NodeOut(NodeIn):
    """节点状态的对外形态。

    task_id 只出现在响应里：它来自 tasks 表里该节点仍在 pending/running 的任务，
    用来让客户端刷新后恢复轮询。它不属于客户端可保存的输入，因此不放在 NodeIn。
    """

    task_id: uuid.UUID | None = None
    #: 该节点最近一次已完成任务的结算摘要（只读，客户端不能写）
    billing: TaskBillingOut | None = None


class EdgeIn(BaseModel):
    id: str
    source: str
    target: str


class CanvasOut(BaseModel):
    id: uuid.UUID
    name: str

    model_config = {"from_attributes": True}


class CanvasCreateIn(BaseModel):
    name: str = Field(default="新画布", max_length=128)


class GroupIn(BaseModel):
    id: str
    name: str = "分组"
    x: float = 0.0
    y: float = 0.0
    w: float = 0.0
    h: float = 0.0
    member_ids: list[str] = []


class CanvasStateIn(BaseModel):
    viewport: dict[str, Any] = {}
    version: int | None = None
    nodes: list[NodeIn] = []
    edges: list[EdgeIn] = []
    groups: list[GroupIn] = []


class CanvasStateOut(BaseModel):
    canvas_id: uuid.UUID
    name: str
    version: int = 1
    viewport: dict[str, Any]
    nodes: list[NodeOut]
    edges: list[EdgeIn]
    groups: list[GroupIn] = []


# ---------- 模型与生成 ----------


class ModelOut(BaseModel):
    # uid 是上架记录的唯一标识（同一模型可在多个供应商下各有一条）
    uid: uuid.UUID | None = None
    id: str
    provider: str
    provider_name: str | None = None
    display_name: str
    kind: str
    credit_rate: int
    supports_reference: bool = False
    # 多模态：能否读图（文本节点连了图片时用来筛选可用模型）
    supports_image_input: bool = False
    # TTS 可用音色：[{id, label}]，非音频模型为空
    voices: list[dict] = []
    #: 免费通道每次调用消耗多少免费积分（is_free=True 时有效，默认 1）
    free_credit_rate: int = 1
    # 成本价（用于后台展示与自动算积分）
    cost_input: float = 0.0
    cost_output: float = 0.0
    cost_unit: str = "per_image"
    margin: float = 1.2
    is_free: bool = False
    enabled: bool = True
    #: 媒体编辑能力（R86）：非空表示该行是「媒体编辑能力」而非生成模型
    media_operation: str | None = None
    #: 模型支持的生成参数（R90）：{"ratios": [...], "resolutions": [...], "durations": [...]}
    #: 空 = 未声明，客户端用通用默认值兜底
    supported_params: dict | None = None

    model_config = {"from_attributes": True}


class GenerateIn(BaseModel):
    model_id: str
    # 允许空：连了上游文本节点时，配音/出图可以直接吃上游的文字
    prompt: str = Field(default="", max_length=4000)
    size: str = "1024x1024"
    #: 视频时长（秒）；0/None = 用该模型默认
    duration: int = Field(default=0, ge=0, le=120)
    reference_asset_ids: list[str] = Field(default_factory=list, max_length=3)
    # 音频模型的音色；不传则用该模型的默认音色
    voice: str | None = None


class GenerateOut(BaseModel):
    task_id: uuid.UUID
    #: 本次任务扣的是哪个钱包（paid/free）
    wallet: str = "paid"
    #: free 任务这里是本次消耗的免费积分；paid 任务是付费预扣
    credit_cost: int
    credits_left: int
    free_credits_left: int = 0


class TaskOut(BaseModel):
    id: uuid.UUID
    status: str
    error_code: str | None = None
    error_message: str | None = None
    asset_id: uuid.UUID | None = None
    #: 实际净扣积分（口径与账本一致，不是"理论应扣"）
    credit_cost: int = 0
    #: 钱包（paid/free）；历史任务默认 paid
    wallet: str = "paid"
    #: 文本任务的结算摘要；老任务/非文本任务为 None（向后兼容）
    billing: TaskBillingOut | None = None

    model_config = {"from_attributes": True}


class CancelOut(BaseModel):
    """取消任务的结果。

    ``refunded`` 是**真实入账**的退回金额（与账本流水一致），不是"应退"：
    钱已经预扣过才可能非 0，重复取消一律 409 且不返回这个结构。
    """

    ok: bool = True
    task_id: uuid.UUID
    status: str = "failed"
    error_code: str = "cancelled_by_user"
    refunded: int = 0


# ---------- 模板市场 ----------


class TemplateIn(BaseModel):
    project_id: uuid.UUID
    name: str = Field(max_length=64)
    description: str = Field(default="", max_length=200)
    cover_asset_id: uuid.UUID | None = None


class TemplateSummary(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    cover_asset_id: uuid.UUID | None
    author: str
    like_count: int
    copy_count: int
    published_at: str
    canvas_count: int


class TemplateDetail(TemplateSummary):
    owner_id: uuid.UUID
    liked: bool = False


#: 发布响应与详情同形（发布后前端直接展示含 liked 的信息）
TemplateOut = TemplateDetail


class TemplatePage(BaseModel):
    items: list[TemplateSummary]
    total: int
    page: int
    page_size: int


class TemplateCopyOut(BaseModel):
    project_id: uuid.UUID
    canvas_id: uuid.UUID


class TemplateLikeOut(BaseModel):
    liked: bool
    like_count: int


# ---------- 社区角色库 ----------


class CharacterShareIn(BaseModel):
    name: str = Field(max_length=64)
    description: str = Field(default="", max_length=200)
    setting: str = Field(default="", max_length=4000)
    ref_asset_ids: list[str] = Field(default_factory=list, max_length=3)
    voice: str = Field(default="", max_length=64)
    price: int = Field(default=0, ge=0)
    currency: str = Field(default="paid", max_length=8)  # free | paid
    expires_at: str | None = None
    total_quantity: int | None = None
    donation_percent: int = Field(default=0, ge=0, le=100)


class CharacterAssetSummary(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    owner_id: uuid.UUID
    author: str
    price: int
    currency: str
    donation_percent: int
    status: str  # available | sold_out | expired
    copy_count: int
    published_at: str


class CharacterAssetDetail(CharacterAssetSummary):
    setting: str
    ref_asset_ids: list[str]
    voice: str
    remaining: int | None
    total_quantity: int | None
    expires_at: str | None
    owned: bool


class CharacterAssetPage(BaseModel):
    items: list[CharacterAssetSummary]
    total: int
    page: int
    page_size: int


class CharacterRedeemOut(BaseModel):
    redemption_id: uuid.UUID
    name: str
    setting: str
    ref_asset_ids: list[str]
    voice: str


# ---------- 项目分享 ----------


class ShareInfoOut(BaseModel):
    share_token: str
    share_url: str


class ShareItem(BaseModel):
    node_id: str
    kind: str
    title: str
    asset_id: uuid.UUID


class ShareCanvas(BaseModel):
    canvas_id: uuid.UUID
    name: str
    items: list[ShareItem]


class ShareProjectOut(BaseModel):
    project_id: uuid.UUID
    project_name: str
    canvases: list[ShareCanvas]
    like_count: int = 0
    favorite_count: int = 0
    comment_count: int = 0


class CommentIn(BaseModel):
    content: str = Field(max_length=500)
    parent_id: uuid.UUID | None = None


class CommentOut(BaseModel):
    id: uuid.UUID
    author: str
    content: str
    parent_id: uuid.UUID | None
    created_at: str


class LikeOut(BaseModel):
    liked: bool
    like_count: int


class FavoriteOut(BaseModel):
    favorited: bool
    favorite_count: int


class ShareMeOut(BaseModel):
    liked: bool
    favorited: bool


# ---------- 回收站 ----------


class RecycleProject(BaseModel):
    id: uuid.UUID
    name: str
    deleted_at: str


class RecycleCanvas(BaseModel):
    id: uuid.UUID
    name: str
    project_id: uuid.UUID
    deleted_at: str


class RecycleListOut(BaseModel):
    projects: list[RecycleProject]
    canvases: list[RecycleCanvas]


# ---------- 广场（已分享项目聚合）----------


class ExploreItem(BaseModel):
    share_token: str
    project_name: str
    author: str
    cover_asset_id: uuid.UUID | None
    like_count: int
    favorite_count: int
    comment_count: int
    created_at: str


class ExplorePage(BaseModel):
    items: list[ExploreItem]
    total: int
    page: int
    page_size: int


# ---------- 画布快照（版本）----------


class SnapshotIn(BaseModel):
    name: str = Field(default="", max_length=64)


class SnapshotOut(BaseModel):
    id: uuid.UUID
    name: str
    created_at: str


# ---------- 素材标签 ----------


class TagsIn(BaseModel):
    tags: list[str] = []


class TagsOut(BaseModel):
    tags: list[str]


# ---------- 活动 / 比赛 ----------


class EventOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    cover_asset_id: uuid.UUID | None
    start_at: str
    end_at: str
    status: str
    entry_count: int = 0


class EventEntryIn(BaseModel):
    project_id: uuid.UUID


class EventEntryOut(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    project_name: str
    author: str
    created_at: str


# ---------- 课程 / 学院 ----------


class CourseSummary(BaseModel):
    id: uuid.UUID
    category: str
    title: str
    description: str
    cover_asset_id: uuid.UUID | None


class CourseDetail(CourseSummary):
    body: str


# ---------- 举报 ----------


class ReportIn(BaseModel):
    target_type: str = "project"
    target_id: uuid.UUID
    reason: str = Field(default="", max_length=500)


class ReportOut(BaseModel):
    id: uuid.UUID
    status: str


# ---------- 意见反馈 ----------


class FeedbackIn(BaseModel):
    content: str = Field(min_length=1, max_length=2000)
    contact: str | None = Field(default=None, max_length=255)


class FeedbackOut(BaseModel):
    id: uuid.UUID
    content: str
    contact: str | None = None
    status: str
    created_at: str


class FeedbackUpdateIn(BaseModel):
    status: str = Field(pattern="^(pending|resolved)$")


# ---------- 站内公告 ----------


class AnnouncementIn(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    content: str = Field(min_length=1)


class AnnouncementOut(BaseModel):
    id: uuid.UUID
    title: str
    content: str
    created_at: str


# ---------- 站内私信（R81） ----------


class MessageIn(BaseModel):
    recipient_account: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=255)
    content: str = Field(min_length=1)


class MessageOut(BaseModel):
    id: uuid.UUID
    title: str
    content: str
    created_at: str


# ---------- 论坛 ----------


class ForumCategoryIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)
    sort_order: int = 0


class ForumCategoryOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    sort_order: int
    created_at: str


class ForumTopicIn(BaseModel):
    category_id: uuid.UUID
    title: str = Field(min_length=1, max_length=200)
    content: str = Field(min_length=1)


class ForumPostIn(BaseModel):
    content: str = Field(min_length=1)


# ---------- 音色收藏 ----------


class VoiceFavoriteIn(BaseModel):
    voice_id: str = Field(max_length=64)
    voice_label: str = Field(default="", max_length=64)


class VoiceFavoriteOut(BaseModel):
    voice_id: str
    voice_label: str
    created_at: str


# ---------- 产物评分 ----------


class RateIn(BaseModel):
    score: int = Field(ge=1, le=5)


# ---------- 开放平台 API Key ----------


class ApiKeyCreateIn(BaseModel):
    name: str = Field(default="", max_length=64)


class ApiKeyCreatedOut(BaseModel):
    id: uuid.UUID
    name: str
    prefix: str
    key: str
    created_at: str


class ApiKeyOut(BaseModel):
    id: uuid.UUID
    name: str
    prefix: str
    created_at: str
    last_used_at: str | None


# ---------- 项目协作者 ----------


class CollaboratorIn(BaseModel):
    account: str = Field(max_length=64)


class CollaboratorOut(BaseModel):
    user_id: uuid.UUID
    account: str


# ---------- 视频剪辑 ----------


class ClipIn(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)


# ---------- 提示词优化 ----------


class OptimizeIn(BaseModel):
    prompt: str = Field(max_length=2000)
    model_id: str | None = None


class OptimizeOut(BaseModel):
    optimized: str


# ---------- 智能剪辑方案 ----------


class ClipPlanIn(BaseModel):
    prompt: str = Field(max_length=2000)
    duration: float = Field(gt=0)
    srt: str | None = None


class ClipCue(BaseModel):
    cueId: str
    startMs: int
    endMs: int
    text: str


class ClipSegment(BaseModel):
    start: float
    end: float
    note: str = ""
    start_ms: int | None = None
    end_ms: int | None = None
    reason: str | None = None
    cues: list[ClipCue] | None = None


class ClipPlanOut(BaseModel):
    segments: list[ClipSegment]


# ---------- 剧本续写 ----------


class ContinueScriptIn(BaseModel):
    content: str = Field(max_length=8000)


class ContinueScriptOut(BaseModel):
    continuation: str


# ---------- 图片 AI 描述 ----------


class DescribeImageIn(BaseModel):
    asset_id: str


class DescribeImageOut(BaseModel):
    description: str


# ---------- 视频拉片：多图 + 自定义提示词 ----------


class AnalyzeShotIn(BaseModel):
    """一次拉片分析请求：系统提示词 + 用户提示词 + 0~3 张参考画面（base64）。"""

    #: 系统提示词（角色与约束）；空字符串表示不加
    system: str = ""
    #: 用户提示词（本镜头的具体问题与输出格式要求）
    prompt: str
    #: 参考画面：裸 base64 或 `data:image/...;base64,` 前缀，最多 3 张
    images: list[str] = []


class AnalyzeShotOut(BaseModel):
    #: 模型原文（结构校验在客户端做，服务端不猜字段）
    text: str


# ---------- 媒体编辑能力（R82 / R86） ----------

#: 媒体编辑操作名 → 输入媒体类型。唯一事实来源：media.py 的端点与后台模型校验共用。
MEDIA_OPERATIONS: dict[str, str] = {
    "remove_background": "image",
    "matting": "image",
    "erase": "image",
    "redraw": "image",
    "outpaint": "image",
    "relight": "image",
    "upscale": "image",
    "video_enhance": "video",
    "subtitle_erase": "video",
    "video_matting": "video",
    "audio_separate": "audio",
}


class MediaEditIn(BaseModel):
    operation: str = Field(min_length=1, max_length=32)
    # 各操作的可选参数（scale=放大倍数、width/height=扩图尺寸、prompt=擦除/重绘引导等）
    scale: int | None = Field(default=None, ge=2, le=4)
    width: int | None = None
    height: int | None = None
    prompt: str | None = Field(default=None, max_length=2000)


class MediaEditOut(BaseModel):
    asset_id: str
    mime: str
    bytes: int
    filename: str


class MediaStemOut(BaseModel):
    name: str
    asset_id: str
    mime: str
    bytes: int


class MediaSeparateOut(BaseModel):
    stems: list[MediaStemOut]


# ---------- 发件邮箱配置（R73） ----------


class MailboxIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    smtp_host: str = Field(min_length=1, max_length=128)
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str = Field(min_length=1, max_length=128)
    smtp_password: str = Field(max_length=255)
    from_email: str = Field(min_length=3, max_length=255, pattern=_EMAIL_PATTERN)
    from_name: str | None = Field(default=None, max_length=64)
    use_tls: bool = True
    enabled: bool = True


class MailboxOut(BaseModel):
    id: uuid.UUID
    name: str
    smtp_host: str
    smtp_port: int
    smtp_username: str
    from_email: str
    from_name: str | None
    use_tls: bool
    enabled: bool
    last_used_at: Any | None = None

    model_config = {"from_attributes": True}


class MailboxUpdateIn(BaseModel):
    """更新发件邮箱：``smtp_password`` 传 None 表示不修改原密码（不回显密码）。"""

    name: str = Field(min_length=1, max_length=64)
    smtp_host: str = Field(min_length=1, max_length=128)
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str = Field(min_length=1, max_length=128)
    smtp_password: str | None = Field(default=None, max_length=255)
    from_email: str = Field(min_length=3, max_length=255, pattern=_EMAIL_PATTERN)
    from_name: str | None = Field(default=None, max_length=64)
    use_tls: bool = True
    enabled: bool = True


class MailboxListOut(BaseModel):
    items: list[MailboxOut]
    total: int


class TextAssetIn(BaseModel):
    """浏览器端语音识别的转写结果（客户端字符串 → 文本素材）。

    为什么这里**不加** ``max_length``
    ----------------------------------
    上限是按**字节**算的（``text.encode("utf-8")`` 之后的长度，见
    ``routers/generate.MAX_TEXT_ASSET_BYTES``），而 ``max_length`` 数的是字符。
    一个汉字 3 字节、emoji 4 字节，字符数校验放行 262144 个字符等于放行最多
    ~1 MiB 字节，闸门就形同虚设。所以字节判据留在端点里做，
    这里只声明"是个字符串"。

    请求体整体的内存上界由 ``app/body_limit.py`` 的 ASGI 闸门兜住（默认 4 MiB），
    这个端点自己的上限（256 KiB）远低于它。
    """

    text: str
