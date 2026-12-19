"""Key 池：一个供应商下的多条 Key，按最久未用优先挑选，失败进冷却。"""

import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from .models import Provider, ProviderKey

COOLDOWN_SECONDS = 90


def _now() -> datetime:
    return datetime.now(timezone.utc)


def ensure_default_key(session: Session, provider: Provider) -> None:
    """老数据兼容：主表里的 key 若还没进池，就补成一条名为「默认」的 Key。"""
    if not provider.api_key:
        return
    exists = session.scalar(
        select(ProviderKey).where(
            ProviderKey.provider_id == provider.id, ProviderKey.api_key == provider.api_key
        )
    )
    if exists is None:
        session.add(ProviderKey(provider_id=provider.id, name="默认", api_key=provider.api_key))
        session.commit()


def pick_key(session: Session, provider: Provider) -> str:
    """选一条可用 Key；没有 Key 记录时回退到供应商主表的 key。"""
    ensure_default_key(session, provider)
    now = _now()
    rows = list(
        session.scalars(
            select(ProviderKey)
            .where(
                ProviderKey.provider_id == provider.id,
                ProviderKey.enabled.is_(True),
                or_(ProviderKey.cooldown_until.is_(None), ProviderKey.cooldown_until < now),
            )
            .order_by(ProviderKey.last_used_at.asc().nulls_first())
        )
    )
    if not rows:
        return provider.api_key
    chosen = rows[0]
    chosen.last_used_at = now
    session.commit()
    return chosen.api_key


def mark_failure(session: Session, provider: Provider, api_key: str) -> None:
    row = session.scalar(
        select(ProviderKey).where(
            ProviderKey.provider_id == provider.id, ProviderKey.api_key == api_key
        )
    )
    if row is None:
        return
    row.fail_count += 1
    row.cooldown_until = _now() + timedelta(seconds=COOLDOWN_SECONDS)
    session.commit()


def mark_success(session: Session, provider: Provider, api_key: str) -> None:
    row = session.scalar(
        select(ProviderKey).where(
            ProviderKey.provider_id == provider.id, ProviderKey.api_key == api_key
        )
    )
    if row is None:
        return
    row.fail_count = 0
    row.cooldown_until = None
    session.commit()
