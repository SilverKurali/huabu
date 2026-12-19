# R37 · 项目分享（只读分享链接）契约

> 对标 LibTV `/api/canvas/project/share/set-enabled` 与 `/share/detail`。
> 最小闭环：把画布项目生成一个**只读分享链接**，任何人（含未登录）通过链接查看
> 项目各集的成片产物；不复制、不编辑。与 R35 模板市场（复制到工作区）是两件事。

---

## 0. 语义决策

1. **只读、公开**：分享页**不要求登录**（分享的意义就是给非用户看）。分享 token 用
   `secrets.token_urlsafe(24)` 生成，不可枚举；分享者主动开启即视为授权公开。
2. **只展示产物，不渲染可交互画布**：分享页列出项目各集（画布）里有 `asset_id` 的
   产物节点（图片/视频/音频），不做节点编辑、连线、生成。
3. **开启/关闭幂等**：`POST .../share` 已有 token 则返回已有（不换 token）；
   `DELETE .../share` 清空 token，链接立即失效。
4. **公开素材**：`GET /api/share/{token}/assets/{asset_id}` 校验该 asset 确实属于
   token 指向的项目（经 `canvas_nodes.asset_id → canvases.project_id` 关联），
   不属于则 404（不泄露存在性）。

---

## 1. 数据模型（`apps/server/app/models.py`）

`Project` 增加一个字段：

```python
#: 分享 token（非空 = 已开启分享）。secrets.token_urlsafe(24)，不可枚举。
share_token: Mapped[str | None] = mapped_column(String(64), nullable=True)
```

迁移（旧库加列）：
- `apps/server/app/migrate.py` 的 `V_NEXT_COLUMNS["projects"]` 增加 `"share_token"`；
- `apps/server/tests/test_migrate.py` 的 `EXPECTED_NEW_COLUMNS` 增加 `"projects.share_token"`。

---

## 2. API 契约

### 2.1 `POST /api/projects/{project_id}/share` — 开启分享（owner/admin）

- 项目不存在/软删 → 404；非 owner 且非 admin → 403。
- 已有 `share_token` → 返回已有（幂等）；否则生成 `secrets.token_urlsafe(24)` 存回。
- 响应 `ShareInfoOut`：`{ share_token: str, share_url: str }`（share_url 形如
  `/#/share/{token}`，前端拼上 server base）。

### 2.2 `DELETE /api/projects/{project_id}/share` — 关闭分享（owner/admin）

- 权限同上；清空 `share_token`。204。

### 2.3 `GET /api/share/{token}` — 公开只读（**无鉴权**）

- token 不存在/项目软删 → 404。
- 返回 `ShareProjectOut`：
  ```jsonc
  { "project_name": "我的项目",
    "canvases": [
      { "canvas_id": "uuid", "name": "第 1 集",
        "items": [ { "node_id": "…", "kind": "image", "title": "…", "asset_id": "uuid" } ] }
    ] }
  ```
  `items` 只含该画布有 `asset_id` 的节点（按节点 id 排序稳定），空画布 `items=[]`。

### 2.4 `GET /api/share/{token}/assets/{asset_id}` — 公开素材（**无鉴权**）

- 校验 token 有效 + 该 asset 属于 token 项目（关联查询），否则 404；
- 复用 `storage.asset_path` 返回 `FileResponse`（mime 用 asset.mime）。

---

## 3. 客户端契约

### 3.1 分享入口（`ProjectsView`）

项目卡片加「分享」按钮：点开 → `POST .../share` → 弹窗展示 `share_url` + 「复制」+「关闭」。
已分享时再点「分享」直接展示已有链接（服务端幂等返回）。

### 3.2 只读分享页（新组件 `pages/ShareView.tsx` + `.css`）

- `App.tsx` 入口：启动时读 `window.location.hash`，匹配 `#/share/{token}` 则渲染
  `<ShareView token={...} />`，**绕过登录判断**（放在 `if (!token)` 之前）。
- `ShareView`：`GET /api/share/{token}` → 渲染项目名 + 各集产物（图片 `<img>`、
  视频/音频 `<video>`/`<audio>`，src 用 `GET /api/share/{token}/assets/{asset_id}`）。
- token 失效/项目不存在 → 显示「分享已失效」。

### 3.3 `api/client.ts`

`ShareInfoOut` / `ShareProjectOut` DTO + `openProjectShare(id)`、`closeProjectShare(id)`、
`fetchShareProject(token)`；`shareAssetUrl(token, assetId)` 拼公开素材 URL（不走 auth 请求）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Project 加 share_token） |
| `apps/server/app/migrate.py` | 服务端（V_NEXT_COLUMNS 加列） |
| `apps/server/app/routers/canvas.py` | 服务端（share 两个端点，复用 _owned_project） |
| `apps/server/app/routers/share.py` | 服务端（新建，公开只读两端点） |
| `apps/server/app/main.py` | 服务端（include share.router） |
| `apps/server/tests/test_share.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_COLUMNS 加列） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/ProjectsView.tsx` | 客户端（分享按钮+弹窗） |
| `apps/client/src/pages/ShareView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/App.tsx` | 客户端（hash 路由入口） |

**不得改动**：`generate.py` 的 `get_asset`、`library.py`、`upload.py`、`storage.py`（只调用）、
`store/canvas.ts`、`store.ts`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_share.py tests/test_migrate.py -q
cd apps/client && pnpm vitest run src/pages src/project
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 分享页只展示产物，不做画布渲染、不做分镜表、不做评论/点赞（那些归 A4/A5）。
2. token 泄露即等于项目产物公开（secrets 随机不可枚举，但分享者复制链接时需自行注意）。
3. 不做访问计数、不做 token 过期（关闭分享即失效）。
