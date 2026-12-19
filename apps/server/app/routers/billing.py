"""用户端计费：套餐、收款方式、充值工单。

运营在管理后台配置套餐与收款码；用户在客户端看到套餐 → 转账 → 上传截图 → 工单进后台待办。
"""

import re
import uuid
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..models import RechargeRequest, User
from ..storage import save_asset
from .auth import get_current_user

router = APIRouter(prefix="/api/billing", tags=["billing"])

# ---------- 套餐与收款方式（运营可改，暂存内存级默认值，后续接 Setting 表）----------

DEFAULT_PLANS = [
    {"credits": 1000, "cny": 10, "label": "体验包", "bonus": 0},
    {"credits": 5000, "cny": 50, "label": "标准包", "bonus": 300},
    {"credits": 12000, "cny": 100, "label": "专业包", "bonus": 1200},
    {"credits": 40000, "cny": 300, "label": "团队包", "bonus": 6000},
]

DEFAULT_PAYMENT = {
    "methods": [
        {"type": "wechat", "label": "微信转账", "account": "请联系管理员获取收款码"},
        {"type": "alipay", "label": "支付宝", "account": "请联系管理员获取收款码"},
    ],
    "note": "转账后请上传截图，运营确认后积分到账（通常 5 分钟内）。",
}


class PlanOut(BaseModel):
    credits: int
    cny: int
    label: str
    bonus: int = 0


@router.get("/plans")
def get_plans(_: User = Depends(get_current_user)) -> dict:
    return {"plans": DEFAULT_PLANS, "payment": DEFAULT_PAYMENT}


# ---------- 上传转账截图 ----------

ALLOWED_IMAGE = {"image/png", "image/jpeg", "image/webp"}
MAX_BYTES = 5 * 1024 * 1024


@router.post("/upload-receipt", status_code=201)
async def upload_receipt(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
) -> dict:
    """上传转账截图，返回 storage key 供提交工单时引用。"""
    if file.content_type not in ALLOWED_IMAGE:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_type", "message": "只支持 PNG / JPEG / WebP 图片"},
        )
    data = await file.read()
    if len(data) > MAX_BYTES:
        raise HTTPException(
            status_code=400,
            detail={"code": "too_large", "message": f"图片不能超过 {MAX_BYTES // 1024 // 1024}MB"},
        )
    if not data:
        raise HTTPException(status_code=400, detail={"code": "empty", "message": "文件为空"})
    ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}[file.content_type]
    key, size = save_asset(data, f"receipt-{user.id.hex[:8]}.{ext}")
    return {"screenshot_key": key, "size": size}


# ---------- 提交充值工单 ----------


class RechargeSubmit(BaseModel):
    amount_cny: int = Field(gt=0, le=100000)
    credits: int = Field(gt=0, le=10000000)
    screenshot_key: str | None = None
    note: str | None = Field(default=None, max_length=200)


@router.post("/recharge", status_code=201)
def submit_recharge(
    body: RechargeSubmit,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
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


class RechargeItem(BaseModel):
    id: uuid.UUID
    amount_cny: int
    credits: int
    status: str
    reject_reason: str | None
    created_at: datetime
    handled_at: datetime | None


@router.get("/recharges", response_model=list[RechargeItem])
def my_recharges(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> list[RechargeItem]:
    rows = session.scalars(
        select(RechargeRequest)
        .where(RechargeRequest.user_id == user.id)
        .order_by(RechargeRequest.created_at.desc())
        .limit(50)
    )
    return [
        RechargeItem(
            id=r.id,
            amount_cny=r.amount_cny,
            credits=r.credits,
            status=r.status,
            reject_reason=r.reject_reason,
            created_at=r.created_at,
            handled_at=r.handled_at,
        )
        for r in rows
    ]


# ---------- 截图访问（管理后台预览用）----------

from fastapi.responses import FileResponse  # noqa: E402  (置于末尾避免顶部导入过长)

from ..storage import asset_path  # noqa: E402


# 截图 storage key 的形态：``<32 位 hex>.<上传时给的名字>.<扩展名>``，而上传时名字固定是
# ``receipt-<用户 id 前 8 位>``（见 ``upload_receipt``）。用它做两件事：
# ① 挡掉任何非本系统产出的 key（路径分隔符、".."、别的目录结构）；
# ② 在没有工单行可查的窗口（刚上传、还没提交）也能判出归属。
_RECEIPT_KEY_RE = re.compile(r"^[0-9a-f]{32}\.receipt-[0-9a-f]{8}\.(?:png|jpg|webp)$")


def _receipt_owner_marker(user: User) -> str:
    return f".receipt-{user.id.hex[:8]}."


@router.get("/receipt/{key}", include_in_schema=False)
def get_receipt(
    key: str,
    user: User = Depends(get_current_user),
) -> FileResponse:
    """按 storage key 取转账截图：**本人或管理员**。

    2026-11-30 修：原来只要登录就能读任意 key——实测 B 账号能 200 拿到 A 账号的
    转账截图（同一存储目录、key 可枚举得知）。转账截图里有收款方、金额、备注，
    属于用户隐私，必须按归属放行。
    """
    if not _RECEIPT_KEY_RE.match(key):
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "截图不存在"})

    if not (user.role == "admin" or _receipt_owner_marker(user) in key):
        # 与"不存在"同一个 404：不给出「key 存在但不属于你」这种存在性探针
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "截图不存在"})

    path = asset_path(key)
    if not path.is_file():
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "截图不存在"})
    return FileResponse(path)
