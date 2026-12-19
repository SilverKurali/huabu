"""发件邮箱管理（R73）。全部接口要求 role=admin。

邮箱用于给注册用户发验证码；可配置多个，`mailer.pick_mailbox` 轮番使用。
`GET` 不回显 SMTP 密码；更新时密码传 None 表示不修改。
"""

import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import mailer
from ..db import get_session
from ..models import Mailbox
from ..schemas import MailboxIn, MailboxListOut, MailboxOut, MailboxUpdateIn
from .admin import require_admin

log = logging.getLogger("huabu.admin_mailbox")

router = APIRouter(prefix="/api/admin", tags=["admin-mailbox"])


def _get_mailbox(session: Session, mailbox_id: uuid.UUID) -> Mailbox:
    mailbox = session.get(Mailbox, mailbox_id)
    if mailbox is None:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "发件邮箱不存在"})
    return mailbox


@router.get("/mailboxes", response_model=MailboxListOut)
def list_mailboxes(
    session: Session = Depends(get_session),
    _admin=Depends(require_admin),
) -> MailboxListOut:
    total = session.scalar(select(func.count()).select_from(Mailbox)) or 0
    items = session.scalars(select(Mailbox).order_by(Mailbox.created_at.desc())).all()
    return MailboxListOut(items=[MailboxOut.model_validate(m) for m in items], total=total)


@router.post("/mailboxes", response_model=MailboxOut, status_code=201)
def create_mailbox(
    body: MailboxIn,
    session: Session = Depends(get_session),
    _admin=Depends(require_admin),
) -> MailboxOut:
    mailbox = Mailbox(
        name=body.name,
        smtp_host=body.smtp_host,
        smtp_port=body.smtp_port,
        smtp_username=body.smtp_username,
        smtp_password=body.smtp_password,
        from_email=body.from_email,
        from_name=body.from_name,
        use_tls=body.use_tls,
        enabled=body.enabled,
    )
    session.add(mailbox)
    session.commit()
    session.refresh(mailbox)
    return MailboxOut.model_validate(mailbox)


@router.put("/mailboxes/{mailbox_id}", response_model=MailboxOut)
def update_mailbox(
    mailbox_id: uuid.UUID,
    body: MailboxUpdateIn,
    session: Session = Depends(get_session),
    _admin=Depends(require_admin),
) -> MailboxOut:
    mailbox = _get_mailbox(session, mailbox_id)
    mailbox.name = body.name
    mailbox.smtp_host = body.smtp_host
    mailbox.smtp_port = body.smtp_port
    mailbox.smtp_username = body.smtp_username
    mailbox.from_email = body.from_email
    mailbox.from_name = body.from_name
    mailbox.use_tls = body.use_tls
    mailbox.enabled = body.enabled
    if body.smtp_password:  # 不传（None/空）＝保持原密码
        mailbox.smtp_password = body.smtp_password
    session.commit()
    session.refresh(mailbox)
    return MailboxOut.model_validate(mailbox)


@router.delete("/mailboxes/{mailbox_id}", status_code=204)
def delete_mailbox(
    mailbox_id: uuid.UUID,
    session: Session = Depends(get_session),
    _admin=Depends(require_admin),
) -> None:
    mailbox = _get_mailbox(session, mailbox_id)
    session.delete(mailbox)
    session.commit()


@router.post("/mailboxes/{mailbox_id}/test")
def test_mailbox(
    mailbox_id: uuid.UUID,
    session: Session = Depends(get_session),
    _admin=Depends(require_admin),
) -> dict:
    """用该邮箱给自己发一封测试邮件；失败把 SMTP 错误详情返回给管理员排障。"""
    mailbox = _get_mailbox(session, mailbox_id)
    try:
        mailer.send_test_email(mailbox)
    except Exception as exc:  # noqa: BLE001 - 测试场景需要把原因返回给管理员
        log.exception("测试发件邮箱失败：%s", mailbox.name)
        raise HTTPException(
            status_code=502,
            detail={"code": "send_failed", "message": f"发送失败：{exc}"},
        )
    return {"ok": True}
