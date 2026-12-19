# 画布 AI 创作平台 · 服务端（含管理后台与主题）
#
# 构建上下文必须是仓库根目录，因为要在同一个镜像里构建 workspace 的管理后台：
#   docker build -f apps/server/Dockerfile -t huabu/server:latest .
#   docker compose up -d --build        # compose 里 context: .
#
# 首次启动是空库：运行时会自动建表（app/schema_init.py），
# 但不会创建任何默认账号、积分、供应商或模型。

# ---------- 阶段一：构建管理后台 ----------
FROM node:22-alpine AS admin-builder

ENV CI=1
WORKDIR /repo


# 先只拷 workspace 清单，让依赖层能命中缓存。
# 根 package.json 的 packageManager 必须与 pnpm-lock.yaml 一致，所以 pnpm 版本从它读，
# 不再用 "装不上就放开 frozen-lockfile" 的兜底——那会让镜像里的依赖和锁文件悄悄分叉。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/admin/package.json ./apps/admin/
# pnpm-workspace.yaml 里的 apps/* 会包含 client，清单缺了它 pnpm 会判定锁文件过期
COPY apps/client/package.json ./apps/client/
COPY packages/shared/package.json ./packages/shared/

RUN PNPM_VERSION="$(node -p "require('./package.json').packageManager.split('@').pop()")" \
 && echo "用 pnpm@${PNPM_VERSION} 安装（与 packageManager 一致）" \
 && npm install --global "pnpm@${PNPM_VERSION}" \
 && pnpm install --frozen-lockfile --filter @huabu/admin...

COPY apps/admin ./apps/admin
COPY packages/shared ./packages/shared
COPY design/contract ./design/contract
# 身份生成脚本是构建期依赖（.dockerignore 里对 scripts/ 开了这个例外）
COPY scripts/build-info.mjs ./scripts/build-info.mjs

# 构建身份（可选）：镜像里没有 .git，revision/dirty 只能由外部显式传入，
# 不传就是「未知」（页面显示"未知"），绝不伪造。
# built_at 例外：它总是有值——不传则取本次构建的 UTC 时刻，不是 null。
# 声明放在依赖安装之后：换 revision 不该让 pnpm install 那层缓存失效。
#   set -euo pipefail
#   revision=$(git rev-parse HEAD)          # 失败即终止，不会带空 revision 继续构建
#   HUABU_REVISION=$revision docker compose build
# dirty 默认不传＝未知；要标必须先判断 git status 的退出码，空输出不等于 clean。
ARG HUABU_REVISION=""
ARG HUABU_BUILT_AT=""
ARG HUABU_DIRTY=""
ENV HUABU_REVISION=$HUABU_REVISION \
    HUABU_BUILT_AT=$HUABU_BUILT_AT \
    HUABU_DIRTY=$HUABU_DIRTY

# 后台构建会把 __BUILD_INFO__ 编进 bundle，并额外产出 dist/build-info.json
RUN pnpm --filter @huabu/admin build

# 服务端身份由**同一个 helper**生成后带到运行层：不另写一套 Python 解析，
# 也刻意不写 version（服务端版本只认 app/version.py 的常量）。
RUN node scripts/build-info.mjs --component server --out build-info.server.json

# ---------- 阶段二：运行服务 ----------
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# 运行时依赖里包含 httpx（供应商/后台接口直接 import），不依赖 dev requirements
# ffmpeg：视频剪辑台（FilmCraft）快捷剪辑的无损截取（-c copy），不需要 libx264
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY apps/server/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY apps/server/app ./app
# 主题不是可选资源：缺了 /api/public/theme 会 500，客户端也拿不到品牌配置
COPY apps/server/theme ./theme

# 管理后台：后端在 /admin 托管，客户无需单独部署前端
COPY --from=admin-builder /repo/apps/admin/dist ./admin_dist

# 冻结的服务端构建身份（revision/built_at/dirty）；app/build_info.py 只读它
COPY --from=admin-builder /repo/build-info.server.json ./build_info.json

# 数据卷：SQLite 库 + 生成产物
RUN mkdir -p /data/assets
VOLUME ["/data"]

ENV DATABASE_URL=sqlite:////data/huabu.db \
    ASSET_DIR=/data/assets \
    HOST=0.0.0.0 \
    PORT=8000

EXPOSE 8000

# 用镜像里已有的 python 探活，省掉 curl 依赖
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import sys,urllib.request as u; sys.exit(0 if u.urlopen('http://127.0.0.1:8000/api/health', timeout=4).status == 200 else 1)"

CMD ["sh", "-c", "exec uvicorn app.main:app --host ${HOST} --port ${PORT}"]
