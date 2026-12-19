# Worker 部署契约（给部署会话 / Codex 只读）

- 生成任务执行的唯一入口：`python -m app.queue_worker`（模块 `apps/server/app/queue_worker.py`）。
- 本文件由「Work5 长任务恢复与持久队列」会话独占维护；部署会话只读，**不要改实现假设**。
- 基线 `226aac1`，分支 `codex/canvas-flow-reliability`。

---

## 1. 进程模型（本版没有 Redis）

| 角色 | 入口 | 职责 |
|---|---|---|
| API | `uvicorn app.main:app` | 鉴权、校验、**扣费与入队同一个事务**、读任务状态。**不执行**供应商调用 |
| worker | `python -m app.queue_worker` | 领取、租约、心跳、执行、回收超期任务 |

SQL 库是**唯一任务事实源**。Redis / MQ 未来只能当"唤醒层"（把空转的 `claim_next`
叫醒），不能当队列事实源，也不在本版实现范围。

所以部署需要**两个进程**，且它们必须：

1. 指向**同一个** `DATABASE_URL`；
2. 共享**同一个** `ASSET_DIR`（产物文件由 worker 写、API 读）；
3. 用**同一个镜像/同一套依赖**（都要有 `app` 包与 `httpx`）。

API 与 worker 之间没有本地 IPC、没有端口、没有 unix socket——只有数据库。

---

## 2. 启动顺序

```bash
# 0) 升级既有库（API 和 worker 都不会自动升级既有库）
cd apps/server && python -m app.migrate --database-url "$DATABASE_URL"   # 可先加 --dry-run

# 1) API
uvicorn app.main:app --host 0.0.0.0 --port 8000

# 2) worker（可多副本）
python -m app.queue_worker
```

- `ensure_schema()` 在两边启动时都会跑：**空库**建全套表；**已有库**只校验，不改结构。
- 已有库缺列时 `ensure_schema` 会 fail-closed 报错——必须先跑 `python -m app.migrate`。
- 顺序不敏感：worker 可以比 API 先起，API 重启对在跑的任务没有影响（恢复责任只在 worker）。

---

## 3. 配置项（环境变量 / `.env`，与 `app/config.py` 同名）

pydantic-settings 的字段名大小写不敏感，环境变量用大写形式。

| 变量 | 默认 | 含义 |
|---|---|---|
| `JOB_TOTAL_DEADLINE_SECONDS` | `3600` | 单任务**总截止**。入队时写死，跨重启/重领/回收**都不重置**。超时即失败 + 原钱包退款 |
| `JOB_LEASE_SECONDS` | `60` | 租约时长。worker 领取后拥有的执行窗口 |
| `JOB_HEARTBEAT_SECONDS` | `15` | 心跳间隔（独立线程，不跟供应商调用串行）。必须显著小于租约 |
| `JOB_POLL_INTERVAL_SECONDS` | `5.0` | 异步供应商两轮轮询之间的退避 |
| `JOB_IDLE_SLEEP_SECONDS` | `2.0` | 队列空转时的等待 |
| `JOB_RECOVER_INTERVAL_SECONDS` | `30.0` | 回收扫描间隔（租约过期 / 超期任务） |
| `JOB_WORKER_CONCURRENCY` | `1` | 同进程并发槽位（每个槽位独立领取，心跳线程共享） |
| `JOB_DRAIN_SECONDS` | `30` | SIGTERM 后等待在飞任务收尾的上限 |
| `DATABASE_URL` | `sqlite:///./data/huabu.db` | 两个进程必须一致 |
| `ASSET_DIR` | `./data/assets` | 两个进程必须一致（共享卷） |

SQLite 上 `app.db` 会自动设置 `journal_mode=WAL`、`busy_timeout=30000`、
`foreign_keys=ON`（见 `app.db.configure_sqlite_engine`）。PG 路径未实测，不得声称生产验证通过。

---

## 4. CLI

```
python -m app.queue_worker [--once | --wait-one] [--max-tasks N]
                           [--owner TOKEN] [--concurrency N]
                           [--drain-seconds N] [--log-level INFO]
```

| 参数 | 语义 |
|---|---|
| （无） | 常驻：领取 → 执行 → 再领取，直到收到信号 |
| `--once` | 领一个任务、跑完就退出。**队列为空立即退出（exit 0）**，不空转等待；执行在 daemon 线程里，SIGTERM 仍受 `JOB_DRAIN_SECONDS` 约束 |
| `--wait-one` | 空队列**不退出**，阻塞等到有任务可领，跑完一个后退出（与 `--once` 的唯一区别）；执行同样在 daemon 线程里、同样受排空上限约束 |
| `--max-tasks N` | 执行满 N 个后停止领取（常驻模式也适用） |
| `--owner TOKEN` | 覆盖 owner token（默认 `worker:<host>:<pid>:<6hex>`，最长 64 字符） |
| `--concurrency N` | 覆盖 `JOB_WORKER_CONCURRENCY` |
| `--drain-seconds N` | 覆盖 `JOB_DRAIN_SECONDS` |

**exit code**：`0` = 正常结束（含 SIGTERM 后按上限强制结束）；`1` = 未预期异常。

> 生产环境**没有**内联执行开关（不存在 `HUABU_INLINE_WORKER` 之类的后门）。
> 测试里替换 `app.routers.generate._dispatch` 只是测试夹具，生产实现是空操作。

---

## 4.1 总截止的执行者（不依赖供应商返回）

HTTPX 的 `read` 超时是"两段数据之间"的等待，**不是请求整体时长**——一个持续滴答
返回字节的响应可以让单次调用占着槽位很久。所以总截止由 worker 自己兜：

1. 心跳线程每轮先判 `deadline_at`：**逾期就不再续租**，并把它从租约表里摘掉；
2. 回收扫描（`JOB_RECOVER_INTERVAL_SECONDS`）对"已过总截止"的任务执行
   fence 化接管：`attempt+1` → 写 `failed/deadline_exceeded` → 原钱包幂等退款。
   逾期任务**即使租约还活着**也会被接管，执行线程随后的写入一律 `Fenced`；
3. 槽位按"仍持有租约的任务数"计算，被摘掉租约的卡死线程不再占槽；
4. 若线程彻底卡住，进程仍能按排空上限退出，由容器 restart 策略重建，
   未完成任务保持可恢复阶段。

旧库遗留的 `deadline_at IS NULL` 行：worker 启动/每轮回收先按
`created_at + JOB_TOTAL_DEADLINE_SECONDS` **物化一次**截止（用 `created_at`
而不是 `now`，旧任务不会因重启续命），**没有截止的行不许被领取**。

## 5. 停止语义（SIGTERM / SIGINT）

1. 收到信号后**立刻停止领取**新任务（空出的槽位不再补）。
2. 已在飞的执行继续跑，最多等 **一份** `JOB_DRAIN_SECONDS`（默认 30 秒）。
   这份预算是**全局唯一**的：从第一次需要停止那一刻起算，单任务模式的收尾等待与
   退出前的 join 共用同一个截止，不会出现"等待里一份、finally 里又一份"的 2× 排空。
3. 排空期间**心跳继续**（它们仍拥有租约），排空结束后才停心跳。
4. 超过上限：记录日志，CLI 入口执行有界终止（只结束**本 worker 自有进程**，
   绝不触碰其它进程），退出码 `0`。
5. 未完成的任务：保持可恢复阶段（`submitted` + 原远端 ID / `claimed` / `queued`），
   租约在 `JOB_LEASE_SECONDS` 后过期，由下一个 worker 的回收扫描接管——
   **不会**因为 worker 退出被判死，也不会重复扣款（回收是 fence 原子 + 退款幂等）。

`--once` 遇到空队列是"没活干"而不是"等活干"：立即 `exit 0`。要等任务请用 `--wait-one`。

**单任务模式（`--once` / `--wait-one`）同样执行总截止监督**：等待那一个任务收尾时，
主循环不再领取，但回收扫描仍按 `JOB_RECOVER_INTERVAL_SECONDS` 继续跑。否则供应商
永不返回时就没有任何角色会执行 `fail_deadline` + 退款（心跳只摘租约）。

结束等待的判据是**数据库里的终态**，不是线程是否存活、也不是租约表是否为空：
一旦库里已是 `succeeded`/`failed`，就用同一份排空预算给执行线程一个收尾窗口然后退出
（`--once` 因此**不需要外部 SIGTERM** 也能自己结束）。被回收判死的任务 `attempt`
已 +1，卡住线程此后的任何写入都会被 `Fenced` 拒绝，不会把失败改回成功。

槽位计数用的是"已占用的租约"，且**占槽发生在父线程 `thread.start()` 之前**：
`start()` 返回只代表可调度，子线程可能还没跑；若占槽写在线程体内，
`concurrency=1` 会在这段窗口里超并发。

---

## 6. 多副本

可以同时跑 N 个 worker 进程/容器：

- 每个任务在库里只有一个 owner：领取是**条件 UPDATE**（`lease_owner` + `attempt`），
  抢不到就返回 `None`，不会两个进程同时执行同一任务。
- 旧 owner 的所有写入都带 `attempt` + 租约有效性做条件，被接管后一律 `Fenced`，
  **不会**发布结果、不会结算、不会退款。
- 每个副本各自有心跳线程与回收扫描，回收本身也是原子的（同一任务只会被一个副本接管）。

容器部署时给每个副本独立的容器名即可；不需要分布式锁服务。

---

## 7. 健康检查

worker **不监听端口**，没有 HTTP 健康端点。可用的存活判据：

- 进程存在 + 日志里持续出现回收/领取记录；
- 或对库查"最近心跳"：

```sql
SELECT COUNT(*) FROM tasks
WHERE status = 'running' AND lease_expires_at > CURRENT_TIMESTAMP;
```

（`> 0` 表示有活租约。全 0 也可能只是队列空，不能据此判死。）

---

## 8. 本版明确**不**保证的事

- **不是 exactly-once**。供应商已接受、但本地 `provider_task_id` 还没提交的那一段
  无法消除：一律标 `provider_submit_uncertain`，明确失败 + 原钱包幂等退款，
  **不自动重提**（会重复付费）、不挂起等人工（没有人工决议界面）。
- 同步供应商（laozhang / anthropic / responses，以及 minimax、volcengine 的
  **图片**路径）没有查询接口：开始调用后中断即失败退款，不做假的 poll 化。
- 已提交任务恢复时**不使用**今天的余额/免费日期授权：额度在提交那一刻就已经定了。
- 供应商解析只认两种来源：`tasks.provider` 是供应商行 UUID，或契约里的旧字符串名
  （`agnes` / `sapiens` / `laozhang` / `openai_compatible`）。**UUID 行被删/停用
  一律失败退款，绝不回退到 .env 的另一个供应商**；认不出的名字同样失败。
- checkpoint 写库遇到非 fence 的数据库异常时，worker 会先**重读权威库**：
  commit 其实成功（ACK 丢失）就保留 `submitted` 继续查原 ID，不退款、不丢结果；
  确认没落库才记 `provider_submit_uncertain` 并幂等退款。客户端只会看到通用文案，
  数据库细节只进服务端日志。
- 免费额度：跨午夜后**未开始**的任务不调用模型、只退原日期桶；**已提交**的继续
  查原任务并按原桶结算，绝不占用今天的额度。
