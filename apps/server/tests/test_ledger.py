import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.ledger import InsufficientCredits, adjust, consume, refund
from app.models import Base, Ledger, User


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    S = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with S() as s:
        yield s


@pytest.fixture()
def user(session):
    u = User(account="u1", password_hash="x", credits=100)
    session.add(u)
    session.commit()
    return u


def test_consume_deducts_and_writes_ledger(session, user):
    entry = consume(session, user, 15, "task", "t1")
    session.commit()
    assert user.credits == 85
    assert entry.amount == -15
    assert entry.balance_after == 85
    assert entry.kind == "consume"


def test_consume_insufficient_raises(session, user):
    with pytest.raises(InsufficientCredits):
        consume(session, user, 500, "task", "t2")
    assert user.credits == 100


def test_consume_is_idempotent_per_ref(session, user):
    consume(session, user, 15, "task", "t3")
    consume(session, user, 15, "task", "t3")
    session.commit()
    assert user.credits == 85
    assert len(session.query(Ledger).all()) == 1


def test_refund_restores_and_is_idempotent(session, user):
    consume(session, user, 15, "task", "t4")
    refund(session, user, 15, "task", "t4")
    refund(session, user, 15, "task", "t4")
    session.commit()
    assert user.credits == 100
    kinds = [e.kind for e in session.query(Ledger).order_by(Ledger.created_at).all()]
    assert kinds == ["consume", "refund"]


def test_adjust_negative_rejected_when_balance_would_go_negative(session, user):
    with pytest.raises(InsufficientCredits):
        adjust(session, user, -500, "manual", "m1")
    assert user.credits == 100


def test_adjust_positive(session, user):
    adjust(session, user, 1000, "recharge", "r1")
    session.commit()
    assert user.credits == 1100
