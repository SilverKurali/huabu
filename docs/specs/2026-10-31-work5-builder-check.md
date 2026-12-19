# Work5 Builder-Check：长任务恢复与持久队列

> 历史调研快照，记录基线226aac1上的建议，不是最终运行契约。最终采用SQL队列、独立worker、提交不确定时明确失败并幂等退款，不提供人工挂起决议或生产内联worker。字段、命令、退款策略与验收以[worker契约](2026-10-31-worker-contract.md)与[队列契约](2026-10-31-work5-queue-contract.md)为准；下文相反的建议均未采用。

- 会话名：**Work5 长任务恢复与持久队列**
- 分支：`codex/canvas-flow-reliability` @ `226aac1`（只读核查，未建分支/未提交/未推送、未改产品代码）
- 定位：**设计阶段的可行性 builder-check**，等 `docs/superpowers/specs/2026-10-31-reliable-jobs-and-studio-language-design.md` + 计划落地通知后才写代码。
- 范围：server 任务执行 / 供应商恢复 / 迁移 / 对应 tests / 新增部署文档；client studios、admin、既有钱包规则不在本轮。

---

## 1. 结论

**可行**，而且这个仓库的"地基"比预期好：幂等退款、原子占位、短写事务授权、显式迁移器都已经存在且被测试覆盖。
真正的成本不在"新建队列"，而在 **把三处现成的、形状正确的原语串成一条可恢复管线**，并诚实标注一个不可消除的不确定窗口。

判断依据（代码事实，非推测）：

| 事实 | 位置 | 对本设计的意义 |
|---|---|---|
| 执行是进程内 `BackgroundTasks` | `app/routers/generate.py:230` `background.add_task(run_generation_task, str(task.id))` | 请求进程即执行进程；重启 = 任务蒸发。必须一次性切掉 |
| 领取已是原子条件 UPDATE | `app/worker.py:194-204`（`where(status=="pending")` + `rowcount!=1` 即退出） | 这就是队列 claim 的雏形，可升级为带租约的 claim |
| 启动即"全杀+退款" | `app/main.py:44` → `app/worker.py:385-419` | 多 Web 进程 / worker 重启都会误伤活任务；pending 也被判死（本可继续） |
| `provider_task_id` 列存在但**从未写入** | `models.py:193`；全仓唯一写入点 `tx.py:116` 写 `None` | 异步供应商的提交 ID 完全没落库 → 重启后既拿不回产物也不该退款 |
| 四个异步适配器都是"submit→进程内 while 轮询→返回" | `minimax.py:62-111`、`dashscope.py:83-127`、`volcengine.py:93-137`、`agnes.py:165,207-255`；`task_id` 只是局部变量 | 必须拆成 `submit_*` / `poll_*` 两段，ID 立即持久化 |
| 轮询有 deadline（非无限悬挂） | minimax 900s、dashscope 300/900s、volcengine、agnes | deadline 由"进入 poll"起算，重启后无法续算 → 需要 `submitted_at + poll_after` 由 DB 派生 |
| 退款幂等由唯一约束兜底 | `models.py:255-257` `uq_ledger_ref_kind` + `ledger._existing()`；`recover_orphan_tasks` 条件 UPDATE 抢占 | 已有 `test_recovery_twice_refunds_once`、`test_recovery_reports_zero_net_charge` 覆盖，**不需要重做** |
| 短写事务原语现成 | `tx.ensure_write_transaction`（SQLite `BEGIN IMMEDIATE` / PG 行锁）、`tx.assert_not_in_debt`、`claim_submission`（`INSERT...SELECT WHERE NOT EXISTS`） | 「owner 校验短事务」直接复用 `worker._authorize_before_provider`（`worker.py:129-161`）的形状：短事务→commit 释放→再网络调用 |
| 免费额度跨日已实现 | `wallet.materialize_today/active_day/charge_free/refund_free(bucket)`；`worker._authorize_free_task`（`worker.py:164-187`）；`config.free_daily_grant=40` | 「未开始的过期免费任务不 call，退原桶」语义已存在，只需在队列化后保证"未开始"判定发生在提交前 |
| 迁移器是显式 CLI + 白名单 | `migrate.py:393-398` `V_NEXT_COLUMNS = {ledgers:{wallet,bucket}, models:{free_credit_rate}, tasks:{wallet}}` | **新增 Task 列必须加进这个白名单**，否则旧库升级 fail-closed，炸在部署而不是测试 |
| 未配置 WAL / busy_timeout | 全仓 `app/` 无 `journal_mode` / `busy_timeout` 设置（`db.py:8-12` 仅 `pool_pre_ping`） | worker + 多 web 进程同时写会遇 `database is locked`；这是工程必需项 |

---

## 2. 三个必须如实标注的边界

### 2.1 不可消除窗口：`provider submit 成功` 与 `provider_task_id 落库` 之间

`submit_*` 拿到 HTTP 200 到 `provider_task_id` commit 之间进程死 → 钱已花、ID 已丢。
处理必须**先落 `submit_state='submitting'` + `attempt` token（同一事务）**，再做网络调用；恢复时看到 `submitting` 且 ID 为空：

- 标 `error_code='provider_submit_uncertain'`，**不自动重提**（会重复付费）；
- **也不自动退款**（可能真的提交成功了，退了就双向损失）；
- 进人工/管理员决议位（`admin_console` 已有提案/审计表可挂，但本任务不重写 admin）。

→ spec 里必须写清"**不是** exactly-once，是 at-most-once 提交 + 显式不确定态"。任何"任意服务恰好一次"的表述都要删掉。

### 2.2 租约过期 ≠ 进程死亡

GC 停摆、cgroup 冻结、单次 poll 阻塞超过 `heartbeat_interval` 都会让心跳滞后。误判死 → 新 owner 接管。
对**poll 只读**无害；对**写终态**致命，所以写路径必须带 fence：`UPDATE ... WHERE id=? AND attempt=? AND owner=? AND status IN ('running')`，`rowcount!=1` 即抛 `Fenced` 并放弃本次写。

### 2.3 活 worker 探测是 Web 侧唯一的危险动作

`main.lifespan` 若继续调 `recover_orphan_tasks()`，多 Web 进程启动就互相误杀。
建议：**Web 启动只做 `ensure_schema()`，不碰任务状态**；恢复责任完全归 worker（`python -m app.queue_worker`）。若必须保留降级清扫，判据只能是"**没有任何未过期租约 + 最近心跳超过 N 倍心跳间隔**"，且写入仍走 fence。

---

## 3. 建议设计取舍（需 Codex 拍板的 5 点）

1. **`submitting` 不确定窗口的终局**：管理员人工决议（推荐，可审计），还是 `X` 小时后自动"安全失败 + 退款"（会重复付费，但用户不亏）？
2. **同步适配器**（laozhang / anthropic_messages / responses / sapiens 图文）统一走"不可恢复"分支（已开始即标 `interrupted_unrecoverable` 并幂等退款），还是也 poll 化？
3. **免费任务"已提交可继续"的边界**：桶已过期但 provider 已提交 → 继续 poll 并结算（**不得**占用今天额度、不得扣今日免费积分），需明确写进 `settlement` 语义。
4. **Web 侧是否保留降级清扫**（我建议不保留）。
5. **内联 worker 开关**（如 `HUABU_INLINE_WORKER=1`）：测试便利 vs 双执行风险。若保留，必须默认关闭且测试显式打开。

---

## 4. 所需具体文件（职责 + 写者边界）

### 新增

| 文件 | 职责 | 建议写者 |
|---|---|---|
| `apps/server/app/queue.py` | 队列原语，全部短事务：`enqueue`（与预扣同事务，复用 `claim_submission`）、`claim_next(owner, lease)`、`heartbeat(owner, attempt)`、`fence(...)`、`release`、`mark_terminal`、`recover_expired(now)`、`has_live_lease()` | 子代理 B（独占） |
| `apps/server/app/queue_worker.py` | `python -m app.queue_worker` 入口：主循环（一次 poll 一个任务、取不到就 yield）、心跳线程、优雅退出、恢复扫描 | 子代理 B（独占） |
| `apps/server/tests/test_queue_worker.py` | 领取/心跳/fence/多进程不双跑 | 子代理 C |
| `apps/server/tests/test_provider_resume.py` | submit/poll 拆分后"重启只 poll 原 ID"，`submit_calls==1` | 子代理 C |
| `apps/server/tests/test_recovery_lifecycle.py` | pending 可继续、租约过期接管、不确定态不退款 | 子代理 C |

### 修改

| 文件 | 改动 | 写者 |
|---|---|---|
| `app/models.py` | Task 加列：`lease_owner`、`lease_expires_at`、`heartbeat_at`、`attempt`、`submit_state`(`pending/submitting/submitted/uncertain`)、`submitted_at`、`poll_after`；`provider_task_id` 语义收紧为"异步提交 ID，仅 `submitted` 有效"；索引 `(status, lease_expires_at)` | **Lead 独占** |
| `app/migrate.py` | `V_NEXT_COLUMNS["tasks"]` 追加新列；`BASELINE_V1_COLUMNS` **不动**（新列不进基线） | **Lead 独占** |
| `app/worker.py` | 拆出可复用件（参数/引用物解析、`_persist_output`、失败退款），`recover_orphan_tasks` 保留为兼容薄壳（委托 `queue.recover_expired`），删除"全杀"语义 | **Lead 独占** |
| `app/main.py` | lifespan 去掉 `recover_orphan_tasks()`（按拍板 4） | Lead |
| `app/routers/generate.py` | `background.add_task` → 只入队（任务与预扣已在同事务），去掉请求进程执行 | Lead |
| `app/providers/base.py` | 协议扩展：`supports_resume`、`submit_*() -> SubmitResult(provider_task_id)`、`poll_*() -> GenResult` | 子代理 A（独占） |
| `app/providers/{minimax,dashscope,volcengine,agnes}.py` | 拆 submit / poll；deadline 改由 DB 派生；`time.sleep` 移出 submit 路径 | 子代理 A（独占） |
| `app/db.py` | SQLite `PRAGMA journal_mode=WAL` + `busy_timeout`（跨进程写必需） | Lead |
| `app/settlement.py` | `mark_failed_refunded` 支持 `provider_submit_uncertain`；免费"已提交可继续"结算口径 | Lead（与 admin 无交集） |
| `deploy/README.md` | **Codex 收尾**（worker 进程 + 升级步骤 + 不确定态处理说明） | Codex |
| `docker-compose.yml` | 增 `worker` service（同镜像、同 volume、同 `DATABASE_URL`、`python -m app.queue_worker`）——形状需先定 | 待 Codex 定 |

**不允许并行覆盖**：`worker.py` / `models.py` / `migrate.py` 三个文件单一写者（Lead 串行）；`providers/*` 一组；`queue*.py` 一组；`tests/*` 一组。

---

## 5. 测试接口（先红后绿，定向）

### 现有会被打破/需迁移的调用点

- `app/main.py:44` `recover_orphan_tasks()`
- `tests/test_concurrency.py:514,532`（`test_recovery_twice_refunds_once`）
- `tests/test_settlement.py:434,449`（`test_recovery_reports_zero_net_charge`）
- `tests/test_startup.py:237` monkeypatch `app.main.recover_orphan_tasks`

→ 保留 `recover_orphan_tasks()` 名字作兼容薄壳（返回"安全回收数"），内部委托新实现，可让上述用例零改动通过；新语义另开用例。

### 可注入的测试面（已存在的模式，直接用）

- `conftest`：`monkeypatch.setattr("app.worker.SessionLocal", factory)`、`app.worker.build_provider/get_provider` 置换（`tests/test_startup.py:36-42`）
- `tests/test_concurrency.py`：`env.provider.calls` 计数器 → 断言"不重复提交"就是 `calls == 1`
- 真 uvicorn in-thread 夹具：`tests/test_concurrency.py:154`、`tests/test_debt.py:133`、`tests/test_agent_wallet.py:91`
- 时钟注入：所有新 API 必须接受 `now: datetime | None`，测试直接传值，不 sleep
- worker 进程测试：`DATABASE_URL` + `subprocess` 起 `python -m app.queue_worker`，或进程内直接调 `queue.claim_next/heartbeat/recover_expired`

### 必绿断言（红→绿顺序）

1. **pending 重启继续**：入队后不执行 → 起 worker → `succeeded`，`provider.calls == 1`
2. **已提交异步重启只 poll**：`submit_state='submitted'` + `provider_task_id` 落库 → 重启 worker → `submit_calls==1 && poll_calls>=1`，`provider_task_id` 不变
3. **owner fencing**：旧 owner（`attempt` 落后）写终态 → 抛 `Fenced`，库里仍是新 owner 的结果，退款次数不增
4. **多 Web 进程不误伤**：两个 `TestClient(app)` 上下文 + 一个有效租约 → 租约任务仍 `running`，`finished_at is None`
5. **同步中断 → 安全失败**：适配器抛异常/进程中断（已进入调用）→ `failed` + 一次退款 + ledger 恰为 `[("consume",-x),("refund",x)]`；**不得**再发起
6. **不确定态**：`submit_state='submitting'` 无 ID → 恢复后 `error_code='provider_submit_uncertain'`，`refund` 行数为 0
7. **免费跨日**：未开始 + 桶过期 → `failed`，退**原桶**（今日免费余额不变）；已提交 → 继续并结算，不占今日额度
8. **原子终态**：monkeypatch `settlement.settle_task` 抛异常 → 全回滚、重放读库终态（沿用 `tests/test_settlement.py:425` 的模式）
9. **迁移**：旧库（仅 `wallet` 列）→ `python -m app.migrate` 加新列 + 幂等 + `--dry-run` 零副作用（扩 `tests/test_migrate.py` 现有旧库 fixture）

### 跑法（注意：`pyproject` 已有 `addopts = "-q"`，**不要**再追加 `-q`，否则拿不到 summary）

```bash
cd apps/server && python -m pytest tests/test_queue_worker.py tests/test_provider_resume.py \
  tests/test_recovery_lifecycle.py tests/test_migrate.py -x --tb=short -rA
```

最终唯一全量由 Codex 跑。

---

## 6. 风险清单

| 级别 | 风险 | 缓解 |
|---|---|---|
| P0 | 双源真相：`add_task` 与队列并存 → 双执行、双扣/双提交 | 一次性切掉 `add_task`；内联 worker 仅测试开关且默认关 |
| P0 | submit 成功 / ID 未落库窗口 | `submitting` 先落库 + 不重提不退款的 `uncertain` 终态 + spec 明说非 exactly-once |
| P0 | 租约误判活 → 双写终态 | 写路径强制 fence（`attempt` 条件 UPDATE），失败即放弃 |
| P0 | SQLite 跨进程写锁 | `journal_mode=WAL` + `busy_timeout`；**绝不跨网络持锁**（沿用 `worker._authorize_before_provider` 的短事务形状） |
| P1 | 单 worker 线程被 900s poll 堵死 | 一次 poll 一个任务、无活即 yield；心跳独立线程；多 worker 可水平开 |
| P1 | `V_NEXT_COLUMNS` 漏加新列 | 旧库升级直接 fail-closed，**炸在生产**；迁移测试必须覆盖旧库→新库 |
| P1 | `recover_orphan_tasks` 3 处调用点语义迁移 | 保留兼容薄壳 + 新增语义用例 |
| P2 | `schema_init.REQUIRED_TABLES` 是模块级快照 | 新增表须在 `ensure_schema` import 前注册 |
| P2 | compose 只有 server 一个服务 | worker 服务形状现在定，README 由 Codex 收尾 |

---

## 7. 边界声明

- 本轮**只读**：未改任何产品代码，未建分支、未提交、未推送。
- 未读 `.env` / 密钥 / 业务库 / 用户素材；未调用任何真实模型；未启停任何现有服务。
- client studios 不在本会话；admin 与既有钱包规则不重写。
