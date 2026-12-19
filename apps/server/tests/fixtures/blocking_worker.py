"""进程级夹具：起一个"卡在供应商轮询里"的真实 worker。

用途只有一个——验证 SIGTERM 之后进程能否在排空上限内**真的**退出，并且把任务
留在可恢复阶段。所以这里**不打桩队列**：真正的 ``app.queue_worker.main()``、
真正的租约、真正的 SQLite 文件库，只有供应商客户端是本地假的（测试禁止联网）。

用法：``python tests/fixtures/blocking_worker.py --drain-seconds 2``
由 ``tests/test_worker_recovery.py`` 以子进程方式启动，不接受手工调用。
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

SERVER_ROOT = Path(__file__).resolve().parents[2]
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))


class _BlockingProvider:
    """已提交任务的恢复查询：一直不返回，模拟供应商永远 pending。"""

    name = "blocking-mock"
    supports_resume = True
    supported_kinds = ("video",)

    def __init__(self, block_seconds: float) -> None:
        self.block_seconds = block_seconds
        self.submit_calls = 0
        self.poll_calls = 0

    def submit_task(self, request):  # pragma: no cover - 恢复路径不应走到这里
        self.submit_calls += 1
        raise AssertionError("已提交任务绝不允许重新创建")

    def poll_task(self, request):
        self.poll_calls += 1
        time.sleep(self.block_seconds)
        from app.providers.base import GenResult

        return GenResult(status="failed", error_code="provider_timeout", error_message="醒了")


def main() -> int:
    block = float(os.environ.get("HUABU_TEST_BLOCK_SECONDS", "120"))

    from app import worker

    provider = _BlockingProvider(block)
    worker.self_provider = lambda *_args, **_kwargs: (provider, None, "")

    from app import queue_worker

    return queue_worker.main()


if __name__ == "__main__":
    sys.exit(main())
