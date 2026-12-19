# R39 · 回收站（软删项目/画布可恢复）契约

> 对标 LibTV `/api/canvas/recycle/{list,project/restore,folder/restore}`。
> 当前项目删除已是软删（`deleted_at`），但**没有恢复入口**——误删即永久不可见。
> 本轮补回收站：列出软删的项目与独立软删的画布，一键恢复。

---

## 0. 语义决策

1. **复用软删字段，不新增表**：恢复 = 清空 `deleted_at`；历史任务/账本/素材/分组一直没删，
   所以恢复后数据完整。
2. **两类可恢复对象**：
   - **软删项目**：`Project.deleted_at` 非空。恢复 = 清空项目 + 旗下**所有**软删画布的 `deleted_at`。
   - **独立软删画布**：`Canvas.deleted_at` 非空、但其 `Project.deleted_at` 为空（项目还在，
     只删了画布）。恢复 = 清空该画布 `deleted_at`。
3. **画布恢复的前置**：画布所属项目必须未软删；若项目已软删 → 400 `restore_project_first`。
4. **权限**：仅 owner / admin（回收站是本人数据管理）。

---

## 1. API 契约（`routers/recycle.py`，prefix `/api/recycle`）

全部端点 `get_current_user`；非本人数据 404（不泄露存在性）。

### 1.1 `GET /api/recycle` — 回收站列表

响应 `RecycleListOut`：
```jsonc
{
  "projects": [ { "id": "uuid", "name": "…", "deleted_at": "…" } ],
  "canvases": [ { "id": "uuid", "name": "…", "project_id": "uuid", "deleted_at": "…" } ]
}
```
- `projects`：本人 `deleted_at` 非空的项目（admin 看全部），按 `deleted_at` 倒序；
- `canvases`：本人项目下、画布 `deleted_at` 非空且项目 `deleted_at` 为空（独立软删），
  按 `deleted_at` 倒序。

### 1.2 `POST /api/recycle/projects/{project_id}/restore` — 恢复项目

- 项目不存在 → 404；项目**未**软删 → 400 `not_deleted`；
- 非 owner 且非 admin → 404（不泄露）。
- 清空项目 `deleted_at` + 旗下所有软删画布 `deleted_at`。响应 204。

### 1.3 `POST /api/recycle/canvases/{canvas_id}/restore` — 恢复画布

- 画布不存在 → 404；画布**未**软删 → 400 `not_deleted`；
- 画布所属项目已软删 → 400 `restore_project_first`；
- 非 owner 且非 admin → 404。
- 清空画布 `deleted_at`。响应 204。

---

## 2. 客户端契约

- `api/client.ts`：`RecycleList` DTO + `fetchRecycle()`、`restoreProject(id)`、`restoreCanvas(id)`。
- 新组件 `project/RecycleView.tsx` + `.css`：回收站列表（项目区 + 画布区）+ 每项「恢复」按钮；
  恢复成功刷新列表；空态「回收站是空的」。
- `store.ts`：`view` 加 `'recycle'`，`goRecycle()` / `backToProjects()`。
- `App.tsx`：`view === 'recycle'` 渲染 `<RecycleView />`。
- `ProjectsView.tsx`：侧栏加「回收站」入口。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/recycle.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（Recycle* schema） |
| `apps/server/app/main.py` | 服务端（include recycle.router） |
| `apps/server/tests/test_recycle.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/RecycleView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/store.ts` | 客户端（view + goRecycle） |
| `apps/client/src/App.tsx` | 客户端（分支） |
| `apps/client/src/project/ProjectsView.tsx` | 客户端（入口） |

**不得改动**：`canvas.py` 的删除逻辑、`models.py`（不新增表）、`generate.py`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_recycle.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做项目/画布两级恢复，不做 folder/space（当前无文件夹概念）。
2. 不做「彻底删除/清空回收站」（软删数据永久保留，符合审计要求）。
3. 不做恢复后冲突检测（恢复即清 deleted_at，乐观锁 version 保持原值）。
