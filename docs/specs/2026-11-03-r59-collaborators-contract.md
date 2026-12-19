# R59 · 多人协作（project collaborators）契约

> B3 的协作者共享编辑部分（不含心跳/实时同步）。项目 owner 邀请他人协作编辑，协作者
> 能打开/编辑画布，但不能删除/分享/复制项目。纯工程、可验证。

---

## 0. 语义决策

1. **协作者能读写画布**（`_owned_canvas` 放行），**不能删项目/分享/复制**（`_owned_project` 保持 owner/admin）。
2. **协作者的项目出现在 `list_projects`**（owned ∪ collaborated），便于打开。
3. **协作者管理是 owner 专属**。

---

## 1. 数据模型（`models.py` 一张新表）

```python
class ProjectCollaborator(Base):
    __tablename__ = "project_collaborators"
    __table_args__ = (UniqueConstraint("project_id", "user_id"),)
    id, project_id(FK), user_id(FK), created_at
```

迁移：新表进 `EXPECTED_NEW_TABLES`（`project_collaborators`）。

---

## 2. API 契约（`routers/canvas.py`）

### `GET /api/projects` — 返回 owned ∪ collaborated

owner 看全部；协作者的项目混入列表（本卡不加「协作中」标记）。

### `POST /api/projects/{project_id}/collaborators` — 加协作者（owner）

body `{ account }`（对方账号）。owner 自己不能加；重复加幂等。响应 `{ user_id, account }`。

### `DELETE /api/projects/{project_id}/collaborators/{user_id}` — 移除（owner）

204。

### `GET /api/projects/{project_id}/collaborators` — 列表（owner 或协作者可看）

返回 `[{ user_id, account }]`。

---

## 3. 客户端契约

- `api/client.ts`：`addCollaborator/removeCollaborator/listCollaborators`。
- 项目卡片加「协作」按钮 → 协作弹窗（列表 + 按账号添加 + 移除）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（ProjectCollaborator） |
| `apps/server/app/routers/canvas.py` | 服务端（CRUD + _owned_canvas 放行 + list_projects） |
| `apps/server/app/schemas.py` | 服务端（CollaboratorIn/Out） |
| `apps/server/tests/test_collaborators.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/CollaboratorDialog.tsx` + `ProjectsView.tsx` | 客户端 |

**不碰**：`generate.py`、`overview.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_collaborators.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 只做协作者共享编辑，不做心跳/实时同步/在线状态。
2. 协作者不能删项目/分享/复制（owner 专属）。
3. 不做角色/权限分级（协作者 = 可编辑画布）。
