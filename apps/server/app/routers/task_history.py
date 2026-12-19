"""用户任务中心：本人历史列表。

``GET /api/tasks``（只读、只查本人、游标分页）。

与旧端点 ``GET /api/tasks/{task_id}`` 的关系：**故意分开**。旧端点为了运营排查
允许 ``role == "admin"`` 读任意用户的任务；那是它自己的例外，新列表一律
``Task.user_id == 当前用户``，也不接受任何指定用户/全站的参数。把两者合并会
让"管理员能看全站"不知不觉变成"任务中心能看全站"。

错误只在本路由做 400 映射（``invalid_limit`` / ``invalid_status`` /
``invalid_cursor``），文案不含原始输入；不改全局异常处理器，也不影响旧端点。
"""

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..db import get_session
from ..deps import get_current_user
from ..models import User
from ..task_history import (
    DEFAULT_LIMIT,
    TaskHistoryParamError,
    build_history_page,
    parse_query,
)
from ..task_history_schemas import TaskHistoryPage

router = APIRouter(prefix="/api", tags=["tasks"])


@router.get("/tasks", response_model=TaskHistoryPage)
def list_task_history(
    limit: int = DEFAULT_LIMIT,
    status: str | None = None,
    cursor: str | None = None,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> TaskHistoryPage:
    """当前用户自己的任务历史（所有角色一视同仁）。

    - ``limit`` 默认 20，范围 1–100（越界 400）；
    - ``status`` 省略或 pending/running/succeeded/failed；
    - ``cursor`` 上一页响应里的 ``next_cursor``，严格校验（非法 400）。
    """
    try:
        parsed_limit, parsed_status, parsed_cursor = parse_query(limit, status, cursor)
    except TaskHistoryParamError as exc:
        raise HTTPException(
            status_code=400, detail={"code": exc.code, "message": exc.message}
        ) from exc
    return build_history_page(session, user, parsed_limit, parsed_status, parsed_cursor)
