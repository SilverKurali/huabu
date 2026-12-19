"""系统设置：键值对存储，管理后台可改，客户端读取。

用于白标配置、功能开关、新手引导内容——都不需要改代码或重启服务。
"""

import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import AppSetting

# 默认值：数据库里没有对应 key 时返回这些
DEFAULTS: dict[str, Any] = {
    # 功能开关
    "feature_video": False,
    "feature_recharge": True,
    # 客户端提示
    "client_notice": "",
    # 桌面端增量更新源（空串 = 使用客户端默认源）
    "desktop_update_url": "",
}


def get_setting(session: Session, key: str, default: Any = None) -> Any:
    row = session.scalar(select(AppSetting).where(AppSetting.key == key))
    if row is None:
        return DEFAULTS.get(key, default)
    try:
        return json.loads(row.value)
    except (ValueError, TypeError):
        return row.value


def set_setting(session: Session, key: str, value: Any) -> None:
    row = session.scalar(select(AppSetting).where(AppSetting.key == key))
    payload = json.dumps(value, ensure_ascii=False)
    if row is None:
        session.add(AppSetting(key=key, value=payload))
    else:
        row.value = payload
    session.commit()


def all_settings(session: Session) -> dict[str, Any]:
    out = dict(DEFAULTS)
    for row in session.scalars(select(AppSetting)):
        try:
            out[row.key] = json.loads(row.value)
        except (ValueError, TypeError):
            out[row.key] = row.value
    return out
