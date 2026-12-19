"""模型查询：对外用 uid，兼容旧的 model_id 字符串。"""

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Model


def resolve_model(session: Session, ref: str) -> Model | None:
    """按 uid 查（新协议），找不到再按 model_id 查第一个启用的（兼容旧客户端）。"""
    if not ref:
        return None
    try:
        uid = uuid.UUID(str(ref))
    except (ValueError, TypeError):
        uid = None
    if uid is not None:
        row = session.get(Model, uid)
        if row is not None:
            return row
    return session.scalar(
        select(Model).where(Model.id == ref, Model.enabled.is_(True)).limit(1)
    )
