# 画布（huabu）· 节点式 AI 创作平台

[![CI](https://github.com/SilverKurali/huabu/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/SilverKurali/huabu/actions/workflows/ci.yml)

面向 **AI 短剧 / 漫剧 / 小电影创作** 的节点式 AI 内容生产平台，支持**白标与私有化部署**。用户在无限画布上编排文本、图片、音频、视频、转文字、剧本、角色卡与导演台等节点，串成多模态生成流水线；运营方在自有服务器上集中管理供应商、多 Key 池、模型定价、双钱包积分、案例审核与社区治理。客户端不持有供应商 Key，不参与积分结算。

---

## 核心特性

- **无限画布与多模态流水线**：基于 React Flow 12，支持单发 / 批量运行、失败与下游重跑、分镜创作、分镜成片、自动布局、撤销重做、大纲分组与对话式 `AgentPanel` 侧栏。完整 `NodeKind` 共 9 种，画布 Dock 按 **2 个分组提供 8 种可创建节点**：
  - **基础创作（5 种）**：文本（`text`）、图片（`image`）、音频（`audio`）、视频（`video`）、转文字（`transcribe`）
  - **短剧与导演（3 种）**：剧本（`script`，借 `text` 模型通道）、角色卡（`character`，借 `image` 通道生成定妆照并管理设定/参考图/音色）、导演台（`director`，借 `text` 通道并提供画布体检与批量归一）
  - 另内置 `edit` 媒体编辑通道品类（通过媒体编辑能力与模型目录承载）
- **中文化 WASM 工作台与 3D 导演台**：内嵌固定上游版本、SHA-256 校验与简体中文派生构建的图像编辑台 **PhotoCraft (`v0.17.0`)** 和视频剪辑台 **FilmCraft (`v0.14.0`)**（iframe 宿主 + 桥接 RPC，本地编辑不扣模型积分，导出直接回存素材库）；内置基于 **Three.js `0.184`** 的 **3D 导演台**（`apps/client/src/studios/director3d/`），支持 3D 场景机位、模型导入导出与画布联动。
- **创作与内容闭环**：覆盖案例发布 → 运营审核 → 案例库一键插入工作流、模板复用、角色卡、素材库、技能、课程、广场/分享、站内公告与私信、论坛与反馈闭环。
- **双套 100% 活跃路由覆盖 CLI 与 MCP**：零第三方依赖（仅需 Node ≥ 22），合计覆盖服务端 **224 / 224（100%）** 条活跃挂载路由（不含 R98 已下线未挂载的 4 条 `openapi.py` 路由）：
  - 管理员专用 `huabu-admin`（`--scope admin`）：**90 个 MCP 工具**，覆盖 **84 / 84（100%）** 后台活跃路由
  - 创作者单文件 `huabu-plugin.mjs`：**144 个工具**，覆盖 **140 / 140（100%）** 用户/创作者/公开活跃路由，物理隔离且 `admin`/`coverage` 零泄漏
- **白标深浅双主题设计系统**：以 [`design/contract/DESIGN.md`](design/contract/DESIGN.md) 与 [`design/contract/tokens.css`](design/contract/tokens.css) 为唯一事实源，默认石墨中性表面 + 单一品牌青 `#04caf6`（不做渐变、玻璃拟态与装饰性发光）；客户端与 antd 5 后台共享 `packages/shared/src/theme.ts` 与 `apps/server/theme/default.json`，白标切换浅色底面时自动派生 `--brand-ink` 保障可读性（对比度 ≥ 4.5:1）。
- **SQLite / PostgreSQL 16 双库兼容与自动迁移**：持久化 SQL 任务队列（无 Redis 依赖），支持 SQLite 与 PostgreSQL 16 双后端空库按依赖序自动建表与旧库 fail-closed 单事务原子迁移（SQLite 自动 WAL 安全备份，PG 升级前配合 `pg_dump`）。
- **Rust PyO3 热点加速**：[`apps/server/rust/`](apps/server/rust/RUST-PORT.md) 包含 4 个通过 `rust-anything gate` 行为验收的独立 PyO3 crate——**2 个已接入运行路径**（`model-limits-rs` 240KB 输入 token 估算 37.05ms → 1.08ms / ~34×、`document-formats-rs` 5.8MB UTF-8 解码 55.02ms → 19.15ms），**2 个已验证待命**（`clip-plan-srt-rs`、`storyboard-split-rs`），支持 `RUST_ANYTHING_MODE=old` 一键回退。
- **20 页 7 分组运营管理后台**（`apps/admin/src/App.tsx`，Vite + React 18 + antd 5）：

| 导航分组 | 页面（共 20 页） |
|---|---|
| **运营总览（1）** | 工作台 |
| **通道与计费（3）** | 通道 / 密钥、模型 / 定价、免费额度 |
| **用户与账务（4）** | 用户 / 钱包、人工充值、积分账本、账本体检 |
| **监控与排错（2）** | 任务日志、用量统计 |
| **内容与沟通（6）** | 案例审核、举报、意见反馈、站内公告、站内私信、论坛 |
| **智能运维（2）** | 管理 Agent（提案 → 人工确认）、Agent 操作记录 |
| **系统与客户端（2）** | 发件邮箱、公告与开关 |

---

## 仓库结构

```text
apps/
  client/                    Electron 桌面 / Web 客户端（Vite + React 19 + React Flow 12 + Zustand + Three.js）
  server/                    FastAPI 后端（SQL 持久队列 + 独立 queue_worker + Dockerfile + 托管 /admin）
    rust/                    4 个 PyO3 加速 crate（2 已接入 + 2 待命）与 RUST-PORT.md
  admin/                     运营管理后台（Vite + React 18 + antd 5，7 分组 20 页）
packages/
  shared/                    前后端共享类型（NodeKind）、主题令牌与节点通道映射
tools/
  huabu-cli/                 管理员 / 运维 CLI 与 MCP（--scope admin 暴露 90 工具）
  creator-plugin/            创作者单文件 CLI & MCP 插件源码与构建器（huabu-plugin.mjs，144 工具）
design/
  contract/                  设计合约 DESIGN.md 与 tokens.css（唯一设计事实源）
integrations/
  studios/                   PhotoCraft / FilmCraft 固定版本拉取、SHA-256 校验、中文补丁与桥接构建
deploy/                      裸机安装（install.sh）、卸载、交付校验脚本与客户部署手册
scripts/                     根门禁编排（lint / test）、样式合约守卫、隔离预览等
docs/                        CLI/MCP 手册（mcp-and-cli.md）、上线前置（preflight.md）与工程决策（decisions.md）
.github/
  workflows/ci.yml           GitHub Actions 4 作业 CI 工作流
  workflows/desktop-release.yml  Windows x64 / Linux amd64 / macOS arm64 三端桌面构建与发布工作流
LICENSE                      源代码可用商业与双向贡献许可协议（双语全文）
THIRD_PARTY_NOTICES.md       第三方开源组件、字体、技能模板与 3D 独立资产归属声明
SECURITY.md / CONTRIBUTING.md / CODE_OF_CONDUCT.md  安全上报、贡献指南与社区行为准则
docker-compose.yml           容器化部署编排（API + worker 双服务，默认仅绑 127.0.0.1）
.env.example                 服务端环境变量模板
```

---

## 快速开始

环境要求：Node ≥ 22、`pnpm`（`12.11.2`）、Python 3.11+（推荐 3.12）。

### 方式一：本地全栈开发（4 个进程缺一不可）

首次安装前端依赖与 Python 虚拟环境：

```bash
pnpm install
cd apps/server && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

在 4 个终端分别启动以下进程：

```bash
# 1. 后端 API（:8000）
cd apps/server && .venv/bin/uvicorn app.main:app --reload --port 8000

# 2. 队列 worker（必起！不启动它，所有生成任务会永远停在「排队中」）
cd apps/server && .venv/bin/python -m app.queue_worker

# 3. 客户端（:5173）
pnpm --filter @huabu/client dev

# 4. 管理后台（:5174）
pnpm --filter @huabu/admin dev
```

开发注意：

- **必须同时启动 `queue_worker`**：API 只负责鉴权、预扣与入队，不执行供应商长调用；改后端代码需重启 `uvicorn`（Vite 侧支持 HMR）。
- 根目录 `pnpm dev` 只并行启动前端包（client + admin），不包含 Python API 与 `queue_worker`。
- 首次启动只为空库建表，不创建默认管理员、模型或积分；首个管理员按 [`deploy/README.md`](deploy/README.md) 使用 `python -m app.create_admin --account admin` 创建。
- 客户端默认请求 `http://localhost:8000`；可通过环境变量 `VITE_API_BASE` 覆盖，或在客户端登录后于 **「个人中心 → 偏好设置 → 服务器地址」** 中维护。

### 方式二：本机离线隔离预览（合成数据 + 离线 mock，不读真实 `.env`）

在不碰真实业务库、不调用真实供应商的前提下，运行当前工作树最新构建的管理后台与客户端：

```bash
# 1) 构建当前 @huabu/admin 并托管 API + 管理后台（http://127.0.0.1:8016/admin）
pnpm preview:admin api --demo --data-dir /tmp/huabu-demo

# 2) 离线 mock worker（必须与上面共用同一 --data-dir）
pnpm preview:admin worker --demo --data-dir /tmp/huabu-demo

# 3) 查看本机演示账号与密码（只在终端打印，不写日志）
pnpm preview:admin credentials --demo --data-dir /tmp/huabu-demo

# 4) 客户端（必须用 exec vite 传参，并通过 VITE_API_BASE 指向隔离预览 API）
VITE_API_BASE=http://127.0.0.1:8016 pnpm --filter @huabu/client exec vite --host 127.0.0.1 --port 5187 --strictPort
```

隔离预览规则与边界：

- `--demo` 与 `--data-dir` 均为必填；数据目录必须是空目录或本工具初始化过（含 `demo-state.json`）的目录，拒绝覆盖已有无关目录与符号链接。
- 服务与客户端仅允许监听本机回环地址（`127.0.0.1` / `localhost` / `::1`）；`pnpm … dev -- --port` 会被 pnpm 吞掉参数，必须使用 `exec vite`。
- 子进程使用白名单环境并在切换到数据目录后才 import `app`，不会读到 `apps/server/.env`，且进程内禁用出站网络，仅允许 `offline-mock`。
- 客户端服务器地址可在启动前通过 `VITE_API_BASE` 覆盖，或在登录后进入 **「个人中心 → 偏好设置 → 服务器地址」** 维护；重启不重置预览数据，需重置请更换空目录。

---

## 双套 CLI 与 MCP（100% 活跃路由覆盖）

两套工具均零第三方依赖（仅需 Node ≥ 22），按凭据与代码物理隔离，合计覆盖服务端 **224 / 224（100%）** 条活跃挂载路由（验证命令：`node tools/huabu-cli/huabu.mjs coverage --stable`）。完整命令、退出码与安全红线见 [`docs/mcp-and-cli.md`](docs/mcp-and-cli.md)。

| 维度 | 管理员 / 运维（`tools/huabu-cli/`） | 创作者插件（`tools/creator-plugin/`） |
|---|---|---|
| **分发形态** | 仓库源码直跑 | 单文件 `huabu-plugin.mjs`（约 123 KB），唯一分发入口 `GET /download/huabu-plugin.mjs` |
| **鉴权凭据** | 管理员 JWT（`~/.config/huabu/token.json` / `HUABU_TOKEN`） | 创作者 API Key `hb_...`（客户端「个人中心 → Agent 接入」签发；`~/.huabu/plugin-key.json` / `HUABU_KEY`） |
| **路由覆盖** | **84 / 84（100%）** 后台活跃路由 | **140 / 140（100%）** 用户 / 创作者 / 公开活跃路由 |
| **MCP 工具数** | `--scope admin` 下 **90** 工具（`huabu-admin`） | **144** 工具（`huabu-plugin`），构建期物理裁剪且 `admin`/`coverage` 零命中 |
| **写操作护栏** | 全部写接口 `danger: true`（CLI 须 `--yes`，MCP 须 `"yes": true`） | 扣费/删除/改密/公开发布强制确认，绝不读取管理员 token |

**管理员 MCP 最小配置（`--scope admin`，推荐）**：

```json
{
  "mcpServers": {
    "huabu-admin": {
      "command": "node",
      "args": ["/abs/path/to/huabu/tools/huabu-cli/mcp.mjs", "--scope", "admin"],
      "env": {
        "HUABU_BASE_URL": "http://127.0.0.1:8000"
      }
    }
  }
}
```

**创作者单文件插件 MCP 最小配置**（详见 [`tools/creator-plugin/README.md`](tools/creator-plugin/README.md)）：

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/abs/path/to/huabu-plugin.mjs", "mcp"],
      "env": {
        "HUABU_BASE_URL": "http://127.0.0.1:8000",
        "HUABU_KEY": "hb_xxxxxxxxxxxx"
      }
    }
  }
}
```

---

## 生产部署与数据库迁移

支持**裸机 systemd** 与 **Docker Compose** 两种生产形态，均同时运行 **API** 与 **`queue_worker`** 双进程；完整操作、反向代理、备份与排错见 [`deploy/README.md`](deploy/README.md)。

```bash
# 方式 A：裸机一键安装（不依赖 Docker，自动注册 huabu + huabu-worker 双 systemd 服务）
sudo ./deploy/install.sh

# 方式 B：Docker Compose
cp .env.example .env    # 必须设置随机 JWT_SECRET（>= 32 字符，缺失或占位将拒绝启动）
docker compose up -d --build                        # 默认仅绑定 127.0.0.1:8000（前置 Nginx 反代推荐）
HOST_BIND=0.0.0.0 docker compose up -d --build      # 对外直连时必须显式指定 HOST_BIND（可选 HOST_PORT）
```

> **安全默认**：`docker-compose.yml` 端口映射默认 `${HOST_BIND:-127.0.0.1}:${HOST_PORT:-8000}:8000`，避免在开发/验收机上意外暴露端口；`.env` 缺失或 `JWT_SECRET` 为占位/过短时服务端拒绝启动，绝不退化为默认管理员或弱口令。

### 数据库支持与增量迁移（SQLite / PostgreSQL 16）

- **双后端兼容**：`apps/server/app/migrate.py` 与启动引导 `schema_init.py` 支持 **SQLite** 与 **PostgreSQL 16**（未验证后端 fail-closed 拒绝）。
- **空库与旧库**：空库启动自动建表（PG 按外键依赖序建表）；旧库启动支持自动增量迁移，也可先用 `python -m app.migrate --database-url <URL> --dry-run` 人工核对计划后再执行（裸机谨慎升级可用 `sudo ./deploy/install.sh --migrate`）。
- **备份与回滚边界**：
  - **SQLite**：执行 DDL 前通过 WAL 安全 backup API 在同目录自动生成 `.bak-<UTC时间戳>` 备份并做完整性与行数校验，全部 DDL 在单事务内原子执行。
  - **PostgreSQL**：**不生成本地备份文件**（整轮 DDL 在单条事务内执行，失败即整体回滚），生产升级前**必须先执行 `pg_dump`**；PG 多进程并发迁移尚未压测，升级请先停 worker 与 API 再迁移。

<details>
<summary>展开：隔离 Docker Compose 验收脚本（不碰真实部署、数据卷与仓库 <code>.env</code>）</summary>

隔离验收有两个独立要点：① 整个生命周期（`up` / `ps` / `down -v`）必须复用同一套环境变量；② Compose 必须在独立临时目录中解析，使 `env_file: .env` 不指向仓库真实 `.env`。需要可用的 Docker daemon 与 [Compose ≥ 2.24](https://docs.docker.com/reference/compose-file/services/#required)（插值规则见 [Docker Variable Interpolation](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)）。

```bash
# 从仓库根目录运行；任一步失败会保留环境供排查，不进入清理步骤
(
  set -euo pipefail
  HUABU_STEP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/huabu-step-test.XXXXXX")
  HUABU_STEP_PROJECT="huabu-step-test-$(date +%s)-$$"
  export HUABU_STEP_IMAGE="${HUABU_STEP_PROJECT}/server:step-test"
  export HUABU_CONTAINER_PREFIX="$HUABU_STEP_PROJECT"
  export HUABU_DATA_VOLUME="${HUABU_STEP_PROJECT}-data"
  export HOST_BIND=127.0.0.1 HOST_PORT=18016
  export DATABASE_URL=sqlite:////data/huabu.db
  export JWT_SECRET="$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"

  # 精确替换 context，JSON 引号兼容路径中的空格/中文/特殊字符
  python3 - "$PWD" "$HUABU_STEP_DIR" "$HUABU_STEP_IMAGE" <<'PY'
from pathlib import Path
import json, sys
repo, target = map(Path, sys.argv[1:3])
image = sys.argv[3]
text = (repo / 'docker-compose.yml').read_text()
needle = '      context: .\n'
assert text.count(needle) == 1
text = text.replace(needle, '      context: ' + json.dumps(str(repo), ensure_ascii=False) + '\n')
image_line = '    image: huabu/server:latest\n'
assert text.count(image_line) == 2
text = text.replace(image_line, '    image: ' + image + '\n    pull_policy: never\n')
(target / 'docker-compose.yml').write_text(text)
(target / 'empty.env').write_text('')
PY
  compose() {
    docker compose --project-directory "$HUABU_STEP_DIR" \
      --env-file "$HUABU_STEP_DIR/empty.env" -f "$HUABU_STEP_DIR/docker-compose.yml" \
      -p "$HUABU_STEP_PROJECT" "$@"
  }
  compose up --build --wait --wait-timeout 150
  compose ps   # server running/healthy；worker running（无 HTTP 健康探针）

  # 核对本次创建的卷及容器归属；任何不符立即失败，不进入删除步骤
  test "$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$HUABU_DATA_VOLUME")" = "$HUABU_STEP_PROJECT"
  for service in server worker; do
    test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "${HUABU_CONTAINER_PREFIX}-${service}")" = "$HUABU_STEP_PROJECT"
  done
  compose down -v
  docker image rm -- "$HUABU_STEP_IMAGE"  # 只移除本次唯一标签，不改 huabu/server:latest
  rm -r -- "$HUABU_STEP_DIR"
)
```

</details>

---

## 桌面端发行版与双源块级增量更新

### 三端官方发行版（GitHub Releases）

桌面端由 [`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml) 在推送 `v*` 标签或手动触发 `workflow_dispatch` 时自动在三端原生 runner 上构建，内置中文化 PhotoCraft / FilmCraft WASM 工作台，并附 `SHA256SUMS.txt` 校验清单：

| 平台 | 架构 | 发行产物 | 块级增量元数据 |
|---|---|---|---|
| **Windows** | `x64` (`amd64`) | NSIS 安装包 `huabu-<版本>-win-x64.exe` + 免安装便携版 `huabu-<版本>-win-portable-x64.exe` | `latest.yml` + `.exe.blockmap` |
| **Linux** | `amd64` (`x86_64`) | `huabu-<版本>-linux-x86_64.AppImage` | `latest-linux.yml`（AppImage 内置 blockmap） |
| **macOS** | Apple Silicon (`arm64`, M1–M5) | `huabu-<版本>-darwin-arm64.dmg` + `huabu-<版本>-darwin-arm64.zip`（仅 arm64） | `latest-mac.yml` + `.dmg.blockmap` / `.zip.blockmap` |

### 双源块级增量自动更新（`electron-updater` + `.blockmap`）

桌面端在 **「个人中心 → 概览 → 应用更新」** 内置基于 `electron-updater` 的块级差分更新引擎（`apps/client/electron/updater.cjs`），仅拉取差异数据块而非整包重下，支持三种更新源模式：

1. **`auto`（默认）**：自动读取当前连接服务器的 `GET /api/app-config` 中 `desktop_update_url` 字段；服务器已配置企业静态源时优先使用企业源，留空则自动回退到 GitHub Releases（`SilverKurali/huabu`）。
2. **`enterprise`（企业云端静态源）**：站点管理员在管理后台 **「系统与客户端 → 公告与开关 → 桌面端增量更新源（`desktop_update_url`）」** 填入静态文件服务器 / 对象存储 CDN 的基础 URL（托管对应平台的 `latest*.yml`、`.blockmap` 与安装包，须支持 HTTPS 与 HTTP `Range` 请求），保存后客户端下次拉取配置即自动生效，**无需重启服务端**；客户端也可在本地显式覆盖。出于安全约束，仅允许 `https://` 或本机回环 `http://` 地址。
3. **`github`（GitHub Releases）**：直接对接 GitHub Releases（私有仓库可选填只读访问令牌，凭据仅存于本机配置文件，绝不落日志或回显给渲染层）。

> **未签名与 macOS 降级边界（如实标注）**：
> - 当前默认构建未配置 Windows Authenticode / Apple Developer ID 代码签名证书（`CSC_IDENTITY_AUTO_DISCOVERY=false`）。首次运行 Windows 安装包时 SmartScreen 可能提示未知发布者（点击「更多信息 → 仍要运行」）；macOS 首次运行需在「系统设置 → 隐私与安全性」放行或执行 `xattr -dr com.apple.quarantine /Applications/画布.app`。
> - **未签名 macOS 增量更新优雅降级**：macOS 下 Squirrel.Mac 会拒绝未签名应用原地替换；客户端更新引擎已自动捕获签名校验错误并**优雅降级为 `manual-download` 模式**（引导用户在浏览器打开新版安装包手动覆盖安装），配置 Apple Developer ID 签名与公证后即可恢复全自动原地更新。
> - 云端工作流已在真实 Windows / Linux / macOS runner 校验打包、Electron 单测、`app.asar` 内置工作台与 `app-update.yml` / `latest*.yml` / `.blockmap` 产物；Windows / macOS 实体机 GUI 首次安装与端到端在线更新尚未真机实测。

### 本地手动打包

根目录 `pnpm build` 只构建 client 与 admin 两个 Web 前端，不产出桌面安装包；如需本地构建 Electron 安装包，请显式执行：

```bash
# 国内网络建议先配置镜像加速
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/

cd apps/client
pnpm build                                             # 先校验内置工作台资源、打包更新引擎并构建前端 dist

# Windows x64（Linux 下跨平台打包需 wine；产出 NSIS 安装包、便携版与 .blockmap）
pnpm exec electron-builder --win nsis portable --x64 --publish never

# macOS Apple Silicon（建议在 macOS arm64 上构建与签名）
pnpm exec electron-builder --mac dmg zip --arm64 --publish never

# Linux amd64（AppImage）
pnpm exec electron-builder --linux AppImage --x64 --publish never
```

产物输出到 `apps/client/release/`，命名规则为 `huabu-<版本>-<平台>-<架构>.<扩展名>`（Windows 便携版为 `huabu-<版本>-win-portable-x64.exe`）。打包前会自动校验固定版本的 PhotoCraft / FilmCraft WASM 资源；离线取包与校验见 [`integrations/studios/README.md`](integrations/studios/README.md)。桌面应用使用 `app://huabu` 来源，服务端若自定义 `CORS_ORIGINS` 须保留该来源。

---

## 核心概念

| 概念 | 说明 |
|---|---|
| **供应商** | 模型服务来源（火山方舟、阿里云百炼、OpenAI、Anthropic、MiniMax、LiblibAI 等），单个供应商下可配置多把 Key 自动轮换，失败自动冷却 |
| **调用协议** | 服务端 `apps/server/app/providers/base.py` 维护的 8 种协议适配器：`Chat Completions`、`Anthropic Messages`、`Responses`、`Volcengine`、`DashScope`、`MiniMax`、`Sapiens`、`LiblibAI` |
| **模型** | 从供应商拉取并在后台上架的具体模型，带品类（文本 / 图片 / 视频 / 音频 / 转文字 / 媒体编辑）、价格/倍率与参考图能力；`script` / `director` 复用 `text` 通道，`character` 复用 `image` 通道 |
| **双钱包积分** | 付费与免费两个独立钱包。免费额度默认每日 07:00 发放 40、午夜失效（07:00 前关闸）；免费额度不足时支持半价免费兜底扣付费钱包（双端同式）。付费文本预扣后按冻结价格和实际用量结算（可形成欠款，充值优先抵债）；其余付费模型按后台固定积分计费，积分汇率由服务端配置 |

配置路径：管理员在后台 **「通道 / 密钥」** 填写供应商与 Key 并点击测试连通 → 在 **「模型 / 定价」** 从供应商导入并勾选上架 → 客户端对应节点即可选用。

---

## 质量门禁与云端 CI

### 本地提交前基线（4 条命令逐个退出码 0）

```bash
pnpm typecheck                                           # client / admin / shared TypeScript 类型检查
pnpm lint                                                # scripts/lint-workspace.mjs（零依赖 AST 规则检查，见下方边界）
pnpm test                                                # scripts/run-tests.mjs（前端/共享测试 + 服务端全量 pytest）
pnpm build                                               # 构建 client + admin 两个 Web 前端产物
```

常用拆分与专项门禁：

```bash
pnpm test:web                                            # 仅前端 / 共享测试
pnpm test:server                                         # 仅服务端全量 pytest
node scripts/run-tests.mjs --server-scope=core           # 服务端核心回归子集（本地快跑，不替代全量）
pnpm --filter @huabu/client exec vitest run --maxWorkers=2  # 单跑客户端（限制 worker 数避免 jsdom 峰值内存过高）
pnpm --filter @huabu/client test:electron                # Electron 壳层单测
node scripts/check-client-styles.mjs && node --test scripts/check-client-styles.test.mjs  # 设计令牌与样式合约守卫
node tools/huabu-cli/huabu.mjs coverage --stable         # 双套 CLI/MCP 100% 活跃路由覆盖门禁
pnpm --filter @huabu/client studios:verify               # PhotoCraft / FilmCraft 固定版本与桥接一致性校验
bash deploy/verify-package.sh                            # 临时生产包首次启动、主题、/admin 与重启幂等校验
bash deploy/tests/test_worker_deployment.sh              # 安装 / 升级 / 迁移 / 卸载脚本沙箱测试
```

> **`pnpm lint` 的真实边界**：本仓库未安装 ESLint / Prettier / Ruff，`pnpm lint`（`scripts/lint-workspace.mjs`）是一个**零新增依赖的一方源码 AST 规则检查器**（基于 TypeScript 编译器 API 与 Python 标准库 `ast`），扫描 `debugger`、焦点/跳过测试、裸 `@ts-` 压制注释、空 `catch`、应用源码 `console.log/debug`、Python 裸 `except:` 与 `breakpoint()/pdb`，每次运行先通过故意违规样例自检（自检失败退出码 3）。它**不做**代码风格、命名、导入顺序或圈复杂度检查，完整 ESLint / Ruff 工具链尚未引入。

### GitHub Actions 云端 CI（4 个并行作业）

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 `master` 与 `rust/port` 的 `push` / `pull_request` 上自动触发，并支持 `workflow_dispatch`（勾选 `full_pg_suite` 时在 PostgreSQL 16 上跑服务端全量 pytest）：

1. **`static-and-cli`**：`pnpm typecheck`、`pnpm lint`、设计系统样式守卫与变异测试、`build-info` 与 studios 桥接同步校验、CLI 与创作者插件单测、`huabu-plugin.mjs` SHA-256 同步校验、双套 MCP 100% 活跃路由覆盖断言。
2. **`web-build-and-test`**：`@huabu/shared` 单测、`@huabu/admin` 与 `@huabu/client` Web 构建、admin / client Vitest 套件及 Electron 单测。
3. **`server-sqlite`**：安装 FFmpeg 后运行服务端全量 SQLite pytest。
4. **`server-postgres`**：在 PostgreSQL 16 服务容器上运行旧库增量迁移集成测试（`tests/test_migrate_pg.py`）及钱包、账本、结算、队列、取消、并发、案例审核等 12 个核心高危套件（手动触发可切换全量）。

---

## 当前上线前置边界

工程门禁全绿不等于商业化上线就绪。正式商业运营前，仍需站点运营方完成 [`docs/preflight.md`](docs/preflight.md) 中登记的 **5 项上线前置条件（F1–F5）**：

- **F1 模型供应商**：接入真实主备供应商 Key，核对报价与并发限额，并完成真实调用与故障切换实测
- **F2 成本核算**：依据真实上游账单核算单次生成 / 单用户成本与毛利
- **F3 合规与内容审核**：接入提示词与产物内容审核，补齐备案主体、内容标识及隐私 / 用户协议
- **F4 冷启动验证**：准备原创成套场景并完成真实种子用户反馈闭环
- **F5 在线支付**：当前 `apps/server/app/routers/billing.py` 为人工充值审核流程；商业化上线须接入在线订单、回调、幂等退款与沙箱对账

工程侧未实测项同样如实标注：Windows / macOS 桌面安装包真机验收、真实生产规模库副本迁移回滚演练、PostgreSQL 多进程并发迁移压测、以及多进程 `uvicorn` 下的跨进程限流（当前登录/注册限流为进程内计数，多实例需前置网关限流）。

---

## 开源与商业授权（License）

本仓库源代码采用 **画布（huabu）源代码可用商业与双向贡献许可协议**（`Copyright (c) 2026 SilverKurali`），双语全文见根目录 [`LICENSE`](LICENSE)。核心要点如下：

- **个人非商业免费使用**：自然人可免费使用、复制、学习与修改本软件，用于严格的个人、非商业、非营利目的。
- **商业使用需授权并按总营收 10% 分成**：任何商业用途（包括 SaaS / 托管服务、付费客户端或白标私有化部署、商业工作室 / 机构内容生产或企业内部商业生产等）须事先取得著作权人 `SilverKurali` 的**书面商业授权**，并支付因使用本软件产生或归因于本软件的 **总营收 10%** 作为授权费（除非另行签署书面商业许可协议）。商业授权联系邮箱：**`silverkurali@outlook.com`**。
- **衍生作品必须同等开源并反哺上游**：任何基于本软件的衍生作品、Fork 或新项目均须以同等许可条款开源，且其维护者须持续将改进、修复与增强通过 Pull Request 提交回上游仓库（`https://github.com/SilverKurali/huabu`）并参与上游维护。
- **独立许可资产与第三方组件边界**：
  - 3D 导演台默认人物模型 `apps/client/public/studios/director3d/assets/silver-haired-girl.glb` 由原作者 `SilverKurali` **独立按 MIT 许可证开源**，不受上述主仓库商业分成条款约束，详见 [`apps/client/public/studios/director3d/assets/NOTICE.txt`](apps/client/public/studios/director3d/assets/NOTICE.txt)；
  - 内嵌与引用的第三方开源组件（PhotoCraft / FilmCraft WASM 及其上游商标要求、Noto Sans SC `OFL-1.1` 字体、`grok-bot-avatar-engine` MIT、Toonflow 技能模板 MIT 及各开源框架）继续受其各自原许可证约束，完整清单见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

---

## 文档导航

| 文档 | 用途 |
|---|---|
| [`README.md`](README.md) | 项目总览、架构特性、快速开始、桌面端发行与增量更新、许可摘要 |
| [`AGENTS.md`](AGENTS.md) | 仓库协作规范、门禁入口、架构地图与已知坑 |
| [`LICENSE`](LICENSE) | 双语源代码可用商业与双向贡献许可协议全文 |
| [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | 第三方开源组件、字体、技能模板、上游商标要求与独立 MIT 3D 资产声明 |
| [`SECURITY.md`](SECURITY.md) | 安全漏洞私有上报方式（GitHub Security Advisories）与安全红线 |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 贡献流程、门禁命令、PR 规范与双向开源反哺说明 |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | 社区行为准则 |
| [`deploy/README.md`](deploy/README.md) | 客户部署手册（裸机 / Docker、升级迁移、桌面端与企业私有更新源、排错） |
| [`docs/mcp-and-cli.md`](docs/mcp-and-cli.md) | 管理员 + 创作者双套 100% 覆盖 CLI / MCP 使用与安全红线 |
| [`tools/huabu-cli/README.md`](tools/huabu-cli/README.md) | 管理员 / 运维 CLI 与 `--scope admin` MCP 配置说明 |
| [`tools/creator-plugin/README.md`](tools/creator-plugin/README.md) | 创作者单文件插件 `huabu-plugin.mjs` 安装、Key 管理与 AI 客户端接入 |
| [`design/contract/DESIGN.md`](design/contract/DESIGN.md) | 设计合约（令牌层级、色彩角色、白标规则与可访问性基线） |
| [`design/contract/tokens.css`](design/contract/tokens.css) | 客户端与管理后台共用的唯一静态 CSS 令牌文件 |
| [`integrations/studios/README.md`](integrations/studios/README.md) | PhotoCraft / FilmCraft 固定版本校验、离线安装与中文派生构建 |
| [`apps/server/rust/RUST-PORT.md`](apps/server/rust/RUST-PORT.md) | 4 个 PyO3 加速 crate 实测数据、接入边界与一键回退说明 |
| [`docs/preflight.md`](docs/preflight.md) | 上线前置五项（F1–F5）真实状态与工程验证另表 |
| [`docs/decisions.md`](docs/decisions.md) | 工程与架构关键决策记录 |
