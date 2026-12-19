# R44 · 项目版本（画布快照 + 回滚）契约

> 对标 LibTV `/api/canvas/project/version/{create,list,snapshot}`。
> 画布级**手动快照**：用户改到某个满意的状态时「保存版本」，之后随时可回滚到该版本。
> 数据安全刚需（改坏了能回退），纯工程、可验证。

---

## 0. 语义决策

1. **手动快照，不是自动**：用户主动「保存版本」才存快照，避免每次保存都膨胀。
2. **画布级**：快照挂在 `canvases.id` 上（一集一个画布，版本 = 该集的版本）。
3. **回滚 = 用快照覆盖**：读快照 JSON → 写回该画布的 nodes/edges/groups/viewport。
   回滚本身**也推进画布 `version`**（乐观锁），避免"回滚后的画布"被旧客户端覆盖。
4. **快照存结构，不存执行态**：复用 R40 `project_clone.snapshot_project` 的单画布结构
   （nodes/edges/groups/viewport，不含 status/task_id）。

---

## 1. 数据模型（`models.py` 新增一表）

```python
class CanvasSnapshot(Base):
    __tablename__ = "canvas_snapshots"
    id: uuid.UUID 主键
    canvas_id: uuid.UUID  FK canvases.id  index
    name: str(64) default ""           # 备注
    snapshot_json: Text                # 单画布快照（见 §0.4）
    created_at: datetime
```

迁移：新表自动进 `ensure_schema`/`migrate`；`test_migrate.py` `EXPECTED_NEW_TABLES` 补
`canvas_snapshots`；`test_queue_migrate.py` 无新增列、无需改。

---

## 2. 重构（`canvas.py` 抽取写入函数）

把 `save_canvas` 里「nodes/edges/groups 整体替换 + viewport 写回」抽成
`_apply_state(session, canvas, viewport_json, nodes, edges, groups)` 纯函数（无 Depends），
`save_canvas` 与回滚端点共用，**不复制粘贴**。版本 CAS 仍留在 `save_canvas`（回滚不 CAS，
直接 `version += 1`）。

---

## 3. API 契约（`routers/canvas.py` 新增）

### `POST /api/canvases/{canvas_id}/snapshots` — 保存版本

- 画布存在/未软删、owner/admin（复用 `_owned_canvas`）。
- 读当前画布状态 → 序列化单画布快照 → 存 `CanvasSnapshot`。
- body `{ name?: str(64) }`。响应 `SnapshotOut`：`{ id, name, created_at }`。

### `GET /api/canvases/{canvas_id}/snapshots` — 版本列表

- 权限同上。响应 `list[SnapshotOut]`，`created_at` 倒序。

### `POST /api/canvases/{canvas_id}/snapshots/{snapshot_id}/restore` — 回滚

- 快照属于该画布 → 否则 404。
- 读快照 JSON → `_apply_state` 写回 → 画布 `version += 1`。
- 响应 `CanvasStateOut`（回滚后的画布状态，前端直接 `loadFromServer`）。

---

## 4. 客户端契约

- `api/client.ts`：`SnapshotOut` DTO + `saveSnapshot(canvasId, name)`、`listSnapshots(canvasId)`、
  `restoreSnapshot(canvasId, snapshotId)`。
- 画布顶栏（`CanvasPage`）加「版本」按钮 → 打开 `SnapshotDialog`：
  - 列表（时间倒序）+「保存当前版本」输入备注；
  - 每个版本「回滚」按钮（confirm 后调用 restore + `loadFromServer` 刷新画布）。
- 新组件 `canvas/snapshot/SnapshotDialog.tsx` + `.css`。

---

## 5. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（CanvasSnapshot 表） |
| `apps/server/app/routers/canvas.py` | 服务端（抽 _apply_state + 3 端点） |
| `apps/server/app/schemas.py` | 服务端（Snapshot* schema） |
| `apps/server/tests/test_snapshot.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES 补表） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/snapshot/SnapshotDialog.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/pages/CanvasPage.tsx` | 客户端（版本入口） |

**不碰**：`project_clone.py`、`generate.py`、`store/canvas.ts`（只读其状态）。

---

## 6. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_snapshot.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 7. 边界

1. 快照只存结构，回滚后节点状态重置 idle（不恢复任务/产物轮询）。
2. 不限制快照数量（手动保存，低频）；不做快照 diff/对比。
3. 不做项目级快照（跨画布），只做画布级。
