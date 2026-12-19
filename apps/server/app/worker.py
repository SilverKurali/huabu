"""生成任务执行器：SQL 持久队列 + 显式 owner 执行。

本版把"执行"从 Web 请求里彻底拿出来：

- Web 只做鉴权、输入校验、**原子扣费 + 入队**（同一个事务），然后返回 task_id。
  进程内 ``BackgroundTasks`` 路径已删除，生产环境没有"顺手在本进程跑一下"的隐藏分支。
- 独立 worker（``python -m app.queue_worker``）用租约领取任务、独立心跳线程续租、
  每个副作用写入都先过 owner fence。
- 异步供应商（MiniMax / DashScope / Volcengine / Sapiens）拿到远端 ID 后**立刻**
  checkpoint 落库，之后重启只 poll 原 ID，绝不重新 create。

不能保证的事（必须如实写在文档里）
----------------------------------
"供应商已经接受，但本地 checkpoint 还没提交"这一段无法消除：钱已经花出去，
ID 可能永远找不回来。这种情况一律**明确失败 + 原钱包幂等退款**（
``provider_submit_uncertain``），既不自动重提（会重复付费），也不挂起等人工
（没有人工决议界面，挂起等于永久冻结用户积分）。错误消息会说明"供应商可能
已接收、本系统未重复发起"。**这不是 exactly-once。**
"""

from __future__ import annotations

import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone

from sqlalchemy import select, update

from . import settlement, task_queue, wallet as freewallet
from .config import settings
from .db import SessionLocal
from .keypool import mark_failure, mark_success, pick_key
from .ledger import refund
from .models import Asset, CanvasNode, Model, Provider, ProviderKey, Task, User
from .providers import build_provider, get_provider
from .providers.base import (
    GenResult,
    PollRequest,
    SubmitRequest,
    supports_two_phase,
)
from .ratelimit import acquire as rpm_acquire
from .result_versions import record_node_result
from .storage import asset_path, save_asset
from .tx import AccountInDebt

log = logging.getLogger("huabu.worker")


class ProviderUnavailable(RuntimeError):
    """任务指向的供应商配置行不存在/已停用。

    **绝不**因此回退到 .env 里的另一个供应商：那会拿别人的账户和另一个端点去付费。
    只有 ``tasks.provider`` 本身就是旧字符串名（.env 回退路径）时才允许走 get_provider。
    """


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _naive_utc(value: datetime | None) -> datetime | None:
    """SQLite 读回来的是 naive，内存里可能是 aware：统一到 naive UTC 再相减。"""
    if value is None:
        return None
    return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value


def _elapsed_ms(started: datetime | None, finished: datetime | None) -> int:
    start, end = _naive_utc(started), _naive_utc(finished)
    if start is None or end is None:
        return 0
    return int((end - start).total_seconds() * 1000)


# --------------------------------------------------------------------------- #
# 供应商解析
# --------------------------------------------------------------------------- #


def self_provider(session, provider_ref: str):
    """优先按数据库配置构造适配器（含 Key 池），找不到再回退到 .env 默认。

    返回 (provider, provider_row, api_key)，供失败时给对应 Key 打冷却。

    **签名是测试接缝**（多处测试用 ``lambda session, ref: (...)`` 替换它），
    不要加参数。恢复路径另走 ``_resolve_frozen``，它按提交时冻结的账户取 key，
    不会重新轮询 Key 池。
    """
    pid = None
    try:
        pid = uuid.UUID(str(provider_ref))
    except (ValueError, TypeError):
        pid = None

    if pid is not None:
        row = session.get(Provider, pid)
        if row is None or not row.enabled:
            # 供应商被删/停用：排队中的任务必须明确失败退款，
            # 绝不能"顺手用 .env 里那个供应商"顶上——那是另一个账户、另一个端点，
            # 会实实在在多花一次钱。
            raise ProviderUnavailable(f"供应商 {str(provider_ref)[:36]} 已不存在或已停用")
        key = pick_key(session, row)
        return build_provider(row.adapter, row.base_url, key), row, key

    # 只有旧库里 tasks.provider 直接存**契约认可的字符串名**（.env 回退路径）才允许回退。
    # 认不出的名字一律失败：猜一个供应商 = 换账户换端点付费。
    name = str(provider_ref)
    if name not in LEGACY_ENV_PROVIDERS:
        raise ProviderUnavailable(f"无法识别的供应商标识 {name[:32]!r}")
    fallback = get_provider("sapiens" if name in ("agnes", "sapiens") else "openai_compatible")
    return fallback, None, ""


def _key_ref_for(session, provider_row, api_key: str) -> str | None:
    """把"这次用了哪条 Key"翻译成不可逆句柄（``provider_keys.id``），用于冻结账户。

    只记行 id，不记密钥；换 Key、删 Key、改 base_url 都能因此被发现。
    """
    if provider_row is None or not api_key:
        return None
    key_id = session.scalar(
        select(ProviderKey.id)
        .where(ProviderKey.provider_id == provider_row.id, ProviderKey.api_key == api_key)
        .limit(1)
    )
    return None if key_id is None else str(key_id)


#: 旧库里 ``tasks.provider`` 可能是**字符串名字**（.env 回退路径），不是供应商 UUID。
#: 这些名字必须能被恢复，且同样要验证"当前 .env 凭据 == 提交时用的那份"。
#: 认不出来的名字一律拒绝——绝不"猜一个供应商"去查别人的原任务。
LEGACY_ENV_PROVIDERS: dict[str, tuple[str, str, str]] = {
    "agnes": ("sapiens", "agnes_base_url", "agnes_api_key"),
    "sapiens": ("sapiens", "agnes_base_url", "agnes_api_key"),
    "laozhang": ("openai_compatible", "provider_base_url", "provider_api_key"),
    "openai_compatible": ("openai_compatible", "provider_base_url", "provider_api_key"),
}


def _legacy_env_view(name: str) -> tuple[str, str, str]:
    """把旧字符串供应商名解析成 (adapter, base_url, secret)，全部来自当前配置。"""
    adapter, base_field, key_field = LEGACY_ENV_PROVIDERS[name]
    return adapter, str(getattr(settings, base_field) or ""), str(getattr(settings, key_field) or "")


def _credential_view(session, task: Task):
    """恢复时**当前**的 (provider_row, adapter, base_url, key_ref, secret)。

    这是"原账户还在不在"的唯一判据来源。两种来源都要走：

    1. ``tasks.provider`` 是供应商 UUID（管理后台配置的行）；
    2. ``tasks.provider`` 是旧字符串名（``agnes`` / ``sapiens`` / ``laozhang`` /
       ``openai_compatible``）——.env 回退路径，凭据来自 settings。

    解析不到、名字认不出、或能看出"提交时用的是另一份凭据"时抛 ``StaleFingerprint``：
    宁可安全失败退款，也绝不换一个账号去查别人的远端任务。
    """
    raw = str(task.provider or "")
    key_ref = task.provider_key_ref

    if raw in LEGACY_ENV_PROVIDERS:
        if key_ref:
            # .env 回退路径没有 ProviderKey 行；带了句柄说明数据被改过
            raise task_queue.StaleFingerprint("旧版 .env 供应商任务不应带账户句柄")
        adapter, base_url, secret = _legacy_env_view(raw)
        return None, adapter, base_url, None, secret

    try:
        pid = uuid.UUID(raw)
    except (ValueError, TypeError) as exc:
        raise task_queue.StaleFingerprint(
            f"提交时的供应商标识 {raw[:32]!r} 无法识别，不能用它恢复原任务"
        ) from exc

    row = session.get(Provider, pid)
    if row is None:
        raise task_queue.StaleFingerprint("提交时的供应商已被删除，无法用原账户查询")
    if not row.enabled:
        raise task_queue.StaleFingerprint("提交时的供应商已被停用，无法用原账户查询")

    if key_ref:
        try:
            key_id = uuid.UUID(str(key_ref))
        except (ValueError, TypeError) as exc:
            raise task_queue.StaleFingerprint("提交时的账户句柄已损坏") from exc
        key_row = session.get(ProviderKey, key_id)
        if key_row is None or key_row.provider_id != row.id:
            raise task_queue.StaleFingerprint("提交时使用的账户已不存在，不能用别的账户查询原任务")
        if not key_row.enabled:
            raise task_queue.StaleFingerprint("提交时使用的账户已被停用，不能用别的账户查询原任务")
        secret = key_row.api_key
    else:
        secret = row.api_key
    return row, row.adapter, row.base_url, key_ref, secret


def _resolve_frozen(session, task: Task):
    """恢复路径：按提交时冻结的上下文重建适配器，绝不换账号。

    指纹里拌了 ``sha256(原 api_key)``，所以"同一个 ProviderKey 行、后台把 key
    改了"同样会被判为漂移。任何漂移（供应商删除/停用、账户不可用、base_url 或
    adapter 改动、模型改动、凭据替换）都抛 ``StaleFingerprint``，由调用方
    **安全失败 + 幂等退款**——绝不拿新凭据去 poll 原 ID。
    """
    row, adapter, base_url, key_ref, secret = _credential_view(session, task)
    current = task_queue.fingerprint(
        adapter=adapter, base_url=base_url, key_ref=key_ref, model=task.model_id, secret=secret
    )
    if task.provider_fingerprint and current != task.provider_fingerprint:
        raise task_queue.StaleFingerprint("供应商配置或凭据在提交后被改动，不能用新凭据查询原任务")
    return build_provider(adapter, base_url, secret), row, secret


def _fingerprint_for(
    session,
    *,
    provider_row,
    provider,
    api_key: str,
    model_id: str,
    provider_ref: str,
) -> tuple[str, str | None]:
    """提交时冻结的恢复上下文：(指纹, 账户句柄)。

    指纹包含 ``sha256(api_key)``，只落 32 位十六进制；明文密钥不进库、不进 API、
    不进日志。``key_ref`` 是 ``provider_keys.id`` 这类句柄，用来在恢复时定位同一账户。
    """
    key_ref = _key_ref_for(session, provider_row, api_key)
    if provider_row is not None:
        adapter, base_url = provider_row.adapter, provider_row.base_url
        # .env 回退/无 Key 行时 used_key 可能是空串：以供应商行的 key 为准
        secret = api_key or provider_row.api_key
    elif str(provider_ref) in LEGACY_ENV_PROVIDERS:
        # 必须与 _credential_view 用同一套来源（含**凭据摘要**），否则恢复时永远对不上。
        # 这里曾错误地丢掉了 _secret、拿空的 api_key 去做摘要，导致 .env 供应商
        # 首次提交算出的指纹与恢复时重算的必然不同。
        adapter, base_url, secret = _legacy_env_view(str(provider_ref))
    else:
        adapter, base_url = getattr(provider, "name", "") or "", ""
        secret = api_key
    return (
        task_queue.fingerprint(
            adapter=adapter, base_url=base_url, key_ref=key_ref, model=model_id, secret=secret
        ),
        key_ref,
    )


def _resolve_provider(session, task: Task):
    """统一的供应商解析：有冻结指纹就走恢复路径，否则走新任务路径。"""
    if task.provider_fingerprint:
        return _resolve_frozen(session, task)
    return self_provider(session, task.provider)


# --------------------------------------------------------------------------- #
# 钱包 / 产物
# --------------------------------------------------------------------------- #


def task_wallet(task) -> str:
    return getattr(task, "wallet", None) or freewallet.WALLET_PAID


def _free_bucket(task) -> str | None:
    block = (settlement.load_task_params(task) or {}).get("billing") or {}
    return block.get("bucket")


def refund_task(session, task, amount: int) -> int:
    """按任务冻结的钱包退款：paid 进付费钱包，free 只回原日期桶。

    幂等由账本唯一约束（``uq_ledger_ref_kind``）保证：重复调用返回已有流水。
    """
    if amount <= 0:
        return 0
    user = session.get(User, task.user_id)
    if user is None:
        return 0
    if task_wallet(task) == freewallet.WALLET_FREE:
        freewallet.refund_free(
            session, task.user_id, amount, "task", str(task.id), _free_bucket(task)
        )
    else:
        refund(session, user, amount, "task", str(task.id))
    return amount


def _persist_output(session, task, result, created: list[str] | None = None) -> Asset:
    """把供应商产物写进素材存储并返回 Asset（只在调用方事务里 flush，不单独提交）。

    ``created`` 收集本次新建的存储 key：只有当"确实没落地"时才允许按它清理文件。
    """
    if result.text is not None and result.image_bytes is None:
        key, size = save_asset(result.text.encode("utf-8"), "txt")
        asset_kind, mime = "text", "text/plain; charset=utf-8"
    elif (result.mime or "").startswith("audio/"):
        key, size = save_asset(result.image_bytes or b"", "mp3")
        asset_kind, mime = "audio", "audio/mpeg"
    else:
        ext = "mp4" if (result.mime or "").startswith("video/") else "png"
        key, size = save_asset(result.image_bytes or b"", ext)
        asset_kind, mime = ("video" if ext == "mp4" else "image"), result.mime
    if created is not None:
        created.append(key)
    asset = Asset(
        owner_id=task.user_id,
        kind=asset_kind,
        storage_key=key,
        mime=mime,
        bytes=size,
    )
    session.add(asset)
    session.flush()
    return asset


def _discard_unreferenced_outputs(session, keys: list[str]) -> None:
    """回滚后清理本次新建、且没有任何已提交素材引用的产物文件。

    安全边界：
    - 已经提交/被任何 Asset 行引用的文件一律保留（尤其是"提交成功但确认丢失"的场景）；
    - 清理本身出错只写日志，绝不让它掩盖原始失败与退款。
    """
    for key in keys:
        try:
            referenced = session.scalar(select(Asset.id).where(Asset.storage_key == key).limit(1))
            if referenced is not None:
                continue
            asset_path(key).unlink(missing_ok=True)
        except Exception:  # noqa: BLE001 - 清理失败不能影响失败处理
            log.warning("清理未引用的残留产物失败：%s", key, exc_info=True)


# --------------------------------------------------------------------------- #
# 授权（只对"尚未提交"的任务有意义）
# --------------------------------------------------------------------------- #


def _authorization_failure(session, task) -> tuple[str, str] | None:
    """调用供应商前的最终授权：返 (error_code, message) 表示不该执行。

    检查跑在短写事务里（SQLite ``BEGIN IMMEDIATE`` / PG 用户行锁），读完立刻
    commit 释放，**绝不**把数据库锁带到供应商网络调用上。

    已提交（已 checkpoint）的任务**不走这里**：它们的钱早就花出去了，
    重启后要做的只有"用原账户查原任务"，跟今天的余额/免费日期无关。
    """
    from . import tx

    if task_wallet(task) == freewallet.WALLET_FREE:
        bucket = _free_bucket(task)
        day = freewallet.active_day()
        if bucket is None or day is None or bucket != day.isoformat():
            return (
                "free_quota_unavailable",
                "免费额度已过期（每天 07:00 发放、次日 00:00 失效），本次未执行，免费积分已退回原额度",
            )
        return None

    try:
        tx.ensure_write_transaction(session)
        tx.assert_not_in_debt(session, task.user_id)
    except AccountInDebt as exc:
        session.rollback()
        return (
            "account_in_debt",
            f"账户欠 {abs(exc.balance)} 积分，任务未执行，预扣已退回",
        )
    session.commit()  # 释放写锁/行锁，再去做网络调用
    return None


# --------------------------------------------------------------------------- #
# 终态写入（全部先 fence，再动钱）
# --------------------------------------------------------------------------- #


def _fail_task(
    session,
    lease: task_queue.Lease,
    *,
    error_code: str,
    error_message: str,
) -> None:
    """把任务以"失败 + 原钱包幂等退款"收尾，整个过程在一个短事务里。

    顺序是刻意的：**先** ``finish`` 过 fence（证明自己还是 owner），**再**退款。
    过期 owner 在这里被拒 → 立刻放弃，绝不多退一次钱。
    """
    task_queue.finish(
        session,
        lease,
        status=task_queue.STATUS_FAILED,
        values={"error_code": error_code, "error_message": error_message[:200]},
    )
    task = session.get(Task, lease.task_id)
    if task is None:  # 理论不可达：finish 刚更新过它
        session.rollback()
        return
    refunded = int(task.credit_cost or 0)
    refund_task(session, task, refunded)
    settlement.mark_failed_refunded(task, refunded)
    node = session.get(CanvasNode, task.node_id)
    if node is not None and node.status in ("queued", "running"):
        node.status = "failed"
    session.commit()


def _fail_quietly(session, lease, *, error_code: str, error_message: str) -> bool:
    """失败收尾，但把 fence 失败当成"已经没我事了"。返回是否成功写入。"""
    try:
        _fail_task(session, lease, error_code=error_code, error_message=error_message)
        return True
    except task_queue.Fenced:
        session.rollback()
        log.warning("任务 %s 已被接管，放弃失败写入（%s）", lease.task_id, error_code)
        return False
    except task_queue.TerminalTask:
        session.rollback()
        log.warning("任务 %s 已是终态，放弃失败写入（%s）", lease.task_id, error_code)
        return False


def _finalize_success(
    session, lease, task, node, result, *, created: list[str], kind: str
) -> None:
    """成功终态：素材、结算、任务、节点在**一个** fence 保护的事务里提交。"""
    asset = _persist_output(session, task, result, created)
    task_queue.finish(
        session,
        lease,
        status=task_queue.STATUS_SUCCEEDED,
        values={
            "asset_id": asset.id,
            "latency_ms": _elapsed_ms(task.started_at, _now()),
            "error_code": None,
            "error_message": None,
        },
    )
    if kind == "text":
        # 结算只读服务端的定价快照：补扣全额入账（允许欠款）。
        # 允许欠款，所以不再用回滚把刚写入的产物一起扔掉。
        # 没有 usage / 没有快照也照样调：settle_task 会显式标注 usage_unavailable / legacy，
        # 而不是让任务"看起来结算过"却什么都没有。
        settlement.settle_task(session, task, usage=result.usage)
    if node is not None:
        node.status = "succeeded"
        record_node_result(node, asset, task)
    session.commit()


# --------------------------------------------------------------------------- #
# 单次执行
# --------------------------------------------------------------------------- #


def _deadline_passed(task: Task, now: datetime) -> bool:
    due = task.deadline_at
    if due is None:
        return False
    if due.tzinfo is None:
        due = due.replace(tzinfo=timezone.utc)
    return due <= now


def _model_kind(session, task: Task) -> str:
    model_row = None
    if task.model_uid is not None:
        model_row = session.get(Model, task.model_uid)
    if model_row is None:
        from .model_lookup import resolve_model

        model_row = resolve_model(session, task.model_id)
    return model_row.kind if model_row else "image"


def _load_references(session, params: dict) -> tuple[list[bytes], list[str], list[tuple[bytes, str]]]:
    """按类型分开上游素材（纯读；调用方随后 commit 释放读事务）。"""
    ref_images: list[bytes] = []
    ref_texts: list[str] = []
    ref_audios: list[tuple[bytes, str]] = []
    for ref_id in params.get("reference_asset_ids", [])[:3]:
        try:
            ref_asset = session.get(Asset, uuid.UUID(str(ref_id)))
        except (ValueError, TypeError):
            continue
        if ref_asset is None:
            continue
        path = asset_path(ref_asset.storage_key)
        if not path.exists():
            continue
        raw = path.read_bytes()
        if ref_asset.kind == "text":
            ref_texts.append(raw.decode("utf-8", errors="replace"))
        elif ref_asset.kind == "audio":
            ref_audios.append((raw, ref_asset.mime or "audio/mpeg"))
        elif ref_asset.kind == "image":
            ref_images.append(raw)
        else:
            raise ValueError("此任务不支持引用该类型的素材")
    return ref_images, ref_texts, ref_audios


def _build_submit_request(
    kind: str, task: Task, params: dict, upstream_text: str
) -> SubmitRequest:
    prompt = params.get("prompt", "")
    full_prompt = f"{upstream_text}\n\n{prompt}" if upstream_text else prompt
    return SubmitRequest(
        kind=kind,
        model=task.model_id,
        prompt=full_prompt,
        size=params.get("size", "1024x1024"),
        duration=int(params.get("duration") or 0),
        text=upstream_text or prompt,
        voice=params.get("voice") or "",
    )


def _sleep_poll(seconds: float) -> None:
    """轮询退避。抽成函数是为了测试能替换掉它（否则用例会真的睡 5 秒）。"""
    time.sleep(max(0.0, float(seconds)))


def _poll_until_terminal(session, lease, provider, task: Task, kind: str):
    """单次查询式的轮询循环：每轮一次短事务续租 + 一次网络查询。"""
    interval = float(settings.job_poll_interval_seconds or 5.0)
    while True:
        now = _now()
        if _deadline_passed(task, now):
            return GenResult(
                status="failed",
                error_code="deadline_exceeded",
                error_message="任务超过总截止时间，已停止等待并退回预扣",
            )
        # 续租（同时校验 owner）。过期说明已被接管，立刻放弃。
        lease = task_queue.renew(session, lease, now=now)
        session.commit()

        result = provider.poll_task(
            PollRequest(
                kind=kind,
                model=task.model_id,
                provider_task_id=task.provider_task_id,
                # 接单时落下的恢复数据（Toonflow resumeTask(data)）：只按 ID 就能续查的
                # 供应商会忽略它，需要额外游标的才用得上。
                data=task_queue.load_recovery(task),
            )
        )
        if result.status != task_queue.STATUS_PENDING:
            return result

        # 仍是 pending：记下退避时刻（短事务），然后把数据库让出去再等
        next_poll = _now()
        try:
            task_queue.fenced_update(
                session,
                lease,
                values={"next_poll_at": _naive_utc(next_poll)},
                now=next_poll,
            )
            session.commit()
        except task_queue.Fenced:
            session.rollback()
            raise
        _sleep_poll(interval)
        session.refresh(task)
        if task.status in task_queue.TERMINAL_STATUSES:
            return GenResult(status=task.status, error_code=task.error_code)


UNCERTAIN_MESSAGE = (
    "任务在向供应商提交的过程中中断：供应商可能已经接收，本系统不会重复发起，预扣已退回"
)
LEGACY_RUNNING_MESSAGE = (
    "该任务由旧版本在 Web 进程内执行后中断，没有可恢复的远端任务 ID，"
    "为避免重复付费不会重新发起，预扣已退回"
)
RESUME_UNSUPPORTED_MESSAGE = (
    "该任务已提交给不支持查询接口的供应商，无法恢复原任务，为避免重复付费不会重新发起，预扣已退回"
)


def _unsafe_phase(task: Task) -> str | None:
    """执行器侧的硬闸：这个阶段允许发起外部调用吗？

    返回 ``None`` 表示安全，否则返回应使用的 error_code。这道闸和
    ``task_queue.claimable_phase_condition`` 是同一条规则的两道实现：
    领取处挡住 99%，这里挡住"万一将来有人改了领取条件"的那 1%。
    **任何可能已经花过钱的阶段，都只许失败退款，绝不许再 submit。**
    """
    phase = task.phase or task_queue.PHASE_QUEUED
    remote_id = task.provider_task_id
    if phase in (task_queue.PHASE_SUBMITTING, task_queue.PHASE_FINALIZING):
        return "provider_submit_uncertain"
    if phase == task_queue.PHASE_SUBMITTED and not remote_id:
        return "provider_submit_uncertain"
    if (
        phase == task_queue.PHASE_QUEUED
        and task.status == task_queue.STATUS_RUNNING
        and task.started_at is not None
        and not remote_id
    ):
        # 旧库遗留：旧 worker 在 Web 进程里跑过，没有 checkpoint
        return "provider_submit_uncertain"
    return None


def _run_claimed(session, lease: task_queue.Lease) -> None:
    """执行一个已领取的任务。所有写入都过 fence，网络调用期间不持锁。"""
    task = session.get(Task, lease.task_id)
    if task is None:
        session.rollback()
        return
    node = session.get(CanvasNode, task.node_id)
    params = settlement.load_task_params(task)

    unsafe = _unsafe_phase(task)
    if unsafe is not None:
        message = (
            LEGACY_RUNNING_MESSAGE if unsafe == "provider_submit_uncertain" and task.started_at
            else UNCERTAIN_MESSAGE
        )
        session.rollback()
        log.warning("任务 %s 处于不可安全重跑的阶段 %s，明确失败", lease.task_id, task.phase)
        _fail_quietly(session, lease, error_code=unsafe, error_message=message)
        return

    resuming = bool(
        task.phase == task_queue.PHASE_SUBMITTED and task.provider_task_id
    )

    try:
        provider, provider_row, used_key = _resolve_provider(session, task)
    except task_queue.StaleFingerprint as exc:
        session.rollback()
        _fail_quietly(
            session,
            lease,
            error_code="provider_credentials_changed",
            error_message=f"{exc}；原任务未重新发起，预扣已退回",
        )
        return
    except (ProviderUnavailable, ValueError) as exc:
        # ValueError 来自 get_provider：旧字符串名认不出。两者都**不许调用**。
        session.rollback()
        _fail_quietly(
            session,
            lease,
            error_code="provider_unavailable",
            error_message=f"{str(exc)[:120]}；未发起任何调用，预扣已退回",
        )
        return

    kind = _model_kind(session, task)

    if resuming:
        # 已提交：只查原 ID。**不重新授权**（钱早就付了，跟今天的余额/免费日期无关），
        # 也绝不重新提交。
        if not supports_two_phase(provider, kind):
            session.rollback()
            _fail_quietly(
                session,
                lease,
                error_code="provider_resume_unsupported",
                error_message=RESUME_UNSUPPORTED_MESSAGE,
            )
            return
        session.commit()
        result = _poll_until_terminal(session, lease, provider, task, kind)
        _settle_result(session, lease, task, node, result, provider_row, used_key, kind)
        return

    # ---- 尚未提交 ----
    try:
        ref_images, ref_texts, ref_audios = _load_references(session, params)
    except Exception as exc:  # noqa: BLE001 - 输入问题按失败处理
        session.rollback()
        _fail_quietly(
            session, lease, error_code="invalid_reference", error_message=str(exc)[:200]
        )
        return
    session.commit()  # 释放读事务，别让文件读取和后续网络调用占着锁

    upstream_text = "\n".join(t.strip() for t in ref_texts if t.strip())[:4000]
    request = _build_submit_request(kind, task, params, upstream_text)
    request.reference_images = ref_images or None

    # 限流等待可能几分钟。**授权必须排在它之后、提交之前**：
    # 等待期间可能跨了午夜（免费桶过期）或被别的任务扣成欠款，
    # 那时就不能再调供应商。旧实现正是"等完再授权"，这里保持同样的次序语义。
    if provider_row is not None and provider_row.rpm_limit > 0:
        waited = rpm_acquire(str(provider_row.id), provider_row.rpm_limit)
        if waited > 0.5:
            log.info("RPM 限流等待 %.1fs（%s）", waited, provider_row.name)

    session.refresh(task)
    if _deadline_passed(task, _now()):
        session.rollback()
        _fail_quietly(
            session,
            lease,
            error_code="deadline_exceeded",
            error_message="任务超过总截止时间，未发起调用，预扣已退回",
        )
        return

    failure = _authorization_failure(session, task)
    if failure is not None:
        code, message = failure
        session.rollback()
        _fail_quietly(session, lease, error_code=code, error_message=message)
        return

    # 先落"即将提交"再发请求：从这里往后中断就不可重发
    try:
        lease = task_queue.renew(session, lease)
        task_queue.set_phase(
            session, lease, task_queue.PHASE_SUBMITTING, values={"next_poll_at": None}
        )
        session.commit()
    except (task_queue.Fenced, task_queue.TerminalTask):
        session.rollback()
        log.warning("任务 %s 在提交前已失去所有权，放弃执行", lease.task_id)
        return

    if not supports_two_phase(provider, kind):
        # 同步供应商（或该 kind 没有异步接口）：一次性调用，中断即失败（不做假的 poll 化）
        result = _call_sync(provider, kind, task, params, request, upstream_text, ref_audios, ref_images)
    else:
        outcome = provider.submit_task(request)
        if outcome.status == "failed":
            _settle_result(
                session,
                lease,
                task,
                node,
                GenResult(
                    status="failed",
                    error_code=outcome.error_code or "provider_error",
                    error_message=outcome.error_message or "供应商拒绝了该任务",
                ),
                provider_row,
                used_key,
                kind,
            )
            return
        if outcome.status == "succeeded" and outcome.result is not None:
            # 某些异步接口在创建响应里就直接给了产物：等价于同步成功
            _settle_result(
                session, lease, task, node, outcome.result, provider_row, used_key, kind
            )
            return
        if not outcome.provider_task_id:
            session.rollback()
            _fail_quietly(
                session,
                lease,
                error_code="provider_empty",
                error_message="供应商未返回任务 ID，未重复发起，预扣已退回",
            )
            return
        # 立即 checkpoint：从这一刻起恢复只 poll 原 ID
        digest, key_ref = _fingerprint_for(
            session,
            provider_row=provider_row,
            provider=provider,
            api_key=used_key,
            model_id=task.model_id,
            provider_ref=str(task.provider),
        )
        try:
            task_queue.checkpoint(
                session,
                lease,
                provider_task_id=outcome.provider_task_id,
                provider_fingerprint=digest,
                provider_key_ref=key_ref,
            )
            session.commit()
        except (task_queue.Fenced, task_queue.TerminalTask):
            # 已经失去所有权：远端 ID 记不下来。如实失败（钱可能已经花了，但绝不重复发起）
            session.rollback()
            log.warning("任务 %s 提交后已失去所有权，远端 ID 无法落库", lease.task_id)
            return
        except Exception:
            # 数据库异常 ≠ 没落库：commit 可能成功了，只是确认（ACK）丢了。
            # 先把权威事实读回来再决定，否则会"退了款又把已经存在的远端结果丢掉"。
            log.exception("任务 %s 的 checkpoint 写入异常，先核对库里事实", lease.task_id)
            session.rollback()
            session.expire_all()
            persisted = session.get(Task, lease.task_id)
            if (
                persisted is not None
                and persisted.provider_task_id == str(outcome.provider_task_id)
            ):
                log.warning(
                    "任务 %s 的 checkpoint 实际已落库（ACK 丢失），保留 submitted 继续查原 ID",
                    lease.task_id,
                )
                result = _poll_until_terminal(session, lease, provider, persisted, kind)
                _settle_result(
                    session, lease, task, node, result, provider_row, used_key, kind
                )
                return
            # 确定没落库：不可消除的不确定窗口。明确失败 + 原钱包幂等退款，绝不重发。
            _fail_quietly(
                session,
                lease,
                error_code="provider_submit_uncertain",
                error_message=UNCERTAIN_MESSAGE,
            )
            return
        session.refresh(task)
        result = _poll_until_terminal(session, lease, provider, task, kind)

    _settle_result(session, lease, task, node, result, provider_row, used_key, kind)


def _call_sync(provider, kind, task, params, request, upstream_text, ref_audios, ref_images):
    """非可恢复（同步）适配器的调用形状，保持与旧实现一致。"""
    if kind == "text":
        return provider.generate_text(
            model=task.model_id, prompt=request.prompt, reference_images=ref_images or None
        )
    if kind == "audio":
        from .voices import default_voice

        return provider.generate_audio(
            model=task.model_id,
            text=upstream_text or params.get("prompt", ""),
            voice=params.get("voice") or default_voice(task.model_id) or "alloy",
        )
    if kind == "transcribe":
        if not ref_audios:
            return GenResult(
                status="failed",
                error_code="no_audio_input",
                error_message="语音识别需要上游音频节点或上传音频文件",
            )
        audio_bytes, audio_mime = ref_audios[0]
        return provider.generate_transcribe(
            model=task.model_id, audio=audio_bytes, mime=audio_mime
        )
    if kind == "video":
        return provider.generate_video(
            model=task.model_id,
            prompt=request.prompt,
            reference_images=ref_images or None,
            size=request.size if request.size != "1024x1024" else "",
            duration=request.duration,
        )
    # 注意上面视频分支的 size 判断：SubmitRequest 的 dataclass 默认值是图片档
    # "1024x1024"，老任务（R90 之前建的）params 里没有 size 时会取到它——
    # 对视频上游这是无效档位，换成空串让适配器用自家默认。
    return provider.generate_image(
        model=task.model_id,
        prompt=request.prompt,
        size=params.get("size", "1024x1024"),
        reference_images=ref_images or None,
    )


def _settle_result(session, lease, task, node, result, provider_row, used_key, kind) -> None:
    """按执行结果写终态。成功走素材+结算，失败走退款；异常一律转成"安全失败"。"""
    session.refresh(task)
    if result is not None and result.status == "succeeded" and (result.image_bytes or result.text):
        created: list[str] = []
        try:
            _finalize_success(session, lease, task, node, result, created=created, kind=kind)
            if provider_row is not None and used_key:
                mark_success(session, provider_row, used_key)
                session.commit()
            return
        except task_queue.Fenced:
            session.rollback()
            _discard_unreferenced_outputs(session, created)
            log.warning("任务 %s 写入终态时已被接管，不发布结果", lease.task_id)
            return
        except Exception as exc:  # noqa: BLE001 - 落库/结算异常不能伪装成成功
            log.exception("保存结果或结算失败，任务按失败处理并退款")
            session.rollback()
            # 提交可能已经落地、只是确认丢了（丢 ack）：以库里的终态为准，
            # 绝不把已成功的任务改写成失败，也不再补退款（那会与结算流水打架）。
            session.expire_all()
            persisted = session.get(Task, lease.task_id)
            if persisted is not None and persisted.status in task_queue.TERMINAL_STATUSES:
                log.warning(
                    "任务 %s 已是终态 %s（提交确认丢失），跳过失败处理",
                    lease.task_id,
                    persisted.status,
                )
                return
            _discard_unreferenced_outputs(session, created)
            _fail_quietly(
                session,
                lease,
                error_code="settlement_error",
                # 数据库/内部细节只进服务端日志，不回给客户端
                error_message="保存结果或结算失败，已按失败处理并退回预扣；如需详情请查看服务端日志",
            )
            return

    error_code = result.error_code if result else "provider_error"
    error_message = result.error_message if result else "未知错误"
    if provider_row is not None and used_key and result is not None:
        if result.error_code in ("provider_busy", "insufficient_user_quota", "provider_timeout"):
            mark_failure(session, provider_row, used_key)
    _fail_quietly(
        session, lease, error_code=error_code or "provider_error", error_message=error_message or "未知错误"
    )


# --------------------------------------------------------------------------- #
# 入口
# --------------------------------------------------------------------------- #


def new_owner_token(prefix: str = "worker") -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


def run_generation_task(
    task_id: str,
    *,
    owner: str | None = None,
    lease_seconds: int | None = None,
    now: datetime | None = None,
) -> None:
    """按 id 领取并执行一个任务（单次入口：测试和 ``queue_worker`` 共用）。

    抢不到（不是 pending、租约被别人持有、已终态）就直接返回，什么都不做。
    """
    try:
        task_uuid = uuid.UUID(str(task_id))
    except (ValueError, TypeError):
        log.warning("任务 id 不合法：%s", task_id)
        return
    owner = owner or new_owner_token("inline")
    with SessionLocal() as session:
        try:
            task_queue.materialize_deadlines(session, now=now)
            session.commit()
        except Exception:  # noqa: BLE001 - 物化失败不该掩盖后面的领取
            session.rollback()
            log.warning("补齐旧任务截止失败", exc_info=True)
        try:
            task = task_queue.claim_task(
                session, task_uuid, owner=owner, lease_seconds=lease_seconds, now=now
            )
        except Exception:  # noqa: BLE001 - 领取失败不掩盖成"执行成功"
            session.rollback()
            log.exception("领取任务 %s 失败", task_id)
            return
        if task is None:
            session.rollback()
            return
        node = session.get(CanvasNode, task.node_id)
        if node is not None and node.status in ("queued", "idle"):
            node.status = "running"
        lease = task_queue.current_lease(task)
        session.commit()

    execute_lease(lease)


def execute_lease(lease: task_queue.Lease) -> None:
    """在**已领取**的租约上执行任务（worker 槽位与单发入口共用）。

    这里兜住所有意外异常：任何未预期错误都要走"失败 + 幂等退款"，
    而不是把任务永远留在 ``running``。
    """
    with SessionLocal() as session:
        try:
            _run_claimed(session, lease)
        except task_queue.Fenced:
            session.rollback()
            log.warning("任务 %s 在执行中被接管，放弃后续写入", lease.task_id)
        except task_queue.TerminalTask:
            session.rollback()
            log.warning("任务 %s 已进入终态，放弃后续写入", lease.task_id)
        except Exception as exc:  # noqa: BLE001 - 任何未预期异常都要安全失败
            log.exception("任务 %s 执行异常", lease.task_id)
            session.rollback()
            _fail_quietly(
                session,
                lease,
                error_code="worker_error",
                # 只给用户一句通用说明；异常细节留在服务端日志里
                error_message="任务执行异常，已停止并退回预扣；如需详情请查看服务端日志",
            )


# --------------------------------------------------------------------------- #
# 回收
# --------------------------------------------------------------------------- #


@dataclass
class RecoverReport:
    """一轮回收的结果，便于日志与测试断言。"""

    requeued: int = 0
    failed: int = 0
    skipped: int = 0
    details: list[tuple[str, str]] = field(default_factory=list)

    @property
    def recovered(self) -> int:
        return self.requeued + self.failed


def recover_stale(
    *, now: datetime | None = None, owner: str | None = None, limit: int = 200
) -> RecoverReport:
    """回收租约过期 / 超过总截止的任务。**绝不**无差别失败所有在跑任务。

    三类处置见 ``task_queue.take_over``：未提交的安全回队、已提交的只 poll、
    已开始但没有 checkpoint 的明确失败并退款一次。
    """
    report = RecoverReport()
    owner = owner or new_owner_token("recover")
    with SessionLocal() as session:
        # 先把旧库遗留的 NULL 截止补上（基于 created_at + 总时限，不重置已有值）。
        # 必须在扫描之前：没有截止的行既不该被领取，也不该被当成"永不到期"。
        filled = task_queue.materialize_deadlines(session, now=now)
        session.commit()
        if filled:
            log.info("旧任务补齐总截止：%d 条", len(filled))
        candidates = task_queue.stale_candidates(session, now=now, limit=limit)
        session.rollback()

    for candidate in candidates:
        with SessionLocal() as session:
            try:
                action = task_queue.take_over(
                    session, candidate=candidate, now=now, owner=owner
                )
            except Exception:  # noqa: BLE001 - 单个任务回收失败不能拖垮整轮
                session.rollback()
                log.exception("回收任务 %s 失败", candidate.task_id)
                report.skipped += 1
                continue

            if action == task_queue.TAKEOVER_REQUEUED:
                session.commit()
                report.requeued += 1
                report.details.append((str(candidate.task_id), action))
                continue
            if action == task_queue.TAKEOVER_SKIPPED:
                session.rollback()
                report.skipped += 1
                continue

            task = session.get(Task, candidate.task_id)
            if task is None:
                session.rollback()
                report.skipped += 1
                continue
            try:
                lease = task_queue.current_lease(task)
            except task_queue.Fenced:
                session.rollback()
                report.skipped += 1
                continue

            if action == task_queue.TAKEOVER_FAIL_DEADLINE:
                code = "deadline_exceeded"
                message = "任务超过总截止时间仍未完成，已停止等待，预扣已退回"
            else:
                code = "provider_submit_uncertain"
                message = (
                    "任务在向供应商提交的过程中中断：供应商可能已经接收，"
                    "本系统不会重复发起，预扣已退回"
                )
            if _fail_quietly(session, lease, error_code=code, error_message=message):
                report.failed += 1
            else:
                report.skipped += 1
            report.details.append((str(candidate.task_id), action))
    return report


def recover_orphan_tasks() -> int:
    """兼容旧调用名：语义已改为"只回收租约过期/超期的任务"。

    以前它会把所有 pending/running 一律判死并退款——多 Web 进程启动就会误伤
    活任务，所以那条路径已经删掉，这里保留名字只为旧调用方/旧测试能继续用。
    **它不再是"重启即全杀"**。
    """
    return recover_stale().recovered
