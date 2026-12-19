"""统一的 HTTP 超时配置。

背景：之前所有适配器都用 `httpx.Client(timeout=180)`，这个浮点数会同时
作用到 connect / read / write / pool。于是 DNS 抖动或对端不回 SYN 时，
一次连接尝试要干等 180 秒——生成任务看起来"卡住"，用户只能干等。

这里把连接类超时压到 10 秒：连不上就快速失败、交给上层重试，
把长超时留给真正在出内容的 read。
"""

from __future__ import annotations

import httpx

# 连接建立最多等 10 秒（DNS + TCP 握手）
CONNECT_TIMEOUT = 10.0
# 连接池排队最多等 10 秒
POOL_TIMEOUT = 10.0
# 写请求体最多 30 秒
WRITE_TIMEOUT = 30.0


def http_timeout(read: float) -> httpx.Timeout:
    """read 用调用方给的值（生成类接口本来就要等很久）。"""
    return httpx.Timeout(
        connect=CONNECT_TIMEOUT,
        read=read,
        write=WRITE_TIMEOUT,
        pool=POOL_TIMEOUT,
    )
