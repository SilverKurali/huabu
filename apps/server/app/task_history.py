"""用户任务中心：本人历史分页 / 目标可用性 / 素材可用性 / 账本摘要。

这个模块是**纯只读**的：只 ``SELECT``，不物化每日免费额度、不写回
``Task.credit_cost``、不触发结算、不改任何状态。任何"顺手补一条流水/修一下
状态"的想法都会让历史页面变成第二个结算入口——那正是设计里明确禁止的。

四个关键口径：

1. **本人过滤不可豁免**：包括 ``admin`` 在内，列表一律 ``Task.user_id == 当前用户``。
   旧端点 ``GET /api/tasks/{task_id}`` 里的管理员例外是那个端点自己的行为，
   新列表不复用，也不接受任何 ``user_id`` 参数。
2. **游标而不是 offset**：排序 ``created_at DESC, id DESC``，游标编码版本 + UTC 时间
   + UUID，严格校验；用 ``limit + 1`` 判断有没有下一页。同一 ``created_at`` 的行靠
   UUID 定序，翻页途中新增更晚的任务不会让旧页重复或漏行。
3. **批量补充，不逐行查**：本页占 1 条查询，目标（画布 + 项目）1 条、节点 1 条、
   素材 1 条、账本 1 条——页里有 1 行还是 20 行都是这个条数。
4. **账本实时回读**：``debited`` 含 ``consume`` / ``free_consume`` 以及**补扣
   ``adjust``**（负值）；``refunded`` 是所有正值；``net = debited - refunded`` 不 clamp。
   没有账本行时 ``has_records=False``，绝不用 ``Task.credit_cost`` 猜净扣，也不因为
   ``status=failed`` 就断言已经退款。

错误文案映射**只作用于历史 API**：``Task.error_message`` 里有供应商原始 body /
``str(exc)``，可能带密钥、账户句柄或远端 URL，所以这里按 ``error_code`` 换成固定
安全中文；未知 code 只在匹配安全短标识规则时原样返回，否则归一到
``unknown_error``。所有文案都不承诺"已退款"——退没退以账本摘要为准。
"""

import base64
import binascii
import json
import re
import uuid
from datetime import datetime, timezone
from typing import NamedTuple

from sqlalchemy import and_, literal, or_, select
from sqlalchemy.orm import Session

from . import storage
from .providers.errors import SAFE_MESSAGES as _PROVIDER_SAFE_MESSAGES
from .models import Asset, Canvas, CanvasNode, Ledger, Project, ProjectCollaborator, Task, User
from .task_history_schemas import (
    TaskHistoryChargeEntry,
    TaskHistoryCharges,
    TaskHistoryItem,
    TaskHistoryPage,
    TaskHistoryResult,
    TaskHistoryTarget,
)

DEFAULT_LIMIT = 20
MIN_LIMIT = 1
MAX_LIMIT = 100

#: 真实存在的任务状态（源码只写这四个；不虚构 cancelled）。
STATUSES: tuple[str, ...] = ("pending", "running", "succeeded", "failed")
STATUS_FAILED = "failed"

#: 游标格式：``v1.<base64url(紧凑 JSON {"t": ISO8601 UTC, "i": UUID})>``
CURSOR_VERSION = "v1"
CURSOR_MAX_LENGTH = 200
#: base64url 字母表；出现别的字符直接判非法，不进解码器
_CURSOR_BLOB_RE = re.compile(r"\A[A-Za-z0-9_-]+\Z")
_SAFE_CODE_RE = re.compile(r"\A[a-z][a-z0-9_]{0,63}\Z")

UNKNOWN_ERROR_CODE = "unknown_error"
GENERIC_ERROR_MESSAGE = "生成失败，请联系管理员并提供任务编号"

#: ``error_code`` → 安全中文文案。**只描述发生了什么，不承诺任何退款/退回。**
SAFE_ERROR_MESSAGES: dict[str, str] = {
    "provider_not_configured": "该模型暂时没有可用的生成通道，请联系管理员",
    "provider_unavailable": "生成通道当前不可用，请联系管理员",
    "provider_credentials_changed": "生成通道配置已变更，请联系管理员",
    "provider_unsupported": "该通道不支持当前生成类型，请联系管理员",
    "provider_need_file_api": "该通道不支持当前文件提交方式，请联系管理员",
    "provider_unreachable": "生成服务连接失败，请稍后重试",
    "provider_timeout": "生成超时，任务已停止等待",
    "provider_busy": "生成服务繁忙，请稍后再试",
    "insufficient_user_quota": "生成服务额度不足，请联系管理员",
    "provider_error": "生成服务未能完成该任务，请稍后重试",
    "provider_bad_response": "生成服务返回异常，请稍后重试",
    "provider_empty": "生成服务没有返回结果，请稍后重试",
    "provider_no_image": "生成服务没有返回图片，请稍后重试",
    "provider_video_failed": "视频生成失败，请稍后重试",
    "provider_fetch_failed": "结果文件下载失败，请联系管理员",
    "provider_submit_uncertain": "远端任务状态不确定，请勿重复提交，可联系管理员核对",
    "provider_resume_unsupported": "该任务无法在服务端恢复，请联系管理员",
    "video_queue_full": "视频任务排队已满，请稍后再试",
    "deadline_exceeded": "任务超过总时限，已停止等待",
    "invalid_reference": "输入素材不满足该模型要求，请检查上游节点",
    "no_audio_input": "语音识别需要上游音频节点或上传音频文件",
    "unsupported_kind": "当前版本不支持该生成类型",
    "unsupported_format": "当前版本不支持该文件格式",
    "worker_error": "任务执行异常，请联系管理员",
    "settlement_error": "任务结算异常，请联系管理员",
    # 用户主动取消：**本表唯一允许承诺退款的一条**。它只由
    # ``routers.generate.cancel_task`` 写入，而那条路径必定按原钱包全额退款
    # （paid 回付费钱包、free 回原日期桶，见 ``worker.refund_task``），
    # 409 的两种情形一概不写这个码，所以这里写"已退回"不会骗人。
    "cancelled_by_user": "已取消：本次未提交上游，预扣积分已原路退回",
    # ``providers.errors.SAFE_MESSAGES`` 里的新码（ffmpeg / 余额 / 参数 / 审核 / 远端失败）。
    # **顺序不能反**：本表是现在真正在跑的老码，新表只做追加；反过来会把老码文案
    # 盖成 ``GENERIC_ERROR_MESSAGE``，那比"新码没文案"更严重的回归。
    **_PROVIDER_SAFE_MESSAGES,
    # 收口最后两个没有安全文案的闭集码：它们以前会掉进 ``GENERIC_ERROR_MESSAGE``，
    # 不泄漏但也不具体，运营看到「任务失败」根本没法判断该找谁。
    # 客户端 ``apps/client/src/canvas/upstreamErrors.ts`` 的码表已覆盖 33/33，
    # 这里是服务端那一半；两边的完整性由测试分别钉住
    # （``tests/test_error_code_messages_complete.py`` 断言 ``ALL_CODES`` 全覆盖）。
    "provider_task_failed": "上游任务已失败，无法继续等待结果，请重新发起",
    "unsupported_operation": "当前版本不支持该操作，请联系管理员",
}


class TaskHistoryParamError(ValueError):
    """请求参数不合契约。``code`` 由路由翻成 400，``message`` 不含原始输入。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _invalid_limit() -> TaskHistoryParamError:
    return TaskHistoryParamError(
        "invalid_limit", f"每页数量需在 {MIN_LIMIT}–{MAX_LIMIT} 之间"
    )


def _invalid_status() -> TaskHistoryParamError:
    return TaskHistoryParamError(
        "invalid_status", "任务状态筛选无效，请重新选择"
    )


def _invalid_cursor() -> TaskHistoryParamError:
    return TaskHistoryParamError(
        "invalid_cursor", "分页参数无效，请重新打开任务中心"
    )


# --------------------------------------------------------------------------- #
# 时间归一：SQLite 存 naive，业务一律当 UTC 解释
# --------------------------------------------------------------------------- #


def _as_utc_naive(value: datetime) -> datetime:
    """库里的时间没有时区 → 视为 UTC；带时区的先换算成 UTC 再去掉时区。"""
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _as_utc_aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    return None if value is None else _as_utc_aware(value).isoformat()


# --------------------------------------------------------------------------- #
# 游标
# --------------------------------------------------------------------------- #


def encode_cursor(created_at: datetime, task_id: uuid.UUID) -> str:
    """下一页游标：版本 + UTC 时间 + UUID。只有服务端能生成，但**不代表授权**。"""
    payload = {"t": _as_utc_aware(created_at).isoformat(), "i": str(task_id)}
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return f"{CURSOR_VERSION}.{base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')}"


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    """严格解析游标；任何不合格都抛 ``invalid_cursor``，且**不回显原输入**。

    校验顺序：长度 → 版本前缀 → base64url 字母表 → JSON 对象 → 键集合/类型 →
    时间必须带时区 → UUID。这样"看起来像游标"的垃圾不会进到 SQL 参数里。
    """
    if not isinstance(cursor, str) or not cursor or len(cursor) > CURSOR_MAX_LENGTH:
        raise _invalid_cursor()
    version, separator, blob = cursor.partition(".")
    if version != CURSOR_VERSION or not separator or not blob:
        raise _invalid_cursor()
    if not _CURSOR_BLOB_RE.fullmatch(blob):
        raise _invalid_cursor()
    padded = blob + "=" * (-len(blob) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        payload = json.loads(raw.decode("utf-8"))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise _invalid_cursor() from None
    if not isinstance(payload, dict) or set(payload) != {"t", "i"}:
        raise _invalid_cursor()
    stamp, raw_id = payload["t"], payload["i"]
    if not isinstance(stamp, str) or not isinstance(raw_id, str):
        raise _invalid_cursor()
    if len(stamp) > 40 or len(raw_id) > 36:
        raise _invalid_cursor()
    try:
        created_at = datetime.fromisoformat(stamp)
    except ValueError:
        raise _invalid_cursor() from None
    if created_at.tzinfo is None:
        raise _invalid_cursor()
    # 归一化也必须在守卫里：``0001-01-01T00:00:00+14:00`` 与
    # ``9999-12-31T23:59:59-14:00`` 都能过 fromisoformat，但换算成 UTC 会越过
    # datetime 可表示范围，``astimezone`` 抛 OverflowError。放到这里外面就是 500。
    try:
        normalized = _as_utc_naive(created_at)
    except (OverflowError, ValueError, OSError):
        raise _invalid_cursor() from None
    try:
        task_id = uuid.UUID(raw_id)
    except (ValueError, AttributeError, TypeError):
        raise _invalid_cursor() from None
    return normalized, task_id


# --------------------------------------------------------------------------- #
# 查询参数
# --------------------------------------------------------------------------- #


def parse_query(
    limit: int, status: str | None, cursor: str | None
) -> tuple[int, str | None, tuple[datetime, uuid.UUID] | None]:
    if not isinstance(limit, int) or isinstance(limit, bool):
        raise _invalid_limit()
    if limit < MIN_LIMIT or limit > MAX_LIMIT:
        raise _invalid_limit()
    if status is not None:
        if status not in STATUSES:
            raise _invalid_status()
    decoded = None if cursor is None else decode_cursor(cursor)
    return limit, status, decoded


# --------------------------------------------------------------------------- #
# 分页
# --------------------------------------------------------------------------- #


def _page_rows(
    session: Session,
    user_id: uuid.UUID,
    limit: int,
    status: str | None,
    cursor: tuple[datetime, uuid.UUID] | None,
) -> list[Task]:
    statement = select(Task).where(Task.user_id == user_id)
    if status is not None:
        statement = statement.where(Task.status == status)
    if cursor is not None:
        created_at, task_id = cursor
        statement = statement.where(
            or_(
                Task.created_at < created_at,
                and_(Task.created_at == created_at, Task.id < task_id),
            )
        )
    statement = statement.order_by(Task.created_at.desc(), Task.id.desc()).limit(limit + 1)
    return list(session.scalars(statement))


# --------------------------------------------------------------------------- #
# 批量补充：目标 / 素材 / 账本（每类固定一条查询）
# --------------------------------------------------------------------------- #


class _CanvasTarget(NamedTuple):
    """画布级信息（不含节点）：同一画布上的所有任务共享这一份。"""

    project_id: str | None
    project_name: str | None
    canvas_name: str | None
    canvas_available: bool


def load_targets(
    session: Session,
    user: User,
    tasks: list[Task],
) -> tuple[dict[uuid.UUID, _CanvasTarget], set[tuple[uuid.UUID, str]]]:
    """本页任务的画布级信息 + 现存节点键集合，一条 join 查询 + 一条节点查询。

    可见性与 ``routers/canvas.py`` 的访问模型对齐：owner、admin 角色、以及
    **项目协作者**都能合法读画布并在上面生成任务——只认 ``owner_id`` 会把
    这两类合法访问者的任务全部误报成「目标画布已删除或不可访问」（实测：
    admin 账号在另一 admin 拥有的演示项目画布上生成，任务中心全员误报）。
    真正无关的画布（脏数据/历史迁移）仍然不进结果，不披露别人的项目名。

    **这里刻意不产出 ``node_available``。** 同一画布上的不同任务指向不同节点
    （可能已删、已移到别的图），节点可用性必须逐任务判定；若把 ``node_available``
    挂在“每画布一份”的对象上，同页里任意一个任务命中节点就会让整块画布的
    其它任务都变成“可定位”，UI 会给出错误入口。所以只返回
    ``(canvas_id, node_id)`` 的存在性集合，由 :func:`_target_for` 按任务组装。
    """
    canvas_ids = {task.canvas_id for task in tasks if task.canvas_id is not None}
    node_keys = {(task.canvas_id, task.node_id) for task in tasks}
    targets: dict[uuid.UUID, _CanvasTarget] = {}
    if canvas_ids:
        visibility = [Project.owner_id == user.id]
        if user.role == "admin":
            visibility.append(literal(True))
        else:
            collab_ids = session.scalars(
                select(ProjectCollaborator.project_id).where(
                    ProjectCollaborator.user_id == user.id
                )
            ).all()
            if collab_ids:
                visibility.append(Project.id.in_(collab_ids))
        rows = session.execute(
            select(
                Canvas.id,
                Canvas.name,
                Canvas.deleted_at,
                Project.id,
                Project.name,
                Project.deleted_at,
            )
            .join(Project, Project.id == Canvas.project_id)
            .where(Canvas.id.in_(canvas_ids), or_(*visibility))
        ).all()
        for canvas_id, canvas_name, canvas_deleted, project_id, project_name, project_deleted in rows:
            available = canvas_deleted is None and project_deleted is None
            targets[canvas_id] = _CanvasTarget(
                project_id=str(project_id) if available else None,
                project_name=project_name if available else None,
                canvas_name=canvas_name if available else None,
                canvas_available=available,
            )

    present: set[tuple[uuid.UUID, str]] = set()
    node_ids = {node_id for _, node_id in node_keys}
    if node_ids:
        node_rows = session.execute(
            select(CanvasNode.id, CanvasNode.canvas_id).where(CanvasNode.id.in_(node_ids))
        ).all()
        # 节点 id 是全局主键，但定位必须同时核对 canvas_id：同名节点在别的图上不算可定位
        present = {(canvas_id, node_id) for node_id, canvas_id in node_rows}
    return targets, present


def _target_for(
    task: Task,
    canvas_targets: dict[uuid.UUID, _CanvasTarget],
    present_nodes: set[tuple[uuid.UUID, str]],
) -> TaskHistoryTarget:
    """按**单个任务**组装目标可用性；每次返回独立对象，绝不共享可变状态。"""
    base = canvas_targets.get(task.canvas_id)
    if base is None:
        # 画布行整个不见了（或不属于本人）：全部不可用、不披露任何名称
        return TaskHistoryTarget()
    return TaskHistoryTarget(
        project_id=base.project_id,
        project_name=base.project_name,
        canvas_name=base.canvas_name,
        canvas_available=base.canvas_available,
        node_available=(
            base.canvas_available and (task.canvas_id, task.node_id) in present_nodes
        ),
    )


def load_results(
    session: Session,
    user_id: uuid.UUID,
    tasks: list[Task],
) -> dict[uuid.UUID, TaskHistoryResult]:
    """本页任务的结果素材（只查本人的），一条查询；文件存在性逐个 stat，不读内容。"""
    asset_ids = {task.asset_id for task in tasks if task.asset_id is not None}
    if not asset_ids:
        return {}
    rows = session.execute(
        select(Asset.id, Asset.kind, Asset.storage_key).where(
            Asset.id.in_(asset_ids), Asset.owner_id == user_id
        )
    ).all()
    results: dict[uuid.UUID, TaskHistoryResult] = {}
    for asset_id, kind, storage_key in rows:
        try:
            available = storage.asset_path(storage_key).exists()
        except (OSError, ValueError):
            # 脏 storage_key（例如含 NUL）也只当"不可用"，不能让整个列表 500
            available = False
        results[asset_id] = TaskHistoryResult(
            asset_id=str(asset_id), kind=kind, available=available
        )
    return results


def load_charges(
    session: Session,
    user_id: uuid.UUID,
    tasks: list[Task],
) -> dict[str, TaskHistoryCharges]:
    """本页任务的账本摘要，一条查询，按 (task, wallet, bucket) 在内存里分组。

    ``debited`` 是所有负 ``amount`` 的绝对值之和 —— **必须**包含补扣 ``adjust``；
    ``refunded`` 是所有正 ``amount`` 之和。金额为 0 的行也算"有记录"，
    只是不改变扣退数字。
    """
    ref_ids = [str(task.id) for task in tasks]
    charges = {ref_id: TaskHistoryCharges(has_records=False, entries=[]) for ref_id in ref_ids}
    if not ref_ids:
        return charges
    rows = session.execute(
        select(Ledger.ref_id, Ledger.wallet, Ledger.bucket, Ledger.amount).where(
            Ledger.user_id == user_id,
            Ledger.ref_type == "task",
            Ledger.ref_id.in_(ref_ids),
        )
    ).all()
    aggregated: dict[tuple[str, str, str | None], list[int]] = {}
    for ref_id, wallet, bucket, amount in rows:
        key = (ref_id, wallet or "paid", bucket)
        totals = aggregated.setdefault(key, [0, 0])
        value = int(amount)
        if value < 0:
            totals[0] += -value
        elif value > 0:
            totals[1] += value
    for (ref_id, wallet, bucket), (debited, refunded) in sorted(
        aggregated.items(), key=lambda item: (item[0][0], item[0][1], item[0][2] or "")
    ):
        charges[ref_id].entries.append(
            TaskHistoryChargeEntry(
                wallet=wallet,
                bucket=bucket,
                debited=debited,
                refunded=refunded,
                net=debited - refunded,
            )
        )
    for entry in charges.values():
        entry.has_records = bool(entry.entries)
    return charges


# --------------------------------------------------------------------------- #
# 组装
# --------------------------------------------------------------------------- #


def _error_fields(task: Task) -> tuple[str | None, str | None]:
    """只有失败任务才有错误原因；非终态/成功的旧错误字段一律不外泄。"""
    if task.status != STATUS_FAILED:
        return None, None
    raw_code = task.error_code
    code = raw_code if isinstance(raw_code, str) and _SAFE_CODE_RE.fullmatch(raw_code) else UNKNOWN_ERROR_CODE
    return code, SAFE_ERROR_MESSAGES.get(code, GENERIC_ERROR_MESSAGE)


def build_history_page(
    session: Session,
    user: User,
    limit: int,
    status: str | None,
    cursor: tuple[datetime, uuid.UUID] | None,
) -> TaskHistoryPage:
    """组装一页历史。空页时只跑任务查询，不做多余的 in_() 空查询。"""
    rows = _page_rows(session, user.id, limit, status, cursor)
    has_more = len(rows) > limit
    page = rows[:limit]
    if not page:
        return TaskHistoryPage(items=[], next_cursor=None)

    canvas_targets, present_nodes = load_targets(session, user, page)
    results = load_results(session, user.id, page)
    charges = load_charges(session, user.id, page)

    items: list[TaskHistoryItem] = []
    for task in page:
        error_code, error_message = _error_fields(task)
        items.append(
            TaskHistoryItem(
                id=str(task.id),
                model_id=task.model_id,
                wallet=task.wallet or "paid",
                status=task.status,
                phase=task.phase,
                created_at=_iso(task.created_at) or "",
                started_at=_iso(task.started_at),
                finished_at=_iso(task.finished_at),
                canvas_id=str(task.canvas_id),
                node_id=task.node_id,
                error_code=error_code,
                error_message=error_message,
                target=_target_for(task, canvas_targets, present_nodes),
                result=results.get(task.asset_id) if task.asset_id is not None else None,
                charges=charges.get(
                    str(task.id), TaskHistoryCharges(has_records=False, entries=[])
                ),
            )
        )

    next_cursor = (
        encode_cursor(page[-1].created_at, page[-1].id)
        if has_more and page[-1].created_at is not None
        else None
    )
    return TaskHistoryPage(items=items, next_cursor=next_cursor)
