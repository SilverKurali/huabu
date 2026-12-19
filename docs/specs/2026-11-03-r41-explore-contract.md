# R41 · 首页 / 作品广场（feed + 探索分类）契约

> 对标 LibTV `/` 首页 + `/explore`。把「已分享的项目」聚合成一个内容广场：
> 打开平台能看到别人的成片，按热度/最新排序、搜索、点进去看详情（复用 R37 分享页 + R38 互动）。
> 与 R37（分享）R38（评论/点赞/收藏）形成闭环：分享 → 广场展示 → 互动。

---

## 0. 语义决策

1. **广场只列「已分享」的项目**：`Project.share_token` 非空且项目未软删 = 进入广场。
   没开分享的项目是私有的，不上广场。
2. **登录可看**（与技能库/案例库一致，产品能力不做匿名接口）；详情跳转走公开分享页
   `#/share/{token}`（匿名也能看）。
3. **封面兜底**：项目首个有产物的 `image` 节点 asset 作封面；没有 image 则 `null`（前端占位）。
4. **排序两种**：`latest`（项目创建倒序）/ `hot`（点赞+收藏 倒序，再按创建倒序稳定）。
5. **搜索**：匹配项目名（字面子串），≤60 字。

---

## 1. API 契约（`routers/explore.py`，prefix `/api/explore`）

### `GET /api/explore` — 广场一页

query：`q`（≤60）、`sort`（`latest` | `hot`，默认 `hot`）、`page`（≥1）、`page_size`（1..48）。

响应 `ExplorePage`：
```jsonc
{ "items": [
    { "share_token": "…", "project_name": "…", "author": "alice",
      "cover_asset_id": "uuid|null",
      "like_count": 0, "favorite_count": 0, "comment_count": 0,
      "created_at": "…" }
  ], "total": 0, "page": 1, "page_size": 24 }
```

实现口径：
- 只取 `Project.share_token` 非空、`deleted_at` 空的项目；
- 计数用 `func.count` 子查询（like/favorite/comment 三张表各一次 `COUNT`），不做冗余列；
- 封面：每个项目查「首个有产物 image 节点的 asset_id」（无则 null）；为控制查询量，
  列表页用一次 `SELECT ... WHERE asset_id IS NOT NULL AND kind='image' ORDER BY created_at LIMIT 1`
  的关联子查询（或先取项目 id 列表再批量查封面，避免 N+1 由实现选，测试断言 SQL 条数稳定）。

---

## 2. 客户端契约

- `api/client.ts`：`ExploreItem` / `ExplorePage` DTO + `fetchExplore(query)`、`shareAssetUrl` 复用。
- 新组件 `project/ExploreView.tsx` + `.css`：广场卡片网格（封面/标题/作者/三计数），
  顶部排序切换（最新/最热）+ 搜索框；点卡片跳 `#/share/{token}`（复用公开分享页）。
- `store.ts`：`view` 加 `'explore'`，`goExplore()` / `backToProjects()`。
- `App.tsx`：`view === 'explore'` 渲染 `<ExploreView />`。
- `ProjectsView.tsx`：侧栏加「广场」入口。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/explore.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（Explore* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_explore.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/ExploreView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/store.ts` | 客户端（view + goExplore） |
| `apps/client/src/App.tsx` | 客户端（分支） |
| `apps/client/src/project/ProjectsView.tsx` | 客户端（入口） |

**不得改动**：`models.py`（无新表）、`share.py`、`generate.py`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_explore.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 广场只做「已分享项目」聚合，不做推荐算法/个性化（后续）。
2. 分类标签（题材）归 R42 爆款题材预设，本卡只有排序 + 搜索。
3. 封面只取 image 节点产物，视频封面（首帧）不做（后续）。
