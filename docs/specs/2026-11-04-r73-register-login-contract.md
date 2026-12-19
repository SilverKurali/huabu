# R73 · 客户端注册登录系统（邮箱验证码 + 邮箱配置 + 人机验证）契约

> 把「自助注册」从"账号+密码"升级为"手机号 + 用户名 + 邮箱 + 邮箱验证码 + 人机验证"。
> 验证码邮件由 SMTP 发送；发件邮箱可在管理面板配置多个、轮番使用。

---

## 0. 语义决策

1. **用户名即登录账号**：沿用 `User.account`（现有唯一索引），注册字段里的「用户名」就写进 account。
2. **邮箱验证码**：6 位数字，10 分钟有效，一次性消费（校验即作废），同邮箱 60s 限流、每小时 10 封。
3. **人机验证**：SVG 图片验证码（4 字符，零依赖，纯字符串生成），5 分钟有效，一次性消费。
4. **发件邮箱轮番**：`enabled` 且 `last_used_at` 最久未用（从未用的优先），发送成功后回写 `last_used_at`。
5. **邮箱唯一**：注册时校验 email 未被占用（`User.email` 唯一索引）。
6. **发送验证码前先校验该邮箱未注册**（防止拿注册接口当"邮箱存活性探测"，也减少垃圾邮件）。
7. 注册流程：`GET captcha` → `POST send-email-code` → `POST register`（带验证码 + 人机验证码）。
8. 生产仍由 `PUBLIC_REGISTRATION_ENABLED` 总开关控制（默认 false）；关闭时 `send-email-code` 与 `register` 都 403。

---

## 1. 数据模型（`app/models.py`）

- `User` 加字段：`email: Mapped[str | None] = mapped_column(String(255), unique=True, index=True, nullable=True)`、
  `phone: Mapped[str | None] = mapped_column(String(32), nullable=True)`。
- 新表 `EmailCode`：`id(uuid)`、`email(String 255, index)`、`code(String 8)`、`purpose(String 16)`、
  `expires_at(DateTime tz)`、`used_at(DateTime tz, nullable)`、`created_at(DateTime tz)`。
- 新表 `Mailbox`：`id(uuid)`、`name(String 64)`、`smtp_host(String 128)`、`smtp_port(Integer, default 587)`、
  `smtp_username(String 128)`、`smtp_password(String 255)`、`from_email(String 255)`、`from_name(String 64, nullable)`、
  `use_tls(Boolean, default True)`、`enabled(Boolean, default True)`、`last_used_at(DateTime tz, nullable)`、`created_at`。

---

## 2. 后端契约（`app/routers/auth.py` 与新增 `app/mailer.py`、`app/captcha.py`、`app/routers/admin_mailbox.py`）

### `GET /api/auth/captcha`（公开）

- 返回 `{ captcha_id: str, svg: str, expires_in: 300 }`；`svg` 是 `data:image/svg+xml;base64,...` 可直接 `<img>`。
- 答案存进程内存（带过期清理），校验即作废。

### `POST /api/auth/send-email-code`（公开，限流）

- body `{ email: str }`。校验注册开关、邮箱格式、该邮箱未注册、限流。
- 选一个邮箱 → 生成 6 位码入库（`EmailCode`）→ SMTP 发送 → 返回 `{ ok: true, expires_in: 600 }`。
- 无可用邮箱 503 `mailbox_unavailable`；SMTP 失败 502 `send_failed`（不把具体 SMTP 错误透给用户）。

### `POST /api/auth/register`（公开，限流，改签名）

- body `{ account: str(3..64), email: str, phone: str, password: str(6..72), email_code: str, captcha_id: str, captcha_answer: str }`。
- 校验顺序：注册开关 → captcha（先消费，一次性）→ email_code（匹配且未过期未使用，消费）→ 密码 bcrypt 上限 →
  邮箱唯一 → 限流 → 建 `User(account, email, phone, password_hash)`。
- 成功返回 `UserOut`（含 email/phone）。
- 返回码沿用 `account_exists`；新增 `email_taken`、`captcha_invalid`、`email_code_invalid`。

### `POST /api/auth/login`（不变）

- 仍按 account + password 登录；返回 `LoginOut`。

### 邮箱配置（`app/routers/admin_mailbox.py`，全部 `require_admin`）

- `GET /api/admin/mailboxes` → `{ items: [MailboxOut], total: int }`。
- `POST /api/admin/mailboxes` → 创建（body 见 `MailboxIn`）。
- `PUT /api/admin/mailboxes/{id}` → 更新。
- `DELETE /api/admin/mailboxes/{id}` → 删除。
- `POST /api/admin/mailboxes/{id}/test` → 用该邮箱给自己发测试邮件；返回 `{ ok: true }` 或 502 `send_failed`（含 SMTP 错误详情，供管理员排障）。

---

## 3. 客户端契约（`apps/client`）

- `api/client.ts` 加：`getCaptcha()`、`sendEmailCode(email)`、`register(body)`。
- `Login.tsx` 加「注册」视图（登录/注册切换）：
  字段 = 用户名 + 手机号 + 邮箱 + 邮箱验证码（含「发送验证码」按钮，60s 倒计时）+ 密码 + 人机验证码（SVG 图 + 输入，可点击换一张）。
- 注册成功直接登录（拿到 token 回调 `onSuccess`）。

---

## 4. 管理端契约（`apps/admin`）

- `api.ts` 加 mailbox CRUD + test。
- 新页面 `pages/Mailbox.tsx`：列表（名称/host/from/启用/最近使用时间）+ 新增/编辑表单（SMTP 参数）+ 测试发送按钮。
- `App.tsx` 加菜单入口「发件邮箱」。

---

## 5. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py`（User+EmailCode+Mailbox）、`app/captcha.py`、`app/mailer.py`、`app/routers/admin_mailbox.py`、`app/routers/auth.py`、`app/schemas.py`、`app/config.py`、`app/main.py`（挂路由）、`scripts_migrate_r73.py` | 服务端 |
| `apps/server/tests/test_captcha.py`、`test_email_code.py`、`test_admin_mailbox.py` | 服务端测试 |
| `apps/client/src/api/client.ts`、`apps/client/src/pages/Login.tsx` | 客户端 |
| `apps/admin/src/api.ts`、`apps/admin/src/pages/Mailbox.tsx`、`apps/admin/src/App.tsx` | 管理端 |
