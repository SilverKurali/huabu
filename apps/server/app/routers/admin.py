"""管理后台 API。所有接口要求 role=admin。"""

import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import String, case, cast, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.pool import SingletonThreadPool, StaticPool

from .. import wallet
from ..db import get_session
from ..deps import get_current_user
from ..ledger import InsufficientCredits, adjust
from ..models import Asset, Ledger, Model, RechargeRequest, Task, User
from ..admin_actions import ProposalError
from ..admin_actions import validate_supported_params as _validate_supported_params
from ..schemas import PASSWORD_TOO_LONG_MESSAGE, ModelOut, password_fits_bcrypt
from ..security import hash_password

router = APIRouter(prefix="/api/admin", tags=["admin"])


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail={"code": "forbidden", "message": "需要管理员权限"})
    return user


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


# ---------- 净消耗口径 ----------

#: 只有付费钱包产生"钱"；历史账本行 wallet 为 NULL 时按 paid 处理。
PAID_WALLET = "paid"
#: 消耗只认任务与 Agent 的引用；recharge（充值）与 manual（后台手工调整）都不是消耗。
USAGE_REF_TYPES = ("task", "agent")
#: 付费净额三类：预扣 consume、结算补扣 adjust、失败退款 refund。
#: 任务失败全退时 consume 与 refund 相抵，净额自然是 0；补扣为负，会被算进实扣。
PAID_USAGE_KINDS = ("consume", "adjust", "refund")
#: 免费额度只有发放 + 扣分 + 退款三类；发放不计入"消耗"。
FREE_USAGE_KINDS = (wallet.FREE_CONSUME_KIND, wallet.FREE_REFUND_KIND)


def _net_usage(
    session: Session,
    *,
    wallet_name: str,
    kinds: tuple[str, ...],
    since: datetime | None = None,
    until: datetime | None = None,
    user_id: uuid.UUID | None = None,
) -> int:
    """净消耗 = -Σamount（扣为负、退为正），按钱包 + 引用范围 + 时间窗过滤。

    只累加 ``kind='consume'`` 是错的：文本任务预扣 5、结算补扣 15，用户实扣 20
    却只显示 5；反过来失败退款又会把预扣当成"已花掉"。所以三类一起求和。
    """
    stmt = select(func.coalesce(func.sum(-Ledger.amount), 0)).where(
        func.coalesce(Ledger.wallet, PAID_WALLET) == wallet_name,
        Ledger.ref_type.in_(USAGE_REF_TYPES),
        Ledger.kind.in_(kinds),
    )
    if since is not None:
        stmt = stmt.where(Ledger.created_at >= since)
    if until is not None:
        stmt = stmt.where(Ledger.created_at < until)
    if user_id is not None:
        stmt = stmt.where(Ledger.user_id == user_id)
    return int(session.scalar(stmt) or 0)


def _net_paid_usage(session: Session, **kwargs) -> int:
    """付费钱包净消耗（积分，可对应欠款；不等于现金收入）。"""
    return _net_usage(session, wallet_name=PAID_WALLET, kinds=PAID_USAGE_KINDS, **kwargs)


def _net_free_usage(session: Session, **kwargs) -> int:
    """免费额度净消耗（只报积分数量，永不折算人民币）。"""
    return _net_usage(
        session, wallet_name=wallet.WALLET_FREE, kinds=FREE_USAGE_KINDS, **kwargs
    )


# ---------- 概览 ----------


@router.get("/overview")
def overview(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """概览：管理员每天开机要回答的三件事——有没有人等处理、系统正不正常、钱的情况。"""
    from ..models import Provider
    from ..config import settings

    now = _utcnow()
    day_start = now - timedelta(days=1)
    prev_start = now - timedelta(days=2)
    week_start = now - timedelta(days=7)

    def _count(stmt):
        return session.scalar(stmt) or 0

    # ---- 待办：需要人动手的 ----
    pending_recharges = _count(
        select(func.count()).select_from(RechargeRequest).where(RechargeRequest.status == "pending")
    )
    low_balance = _count(
        select(func.count())
        .select_from(User)
        .where(User.credits < 50, User.role == "user", User.status == "active")
    )
    disabled_models = _count(
        select(func.count()).select_from(Model).where(Model.enabled.is_(False))
    )
    disabled_providers = _count(
        select(func.count()).select_from(Provider).where(Provider.enabled.is_(False))
    )

    # ---- 系统健康：失败集中在哪 ----
    today_tasks = _count(select(func.count()).select_from(Task).where(Task.created_at >= day_start))
    prev_tasks = _count(
        select(func.count())
        .select_from(Task)
        .where(Task.created_at >= prev_start, Task.created_at < day_start)
    )
    today_failed = _count(
        select(func.count())
        .select_from(Task)
        .where(Task.created_at >= day_start, Task.status == "failed")
    )
    # 近 24h 失败最多的模型（告诉管理员"是什么在坏"）
    fail_rows = session.execute(
        select(Task.model_id, func.count().label("n"))
        .where(Task.created_at >= day_start, Task.status == "failed")
        .group_by(Task.model_id)
        .order_by(func.count().desc())
        .limit(3)
    ).all()
    top_failures = [{"model_id": r[0], "count": r[1]} for r in fail_rows]

    # 最近的失败原因（一条就够，够判断性质）
    last_fail = session.scalar(
        select(Task)
        .where(Task.status == "failed", Task.created_at >= day_start)
        .order_by(Task.created_at.desc())
        .limit(1)
    )

    # ---- 钱 ----
    # 净消耗：付费钱包 + 任务/Agent 引用的 consume+adjust+refund。
    # 历史 NULL 钱包按 paid；充值、后台手工调整、免费额度一律不进金额。
    # 任务失败全退时净额为 0；补扣把余额扣成负数是实扣，不是现金收入。
    today_credits = _net_paid_usage(session, since=day_start)
    prev_credits = _net_paid_usage(session, since=prev_start, until=day_start)
    # 免费额度消耗单独报数量，绝不折算成人民币
    today_free_credits = _net_free_usage(session, since=day_start)
    week_recharged_cny = _count(
        select(func.coalesce(func.sum(RechargeRequest.amount_cny), 0)).where(
            RechargeRequest.status == "approved", RechargeRequest.handled_at >= week_start
        )
    )
    total_users = _count(select(func.count()).select_from(User))
    week_users = _count(
        select(func.count(func.distinct(Task.user_id))).where(Task.created_at >= week_start)
    )

    def _delta(cur: int, prev: int) -> float | None:
        if prev == 0:
            return None
        return round((cur - prev) / prev, 3)

    # 巡检：需要人介入的异常
    from ..health_check import run_all as run_health

    health_issues = run_health(session)

    return {
        # 待办（需要动手）
        "todo": {
            "pending_recharges": pending_recharges,
            "low_balance_users": low_balance,
            "disabled_models": disabled_models,
            "disabled_providers": disabled_providers,
        },
        # 健康
        "health": {
            "today_tasks": today_tasks,
            "tasks_delta": _delta(today_tasks, prev_tasks),
            "today_failed": today_failed,
            "fail_rate": round(today_failed / today_tasks, 3) if today_tasks else 0,
            "top_failures": top_failures,
            "last_error": (
                {
                    "model_id": last_fail.model_id,
                    "code": last_fail.error_code,
                    "message": (last_fail.error_message or "")[:120],
                    "at": last_fail.created_at.isoformat(),
                }
                if last_fail
                else None
            ),
        },
        # 钱
        "money": {
            # 实扣净额（付费钱包）：预扣 + 补扣 - 失败退款；可对应欠款
            "today_credits": int(today_credits),
            "today_cny": round(float(today_credits) * settings.credit_cny, 2),
            "credits_delta": _delta(int(today_credits), int(prev_credits)),
            "week_recharged_cny": int(week_recharged_cny),
            # 免费额度净消耗（积分）：单报数量，不进 today_cny
            "today_free_credits": int(today_free_credits),
        },
        # 用户
        "users": {
            "total": total_users,
            "active_7d": week_users,
        },
        # 巡检发现的问题
        "issues": health_issues,
    }


# ---------- 趋势 ----------


@router.get("/trends")
def trends(
    hours: int = Query(24, ge=1, le=168, description="回看小时数，1..168"),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """按小时聚合最近 N 小时的任务数 + 失败数（工作台趋势图用）。

    用 Python 分桶而不是数据库方言（strftime/date_trunc）：SQLite 与 PostgreSQL
    都能跑，且最近 N 小时的任务量级很小，全量读回来再分组没有压力。
    """
    since = _utcnow() - timedelta(hours=hours)
    rows = session.execute(
        select(Task.created_at, Task.status).where(Task.created_at >= since)
    ).all()

    buckets: dict[str, list[int]] = {}
    for created_at, status in rows:
        ts = created_at
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        hour = ts.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)
        key = hour.isoformat()
        bucket = buckets.setdefault(key, [0, 0])
        bucket[0] += 1
        if status == "failed":
            bucket[1] += 1

    points = [
        {"ts": ts, "tasks": value[0], "failed": value[1]}
        for ts, value in sorted(buckets.items())
    ]
    return {"points": points, "hours": hours}


# ---------- 用户 ----------


class UserRow(BaseModel):
    id: uuid.UUID
    account: str
    role: str
    #: 付费钱包余额（users.credits，可为负＝欠款）
    credits: int
    #: 当前可用的每日免费余额（Asia/Shanghai 日期桶；付费欠款不影响它）
    free_credits: int = 0
    status: str
    created_at: datetime
    task_count: int = 0
    #: 累计实扣净额（付费钱包的任务/Agent consume+adjust-refund；不含充值/手工调整）
    credits_spent: int = 0
    #: 累计免费积分消耗（只报数量，不折算人民币）
    free_credits_spent: int = 0

    model_config = {"from_attributes": True}


def _materialize_free(session: Session, user_ids: list[uuid.UUID]) -> None:
    """先把这些用户的当日免费额度物化并提交，再读余额。

    ``wallet.materialize_today`` 只写不提交（它会复用调用方的事务），
    所以这里统一 commit 一次：不发放就永远是 0，管理员会以为免额度坏了。
    07:00 之前窗口不开，此时不会发放，余额按规则就是 0。
    """
    if not user_ids:
        return
    for user_id in user_ids:
        wallet.materialize_today(session, user_id)
    session.commit()


def _free_credits(session: Session, user_id: uuid.UUID) -> int:
    return int(wallet.user_free_credits(session, user_id))


@router.get("/users")
def list_users(
    q: str = "",
    page: int = Query(1, ge=1),
    size: int = Query(20, ge=1, le=100),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    stmt = select(User)
    if q:
        stmt = stmt.where(or_(User.account.contains(q), User.role.contains(q)))
    total = session.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = list(
        session.scalars(stmt.order_by(User.created_at.desc()).offset((page - 1) * size).limit(size))
    )

    # 免额度先物化再读：否则刚注册的用户在这一页永远显示 0
    _materialize_free(session, [u.id for u in rows])

    out = []
    for u in rows:
        task_count = session.scalar(
            select(func.count()).select_from(Task).where(Task.user_id == u.id)
        ) or 0
        # 累计消耗＝付费钱包的任务/Agent 净额：预扣 + 补扣 - 退款。
        # 只算 consume 会让"预扣 5、补扣 15、实扣 20"的用户显示成 5；
        # 充值（recharge）与后台手工调整（manual）不是消耗，免费额度也不折人民币。
        spent = _net_paid_usage(session, user_id=u.id)
        free_spent = _net_free_usage(session, user_id=u.id)
        out.append(
            UserRow(
                id=u.id,
                account=u.account,
                role=u.role,
                credits=u.credits,
                free_credits=_free_credits(session, u.id),
                status=u.status,
                created_at=u.created_at,
                task_count=task_count,
                credits_spent=int(spent),
                free_credits_spent=int(free_spent),
            )
        )
    return {"total": total, "page": page, "size": size, "items": out}


class UserCreateIn(BaseModel):
    """管理员开号。公开注册默认关闭后，这是普通用户唯一的自助外入口。

    **刻意不提供初始积分字段**：直接写 ``users.credits`` 而不记 Ledger 会造出
    "没有来源的余额"，对账时无法解释。新号付费余额固定 0，发积分走既有的
    ``POST /api/admin/users/{id}/credits``（adjust 流水 + 余额同事务）。
    """

    account: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=6, max_length=72)


@router.post("/users", response_model=UserRow, status_code=201)
def create_user(
    body: UserCreateIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> UserRow:
    """创建**普通用户**（role=user）。

    为什么需要它：`PUBLIC_REGISTRATION_ENABLED=false` 是生产默认值，客户不能再
    靠页面自助注册；没有这个入口，运营就只能登服务器改库。角色固定为 user，
    提权仍走 `PATCH /users/{id}`（有独立的角色白名单），不在这里一步到位造管理员。
    """
    account = body.account.strip()
    if not password_fits_bcrypt(body.password):
        raise HTTPException(
            status_code=400,
            detail={"code": "password_too_long", "message": PASSWORD_TOO_LONG_MESSAGE},
        )
    exists = session.scalar(select(User).where(User.account == account))
    if exists is not None:
        raise HTTPException(
            status_code=400, detail={"code": "account_exists", "message": "该账号已被注册"}
        )
    user = User(
        account=account,
        password_hash=hash_password(body.password),
        role="user",
        status="active",
        credits=0,  # 无来源余额：发积分必须走 grantCredits（记账）
    )
    session.add(user)
    try:
        session.commit()
    except IntegrityError:
        # 并发开同名号：唯一索引兜底，不把 500 抛给运营
        session.rollback()
        raise HTTPException(
            status_code=400, detail={"code": "account_exists", "message": "该账号已被注册"}
        )
    session.refresh(user)
    _materialize_free(session, [user.id])
    return UserRow(
        id=user.id,
        account=user.account,
        role=user.role,
        credits=user.credits,
        free_credits=_free_credits(session, user.id),
        status=user.status,
        created_at=user.created_at,
    )


class UserPatchIn(BaseModel):
    status: str | None = None
    role: str | None = None


@router.patch("/users/{user_id}", response_model=UserRow)
def patch_user(
    user_id: uuid.UUID,
    body: UserPatchIn,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> UserRow:
    user = session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "用户不存在"})
    if body.status:
        if body.status not in ("active", "disabled"):
            raise HTTPException(status_code=400, detail={"code": "invalid_status", "message": "状态只能是 active 或 disabled"})
        user.status = body.status
    if body.role:
        if body.role not in ("user", "admin", "operator"):
            raise HTTPException(status_code=400, detail={"code": "invalid_role", "message": "角色非法"})
        user.role = body.role
    session.commit()
    session.refresh(user)
    _materialize_free(session, [user.id])
    return UserRow(
        id=user.id,
        account=user.account,
        role=user.role,
        credits=user.credits,
        free_credits=_free_credits(session, user.id),
        status=user.status,
        created_at=user.created_at,
    )


class CreditsIn(BaseModel):
    amount: int = Field(..., description="正数发放，负数扣减")
    reason: str = Field(default="后台调整", max_length=200)


@router.post("/users/{user_id}/credits")
def grant_credits(
    user_id: uuid.UUID,
    body: CreditsIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    user = session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "用户不存在"})
    ref_id = f"admin-{uuid.uuid4().hex[:12]}"
    try:
        entry = adjust(session, user, body.amount, "manual", ref_id, operator_id=admin.id)
    except InsufficientCredits as exc:
        session.rollback()
        raise HTTPException(
            status_code=400,
            detail={"code": "insufficient_credits", "message": f"余额不足，当前 {exc.balance}"},
        )
    entry.note = body.reason
    session.commit()
    return {"credits": user.credits, "ledger_id": str(entry.id), "amount": body.amount}


# ---------- 充值工单 ----------


class RechargeIn(BaseModel):
    amount_cny: int = Field(gt=0)
    credits: int = Field(gt=0)
    screenshot_key: str | None = None
    note: str | None = None


class RechargeRow(BaseModel):
    id: uuid.UUID
    user_id: uuid.UUID
    account: str
    amount_cny: int
    credits: int
    screenshot_key: str | None
    note: str | None
    status: str
    reject_reason: str | None
    created_at: datetime
    handled_at: datetime | None


@router.get("/recharge-requests")
def list_recharges(
    status: str = "pending",
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> list[RechargeRow]:
    stmt = select(RechargeRequest).order_by(RechargeRequest.created_at.desc())
    if status:
        stmt = stmt.where(RechargeRequest.status == status)
    rows = list(session.scalars(stmt.limit(200)))
    out = []
    for r in rows:
        user = session.get(User, r.user_id)
        out.append(
            RechargeRow(
                id=r.id,
                user_id=r.user_id,
                account=user.account if user else "(已删除)",
                amount_cny=r.amount_cny,
                credits=r.credits,
                screenshot_key=r.screenshot_key,
                note=r.note,
                status=r.status,
                reject_reason=r.reject_reason,
                created_at=r.created_at,
                handled_at=r.handled_at,
            )
        )
    return out


@router.post("/recharge-requests/{req_id}/approve")
def approve_recharge(
    req_id: uuid.UUID,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    req = session.get(RechargeRequest, req_id)
    if req is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "工单不存在"})
    if req.status != "pending":
        raise HTTPException(status_code=400, detail={"code": "already_handled", "message": "该工单已处理"})
    user = session.get(User, req.user_id)
    if user is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "用户不存在"})
    adjust(session, user, req.credits, "recharge", str(req.id), operator_id=admin.id)
    req.status = "approved"
    req.operator_id = admin.id
    req.handled_at = _utcnow()
    session.commit()
    return {"credits": user.credits, "credits_added": req.credits}


class RejectIn(BaseModel):
    reason: str = Field(default="", max_length=200)


@router.post("/recharge-requests/{req_id}/reject")
def reject_recharge(
    req_id: uuid.UUID,
    body: RejectIn,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    req = session.get(RechargeRequest, req_id)
    if req is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "工单不存在"})
    if req.status != "pending":
        raise HTTPException(status_code=400, detail={"code": "already_handled", "message": "该工单已处理"})
    req.status = "rejected"
    req.operator_id = admin.id
    req.reject_reason = body.reason
    req.handled_at = _utcnow()
    session.commit()
    return {"status": "rejected"}


@router.post("/recharge-requests", status_code=201)
def create_recharge(
    body: RechargeIn,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """用户端提交充值工单（客户端"我已转账"用）。"""
    req = RechargeRequest(
        user_id=user.id,
        amount_cny=body.amount_cny,
        credits=body.credits,
        screenshot_key=body.screenshot_key,
        note=body.note,
    )
    session.add(req)
    session.commit()
    session.refresh(req)
    return {"id": str(req.id), "status": req.status}


# ---------- 模型与倍率 ----------


def _free_credit_rate(m: Model) -> int:
    """模型当前生效的免费单价；老数据没有值时按 1 处理（0 等于免费白用）。"""
    value = getattr(m, "free_credit_rate", None)
    return 1 if value is None else int(value)


def _model_row(m: Model, names: dict[str, str]) -> ModelOut:
    """管理后台的单行模型视图：模型列表 / 改价 / 新建都走它，字段口径只写一份。"""
    from ..voices import voices_for

    return ModelOut(
        uid=m.uid,
        id=m.id,
        provider=m.provider,
        provider_name=names.get(str(m.provider_id), m.provider),
        display_name=m.display_name,
        kind=m.kind,
        credit_rate=m.credit_rate,
        supports_reference=m.supports_reference,
        supports_image_input=m.supports_image_input,
        voices=voices_for(m.id),
        free_credit_rate=_free_credit_rate(m),
        cost_input=m.cost_input,
        cost_output=m.cost_output,
        cost_unit=m.cost_unit,
        margin=m.margin,
        is_free=bool(m.is_free),
        enabled=m.enabled,
        media_operation=m.media_operation,
        supported_params=m.supported_params,
    )


def _provider_names(session: Session) -> dict[str, str]:
    from ..models import Provider

    return {str(p.id): p.name for p in session.scalars(select(Provider))}


@router.get("/models", response_model=list[ModelOut])
def admin_models(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> list[ModelOut]:
    names = _provider_names(session)
    rows = session.scalars(select(Model).order_by(Model.sort, Model.id))
    return [_model_row(m, names) for m in rows]


class ModelPatchIn(BaseModel):
    #: 预扣价 / 固定价 / 按量文本的展示参考价。**只有显式传这个字段才会改价**，
    #: 成本与毛利编辑不会隐式重算（按量文本的真实结算由冻结快照决定，见 settlement）。
    credit_rate: int | None = Field(default=None, ge=0, le=10000)
    enabled: bool | None = None
    # 成本价：只影响按量文本的实际结算快照与后台成本核算，不改 credit_rate
    cost_input: float | None = Field(default=None, ge=0)
    cost_output: float | None = Field(default=None, ge=0)
    cost_unit: str | None = None
    margin: float | None = Field(default=None, ge=0, le=10)
    is_free: bool | None = None
    #: 免费通道每次调用扣多少免费积分：1..10000（传 0/负数/超大值一律拒绝，
    #: 否则免费模型等于无限白用或一次扣爆用户额度）
    free_credit_rate: int | None = Field(default=None, ge=1, le=10000)
    #: R90：生成参数能力（比例/分辨率/秒数）。传 {} = 显式清空，客户端用通用兜底。
    supported_params: dict | None = None


@router.put("/models/{model_id}", response_model=ModelOut)
def patch_model(
    model_id: str,
    body: ModelPatchIn,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> ModelOut:
    from ..model_lookup import resolve_model

    model = resolve_model(session, model_id)
    if model is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "模型不存在"})
    if body.cost_unit is not None:
        if body.cost_unit not in ("per_image", "per_second", "per_1m_token", "per_1k_char", "per_call"):
            raise HTTPException(
                status_code=400,
                detail={"code": "invalid_unit", "message": "计费单位非法"},
            )
        model.cost_unit = body.cost_unit
    if body.cost_input is not None:
        model.cost_input = body.cost_input
    if body.cost_output is not None:
        model.cost_output = body.cost_output
    if body.margin is not None:
        model.margin = body.margin
    if body.is_free is not None:
        model.is_free = body.is_free
    if body.free_credit_rate is not None:
        model.free_credit_rate = body.free_credit_rate
    # R90：显式传 supported_params 才改（含 {} 清空）；None = 本次不动
    if body.supported_params is not None:
        try:
            _validate_supported_params(body.supported_params)
        except ProposalError as exc:
            raise HTTPException(400, detail={"code": exc.code, "message": exc.message})
        model.supported_params = body.supported_params

    # 开免费通道却没有有效的免费单价 = 免费白用，直接拒（不是"按 1 兜底收一分"）
    if body.is_free is True and _free_credit_rate(model) < 1:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_free_credit_rate",
                "message": "开免费通道时必须给出 >= 1 的免费单价（free_credit_rate）",
            },
        )

    # 定价：**只有显式给了 credit_rate 才改预扣价/固定积分价**。
    # 这里故意没有任何"按成本+毛利重算"的分支——旧逻辑会在库里价格恰好等于公式值时
    # 静默覆盖售价（改一次成本就把预扣价冲掉，实扣与后台展示对不上）。
    # 成本与毛利只影响按量文本的实际结算：结算读的是提交时冻结的快照
    # （cost_input/cost_output/margin/credit_cny），与这里的 credit_rate 无关。
    if body.credit_rate is not None:
        model.credit_rate = body.credit_rate

    if body.enabled is not None:
        model.enabled = body.enabled
    session.commit()
    session.refresh(model)
    return _model_row(model, _provider_names(session))


# ---------- 用量 ----------

#: 用量页时间窗。**顺序即"空窗口回落"的候选链**：从左到右窗口更大。
USAGE_WINDOWS: tuple[str, ...] = ("today", "7d", "30d", "90d", "all")
USAGE_TZ_NAME = "Asia/Shanghai"
#: 固定长度窗口对应的自然日数（"all" 不限起点，没有固定长度）
USAGE_WINDOW_DAYS = {"today": 1, "7d": 7, "30d": 30, "90d": 90}
#: 月度预算存在 app_settings 的键，值形如 {"monthly_cny": number|null}（不建表不加列）
USAGE_BUDGET_KEY = "usage_budget"
#: by_model 一次最多返回多少行（多出来的只进 by_provider 汇总）
USAGE_BY_MODEL_LIMIT = 50


def _usage_tz():
    from zoneinfo import ZoneInfo

    return ZoneInfo(USAGE_TZ_NAME)


def _usage_local_now() -> datetime:
    return datetime.now(timezone.utc).astimezone(_usage_tz())


def _usage_day_start(day) -> datetime:
    """本地自然日 00:00 对应的 UTC 时刻（窗口按 Asia/Shanghai 的自然日切）。"""
    from datetime import time as _dtime

    return datetime.combine(day, _dtime(0, 0), tzinfo=_usage_tz()).astimezone(timezone.utc)


def _usage_window_bounds(
    window: str, date_from: str | None, date_to: str | None, now: datetime
):
    """窗口名 → (start_utc, end_utc, from_day, to_day)。``start_utc=None`` = 不限起点。"""
    today = now.astimezone(_usage_tz()).date()

    if window == "custom":
        try:
            start_day = datetime.fromisoformat(str(date_from)).date()
            end_day = datetime.fromisoformat(str(date_to)).date()
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "invalid_range",
                    "message": "自定义时间范围需要 YYYY-MM-DD 格式的 date_from 与 date_to",
                },
            )
        if end_day < start_day:
            raise HTTPException(
                status_code=400,
                detail={"code": "invalid_range", "message": "date_from 不能晚于 date_to"},
            )
        start = _usage_day_start(start_day)
        end = min(now, _usage_day_start(end_day + timedelta(days=1)))
        return start, end, start_day, end_day

    if window == "all":
        return None, now, None, today

    span = USAGE_WINDOW_DAYS[window]
    start_day = today - timedelta(days=span - 1)
    return _usage_day_start(start_day), now, start_day, today


def _usage_has_any(session: Session, start: datetime | None, end: datetime) -> bool:
    """窗口内是否存在任何一条任务：只查一行，走 ix_tasks_created_at_id。"""
    stmt = select(Task.id).where(*_usage_time_filters(start, end)).limit(1)
    return session.connection().execute(stmt).first() is not None


def _usage_wide_window(session: Session, start: datetime | None, end: datetime) -> bool:
    """窗口是否覆盖了表的大半？决定要不要放弃 ``created_at`` 索引。

    走 ``ix_tasks_created_at_id`` 时每行都要按 rowid 回表一次，窗口覆盖大半个表时
    比全表扫描慢 5 倍（15 万任务实测：索引扫 140ms / 全表扫 25ms）。窄窗口仍然走索引。
    """
    conn = session.connection()
    if conn.dialect.name != "sqlite":
        return False  # PG 的 planner 自己有统计信息，交给它决定
    window = conn.execute(
        select(func.count()).select_from(Task).where(*_usage_time_filters(start, end))
    ).scalar() or 0
    if not window:
        return False
    total = conn.execute(select(func.count()).select_from(Task)).scalar() or 0
    return window * 2 >= total


def _usage_rows(session: Session, stmt) -> list[tuple]:
    """执行语句并返回 tuple 行（比 ORM/Core 的 Row 对象省一次逐行物化）。"""
    return [tuple(r) for r in session.connection().execute(stmt).all()]


def _usage_fetch_many(session: Session, stmts: list) -> list[list[tuple]]:
    """一次取回多趟互不依赖的只读聚合，能并发就并发。

    这几趟都是同一张表上的独立只读聚合，而 SQLite 在 fetchall 期间释放 GIL，所以
    开线程真能并行：15 万任务 / 30 天窗口实测四趟顺序 327ms → 并发 173ms。
    单趟、或单连接池（内存库的 ``StaticPool`` / ``SingletonThreadPool``，多线程共用
    一条 DBAPI 连接不安全）、或当前事务里有未提交改动时，一律退回顺序执行——结果
    完全一致，只是慢一点。
    """
    def _sequential() -> list[list[tuple]]:
        return [_usage_rows(session, stmt) for stmt in stmts]

    if len(stmts) <= 1:
        return _sequential()
    if session.new or session.dirty or session.deleted:
        return _sequential()  # 别让别的连接读不到本事务里还没提交的行
    bind = session.get_bind()
    pool = getattr(bind, "pool", None)
    if pool is None or isinstance(pool, (StaticPool, SingletonThreadPool)):
        return _sequential()

    def _one(stmt):
        with bind.connect() as conn:
            return [tuple(r) for r in conn.execute(stmt).all()]

    try:
        with ThreadPoolExecutor(max_workers=len(stmts)) as pool_exec:
            return list(pool_exec.map(_one, stmts))
    except Exception:  # noqa: BLE001 - 并发跑不通就退回顺序，结果一致
        return _sequential()


def _usage_iso_day(day) -> str | None:
    return day.isoformat() if day is not None else None


# ---- 聚合表达式：每条查询自己造一份（SQLAlchemy 表达式对象不能跨语句复用）----


def _usage_wallet_is(name: str):
    # 历史行 wallet 为 NULL 一律按 paid 处理
    return func.coalesce(Task.wallet, "paid") == name


def _usage_paid_credits():
    return func.coalesce(func.sum(case((_usage_wallet_is("paid"), Task.credit_cost), else_=0)), 0)


def _usage_free_credits():
    return func.coalesce(func.sum(case((_usage_wallet_is("free"), Task.credit_cost), else_=0)), 0)


def _usage_free_tasks():
    return func.coalesce(func.sum(case((_usage_wallet_is("free"), 1), else_=0)), 0)


def _usage_failed():
    return func.coalesce(func.sum(case((Task.status == "failed", 1), else_=0)), 0)


def _usage_prompt_tokens():
    return func.coalesce(func.sum(Task.prompt_tokens), 0)


def _usage_completion_tokens():
    return func.coalesce(func.sum(Task.completion_tokens), 0)


def _usage_time_filters(start: datetime | None, end: datetime, *, text_window: bool = False) -> list:
    """窗口过滤条件。

    ``text_window=True`` 时把 ``created_at`` cast 成文本再和「同格式的 UTC 墙钟字符串」
    比较：SQLite 里该列本来就存 ``YYYY-MM-DD HH:MM:SS.ffffff`` 文本，逐字节比较与
    类型化比较结果完全一致，但**用不上 created_at 索引**——这正是宽窗口想要的：
    索引扫要逐行回表，15 万任务实测 140ms，全表扫只要 25ms。参数照常由 SQLAlchemy
    绑定（不用 literal_binds，避免时区被渲染成带偏移的字符串）。
    """
    if not text_window:
        out = [Task.created_at <= end]
        if start is not None:
            out.append(Task.created_at >= start)
        return out
    out = [cast(Task.created_at, String) <= _usage_utc_text(end)]
    if start is not None:
        out.append(cast(Task.created_at, String) >= _usage_utc_text(start))
    return out


def _usage_utc_text(moment: datetime) -> str:
    """SQLAlchemy 在 SQLite 上存 DATETIME 用的就是这一个格式，逐字节对齐。"""
    if moment.tzinfo is not None:
        moment = moment.astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%d %H:%M:%S.%f")


def _usage_bucket_expr(session: Session, grain: str):
    """按 Asia/Shanghai 的自然日（或整点）分桶。

    SQLite 是仓库与 CI 实际跑的方言；PostgreSQL 分支按 ``+ interval`` 写，**未在真实
    PostgreSQL 上验证**（本仓库没有 PG 集成测试）。
    """
    if session.get_bind().dialect.name == "sqlite":
        if grain == "hour":
            return func.strftime("%Y-%m-%d %H", Task.created_at, "+8 hours")
        return func.date(Task.created_at, "+8 hours")

    from sqlalchemy import text as _text

    shifted = Task.created_at + _text("interval '8 hours'")
    return func.date_trunc("hour" if grain == "hour" else "day", shifted)


def _usage_bucket_label(raw, grain: str) -> str:
    raw_text = str(raw).replace("T", " ")
    if grain == "hour":
        # SQLite: "2026-11-29 22"，PostgreSQL: "2026-11-29 22:00:00+08"
        hour = raw_text[11:13]
        return f"{raw_text[:10]} {hour}:00"
    return raw_text[:10]


def _usage_group_model(key: tuple[str, str], model_rows: dict, models_by_id: dict):
    """一个 (model_id, model_uid) 组对应的 Model 行：先按 uid 找，老数据按 model_id 兜底。"""
    m = model_rows.get(key[1]) if key[1] else None
    if m is None:
        m = models_by_id.get(key[0])
    return m


def _usage_group_provider(key: tuple[str, str], model_rows: dict, models_by_id: dict, prov_names: dict) -> str:
    """组的供应商文案：Provider.name 优先，其次 Model.provider 快照，最后 —。

    展示（by_model/by_provider）和 P95 的窗口分区都用这一个函数的结果，
    避免两层口径分叉。
    """
    m = _usage_group_model(key, model_rows, models_by_id)
    if m is None:
        return "—"
    return prov_names.get(str(m.provider_id), m.provider)


def _usage_quantile(values: list[int], q: float) -> int:
    """最近秩法分位数：小样本也不插值出不存在的耗时。"""
    from math import ceil

    if not values:
        return 0
    ordered = sorted(values)
    idx = ceil(q * len(ordered)) - 1
    return int(ordered[max(0, min(len(ordered) - 1, idx))])


def _usage_cny(credits: int) -> float:
    from ..config import settings

    return round(float(credits) * settings.credit_cny, 2)


def _usage_rate(part: int, whole: int) -> float | None:
    """比例；分母为 0 时返回 None（0 次调用不许显示 100% / 0%）。"""
    if whole <= 0:
        return None
    return round(part / whole, 4)


def _usage_totals_from_series(series: list[dict]) -> dict:
    totals = {
        "tasks": sum(d["tasks"] for d in series),
        "failed": sum(d["failed"] for d in series),
        # 付费积分（记账口径，含欠款）——金额只按它折算
        "credits": sum(d["credits"] for d in series),
        # 免费额度消耗：只报数量，不折算成钱
        "free_tasks": sum(d["free_tasks"] for d in series),
        "free_credits": sum(d["free_credits"] for d in series),
        "prompt_tokens": sum(d["prompt_tokens"] for d in series),
        "completion_tokens": sum(d["completion_tokens"] for d in series),
    }
    totals["total_tokens"] = totals["prompt_tokens"] + totals["completion_tokens"]
    totals["tokens"] = totals["total_tokens"]
    totals["cny"] = _usage_cny(totals["credits"])
    totals["fail_rate"] = _usage_rate(totals["failed"], totals["tasks"])
    totals["success_rate"] = (
        round(1 - totals["failed"] / totals["tasks"], 4) if totals["tasks"] else None
    )
    totals["has_data"] = totals["tasks"] > 0
    return totals


def _usage_uid_key(value: Any) -> str:
    """model_uid 的归一化键。

    SQLite 里 UUID 列读出来是 32 位小写 hex，PostgreSQL 文本化后带连字符；
    统一去连字符再比，聚合键才不会被方言带偏（这也是把 UUID 列 cast 成文本提速的前提）。
    """
    if value is None:
        return ""
    return str(value).replace("-", "").lower()


def _usage_empty_cell() -> dict:
    return {
        "tasks": 0,
        "credits": 0,
        "free_credits": 0,
        "free_tasks": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "failed": 0,
    }


def _usage_aggregate(
    session: Session,
    start: datetime | None,
    end: datetime,
    grain: str,
    *,
    with_breakdown: bool,
) -> dict:
    """一个时间窗的全部聚合：series / by_model / by_provider / top_users / errors。

    性能取舍（5 万任务临时库实测，见汇报）：一次窗口全量扫描 10~80ms，所以这里
    刻意把扫描压到 3~4 趟——
      1) 按「桶 × 模型」分组一次，同时汇总出 series 与 by_model（少扫一整趟）；
      2) P95 用窗口函数在 SQL 里取最近秩（不再把每条 latency_ms 取回 Python）；
      3) top_users 按 user_id 分组，只回查 Top10 的账号名（不 join 用户表全量）；
      4) 错误码表按需再扫一趟：窗口内一次失败都没有就跳过。
    """
    from ..models import Provider

    conn = session.connection()  # Core 执行：大结果集比 ORM 结果集处理快约一倍

    prov_names = {str(p.id): p.name for p in session.scalars(select(Provider))}
    model_rows = {_usage_uid_key(m.uid): m for m in session.scalars(select(Model))}
    models_by_id: dict[str, object] = {}
    for m in model_rows.values():
        models_by_id.setdefault(m.id, m)

    # 宽窗口（覆盖表的大半）放弃 created_at 索引：索引逐行回表比全表扫慢 5 倍。
    text_window = _usage_wide_window(session, start, end)
    filters = _usage_time_filters(start, end, text_window=text_window)
    bucket = _usage_bucket_expr(session, grain)
    sum_cols = (
        func.count().label("tasks"),
        _usage_paid_credits().label("credits"),
        _usage_free_credits().label("free_credits"),
        _usage_free_tasks().label("free_tasks"),
        _usage_prompt_tokens().label("pt"),
        _usage_completion_tokens().label("ct"),
        _usage_failed().label("failed"),
    )

    series_buckets: dict[str, dict] = {}
    model_agg: dict[tuple[str, str], dict] = {}
    latency_rows: list[tuple] = []
    user_rows: list[tuple] = []
    error_rows: list[tuple] = []

    if with_breakdown:
        # 四趟互不依赖的只读聚合先都造好，再一次性取回（宽窗口时并发跑）。
        breakdown_stmt = (
            select(
                bucket.label("bucket"),
                Task.model_id.label("model_id"),
                Task.model_uid.label("model_uid"),
                *sum_cols,
                func.coalesce(func.sum(Task.latency_ms), 0).label("lat_sum"),
                func.count(Task.latency_ms).label("lat_n"),
            )
            .where(*filters)
            .group_by(bucket, Task.model_id, Task.model_uid)
        )
        rows, latency_rows, user_rows, error_rows = _usage_fetch_many(
            session,
            [
                breakdown_stmt,
                select(Task.model_id, Task.model_uid, Task.latency_ms).where(
                    *filters, Task.latency_ms > 0
                ),
                select(
                    Task.user_id,
                    func.count().label("tasks"),
                    _usage_paid_credits().label("credits"),
                    _usage_failed().label("failed"),
                )
                .where(*filters)
                .group_by(Task.user_id)
                .order_by(_usage_paid_credits().desc(), func.count().desc())
                .limit(10),
                select(Task.error_code, func.count().label("cnt"))
                .where(
                    *filters,
                    Task.status == "failed",
                    Task.error_code.is_not(None),
                    Task.error_code != "",
                )
                .group_by(Task.error_code)
                .order_by(func.count().desc())
                .limit(10),
            ],
        )
        for (
            r_bucket,
            r_model_id,
            r_model_uid,
            r_tasks,
            r_credits,
            r_free_credits,
            r_free_tasks,
            r_pt,
            r_ct,
            r_failed,
            r_lat_sum,
            r_lat_n,
        ) in rows:
            label = _usage_bucket_label(r_bucket, grain)
            cell = series_buckets.get(label)
            if cell is None:
                cell = series_buckets[label] = _usage_empty_cell()
            cell["tasks"] += int(r_tasks)
            cell["credits"] += int(r_credits)
            cell["free_credits"] += int(r_free_credits)
            cell["free_tasks"] += int(r_free_tasks)
            cell["prompt_tokens"] += int(r_pt)
            cell["completion_tokens"] += int(r_ct)
            cell["failed"] += int(r_failed)

            key = (str(r_model_id), _usage_uid_key(r_model_uid))
            agg = model_agg.get(key)
            if agg is None:
                agg = model_agg[key] = {
                    "model_id": str(r_model_id),
                    "model_uid": str(r_model_uid) if r_model_uid else None,
                    **_usage_empty_cell(),
                    "lat_sum": 0,
                    "lat_n": 0,
                }
            agg["tasks"] += int(r_tasks)
            agg["credits"] += int(r_credits)
            agg["free_credits"] += int(r_free_credits)
            agg["free_tasks"] += int(r_free_tasks)
            agg["prompt_tokens"] += int(r_pt)
            agg["completion_tokens"] += int(r_ct)
            agg["failed"] += int(r_failed)
            agg["lat_sum"] += int(r_lat_sum or 0)
            agg["lat_n"] += int(r_lat_n or 0)
    else:
        for r_bucket, r_tasks, r_credits, r_free_credits, r_free_tasks, r_pt, r_ct, r_failed in _usage_rows(
            session,
            select(bucket.label("bucket"), *sum_cols).where(*filters).group_by(bucket)
        ):
            label = _usage_bucket_label(r_bucket, grain)
            cell = series_buckets.get(label)
            if cell is None:
                cell = series_buckets[label] = _usage_empty_cell()
            cell["tasks"] += int(r_tasks)
            cell["credits"] += int(r_credits)
            cell["free_credits"] += int(r_free_credits)
            cell["free_tasks"] += int(r_free_tasks)
            cell["prompt_tokens"] += int(r_pt)
            cell["completion_tokens"] += int(r_ct)
            cell["failed"] += int(r_failed)

    series: list[dict] = []
    for label in sorted(series_buckets):
        cell = series_buckets[label]
        prompt_tokens = cell["prompt_tokens"]
        completion_tokens = cell["completion_tokens"]
        series.append(
            {
                "date": label,
                "requests": cell["tasks"],
                "tasks": cell["tasks"],
                "succeeded": cell["tasks"] - cell["failed"],
                "failed": cell["failed"],
                "credits": cell["credits"],
                "cny": _usage_cny(cell["credits"]),
                "free_tasks": cell["free_tasks"],
                "free_credits": cell["free_credits"],
                "tokens": prompt_tokens + completion_tokens,
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            }
        )
    # 只返回**有数据**的桶：空档日由前端按 meta.date_from/date_to 补轴，
    # 后端不凭空造 0 行（否则"没有调用"和"真的 0 积分"在数据里分不出来）。

    result: dict = {"series": series, "by_model": [], "by_provider": [], "top_users": [], "errors": []}
    if not with_breakdown:
        return result

    # 组的供应商文案：展示（by_model/by_provider）与 P95 池化都用这一套映射。
    group_provider = {
        key: _usage_group_provider(key, model_rows, models_by_id, prov_names) for key in model_agg
    }

    # P95：把窗口内 latency_ms 一列取回来，逐组排序取最近秩（idx = ceil(0.95n)-1）。
    # 试过 SQLite 窗口函数版本：ROW_NUMBER/COUNT 两套分区要物化十几万行，
    # 15 万任务实测 611ms；取回一列（88ms）+ Python 分组排序（25ms）快 5 倍。
    # 名次口径与 _usage_quantile 完全一致；供应商那一层把明细按供应商池化后同样取最近秩。
    latencies: dict[tuple[str, str], list[int]] = {}
    uid_keys: dict[Any, str] = {}
    for r_model_id, r_model_uid, r_latency in latency_rows:
        # 逐行归一化 model_uid 在十几万行上是笔真开销，按不同取值做一次记忆化。
        uid_key = uid_keys.get(r_model_uid)
        if uid_key is None:
            uid_key = uid_keys[r_model_uid] = _usage_uid_key(r_model_uid)
        latencies.setdefault((str(r_model_id), uid_key), []).append(int(r_latency))

    total_credits = sum(agg["credits"] for agg in model_agg.values())
    total_tasks = sum(agg["tasks"] for agg in model_agg.values())
    share_basis = "credits" if total_credits > 0 else "tasks"

    def _share(credits: int, tasks: int) -> float:
        if share_basis == "credits":
            return round(credits / total_credits * 100, 2) if total_credits else 0.0
        return round(tasks / total_tasks * 100, 2) if total_tasks else 0.0

    by_model: list[dict] = []
    prov_agg: dict[str, dict] = {}
    for key, agg in sorted(
        model_agg.items(), key=lambda kv: (-kv[1]["credits"], -kv[1]["tasks"], kv[0][0])
    ):
        m = _usage_group_model(key, model_rows, models_by_id)
        provider = group_provider.get(key, "—")
        prompt_tokens = agg["prompt_tokens"]
        completion_tokens = agg["completion_tokens"]
        row = {
            "model": agg["model_id"],
            "model_uid": agg["model_uid"],
            "display_name": m.display_name if m else agg["model_id"],
            "kind": m.kind if m else "unknown",
            "provider": provider,
            "tasks": agg["tasks"],
            "failed": agg["failed"],
            "fail_rate": _usage_rate(agg["failed"], agg["tasks"]),
            "credits": agg["credits"],
            "cny": _usage_cny(agg["credits"]),
            "share_pct": _share(agg["credits"], agg["tasks"]),
            "free_tasks": agg["free_tasks"],
            "free_credits": agg["free_credits"],
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "tokens": prompt_tokens + completion_tokens,
            "avg_latency_ms": int(round(agg["lat_sum"] / agg["lat_n"])) if agg["lat_n"] else 0,
            "p95_ms": _usage_quantile(latencies.get(key, []), 0.95),
        }
        by_model.append(row)

        prov = prov_agg.setdefault(
            provider,
            {
                "provider": provider,
                "tasks": 0,
                "failed": 0,
                "credits": 0,
                "free_tasks": 0,
                "free_credits": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "models": 0,
                "_lat": [],
                "_weighted_ms": 0.0,
            },
        )
        prov["tasks"] += row["tasks"]
        prov["failed"] += row["failed"]
        prov["credits"] += row["credits"]
        prov["free_tasks"] += row["free_tasks"]
        prov["free_credits"] += row["free_credits"]
        prov["prompt_tokens"] += row["prompt_tokens"]
        prov["completion_tokens"] += row["completion_tokens"]
        prov["models"] += 1
        prov["_lat"].extend(latencies.get(key, []))
        prov["_weighted_ms"] += float(row["avg_latency_ms"]) * row["tasks"]

    by_model = by_model[:USAGE_BY_MODEL_LIMIT]
    for idx, row in enumerate(by_model):
        row["rank"] = idx + 1

    by_provider: list[dict] = []
    for agg in prov_agg.values():
        lat = agg.pop("_lat")
        weighted = agg.pop("_weighted_ms")
        agg["credits"] = int(agg["credits"])
        agg["cny"] = _usage_cny(agg["credits"])
        agg["total_tokens"] = agg["prompt_tokens"] + agg["completion_tokens"]
        agg["tokens"] = agg["total_tokens"]
        agg["fail_rate"] = _usage_rate(agg["failed"], agg["tasks"])
        agg["share_pct"] = _share(agg["credits"], agg["tasks"])
        agg["avg_latency_ms"] = int(round(weighted / agg["tasks"])) if agg["tasks"] else 0
        agg["p95_ms"] = _usage_quantile(lat, 0.95)
        by_provider.append(agg)
    by_provider.sort(key=lambda x: (-x["credits"], -x["tasks"]))

    # 裸 tuple 行里的 user_id 是方言文本（SQLite 无连字符 hex），回查 users 表时
    # 要还原成 UUID 对象再绑参，否则 Uuid 类型处理器会按 str.hex 取值报错。
    top_ids = [uuid.UUID(str(row[0])) for row in user_rows if row[0] is not None]
    accounts: dict[str, str] = {}
    if top_ids:
        accounts = {
            _usage_uid_key(uid): account
            for uid, account in conn.execute(
                select(User.id, User.account).where(User.id.in_(top_ids))
            ).all()
        }
    top_users = [
        {
            "user_id": str(r_user_id) if r_user_id else None,
            "account": accounts.get(_usage_uid_key(r_user_id), "—") if r_user_id else "—",
            "requests": int(r_tasks),
            "tasks": int(r_tasks),
            "failed": int(r_failed),
            "credits": int(r_credits),
            "cny": _usage_cny(int(r_credits)),
            "share_pct": _share(int(r_credits), int(r_tasks)),
        }
        for r_user_id, r_tasks, r_credits, r_failed in user_rows
    ]

    failed_total = sum(agg["failed"] for agg in model_agg.values())
    errors: list[dict] = [
        {
            "error_code": r_code,
            "count": int(r_cnt),
            "share_pct": round(int(r_cnt) / failed_total * 100, 2) if failed_total else 0.0,
        }
        for r_code, r_cnt in error_rows
    ]

    result["by_model"] = by_model
    result["by_provider"] = by_provider
    result["top_users"] = top_users
    result["errors"] = errors
    result["share_basis"] = share_basis
    return result


def _usage_prev_bounds(start: datetime | None, end: datetime):
    """上一等长窗口：紧挨着当前窗口之前、长度相同。

    今天窗口的 end 是"现在"，所以上一窗口是昨天同一时刻起的等长时间段——两个窗口
    的跨度一致，环比才有意义（拿今天的 0 点到现在比昨天全天会系统性偏低）。
    """
    if start is None:
        return None, None
    span = end - start
    return start - span, start


def _usage_budget_config(session: Session) -> float | None:
    from ..settings_store import get_setting

    cfg = get_setting(session, USAGE_BUDGET_KEY, None)
    if not isinstance(cfg, dict):
        return None
    monthly = cfg.get("monthly_cny")
    if isinstance(monthly, bool) or not isinstance(monthly, (int, float)):
        return None
    return float(monthly)


def _usage_budget_state(
    session: Session,
    monthly_cny: float | None,
    *,
    series: list[dict] | None = None,
    start: datetime | None = None,
    end: datetime | None = None,
) -> dict:
    """当月已用 + 按日均外推的月底预计。预算未设置时数值字段一律 null。

    ``series`` 给进来且正好铺满「月初 → 现在」时，直接由按天/按小时的桶累加当月
    已用，省掉一趟当月聚合（15 万任务库实测省 30ms）。铺不满就照常查一次。
    """
    from calendar import monthrange

    now = _utcnow()
    local_today = now.astimezone(_usage_tz()).date()
    month_start = _usage_day_start(local_today.replace(day=1))
    month = f"{local_today.year:04d}-{local_today.month:02d}"
    used_credits = None
    if (
        series is not None
        and start is not None
        and end is not None
        and start <= month_start
        and end >= now - timedelta(minutes=5)  # 窗口得铺到"现在"，否则月初之后的日子没算进来
    ):
        used_credits = sum(int(d.get("credits") or 0) for d in series if str(d.get("date", ""))[:7] == month)
    if used_credits is None:
        month_text = _usage_wide_window(session, month_start, now)
        month_stmt = select(_usage_paid_credits()).where(
            *_usage_time_filters(month_start, now, text_window=month_text)
        )
        used_credits = _usage_rows(session, month_stmt)[0][0]
    used_cny = _usage_cny(int(used_credits or 0))

    if monthly_cny is None:
        return {
            "monthly_cny": None,
            "used_cny": None,
            "pct": None,
            "projected_cny": None,
            "month": month,
            "has_data": used_cny > 0,
        }

    elapsed = local_today.day
    days_in_month = monthrange(local_today.year, local_today.month)[1]
    projected = round(used_cny / elapsed * days_in_month, 2) if elapsed > 0 else used_cny
    pct = round(used_cny / monthly_cny * 100, 1) if monthly_cny > 0 else None
    return {
        "monthly_cny": round(float(monthly_cny), 2),
        "used_cny": used_cny,
        "pct": pct,
        "projected_cny": projected,
        "month": month,
        "has_data": used_cny > 0,
    }


class UsageBudgetBody(BaseModel):
    monthly_cny: float | None = Field(default=None, ge=0, le=10_000_000)


@router.get("/usage/budget")
def get_usage_budget(
    _: User = Depends(require_admin), session: Session = Depends(get_session)
) -> dict:
    """月度预算（大厂那种"额度已用 x%"）。存 app_settings，不建表不加列。"""
    return _usage_budget_state(session, _usage_budget_config(session))


@router.put("/usage/budget")
def put_usage_budget(
    body: UsageBudgetBody,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    from ..settings_store import set_setting

    monthly = None if body.monthly_cny is None else round(float(body.monthly_cny), 2)
    set_setting(session, USAGE_BUDGET_KEY, {"monthly_cny": monthly})
    return _usage_budget_state(session, monthly)


@router.get("/usage")
def usage(
    days: int = Query(7, ge=1, le=90),
    window: str | None = Query(None),
    date_from: str | None = Query(None),
    date_to: str | None = Query(None),
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """用量统计：像 API 中转站那样按天/按模型/按供应商拆开看。

    金额口径：【只统计付费任务】。``credits`` 与 ``cny`` 只来自
    ``Task.wallet == 'paid'`` 的 credit_cost（历史 NULL 一律视为 paid），
    免费额度消耗（``Task.wallet == 'free'``）单独用 ``free_credits`` /
    ``free_tasks`` 统计，任何金额字段都不含免费消耗——否则免费用户白嫖出来的
    积分会被算成"收入"，后台看板会虚高。

    时间窗：新前端传 ``window=today|7d|30d|90d|custom``（custom 配
    date_from/date_to）；旧的 ``days=N`` 继续可用（1/7/30/90 映射到同名窗口，
    其它 N 视为 custom）。窗口内 0 次调用时自动回落到更大的窗口，并在
    ``meta.fallback_from`` 标注是从哪个空窗口回落的——页面不再整屏空插画。
    """
    now = _utcnow()
    requested = (window or "").strip() or None
    if requested is not None and requested not in USAGE_WINDOWS and requested != "custom":
        raise HTTPException(
            status_code=400,
            detail={
                "code": "invalid_window",
                "message": f"window 只能是 {'/'.join(USAGE_WINDOWS)} 或 custom",
            },
        )
    if requested is None:
        requested = {1: "today", 7: "7d", 30: "30d", 90: "90d"}.get(days, "custom")
        if requested == "custom":
            today = now.astimezone(_usage_tz()).date()
            date_to = date_to or today.isoformat()
            date_from = date_from or (today - timedelta(days=days - 1)).isoformat()

    start, end, from_day, to_day = _usage_window_bounds(requested, date_from, date_to, now)
    grain = "hour" if requested == "today" else "day"
    applied = requested
    fallback_from: str | None = None

    if requested != "custom" and not _usage_has_any(session, start, end):
        # 空窗口自动回落：7d → 30d → 90d → 全部（从请求窗口的下一个更大窗口开始试）。
        # 探路只做「有没有一行」的存在性检查（走 ix_tasks_created_at_id，亚毫秒），
        # 不跑聚合——早前用 series-only 聚合探路，光这一趟在十几万行的库上就要 200ms+。
        idx = USAGE_WINDOWS.index(requested)
        for candidate in USAGE_WINDOWS[idx + 1 :]:
            c_start, c_end, c_from, c_to = _usage_window_bounds(candidate, None, None, now)
            c_grain = "hour" if candidate == "today" else "day"
            if _usage_has_any(session, c_start, c_end):
                start, end, from_day, to_day = c_start, c_end, c_from, c_to
                grain, applied, fallback_from = c_grain, candidate, requested
                break
    # 只做一次完整聚合：命中窗口直接算，空窗口算出来也是空 series（前端据此显示空态）。
    data = _usage_aggregate(session, start, end, grain, with_breakdown=True)

    totals = _usage_totals_from_series(data["series"])

    prev_start, prev_end = _usage_prev_bounds(start, end)
    prev_totals = _usage_totals_from_series(
        _usage_aggregate(session, prev_start, prev_end, grain, with_breakdown=False)["series"]
    ) if prev_start is not None else _usage_totals_from_series([])
    totals["prev"] = prev_totals

    latest = session.scalar(select(func.max(Task.created_at)))
    latest_local = None
    if isinstance(latest, datetime):
        # SQLite 取回来的是 naive（存的就是 UTC 墙钟），PostgreSQL 带时区
        moment = latest if latest.tzinfo else latest.replace(tzinfo=timezone.utc)
        latest_local = moment.astimezone(_usage_tz()).date().isoformat()
    range_days = USAGE_WINDOW_DAYS.get(applied)
    if range_days is None and start is not None:
        range_days = (end.astimezone(_usage_tz()).date() - start.astimezone(_usage_tz()).date()).days + 1
    if range_days is None:
        range_days = 0

    return {
        "meta": {
            "window": requested,
            "actual_window": applied,
            "grain": grain,
            "date_from": _usage_iso_day(from_day),
            "date_to": _usage_iso_day(to_day),
            "timezone": USAGE_TZ_NAME,
            "updated_at": now.astimezone(_usage_tz()).isoformat(timespec="seconds"),
            "fallback_from": fallback_from,
            "latest_task_date": latest_local,
            "range_days": range_days,
        },
        # 兼容旧前端：实际生效窗口的天数
        "range_days": range_days,
        "totals": totals,
        "series": data["series"],
        "daily": data["series"],
        "by_model": data["by_model"],
        "by_provider": data["by_provider"],
        "top_users": data["top_users"],
        "errors": data["errors"],
        "share_basis": data.get("share_basis", "credits"),
        "budget": _usage_budget_state(
            session,
            _usage_budget_config(session),
            series=data["series"],
            start=start,
            end=end,
        ),
        # credit_cost 是"记账积分"：用户欠款时这部分已记账但还没收到现金，
        # 所以这里的积分/金额不能当成已到账收入。精确标签放在这里，金额口径不变。
        # 免费额度消耗（free_credits/free_tasks）不进 credits 与 cny。
        "credits_label": "记账积分（仅付费任务，含用户欠款，不等于已到账现金）",
        "cny_label": "按付费任务记账积分折算，非已到账现金（不含免费额度消耗）",
        "credits_include_debt": True,
    }

# ---------- 客户端配置（新手引导 / 功能开关 / 公告 / 桌面端更新源）----------


DESKTOP_UPDATE_URL_MAX_LEN = 512
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _validate_desktop_update_url(raw: Any) -> str:
    """校验并规范化桌面端增量更新源 URL（非法输入一律返回 422）。

    规则：
    - 空串（或纯空格/制表符）合法，返回 ""（清空自定义源，回退客户端默认源）；
    - 非空串长度 <= 512，禁止控制字符、内部空白与反斜杠；
    - 仅允许 https://，或指向本机回环（localhost / 127.0.0.1 / [::1]）的 http://；
    - 禁止内嵌凭据（user:pass@）与 #fragment；
    - 统一规范 scheme/host 为小写并去掉路径末尾多余的 "/"。
    """
    import ipaddress
    from urllib.parse import urlsplit, urlunsplit

    def _reject(message: str) -> None:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_desktop_update_url", "message": message},
        )

    if not isinstance(raw, str):
        _reject("桌面端增量更新源必须为字符串")

    if any((ord(ch) < 0x20 and ch != "\t") or (0x7F <= ord(ch) <= 0x9F) for ch in raw):
        _reject("桌面端增量更新源不能包含控制字符或换行符")

    trimmed = raw.strip()
    if not trimmed:
        return ""

    if len(trimmed) > DESKTOP_UPDATE_URL_MAX_LEN:
        _reject(f"桌面端增量更新源长度不能超过 {DESKTOP_UPDATE_URL_MAX_LEN} 个字符")

    if any(ch.isspace() for ch in trimmed) or "\\" in trimmed:
        _reject("桌面端增量更新源不能包含空白字符或反斜杠")

    try:
        parsed = urlsplit(trimmed)
    except ValueError:
        _reject("桌面端增量更新源 URL 格式无效")

    scheme = parsed.scheme.lower()
    if scheme not in ("https", "http"):
        _reject("桌面端增量更新源必须以 https:// 开头（本机回环调试允许 http://）")

    if not parsed.netloc or not trimmed.lower().startswith(f"{scheme}://"):
        _reject("桌面端增量更新源格式无效，请填写完整 URL（例如 https://updates.example.com/huabu）")

    if parsed.username is not None or parsed.password is not None:
        _reject("桌面端增量更新源不允许内嵌账号或密码")

    if parsed.fragment:
        _reject("桌面端增量更新源不允许包含 # 锚点片段")

    try:
        port = parsed.port
    except ValueError:
        _reject("桌面端增量更新源端口号无效")

    if port is not None and (port < 1 or port > 65535):
        _reject("桌面端增量更新源端口号必须在 1..65535 之间")

    host = (parsed.hostname or "").lower()
    if not host or host.startswith(".") or host.endswith(".") or ".." in host:
        _reject("桌面端增量更新源主机名无效")

    if ":" in host or "[" in parsed.netloc or "]" in parsed.netloc:
        try:
            ipaddress.ip_address(host)
        except ValueError:
            _reject("桌面端增量更新源 IPv6 主机名无效")

    if scheme == "http" and host not in _LOOPBACK_HOSTS:
        _reject("非本机回环地址必须使用 https://（仅 localhost / 127.0.0.1 / [::1] 允许 http://）")

    netloc = f"[{host}]" if ":" in host else host
    if port is not None:
        netloc = f"{netloc}:{port}"

    path = parsed.path.rstrip("/")
    return urlunsplit((scheme, netloc, path, parsed.query, ""))


class SettingPatch(BaseModel):
    key: str = Field(min_length=1, max_length=64)
    value: Any = None


@router.get("/settings")
def get_settings(_: User = Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    from ..settings_store import all_settings

    return all_settings(session)


@router.put("/settings")
def put_settings(
    body: dict[str, Any],
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    from ..settings_store import all_settings, set_setting

    allowed = {
        "feature_video",
        "feature_recharge",
        "client_notice",
        "desktop_update_url",
    }
    updates: dict[str, Any] = {}
    for k, v in body.items():
        if k not in allowed:
            continue
        if k == "desktop_update_url":
            updates[k] = _validate_desktop_update_url(v)
        else:
            updates[k] = v

    for k, v in updates.items():
        set_setting(session, k, v)
    return all_settings(session)
