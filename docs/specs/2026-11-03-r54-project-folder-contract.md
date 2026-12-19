# R54 · 项目文件夹（folder）契约

> B6 的文件夹部分（R39 只做了回收站）。项目多了之后按文件夹分组管理（如「连载中 / 已完结 / 草稿」）。
> 纯工程、可验证。

---

## 0. 语义决策

1. **文件夹是自由字符串**（`Project.folder`，默认 `""` = 未分组），不建 Folder 表、不做树。
2. **分组展示**：项目列表按 folder 分组（未分组排最后），folder 内按创建时间倒序。
3. **移动**：项目卡片提供「移动到文件夹」下拉（可选已有文件夹 + 新建）。

---

## 1. 数据模型（`models.py` 加一列）

```python
class Project(...):
    folder: Mapped[str] = mapped_column(String(64), default="")
```

迁移：`V_NEXT_COLUMNS` 加 `"projects": frozenset({..., "folder"})`；
`EXPECTED_NEW_COLUMNS` 同步补 `projects.folder`。

---

## 2. API 契约（`routers/canvas.py`）

### `PUT /api/projects/{project_id}/folder` — 设置文件夹

- owner/admin。body `{ folder: str }`（trim，≤64 字）。响应 `ProjectOut`。

### `GET /api/projects` — 返回加 `folder` 字段（`ProjectOut` 加 `folder: str = ""`）

---

## 3. 客户端契约

- `api/client.ts`：`Project` 加 `folder`；`setProjectFolder(projectId, folder)`。
- `ProjectsView`：项目卡片显示 folder badge；「移动到文件夹」下拉（选已有/新建）；列表按 folder 分组。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Project.folder） |
| `apps/server/app/migrate.py` | 服务端（V_NEXT_COLUMNS） |
| `apps/server/app/schemas.py` | 服务端（ProjectOut.folder + FolderIn） |
| `apps/server/app/routers/canvas.py` | 服务端（PUT folder） |
| `apps/server/tests/test_project_folder.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_COLUMNS） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/ProjectsView.tsx` | 客户端 |

**不碰**：`generate.py`、`overview.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_project_folder.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 文件夹是自由字符串，不建表、不做树、不校验重名。
2. 只做单层分组，不做嵌套。
3. 移动不影响分享/模板/回收站（folder 只是展示分组）。
