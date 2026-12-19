# R79 账号系统完善契约（改密码 / 换绑邮箱 / 手机号 / 头像）

> 依赖：R73 注册登录（EmailCode/Mailbox/验证码流程）、R75 个人中心入口。

## 目标

登录用户在个人中心完成账号自助管理：修改密码、换绑邮箱（验证码）、绑定/解绑手机号、上传/移除头像。不引入新表。

## 语义决策

1. **数据模型**：`users` 加一列 `avatar_key`（String 64 nullable，storage 生成的 `uuid hex.ext`，不建 FK 到 assets——头像不占素材库）。`UserOut` 加 `avatar_url`（`/api/avatars/{key}`，未设置为 null）。
2. **端点**（新 `routers/account.py`，全部需登录，除头像读取）：
   - `POST /api/me/password`：`{old_password, new_password}`。限流（单用户 10/h + 单 IP 30/h）在 bcrypt 之前；哈希校验期间不持数据库事务（与 login 同纪律）。新密码 min 6 字符（pydantic）+ ≤72 字节（端点，防 pydantic 回显）。旧密码错 → 400 `old_password_incorrect`。
   - `POST /api/me/email/code`：`{email}` 给**新邮箱**发换绑码（`purpose="bind_email"`，与注册码互不通用）。校验：非当前邮箱（`email_same`）、未被他人占用（`email_taken`）；限流复用 `acquire_email_code`（单邮箱 60s + 10/h + 单 IP 30/h）。登录态功能，不受 `PUBLIC_REGISTRATION_ENABLED` 约束。
   - `PUT /api/me/email`：`{email, code}`。校验尝试限流（单用户 10 次/h，挡 6 位码穷举）→ `email_same`/`email_taken` 前置检查 → `consume_email_code(purpose="bind_email")` → 写入（IntegrityError 兜底 `email_taken`）。
   - `PUT /api/me/phone`：`{phone}`。空串/null = 解绑；非空须匹配 `^[0-9+\-\s]{5,32}$`（无短信通道，手机号只是联系信息，与注册口径一致，不做短信验证）。
   - `POST /api/me/avatar`：multipart `file`，PNG/JPEG/WebP ≤5MB。三层校验与素材上传同构：声明 MIME 白名单 + 魔数 sniff 一致 + 分块落盘不整读内存。成功后旧头像文件尽力删除。ASGI body_limit 加 `/api/me/avatar` → 5MiB+1MiB。
   - `DELETE /api/me/avatar`：清列 + 删文件，幂等。
   - `GET /api/avatars/{key}`：**公开**（`<img>` 带不上 Authorization 头）。key 严格白名单 `^[0-9a-f]{32}\.(png|jpg|webp)$` 防路径穿越，靠不可猜 key 保护隐私。
3. **复用与公开化**：auth.py 的 `_user_out` → `user_out`（加 avatar_url，account 路由复用，各端点用户形状一致）；`_consume_email_code` → `consume_email_code(purpose=...)`。`storage.avatar_url(key)` 统一拼路径。
4. **客户端**（ProfileView 概览 Tab 新增「账号安全」区块 + 侧栏头像）：
   - 修改密码：旧/新/确认三栏，前端校验（≥6 位、两次一致）后提交。
   - 换绑邮箱：新邮箱 + 发码按钮（60s 倒计时）+ 验证码 + 保存；成功后 `onUpdated(user)` 直接同步 ProfileView 状态（不整页重拉）。
   - 手机号：预填当前值，改后保存/清空解绑。
   - 头像：侧栏头像变可点击 label（file input），类型/大小前端先校验（PNG/JPEG/WebP、≤5MB）；有头像显示 `<img>`（`avatarSrc` 拼服务器地址），旁附「移除」。
5. **迁移**：无新表；`users.avatar_key` 进 `migrate.py V_NEXT_COLUMNS` + `test_migrate.EXPECTED_NEW_COLUMNS` + `test_queue_migrate` 硬编码集合；开发脚本 `scripts_migrate_r79.py`（幂等 ALTER TABLE）。

## 文件清单

- 改 `apps/server/app/models.py`：`User.avatar_key`。
- 改 `apps/server/app/schemas.py`：`UserOut.avatar_url`、`ChangePasswordIn`、`BindEmailIn`、`UpdatePhoneIn`。
- 改 `apps/server/app/auth_guard.py`：`acquire_password_change` / `acquire_bind_email_verify` + 常量。
- 改 `apps/server/app/mailer.py`：`send_bind_email_code`。
- 改 `apps/server/app/storage.py`：`avatar_url()`。
- 改 `apps/server/app/routers/auth.py`：`user_out`/`consume_email_code` 公开化。
- 新 `apps/server/app/routers/account.py`。
- 改 `apps/server/app/body_limit.py`、`app/main.py`、`app/migrate.py`。
- 新 `apps/server/scripts_migrate_r79.py`。
- 新 `apps/server/tests/test_account.py`（29 例）。
- 改 `apps/server/tests/test_migrate.py`、`tests/test_queue_migrate.py`。
- 改 `apps/client/src/api/client.ts`：`parseResponse` 抽层 + `changePassword`/`sendBindEmailCode`/`bindEmail`/`updatePhone`/`uploadAvatar`/`removeAvatar`/`avatarSrc`。
- 改 `apps/client/src/pages/ProfileView.tsx` + `.css`：账号安全区块、头像上传/移除。
- 改 `apps/client/src/pages/ProfileView.test.tsx`（+8 例，共 19）。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
