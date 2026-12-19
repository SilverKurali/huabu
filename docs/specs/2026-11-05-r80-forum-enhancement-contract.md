# R80 论坛增强契约（Markdown / 内嵌图片 / 点赞 / 收藏 / 加载更多）

> 依赖：R78 论坛（版块 + 帖子 + 回复）、R79 头像上传的公开读与魔数校验模式。

## 目标

论坛从「纯文字发帖/回复」升级为接近 Linux.do 的体验：正文 Markdown 渲染、帖子内嵌图片、点赞、收藏、分页「加载更多」。不引入第三方依赖。

## 语义决策

1. **数据模型**：
   - `forum_topics` 加一列 `like_count`（Integer NOT NULL DEFAULT 0，去归一化，与 view_count/reply_count 同口径）。
   - 新表 `forum_topic_likes`：`(user_id, topic_id)` 唯一，一人一帖一点。
   - 新表 `forum_topic_favorites`：`(user_id, topic_id)` 唯一，收藏即书签。
   - 收藏数不落库（收藏是私有书签，不对外展示计数）。
2. **端点**（`routers/forum.py`，除图片读外都需登录）：
   - `POST /api/forum/topics/{id}/like`：切换点赞，返回 `{liked, like_count}`。唯一约束兜底并发重复点赞（IntegrityError → 视为已赞）。
   - `POST /api/forum/topics/{id}/favorite`：切换收藏，返回 `{favorited}`。
   - `GET /api/forum/favorites`：当前用户收藏的帖子（按收藏时间倒序，分页）。
   - `POST /api/forum/images`：上传帖子内嵌图片（PNG/JPEG/WebP ≤5MB），返回 `{url}`。三层校验与素材上传同构：MIME 白名单 + 魔数一致 + 分块落盘。
   - `GET /api/forum-images/{key}`：**公开读**（帖子 `<img>` 带不上 Authorization）。key 严格白名单 `^[0-9a-f]{32}\.(png|jpg|webp)$` 防路径穿越，靠不可猜 key 保护隐私——与头像同口径。
   - `list_topics` / `get_topic` / `create_topic` 的响应统一加 `like_count`；`get_topic` 额外加 `liked` / `favorited`（当前用户状态）。
3. **Markdown 渲染**：客户端 `apps/client/src/lib/markdown.tsx`，**无第三方依赖**。安全模型：产出 React 元素而非 HTML 字符串，文本自动转义（用户内容里的 `<script>` 不会被解释），无需 DOMPurify；只对链接/图片 URL 把关（拦截 `javascript:`/`data:`/`vbscript:`，放行 http(s) 与相对路径）。相对路径 `/api/...` 拼服务器地址再交给 `<img>`。支持子集：标题、粗体、斜体、删除线、行内代码、围栏代码块、链接、图片、引用、无序/有序列表、分隔线、段落（单换行 `<br>`）。
4. **客户端 UI**（ProfileView `ForumTab`）：
   - 正文/回复用 `renderMarkdown` 渲染。
   - 发帖、回复表单加「插图」按钮（隐藏 file input），上传后把 `![](url)` 插入文本框。
   - 帖子详情加「点赞 / 收藏」按钮（切换态 + 计数）。
   - 帖子列表 + 收藏列表分页「加载更多」（服务端已有分页，客户端按 page 追加）。
   - 版块页加「我的收藏」入口，收藏列表可点进详情。
5. **迁移**：无新表之外的列变更（`like_count` 进 `migrate.py V_NEXT_COLUMNS`）。`EXPECTED_NEW_TABLES` 加两张新表；`scripts_migrate_r80.py`（幂等：create_all 建表 + ALTER 加列）。ASGI `body_limit` 加 `/api/forum/images` → 5MiB+1MiB。

## 文件清单

- 改 `apps/server/app/models.py`：`ForumTopic.like_count` + `ForumTopicLike` + `ForumTopicFavorite`。
- 改 `apps/server/app/routers/forum.py`：点赞/收藏/收藏列表/图片上传/公开读 + 响应加 like_count/liked/favorited。
- 改 `apps/server/app/body_limit.py`、`app/main.py`（挂 `forum_images_router`）、`app/migrate.py`（`V_NEXT_COLUMNS`）。
- 新 `apps/server/scripts_migrate_r80.py`。
- 改 `apps/server/tests/test_forum.py`（点赞/收藏/图片上传 + 公开读/穿越/越权，共 +12 例）。
- 改 `apps/server/tests/test_migrate.py`（`EXPECTED_NEW_TABLES`）。
- 新 `apps/client/src/lib/markdown.tsx`。
- 改 `apps/client/src/api/client.ts`：`like_count`/`liked`/`favorited` 字段 + `toggleForumLike`/`toggleForumFavorite`/`listForumFavorites`/`uploadForumImage`。
- 改 `apps/client/src/pages/ProfileView.tsx` + `.css`：Markdown 渲染、插图按钮、点赞/收藏、加载更多、我的收藏。
- 改 `apps/client/src/pages/ProfileView.test.tsx`（+5 例，共 24）。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
