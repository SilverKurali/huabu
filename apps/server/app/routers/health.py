from fastapi import APIRouter

from ..build_info import current as current_build
from ..version import VERSION

router = APIRouter(tags=["health"])

# 顶层 version 是历史契约（探活脚本/编排只看它和 status），保持原样；
# build 是新增的构建身份，缺失信息一律 null，不用运行时 HEAD 冒充。
__all__ = ["VERSION", "router"]


@router.get("/api/health")
def health() -> dict[str, object]:
    return {"status": "ok", "version": VERSION, "build": current_build()}
