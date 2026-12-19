"""客户端配置：无需登录即可读取的部分（白标、功能开关、引导开关）。"""

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..db import get_session
from ..settings_store import all_settings


router = APIRouter(prefix="/api", tags=["app-config"])


@router.get("/app-config")
def public_config(session: Session = Depends(get_session)) -> dict:
    """客户端启动时读取：功能开关、公告、桌面端增量更新源。不含敏感信息。"""
    s = all_settings(session)
    return {
        "feature_video": bool(s.get("feature_video", False)),
        "feature_recharge": bool(s.get("feature_recharge", True)),
        "client_notice": s.get("client_notice", ""),
        "desktop_update_url": str(s.get("desktop_update_url", "") or ""),
    }
