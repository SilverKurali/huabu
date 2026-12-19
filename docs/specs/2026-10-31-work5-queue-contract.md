# Work5 队列 API 契约（主会话冻结，子代理只读）

基线 `226aac1`，分支 `codex/canvas-flow-reliability`。实现 Task2/Task3。本文件是**唯一接口事实源**，改动只由主会话（Work5 长任务恢复与持久队列）进行。

## 0. 文件所有权（写者唯一，禁止并行覆盖）

| 写者 | 文件 |
|---|---|
| 主会话（串行） | `app/models.py`、`app/tx.py`、`app/migrate.py`、`app/task_queue.py`、`app/worker.py`、`app/queue_worker.py`、`app/main.py`、`app/db.py`、`app/config.py`、`app/settlement.py`、`app/routers/generate.py`、`tests/conftest.py`、`tests/test_queue_migrate.py`、`tests/test_worker_recovery.py` |
| provider 子代理 | `app/providers/base.py`、`app/providers/{minimax,dashscope,volcengine,agnes}.py`、`tests/test_provider_submit_poll.py` |
| queue 子代理 | `tests/test_task_queue.py` |

## 1. Task 新字段（全部有可用默认值，旧库可直接 ADD COLUMN）

| 列 | 类型 | 默认 | 语义 |
|---|---|---|---|
| `phase` | String(24) | `'queued'` | 执行阶段：`queued` / `claimed` / `submitting` / `submitted` / `finalizing` |
| `attempt` | Integer | `0` | fence token；每次领取 +1，**永不重置** |
| `lease_owner` | String(64) NULL | NULL | 当前 owner token |
| `lease_expires_at` | DateTime NULL | NULL | 租约到期 |
| `heartbeat_at` | DateTime NULL | NULL | 最近心跳 |
| `deadline_at` | DateTime NULL | NULL | **总截止**，跨重启不重置；创建时写死 |
| `next_poll_at` | DateTime NULL | NULL | 轮询退避（NULL = 立即可 poll） |
| `submitted_at` | DateTime NULL | NULL | 远端提交成功时刻 |
| `provider_key_ref` | String(64) NULL | NULL | 提交时用的 `provider_keys.id`（句柄，非密钥） |
| `provider_fingerprint` | String(64) NULL | NULL | `sha256(adapter|base_url|key_ref|model|sha256(secret))[:32]`，含**实际凭据摘要**，用于检测漂移 |

`status` 沿用现有四值：`pending` / `running` / `succeeded` / `failed`。
`provider_task_id` 语义收紧为**异步远端任务 ID**，只在 `phase == 'submitted'` 时有效。

### 领取闸（`claimable_phase_condition`）

**只有三种组合可被领取执行**：

| 组合 | 含义 |
|---|---|
| `phase='queued'` 且 `status='pending'` | 还没开始，安全重跑 |
| `phase='claimed'` | 领过但没发起外部调用，安全重跑（含租约过期/回收回队） |
| `phase='submitted'` 且 `provider_task_id` 非空 | 只允许续查原任务 |

**另外，`deadline_at` 必须非空才可领取**：NULL 截止只可能来自升级前的旧行，
而 NULL 截止 = 永不到期（供应商一直 pending 时心跳会无限续租）。旧行必须先过
`materialize_deadlines`，worker 启动与每轮回收都会自动做一次。

刻意排除（**可能已经花过钱，只许失败退款**）：`submitting`、`finalizing`、
以及旧库遗留的 `status='running'` + `phase='queued'` + `started_at` 非空。
判据用 `started_at`：旧实现领取时必写它，而新队列领取第一步就把 phase 改成
`claimed`，所以「running + queued + started_at」这个组合只可能来自升级前的 Web
进程内执行。`started_at` 为空说明从未真正开始，回队是安全的。

执行器另有同义硬闸（`worker._unsafe_phase`）：不依赖扫描顺序，也不依赖"将来没人
改领取条件"。**两道闸都过不去才谈重跑。**

## 2. `app/task_queue.py` 公开 API

不打开连接、不 `commit()`、不做网络；调用方负责事务边界。全部接受 `now: datetime | None`（naive UTC 或 aware 均可，内部归一）。

```python
class QueueError(RuntimeError): ...
class Fenced(QueueError): ...          # owner / attempt / 租约失效或已被接管
class TerminalTask(QueueError): ...    # 已是终态，拒绝再次领取
class StaleFingerprint(QueueError): ...# 恢复时 adapter/base_url/账户漂移

@dataclass(frozen=True)
class Lease:
    task_id: uuid.UUID
    owner: str
    attempt: int
    expires_at: datetime

DEFAULT_TOTAL_DEADLINE_SECONDS = 3600
DEFAULT_LEASE_SECONDS = 60
DEFAULT_HEARTBEAT_SECONDS = 15
DEFAULT_POLL_INTERVAL_SECONDS = 5.0

PHASES = ("queued", "claimed", "submitting", "submitted", "finalizing")

def materialize_deadlines(session, *, now=None, limit=200) -> list[uuid.UUID]:
    """给旧库遗留的 ``deadline_at IS NULL`` 行补一次截止：``created_at + 总时限``。
    每条单独的 ``WHERE deadline_at IS NULL`` 条件 UPDATE，可重入、不覆盖已有值。
    用 created_at 而不是 now：旧任务不会因为重启重新获得一小时。"""

def deadline_passed(session, task_id, *, now=None) -> bool:
    """只读判定总截止是否已过（心跳靠它决定「逾期不再续租」）。"""

def enqueue(session, task, *, now=None, deadline_seconds=None) -> Task:
    """入队：phase='queued'、deadline_at=now+deadline（不覆盖已有 deadline_at）、attempt 保留。
    必须在与预扣相同的事务里调用。"""

def claim_next(session, *, owner, now=None, lease_seconds=None) -> Task | None:
    """原子领取可执行任务：status IN ('pending','running') 且租约缺失/过期 且 deadline 未过。
    条件 UPDATE：status='running', phase=CASE(phase='queued' → 'claimed'), attempt=attempt+1,
    lease_owner=owner, lease_expires_at=now+lease, heartbeat_at=now。
    SQLite 先 BEGIN IMMEDIATE。返回带本次 attempt 的 Task；无任务返回 None。"""

def claim_task(session, task_id, *, owner, now=None, lease_seconds=None) -> Task | None:
    """按 id 领取同一套条件（测试/单发入口用）；不可领取返回 None。"""

def renew(session, lease, *, now=None, lease_seconds=None) -> Lease:
    """心跳续租：WHERE id AND lease_owner=owner AND attempt=attempt AND status='running'
    AND 租约未过期。rowcount!=1 → Fenced。"""

def check_owner(session, lease, *, now=None) -> Task:
    """读一行校验 owner/attempt/status/租约；不满足 → Fenced。"""

def fenced_update(session, lease, *, values: dict, now=None, require_phase=None) -> None:
    """所有副作用的唯一写入口。WHERE id AND lease_owner AND attempt AND status='running'
    （可选 require_phase）。rowcount!=1 → Fenced。"""

def set_phase(session, lease, phase, *, values=None, now=None) -> None:
    """记录阶段推进（走 fence），用于 queued→claimed→submitting→submitted→finalizing。"""

def checkpoint(session, lease, *, provider_task_id, provider_fingerprint, provider_key_ref,
               now=None) -> None:
    """提交成功立即 checkpoint：phase='submitted'、provider_task_id、
    provider_fingerprint、provider_key_ref、submitted_at。一次短事务写完。"""

def finish(session, lease, *, status, values=None) -> None:
    """终态写入（status ∈ {'succeeded','failed'}），走 fence，清空租约。"""

@dataclass(frozen=True)
class StaleCandidate:
    task_id: uuid.UUID
    reason: str            # 'deadline' | 'lease_expired' | 'orphaned'

def stale_candidates(session, *, now=None, limit=200) -> list[StaleCandidate]

def take_over(session, *, candidate, now=None) -> str:
    """原子回收，返回 'requeued' / 'fail_submit_uncertain' / 'fail_deadline' / 'skipped'。
    - deadline 已过（非终态）→ 'fail_deadline'（status='failed' 由调用方补 error_code）
    - phase in ('queued','claimed') → 'requeued'（回 pending/queued，清租约，attempt 保留）
    - phase == 'submitted' → 'requeued'（回 pending，phase 保持 submitted，只 poll）
    - phase in ('submitting','finalizing') 且无 provider_task_id → 'fail_submit_uncertain'
    - 旧库遗留 running+queued（started_at 非空、无远端 ID）→ 'fail_submit_uncertain'
    - 否则 'skipped'"""

def has_live_lease(session, *, now=None) -> bool
```

## 3. Provider 可恢复契约（`app/providers/base.py`）

```python
@dataclass
class SubmitRequest:
    kind: str                      # image | video | text | audio | transcribe
    model: str
    prompt: str = ""
    size: str = "1024x1024"
    reference_images: list[bytes] | None = None
    text: str = ""
    voice: str = "alloy"
    audio: bytes | None = None
    mime: str = "audio/mpeg"

@dataclass
class SubmitOutcome:
    status: str                    # submitted | succeeded | failed
    provider_task_id: str | None = None
    result: GenResult | None = None
    error_code: str | None = None
    error_message: str | None = None

@dataclass
class PollRequest:
    kind: str
    model: str
    provider_task_id: str

def is_resumable(provider) -> bool:
    """getattr(provider, 'supports_resume', False)"""
```

- 异步适配器（MiniMax / DashScope / Volcengine / Sapiens-Agnes）设 `supports_resume = True`，实现
  `submit_task(SubmitRequest) -> SubmitOutcome` 与 `poll_task(PollRequest) -> GenResult`。
- **`poll_task` 只做一次查询，绝不 `sleep`、绝不循环。** 退避和 deadline 由 worker 用 `next_poll_at` 管。
- 旧 `generate_*` 方法全部保留且行为不变：内部 = `submit_task` + （submitted 时）循环 `poll_task` + `sleep`（**同步兼容路径**）。
- 同步适配器（laozhang / anthropic_messages / responses）不需要 `supports_resume`（缺省 False）。
- 任何适配器都不得在 `submit_task` 里把远端 ID 丢弃；拿不到 ID 必须返回 `status='failed'`。

## 4. Worker 语义（`app/worker.py` / `app/queue_worker.py`）

- 生产路径**没有** `BackgroundTasks`、没有内联执行；`routers/generate.py` 只入队 + 调 `_dispatch(task_id)`，生产实现是 no-op。
- 执行顺序：`claim → 解析参数/引用 → 授权（仅未提交任务）→ set_phase('submitting') → 提交 → checkpoint → 单次 poll 循环 → 终态`。
- 已 `submitted` 的任务恢复时**跳过余额/免费日期授权**，只 `poll_task(原 ID)`。
- 凭据冻结：恢复必须用原 `provider_key_ref`；解析不到、或 fingerprint 不一致 → `provider_credentials_changed` 失败 + 幂等退款，**不换账号、不 create**。
- 同步中断（`submitting` 且无 ID，或非可恢复适配器已开始调用）→ 明确失败 + 幂等退款，**不再发起**。
- 所有副作用写入先 `fenced_update`；fence 失败立刻放弃，不写、不退、不发布素材。
- `deadline_at` 是**总截止**，跨重启不重置；超过即失败 + 退款，绝不让任务永久占用额度。
