# AGENTS.md — 画布（huabu）仓库工作指南

> 面向在本仓库工作的 AI Agent 与贡献者。**当前 HEAD 与提交数不写在这里**
> （每次改动都会漂移），一律用 `git log -1 --oneline` 现查。
> 仓库文档冲突时按此顺序取信：本文件 → `README.md` → `design/contract/DESIGN.md` → `docs/specs/` → 其余。
> 早期历史讨论中的「删功能 / 禁区清理」方案已废止，**不再执行**。

## 1. 项目是什么

画布（huabu）是节点式 AI 创作平台：用户在无限画布上摆节点（文本 / 图片 / 音频 / 视频 / 转文字 / 剧本 / 角色卡 / 导演台），
连成生成流水线，面向 **AI 短剧 / 漫剧 / 小电影创作**。产品白标、可私有化部署；运营方在自己服务器上管理供应商、模型、积分与用户。

- 产品方向：在既有完整功能上**加功能、完善页面**，对齐 LibTV 类产品的功能与体验；不复制其代码、素材、品牌、文案。
- 客户端不持有供应商 Key，不参与积分结算；Key 只在服务端。
- UI 文案简体中文，代码标识符英文。
- 视觉：石墨中性表面 + 单一品牌青 `#04caf6`；不做渐变、玻璃拟态、装饰性发光。

## 2. 仓库结构

```
apps/client/            Electron 桌面客户端（Vite + React 19 + React Flow 12 + zustand）
apps/server/            FastAPI 服务端（Python，含 Dockerfile；托管 /admin 与构建产物 admin_dist）
apps/admin/             管理后台（Vite + React 18 + antd 5）
packages/shared/        前后端共享：类型、主题令牌、节点通道映射
integrations/studios/   两套 WASM 工作台的固定版本拉取 / 校验 / 补丁 / 桥接构建
design/contract/        设计合约 DESIGN.md + tokens.css（唯一设计事实源）
docs/                   specs（功能契约）、mcp-and-cli、preflight、decisions、studios
deploy/                 裸机安装 / 卸载 / 打包 / 容器验收脚本与客户部署手册
scripts/                根门禁编排（lint、test）、样式守卫、隔离预览等
```

对标同类产品仅用于功能体验参考，严禁复制其代码、素材、品牌或专有目录数据。

## 3. 本地开发

环境：Node >= 22（本机 24.x）、pnpm 12.11.2、Python 虚拟环境 `apps/server/.venv`。

```bash
pnpm install
# 首次：cd apps/server && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

### 3.1 全栈四进程（生成任务必须有 worker）

```bash
cd apps/server && .venv/bin/uvicorn app.main:app --reload --port 8000   # API
cd apps/server && .venv/bin/python -m app.queue_worker                  # 队列 worker，必起！
pnpm --filter @huabu/client dev                                         # 客户端 5173
pnpm --filter @huabu/admin  dev                                         # 后台  5174
```

- **少一个 worker，所有生成任务永远停在「排队中」**；改后端代码必须重启 uvicorn（Vite 侧有 HMR）。
- 客户端默认 API 地址 `http://localhost:8000`（可用 `VITE_API_BASE` 覆盖）。
- 仓库**无默认管理员或默认口令**：首个管理员账号需通过 `apps/server/app/create_admin.py` 创建（或使用下方隔离预览生成临时账号）；免费额度每日 07:00 发放 40，07:00 前免费通道关闸是设计行为。
- `pnpm dev` 只并行起 pnpm 包（client + admin），不含 Python 服务端与 worker。

### 3.2 隔离预览（合成数据 + 离线 mock，不读真实 `.env`）

```bash
pnpm preview:admin api --demo --data-dir /tmp/huabu-demo       # 构建本次 admin 后托管，:8016/admin
pnpm preview:admin worker --demo --data-dir /tmp/huabu-demo    # 同一数据目录
pnpm preview:admin credentials --demo --data-dir /tmp/huabu-demo
pnpm --filter @huabu/client exec vite --host 127.0.0.1 --port 5187 --strictPort
```

- `--demo` 与 `--data-dir` 必填；数据目录必须是空目录或已带 `demo-state.json` 的目录，拒绝覆盖与符号链接。
- 只监听回环地址；子进程用白名单环境并在数据目录内 import `app`，不会读到 `apps/server/.env`。
- 客户端传参必须用 `exec vite`（`pnpm … dev -- --port` 会被当脚本参数，仍起在 5173）。

## 4. 门禁与验证

提交前基线：根目录四条命令逐个退出码 0。

```bash
pnpm typecheck   # pnpm -r typecheck：client / admin / shared
pnpm lint        # scripts/lint-workspace.mjs：零依赖语法树规则检查（不是 ESLint/Ruff）
pnpm test        # scripts/run-tests.mjs：各前端包套件 + 服务端全量 pytest
pnpm build       # pnpm -r build：只构建 client + admin 两个 Web 前端，不产出 Electron 安装包
```

补充入口与约束：

```bash
pnpm test:web                                     # 只跑前端/共享
pnpm test:server                                  # 只跑服务端 pytest（全量）
node scripts/run-tests.mjs --server-scope=core    # 服务端核心子集，本地快跑，不替代全量
pnpm --filter @huabu/client exec vitest run --maxWorkers=2   # 单跑客户端（推荐）
pnpm --filter @huabu/admin exec vitest run --test-timeout=60000
pnpm --filter @huabu/client test:electron         # 动 Electron 壳时
```

- 服务端全量 pytest 约 13 分钟（2026-12-02 记录：1951 passed / 14 skipped；SQLite 785s。跳过数从 4 涨到 14
  是 `tests/test_migrate_pg.py` 的 10 条在没设 `HUABU_TEST_DATABASE_URL` 时整文件 skip，属预期）。**不要用 `| tail` 判断退出码**；
  重定向到日志单独取码（或 `${PIPESTATUS[0]}`）。
- 客户端全量 vitest 会拉起大量 jsdom 进程，在 32G 机器上触发过内核 OOM killer。单跑加 `--maxWorkers=2`，
  不要手动把 client 与 admin 的完整套件并行跑；偶发失败先单独重跑该文件再判定。
- 最近记录（2026-12-02）：admin 32 文件 / 318 条（案例审核页新增）、server **1951 passed / 14 skipped**
  （SQLite 785s）；client 与 shared 本轮未跑全量（只跑改动目录，见各提交正文）。
- 在 PostgreSQL 上跑服务端全套：`HUABU_TEST_DATABASE_URL=postgresql://user:pass@host/db .venv/bin/python -m pytest -q`
  （夹具见 `tests/conftest.py` 的 `_external_db_engine`，会先 drop/create 全表再 TRUNCATE 复用）。
  ✅ `app/migrate.py` 支持 SQLite 与 PostgreSQL 的旧库增量迁移（PG 侧有 10 条集成测试
  `tests/test_migrate_pg.py`，需 `HUABU_TEST_DATABASE_URL`，未设则整文件 skip）。
  PG **多进程并发**迁移未压测；PG 不生成备份文件（整轮 DDL 单事务，失败即回滚）。

改动 UI / 主题 / 工作台时通常还要跑：

```bash
node scripts/check-client-styles.mjs                 # 设计令牌与样式合约守卫（exit 1 = 违规）
node --test scripts/check-client-styles.test.mjs     # 守卫自身的变异测试
pnpm --filter @huabu/client studios:verify           # vendor 固定版本校验 + shims + 桥接一致性
node integrations/studios/build-bridges.mjs --check
git diff --check
```

验证诚实性（硬规则）：

- 只写实际跑过的命令与真实退出码；失败就是失败，不把非 0 写成通过，不用 mock / 测试通过率冒充业务指标。
- 验收项只写可执行命令或可观察断言；未复跑的不勾选；不提前宣布「全绿」。
- 定性词（「流畅」「好看」）要翻译成尺寸、计数、行为断言或截图对照。

## 5. 架构地图

### 客户端 `apps/client/src`

- 画布状态：`store/canvas.ts`（zustand，节点/边/持久化/DTO 映射）、`store/flowFile.ts`（导入导出）、`store/draft.ts`、`store/templates.ts`。
- 画布 UI：`canvas/Canvas.tsx` 及 `canvas/nodes/`、`Dock.tsx`、`SidePanel.tsx`（对话 AgentPanel + 大纲分组）、
  `TopBar.tsx`、`RunBar.tsx`、`placement.ts` / `autoLayout.ts`、`connection.ts`（连线合法性唯一来源）。
- 生成链路：`runnerStore.ts` / `runner.ts`（单发、批量、失败与下游重跑）、`runGuards.ts`（占位提示词等拦截）、
  `reconcileTasks.ts`（刷新后对账旧任务）、`balances.ts`（walletGate 与服务端扣费语义对齐）。
- 通用组件：`components/Select.tsx` 是唯一下拉实现（**原生 `<select>` 已弃用**）；`FormDialog` + `useDialogFocus`
  是弹窗/确认/告警唯一实现（生产代码禁 `window.alert/confirm/prompt`）。
- 工作台：`studios/` 用 iframe 跑固定上游版本的 WASM 中文派生构建（PhotoCraft 0.17 / FilmCraft 0.14），
  `bridge/` 协议与 RPC、`host/` 宿主壳、`sync.ts` 与素材库联动、`director3d/`（Three.js 0.184 的 3D 导演台，
  含模型导入导出与画布联动）。
- Electron 壳：`apps/client/electron/`（协议、导航、导出授权）；`pnpm build` 不产出安装包，打包需显式 `electron-builder`。

### 服务端 `apps/server/app`

- 入口 `main.py`；路由在 `routers/`（auth、canvas、generate、library、upload、media、billing、admin、admin_agent、
  admin_providers、prompt、share、skills、cases、characters、courses、forum、announcements、messages、reports…）。
- 数据：`models.py`、`schemas.py`；空库启动 `schema_init.py` 建表；旧库启动自动迁移走 `migrate.py`
  （fail-closed 校验 + 备份 + 原子 DDL + 幂等，server/worker 并发用 `fcntl` 串行）。
- 生成与计费：`generate.py` 预扣 → `task_queue.py`（SQL 为唯一事实源）→ 独立 `queue_worker.py` 领取执行 →
  `worker.py` 调供应商 → `settlement.py` 结算 / 退款；`wallet.py`（免费 + 付费双钱包，免费兜底半价）、`ledger.py`、`pricing.py`。
- 供应商：`providers/base.py` 的 `ADAPTERS`（minimax、dashscope、volcengine、chat_completions、anthropic_messages、
  responses、sapiens、liblibai）；Provider / ProviderKey / Model 三表；`keypool.py` 最久未用优先、失败冷却 90s。
- 管理 Agent：`admin_queries.py`（只读白名单）+ `admin_actions.py`（动作白名单），走「提案 → 人工确认 → 审计」管线；
  **Key 明文与 password_hash 绝不进对话、提案、审计**。
- 主题：`apps/server/theme/default.json` 与 `packages/shared/src/theme.ts` 是品牌事实源；后台复用 shared 的 `mergeTheme`。

### 管理后台 `apps/admin/src`

antd 5 页面在 `pages/`，主题走 `AdminThemeProvider`；`apps/server/admin_dist` 是 git-tracked 的历史构建，
改后台后要么用 `pnpm preview:admin api`（先构建本次产物），要么显式设 `HUABU_ADMIN_DIST=apps/admin/dist`，
否则页面还是旧版。

### 共享包 `packages/shared`

类型（`NodeKind` 等）、主题令牌、节点通道映射。`src/nodeKind.ts` 与服务端 `app/node_kinds.py` 是**同义实现，
必须同时改**（如 `script` / `director` 借 text 模型、`character` 走 image 通道），否则「前端能选、后端 400」。

## 6. 约定与硬约束

1. **不删功能**：侧栏（对话/大纲/分组）、Agent、模板、PhotoCraft/FilmCraft、任何 NodeKind 都不授权删除；
   「先删再重做」的卡片一律退回。对标竞品只加功能、改体验。
2. **Git（2026-11-29 用户改规矩）**：
   - **每一步一提交**：每完成一个可独立验证的改动（一个组件、一个接口、一个页面的一个交互、一次样式收口）就立即 `git add` 对应文件并 `git commit`，**不要攒着**。一卡一提交是下限，实际按"一步一提交"执行——宁可多笔小提交，也不许把一整天的工作堆在工作树里。
   - **提交记录不许落下**：当天做过的改动必须在当天进入 git 历史；提交前若工作树里还有别人/自己上一轮的改动，一起按主题拆开提交，不允许"忘了提交就直接覆盖"。
   - **提交信息**：`feat|fix|chore(scope): 中文摘要`，摘要写清"改了什么、为什么"；需要时正文补验证方式（跑过的命令与退出码）。不在提交信息里写 `[skip ci]`。
   - **仍然需要明确授权**：`push`、`reset`、`checkout`、`clean`、`stash`、改写历史、force push 一律要用户明确说才做；`add`/`commit` 属于上面"每一步一提交"的常规动作，**默认执行**。
   - **排除项**：本机编辑器/AI 代理私有配置（如 `.zcode/`、`.vscode/`、`.idea/` 等，已由 `.gitignore` 忽略）、二进制构建产物、`node_modules`、虚拟环境不进提交。
3. **不触发真实生成 / 真实模型调用 / 扣费**，除非用户对验收范围与费用口径明确授权；自动化测试一律 mock 或离线。
4. **不读真实 `.env`、供应商 Key、业务库、用户素材目录**；不使用 sudo；不自动清空回收站；
   不在用户的真实项目里做缩放类验收（视口会被自动保存成默认值）。
5. **浏览器验收只用 Agent 自带的内置浏览器**，绝不打开或控制用户自己的 Chrome。
6. **验证诚实**：真实退出码、真实日志；N 项通过就写 N 项；没验证的写「未验证」，不写「应该没问题」。
7. **设计系统**：颜色只来自 CSS 变量；品牌青只有 `#04caf6` 一个强调色，每屏可见强调不超过 2 处；
   弹窗背景用 `--surface-raised`/`--surface-panel`；改 UI 前读 `design/contract/DESIGN.md`。
8. **不做占位 UI**：节点类型只有生成链路真正可用时才出现在菜单；新 NodeKind 必须同时更新前后端通道表与测试。
9. **数据库变更**：新表/新列必须同步 `app/migrate.py` 的 `V_NEXT_COLUMNS`、`tests/test_migrate.py` 的
   `EXPECTED_NEW_TABLES`/`EXPECTED_NEW_COLUMNS`、`tests/test_queue_migrate.py` 的 additions 集合，否则启动迁移会 fail-closed。
10. **依赖**：不为了绕过类型错误加依赖；新增依赖先说明理由并获同意（仓库刻意没有 ESLint/Prettier/Ruff）。

## 7. 已知坑

1. `main.py` 的 `http_exception_handler` 会把 `HTTPException(detail=dict)` 直接展开返回，错误码在 `r.json()["code"]`，
   不在 `r.json()["detail"]["code"]`。
2. `captcha.verify_captcha` 是消费型（一次性 pop）；测大小写不敏感要分两次生成。
3. Uuid 主键：`session.get(Model, id)` 传字符串会 `StatementError`，必须 `uuid.UUID(id)`。
4. 客户端节点测试里图片/视频节点有 4 个 combobox（模型/比例/分辨率/时长）；用 `selectHelpers` 或
   `getByRole('combobox', { name: '生成模型' })`，别裸用 `getByRole('combobox')`。
5. 原生 `<select>` 禁止再用于主题化 UI；测试用 `src/test/selectHelpers.ts`，不要 `fireEvent.change`。
6. `apps/server/admin_dist` 是跟踪的旧构建：改 admin 不重建就看不到新页面。
7. `SubmitRequest.size` 默认空串 = 未指定；视频适配器不要把任何非空 size 当「用户选了」；图片默认档由 worker 构造。
8. 免费兜底双端同式：服务端 `wallet.free_fallback_cost`（免费单价 ×0.5 向上取整、至少 1 分）与客户端
   `balances.freeFallbackCost` 必须一起改；`walletGate` 语义（窗口未开拦 / 免费不足+付费够则放行 / 双不足拦）对齐 `generate.py`。
9. 占位提示词单一来源：`store/templates.ts` 的 `PLACEHOLDER_PROMPTS` 同时被模板与 `runGuards` 引用；
   新增模板占位语必须加进集合，否则占位文案会被当真生成。
10. admin 的 `Typography.Text ellipsis` 不支持 `{rows, expandable, symbol}`（TS2353），多行折叠用 `Typography.Paragraph`。
11. `main.py` 里被注释的 `openapi` 路由是恢复开关；恢复时同步删 `tests/test_openapi_keys.py` 顶部的 `pytestmark` skip。
12. 对外 API Key（`openapi`）已下线（R98），不要擅自恢复。
13. `pnpm build` 会重写 `apps/client/public/studios/**` 的时间戳（内容不变），不要误判为有人改文件。
14. Vite 偶尔下发缓存旧模块；页面行为不符时先 touch 改动文件或重启 dev server。
15. 若宿主机当前用户无 Docker socket 权限（非 docker 组、无 rootless context），容器验收需在具备权限的环境或 rootless/podman 环境执行，不要假设默认可用。
16. **PostgreSQL 建表必须按依赖序**：`migrate.py` 的 `plan.tables_to_create` 是字母序，SQLite 不校验
    `CREATE TABLE` 里的外键目标所以一直没暴露；PG 会当场 `relation "…" does not exist`。已由
    `_create_order()` 按 `metadata.sorted_tables` 处理，但以后写别的 PG 建表路径同样要注意。
17. PG 旧库迁移**没有文件备份**：整轮 DDL 在单条事务里，失败即整体回滚，日志里 `POSTGRES_NO_BACKUP_MESSAGE`
    那句固定文案是唯一交代（改文案会让测试跟着挂）。

## 8. 当前状态

> **本节不写 HEAD、不写提交数、不按日追记**——那些每次改动都会漂移，抄在这里必然过期。
> 判断"现在到哪了"一律用 `git log -1 --oneline`、`git status --porcelain`；
> 本节只写**会持续成立的事实**与**长期状态**。

- 工作树提交前应保持干净（本地编辑器与 AI 工具状态目录均已纳入 `.gitignore`）。
- 已落地并持续有效的功能面（按领域，细节看 `git log` 与第 9 节文档）：
  UI/UX 收口与弹窗范式统一；PostgreSQL 16 兼容（含旧库增量迁移 `migrate.py`）；
  案例发布（用户发布 → 运营审核 → 陌生人插入工作流）；亮色白标可读性（`--brand-ink`）；
  `apps/server/rust/` 四个 PyO3 crate（两个已接入运行路径，四个 `rust-anything gate` 全绿，见 `apps/server/rust/RUST-PORT.md`）；
  管理后台工作台 / 用量 / 账本体检 / 任务日志 / 模型 / 免费额度六页；
  创作者插件（`tools/creator-plugin/`，单一来源是服务端 `/download/huabu-plugin.mjs`）与运维 CLI/MCP（`tools/huabu-cli/`）；
  任务取消链路（用户自助 + 运营代取消）；桌面端三端构建与增量自动更新。
- 未验证 / 已知边界（不得写成「已通过」）：
  - PG **多进程并发**迁移未压测（单进程 advisory lock 有测试）；PG 旧库 v1 形状由元数据剪枝模拟；
  - 多进程 uvicorn 下的限流与 `last_used_at` 节流未压测；
  - 真实供应商取消时序、真实支付、Windows / macOS 物理机 GUI 实机交互未在自动门禁中覆盖。

## 9. 文档索引

| 文档 | 用途 |
|---|---|
| `README.md` | 产品说明、架构目录、部署方式、桌面端发行与增量更新、许可与质量门禁 |
| `docs/mcp-and-cli.md` | 运维 CLI / MCP 与创作者插件的双套架构、能力表、验收方式、安全红线 |
| `apps/server/rust/RUST-PORT.md` | 4 个 PyO3 crate 的取舍、实测数据、接入三坑、回退开关 |
| `design/contract/DESIGN.md` + `tokens.css` | 设计合约：令牌、色彩角色、组件与白标规则 |
| `docs/specs/` | 各功能模块的契约文档（做功能前先查有没有既有契约） |
| `docs/studios/director3d-capabilities.md` | 3D 导演台能力与画布联动说明 |
| `docs/preflight.md` / `docs/decisions.md` | 上线前置检查五色表、核心工程决策记录 |
| `integrations/studios/README.md` | WASM 工作台固定版本拉取、校验、补丁与桥接构建 |
| `tools/huabu-cli/README.md` | 管理员/运维 CLI 与 MCP 实现细节与验收清单 |
| `tools/creator-plugin/README.md` | 创作者单文件插件用法与 AI 客户端接入指南 |
| `deploy/README.md` | 客户视角部署手册（安装、升级、迁移、安全默认） |
