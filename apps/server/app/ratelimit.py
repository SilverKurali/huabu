"""按供应商的 RPM 限流（进程内滑动窗口）。

worker 在线程池里跑，这里用 threading.Lock 保护共享窗口。
超限时阻塞等待窗口释放——用户感受到的是"慢一点"，而不是供应商 429。
"""

import threading
import time

_lock = threading.Lock()
_windows: dict[str, list[float]] = {}

WINDOW = 60.0


def acquire(key: str, rpm: int, max_wait: float = 120.0, window: float = WINDOW) -> float:
    """占用一个配额，返回实际等待秒数。rpm<=0 表示不限流。

    等待超过 max_wait 时仍然放行（返回负值表示超时放行），
    由调用方决定是否记录告警，避免任务被永久卡住。
    """
    if rpm <= 0:
        return 0.0

    waited = 0.0
    deadline = time.time() + max_wait
    while True:
        now = time.time()
        with _lock:
            hits = _windows.setdefault(key, [])
            cutoff = now - window
            while hits and hits[0] < cutoff:
                hits.pop(0)
            if len(hits) < rpm:
                hits.append(now)
                return waited
            wait = max(0.05, hits[0] + window - now + 0.01)

        if time.time() + wait > deadline:
            # 等不起了：放行，交给平台去判（返回负值让调用方知道这次没守住限流）
            with _lock:
                _windows.setdefault(key, []).append(now)
            return -waited if waited else -0.01

        sleep_for = min(wait, 2.0)
        time.sleep(sleep_for)
        waited += sleep_for


def snapshot(window: float = WINDOW) -> dict[str, int]:
    now = time.time()
    out: dict[str, int] = {}
    with _lock:
        for k, hits in _windows.items():
            out[k] = len([t for t in hits if t > now - window])
    return out
