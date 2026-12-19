# 工程决策记录

> **2026-11-01 用户纠正后的口径（R1 起生效）**：本文件只记录真实做过的取舍与"为什么不做"。
> 其中 **D0 / D5（v2 禁区、拆卡删除）已被纠正推翻**，保留原文作为历史事实，不再作为执行依据。
> 当前产品方向与开发约束见 [`README.md`](../README.md) 与 [`AGENTS.md`](../AGENTS.md)。

## D-R1-1 · 停止删减路线，改为「先恢复验证、再补功能」

**背景**：2026-11-01 用户纠正：要在原有完整功能上加功能、完善页面、对标 LibTV；**不授权删侧栏、工作台、节点**。此前 v2/v3 把全能创作台、工作室、多语言列为禁区并要求按审计拆卡删除。

**决定**：`docs/brief.md` v2 的禁区条款、`docs/execution-protocol.md` v3 的"冲突实现拆卡删除"、`docs/backlog.md` 的"禁区候选清点"全部降为历史记录；恢复工作树 `codex/restore-full-studio`（由删减前 `b764fa0` 创建）为唯一实施面；原树 `37bbe77` 只保留历史、不再改动。

**理由**：删减会直接摧毁短剧/漫剧生产所需的画布、工作台与对话能力；用户已明确产品主体是完整创作台。

**代价**：v2 的"单点突破"指标与护栏不再作为产品目标口径；历史文档保留以免丢失事实，但引用时必须标历史。

## D-R1-2 · 恢复卡只做「核对 + 最小修复」，不重做功能

**决定**：R1 卡对侧栏、Agent、模板、PhotoCraft/FilmCraft、8 种 NodeKind 只做**只读核对并记录证据**，不重构、不"顺手优化"、不删任何入口。发现的真实缺陷只在**必需且最小**时修（本卡仅 1 处：`fetch-vendor.mjs` 缺 `existsSync` 导入，阻断 `ensure-vendor` 闸门）。

**理由**：恢复期重做会把"有没有恢复"变成"改了多少"，无法验收；基线已有测试覆盖（client 854 / admin 154 / server 622，root 复跑为准）。

**代价**：`edit` / `script` / `director` 仍是占位节点，本卡不接链路——它们属于后续"补功能"卡，不属于恢复卡。

## D-R1-3 · 中文派生资源：真实重建 + 受控重记账，不声称位级复现

**决定**：`integrations/studios/language/` 的两套派生构建用**官方 pin**（`sources.json` 的 commit + tarball sha256、
`font-pin.json` 的字体 URL/sha256、`patches/` 的补丁 sha256）在本机真实重建，**不改上游 source/manifest/toolchain/font pin**，
**不使用** `--accept-drift` / `--allow-source-drift` / `--allow-toolchain-drift`。产物哈希与旧账本不同时，按
`install-derived` 正常安装重记账，并把差异限定在 `files`（名/字节/sha）及 FilmCraft 已批准修复的 `patch.sha256`；本轮实际 `toolchain` 未变；旧账本保留在 Git 历史。

**理由**：`accept-drift` 会把漂移合法化且跳过校验；但"同 pin 必须位级复现"同样不成立——本卡实测 PhotoCraft 的 wasm
内嵌了 **885 处 `/tmp/work5-r1` 绝对构建/依赖路径**（隔离 `CARGO_HOME` 改写 `~/.cargo/registry` 前缀），
换构建目录即产生不同字节（boot wasm 102,538 vs 102,542 B、gzip 分片 12,855,776 vs 12,855,433 B）。
因此可复现的正确口径是：**输入一致（tar/patch/font/toolchain 逐项校验）+ 真实重建记录 + `--verify` 严格 0**，
而不是"账本无差异"。

**代价**：`--verify` 的强度依赖账本本身；一旦产物被替换而账本未更新，仍需 root 复核提交。

**FilmCraft 补丁修复（同卡最小改动）**：原补丁把新增偏好块插在 `#[wasm_bindgen]` 与 `pub async fn start` 之间，
属性落到 `const PREFS_KEY` 上，构建报 `#[wasm_bindgen] will not work on constants`。修法是只改插入锚点
（移到 `/// Entry point` 注释之前，入口注释与属性紧邻 `start`），偏好/中文逻辑零改动，hunk 行数不变；
补丁 sha256 随内容更新并由 `install-derived` 记入 `derived-filmcraft.json`，上游 source pin 不变。

## D-R1-4 · 构建工具链隔离在 `/tmp`，不改用户 Rust 环境

**决定**：rustup / cargo 一律走 `RUSTUP_HOME=/tmp/work5-r1/rustup`、`CARGO_HOME=/tmp/work5-r1/cargo`；trunk 与 wasm-bindgen CLI 用**官方预编译 release 二进制**放在 `/tmp/work5-r1/bin` 走 `PATH` 前缀，不 `cargo install` 整套 CLI（省掉几十分钟编译，也不污染 `~/.cargo/bin`）；fonttools 用隔离 venv `/tmp/work5-r1/py`；构建根 `/tmp/work5-r1/build`（配 `CARGO_TARGET_DIR`），不落在仓库内。

**理由**：用户环境是他的工作环境，构建产物与工具链版本不应外溢；`~/.cargo` / `~/.rustup` 只读使用。

**例外（已清理）**：本卡在隔离方案落定前，先对用户默认 toolchain 执行过一次 `rustup target add wasm32-unknown-unknown`
（未改 `config.toml`、未改默认版本）。**root 已撤回该组件，并移除 root 诊断时误装的 1.99 别名工具链，原 stable 保留**；
此后所有 rust 操作均按本节隔离口径，未再触碰 `~/.rustup` / `~/.cargo`。

## D-R1-5 · 不重建平台发行包，门禁由 root 统一跑

**决定**：本卡不产出 Electron 安装包（`pnpm build` 只到两前端产物），不跑完整四命令门禁；`typecheck / lint / webtest / build` 与 `docker compose` 由 root 在隔离本树统一执行，服务端全量 pytest root 已跑（`/tmp/work5-restore-r1-server.log`），本卡不重复。

**理由**：验收必须由非实施方执行才有效；重复跑同一套件只增加时间不增加证据。

---

# 历史部分（v2 时期决策，已被上面 D-R1-1 推翻）

## D0 · v2 首个突破点与计费方向（Codex 架构决定，**历史**）

先选"成套"：一句需求或一张商品图，交付适配平台尺寸的一组图片；不继续旧全能工作台。
M4先算力包，避免同时建设订阅与算力包两条计费线。这是可逆的工程取舍，不代表用户已选商户或批准真实收费。
支付先沙箱，真实支付上线仍需用户确认。当前 Step0 不实现这些功能。

## D1 · lint 入口：零新增依赖的语法树规则检查（不是 ESLint 替代品）

**背景**：根 `lint` 原来是 `pnpm -r lint`，而 `apps/client`、`apps/admin`、`packages/shared`
**都没有** lint 脚本 → 实测 `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL`、exit 1。仓库里也没有安装
任何 lint 引擎（`package.json` / `requirements-dev.txt` 无 eslint / prettier / ruff）。

**选择**：新增 `scripts/lint-workspace.mjs`，用**仓库已有的** TypeScript 编译器 API 解析
TS/TSX/JS 语法树、用 Python 标准库 `ast` 解析服务端源码，跑一套真实规则
（`debugger`、焦点测试、跳过测试、裸类型压制注释、空 `catch`、应用源码 `console.log/debug`、
Python 裸 `except:`、`breakpoint()`/`pdb`）。根 `lint` 改为 `node scripts/lint-workspace.mjs`。

**理由**：
- 不新增依赖（本卡硬约束），也不做"用 echo 假装通过"或"把 typecheck 改名 lint"。
- 规则基于语法树/词法 token，注释与字符串里的同名字样不会误报（自检样例覆盖这一点）。
- 每次运行先跑内置**故意违规样例**，证明规则确实能非 0 失败；自检失败即退出码 3。

**代价 / 局限（必须承认）**：不检查风格、命名、导入顺序、复杂度，也不做类型分析；
规则集有限。**完整能力（ESLint + @typescript-eslint + Prettier + Ruff）仍缺失**，
已登记在历史工具链缺口清单中，引入需要单独卡（会新增依赖）。

## D2 · test 入口：编排，不合并、不阉割

**背景**：根上**没有** `test` 脚本；服务端 pytest 与三个前端套件只能各自手敲。

**选择**：`scripts/run-tests.mjs` —— 先 `pnpm -r test`（每个包自己的 vitest/jsdom 配置与
全局状态，套件间不共享），再在 `apps/server` 跑 **pytest 全量**（默认 41 个测试文件 / 622 条）。
任何一步非 0 立即停止并原样传播退出码。

**解释器**：优先 `apps/server/.venv/bin/python`，其次 `PYTHON`/`python3`；`pytest` 不可用时
**明确失败**（exit 2）并给出安装命令 —— 不静默跳过服务端。

**本地快跑**：`node scripts/run-tests.mjs --server-scope=core` 跑 10 个核心文件（健康/启动/鉴权/
钱包/账本/结算/队列/生成/画布校验）。它是**子集**，只用于迭代，不能替代全量验收。

## D3 · 容器：默认只绑回环，隔离靠可覆盖的命名

**背景**：`env_file: .env` 是硬依赖（没有 `.env` 时 `up` 直接失败）；端口默认 `0.0.0.0`；
容器名 `huabu-server`/`huabu-worker`、卷名 `huabu-data` 硬编码 —— 隔离验收会撞真实部署。

**选择（只改 `docker-compose.yml`，不动 Dockerfile / 账务 / 宿主）**：
1. `env_file` → `{path: .env, required: false}`：正式部署照旧用 `.env`；隔离验收可以不落地密钥文件。
2. 两个服务都加 `JWT_SECRET: ${JWT_SECRET:-}`：shell 优先，其次显式 `--env-file`，未指定该参数时才读项目 `.env`；
   两者都没有时容器里是空串，服务端仍按"未配置 JWT 密钥"拒绝启动，**不产生默认口令/默认管理员**。
3. 端口 → `"${HOST_BIND:-127.0.0.1}:${HOST_PORT:-8000}:8000"`：**默认只绑回环**。
   对外提供服务必须显式 `HOST_BIND=0.0.0.0`（README 已写），不把 `0.0.0.0` 叫"安全默认"。
4. 容器名前缀 `HUABU_CONTAINER_PREFIX`（默认 `huabu`）、数据卷名 `HUABU_DATA_VOLUME`
   （默认 `huabu-data`）：默认值不变，隔离时覆盖即可不碰 `huabu-data`。
5. 镜像标签仍是字面量 `huabu/server:latest`：`deploy/tests/test_worker_deployment.sh` 有断言
   依赖它，本卡保留正式编排的标签；README的临时测试编排另换唯一测试标签并设置 `pull_policy: never`，避免改写共享标签。Codex的宿主验收另外使用隔离rootless daemon。

**验证**：`deploy/tests/test_worker_deployment.sh` 在本卡改动后重跑：**95 通过 / 0 失败 / 1 跳过**。
`docker compose up` 由 Codex 在隔离 rootless Docker 上验收（见下方 D6 边界）。

## D4 · 队列继续用 SQL，不引入 Redis

`apps/server/app/task_queue.py` 是 SQL 行 + 租约 + 心跳 + owner fencing 的持久队列，
`docker-compose.yml` 里没有 redis 服务。本卡不引入 Redis/专业队列；后续是否迁移须单独卡与证据，不写成永久放弃默认栈。
七项业务护栏按 `docs/brief.md` §3 全部待测；队列实现与压测结论另外记录。

## D5 · 禁区：本卡只登记，不删除（**历史 · 已被用户纠正推翻，不再执行**）

> 2026-11-01 用户纠正后，本节作废：侧栏、工作台、节点与多语言界面**不删**。保留原文仅作追溯。

App（Electron）、工作室/全能创作台、多语言三块按 v2 归入禁区，但**本卡没有删除任何文件**。
删除会牵动 client 构建脚本、服务端 CORS 契约与文档证据，必须按"每卡 ≤15 文件"逐张清理，
清单见历史「禁区候选清点」（已归档作废）。父卡 Step 0 的删除总验收**不因本卡结束而完成**。

## D6 · 验收边界：谁做什么

- **DeepSeek 侧**：只改允许清单内的文件；不碰 Docker 宿主（权限/daemon/系统服务/凭据）、
  不读真实 `.env`、不恢复/不碰 stash、不 commit。
- **Codex 侧**：架构/验收/commit；容器验收在隔离 rootless Docker 上执行，方式是把 compose
  复制到独立临时项目目录、`build.context` 指向仓库，避免 compose 自动载入仓库真实 `.env`；
  随机 `JWT_SECRET` 只注入测试容器且不输出。
- Codex 已完成隔离 Compose 启动与 HTTP 探活；固定四命令的独立顺序复跑完成后，再由 Codex 回填结果。

## D7 · 运维/开发用的 CLI 与 MCP 只在源码里，不发布、不安装；普通员工用后台 Web UI

**背景**：`tools/huabu-cli/`（37 条能力，含 7 条 admin 危险操作）是给运维与 AI Agent 做功能验收的工具。
2026-11-30 讨论过三件事：要不要打包装进安装包、要不要给普通员工、要不要另做发行版。

**决策（用户 2026-11-30 定）**：

1. **只在仓库源码内存在**。不发 npm 包、不打进桌面安装包、不写 PATH、不提供下载。
2. **开发和测试时**：克隆仓库 → `node tools/huabu-cli/huabu.mjs <域> <动作>`（零第三方依赖，无需 `pnpm install`）；
   MCP 同理，配置里指向仓库内的 `mcp.mjs`。
3. **普通员工临时要用 → 不提供**，直接让他们用可视化后台（`/admin`）。后台才是员工的产品面，
   CLI 不是给"临时用一下"的人设计的：它要 token、要命令行、危险操作还要求 `--yes`。
4. 与「创作者插件」严格区分：创作者插件（`tools/creator-plugin/`）是**产品**，随应用分发、
   只留创作者能力、走用户级 `hb_` key；运维 CLI 是**开发工具**，走 JWT、含 admin 能力。
   两者不共用凭据文件（`~/.config/huabu/token.json` vs `~/.huabu/plugin-key.json`）。

**理由**：给员工发 CLI 等于把 `admin_users_adjust_credits`、`admin_models_toggle` 这类命令交到
非运维手里，权限靠"他们不会用"来保证是不成立的；而有心改库/自动化的人本来就能拿到源码。

**边界**：这条只约束"分发形态"。CLI 的能力、测试（121 例）、`acceptance.sh`、`coverage` 都保留，
开发与本机验收继续用它。详见 [mcp-and-cli.md](mcp-and-cli.md)。
