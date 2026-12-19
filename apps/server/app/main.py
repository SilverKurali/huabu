from contextlib import asynccontextmanager

import logging
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .body_limit import BodySizeLimitMiddleware
from .early_auth import EarlyBearerMiddleware
from .security_headers import SecurityHeadersMiddleware
from .config import settings, validate_runtime_config
from .routers import (
    account,
    admin,
    admin_agent,
    admin_case_review,
    admin_console,
    admin_dashboard,
    admin_free_quota,
    admin_ledger_health,
    admin_tasks,
    admin_mailbox,
    admin_providers,
    agent,
    announcements,
    api_keys,
    app_config,
    auth,
    billing,
    canvas,
    case_submissions,
    cases,
    characters,
    courses,
    events,
    explore,
    export,
    feedback,
    forum,
    generate,
    health,
    library,
    media,
    messages,
    openapi,
    overview,
    plugin_download,
    prompt,
    recycle,
    reports,
    share,
    skills,
    task_history,
    templates,
    theme,
    upload,
    voices,
)
# 管理控制台的两张表（提案/审计）共用 models.Base。必须在 schema_init 之前 import：
# schema_init.REQUIRED_TABLES 是模块级快照，晚注册的表不会进入空库建表与旧库字段校验的清单。
from . import admin_control_models  # noqa: F401
from .schema_init import ensure_schema

log = logging.getLogger("huabu.startup")


@asynccontextmanager
async def lifespan(_: FastAPI):
    # 首次安装是空库：必须先建表，否则下面查 tasks 直接 no such table。
    # ensure_schema 空库建表、旧库自动迁移（复用 app.migrate 的 fail-closed
    # 校验 + 备份 + 原子 DDL），坏库/无关库照样拒绝启动，不会静默改坏数据。
    #
    # **这里绝不碰任务状态。** 以前启动时会把所有 pending/running 判死并退款，
    # 于是多开一个 Web 进程就会误伤正在跑的活任务，把已付积分排队的任务连退款
    # 一起做掉。现在的分工是：
    #   - Web：只建库/校验 schema，只负责入队；
    #   - worker（``python -m app.queue_worker``）：领取、心跳、租约回收。
    # API 重启因此对在跑的任务完全无感。
    # 启动硬校验：JWT 密钥是公开默认值/占位符/不足 32 字符 → 拒绝启动。
    # 放在运行入口（而不是 Settings 构造期），显式迁移/离线 CLI 不该被它误伤；
    # 报错只给通用原因，绝不回显密钥值。
    validate_runtime_config(settings.jwt_secret)
    ensure_schema()
    yield


def docs_paths(enabled: bool) -> dict[str, str | None]:
    """``/docs``、``/redoc``、``/openapi.json`` 的开关。

    单独抽成函数是为了让测试能同时验证"开"和"关"两种形态：``app`` 在 import 期
    就固定了这三个值，测试没法事后改。**默认关**的理由写在 ``config.api_docs_enabled``。
    """
    if enabled:
        return {"docs_url": "/docs", "redoc_url": "/redoc", "openapi_url": "/openapi.json"}
    return {"docs_url": None, "redoc_url": None, "openapi_url": None}


app = FastAPI(
    title="huabu server",
    version=health.VERSION,
    lifespan=lifespan,
    **docs_paths(settings.api_docs_enabled),
)

# 顺序：**先加**体积上限、**后加** CORS，让 CORS 成为最外层——
# 这样 413 也能带上跨域头，客户端（app://huabu）才读得到"文件太大"的具体原因。
# 体积上限必须包在 multipart 解析之前，否则 Starlette 会先把整个 body 收完。
app.add_middleware(BodySizeLimitMiddleware)
# 上传路径在**解析 multipart 之前**先验 Bearer：FastAPI 会先吃完整个 body
# 才轮到 Depends(get_current_user)，不提前挡就没登录也能让服务端收 512MB。
app.add_middleware(EarlyBearerMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.cors_origins.split(",") if o.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # 默认 CORS 只放行"简单响应头"，跨源时 JS 读不到自定义头。
    # 导出的两个计数头不曝出来，客户端就只能显示"跳过 0 项"，
    # 与压缩包里的「_导出说明.txt」自相矛盾。
    expose_headers=["X-Exported-Count", "X-Skipped-Count"],
)

# 最后加 = 最外层：连 413、429 这些由内层中间件直接生成的响应也要带安全头。
# 后台路径额外补防点击劫持与防 Referer 泄漏的三件头（理由见 security_headers.py）。
app.add_middleware(SecurityHeadersMiddleware)


@app.exception_handler(RequestValidationError)
async def request_validation_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    """422 校验失败：**只**回 loc / msg / type，绝不回显请求值。

    为什么要自己接管：FastAPI 默认处理器把 pydantic 的 error 原样塞进
    ``detail``，其中 ``input`` 就是客户端提交的**原始值**——密码太短、太长、
    类型不对时会把明文密码抄回响应体（也会进日志、埋点、工单截图）。
    这里保留 422 与 ``loc/msg/type``（客户端不用改解析），丢掉
    ``input``/``ctx``/``url``，并且不附加原始 body。
    """
    sanitized = [
        {
            "loc": list(err.get("loc", [])),
            "msg": err.get("msg", ""),
            "type": err.get("type", "value_error"),
        }
        for err in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": sanitized})


@app.exception_handler(HTTPException)
async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
    if isinstance(exc.detail, dict):
        # 保留 headers（例如 429 的 Retry-After）：自定义 handler 重建响应时不能丢
        return JSONResponse(
            status_code=exc.status_code, content=exc.detail, headers=exc.headers
        )
    return JSONResponse(
        status_code=exc.status_code, content={"code": "error", "message": str(exc.detail)}
    )


app.include_router(health.router)
app.include_router(auth.router)
app.include_router(account.router)
app.include_router(account.avatars_router)
# 创作者插件（本机 CLI+MCP）的用户级凭据：签发/轮转/列举/吊销，只收 JWT。
# 鉴权那半边在 deps.get_current_user 的 key 分支（见 app/api_key_auth.py）。
app.include_router(api_keys.router)
app.include_router(theme.router)
app.include_router(canvas.router)
app.include_router(generate.router)
# 任务中心历史列表：``GET /api/tasks``。与 ``GET /api/tasks/{task_id}`` 路径不冲突，
# 但**故意**是独立 router —— 列表永远只查本人，不复用旧端点的管理员例外。
app.include_router(task_history.router)
app.include_router(admin.router)
app.include_router(admin_console.router)
# 工作台首页的决策级聚合（KPI 对比 / 趋势 / 漏斗 / 待办 / 排行）；旧 /api/admin/overview 原样保留。
app.include_router(admin_dashboard.router)
app.include_router(admin_free_quota.router)
# 账本体检（异常巡检）与任务日志契约端点：与 admin_console 的老端点并存，老端点不动。
app.include_router(admin_ledger_health.router)
app.include_router(admin_tasks.router)
app.include_router(admin_agent.router)
app.include_router(admin_case_review.router)
app.include_router(admin_providers.router)
app.include_router(admin_mailbox.router)
app.include_router(billing.router)
app.include_router(app_config.router)
app.include_router(upload.router)
app.include_router(voices.router)
app.include_router(library.router)
# R97+：对外 API 下线（业主确认暂不让外界调用；钥匙管理入口已从客户端移除）。
# 恢复方式：取消下一行注释即可，openapi.py 与其测试原样保留。
# app.include_router(openapi.router)
app.include_router(overview.router)
app.include_router(prompt.router)
app.include_router(media.router)
app.include_router(recycle.router)
app.include_router(reports.router)
app.include_router(feedback.router)
app.include_router(announcements.router)
app.include_router(messages.router)
app.include_router(forum.router)
app.include_router(forum.forum_images_router)
app.include_router(share.router)
app.include_router(skills.router)
app.include_router(cases.router)
app.include_router(case_submissions.router)
app.include_router(characters.router)
app.include_router(courses.router)
app.include_router(events.router)
app.include_router(explore.router)
app.include_router(templates.router)
app.include_router(export.router)
app.include_router(agent.router)
# 创作者插件下载（公开，不带鉴权；理由见 routers/plugin_download.py 顶部）
app.include_router(plugin_download.router)


# ---------- 管理后台静态托管 ----------
# 打包后 admin 的构建产物会被拷到 server 的 admin_dist/ 下，
# 客户装完服务端直接访问 http://<host>:8000/admin 就能用管理后台，无需单独部署前端。

#: 显式指定托管目录（本机隔离预览用它指向**本次**构建的 apps/admin/dist）。
#: 设了就必须存在：不能悄悄回退到历史构建，那正是"看到旧后台"的成因。
ADMIN_DIST_ENV = "HUABU_ADMIN_DIST"
_ADMIN_OVERRIDE = os.environ.get(ADMIN_DIST_ENV, "").strip()
_ADMIN_DIR = (
    Path(_ADMIN_OVERRIDE).expanduser().resolve()
    if _ADMIN_OVERRIDE
    else Path(__file__).resolve().parent.parent / "admin_dist"
)


def admin_dist_dir() -> Path:
    return _ADMIN_DIR


def mount_admin(target: FastAPI, admin_dir: Path | None = None) -> bool:
    """把管理后台挂到 ``/admin``；没有构建产物时不动路由，返回 False。

    单独抽成函数是为了让测试能拿临时目录验证 SPA 兜底，
    而不是依赖仓库里是否有构建产物（干净 checkout 里不一定有 dist）。
    """
    directory = admin_dir if admin_dir is not None else admin_dist_dir()
    # 解析成绝对路径：后面判断"候选文件是否还在这个目录里"必须以它为准
    base = directory.resolve()
    index = base / "index.html"
    if not index.is_file():
        log.info("未找到管理后台构建产物（%s），跳过 /admin 托管", directory)
        return False

    assets = base / "assets"
    if assets.is_dir():
        target.mount("/admin/assets", StaticFiles(directory=assets), name="admin-assets")

    @target.get("/admin", include_in_schema=False)
    @target.get("/admin/{path:path}", include_in_schema=False)
    async def admin_spa(path: str = "") -> FileResponse:
        """SPA 兜底：/admin 下任何未匹配路径都返回 index.html，交给前端路由。

        路径参数来自 URL，可能被 %2e%2e 之类的编码带出构建目录，
        所以先把候选路径解析掉再确认它仍在 base 之内（含符号链接跟随），
        越界一律 404，绝不把目录外的文件当静态资源发出去。
        """
        if path:
            candidate = (base / path).resolve()
            if candidate.is_file() and (candidate == base or base in candidate.parents):
                return FileResponse(candidate)
            if not candidate.is_relative_to(base):
                raise HTTPException(status_code=404, detail={"code": "not_found", "message": "文件不存在"})
        return FileResponse(index)

    return True


if not mount_admin(app) and _ADMIN_OVERRIDE:
    # 指定了目录却没有构建产物：直接失败。静默跳过会让 /admin 落回 SPA 兜底之前的
    # 旧行为，使用者以为自己在看新后台。
    raise RuntimeError(
        f"{ADMIN_DIST_ENV} 指向的目录没有 index.html：{_ADMIN_DIR}；拒绝启动（不回退历史构建）"
    )
