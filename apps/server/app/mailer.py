"""SMTP 邮件发送 + 发件邮箱轮番选择。

验证码邮件由这里发；发件邮箱（``Mailbox``）在管理面板配置多个，发送时选
``enabled`` 且 ``last_used_at`` 最久未用（从未用的优先），成功后回写时间。
只依赖标准库 ``smtplib`` + ``email``。
"""

import logging
import smtplib
from email.message import EmailMessage

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Mailbox

log = logging.getLogger("huabu.mailer")

_SMTP_TIMEOUT = 15


def pick_mailbox(session: Session) -> Mailbox | None:
    """轮番选择：启用的邮箱里挑最久未用的；从未用过的排最前。"""
    stmt = (
        select(Mailbox)
        .where(Mailbox.enabled.is_(True))
        .order_by(Mailbox.last_used_at.asc().nullsfirst())
        .limit(1)
    )
    return session.scalar(stmt)


def _from_header(mailbox: Mailbox) -> str:
    if mailbox.from_name:
        return f"{mailbox.from_name} <{mailbox.from_email}>"
    return mailbox.from_email


def _smtp_send(mailbox: Mailbox, to_email: str, subject: str, html: str, text: str) -> None:
    """真正走 SMTP 发一封邮件；失败抛异常（由调用方决定怎么翻译成响应）。"""
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = _from_header(mailbox)
    msg["To"] = to_email
    msg.set_content(text)
    msg.add_alternative(html, subtype="html")

    if mailbox.smtp_port == 465:
        # 465 = 隐式 TLS（SMTPS）：整条连接加密，不需要也不应该再 STARTTLS
        server = smtplib.SMTP_SSL(mailbox.smtp_host, mailbox.smtp_port, timeout=_SMTP_TIMEOUT)
    elif mailbox.use_tls:
        server = smtplib.SMTP(mailbox.smtp_host, mailbox.smtp_port, timeout=_SMTP_TIMEOUT)
        server.starttls()
    else:
        server = smtplib.SMTP(mailbox.smtp_host, mailbox.smtp_port, timeout=_SMTP_TIMEOUT)
    try:
        server.login(mailbox.smtp_username, mailbox.smtp_password)
        server.send_message(msg)
    finally:
        try:
            server.quit()
        except Exception:  # noqa: BLE001 - quit 失败不影响"已发送"结果
            pass


def send_verification_email(mailbox: Mailbox, to_email: str, code: str) -> None:
    subject = "【画布 huabu】邮箱验证码"
    text = f"你的验证码是：{code}（10 分钟内有效）。如非本人操作请忽略。"
    html = (
        f"<div style='font-family:sans-serif'>"
        f"<p>你的验证码是：</p>"
        f"<p style='font-size:28px;font-weight:bold;letter-spacing:4px'>{code}</p>"
        f"<p style='color:#888'>10 分钟内有效，如非本人操作请忽略。</p>"
        f"</div>"
    )
    _smtp_send(mailbox, to_email, subject, html, text)


def send_test_email(mailbox: Mailbox) -> None:
    """测试发送：用该邮箱给自己发一封测试邮件，失败抛异常。"""
    subject = "【画布 huabu】发件邮箱测试"
    html = "<p>这是一封测试邮件。如果你收到它，说明这个发件邮箱配置可用。</p>"
    _smtp_send(mailbox, mailbox.from_email, subject, html, html)


def send_bind_email_code(mailbox: Mailbox, to_email: str, code: str) -> None:
    """R79 换绑邮箱验证码。与注册码分开成函，文案点明"换绑"防钓鱼困惑。"""
    subject = "【画布 huabu】换绑邮箱验证码"
    text = f"你正在更换账号绑定邮箱，验证码是：{code}（10 分钟内有效）。如非本人操作，请立即检查账号安全。"
    html = (
        f"<div style='font-family:sans-serif'>"
        f"<p>你正在更换账号绑定邮箱，验证码是：</p>"
        f"<p style='font-size:28px;font-weight:bold;letter-spacing:4px'>{code}</p>"
        f"<p style='color:#888'>10 分钟内有效。如非本人操作，请立即检查账号安全。</p>"
        f"</div>"
    )
    _smtp_send(mailbox, to_email, subject, html, text)
