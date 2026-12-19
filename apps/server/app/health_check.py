"""系统健康巡检：找出需要人介入的异常状态。

这些检查在概览接口里实时跑（数据量小，不值得单独建表存快照）。
"""

from datetime import datetime, timedelta, timezone

from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from .keypool import COOLDOWN_SECONDS
from .models import Model, Provider, ProviderKey, Task


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime) -> datetime:
    """把从库里读回的时间当成 UTC。

    SQLite 没有时区类型：`DateTime(timezone=True)` 写进去是 aware，读回来是 naive。
    keypool 里那次比较发生在 SQL 层（`cooldown_until < now`），所以一直没暴露；
    一旦拿回 Python 跟 aware 的 `now` 比就抛
    `TypeError: can't compare offset-naive and offset-aware datetimes`，
    整个概览接口 500、工作台打不开（2026-11-15 实测：库里有一条 11-08 的残留冷却）。
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def keys_all_cooling(session: Session) -> list[dict]:
    """供应商下所有 Key 都在冷却 —— 说明额度耗尽或 Key 全部失效，生成必然失败。"""
    now = _now()
    out: list[dict] = []
    for p in session.scalars(select(Provider).where(Provider.enabled.is_(True))):
        keys = list(session.scalars(select(ProviderKey).where(ProviderKey.provider_id == p.id)))
        if not keys:
            continue
        active = [
            k
            for k in keys
            if k.enabled and (k.cooldown_until is None or _as_utc(k.cooldown_until) <= now)
        ]
        if active:
            continue
        cooling = [k for k in keys if k.enabled]
        if not cooling:
            continue  # 全部被手动停用，已经在"停用供应商/Key"里体现
        out.append(
            {
                "provider_id": str(p.id),
                "provider_name": p.name,
                "key_count": len(cooling),
                "max_fail_count": max((k.fail_count for k in cooling), default=0),
                "cooldown_until": max(
                    (_as_utc(k.cooldown_until) for k in cooling if k.cooldown_until), default=None
                ),
            }
        )
    return out


def failing_models(session: Session, hours: int = 6, threshold: int = 3) -> list[dict]:
    """近 N 小时连续失败的模型 —— 建议停用，避免用户继续踩坑。"""
    since = _now() - timedelta(hours=hours)
    rows = session.execute(
        select(
            Task.model_id,
            Task.model_uid,
            func.count().label("total"),
            func.sum(case((Task.status == "failed", 1), else_=0)).label("failed"),
        )
        .where(Task.created_at >= since)
        .group_by(Task.model_id, Task.model_uid)
    ).all()

    out: list[dict] = []
    for model_id, model_uid, total, failed in rows:
        failed = int(failed or 0)
        if failed < threshold or total == 0:
            continue
        rate = failed / total
        if rate < 0.5:
            continue  # 偶尔失败不算异常
        model = session.get(Model, model_uid) if model_uid else None
        if model is None:
            from .model_lookup import resolve_model

            model = resolve_model(session, model_id)
        # 最近一次失败的错误码，帮助判断是配置问题还是上游问题
        last = session.scalar(
            select(Task)
            .where(Task.model_id == model_id, Task.status == "failed", Task.created_at >= since)
            .order_by(Task.created_at.desc())
            .limit(1)
        )
        out.append(
            {
                "model_id": model_id,
                "model_uid": str(model_uid) if model_uid else None,
                "display_name": model.display_name if model else model_id,
                "enabled": bool(model.enabled) if model else False,
                "total": int(total),
                "failed": failed,
                "fail_rate": round(rate, 3),
                "last_error_code": last.error_code if last else None,
                "last_error_message": (last.error_message or "")[:160] if last else None,
                "advice": "建议在「模型与倍率」里先停用，排查后再上架",
            }
        )
    out.sort(key=lambda x: (-x["fail_rate"], -x["failed"]))
    return out


def stale_pending_recharges(session: Session, hours: int = 24) -> list[dict]:
    """超过 N 小时未处理的充值工单 —— 用户钱付了积分没到，最容易投诉。"""
    from .models import RechargeRequest

    since = _now() - timedelta(hours=hours)
    rows = session.scalars(
        select(RechargeRequest)
        .where(RechargeRequest.status == "pending", RechargeRequest.created_at <= since)
        .order_by(RechargeRequest.created_at)
        .limit(5)
    )
    return [
        {
            "id": str(r.id),
            "amount_cny": r.amount_cny,
            "created_at": r.created_at.isoformat(),
            "hours_waiting": round((_now() - r.created_at).total_seconds() / 3600, 1),
        }
        for r in rows
    ]


def providers_without_models(session: Session) -> list[dict]:
    """配了供应商但一个模型都没上架 —— 用户看不到任何可选模型。"""
    out: list[dict] = []
    for p in session.scalars(select(Provider).where(Provider.enabled.is_(True))):
        n = session.scalar(
            select(func.count())
            .select_from(Model)
            .where(Model.provider_id == p.id, Model.enabled.is_(True))
        )
        if not n:
            out.append({"provider_id": str(p.id), "provider_name": p.name})
    return out


def providers_without_keys(session: Session) -> list[dict]:
    """启用的供应商没有任何可用 Key。"""
    out: list[dict] = []
    for p in session.scalars(select(Provider).where(Provider.enabled.is_(True))):
        n = session.scalar(
            select(func.count())
            .select_from(ProviderKey)
            .where(
                ProviderKey.provider_id == p.id,
                ProviderKey.enabled.is_(True),
                or_(ProviderKey.cooldown_until.is_(None), ProviderKey.cooldown_until > _now()),
            )
        )
        if not n and not p.api_key:
            out.append({"provider_id": str(p.id), "provider_name": p.name})
    return out


def run_all(session: Session) -> dict:
    return {
        "keys_all_cooling": keys_all_cooling(session),
        "failing_models": failing_models(session),
        "stale_recharges": stale_pending_recharges(session),
        "providers_without_models": providers_without_models(session),
        "providers_without_keys": providers_without_keys(session),
        "cooldown_seconds": COOLDOWN_SECONDS,
    }
