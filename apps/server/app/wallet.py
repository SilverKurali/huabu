"""双钱包：付费（可欠款）与每日免费（日期账本桶）。

规则（用户 2026-10-31 决定）：
- 免费额度按 Asia/Shanghai 的**日期桶**记账：每天 07:00 发 40，次日 00:00 失效，不累计；
- 免费余额 = 当前日期桶的账本求和，User 上不再存第二份"免费余额"；
- 付费钱包仍是 users.credits，可以欠款；欠款只阻付费通道，不阻有额度的免费通道；
- 免费积分不能透支、不能抵债、不能转入付费钱包。

免费账本行的唯一键必须包含用户与日期（现有唯一约束是全局 (ref_type, ref_id, kind)），
所以 grant 的 ref_id 用 ``"{user_id}:{day}"``——只用日期会导致全站只有一个人能领到。
"""

import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import exists, func, insert, literal, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import free_policy
from .config import settings
from .ledger import ensure_write_transaction
from .models import Ledger, User

TZ = ZoneInfo("Asia/Shanghai")
DEFAULT_DAILY_GRANT = 40
#: 免费窗口开始的小时（本地时间）。运行时以 ``free_grant_policy.grant_hour`` 为准，
#: 这个常量只是 config 缺省值（后台没配过时的默认）。
GRANT_HOUR = free_policy.DEFAULT_GRANT_HOUR
WALLET_PAID = "paid"
WALLET_FREE = "free"

FREE_GRANT_KIND = "free_grant"
FREE_CONSUME_KIND = "free_consume"
FREE_REFUND_KIND = "free_refund"
FREE_INCOME_KIND = "free_income"
#: 后台人工加减（测试/补偿）。**不**计入"消耗"口径，也绝不进付费钱包。
#: 长度必须 ≤16（ledgers.kind 是 String(16)）：所以是 free_adjust 而不是 free_manual_adjust。
FREE_ADJUST_KIND = "free_adjust"
#: 人工调整流水的 ref_type（ref_id 每次一条新 uuid，靠唯一键防重复提交）
MANUAL_ADJUST_REF = "manual_adjust"

#: 免费额度耗尽后改用付费钱包的倍率：原免费单价的 0.5 倍（50%）
FREE_FALLBACK_DIVISOR = 2


def free_fallback_cost(free_rate: int) -> int:
    """免费额度耗尽后改用付费钱包的单价：原免费单价的 0.5 倍。

    积分是整数，0.5 倍遇到奇数只能向上取整（1→1、2→1、3→2、4→2），
    并且最少 1 分——绝不出现"0 分白用"。
    """
    rate = max(1, int(free_rate or 1))
    return max(1, (rate + FREE_FALLBACK_DIVISOR - 1) // FREE_FALLBACK_DIVISOR)


class InsufficientFreeCredits(Exception):
    def __init__(self, required: int, balance: int):
        super().__init__(f"免费积分不足：需要 {required}，当前 {balance}")
        self.required = required
        self.balance = balance


class NegativeFreeBalance(Exception):
    """人工调整会把当日免费桶调成负数：直接拒绝，不写流水。"""

    def __init__(self, amount: int, balance: int):
        super().__init__(f"调整 {amount} 后余额为 {balance + amount}，免费积分不能为负")
        self.amount = amount
        self.balance = balance


class FreeQuotaUnavailable(Exception):
    """窗口未开或当日额度已过期：免费通道当前不可用。"""

    def __init__(self, day: date, reason: str = "before_grant"):
        # 小时跟着策略走：后台把发放时间改成 05:00 之后，这里不能再对用户说 07:00
        super().__init__(f"免费额度当前不可用（每天 {grant_hour():02d}:00 发放）")
        self.day = day
        self.reason = reason


def free_grant_policy() -> dict:
    """当前生效的免费额度策略（后台可改，见 ``app.free_policy``）。"""
    return free_policy.current()


def free_channel_enabled() -> bool:
    """免费通道总开关。关掉后 ``active_day`` 恒为 None、也不发额度。"""
    return bool(free_grant_policy()["enabled"])


def daily_grant() -> int:
    """每日发放额度：app_settings 覆盖 > ``settings.free_daily_grant``。"""
    return int(free_grant_policy()["daily_grant"])


def grant_hour() -> int:
    """免费窗口开始的小时（本地时间）：app_settings 覆盖 > ``GRANT_HOUR``。"""
    return int(free_grant_policy()["grant_hour"])


def local_now(now: datetime | None = None) -> datetime:
    moment = now or datetime.now(tz=TZ)
    return moment.astimezone(TZ)


def active_day(now: datetime | None = None) -> date | None:
    """当前可用的免费桶日期；窗口未开（或免费通道关闭）时返回 None。"""
    if not free_channel_enabled():
        return None
    moment = local_now(now)
    return moment.date() if moment.hour >= grant_hour() else None


def window_for(day: date) -> tuple[datetime, datetime]:
    """某个桶的发放时刻与失效时刻（本地时间，带时区）。"""
    grant_at = datetime(day.year, day.month, day.day, grant_hour(), tzinfo=TZ)
    expires_at = datetime(day.year, day.month, day.day, tzinfo=TZ) + timedelta(days=1)
    return grant_at, expires_at


def _iso(value: datetime) -> str:
    return value.isoformat()


def materialize_today(session: Session, user_id: uuid.UUID, now: datetime | None = None) -> date | None:
    """物化当日免费发放（07:00 之后、每个用户每天一条），返回当前桶日期。

    只做发放，不提交：调用方自己决定何时提交（/api/me 在组装完视图后显式 commit），
    这样绝不会把调用方正在进行的事务一起提交掉。
    """
    free_policy.maybe_refresh(session)
    day = active_day(now)
    if day is None:
        return None
    ensure_write_transaction(session)
    ensure_daily_grant(session, user_id, day)
    return day


def free_summary(session: Session, user_id: uuid.UUID, now: datetime | None = None) -> dict:
    """免费钱包当前状态（/api/me 与客户端展示用）。"""
    free_policy.maybe_refresh(session)
    moment = local_now(now)
    day = active_day(moment)
    grant = daily_grant()
    today = moment.date()
    grant_at, expires_at = window_for(today)
    if day is None:
        return {
            "balance": 0,
            "daily_grant": grant,
            "day": today.isoformat(),
            "timezone": "Asia/Shanghai",
            "window_open": False,
            "grant_at": _iso(grant_at),
            "expires_at": _iso(expires_at),
        }
    materialize_today(session, user_id, moment)
    return {
        "balance": free_balance(session, user_id, day),
        "daily_grant": grant,
        "day": day.isoformat(),
        "timezone": "Asia/Shanghai",
        "window_open": True,
        "grant_at": _iso(grant_at),
        "expires_at": _iso(expires_at),
    }


def free_balance(session: Session, user_id: uuid.UUID, day: date | None) -> int:
    """某个日期桶里的免费余额（含发放与消费；过期桶不参与）。"""
    if day is None:
        return 0
    total = session.scalar(
        select(func.coalesce(func.sum(Ledger.amount), 0)).where(
            Ledger.user_id == user_id,
            Ledger.wallet == WALLET_FREE,
            Ledger.bucket == day.isoformat(),
        )
    )
    return int(total or 0)


def _lock_user(session: Session, user_id: uuid.UUID) -> None:
    """PG：锁用户行，让同一用户的免费额度检查/扣减串行；SQLite 由短写事务保证。"""
    if session.bind is not None and session.bind.dialect.name != "sqlite":
        session.execute(select(User.id).where(User.id == user_id).with_for_update())


def grant_ref(user_id: uuid.UUID, day: date) -> str:
    """当日发放流水行的 ref_id（唯一键的一部分，必须带用户 ID）。"""
    return f"{user_id}:{day.isoformat()}"


#: 旧名保留：模块内与早期测试都按私有名引用过
_grant_ref = grant_ref


def has_daily_grant(session: Session, user_id: uuid.UUID, day: date) -> bool:
    """该用户在这一天的发放行是否已经存在（后台"人工发放"用它区分实发/跳过）。"""
    return bool(
        session.scalar(
            select(Ledger.id).where(
                Ledger.ref_type == "free_grant",
                Ledger.ref_id == grant_ref(user_id, day),
                Ledger.kind == FREE_GRANT_KIND,
            )
        )
    )


def granted_refs(session: Session, user_ids: list[uuid.UUID], day: date) -> set[str]:
    """批量版的 ``has_daily_grant``：一次查询拿回"已经发过"的 ref_id 集合。

    后台"给全体发放一轮"要按 ≤500 一批统计实发/跳过，逐人查会打出几千条 SQL。
    """
    if not user_ids:
        return set()
    refs = [grant_ref(uid, day) for uid in user_ids]
    rows = session.scalars(
        select(Ledger.ref_id).where(
            Ledger.ref_type == "free_grant",
            Ledger.kind == FREE_GRANT_KIND,
            Ledger.ref_id.in_(refs),
        )
    )
    return set(rows)


def ensure_daily_grant(session: Session, user_id: uuid.UUID, day: date) -> int:
    """幂等发放当日免费额度，返回发放后的桶余额。

    单条 ``INSERT ... SELECT ... WHERE NOT EXISTS``：跨连接/跨进程只有一个能插入，
    重复调用不会多发。唯一键包含用户 ID 与日期。
    """
    grant = daily_grant() if free_channel_enabled() else 0
    if grant <= 0:
        return free_balance(session, user_id, day)
    ref = grant_ref(user_id, day)
    balance_after = free_balance(session, user_id, day) + grant
    values = {
        "user_id": user_id,
        "kind": FREE_GRANT_KIND,
        "amount": grant,
        "balance_after": balance_after,
        "ref_type": "free_grant",
        "ref_id": ref,
        "wallet": WALLET_FREE,
        "bucket": day.isoformat(),
        "note": "每日免费额度",
    }
    table = Ledger.__table__
    columns = list(values)
    selection = select(
        *[literal(values[name], type_=table.c[name].type) for name in columns]
    ).where(
        ~exists().where(
            (Ledger.ref_type == "free_grant") & (Ledger.ref_id == ref) & (Ledger.kind == FREE_GRANT_KIND)
        )
    )
    ensure_write_transaction(session)
    _lock_user(session, user_id)
    try:
        with session.begin_nested():
            session.execute(insert(Ledger).from_select(columns, selection))
            session.flush()
    except IntegrityError:
        # 并发发放：另一个事务已经写过。只回滚保存点，绝不动调用方的事务。
        pass
    return free_balance(session, user_id, day)


def charge_free(
    session: Session, user_id: uuid.UUID, amount: int, ref_type: str, ref_id: str,
    day: date | None = None, note: str | None = None,
) -> Ledger:
    """从免费钱包扣分（不能透支）。在短写事务里重算桶余额后再扣。"""
    if amount <= 0:
        raise ValueError("amount must be positive")
    free_policy.maybe_refresh(session)
    moment = local_now()
    active = active_day(moment)
    if active is None:
        raise FreeQuotaUnavailable(moment.date(), "before_grant")
    if day is not None and day != active:
        # 任何非"当前可用桶"的日期都拒绝：过期桶不能再用，也不能提前用新桶
        raise FreeQuotaUnavailable(moment.date(), "not_current_bucket")
    day = active

    ensure_write_transaction(session)
    _lock_user(session, user_id)
    existing = session.scalar(
        select(Ledger).where(
            Ledger.user_id == user_id, Ledger.ref_type == ref_type,
            Ledger.ref_id == ref_id, Ledger.kind == FREE_CONSUME_KIND,
        )
    )
    if existing is not None:
        return existing
    ensure_daily_grant(session, user_id, day)
    balance = free_balance(session, user_id, day)
    if balance < amount:
        raise InsufficientFreeCredits(amount, balance)
    try:
        with session.begin_nested():
            entry = Ledger(
                user_id=user_id,
                kind=FREE_CONSUME_KIND,
                amount=-amount,
                balance_after=balance - amount,
                ref_type=ref_type,
                ref_id=ref_id,
                wallet=WALLET_FREE,
                bucket=day.isoformat(),
                note=note,
            )
            session.add(entry)
            session.flush()
    except IntegrityError:
        existing = session.scalar(
            select(Ledger).where(
                Ledger.user_id == user_id, Ledger.ref_type == ref_type,
                Ledger.ref_id == ref_id, Ledger.kind == FREE_CONSUME_KIND,
            )
        )
        if existing is None:
            raise
        return existing
    return entry


def refund_free(
    session: Session, user_id: uuid.UUID, amount: int, ref_type: str, ref_id: str,
    bucket: str | None,
) -> Ledger:
    """失败退款：只回到原来的免费桶，绝不增加新日期的可用额度。"""
    if amount <= 0:
        raise ValueError("amount must be positive")
    ensure_write_transaction(session)
    _lock_user(session, user_id)
    existing = session.scalar(
        select(Ledger).where(
            Ledger.user_id == user_id, Ledger.ref_type == ref_type,
            Ledger.ref_id == ref_id, Ledger.kind == FREE_REFUND_KIND,
        )
    )
    if existing is not None:
        return existing
    try:
        with session.begin_nested():
            entry = Ledger(
                user_id=user_id,
                kind=FREE_REFUND_KIND,
                amount=amount,
                balance_after=free_balance(session, user_id, _parse_bucket(bucket)) + amount,
                ref_type=ref_type,
                ref_id=ref_id,
                wallet=WALLET_FREE,
                bucket=bucket,
                note="免费任务退款（原日期桶）",
            )
            session.add(entry)
            session.flush()
    except IntegrityError:
        existing = session.scalar(
            select(Ledger).where(
                Ledger.user_id == user_id, Ledger.ref_type == ref_type,
                Ledger.ref_id == ref_id, Ledger.kind == FREE_REFUND_KIND,
            )
        )
        if existing is None:
            raise
        return existing
    return entry


def credit_free(
    session: Session, user_id: uuid.UUID, amount: int, ref_type: str, ref_id: str,
    note: str | None = None,
) -> Ledger:
    """免费积分收入：+amount 进**当日免费桶**（午夜失效），幂等。

    与 ``charge_free`` 对称，但只加不减。用于社区角色兑换时给分享者的免费积分
    收入——它是别人转来的，叠加在当日发放额度之上，次日随桶一起清零，不累计。
    """
    if amount <= 0:
        raise ValueError("amount must be positive")
    free_policy.maybe_refresh(session)
    moment = local_now()
    day = active_day(moment)
    if day is None:
        raise FreeQuotaUnavailable(moment.date(), "before_grant")

    ensure_write_transaction(session)
    _lock_user(session, user_id)
    existing = session.scalar(
        select(Ledger).where(
            Ledger.user_id == user_id, Ledger.ref_type == ref_type,
            Ledger.ref_id == ref_id, Ledger.kind == FREE_INCOME_KIND,
        )
    )
    if existing is not None:
        return existing
    ensure_daily_grant(session, user_id, day)
    balance = free_balance(session, user_id, day)
    try:
        with session.begin_nested():
            entry = Ledger(
                user_id=user_id,
                kind=FREE_INCOME_KIND,
                amount=amount,
                balance_after=balance + amount,
                ref_type=ref_type,
                ref_id=ref_id,
                wallet=WALLET_FREE,
                bucket=day.isoformat(),
                note=note,
            )
            session.add(entry)
            session.flush()
    except IntegrityError:
        existing = session.scalar(
            select(Ledger).where(
                Ledger.user_id == user_id, Ledger.ref_type == ref_type,
                Ledger.ref_id == ref_id, Ledger.kind == FREE_INCOME_KIND,
            )
        )
        if existing is None:
            raise
        return existing
    return entry


def adjust_free_manual(
    session: Session,
    user_id: uuid.UUID,
    amount: int,
    note: str,
    operator_id: uuid.UUID | None = None,
    now: datetime | None = None,
) -> Ledger:
    """后台人工加减**当日免费额度**（运营测试 / 补偿用）。

    三条不变量，任何一条破了就抛异常、不写流水：

    1. 只落在"当前可用桶"：窗口未开或免费通道关闭 → ``FreeQuotaUnavailable``；
    2. 余额不允许被调成负数 → ``NegativeFreeBalance``（免费积分不能透支、不能抵债）；
    3. **绝不碰付费钱包**：流水 ``wallet='free'``、``bucket=当日``，不写 ``users.credits``。

    与 ``ensure_daily_grant`` 不同，这里是**不幂等**的：每次调用一条新 uuid 作为
    ``ref_id``，运营点两次就是两笔调整（这是人的明确意图，不该被去重吞掉）。
    """
    if amount == 0:
        raise ValueError("amount must not be zero")
    if abs(amount) > free_policy.MAX_ADJUST:
        raise ValueError(f"单次调整绝对值不能超过 {free_policy.MAX_ADJUST}")
    free_policy.maybe_refresh(session)
    moment = local_now(now)
    day = active_day(moment)
    if day is None:
        raise FreeQuotaUnavailable(moment.date(), "before_grant")

    ensure_write_transaction(session)
    _lock_user(session, user_id)
    # 先把当日额度物化，否则"余额"会把还没发的 40 漏掉，运营看到的数就不对
    ensure_daily_grant(session, user_id, day)
    balance = free_balance(session, user_id, day)
    after = balance + amount
    if after < 0:
        raise NegativeFreeBalance(amount, balance)
    entry = Ledger(
        user_id=user_id,
        kind=FREE_ADJUST_KIND,
        amount=amount,
        balance_after=after,
        ref_type=MANUAL_ADJUST_REF,
        ref_id=uuid.uuid4().hex,
        wallet=WALLET_FREE,
        bucket=day.isoformat(),
        note=note,
        operator_id=operator_id,
    )
    session.add(entry)
    session.flush()
    return entry


def _parse_bucket(bucket: str | None) -> date | None:
    if not bucket:
        return None
    try:
        return date.fromisoformat(bucket)
    except ValueError:
        return None


def user_free_credits(session: Session, user_id: uuid.UUID) -> int:
    """当前可用免费余额（窗口未开时为 0）。"""
    free_policy.maybe_refresh(session)
    return free_balance(session, user_id, active_day())


def paid_balance(session: Session, user_id: uuid.UUID) -> int:
    value = session.scalar(select(User.credits).where(User.id == user_id))
    return int(value or 0)
