# Preflight：上线前置条件（当前真实状态）

> 只写**现在真实**的状态。没有真实供应商 Key、没有成本核算、没有合规材料、没有可核验的
> 种子用户、没有支付沙箱的项，一律标**红**；不用估价、模拟数据或"能力已具备"凑绿。
>
> 主表就是卡片要求的**五项**：模型供应商 / 成本 / 合规 / 冷启动 / 支付。
> 每项**只用三色**：🟩 绿（已验证通过，有可复现证据）｜🟨 黄（部分具备但未闭环）｜🟥 红（未实现/无证据，上线阻断）。
>
> 工程验证（四命令、容器、CI、备份演练等）**不在主表**，单列在下面「工程验证另表」，
> 免得把"本机跑通"混进"能上线"。

## 一、主表：五项上线前置

| 编号 | 前置项 | 色 | 当前事实（可核验） | 建议 / 转绿条件 |
|---|---|---|---|---|
| F1 | 模型供应商（主备图像 API） | 🟥 | 已有多协议适配器 `apps/server/app/providers/` 与 mock 回归；本轮未做真实调用，未提供可核验的主备价格/并发/延迟/中文表现证据 | 选主备各1家，取得当前报价与限额，跑相同中文商品图样例并记录耗时、产物、失败切换；不新增视频验证目标 |
| F2 | 成本 | 🟥 | `apps/server/app/config.py` 有积分汇率，后台有倍率；本轮未取得可核验的真实账单、定价与毛利核算 | 按真实图片账单与用户交付张数核算单图/单用户成本，验证成本占均摊收入<30% |
| F3 | 合规 | 🟥 | 仓库未发现提示词/产物内容审核接入；备案主体、内容标识、隐私/用户协议及适用性材料未提供，本卡不作法律结论 | 核查目标服务的适用要求并取得材料；第一版接内容审核，真实上线前另行审核；测试通过不代替合规证据 |
| F4 | 冷启动 | 🟥 | 未提供可核验真实用户/反馈；已核验数0不等于真实人数0。尚无20个原创成套场景与前100用户渠道记录 | 建立原创场景和获客渠道记录；M2完成先5名真实用户反馈，再安排M3；M5需20名真实用户任务记录 |
| F5 | 支付 | 🟥 | `apps/server/app/routers/billing.py` 为人工充值；未发现在线订单/回调/沙箱集成 | 先算力包订单、幂等/退款与沙箱对账；真实支付上线前由用户确认，不自动选择或签署商户协议 |

## 二、工程验证另表（不进主表，颜色口径同上）

| 编号 | 工程项 | 色 | 当前事实（可核验） | 备注 / 建议 |
|---|---|---|---|---|
| E1 | 四命令全量门禁（typecheck / lint / test / build） | 🟩 | 已通过 GitHub Actions [run #50463551113](https://github.com/SilverKurali/huabu/actions/runs/50463551113)（提交 `cf972b6`，4/4 作业 exit 0）完成干净环境全链实测：`pnpm typecheck`、`pnpm lint`、样式合约守卫、工作台桥接与创作者插件同步校验、双套 MCP 100% 路由覆盖、shared/admin/client 构建与 Vitest+Electron 单测、服务端 SQLite 全量 pytest（19m3s）及 PG16 迁移与核心高危套件（4m20s）；2026-12-19 本机复跑 `pnpm lint` exit 0（自检 8 TS + 2 Python 样例，扫 722 TS/JS + 129 Python，0 违规） | `lint` 仍为零依赖 AST 规则集，不等于 ESLint/Ruff（见 `docs/decisions.md` D1） |
| E2 | 容器（隔离 rootless Docker 起 API + worker） | 🟩 | Codex 实测：Compose 5.6.0 + Docker 29.8.2（rootless）；compose 复制到 `/tmp/work5-step01-docker/project`、仅把 `build.context` 指向仓库、`--env-file` 用独立空文件；`docker compose -p work5-step01 up --build --wait` **exit 0**；`ps` 为 server `running/healthy`、worker `running`（worker 无探针，**不能**写 healthy）；两容器 restart=0；共用 `work5-step01-test-data`；API 只绑 `127.0.0.1:18016`，worker 无宿主端口；`GET /api/health` = 200 `status ok`，`GET /admin/` = 200 | 镜像构建物与容器由 Codex 清理；DeepSeek 侧未执行 `up` |
| E3 | CI（提交即跑四命令） | 🟩 | 已引入 `.github/workflows/ci.yml`（push/PR 覆盖 `master` 与 `rust/port`，支持 `workflow_dispatch` 按需全量 PG16）；GitHub Actions 首轮全绿运行 [run #50463551113](https://github.com/SilverKurali/huabu/actions/runs/50463551113)（提交 `cf972b6`，exit 0）：`static-and-cli`（1m35s，含 typecheck/lint/样式守卫/桥接同步/CLI 与创作者插件单测/插件同步/双套 MCP 100% 覆盖）、`web-build-and-test`（12m39s，shared+admin+client 构建与 Vitest+Electron 单测）、`server-sqlite`（19m3s，全量 pytest）、`server-postgres`（4m20s，PG16 迁移与核心高危套件）全部通过；`rust/port` 已 fast-forward 合并至 `master`（`9162cf7`） | 四作业并行门禁已在 `rust/port` 与 `master` 就绪；`workflow_dispatch` 可勾选 `full_pg_suite` 跑 PG16 全量套件 |
| E4 | 安全默认（无默认管理员 / 无默认凭据） | 🟩 | `apps/server/app/schema_init.py` 只建表、`apps/server/app/main.py:42` 启动序列不建用户、`apps/server/app/create_admin.py` 需显式账号、`apps/server/app/config.py` 对占位/过短 `JWT_SECRET` 拒绝启动；容器环境里 `JWT_SECRET` 缺失时为空串 → 拒绝启动 | 无默认公网管理员/默认口令；首个管理员只能 CLI 或后台创建 |
| E5 | 数据边界（不碰真实 `huabu-data`） | 🟩 | 卷名可覆盖（`HUABU_DATA_VOLUME`），Codex 实测使用 `work5-step01-test-data`；README要求核对卷/容器的项目标签后再 `down -v`，并采用唯一测试镜像标签；Compose文件头仅引用这一完整流程 | 正式部署卷仍是 `huabu-data`，验收过程不得触碰 |
| E6 | 备份与迁移演练（真实规模库副本） | 🟨 | 已有 `apps/server/app/migrate.py`（SQLite + PG16）与 `deploy/tests/test_worker_deployment.sh` 沙箱场景（95 通过 / 0 失败 / 1 跳过）。2026-12-19 在隔离临时目录 `/tmp/huabu-migrate-drill` 实测完整「备份 → 迁移 → 幂等 → 回滚 → 复迁」演练（按 `OLD_CORE_DDL` 建 14 张旧核心表并写入 1,011 行合成业务数据，315,392 B，`PRAGMA integrity_check=ok`，演练后已清理）：① `--dry-run` exit 0，文件 SHA-256 零变化、0 备份；② 首次迁移 exit 0，自动经 backup API 生成 `.bak-*` 并通过完整性与行数校验，升级至 46 表（+32 表/+27 列/+6 索引），全部 1,011 行原列数据逐行 SHA-256 100% 保留且新列默认值正确；③ 二次运行 exit 0（`already up to date`，无多余备份、schema 零变化）；④ 用 `.bak-*` 覆盖回滚后 `integrity_check=ok`、14 表 schema 与 1,011 行逐行 SHA-256 与迁移前快照 100% 一致（且与 `.bak-*` 逐字节一致），随后复跑 `app.migrate` exit 0 且 46 表 schema 与首迁完全一致。**未触碰真实 `apps/server/data/huabu.db`，仍缺真实生产规模库副本演练**（PG 多进程并发迁移亦未压测） | 合成旧库全流程回滚演练已闭环，但按本表口径仅当在脱敏后的**真实生产规模库副本**（SQLite 或 PG `pg_dump` 副本）上复跑备份 + 迁移 + 回滚并留存日志后才转绿 |

## 三、验收边界（如实记录）

- DeepSeek 侧**没有**执行容器 `up`：本机 `docker` 缺 compose 插件、`docker.sock` 属于 `root:docker`
  且当前用户无权。本卡不改宿主权限/daemon/系统服务/凭据，只改 `docker-compose.yml` 文件本身。
- 隔离验收由 Codex 按上面 E2 的方式执行：独立临时目录 + 显式空 `--env-file` + compose 不落仓库，
  因此**不会读到仓库真实 `.env`**；随机 `JWT_SECRET` 只注入测试容器，不打印、不落盘。
- `docker-compose.yml` 的发布地址默认 `127.0.0.1`（仅回环）；对外提供服务必须显式
  `HOST_BIND=0.0.0.0` 或具体网卡地址，已在 `README.md`「对外提供服务」写清。
- `deploy/README.md` 已于 2026-12-19 同步更新：补齐 Docker Compose 默认回环绑定 `127.0.0.1` 与显式 `HOST_BIND=0.0.0.0` 说明、PostgreSQL 迁移能力与无本地备份文件边界、双套 CLI/MCP 入口及 `/docs` 默认关闭事实。
