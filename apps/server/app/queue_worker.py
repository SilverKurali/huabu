"""独立 worker 进程入口：``python -m app.queue_worker``。

职责边界
--------
- **只做执行**：领取（``task_queue.claim_next``）、续租、执行、回收超期任务。
- **不手动建表/升级库**：``ensure_schema`` 空库建表、旧库自动迁移（复用
  ``app.migrate`` 的 fail-closed 校验 + 备份 + 原子 DDL），见 ``schema_init``。
- **不做 Web 的活**：不挂路由、不监听端口。

停止语义（SIGTERM / SIGINT）
----------------------------
1. 收到信号后**立刻停止领取新任务**（空出来的槽位不再补）。
2. 已在飞的执行继续跑，最多等 ``job_drain_seconds``（默认 30 秒）让它收尾。
3. 排空超时只记录日志并退出：剩余任务的租约会在 ``job_lease_seconds`` 后过期，
   由下一个 worker（或本进程下次启动）的回收扫描接管——**不会**因为退出而被判死，
   也不会重复扣款（回收是 fence 原子 + 退款幂等）。

等待队列时空转间隔 ``job_idle_sleep_seconds``（默认 2 秒）。这里是轮询而不是
事件唤醒：SQL 是唯一事实源，Redis/MQ 以后只能当唤醒层，不能改变领取语义。
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import socket
import sys
import threading
import time
import uuid
from dataclasses import dataclass

from . import task_queue
from .config import settings, validate_runtime_config
from .providers import recovery
from .db import SessionLocal
from sqlalchemy import select

from .models import CanvasNode, Task
from .schema_init import ensure_schema
from .worker import execute_lease, recover_stale

log = logging.getLogger("huabu.queue_worker")


class LeaseRegistry:
    """本进程当前持有的租约：心跳线程按它续租，执行线程按它登记/注销。"""

    def __init__(self) -> None:
        self._leases: dict[uuid.UUID, task_queue.Lease] = {}
        self._lock = threading.Lock()

    def put(self, lease: task_queue.Lease) -> None:
        with self._lock:
            self._leases[lease.task_id] = lease

    def drop(self, task_id: uuid.UUID) -> None:
        with self._lock:
            self._leases.pop(task_id, None)

    def snapshot(self) -> list[task_queue.Lease]:
        with self._lock:
            return list(self._leases.values())

    def __len__(self) -> int:
        with self._lock:
            return len(self._leases)


def default_owner(prefix: str = "worker") -> str:
    """owner token：主机名 + pid + 随机后缀，保证多进程/多容器互不相同。"""
    host = socket.gethostname().split(".")[0][:24] or "host"
    return f"{prefix}:{host}:{os.getpid()}:{uuid.uuid4().hex[:6]}"[:64]


def heartbeat_once(registry: LeaseRegistry) -> None:
    """续一轮租约。失败（被接管/已过期）就从登记表里摘掉。

    心跳**独立于网络调用**：主执行线程卡在 900 秒的视频 poll 上时，租约依然在被续，
    所以"慢"不会被误判成"死"。反过来，进程被冻结/被 kill 时心跳停了，租约过期，
    别的 worker 才能安全接管。
    """
    for lease in registry.snapshot():
        with SessionLocal() as session:
            try:
                if task_queue.deadline_passed(session, lease.task_id):
                    # 总截止已过：**不再续租**。否则一个"一直滴答返回数据"的供应商
                    # 请求会让心跳无限续命，靠租约过期永远等不到。
                    registry.drop(lease.task_id)
                    log.warning(
                        "任务 %s 已过总截止，停止续租，交由回收扫描失败退款", lease.task_id
                    )
                    continue
                renewed = task_queue.renew(session, lease)
                session.commit()
            except (task_queue.Fenced, task_queue.TerminalTask):
                session.rollback()
                registry.drop(lease.task_id)
                log.warning("任务 %s 的租约已失效，停止续租", lease.task_id)
                continue
            except Exception:  # noqa: BLE001 - 单次心跳失败不该打死线程
                session.rollback()
                log.warning("续租失败（任务 %s），下一轮重试", lease.task_id, exc_info=True)
                continue
            registry.put(renewed)


def _heartbeat_loop(registry: LeaseRegistry, stop: threading.Event, interval: float) -> None:
    while not stop.wait(max(0.2, interval)):
        try:
            heartbeat_once(registry)
        except Exception:  # noqa: BLE001
            log.warning("心跳线程异常", exc_info=True)


def _claim_one(owner: str):
    """领取一个任务并把它登记进租约表；没有活干返回 None。"""
    with SessionLocal() as session:
        try:
            task = task_queue.claim_next(session, owner=owner)
        except Exception:  # noqa: BLE001
            session.rollback()
            log.exception("领取任务失败")
            return None
        if task is None:
            session.rollback()
            return None
        node = session.get(CanvasNode, task.node_id)
        if node is not None and node.status in ("queued", "idle"):
            node.status = "running"
        lease = task_queue.current_lease(task)
        session.commit()
        return lease


def _run_slot(registry: LeaseRegistry, lease: task_queue.Lease) -> None:
    """执行槽位。**槽位已由父线程在 start 之前占好**，这里只负责执行与释放。

    为什么不在线程里 put：``thread.start()`` 返回只代表"可以开始调度"，子线程可能
    还没被真正调度到。如果占槽发生在子线程内，父循环在这段窗口里看到 ``len(registry)==0``
    就会再领一个任务——``concurrency=1`` 也会超并发。
    """
    try:
        # 线程是复用的：上一个任务若在 saveTaskData 之后、checkpoint 之前就抛了，
        # 缓冲区里会留半截记录。这里清空，保证本槽的恢复数据只属于本槽的任务。
        recovery.reset_pending()
        execute_lease(lease)
    finally:
        recovery.reset_pending()
        registry.drop(lease.task_id)


@dataclass
class RunResult:
    """一轮 worker 运行的结果。``drained=False`` 表示排空超时、需要强制退出。"""

    exit_code: int = 0
    claimed: int = 0
    drained: bool = True
    idle: bool = False


def run(
    *,
    once: bool = False,
    wait_one: bool = False,
    owner: str | None = None,
    concurrency: int | None = None,
    drain_seconds: int | None = None,
    stop: threading.Event | None = None,
    max_tasks: int | None = None,
) -> RunResult:
    """worker 主循环。

    - ``once``：领一个任务并跑完就退出；**队列空则立即退出**（``idle=True``），
      绝不空转等待——"等一个任务"是 ``wait_one`` 的语义，两者不能混。
    - ``wait_one``：阻塞到有任务可领，跑完一个后退出。
    - 默认：常驻，直到 ``stop`` 被置位（SIGTERM/SIGINT）。

    执行线程是 **daemon** 并且**逐个显式 join**：``ThreadPoolExecutor`` 不行——
    ``shutdown(wait=False)`` 之后 CPython 在解释器退出前仍会 join 所有运行中的
    工作线程（官方文档明确如此），于是"排空 30 秒"变成"永远不退、心跳却已停"，
    部署重启直接卡死。这里能真正在 ``drain`` 上限内收手，剩下一律交给租约过期回收。
    """
    ensure_schema()

    owner = (owner or default_owner())[:64]
    slots = max(1, int(concurrency or settings.job_worker_concurrency or 1))
    drain = max(0, int(settings.job_drain_seconds if drain_seconds is None else drain_seconds))
    idle = max(0.1, float(settings.job_idle_sleep_seconds or 2.0))
    beat = max(1.0, float(settings.job_heartbeat_seconds or 15))
    recover_every = max(1.0, float(settings.job_recover_interval_seconds or 30.0))

    stop = stop or threading.Event()
    budget = StopBudget(drain)
    registry = LeaseRegistry()
    beat_stop = threading.Event()
    heartbeat = threading.Thread(
        target=_heartbeat_loop,
        args=(registry, beat_stop, beat),
        name="huabu-heartbeat",
        daemon=True,
    )
    heartbeat.start()

    result = RunResult()
    active: list[threading.Thread] = []
    last_recover = 0.0
    log.info(
        "worker 启动：owner=%s 槽位=%d 租约=%ss 心跳=%ss 总截止=%ss 排空=%ss",
        owner,
        slots,
        settings.job_lease_seconds,
        settings.job_heartbeat_seconds,
        settings.job_total_deadline_seconds,
        drain,
    )

    try:
        while not stop.is_set():
            active = [thread for thread in active if thread.is_alive()]
            if (once or wait_one) and result.claimed >= 1:
                break
            if max_tasks is not None and result.claimed >= max_tasks:
                break

            last_recover = _recover_if_due(owner, last_recover, recover_every)

            # 槽位按"仍持有租约的任务"算，而不是按线程数：一个卡在供应商请求里的
            # 线程一旦逾期被摘掉租约，就不该继续占着槽位。
            if len(registry) < slots:
                lease = _claim_one(owner)
                if lease is None:
                    if once and not wait_one:
                        # 队列空：--once 的语义就是"能领就领一个，领不到就退"
                        result.idle = True
                        break
                    # --wait-one 的语义是"等一个"：空队列时继续等，不退出
                    time.sleep(idle)
                    continue
                result.claimed += 1
                # 先占槽再 start：start 返回不等于子线程已经跑起来，
                # 占槽必须发生在父线程，否则这段窗口里会超并发。
                registry.put(lease)
                try:
                    thread = threading.Thread(
                        target=_run_slot,
                        args=(registry, lease),
                        name=f"huabu-job-{lease.task_id}",
                        daemon=True,
                    )
                    thread.start()
                except Exception:
                    registry.drop(lease.task_id)
                    log.exception("启动执行线程失败（任务 %s 交由租约过期回收）", lease.task_id)
                    raise
                active.append(thread)
                if once or wait_one:
                    # 只跑一个：等它收尾（SIGTERM 则按**同一份**排空预算），
                    # 同时照常做总截止监督——否则供应商永不返回时没人能判死它。
                    last_recover = _wait_single(
                        thread,
                        stop,
                        budget,
                        owner=owner,
                        recover_every=recover_every,
                        last_recover=last_recover,
                        task_id=lease.task_id,
                    )
                    break
                continue
            time.sleep(0.2)
    except KeyboardInterrupt:  # pragma: no cover - 交互式运行时
        log.info("收到 Ctrl-C，停止领取并排空")
        stop.set()
    finally:
        # 先把"停止领取"落实到退出码判断，再给在飞任务 bounded 的排空窗口。
        # 心跳在排空期间继续跑（它们仍拥有租约），最后才停。
        for thread in active:
            remaining = budget.remaining()
            if remaining <= 0:
                break
            thread.join(timeout=remaining)
        still_alive = [thread for thread in active if thread.is_alive()]
        result.drained = not still_alive
        beat_stop.set()
        if still_alive:
            log.warning(
                "排空超时：仍有 %d 个任务在飞，进程立即退出；它们保持可恢复阶段，"
                "租约将在 %ss 后过期并由下一个 worker 接管",
                len(still_alive),
                settings.job_lease_seconds,
            )
        log.info("worker 退出：本进程共执行 %d 个任务，排空=%s", result.claimed, result.drained)
    return result


class StopBudget:
    """**一份**排空预算：从"第一次需要停止"起算，全程共用同一个截止时刻。

    以前 `_join_until_done` 自己等一份 drain、`finally` 又等一份，实际最多 2×drain。
    现在谁先需要停止谁启动预算，之后的每次等待都只花剩余部分。
    """

    def __init__(self, seconds: float) -> None:
        self.seconds = max(0.0, float(seconds))
        self._deadline: float | None = None

    def start(self) -> float:
        if self._deadline is None:
            self._deadline = time.monotonic() + self.seconds
        return self._deadline

    def remaining(self) -> float:
        return max(0.0, self.start() - time.monotonic())


def _recover_if_due(owner: str, last_recover: float, interval: float) -> float:
    """到点就跑一轮回收扫描，返回新的时间戳。单任务模式也用它。"""
    moment = time.monotonic()
    if moment - last_recover < interval:
        return last_recover
    try:
        report = recover_stale(owner=f"{owner}:recover")
        if report.recovered or report.skipped:
            log.info(
                "回收扫描：回队 %d，失败退款 %d，跳过 %d",
                report.requeued,
                report.failed,
                report.skipped,
            )
    except Exception:  # noqa: BLE001 - 回收失败不能停掉 worker
        log.warning("回收扫描失败", exc_info=True)
    return moment


def _task_terminal(task_id: uuid.UUID) -> bool:
    """权威判据：任务在**数据库里**已经进终态了吗。

    刻意不看 ``registry``：心跳把逾期租约摘掉只代表"不再续租"，不代表失败与退款
    已经提交；只有库里的终态才是事实。
    """
    try:
        with SessionLocal() as session:
            status = session.scalar(select(Task.status).where(Task.id == task_id))
    except Exception:  # noqa: BLE001 - 读不到就当"还没终态"，继续等
        log.warning("读取任务终态失败（%s），继续等待", task_id, exc_info=True)
        return False
    return status in ("succeeded", "failed")


def _wait_single(
    thread: threading.Thread,
    stop: threading.Event,
    budget: StopBudget,
    *,
    owner: str,
    recover_every: float,
    last_recover: float,
    task_id: uuid.UUID,
) -> float:
    """``--once`` / ``--wait-one``：等这一个任务收尾，同时**照常做总截止监督**。

    这里不能只 `thread.join()` 了事：主循环一旦停在这里，就不再有人跑回收扫描，
    而供应商永不返回时唯一能把它判死的就是那轮扫描（心跳只会摘租约，不会退款）。
    收尾等待与回收扫描共用同一个循环，停止信号则走同一份排空预算。
    """
    while thread.is_alive():
        if stop.is_set():
            thread.join(timeout=budget.remaining())
            return last_recover
        last_recover = _recover_if_due(owner, last_recover, recover_every)
        if _task_terminal(task_id):
            # 库里已终态（正常完成，或被回收判死后退款提交）：不再无限等一个
            # 卡在供应商里的线程，沿**同一份**排空预算收尾。
            log.info("任务 %s 已进入终态，停止等待执行线程", task_id)
            thread.join(timeout=budget.remaining())
            return last_recover
        thread.join(timeout=0.2)
    return last_recover


def _install_signal_handlers(stop: threading.Event) -> None:
    def _handle(signum, _frame):  # noqa: ANN001
        log.info("收到信号 %s：停止领取，开始排空", signum)
        stop.set()

    for name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _handle)
        except (ValueError, OSError):  # pragma: no cover - 非主线程/受限环境
            pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.queue_worker",
        description="huabu 持久队列 worker：领取并执行生成任务（SQL 是唯一事实源）",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="领取并执行一个任务后退出；队列为空时立即退出（exit 0，不空转）",
    )
    parser.add_argument(
        "--wait-one",
        action="store_true",
        help="阻塞等待直到领到一个任务，执行完退出（--once 不会等）",
    )
    parser.add_argument("--max-tasks", type=int, default=None, help="执行满 N 个任务后停止领取")
    parser.add_argument("--owner", default=None, help="owner token（默认 主机名:pid:随机后缀）")
    parser.add_argument("--concurrency", type=int, default=None, help="并发槽位（默认 job_worker_concurrency）")
    parser.add_argument("--drain-seconds", type=int, default=None, help="SIGTERM 后排空上限（默认 job_drain_seconds）")
    parser.add_argument("--log-level", default="INFO")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=getattr(logging, str(args.log_level).upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    # 与 API 同一道启动硬校验：worker 也用同一个 JWT/配置环境，密钥不合格时
    # 让它直接退出（部署脚本能立刻看到"两个进程都没起来"而不是半个服务在跑）。
    try:
        validate_runtime_config(settings.jwt_secret)
    except RuntimeError as exc:
        log.error("配置不安全，拒绝启动：%s", exc)
        return 2
    stop = threading.Event()
    _install_signal_handlers(stop)
    try:
        result = run(
            once=args.once,
            wait_one=args.wait_one,
            owner=args.owner,
            concurrency=args.concurrency,
            drain_seconds=args.drain_seconds,
            stop=stop,
            max_tasks=args.max_tasks,
        )
    except Exception:
        log.exception("worker 异常退出")
        return 1

    if result.idle:
        log.info("队列为空：--once 直接退出（没有可领取的任务）")
    if not result.drained:
        # 只在 CLI 入口做有界终止：库函数 run() 里绝不 os._exit（那会杀掉调用方进程，
        # 包括测试宿主）。daemon 线程本身不阻止退出，这里再兜一次，保证部署重启
        # 不会卡在"排空超时但进程不走"的状态。
        log.warning("排空未完成，强制结束本进程（不触碰其它进程）")
        logging.shutdown()
        os._exit(result.exit_code)
    return result.exit_code


if __name__ == "__main__":  # pragma: no cover - 入口
    sys.exit(main())
