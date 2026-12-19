# R88 发件邮箱服务商模板 + SMTP 465 隐式 SSL

> 依赖：管理后台「发件邮箱」页（`apps/admin/src/pages/Mailbox.tsx`）、SMTP 发送（`apps/server/app/mailer.py`）。

## 目标

新建发件邮箱时不用再去各家文档里翻 SMTP 参数：提供常用服务商模板（QQ / 腾讯企业邮 /
163 / 126 / Outlook / Gmail / 阿里企业邮 / 新浪）+「自定义」，选中即自动填
服务器、端口、加密方式，并提示该服务商的密码规则（授权码 / 应用密码）。

## 语义决策

1. **服务商模板**（前端常量 `SMTP_PRESETS`）：
   - 端口 465 = 隐式 TLS（SMTPS）；端口 587 = STARTTLS。
   - QQ / 163 / 126 / 企业邮 / 阿里 / 新浪走 465；Outlook / Gmail 走 587。
   - 每个模板附一行提示：QQ/163 要「授权码」、Gmail 要「应用专用密码」、Outlook 需启用 SMTP AUTH。
   - 「自定义」只清空服务器，不动其它字段。
2. **发送层补 465 SSL**：`mailer._smtp_send` 按端口分流——
   `smtp_port == 465` → `smtplib.SMTP_SSL`（整条连接加密，不再 STARTTLS）；
   其它端口 → `smtplib.SMTP`，`use_tls=True` 时 `starttls()`。
   没有这条，模板填 465 会直接连不上（旧实现只做 STARTTLS）。
3. 不改 `Mailbox` 表结构、不加列：465 的 SSL 语义是 SMTP 的通用约定。

## 文件清单

- 改 `apps/server/app/mailer.py`（465 → SMTP_SSL）。
- 新 `apps/server/tests/test_mailer.py`（465 SSL / 587 STARTTLS / 25 明文 三条）。
- 改 `apps/admin/src/pages/Mailbox.tsx`（服务商模板下拉 + 提示）。

## 门禁

服务端 pytest + admin tsc/vitest + lint/build，全 exit 0。
