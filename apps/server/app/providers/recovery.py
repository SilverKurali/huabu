"""异步任务的恢复数据（Toonflow ``saveTaskData`` 的 Python 等价物）。

Toonflow 的 ``ProviderContext.saveTaskData(data)`` 语义（``packages/providers/types.d.ts``）：

- 供应商**接单后立刻**把"恢复所需的最小数据"交给宿主持久化；
- 数据必须是可持久化 JSON，**不得**含密钥、请求凭据、二进制或运行时对象；
- 进程崩溃/重启后，宿主拿这份数据就能续查原任务，**不需要重新提交**；
- 宿主不支持时用可选链调用，供应商不得因此失败。

本仓原先的恢复能力只有 ``Task.provider_task_id`` 一个字段：够用于"只按 ID 轮询"的
供应商（minimax / dashscope / volcengine / agnes），但一旦某家的续查还需要
「轮询游标」「多个上游 ID（参考图任务会拆成 N 个子任务）」「签名有效期」这类
额外字段，就只能重新提交——既多花钱又可能产生重复产物。

这里的落地方式：

- 适配器拿到上游 ID 的那一刻调 :func:`save_task_data`，**不碰数据库**（适配器不该有事务）；
- 数据先进**当前线程**的缓冲区；
- ``worker`` 随后调 ``task_queue.checkpoint()``，由它把缓冲区里的记录
  合并进 ``Task.params_json["_recovery"]`` 并随 checkpoint 一起提交。
  提交点是"已经知道上游 ID"之后的第一笔写事务，语义正好等价于 Toonflow 的
  "接单即落"。
- 恢复时用 :func:`load` 从 ``Task.params_json`` 取回，喂给 ``PollRequest.data``。

为什么塞 ``params_json`` 而不是加一列：``params_json`` 是 ``Task`` 上已有的 JSON 列，
**不出现在任何 API 响应里**（``task_history_schemas`` 的字段白名单明确排除它，
``TaskOut`` 也是显式字段表），加列则要动 ``models.py`` + ``migrate.py`` 两处迁移。
记录统一挂在 ``_recovery`` 这个下划线键下，``task_queue.strip_reserved()``
负责在需要"纯业务参数"的地方把它剥掉。
"""

from __future__ import annotations

import json
import threading
from collections.abc import Iterable, Mapping
from datetime import datetime, timezone
from typing import Any

#: ``params_json`` 里放恢复记录的保留键。下划线前缀 = "不是业务参数"。
RECOVERY_KEY = "_recovery"

#: 记录格式版本。将来若要改结构，靠它判断"这条记录还能不能读"。
RECOVERY_VERSION = 1

#: 单份恢复数据的上限（Toonflow 用 1MB）。
MAX_BYTES = 1024 * 1024

#: 嵌套深度上限（Toonflow 用 32 层）。
MAX_DEPTH = 32

#: 键名归一化后命中这些词，就认为它装的是凭据。比较前会去掉 ``-`` 和 ``_``、转小写。
_SECRET_FIELD_NAMES: frozenset[str] = frozenset(
    {
        "apikey",
        "secret",
        "token",
        "password",
        "authorization",
        "cookie",
        "credential",
        "privatekey",
        "accesskey",
        "accesstoken",
        "refreshtoken",
        "clientsecret",
        "secretaccesskey",
        "sessiontoken",
        "bearertoken",
        "signature",
    }
)

#: 值里出现这两种形态，即使没有键名也判为凭据。
_BEARER_RE_MARKERS: tuple[str, ...] = ("bearer ", "basic ")

#: 二进制 / 大体积内联数据的标志。
_DATA_URL_PREFIX = "data:"


class TaskDataError(ValueError):
    """恢复数据不合契约（含密钥、含二进制、超限、不可 JSON 序列化）。"""


def _normalize_key(name: str) -> str:
    """键名归一：去 ``-``/``_``/空白，转小写。``api-key`` 与 ``apiKey`` 等价。"""
    return name.replace("-", "").replace("_", "").replace(" ", "").lower()


def _secret_values(secrets: Iterable[str] | None) -> list[str]:
    """收集"绝对不该出现在恢复数据里"的已知密钥值（含 URL 编码形态）。"""
    out: list[str] = []
    for raw in secrets or ():
        if not isinstance(raw, str):
            continue
        value = raw.strip()
        if len(value) < 6:
            continue
        out.append(value)
        head, _, tail = value.partition(" ")
        if head.lower() in ("bearer", "basic") and len(tail.strip()) >= 6:
            out.append(tail.strip())
    return out


def _check(value: Any, *, depth: int, secrets: list[str], path: str) -> None:
    """递归校验：类型可 JSON 化、深度受限、无凭据、无二进制。"""
    if depth > MAX_DEPTH:
        raise TaskDataError(f"任务恢复数据嵌套超过 {MAX_DEPTH} 层（{path}）")
    if isinstance(value, Mapping):
        for key, item in value.items():
            if not isinstance(key, str):
                raise TaskDataError(f"任务恢复数据的键必须是字符串（{path}）")
            if _normalize_key(key) in _SECRET_FIELD_NAMES:
                raise TaskDataError(f"任务恢复数据不能包含密钥或请求凭据（{path}.{key}）")
            _check(item, depth=depth + 1, secrets=secrets, path=f"{path}.{key}")
        return
    if isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            _check(item, depth=depth + 1, secrets=secrets, path=f"{path}[{index}]")
        return
    if value is None or isinstance(value, (bool, int, float)):
        return
    if isinstance(value, str):
        _check_text(value, secrets=secrets, path=path)
        return
    raise TaskDataError(
        f"任务恢复数据只能是 JSON 标量/对象/数组，收到 {type(value).__name__}（{path}）"
    )


def _check_text(text: str, *, secrets: list[str], path: str) -> None:
    """字符串值的凭据/二进制检查。"""
    lowered = text.lower()
    if lowered.startswith(_DATA_URL_PREFIX):
        raise TaskDataError(f"任务恢复数据不能包含二进制或内联 data URL（{path}）")
    for marker in _BEARER_RE_MARKERS:
        if marker in lowered:
            raise TaskDataError(f"任务恢复数据不能包含请求凭据（{path}）")
    for secret in secrets:
        if secret in text:
            raise TaskDataError(f"任务恢复数据不能包含密钥或请求凭据（{path}）")
    # ``https://user:pass@host`` 形态
    if "@" in text and "://" in text:
        head, _, tail = text.partition("://")
        if head.lower() in ("http", "https") and "@" in tail.split("/", 1)[0]:
            raise TaskDataError(f"任务恢复数据不能包含请求凭据（{path}）")


def validate(data: Any, *, secrets: Iterable[str] | None = None) -> dict[str, Any]:
    """校验并返回一份**深拷贝**的恢复数据（不合契约直接抛 :class:`TaskDataError`）。

    ``secrets`` 传当前 Key，这样"密钥恰好被上游回显进某个字段"也能被拦下。
    """
    if not isinstance(data, Mapping):
        raise TaskDataError("任务恢复数据必须是一个对象（dict）")
    known = _secret_values(secrets)
    _check(data, depth=0, secrets=known, path="data")
    try:
        encoded = json.dumps(dict(data), ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise TaskDataError(f"任务恢复数据无法序列化为 JSON：{exc}") from exc
    size = len(encoded.encode("utf-8"))
    if size > MAX_BYTES:
        raise TaskDataError(f"任务恢复数据超过 {MAX_BYTES} 字节上限（实际 {size}）")
    # 用 round-trip 的结果，确保落库的内容与校验时看到的一致
    return json.loads(encoded)


# --------------------------------------------------------------------------- #
# 线程内缓冲：适配器 -> worker 的交接通道
# --------------------------------------------------------------------------- #

_local = threading.local()


def _buffer() -> list[dict[str, Any]]:
    bucket = getattr(_local, "pending", None)
    if bucket is None:
        bucket = []
        _local.pending = bucket
    return bucket


def save_task_data(data: Any, *, secrets: Iterable[str] | None = None) -> None:
    """适配器在拿到上游任务 ID 后调用：把恢复数据交给当前线程的缓冲区。

    - 不写库、不发网络请求、不抛业务异常（除非数据本身不合契约——
      那是供应商实现 bug，必须早失败，否则会写入脏数据）。
    - 同一线程内多次调用会**合并**（后者覆盖同名字段），因为有的供应商
      先拿到主任务 ID、再拿到子任务 ID。
    """
    record = validate(data, secrets=secrets)
    bucket = _buffer()
    if bucket:
        merged = dict(bucket[-1])
        merged.update(record)
        bucket[-1] = merged
    else:
        bucket.append(record)


def pending() -> dict[str, Any] | None:
    """看一眼当前线程的缓冲区（不消费）。"""
    bucket = _buffer()
    return bucket[-1] if bucket else None


def take_pending() -> dict[str, Any] | None:
    """取走并清空当前线程的缓冲区。由 ``task_queue.checkpoint()`` 调用。"""
    bucket = _buffer()
    if not bucket:
        return None
    merged: dict[str, Any] = {}
    for item in bucket:
        merged.update(item)
    bucket.clear()
    return merged


def reset_pending() -> None:
    """清空缓冲区。

    ``queue_worker`` 在每个执行槽开始前调用：线程是复用的，
    上一个任务留下的半截记录绝不能挂到下一个任务头上。
    """
    _buffer().clear()


# --------------------------------------------------------------------------- #
# 落库 / 读取
# --------------------------------------------------------------------------- #


def build_record(data: Mapping[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """把校验过的数据包成带版本与时间戳的记录（落进 ``params_json["_recovery"]``）。"""
    moment = now or datetime.now(timezone.utc)
    return {
        "version": RECOVERY_VERSION,
        "saved_at": moment.astimezone(timezone.utc).isoformat(),
        "data": dict(data),
    }


def merge_into_params(
    params: Mapping[str, Any] | None,
    record: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """把恢复记录并进一份 params 字典（返回新字典，不改原对象）。"""
    merged = dict(params or {})
    if record:
        merged[RECOVERY_KEY] = dict(record)
    return merged


def load(task: Any) -> dict[str, Any] | None:
    """从 ``Task.params_json`` 里取回恢复数据；没有/版本不符就返回 ``None``。

    只读，不抛异常：恢复数据坏掉不该让任务直接失败，退回"只按 provider_task_id 续查"。
    """
    raw = getattr(task, "params_json", None)
    if not raw:
        return None
    try:
        params = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(params, dict):
        return None
    record = params.get(RECOVERY_KEY)
    if not isinstance(record, dict):
        return None
    if record.get("version") != RECOVERY_VERSION:
        return None
    data = record.get("data")
    return dict(data) if isinstance(data, dict) else None


def load_record(task: Any) -> dict[str, Any] | None:
    """取回**整条**记录（含 ``version``/``saved_at``），供诊断/管理后台使用。"""
    raw = getattr(task, "params_json", None)
    if not raw:
        return None
    try:
        params = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(params, dict):
        return None
    record = params.get(RECOVERY_KEY)
    if not isinstance(record, dict) or record.get("version") != RECOVERY_VERSION:
        return None
    return dict(record)


__all__ = [
    "MAX_BYTES",
    "MAX_DEPTH",
    "RECOVERY_KEY",
    "RECOVERY_VERSION",
    "TaskDataError",
    "build_record",
    "load",
    "load_record",
    "merge_into_params",
    "pending",
    "reset_pending",
    "save_task_data",
    "take_pending",
    "validate",
]
