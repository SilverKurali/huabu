"""积分账本：预扣 + 失败退款，靠 (ref_type, ref_id, kind) 唯一约束保证幂等。

并发要点：余额绝不能"读到内存里再写回去"——两个会话各自缓存着同一个 User 对象时，
后写的会把先写的扣款覆盖掉（丢账/透支）。所以余额一律用**单条带条件的 UPDATE**
在数据库里改，改完再读回真实值写流水；流水插入放在 SAVEPOINT 里，
并发重复写同一 ref 时只回滚到保存点，不会把已扣的余额一起回滚或重复扣。

SQLite 上 SAVEPOINT 前必须先有真正的 BEGIN（否则 RELEASE 会把扣款提交掉），
这一步由 tx.ensure_write_transaction 就地补上：只影响账本这几条短事务，
不改全局事务语义，也不在模型调用期间持有写锁。
"""

import uuid

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import set_committed_value

from .models import Ledger, User
from .tx import ensure_write_transaction


class InsufficientCredits(Exception):
    def __init__(self, required: int, balance: int):
        super().__init__(f"积分不足：需要 {required}，当前 {balance}")
        self.required = required
        self.balance = balance


def _existing(session: Session, ref_type: str, ref_id: str, kind: str) -> Ledger | None:
    return session.scalar(
        select(Ledger).where(
            Ledger.ref_type == ref_type, Ledger.ref_id == ref_id, Ledger.kind == kind
        )
    )


def _balance(session: Session, user_id: uuid.UUID) -> int:
    value = session.scalar(select(User.credits).where(User.id == user_id))
    return 0 if value is None else value


def _sync(session: Session, user: User) -> int:
    """把库里的真实余额同步回调用方持有的（可能是陈旧的、甚至已脱管的）用户对象。"""
    balance = _balance(session, user.id)
    set_committed_value(user, "credits", balance)
    return balance


def _write_ledger(session: Session, entry: Ledger) -> None:
    session.add(entry)
    session.flush()


def consume(
    session: Session, user: User, amount: int, ref_type: str, ref_id: str
) -> Ledger:
    """预扣积分。余额不足抛 InsufficientCredits；同一 ref 重复调用返回已有流水。"""
    if amount <= 0:
        raise ValueError("amount must be positive")
    found = _existing(session, ref_type, ref_id, "consume")
    if found:
        _sync(session, user)  # 调用方可能拿着陈旧的余额，返回前先对齐
        return found

    # SQLite 上先确保有真实事务，否则 SAVEPOINT 的 RELEASE 会把扣款提交掉
    ensure_write_transaction(session)
    entry: Ledger
    settled: Ledger | None = None
    try:
        with session.begin_nested():
            changed = session.execute(
                update(User)
                .where(User.id == user.id, User.credits >= amount)
                .values(credits=User.credits - amount)
                .execution_options(synchronize_session=False)
            ).rowcount
            if changed != 1:
                # 没扣到钱有两种可能：余额真的不够，或者同一个 ref 已被并发调用扣过。
                # 后者是幂等成功，不能报"积分不足"（余额恰好等于金额时必然踩到这条）。
                settled = _existing(session, ref_type, ref_id, "consume")
                if settled is None:
                    raise InsufficientCredits(amount, _balance(session, user.id))
            else:
                entry = Ledger(
                    user_id=user.id,
                    kind="consume",
                    amount=-amount,
                    balance_after=_balance(session, user.id),
                    ref_type=ref_type,
                    ref_id=ref_id,
                )
                _write_ledger(session, entry)
    except InsufficientCredits:
        _sync(session, user)
        raise
    except IntegrityError:
        # 并发的同一 ref 已经写过流水：扣款已随保存点回滚，确认对方流水确实存在才算幂等成功
        existing = _existing(session, ref_type, ref_id, "consume")
        if existing is None:
            raise
        _sync(session, user)
        return existing

    _sync(session, user)
    return entry if settled is None else settled


def refund(session: Session, user: User, amount: int, ref_type: str, ref_id: str) -> Ledger:
    """失败退款。同一 ref 只会退一次。"""
    if amount <= 0:
        raise ValueError("amount must be positive")
    found = _existing(session, ref_type, ref_id, "refund")
    if found:
        _sync(session, user)
        return found

    # SQLite 上先确保有真实事务，否则 SAVEPOINT 的 RELEASE 会把扣款提交掉
    ensure_write_transaction(session)
    entry: Ledger
    try:
        with session.begin_nested():
            changed = session.execute(
                update(User)
                .where(User.id == user.id)
                .values(credits=User.credits + amount)
                .execution_options(synchronize_session=False)
            ).rowcount
            if changed != 1:
                raise InsufficientCredits(-amount, _balance(session, user.id))
            entry = Ledger(
                user_id=user.id,
                kind="refund",
                amount=amount,
                balance_after=_balance(session, user.id),
                ref_type=ref_type,
                ref_id=ref_id,
            )
            _write_ledger(session, entry)
    except IntegrityError:
        # 并发的重复退款：保存点已经回滚了这次加钱，只在对方流水确实存在时算成功
        existing = _existing(session, ref_type, ref_id, "refund")
        if existing is None:
            raise
        _sync(session, user)
        return existing

    _sync(session, user)
    return entry


def charge_task_supplement(
    session: Session, user: User, amount: int, ref_type: str, ref_id: str
) -> Ledger:
    """任务补扣专用原语：允许把余额扣成负数（欠款）。

    只有 settlement 的"实际用量高于预扣"能走这里；通用 ``consume`` 与后台
    ``adjust`` 的负数分支都不许透支，HTTP 参数也无法切换到这里。
    仍然：单条原子 UPDATE、SAVEPOINT、按 (ref_type, ref_id, kind) 幂等。
    """
    if amount <= 0:
        raise ValueError("amount must be positive")
    found = _existing(session, ref_type, ref_id, "adjust")
    if found:
        _sync(session, user)
        return found

    ensure_write_transaction(session)
    entry: Ledger
    try:
        with session.begin_nested():
            changed = session.execute(
                update(User)
                .where(User.id == user.id)
                .values(credits=User.credits - amount)
                .execution_options(synchronize_session=False)
            ).rowcount
            if changed != 1:
                entry = _existing(session, ref_type, ref_id, "adjust")
                if entry is None:
                    raise InsufficientCredits(amount, _balance(session, user.id))
            else:
                entry = Ledger(
                    user_id=user.id,
                    kind="adjust",
                    amount=-amount,
                    balance_after=_balance(session, user.id),
                    ref_type=ref_type,
                    ref_id=ref_id,
                )
                _write_ledger(session, entry)
    except IntegrityError:
        existing = _existing(session, ref_type, ref_id, "adjust")
        if existing is None:
            raise
        _sync(session, user)
        return existing

    _sync(session, user)
    return entry


def adjust(
    session: Session,
    user: User,
    amount: int,
    ref_type: str,
    ref_id: str,
    operator_id: uuid.UUID | None = None,
) -> Ledger:
    """后台手动加减积分（可为负数）。"""
    if amount == 0:
        raise ValueError("amount must not be zero")
    found = _existing(session, ref_type, ref_id, "adjust")
    if found:
        _sync(session, user)
        return found

    # SQLite 上先确保有真实事务，否则 SAVEPOINT 的 RELEASE 会把扣款提交掉
    ensure_write_transaction(session)
    entry: Ledger
    settled: Ledger | None = None
    try:
        with session.begin_nested():
            statement = update(User).where(User.id == user.id)
            if amount < 0:
                # 通用调整不许把余额扣穿；欠款只允许由"任务补扣"产生
                statement = statement.where(User.credits + amount >= 0)
            changed = session.execute(
                statement.values(credits=User.credits + amount)
                .execution_options(synchronize_session=False)
            ).rowcount
            if changed != 1:
                # 负数调整没扣动：要么余额不够，要么同一个 ref 已经处理过（幂等）
                settled = _existing(session, ref_type, ref_id, "adjust")
                if settled is None:
                    raise InsufficientCredits(-amount, _balance(session, user.id))
            else:
                entry = Ledger(
                    user_id=user.id,
                    kind="adjust",
                    amount=amount,
                    balance_after=_balance(session, user.id),
                    ref_type=ref_type,
                    ref_id=ref_id,
                    operator_id=operator_id,
                )
                _write_ledger(session, entry)
    except InsufficientCredits:
        _sync(session, user)
        raise
    except IntegrityError:
        existing = _existing(session, ref_type, ref_id, "adjust")
        if existing is None:
            raise
        _sync(session, user)
        return existing

    _sync(session, user)
    return entry if settled is None else settled
