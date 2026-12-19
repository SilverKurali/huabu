from pydantic_settings import BaseSettings, SettingsConfigDict

#: JWT 密钥的最小长度。低于它的密钥在弱口令字典里基本一次命中。
JWT_SECRET_MIN_LENGTH = 32

#: 公开文档/示例里出现过的字面量：任何客户环境出现这些值都视为"没配"。
INSECURE_JWT_SECRETS = frozenset(
    {
        "dev-secret-change-me-in-production",
        "change-me-to-a-random-48-char-secret",
        "change-me",
        "changeme",
        "secret",
        "dev",
        "development",
        "password",
        "test",
        "huabu",
    }
)

#: 占位符特征（大小写不敏感）。命中任意一条即拒绝启动。
JWT_SECRET_PLACEHOLDER_MARKERS = (
    "change-me",
    "change_me",
    "changeme",
    "placeholder",
    "your-secret",
    "your_secret",
    "your-own",
    "insert-secret",
    "dev-secret",
    "example-secret",
    "todo",
)


class InsecureConfigError(RuntimeError):
    """生产配置不安全：拒绝启动。

    消息里**只**说明哪里不合格和怎么生成合格值，绝不回显密钥内容本身
    （回显会把错误的密钥写进日志/工单/截图）。
    """


def validate_runtime_config(secret: str | None = None) -> None:
    """启动前的硬校验：JWT 密钥必须是本机随机生成的长字符串。

    为什么是硬失败而不是警告：默认密钥是**公开字面量**，一旦随部署发出去，
    任何拿到部署包的人都能签发合法 token；靠"UUID 难猜"来降级这个风险是不成立的
    ——用户 id 会在客服工单、日志、截图、数据库备份里流动，不是秘密。

    只报告通用原因，不回显 secret 值。
    """
    value = secret if secret is not None else settings.jwt_secret
    lowered = value.strip().lower()
    reason: str | None = None
    if not value:
        reason = "未配置 JWT 密钥"
    elif len(value) < JWT_SECRET_MIN_LENGTH:
        reason = f"JWT 密钥长度不足 {JWT_SECRET_MIN_LENGTH} 个字符"
    elif lowered in INSECURE_JWT_SECRETS:
        reason = "JWT 密钥是公开示例值"
    elif any(marker in lowered for marker in JWT_SECRET_PLACEHOLDER_MARKERS):
        reason = "JWT 密钥看起来是占位符"
    if reason is None:
        return
    raise InsecureConfigError(
        f"{reason}，拒绝启动。请设置 JWT_SECRET 为随机长字符串，"
        "例如：python3 -c \"import secrets; print(secrets.token_urlsafe(48))\""
        "（部署脚本首次安装会自动生成；升级时请保留客户 .env）"
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "sqlite:///./data/huabu.db"
    jwt_secret: str = "dev-secret-change-me-in-production"
    jwt_expire_days: int = 7
    #: 是否允许匿名自助注册。默认关闭：账号由管理员在后台创建或由首个管理员 CLI 建立。
    #: 关闭时 /api/auth/register 明确返回"注册已关闭，请联系管理员开通账号"。
    public_registration_enabled: bool = False
    #: 是否暴露 FastAPI 自带的接口文档与 schema（``/docs``、``/openapi.json``）。
    #: **默认关闭**：这两个路径不需要登录，任何一个能连到服务端的人都能拿到全部路由、
    #: 请求字段与响应字段——等于把攻击面地图和内部字段名一起送出去。开发/联调需要时
    #: 用环境变量 ``API_DOCS_ENABLED=1`` 打开，生产不要开。
    api_docs_enabled: bool = False
    #: 注册是否要求邮箱验证码 + 人机验证（R73）。默认开启；关闭后注册退化为
    #: 纯账号+密码（邮箱/手机号变为可选），仅用于测试或不需要邮箱验证的部署。
    email_verification_enabled: bool = True
    #: 反向代理白名单（逗号分隔的 IP/CIDR）。只有直连对端命中这里时，
    #: 才会采信 X-Forwarded-For 里的客户端地址；默认空 = 完全不采信该头。
    trusted_proxies: str = ""
    cors_origins: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:5174,http://127.0.0.1:5174,app://huabu"
    )

    # 模型供应商（白标开源默认留空，通过环境变量 PROVIDER_BASE_URL 或后台供应商配置指定）
    provider_base_url: str = ""
    provider_api_key: str = ""
    provider_timeout: float = 180.0

    # 第二个供应商（Sapiens / Agnes 协议兼容，通过 AGNES_BASE_URL 或后台供应商配置指定）
    agnes_base_url: str = ""
    agnes_api_key: str = ""

    # 媒体编辑网关推理桥（去背景/SAM/擦除等 gateway 接口的宿主，默认留空；
    # 通过环境变量 LIBLIBAI_BRIDGE_URL 或后台供应商 bridge_url 字段配置）。
    liblibai_bridge_url: str = ""

    # 视频排队：免费通道队列满时最多等待多久（秒）
    video_queue_wait_seconds: int = 720

    # 计费：1 积分 = 多少人民币
    credit_cny: float = 0.01
    # 每日免费额度（Asia/Shanghai 07:00 发放、次日 00:00 失效，不累计）
    free_daily_grant: int = 40

    # ---- 持久队列 / 独立 worker ----
    #: 单个任务的**总截止**（秒）：从入队算起，跨进程重启/重新领取都不重置。
    #: 供应商永远 pending 时也不能无限占用额度。
    job_total_deadline_seconds: int = 3600
    #: 租约时长（秒）：worker 领取后拥有的执行窗口，心跳每 heartbeat 秒续一次
    job_lease_seconds: int = 60
    #: 心跳间隔（秒）：必须显著小于租约，且运行在独立线程里（不跟供应商调用串行）
    job_heartbeat_seconds: int = 15
    #: 异步任务轮询间隔（秒）：两轮轮询之间的退避
    job_poll_interval_seconds: float = 5.0
    #: worker 空队列时的空闲等待（秒）
    job_idle_sleep_seconds: float = 2.0
    #: 回收扫描间隔（秒）：查租约过期/超期任务
    job_recover_interval_seconds: float = 30.0
    #: 同进程并发执行槽位数（每个槽位独立领取+执行）
    job_worker_concurrency: int = 1
    #: 收到 SIGTERM 后等待在飞任务排空的上限（秒），超时由租约回收兜底
    job_drain_seconds: int = 30

    # 产物存储
    asset_dir: str = "./data/assets"


settings = Settings()
