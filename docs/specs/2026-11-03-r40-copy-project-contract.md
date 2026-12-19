# R40 · 复制项目（另存为副本）契约

> 对标 LibTV `/api/canvas/project/copy-project`。
> 把「我自己的项目」深拷贝成一个新项目（「xxx 副本」），用于分支实验 / 复用底稿。
> 与 R35 模板市场（发布成模板、他人复制）不同：这里是**本人项目 → 本人副本**，不经过市场。

---

## 0. 语义决策

1. **实时状态深拷贝**：复制的是项目**当前**所有未软删画布的结构（节点/边/分组/视口），
   不是历史快照。
2. **复用 R35 的深拷贝逻辑**：把 `templates.py` 里的 `_snapshot_project` / `_clone_project` /
   `_node_params` 抽到共享模块 `app/project_clone.py`，`templates.py` 与 `canvas.py` 共用，
   **不复制粘贴**。
3. **素材共享引用**：节点 `asset_id` 原样保留（同一素材被源项目与副本引用），不复制媒体文件。
4. **节点 id 重生成**：节点/边/分组的 id 是全局主键，复制时重生成并重写引用（同 R35）。
5. **执行态重置**：复制后节点一律 `idle`，不继承任务/产物轮询状态。

---

## 1. 共享模块（`apps/server/app/project_clone.py`，新建）

把以下三个函数从 `templates.py` 原样搬来并改为公开名（实现零改动）：

- `node_params(raw: str | None) -> dict`（原 `_node_params`）；
- `snapshot_project(session, project) -> dict`（原 `_snapshot_project`，含 `_first_image_asset` 不需要搬）；
- `clone_project(session, snapshot, owner_id, name) -> tuple[Project, uuid.UUID | None]`
  （原 `_clone_project`）。

`templates.py` 改为 `from ..project_clone import snapshot_project, clone_project, node_params`
并删除本地三个私有函数；`_first_image_asset` 留在 `templates.py`（仅模板封面用）。

---

## 2. API 契约（`routers/canvas.py` 新增一个端点）

### `POST /api/projects/{project_id}/copy` — 复制项目

- 项目不存在/软删 → 404；非 owner 且非 admin → 403。
- `snapshot_project` 读当前状态 → `clone_project(session, snapshot, user.id, f"{原项目名} 副本")`。
- 响应 `ProjectOut`（新项目 id + name），status 201。

---

## 3. 客户端契约

- `api/client.ts`：`copyProject(id)` → `POST /api/projects/{id}/copy`。
- `store.ts`：`duplicateProject(id)` —— 调 `copyProject` 后 `loadProjects()` 刷新列表，
  复用现有 `beginNavigation` / 错误处理（与 `newProject` 同构）。
- `ProjectsView.tsx`：项目卡片加「复制」按钮（在「发布」「分享」旁），`busyId` 防双击。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/project_clone.py` | 服务端（新建，抽共享函数） |
| `apps/server/app/routers/templates.py` | 服务端（改用共享模块，删私有函数） |
| `apps/server/app/routers/canvas.py` | 服务端（新增 copy 端点） |
| `apps/server/tests/test_canvas_copy.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/store.ts` | 客户端（duplicateProject） |
| `apps/client/src/project/ProjectsView.tsx` | 客户端（复制按钮） |

**不得改动**：`models.py`（无新表）、`generate.py`、`templates.py` 的其它逻辑。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_canvas_copy.py tests/test_templates.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 副本名固定「原项目名 副本」，不做重名序号（后续）。
2. 不复制分享 token / 模板关联（副本是独立新项目，无 share_token、不在模板市场）。
3. 素材共享引用，不复制媒体文件（同 R35）。
