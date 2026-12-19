# R38 · 成片详情页 + 评论（分享页互动）契约

> 对标 LibTV `/detail/<id>` 作品详情页与 `/api/comment/v1/*`。
> 在 R37 项目分享的只读分享页上，加**评论 + 点赞 + 收藏**，把成片变成可公开互动的对象。
> 最小闭环：一级评论 + 回复、点赞、收藏、计数；**不做**评论删除/举报/关注/榜单。

---

## 0. 语义决策

1. **挂在项目上，经分享 token 访问**：评论/点赞/收藏都挂在 `projects.id`（分享的项目）
   上，通过 `share_token` 定位项目。分享关闭后公开入口关闭，数据保留（重开分享仍可见）。
2. **看公开、写需登录**：分享页匿名可看评论与计数；评论/点赞/收藏需要登录（有身份）。
3. **点赞/收藏一人一次**：`(project_id, user_id)` 唯一，toggle 语义。
4. **评论扁平存、前端组树**：`parent_id` 为 NULL 是一级评论，非 NULL 是回复；
   服务端按 `created_at` 升序返回扁平列表，前端按 parent_id 组树。

---

## 1. 数据模型（`models.py` 新增三表）

```python
class ProjectComment(Base):
    __tablename__ = "project_comments"
    id: uuid.UUID 主键
    project_id: uuid.UUID  FK projects.id  index
    user_id: uuid.UUID  FK users.id  index
    content: str(500)
    parent_id: uuid.UUID | None        # 回复目标；一级评论为 NULL
    created_at: datetime

class ProjectLike(Base):
    __tablename__ = "project_likes"
    __table_args__ = (UniqueConstraint("project_id", "user_id", name="uq_project_like"),)
    id: uuid.UUID 主键
    project_id: uuid.UUID  FK projects.id  index
    user_id: uuid.UUID  FK users.id  index
    created_at: datetime

class ProjectFavorite(Base):
    __tablename__ = "project_favorites"
    __table_args__ = (UniqueConstraint("project_id", "user_id", name="uq_project_favorite"),)
    id: uuid.UUID 主键
    project_id: uuid.UUID  FK projects.id  index
    user_id: uuid.UUID  FK users.id  index
    created_at: datetime
```

迁移：新表自动进 `ensure_schema`/`migrate`；`test_migrate.py` `EXPECTED_NEW_TABLES`
补 `project_comments` / `project_likes` / `project_favorites`。

---

## 2. API 契约（`routers/share.py` 扩展）

`GET /api/share/{token}`（公开）的 `ShareProjectOut` 增加三个计数：
`like_count` / `favorite_count` / `comment_count`。

### 2.1 `GET /api/share/{token}/comments` — 公开读评论

无鉴权。返回 `list[CommentOut]`（`created_at` 升序，含 `parent_id`）：
```jsonc
[ { "id": "uuid", "author": "alice", "content": "…", "parent_id": null, "created_at": "…" } ]
```

### 2.2 `POST /api/share/{token}/comments` — 发表评论（登录）

body `{ content: str(1..500), parent_id?: uuid|null }`。校验：token 有效、content 去空白非空、
`parent_id` 非空时必须存在且属于同一项目（否则 400 `invalid_parent`）。响应 `CommentOut`。

### 2.3 `POST /api/share/{token}/like` — 点赞 toggle（登录）

响应 `{ liked: bool, like_count: int }`。

### 2.4 `POST /api/share/{token}/favorite` — 收藏 toggle（登录）

响应 `{ favorited: bool, favorite_count: int }`。

### 2.5 `GET /api/share/{token}/me` — 当前用户互动状态（登录）

响应 `{ liked: bool, favorited: bool }`。客户端登录后用它初始化按钮状态。

---

## 3. 客户端契约

`ShareView.tsx` 增加：
- 头部加「点赞」「收藏」按钮（显示计数；未登录时显示「登录后互动」提示，点击跳登录）；
- 底部加评论区：评论列表（一级 + 缩进回复，作者 + 时间 + 内容）+ 输入框（登录才可提交，
  未登录显示「登录后可评论」）。
- 登录态：`localStorage['huabu_token']` 存在视为已登录，额外 `GET .../me` 拿 liked/favorited。

`api/client.ts`：`CommentOut` DTO + `fetchShareComments`、`postShareComment`、
`likeSharedProject`、`favoriteSharedProject`、`fetchShareMe`；`ShareProject` 加三个计数字段。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（三表） |
| `apps/server/app/schemas.py` | 服务端（CommentOut 等 + ShareProjectOut 加计数） |
| `apps/server/app/routers/share.py` | 服务端（5 个新端点 + 计数） |
| `apps/server/tests/test_share.py` | 服务端（补评论/点赞/收藏用例） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES 补三表） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/pages/ShareView.tsx` + `.css` | 客户端 |

**不得改动**：`canvas.py`、`generate.py`、`store/*`、`ProjectsView` 等。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_share.py tests/test_migrate.py -q
cd apps/client && pnpm vitest run src/pages
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 不做评论删除/编辑、举报、关注、榜单、@提及、图片评论（后续）。
2. 收藏只做 toggle + 计数，不做「我的收藏」列表页（后续）。
3. 计数用 `COUNT(*)` 实时查（低并发私有化够用），不做冗余计数列。
