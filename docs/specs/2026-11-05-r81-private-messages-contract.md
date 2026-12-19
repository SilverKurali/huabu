# R81 站内私信契约（管理员定向私信）

> 依赖：R77 站内公告（广播 + 已读）、R79/R80 个人中心 inbox Tab 骨架。

## 目标

补齐「站内信」的第二块：管理员给**单个用户**定向发私信，用户在个人中心「站内信 · 私信」里查看并标已读。与公告（广播给所有人）互补，不引入第三方依赖。

## 语义决策

1. **数据模型**：新表 `messages`。
   - `sender_id`（FK users，发信管理员）、`recipient_id`（FK users，收信人）、`title`、`content`、`read_at`（**可空** = 未读）、`created_at`。
   - 私信一对一，已读直接落在消息行上（`read_at`），不需要单独的已读表（区别于公告的 `announcement_reads`）。
2. **端点**（新 `routers/messages.py`，前缀 `/api`）：
   - `GET /api/me/messages`：当前用户私信列表（倒序）+ `unread` 计数。
   - `POST /api/me/messages/{id}/read`：标已读（幂等）；只能标**发给自己的**信，否则 404（不泄露他人消息存在）。
   - `GET /api/admin/messages`：已发私信列表（倒序，附收信人账号 + 已读状态）。
   - `POST /api/admin/messages`：按**账号**定向发信；账号不存在 → 404 `recipient_not_found`；标题/内容空 → 422 `empty_field`。
   - `DELETE /api/admin/messages/{id}`：删除（管理后台治理）。
3. **客户端**：ProfileView 的「站内信」Tab 加「公告 / 私信」子视图切换。公告走原 `listAnnouncements`，私信走新 `listMyMessages` + `markMessageRead`；未读红点、点开即标已读（失败不打断阅读）。
4. **管理端**：新 `pages/Messages.tsx`（antd Table + Drawer 发信表单），NAV 挂在「运行与排错」组（紧跟「站内公告」）。
5. **迁移**：纯新表，`EXPECTED_NEW_TABLES` 加 `messages`（无旧表加列，`V_NEXT_COLUMNS` 不变）；`scripts_migrate_r81.py`（幂等 create_all）。

## 文件清单

- 改 `apps/server/app/models.py`：`Message`。
- 改 `apps/server/app/schemas.py`：`MessageIn` / `MessageOut`。
- 新 `apps/server/app/routers/messages.py`。
- 改 `apps/server/app/main.py`（import + `include_router`）。
- 新 `apps/server/scripts_migrate_r81.py`。
- 改 `apps/server/tests/test_migrate.py`（`EXPECTED_NEW_TABLES` 加 `messages`）。
- 新 `apps/server/tests/test_messages.py`（10 例）。
- 改 `apps/client/src/api/client.ts`：`MessageDto` / `listMyMessages` / `markMessageRead`。
- 改 `apps/client/src/pages/ProfileView.tsx` + `.css`：站内信「公告/私信」子视图。
- 改 `apps/client/src/pages/ProfileView.test.tsx`（+2 例，共 26）。
- 改 `apps/admin/src/api.ts`：`MessageRow` / `listMessages` / `createMessage` / `deleteMessage`。
- 新 `apps/admin/src/pages/Messages.tsx`；改 `apps/admin/src/App.tsx`（NAV + 图标 + 路由）。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest + admin vitest，全 exit 0。
