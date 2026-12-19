"""后台「免费额度」：运行时策略 + 人工发放 + 人工调整，全部留审计。

设计边界（这也是本文件只做这几件事的原因）：

1. **只碰免费钱包。** 付费积分仍然只能走 ``POST /api/admin/users/{id}/credits``；
   这里的发放写 ``ledgers(wallet='free', bucket=当日)``，调整写 ``kind='free_adjust'``，
   两条路径都不碰 ``users.credits``（有测试盯着这条不变量）。
2. **发放幂等，调整不幂等。** 发放复用 ``wallet.ensure_daily_grant``（唯一键
   ``ref_type+ref_id+kind``，重复调用不会多发），所以"手滑点两次"是安全的；
   人工调整是"人明确说要加 N"，每次一条新 uuid，点两次就是两笔。
3. **审计与业务写同一个事务。** 审计行在 ``session.commit()`` 之前 flush，
   审计写失败则业务写一起回滚——不会出现"额度发了但没记录"。
4. **不做数据库变更。** 策略存 ``app_settings.free_grant_policy``（现成的键值表），
   审计进现成的 ``admin_action_audits``（``source='manual'``、``proposal_id=NULL``）。
"""

import uuid
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import free_policy, settings_store, wallet
from ..admin_actions import record_manual_audit
from ..admin_control_models import AdminActionAudit
from ..db import get_session
from ..models import User
from .admin import require_admin

router = APIRouter(prefix="/api/admin/free-quota", tags=["admin"])

#: 审计里的动作名。前缀 ``free_quota.`` 让"最近操作"一次查询就能筛出本页所有动作。
ACTION_POLICY = "free_quota.policy_update"
ACTION_GRANT = "free_quota.grant"
ACTION_ADJUST = "free_quota.adjust"
ACTION_PREFIX = "free_quota."

#: ``scope=all`` 的单批大小：一批 500 个用户，发完一批提交一次。
#: 全站用户再多也不会把整个名单塞进一个事务里（SQLite 单写者，长事务会锁库）。
GRANT_BATCH = 500

#: 一次 ``scope=all`` 最多处理多少个用户（安全阀：手滑把"全站"点成"全站 × 100 万"）。
MAX_GRANT_USERS = 200_000

#: 审计列表单页上限
MAX_AUDIT_LIMIT = 200


# ---------------- 策略 ----------------


class PolicyIn(BaseModel):
    """PUT 的入参：三个字段都是可选的（部分更新，没传的保持库里现值）。"""

    enabled: bool | None = None
    daily_grant: int | None = None
    grant_hour: int | None = None


def _policy_view(session: Session) -> dict:
    current = free_policy.refresh(session)
    base = free_policy.defaults()
    return {
        "enabled": bool(current["enabled"]),
        "daily_grant": int(current["daily_grant"]),
        "grant_hour": int(current["grant_hour"]),
        "source": free_policy.source(session),
        # 默认值一并返回：后台表单要能显示"恢复默认是 40 / 07:00"，
        # 而且运营改坏了能一眼看出跟部署配置差多少。
        "defaults": {
            "daily_grant": int(base["daily_grant"]),
            "grant_hour": int(base["grant_hour"]),
        },
    }


@router.get("/policy")
def get_policy(
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    return _policy_view(session)


@router.put("/policy")
def put_policy(
    body: PolicyIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    if body.daily_grant is not None and not (0 <= body.daily_grant <= free_policy.MAX_DAILY_GRANT):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_daily_grant",
                "message": f"每日额度必须在 0..{free_policy.MAX_DAILY_GRANT} 之间",
            },
        )
    if body.grant_hour is not None and not (0 <= body.grant_hour <= 23):
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_grant_hour", "message": "发放小时必须在 0..23 之间"},
        )

    before = free_policy.read(session)
    merged = dict(before)
    changes: list[dict] = []
    for field in ("enabled", "daily_grant", "grant_hour"):  # 固定顺序：审计里 daily_grant 在前
        value = getattr(body, field)
        if value is None or value == before[field]:
            continue
        merged[field] = value
        changes.append({"field": field, "before": before[field], "after": value})

    if changes:
        # set_setting 自带 commit（存量风格），之后立刻刷新快照，本进程内即时生效
        settings_store.set_setting(session, free_policy.POLICY_KEY, merged)
        free_policy.refresh(session)
        record_manual_audit(
            session,
            actor=admin,
            action=ACTION_POLICY,
            summary="免费额度策略：" + "、".join(f"{c['field']} {c['before']} → {c['after']}" for c in changes),
            changes=changes,
        )
        session.commit()
    return _policy_view(session)


# ---------------- 人工发放 ----------------


class GrantIn(BaseModel):
    scope: str = "user"
    user_id: uuid.UUID | None = None
    day: date | None = None


class AdjustIn(BaseModel):
    user_id: uuid.UUID
    amount: int
    note: str | None = None


def _resolve_day(body_day: date | None) -> date:
    """发放只能落在"当天"这个桶上。

    允许回填历史桶等于凭空造出已经失效的余额（00:00 就清零了），运营看到的补偿
    永远不会到账；所以只接受今天，别的日期直接 400 说清楚。
    """
    today = wallet.local_now().date()
    if body_day is not None and body_day != today:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_day",
                "message": f"只能发放当日（{today.isoformat()}）的免费额度",
            },
        )
    return today


@router.post("/grant")
def manual_grant(
    body: GrantIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    if not wallet.free_channel_enabled():
        raise HTTPException(
            status_code=400,
            detail={
                "code": "free_channel_disabled",
                "message": "免费通道已关闭（策略 enabled=false），先开启再发放",
            },
        )
    if body.scope not in ("user", "all"):
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_scope", "message": "scope 只能是 user 或 all"},
        )
    day = _resolve_day(body.day)
    grant = wallet.daily_grant()

    if body.scope == "user":
        if body.user_id is None:
            raise HTTPException(
                status_code=400,
                detail={"code": "invalid_scope", "message": "scope=user 时必须给 user_id"},
            )
        user = session.get(User, body.user_id)
        if user is None:
            raise HTTPException(
                status_code=404, detail={"code": "user_not_found", "message": "用户不存在"}
            )
        already = wallet.has_daily_grant(session, user.id, day)
        wallet.ensure_daily_grant(session, user.id, day)
        granted = 0 if already else 1
        result = {
            "day": day.isoformat(),
            "scope": "user",
            "requested": 1,
            "granted": granted,
            "skipped": 0 if granted else 1,
            "amount_total": 0 if already else grant,
            "daily_grant": grant,
        }
        record_manual_audit(
            session,
            actor=admin,
            action=ACTION_GRANT,
            summary=(
                f"人工发放免费额度：{user.account} "
                f"{'已发放' if granted else '今日已发过，跳过'}（{grant} 分）"
            ),
            changes=[{"user_id": str(user.id), "account": user.account, **result}],
        )
        session.commit()
        return result

    # scope=all：分批走，批与批之间提交，避免长事务锁库
    user_ids = list(
        session.scalars(
            select(User.id)
            .where(User.status == "active")
            .order_by(User.created_at.asc(), User.id.asc())
            .limit(MAX_GRANT_USERS)
        )
    )
    requested = len(user_ids)
    granted = 0
    skipped = 0
    for start in range(0, requested, GRANT_BATCH):
        batch = user_ids[start : start + GRANT_BATCH]
        already = wallet.granted_refs(session, batch, day)
        for uid in batch:
            if wallet.grant_ref(uid, day) in already:
                skipped += 1
                continue
            wallet.ensure_daily_grant(session, uid, day)
            granted += 1
        session.commit()

    result = {
        "day": day.isoformat(),
        "scope": "all",
        "requested": requested,
        "granted": granted,
        "skipped": skipped,
        "amount_total": granted * grant,
        "daily_grant": grant,
    }
    record_manual_audit(
        session,
        actor=admin,
        action=ACTION_GRANT,
        summary=f"人工发放免费额度（全体）：{granted} 人 × {grant} 分，跳过 {skipped} 人",
        changes=[result],
    )
    session.commit()
    return result


@router.get("/preview")
def grant_preview(
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """点"立即给全体发放一轮"之前的预览：会影响多少用户、总共多少分。"""
    free_policy.maybe_refresh(session)
    users = int(session.scalar(select(func.count()).select_from(User).where(User.status == "active")) or 0)
    grant = wallet.daily_grant()
    return {
        "users": users,
        "daily_grant": grant,
        "amount_total": users * grant,
        "day": wallet.local_now().date().isoformat(),
    }


# ---------------- 人工调整（测试用） ----------------


def _clean_note(note: str | None) -> str:
    text = (note or "").strip()
    if not text:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_note", "message": "人工调整必须填写备注"},
        )
    if len(text) > 200:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_note", "message": "备注不能超过 200 字"},
        )
    return text


@router.post("/adjust")
def manual_adjust(
    body: AdjustIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    note = _clean_note(body.note)
    if body.amount == 0:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_amount", "message": "调整量不能为 0"},
        )
    if abs(body.amount) > free_policy.MAX_ADJUST:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_amount",
                "message": f"单次调整的绝对值不能超过 {free_policy.MAX_ADJUST}",
            },
        )

    user = session.get(User, body.user_id)
    if user is None:
        raise HTTPException(
            status_code=404, detail={"code": "user_not_found", "message": "用户不存在"}
        )

    try:
        entry = wallet.adjust_free_manual(
            session, user.id, body.amount, note, operator_id=admin.id
        )
    except wallet.FreeQuotaUnavailable:
        session.rollback()
        raise HTTPException(
            status_code=400,
            detail={
                "code": "window_closed",
                "message": (
                    f"免费窗口未开（每天 {wallet.grant_hour():02d}:00 发放、"
                    "次日 00:00 失效），现在没有可调整的桶"
                ),
            },
        )
    except wallet.NegativeFreeBalance as exc:
        session.rollback()
        raise HTTPException(
            status_code=400,
            detail={
                "code": "balance_would_be_negative",
                "message": f"调整后余额为 {exc.balance + exc.amount}，免费积分不能为负",
            },
        )

    result = {
        "user_id": str(user.id),
        "account": user.account,
        "day": entry.bucket,
        "amount": entry.amount,
        "balance_before": entry.balance_after - entry.amount,
        "balance_after": entry.balance_after,
        "note": note,
        "ledger_id": str(entry.id),
    }
    record_manual_audit(
        session,
        actor=admin,
        action=ACTION_ADJUST,
        summary=f"人工调整免费额度：{user.account} {'+' if entry.amount > 0 else ''}{entry.amount}（{note}）",
        changes=[result],
    )
    session.commit()
    return result


# ---------------- 单用户查询 / 最近操作 ----------------


@router.get("/user")
def user_free_quota(
    account: str = Query(min_length=1, max_length=64),
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """按账号查某个用户的免费额度现状（后台单用户区块用）。"""
    free_policy.maybe_refresh(session)
    user = session.scalar(select(User).where(User.account == account))
    if user is None:
        raise HTTPException(
            status_code=404, detail={"code": "user_not_found", "message": "用户不存在"}
        )
    moment = wallet.local_now()
    day = wallet.active_day(moment)
    grant_at, expires_at = wallet.window_for(moment.date())
    return {
        "user_id": str(user.id),
        "account": user.account,
        "status": user.status,
        "paid_credits": int(user.credits or 0),
        "enabled": wallet.free_channel_enabled(),
        "daily_grant": wallet.daily_grant(),
        "grant_hour": wallet.grant_hour(),
        "day": (day or moment.date()).isoformat(),
        "window_open": day is not None,
        "granted_today": bool(day and wallet.has_daily_grant(session, user.id, day)),
        "balance": wallet.free_balance(session, user.id, day),
        "grant_at": grant_at.isoformat(),
        "expires_at": expires_at.isoformat(),
    }


@router.get("/audits")
def list_audits(
    limit: int = Query(default=20, ge=1, le=MAX_AUDIT_LIMIT),
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """本页三个写操作的历史（读的是 ``admin_action_audits``，不是另一张表）。"""
    rows = session.scalars(
        select(AdminActionAudit)
        .where(AdminActionAudit.action.like(f"{ACTION_PREFIX}%"))
        .order_by(AdminActionAudit.created_at.desc())
        .limit(limit)
    ).all()
    items = []
    for row in rows:
        try:
            changes = _loads(row.changes_json)
        except ValueError:  # 库里是坏 JSON：宁可原样给前端看，也不要整页 500
            changes = []
        items.append(
            {
                "id": str(row.id),
                "action": row.action,
                "summary": row.summary,
                "actor_account": row.actor_account,
                "status": row.status,
                "changes": changes,
                "created_at": row.created_at.isoformat() if row.created_at else None,
            }
        )
    return {"items": items}


def _loads(raw: str | None) -> list:
    import json

    if not raw:
        return []
    value = json.loads(raw)
    return value if isinstance(value, list) else [value]
