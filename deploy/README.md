# 部署说明

面向客户的部署手册。三件事：**装服务端** → **装客户端** → **配管理员**。

---

## 一、服务器要求

| 项 | 最低 | 建议 |
|---|---|---|
| 系统 | Linux x86_64（Ubuntu 20.04+/Debian 11+/CentOS 7+） | Ubuntu 22.04 |
| CPU | 2 核 | 4 核 |
| 内存 | 2 GB | 4 GB |
| 磁盘 | 20 GB | 100 GB（产物是按张/条累积的） |
| Python | 3.11+ | 3.12 |
| 网络 | 能访问模型供应商 API | 同左 |

> 生成过程本身在云端模型上完成，**服务器不跑模型**，所以普通云主机就够。

---

## 二、装服务端

### 方式 A：一键脚本（推荐，不依赖 Docker）

```bash
# 1. 把整个仓库传到服务器
scp -r ./* user@your-server:/tmp/huabu/

# 2. 登录服务器执行
ssh user@your-server
cd /tmp/huabu
sudo ./deploy/install.sh

# 自定义安装目录与端口
sudo ./deploy/install.sh --dir /srv/huabu --port 8080
```

脚本会：
1. 检查 Python 版本
2. 升级时先停掉旧 API 与旧 worker（不会漏掉仍在跑的 worker）
3. 建 venv、装依赖，覆盖代码，保留客户的 `.env` 与 `data`
4. 首次安装生成 `.env`（含随机 JWT 密钥）；已存在则原样保留，不覆盖客户配置
5. 注册 `huabu.service`（API）与 `huabu-worker.service`（队列 worker）
6. 先启动 API 并等 `/api/health` 通过，再启动 worker（空库建表由 API 完成）

> 已有旧库时服务启动会**自动迁移**（自动备份 + fail-closed 校验 + 原子 DDL），不带 `--migrate` 直接启动。
> 带 `--migrate` 则是谨慎路径：先「停两者 → 备份 → dry-run → 迁移 → 启动两者」人工核对计划，详见第七节。

装完先在本机检查 `curl -fsS http://127.0.0.1:8000/api/health`，看到 `{"status":"ok"}` 即成功。
裸机脚本生成的 systemd 服务默认监听 `0.0.0.0:8000`（端口可用 `--port` 修改），管理后台随服务端一起托管在 `/admin`（生产公网环境建议按第六节挂 Nginx + HTTPS，并用防火墙限制 8000 端口直连）。

**常用命令**：

```bash
systemctl status huabu huabu-worker        # 两个进程都要 active
journalctl -u huabu -u huabu-worker -f     # 实时日志
systemctl restart huabu                    # 只重启 API（在飞 worker 不受影响）
systemctl restart huabu-worker             # 只重启 worker（停止领取后排空在飞任务）
sudo ./deploy/install.sh --migrate         # 谨慎升级：先备份 + dry-run 核对，再显式迁移 + 重启两者
```

### 方式 B：Docker

```bash
cp .env.example .env
# 编辑 .env：至少要改 JWT_SECRET（生成方法：python3 -c "import secrets;print(secrets.token_urlsafe(48))"）
# 默认仅绑定本机回环 127.0.0.1:8000（避免开发/验收时意外暴露到局域网）
docker compose up -d --build
docker compose ps                              # 应有 huabu-server 与 huabu-worker 两个容器
docker compose logs -f server worker
curl -fsS http://127.0.0.1:8000/api/health      # {"status":"ok"}

# 对外提供服务时必须显式设置 HOST_BIND（以及可选 HOST_PORT）：
HOST_BIND=0.0.0.0 docker compose up -d --build
# 或只绑指定网卡 / 更换宿主机端口：
# HOST_BIND=192.168.1.10 HOST_PORT=9000 docker compose up -d --build
```

> **绑定地址默认回环（安全默认）**：`docker-compose.yml` 的端口映射为 `${HOST_BIND:-127.0.0.1}:${HOST_PORT:-8000}:8000`。同机前面挂 Nginx 反代时保持默认 `127.0.0.1` 即可；需要局域网/公网直连时必须显式传入 `HOST_BIND=0.0.0.0`（或具体网卡 IP），详见第六节与仓库根 `README.md`「对外提供服务」。

> **构建身份（可选但强烈建议）**：镜像构建上下文里没有 `.git`，所以
> `revision`、`dirty` 只能由外部显式传入；**不传就是“未知”**（页面与管理后台都写“未知”），
> 不会用运行时 HEAD 或镜像 tag 伪造。
> `built_at` 是例外：它**总是有值** —— 不传则取本次构建的 UTC 时刻，不会写成 null。
>
> ```bash
> # 先取 revision，再带着它部署：取不到就直接停，绝不带空值继续起容器。
> set -euo pipefail
> revision=$(git rev-parse HEAD)            # 失败立即终止（set -e）
> HUABU_REVISION=$revision docker compose up -d --build
> ```
>
> `dirty` 默认**不传 = 未知**，这是安全默认值。要标 clean/脏，必须先判断 `git status` 的
> **退出码**、失败即停止，再看输出是否为空；`$(git status --porcelain)` 在命令失败时输出
> 同样为空，把它当 clean 就是假报告。
>
> 构建完成后要对照的是**本次已运行实例**，不是本机仓库里的 `apps/server/admin_dist` 或
> `apps/admin/dist`（那些只能说明本机状态，证明不了镜像里的内容）：
>
> ```bash
> curl -fsS http://127.0.0.1:8000/admin/build-info.json   # 后台自己的身份（含 version/built_at/dirty）
> curl -fsS http://127.0.0.1:8000/api/health              # 服务端身份：build 字段
> ```
>
> 再打开 `http://127.0.0.1:8000/admin`，头部右侧短标记应与 `/admin/build-info.json` 的
> `version`/`revision` 对得上。**不要声称两边四个字段全等**：后台版本读自己的 `package.json`，服务端版本读
> `app/version.py` 常量，是两个独立来源（当前恰好都写着 `0.1.0`，但这不是同一个构建编号）；
> `built_at` 也各自是各自那一刻。能对齐的只有**共同传入的 `revision`**
> （以及 `dirty`，当它也由同一份工作树检查传入时）。

`docker compose up -d` 会同时启动两个进程：`server`（API + 管理后台）与 `worker`
（`python -m app.queue_worker`）。**只起 server 时提交的任务会一直停在 pending**，这是预期行为。
worker 复用 server 镜像、共享同一个命名卷与 `.env`，不暴露任何端口，也不会继承镜像里那条
HTTP `HEALTHCHECK`（compose 里显式 `disable: true`）——照搬会永远 unhealthy。

镜像在**仓库根目录**构建（compose 里 `context: .`），因为要在同一个镜像里构建并托管管理后台、
并带上服务端主题：

```bash
# 等价的手工构建 + 手动跑 API 与 worker（不打 compose 时）
docker build -f apps/server/Dockerfile -t huabu/server:latest .

# 1) API：默认仅绑回环；需对外直连时改为 -p 0.0.0.0:8000:8000
docker run -d --name huabu-server -p 127.0.0.1:8000:8000 --env-file .env \
  -e DATABASE_URL=sqlite:////data/huabu.db -e ASSET_DIR=/data/assets \
  -v huabu-data:/data huabu/server:latest

# 2) worker：同一个镜像、同一个卷和 .env；不映射端口，禁用 HTTP 探针，给足优雅停止时间
docker run -d --name huabu-worker --env-file .env \
  -e DATABASE_URL=sqlite:////data/huabu.db -e ASSET_DIR=/data/assets \
  -v huabu-data:/data --no-healthcheck --stop-timeout 45 \
  huabu/server:latest python -m app.queue_worker
```

两条 `docker run` 的 `DATABASE_URL` / `ASSET_DIR` 必须与 `.env` 里的值一致，且都挂同一个
`huabu-data`；否则 worker 会去另一个库领取任务，表现就是任务永远 pending。
`--no-healthcheck` 是必须的：镜像自带的探针查 `127.0.0.1:8000/api/health`，worker 不监听端口。

容器里三样东西都要有，缺一样就是部署事故：

| 内容 | 容器内路径 | 缺了会怎样 |
|---|---|---|
| 服务端 | `/app/app` | 起不来 |
| 主题 | `/app/theme/default.json` | `/api/public/theme` 返回 500，客户端拿不到品牌配置 |
| 管理后台 | `/app/admin_dist/` | `/admin` 404 |

数据保存在命名卷 `huabu-data`，`docker compose down` 不会丢；`docker compose down -v` 才会删。
首次启动是空库，只自动建表（见下节），没有任何演示账号。

---

## 二·五、首次启动会发生什么（以及它的边界）

**空库第一次启动**（裸机或容器都一样）：

1. 自动建表：只创建当前版本需要的表结构，然后才做「遗留任务恢复」。
   容器里 worker 用 `depends_on: service_healthy` 等 API 建完表；裸机由 `install.sh` 先起 API、
   等 `/api/health` 通过后再起 worker。旧库在启动时自动迁移（备份 + fail-closed + 原子 DDL）。
2. **不会**创建演示账号、积分、供应商或模型。第一次登录前必须先建管理员（第四节），
   再去管理后台配置供应商与模型，否则客户端生成会失败。
3. SQLite 文件与其父目录不存在时会自动创建（默认 `/opt/huabu/data/huabu.db`、
   容器里是 `/data/huabu.db`）。

**边界（很重要）**：自动迁移支持 **SQLite** 与 **PostgreSQL**（MySQL 等未验证后端直接拒绝），只发生在「旧库恰好是 huabu 的库、且只缺模型新增表、白名单列（`V_NEXT_COLUMNS`）或白名单索引（`V_NEXT_INDEXES`）」这一种情况：

- 空库 → 建表（PostgreSQL 按外键依赖序建表）；
- 旧库缺表/缺列/缺索引（老版本）→ SQLite 先用 backup API 自动备份并校验后再原子 DDL；PostgreSQL 不生成本地备份文件，整轮 DDL 在单条事务里执行、失败即整体回滚（生产升级前仍应先做 `pg_dump`）；
- 坏库/无关库（缺核心表、缺 v1 基线字段、出现未知字段差异或索引列序冲突）→ **仍然拒绝启动**，
  在日志里给出明确原因，不会静默改坏数据。

需要人工核对迁移计划时，用 `python -m app.migrate --dry-run`（或裸机 `install.sh --migrate`）先看再动。

看到「缺少核心表 / v1 字段」这类拒绝不要删库重来——先按第七节备份，再按本次交付说明处理。

---

## 二·六、任务队列与 worker（生产必须两个进程）

本轮的队列是**数据库里的持久队列**，没有 Redis：队列记录就是 `tasks` 行上的
`phase / attempt / lease_owner / lease_expires_at / deadline_at` 等列，和预扣在同一个事务里提交。
以后加 Redis 也只能当唤醒层，不能改变「数据库是任务事实源」这一点。

**API 和 worker 缺一不可**：

| 进程 | 入口 | 职责 |
|---|---|---|
| API | `uvicorn app.main:app` | 鉴权、校验、原子扣费、入队，随即返回 `task_id`；不执行供应商长调用 |
| worker | `python -m app.queue_worker` | 领取任务、提交/轮询供应商、写终态、结算/退款、回收过期租约 |

只起 API 不起 worker，任务会一直停在 `pending`，客户看到的是「扣了积分但不出图」。
worker 不监听端口，**不要**给它配 HTTP 探针；用进程状态和日志判活。

**升级/重启时的任务语义**（本轮已实现的事实，不是对未来行为的承诺）：

- worker 用唯一 owner 租约 + 独立心跳执行，所有副作用写入都校验 owner；过期旧 worker 不能发布结果、结算或退款。
- 异步供应商一旦拿到远端 ID 就立即 checkpoint：进程重启后**只查原 ID**，不会重新 create。
  恢复必须用原供应商账户（`provider_key_ref`）；Key 轮换、账号被删、管理员改过 `base_url`
  导致指纹不一致时，任务明确失败并幂等退款，**不换账号、不重发**。
- **不可恢复的同步任务**：同步适配器已经开始调用但没留下远端 ID（包括「外部提交成功、本地
  checkpoint 前进程崩溃」的不确定窗口），无法对任意供应商保证恰好一次。这类任务在回收时明确失败，
  并把预扣幂等退回**原钱包 / 原免费日期桶**，**不会自动重试再扣一次钱**。这个边界必须保留在交付说明里。
- 总截止 `JOB_TOTAL_DEADLINE_SECONDS`（默认 3600 秒）从入队算起，跨重启不重置；超时失败退款，
  避免供应商永远 pending 时长期占用额度。
- worker 收到 `SIGTERM` 后停止领取，最多排空 `JOB_DRAIN_SECONDS`（默认 30 秒）。容器
  `stop_grace_period` 与 systemd `TimeoutStopSec` 都设为 45 秒，避免默认 Docker 10 秒提前 SIGKILL。
- API 重启不会把活任务判死；worker 重启后由新进程的回收扫描接管过期租约。

**可调参数**（都在 `.env`，有默认值，不改也能跑）：

| 变量 | 默认 | 含义 |
|---|---|---|
| `JOB_TOTAL_DEADLINE_SECONDS` | 3600 | 单任务总截止（从入队算起，跨重启不重置） |
| `JOB_LEASE_SECONDS` | 60 | 租约时长 |
| `JOB_HEARTBEAT_SECONDS` | 15 | 心跳间隔（必须显著小于租约） |
| `JOB_POLL_INTERVAL_SECONDS` | 5 | 异步任务轮询退避 |
| `JOB_IDLE_SLEEP_SECONDS` | 2 | 空队列空闲等待 |
| `JOB_RECOVER_INTERVAL_SECONDS` | 30 | 过期租约/超期任务回收扫描间隔 |
| `JOB_WORKER_CONCURRENCY` | 1 | 单进程并发执行槽位 |
| `JOB_DRAIN_SECONDS` | 30 | SIGTERM 后排空上限 |

### 本地开发：另起一个 worker

```bash
# 终端 1：API（首次启动会在空库建表）
cd apps/server && .venv/bin/uvicorn app.main:app --reload --port 8000

# 终端 2：worker（与 API 同一个 .env / DATABASE_URL / ASSET_DIR）
cd apps/server && .venv/bin/python -m app.queue_worker
```

两个终端必须在同一个 Python 环境、同一个 `DATABASE_URL` 与 `ASSET_DIR` 下运行。
只在终端 1 提交任务、不开终端 2，任务会一直 pending——这是队列在等 worker，不是生成失败。

---

## 三、配置供应商与模型

服务起来后**必须先配供应商**，否则客户端生成会失败。

1. 确认服务健康：`curl -fsS http://127.0.0.1:8000/api/health` 返回 `{"status":"ok"}`（`/docs` 与 `/openapi.json` 生产默认关闭以避免暴露接口结构；仅在临时联调时设置 `API_DOCS_ENABLED=1`）
2. 用管理员账号登录管理后台（见第四节）
3. 进入「供应商」页 → 「添加供应商」
4. 从「快速选择平台」下拉里选平台，或手动填：
   - **调用协议**：多数国产平台选 `Chat Completions`
   - **Base URL**：见下表
   - **API Key**：客户自己的 Key
5. 保存后点该行的「测试」，能看到"连通正常，可用模型 N 个"就对了
6. 进入「模型与倍率」页 → 「从供应商导入」→ 勾选要上架的模型 → 「上架」

**常见平台 Base URL**：

| 平台 | Base URL |
|---|---|
| 火山方舟（字节） | `https://ark.cn-beijing.volces.com/api/v3` |
| 阿里云百炼（通义） | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| 百度千帆 | `https://qianfan.baidubce.com/v2` |
| 腾讯混元 | `https://api.hunyuan.cloud.tencent.com/v1` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` |
| 月之暗面 Kimi | `https://api.moonshot.cn/v1` |
| 阶跃星辰 | `https://api.stepfun.com/v1` |
| MiniMax | `https://api.minimax.chat/v1` |
| DeepSeek | `https://api.deepseek.com/v1` |
| 上海 InternAI | `https://discovery-api.intern-ai.org.cn/v1` |
| 商汤 SenseNova | `https://token.sensenova.cn/v1` |
| 小米 MiMo | `https://token-plan-cn.xiaomimimo.com/v1` |
| OpenAI | `https://api.openai.com/v1` |
| Anthropic（Claude） | `https://api.anthropic.com/v1` |

> **多 Key 轮换**：如果一个供应商有多个账号，在该行的「Key（多账号）」里把 Key 都加进去，
> 系统会自动轮换，某个账号限流或余额耗尽时自动切换。

---

## 四、管理员账号

生产默认**关闭公开注册**（`PUBLIC_REGISTRATION_ENABLED=false`）：自助注册会被人拿来
刷每日免费额度、烧真实供应商成本，所以账号一律由管理员或本机 CLI 建立。
关闭注册**不会**让客户建不出第一个管理员——用下面方式一。

**方式一：首个管理员 CLI（推荐；注册关闭时也能用）**

```bash
cd /opt/huabu/app && /opt/huabu/venv/bin/python -m app.create_admin --account admin
#   容器部署：docker compose exec server python -m app.create_admin --account admin
```

- 交互输入密码两次（终端不回显）。密码**没有**命令行参数，别写进 history 或脚本明文；
- 空库会先建表，所以可以在 API 起之前跑；已有库只校验结构，**不会**自动升级；
- 账号已存在时直接退出（退出码 2），不会悄悄改密码、也不会顺手提权；
- 自动化/测试可用 `--password-stdin` 从 stdin 读**一行**密码（同样不进 argv、不进日志）；
- 只打印账号与用户 id，从不回显密码。

**方式二：后台开普通用户（日常运营）**

管理后台 → 「用户 / 钱包」→「创建用户」：填账号与初始密码。
角色固定为**普通用户**，付费余额固定 **0**——要发积分请在列表里对该用户点「发积分」
（那会记一笔 adjust 流水并同事务改余额）；开号时直接写余额会造出"没有来源的钱"，
对账时说不清。提权仍在同一页的用户行操作里（角色白名单 user/admin/operator）。

**方式三：临时打开自助注册（仍限流）**

`.env` 里加一行后重启 API：

```
PUBLIC_REGISTRATION_ENABLED=true
```

开启后按 IP（3 次/小时）与全站（30 次/小时）限流；登录同样限流（见第六节）。
注册接口在关闭状态返回 `403 registration_disabled`、文案是「注册已关闭，请联系管理员开通账号」。
日常建议保持关闭，用方式二开号。

> 应急：`sqlite3 /opt/huabu/data/huabu.db "UPDATE users SET role='admin' WHERE account='admin';"`
> 会绕过密码策略与审计，只在已经没法登录后台时用。

## 五、装客户端与双源块级增量更新

### 5.1 三端发行版安装（GitHub Releases）

官方三端发行包随 GitHub Releases 发布（并附 `SHA256SUMS.txt` 校验文件）：

| 平台 | 架构 | 安装产物 | 说明 |
|---|---|---|---|
| **Windows** | `x64` (`amd64`) | `huabu-<版本>-win-x64.exe`（NSIS 安装包） / `huabu-<版本>-win-portable-x64.exe`（便携版） | NSIS 安装包支持 `.blockmap` 块级增量更新；便携版免安装 |
| **Linux** | `amd64` (`x86_64`) | `huabu-<版本>-linux-x86_64.AppImage` | 赋予可执行权限后直接运行，内置 blockmap 支持增量更新 |
| **macOS** | Apple Silicon (`arm64`, M1–M5) | `huabu-<版本>-darwin-arm64.dmg` / `huabu-<版本>-darwin-arm64.zip` | 仅提供 arm64 构建；打开 `.dmg` 拖入「应用程序」 |

> **未签名首启说明**：默认云端构建未配置 Windows Authenticode / Apple Developer ID 代码签名证书。Windows 首次启动若出现 SmartScreen 提示，点击「更多信息 → 仍要运行」；macOS 首次启动请在「系统设置 → 隐私与安全性」点击「仍要打开」，或执行 `xattr -dr com.apple.quarantine /Applications/画布.app`。

### 5.2 首次启动与服务器地址

1. 打包/构建客户端时默认通过 `VITE_API_BASE` 指定服务端地址（本地开发默认 `http://localhost:8000`）
2. 登录后如需切换私有化服务端地址，可在客户端「个人中心 → 偏好设置 → 服务器地址」中修改并保存
3. 若服务端使用 Docker Compose 部署且客户端从其他机器连接，确认服务端已显式设置 `HOST_BIND=0.0.0.0`（或已挂反向代理）

桌面包使用 `app://huabu` 来源。新版本默认允许该来源；已有服务器若显式设置了 `CORS_ORIGINS`，应在保留实际 Web 域名的同时追加 `app://huabu`，否则会出现浏览器能登录而安装包被跨域拦截的情况。不要使用通配来源代替精确配置。

### 5.3 双源块级增量更新与企业私有静态源配置

桌面客户端在 **「个人中心 → 概览 → 应用更新」** 内置 `electron-updater` 块级差分更新能力，默认处于 `auto` 模式：**优先同步当前连接服务器的 `desktop_update_url`（通过 `GET /api/app-config` 下发），服务器留空时自动回退到 GitHub Releases（`SilverKurali/huabu`）**。

企业私有化部署托管自有更新源的步骤：

1. **上传发行产物至静态服务器 / 对象存储 CDN**：将对应平台的安装包、更新清单与块级索引放入同一目录（须启用 **HTTPS** 并支持 HTTP `Range` 请求以生效差分下载）：
   - Windows x64：`latest.yml`、`huabu-<版本>-win-x64.exe`、`huabu-<版本>-win-x64.exe.blockmap`
   - Linux amd64：`latest-linux.yml`、`huabu-<版本>-linux-x86_64.AppImage`
   - macOS arm64：`latest-mac.yml`、`huabu-<版本>-darwin-arm64.zip`、`huabu-<版本>-darwin-arm64.zip.blockmap`（以及 `.dmg` / `.dmg.blockmap` 供手动下载）
2. **在管理后台配置更新源地址**：登录 `/admin` → **「系统与客户端 → 公告与开关」** → 在 **「桌面端增量更新源（`desktop_update_url`）」** 填入托管目录的基础 URL（例如 `https://updates.example.com/huabu`，仅允许 `https://` 或本机回环 `http://`）→ 点击「保存设置」（**无需重启服务端**，客户端下次拉取配置自动生效）。
3. **未签名 macOS 优雅降级边界**：macOS 平台 Squirrel.Mac 要求应用包经过 Apple Developer ID 代码签名方可执行自动原地替换。未签名构建在 macOS 触发签名校验失败时，客户端会自动降级为 `manual-download` 模式（引导用户手动下载新版 `.dmg` / `.zip` 覆盖安装）；企业自行配置 Apple Developer ID 签名与公证后即可恢复全自动原地更新。

客户端构建/打包会先下载、校验并内置两套编辑器资源。离线机器可预先使用 `node integrations/studios/fetch-vendor.mjs --install --from <发行包目录>` 安装；具体版本、校验和与许可见 [integrations/studios](../integrations/studios/README.md)。Windows / macOS 安装包及端到端在线更新仍需在目标实体机上完成真机验收，云端打包与浏览器验证不替代真机实测。

> 地址填错会报"无法连接服务器"。确认服务器可从客户端机器访问：
> `curl http://<服务器IP>:8000/api/health`

---

## 五·五、运行期安全与限额（本版新增，升级时请读）

**JWT 密钥是硬性要求**。API 与 worker 启动时都会校验：密钥为空、不足 32 字符、
或等于公开示例/占位符（例如 `change-me-to-a-random-48-char-secret`）时**拒绝启动**，
日志里只给通用原因、不回显密钥值。首次安装由 `install.sh` 自动生成随机密钥；
升级时保留客户已有 `.env`。手工生成：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(48))"
```

**登录/注册限流是进程内计数**（`app/auth_guard.py`）：

- 单账号连续失败 5 次 / 5 分钟（真正的爆破防线）；单 IP 登录 60 次 / 5 分钟（含成功，
  按"一个办公室共用出口"取值）；全站登录 300 次 / 5 分钟；
- 注册开启时：单 IP 3 次 / 小时、全站 30 次 / 小时；
- 触发后返回 `429` + `Retry-After`；**限流在密码哈希之前**，不会把 CPU 打满；
- 边界说清楚：计数在**当前这一个 API 进程**内存里，重启清零；多 API 进程/多实例时
  每个进程各算一份。需要跨实例的真限流请放在反向代理/网关上（本轮没有实现，
  也没有假装实现）。单机 systemd / 单容器部署下这就是期望形态。

**反向代理后面要显式声明可信代理**，否则 `X-Forwarded-For` 一律被忽略、限流按
代理 IP 计数：

```
TRUSTED_PROXIES=10.0.0.0/8,172.16.0.0/12
```

只有直连对端命中这个白名单时，才会从 `X-Forwarded-For` 右侧取第一个不可信地址。

**上传限额**（ASGI 层在解析 multipart 之前就拒绝，超限返回 `413 request_too_large`）：

| 端点 | 上限 |
|---|---|
| `/api/upload/video` | 512MB（产品要求，允许长视频） |
| `/api/upload/image` | 10MB |
| `/api/upload/audio` | 25MB |
| `/api/billing/upload-receipt` | 5MB |
| 其余接口（含画布保存） | 4MB |

上传是**分块落盘**到同盘临时文件，成功后原子改名，失败/取消/提交异常都会清理，
所以服务端不会为了一个 512MB 视频吃掉 512MB 连续内存。

上传端点还有两道前置闸（都在 FastAPI 解析 multipart **之前**）：

1. `Authorization: Bearer` 缺失/伪造/过期 → **401**，一个字节都不读（否则未登录请求
   也能让服务端先把 512MB 收进临时盘，然后才回 401）；
2. 超过上表限额 → **413 `request_too_large`**（Content-Length 预检 + 无长度/伪造长度
   的分块传输按真实字节计数）。客户端看到的就是"文件太大"，不是解析错误 400。

密码长度：bcrypt 的上限是 **72 字节**（一个汉字 3 字节、emoji 4 字节），不是 72 字符。
注册、后台开号、首个管理员 CLI 都按字节拒绝并给出明确原因，**不截断**（截断会让两个
不同的长密码变成同一个等价密码）；登录收到超长密码一律通用 401，不额外提示。

**素材删除**：被画布节点或运行中任务引用的素材返回 `409 asset_in_use`，行与文件都保留
（画布是引用，不是拷贝）。删除项目/画布是**软删除**（`projects.deleted_at` /
`canvases.deleted_at`）：历史任务、账本、素材与分组全部保留，列表与默认画布按
`deleted_at IS NULL` 过滤；有 `pending`/`running` 任务时删除返回 `409 task_in_progress`，
不会把已扣款的任务变成孤儿。

## 六、对外开放（可选）

**绑定地址区分**：

- **Docker Compose 部署**：默认仅绑定本机回环 `127.0.0.1:8000`（不对外暴露）。
  - 如果同机前面挂 Nginx 反代，**保持默认 `127.0.0.1:8000` 即可**（最安全，不裸露 8000）。
  - 如果不挂反代、需要局域网或公网直连，必须显式设置 `HOST_BIND=0.0.0.0`（或指定网卡 IP，及可选 `HOST_PORT`）：
    ```bash
    HOST_BIND=0.0.0.0 docker compose up -d --build
    ```
- **裸机 `install.sh` 部署**：systemd 单元默认 `--host 0.0.0.0 --port 8000`，建议通过防火墙限制端口访问，并在公网场景前面挂一层 Nginx + HTTPS：

```nginx
server {
    listen 443 ssl;
    server_name huabu.example.com;

    ssl_certificate     /etc/letsencrypt/live/huabu.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/huabu.example.com/privkey.pem;

    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;      # 生成是同步等待，超时要给够
    }
}
```

启用 HTTPS 后，记得在`.env`的`CORS_ORIGINS`中保留实际Web域名及桌面来源`app://huabu`。视频上传默认支持到512MB，前置代理的`client_max_body_size`也应按站点实际上传限制调整；上面的50m示例只适合较小文件。

---

## 七、备份与升级

**备份**（先停止服务写入，再备份；数据全在 `/opt/huabu/data`，容器里是命名卷 `huabu-data`）：

```bash
# 裸机
tar czf huabu-backup-$(date +%F).tar.gz -C /opt/huabu data

# 容器：把卷里的数据导出成 tar（不依赖宿主机路径）
docker run --rm -v huabu-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/huabu-backup-$(date +%F).tar.gz -C /data .
```

**升级（表结构没变的小版本，安全路径）**：

```bash
# 裸机：先停 worker 再停 API，升级后两个都起来
cd /tmp/huabu && git pull
sudo systemctl stop huabu-worker huabu
sudo ./deploy/install.sh          # 覆盖代码、重建 venv 依赖；.env 与 data 原样保留
systemctl status huabu huabu-worker && curl -fsS http://127.0.0.1:8000/api/health

# 容器：同样先停 worker 再停 API
cd /tmp/huabu && git pull
docker compose stop worker server
docker compose up -d --build      # 命名卷保留数据，会同时起 server 与 worker
docker compose ps                 # 两个容器都应在运行
curl -fsS http://127.0.0.1:8000/api/health
```

> 检测到已存在的数据库时，不带 `--migrate` 的 `install.sh` 直接启动服务，迁移交给服务启动时
> **自动**完成（自动备份 + fail-closed 校验 + 原子 DDL，只对模型新增表与 `V_NEXT_COLUMNS` 已知列动手）。
> 加 `--migrate` 则是谨慎路径：先「停两者 → 备份 → dry-run → 迁移 → 启动两者」人工核对后再启动。

**当前统一迁移能力（SQLite & PostgreSQL）**：`python -m app.migrate`（以及服务启动自动迁移 `schema_init.ensure_schema`）支持 **SQLite**（`sqlite:///…`）与 **PostgreSQL**（`postgresql://…`、`postgresql+psycopg://…`），MySQL 及其他未验证后端在建连前直接 fail-closed 拒绝。以早期 14 张核心表 v1 基线为例，当前版本会幂等补齐至 46 张表（新建 32 张表、新增 27 个带默认值的列、`ledgers`/`tasks` 补建 6 个查询索引），只加不删、保留全部已有业务行；缺核心表、缺 v1 基线列或已有索引列序不符一律中止不动库。

- **SQLite 备份与回滚**：执行 DDL 前由 `sqlite3` backup API（WAL 安全，`PRAGMA integrity_check` + 逐表行数校验）生成同目录 `<db>.bak-<UTC时间戳>`，全部 DDL 走 `BEGIN IMMEDIATE` 单事务。回滚步骤：先停 API 与 worker → 清理同目录残留的 `-wal`/`-shm`（如有）→ 用对应的 `.bak-*` 文件覆盖回原 `.db` → 校验完整性后重启旧版程序（或重新执行 `python -m app.migrate`）。
- **PostgreSQL 迁移与回滚**：与 SQLite 共用同一计划/校验/执行链路，建表按 `metadata.sorted_tables` 外键依赖序执行，启动并发串行使用会话级 advisory lock；**不生成本地备份文件**（CLI 与日志显式打印「PostgreSQL 后端不生成备份文件：整轮 DDL 在单条事务里，失败即整体回滚」）。升级生产 PostgreSQL 前**必须先用 `pg_dump` 做好逻辑备份**；另注：PG 16 空库建表、旧库增量迁移集成测试（`tests/test_migrate_pg.py`）与全量/核心单测已验证，**多进程并发迁移未压测**，生产升级仍应遵循「先停 worker 与 API → `pg_dump` → `--dry-run` → 显式迁移 → 启动」。

> **历史里程碑说明（供追溯旧版本升级路径）**：
> - 从 `93d23e0`（14 表）升级到双钱包与管理 Agent 版本（16 表）以及 `226aac1` 持久队列版本（`tasks` 增加 `phase`/`attempt`/`lease_owner` 等 10 个队列/租约列）均已并入上述统一 `app.migrate` 路径；从任意更早的 14 表/16 表合法基线均可一次顺序迁移到当前 46 表结构。旧 `pending` 任务可被新 worker 正常领取，无可恢复 checkpoint 的旧 `running` 任务会明确失败并按幂等规则退回原钱包。

```bash
# Docker Compose SQLite 默认路径示例（自定义 DATABASE_URL / PostgreSQL 时替换为实际 URL）
docker compose stop worker server        # 先停 worker 再停 API，两者都停后再动库
# 按上节备份命名卷（PG 请先 pg_dump），保留原数据及 .env；不要使用 down -v。
docker compose build server
docker compose run --rm --no-deps server python -m app.migrate --database-url sqlite:////data/huabu.db --dry-run
# 确认计划后执行，不带 --dry-run 才真正写入；PG 示例：--database-url postgresql+psycopg://user:pass@host/db
docker compose run --rm --no-deps server python -m app.migrate --database-url sqlite:////data/huabu.db
docker compose up -d server worker       # 迁移完成后两个进程一起起
curl -fsS http://127.0.0.1:8000/api/health
```

裸机对应做法更简单：直接 `sudo ./deploy/install.sh`（服务启动时自动迁移）；
要人工核对计划再动手，则 `sudo ./deploy/install.sh --migrate` 会按
「停两者 → sqlite backup 备份 → dry-run → 迁移 → 启动两者」执行；
也可以手动按上面同顺序用新版本代码的 `.venv/bin/python -m app.migrate` 完成。

裸机使用**新版本代码和依赖**，从`apps/server`目录运行`.venv/bin/python -m app.migrate --database-url sqlite:////opt/huabu/data/huabu.db --dry-run`核对计划，再移除`--dry-run`应用；数据库路径要与现有安装一致，运行身份需有写权限。迁移CLI不读取`.env`，所以必须明确给实际路径；成功后再启动新版本服务。

SQLite 模式下 CLI 写入前使用 SQLite 备份 API 生成同目录 `.bak-<UTC时间戳>` 文件并校验，支持 WAL 中的已提交数据；PostgreSQL 模式下不生成本地备份文件，升级前请另做 `pg_dump`。两种后端的 DDL 均在同一事务执行，失败整体回滚；已升级库重复运行不改数据、不重复备份。仍应保留升级前完整数据备份，回滚程序时一并恢复匹配的旧库副本，不能删除客户数据重建。

库比代码旧时，服务启动会**自动备份并迁移**（fail-closed：坏库/无关库仍会拒绝启动并给出明确原因）；
如需人工核对计划，用上面的 `--migrate` / `app.migrate --dry-run` 路径。**不要**用删库重建的方式"绕过"——
那会丢客户所有画布、素材与积分流水。

**交付前自检（不需要 Docker、不需要模型 Key）**：

```bash
./deploy/verify-package.sh
```

它按 `install.sh` 的布局把「服务端 + 主题 + 管理后台」拷到临时目录，用全新的临时 SQLite
库启动真实 uvicorn，检查 `/api/health`、`/api/public/theme`、`/admin` 都可用、空库没有
任何演示数据，然后重启一次确认幂等。真实镜像与容器由验收方执行。

---

## 七·五、运维与创作者自动化入口（双套 CLI + MCP）

画布提供两套严格隔离、零第三方依赖（仅需 Node ≥ 22）的 CLI + MCP 工具，合计覆盖服务端 **100% 全部 224 条活跃挂载路由**（详细用法、MCP JSON 配置与安全红线见 [docs/mcp-and-cli.md](../docs/mcp-and-cli.md)）：

| 套件 | 路径 / 来源 | 鉴权方式 | 覆盖范围与隔离边界 |
|---|---|---|---|
| **管理员 / 运维 CLI + MCP** | `tools/huabu-cli/`（`huabu.mjs` / `mcp.mjs`） | 管理员 JWT（`auth login` 存 600 权限文件，或 `HUABU_TOKEN`） | 支持 `--scope admin` / `HUABU_MCP_SCOPE=admin` 暴露纯管理面（**90** 个 MCP 工具 / 91 条 CLI，覆盖 **84 / 84（100%）** 后台活跃路由）；所有写操作强制 `danger: true`（CLI 需 `--yes`、MCP 需 `"yes": true`） |
| **用户 / 创作者 CLI + MCP** | `tools/creator-plugin/` 单文件 `huabu-plugin.mjs`；唯一分发入口 `GET /download/huabu-plugin.mjs` | 创作者 API Key（`hb_` 前缀，客户端「Agent 接入」签发/轮转/吊销，常规接口与上传前置认证闸均已支持） | 覆盖 **140 / 140（100%）** 用户/创作者/公开活跃路由（144 个工具）；构建期物理裁剪后台代码与词元 |

> **部署提示**：源码部署下 `/download/huabu-plugin.mjs` 默认读取 `apps/server/plugin_dist/`（含 `huabu-plugin.mjs` 与 `VERSION.json`，响应附 `X-Plugin-Version` / `X-Plugin-Sha256` 校验头）；当前 `apps/server/Dockerfile` 与 `deploy/install.sh` 尚未默认打包该目录，如需在容器或裸机安装目录开启插件下载，请将 `apps/server/plugin_dist` 挂载/复制到部署环境，并通过环境变量 `HUABU_PLUGIN_DIST` 指向该目录。

---

## 八、常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端报"无法连接服务器" | 地址填错 / Docker 默认只绑回环 `127.0.0.1` / 防火墙拦了 8000 | 先在服务器本机 `curl 127.0.0.1:8000/api/health` 确认通；Docker 对外直连需显式 `HOST_BIND=0.0.0.0`（或前面挂 Nginx 反代） |
| 生成全部失败 | 没配供应商，或 Key 无效 | 管理后台「供应商」页点「测试」 |
| 模型下拉是空的 | 供应商配了但没上架模型 | 「模型与倍率」→「从供应商导入」 |
| 提示积分不足 | 用户余额不够 | 管理后台「用户」页发积分 |
| 生成很慢 | 上游排队或本地 RPM 限流在排队 | 看 `journalctl -u huabu -f` 是否有"RPM 限流等待" |
| 产物截图打不开 | 磁盘满了 | `df -h`，清理 `/opt/huabu/data/assets` 里不要的旧文件 |
| 任务一直 pending | worker 没起 / 崩了 | `systemctl status huabu-worker` 或 `docker compose ps`、`docker compose logs worker` |
| worker 启动报 schema 过旧 | 旧库没做显式迁移 | 停两者 → 备份 → `./deploy/install.sh --migrate`（或手动迁移） |
| 自定义编排里 worker 一直 unhealthy | 照搬了 API 的 HTTP 探针 | worker 不监听端口，去掉探针或显式禁用 |

---

## 九、开源与商业授权（License）

本软件源代码遵循仓库根目录 [`LICENSE`](../LICENSE)（`Copyright (c) 2026 SilverKurali`）：

- **个人非商业免费**：自然人可免费部署与使用于个人非商业、非营利场景；
- **商业部署授权（总营收 10% 分成）**：任何面向客户、对外运营、白标交付、商业工作室生产或企业内部商业生产的部署，均须事先取得著作权人 `SilverKurali` 的**书面商业授权**，并按因使用本软件产生或归因于本软件的 **总营收 10%** 支付商业授权费（除非另行签署书面商业许可协议）；
- **衍生与二开开源反哺**：基于本项目的二次开发或白标发行版须按同等条款开源，并将改进与修复持续通过 Pull Request 回馈至 `https://github.com/SilverKurali/huabu` 参与上游维护；
- **第三方组件与独立 MIT 资产**：第三方开源组件、字体及 PhotoCraft / FilmCraft 上游商标要求见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)；默认 3D 人物模型 `silver-haired-girl.glb` 由原作者 `SilverKurali` 独立按 MIT 许可开源，见 [`apps/client/public/studios/director3d/assets/NOTICE.txt`](../apps/client/public/studios/director3d/assets/NOTICE.txt)。
