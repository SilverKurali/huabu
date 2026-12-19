# R51 · 多集批量生产（一键生成待生成节点）契约

> 与 R46 批量导出互补，形成「生产 + 交付」闭环。总览页一键触发项目所有媒体节点的生成。
> 纯工程、可验证。

---

## 0. 语义决策

1. **待生成节点 = 媒体节点且无产物**：`kind ∈ {image, video, audio}` 且 `asset_id IS NULL`。
   text/script 等节点没有"产物文件"，不参与批量生产；已有产物的节点不重复生成。
2. **前端逐个调 `POST /api/nodes/{id}/generate`**（复用现有单节点生成，每个节点独立成败），
   后端只提供一个**只读**的待生成节点列表端点，不写任何表。
3. **无 model_id 的节点跳过**（失败计数 +1），不假造模型。

---

## 1. API 契约（`routers/overview.py` 新增）

### `GET /api/projects/{project_id}/pending-nodes` — 待生成节点列表

- 归属沿用 `_overview_project`（404 不泄露存在性）。
- 响应 `{ items: [...], total }`，每个 item：
  `node_id / canvas_id / kind / title / model_id / prompt / voice / ref_asset_ids`。
- `model_id/prompt/voice/ref_asset_ids` 从节点 `params_json` 解析（snake_case，与存储一致）。

---

## 2. 客户端契约

- `api/client.ts`：`PendingNode` DTO + `fetchPendingNodes(projectId)`。
- `ProjectOverview`：加「生产全部」按钮 → 调 `fetchPendingNodes` → 逐个 `generate(...)`，
  结束 `window.alert` 汇总成功/失败数。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/overview.py` | 服务端（pending-nodes 端点） |
| `apps/server/tests/test_pending_nodes.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/ProjectOverview.tsx` | 客户端 |

**不碰**：`generate.py` 入队逻辑、`store/canvas.ts`、`models.py`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_pending_nodes.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做媒体节点（image/video/audio），text 产物（文本）不在此列。
2. 逐个串行生成，不做并发批量入队（避免一次打爆队列）。
3. 不做"全部成功才继续"的事务性——每个节点独立成败，汇总报告。
