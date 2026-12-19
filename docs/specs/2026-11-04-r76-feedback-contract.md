# R76 意见反馈契约

> 依赖：R75 个人中心入口（ProfileView 已有「意见反馈」Tab 占位）。

## 目标

登录用户在个人中心提交意见反馈；管理员在后台查看并标记处理状态。

## 语义决策

1. **Feedback 表**：`id`(Uuid PK)、`user_id`(FK users.id, index)、`content`(Text 必填)、`contact`(String 255 可空，默认回填邮箱)、`status`(String 16 默认 `pending`，取值 `pending`/`resolved`)、`created_at`/`updated_at`(DateTime tz)。
2. **提交**：`POST /api/feedback`（登录，body `{content, contact?}`）。content strip 后非空；contact 缺省取 `user.email`。返回 FeedbackOut。
3. **管理端**：
   - `GET /api/admin/feedback`：倒序列表，join User 带出 account，返回 `{items, total}`。
   - `PUT /api/admin/feedback/{id}`：更新 status（`pending`↔`resolved`）。
4. **客户端**：ProfileView「意见反馈」Tab 换掉占位 → 表单（content textarea + contact input 默认邮箱）→ 提交成功清空并提示；提交中禁用按钮。
5. **admin**：`Feedback.tsx` 页（Table：内容/账号/联系方式/状态/时间 + 操作「标记已处理」/「重新打开」）+ NAV 归入「运营」组。

## 文件清单

- 改 `apps/server/app/models.py`：`Feedback` 表。
- 改 `apps/server/app/schemas.py`：`FeedbackIn`/`FeedbackOut`/`FeedbackUpdateIn`。
- 新 `apps/server/app/routers/feedback.py`：提交 + 管理列表 + 状态更新。
- 改 `apps/server/app/main.py`：挂 `feedback.router`。
- 新 `apps/server/scripts_migrate_r76.py`：幂等 create_all/ALTER。
- 新 `apps/server/tests/test_feedback.py`：提交/空内容 422/未登录 401/列表/状态更新/非 admin 403。
- 改 `apps/client/src/api/client.ts`：`submitFeedback`。
- 改 `apps/client/src/pages/ProfileView.tsx`：意见反馈 Tab 表单。
- 改 `apps/client/src/pages/ProfileView.test.tsx`：反馈提交。
- 改 `apps/admin/src/api.ts` + 新 `apps/admin/src/pages/Feedback.tsx` + 改 `apps/admin/src/App.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
