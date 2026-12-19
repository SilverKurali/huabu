# R78 论坛契约（Linux.do 式）

> 依赖：R75 个人中心入口（ProfileView 已有「论坛」Tab 占位）。

## 目标

登录用户在个人中心访问论坛：版块 → 帖子列表 → 帖子详情 + 发帖 + 回复。管理员后台管理版块、治理帖子/回复。

## 语义决策

1. **数据模型**（三表，Linux.do/Discourse 简化版）：
   - `ForumCategory` 版块：`id`(Uuid PK)、`name`(String 100 unique)、`description`(String 500 default "")、`sort_order`(int default 0)、`created_at`。
   - `ForumTopic` 帖子：`id`(Uuid PK)、`category_id`(FK forum_categories.id index)、`user_id`(FK users.id index)、`title`(String 200)、`content`(Text)、`view_count`(int default 0)、`reply_count`(int default 0)、`created_at`/`updated_at`。
   - `ForumPost` 回复：`id`(Uuid PK)、`topic_id`(FK forum_topics.id index)、`user_id`(FK users.id index)、`content`(Text)、`created_at`。
2. **端点**：
   - 用户：`GET /api/forum/categories`（列表，按 sort_order + name）；`GET /api/forum/topics?category_id=&page=&page_size=`（帖子列表，倒序，带 author account + reply_count + 分页）；`POST /api/forum/topics`（发帖，title+content+category_id，登录）；`GET /api/forum/topics/{id}`（详情 + 回复列表 + author，`view_count+1`）；`POST /api/forum/topics/{id}/posts`（回复，`reply_count+1`）。
   - 管理：`POST /api/admin/forum/categories`（建版块）、`DELETE /api/admin/forum/categories/{id}`（删版块 + 其下帖子/回复级联删）、`DELETE /api/admin/forum/topics/{id}`（删帖 + 回复级联删）、`DELETE /api/admin/forum/posts/{id}`（删单条回复，topic.reply_count-1）。
3. **客户端**：ProfileView「论坛」Tab：版块列表 → 帖子列表（含「发帖」按钮 → 发帖表单）→ 帖子详情（内容 + 回复列表 + 回复框）。翻页简化：帖子列表一页 20，客户端做「加载更多」或只显示第一页 + 总数（MVP 先拉 page_size=50）。
4. **admin**：`Forum.tsx`（版块管理 + 帖子/回复治理）。NAV 归「运营」组。
5. 帖子内容纯文本（不支持 Markdown 渲染，MVP），换行用 `white-space: pre-wrap` 保留。

## 文件清单

- 改 `apps/server/app/models.py`：`ForumCategory`/`ForumTopic`/`ForumPost`。
- 改 `apps/server/app/schemas.py`：`ForumCategoryIn/Out`、`ForumTopicIn/Out`、`ForumPostIn/Out`。
- 新 `apps/server/app/routers/forum.py`：用户端 + 管理端。
- 改 `apps/server/app/main.py`：挂 `forum.router`。
- 新 `apps/server/scripts_migrate_r78.py`：建表。
- 新 `apps/server/tests/test_forum.py`。
- 改 `apps/client/src/api/client.ts`：论坛 API。
- 改 `apps/client/src/pages/ProfileView.tsx` + `.css`：论坛 Tab。
- 改 `apps/client/src/pages/ProfileView.test.tsx`。
- 改 `apps/admin/src/api.ts` + 新 `apps/admin/src/pages/Forum.tsx` + 改 `apps/admin/src/App.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
