# R46 · 多集批量导出（项目级一键打包）契约

> 对标 LibTV 的成片打包下载。R33 多集总览只能看、不能跨集操作；这里补「导出全部」：
> 一键把整部剧（所有集）的产物打包成 ZIP 下载。纯工程、可验证。

---

## 0. 语义决策

1. **聚合项目所有产物**：项目下所有**未软删画布**里 `asset_id` 非空的节点产物，
   去重（同一 asset 只导一次），文件名带「画布名-节点标题」便于区分。
2. **复用 export 的打包核心**：把 `export_zip` 里「wanted → 打包 → StreamingResponse」
   抽成 `_export_assets(session, user, wanted)`，`export_zip` 与项目导出共用，**不复制粘贴**。
3. **上限沿用 export**：单文件 200MiB、合计 512MiB、单次最多 50 项（项目导出同样限制，
   超出由用户分批）。
4. **产物只导有文件的**：asset 缺失/文件丢失跳过并记入 `_导出说明.txt`（沿用 export 行为）。

---

## 1. 重构（`routers/export.py` 抽取共享函数）

把 `export_zip` 的「rows 查询 → planned/missing → 权限/去重/大小校验 → 写 ZIP →
StreamingResponse」抽成：

```python
def _export_assets(
    session: Session, user: User, wanted: list[tuple[uuid.UUID, str]]
) -> StreamingResponse
```

`export_zip` 只负责「解析 `ExportIn` → 构造 `wanted` → 调 `_export_assets`」。

---

## 2. API 契约（`routers/export.py` 新增）

### `POST /api/export/projects/{project_id}/export` — 项目级批量导出

- 项目 owner/admin（复用 `_overview_project` 或 canvas 的归属校验）。
- 收集：项目所有未软删画布 → 每个画布 `asset_id` 非空的节点 → `wanted`。
  - label = `{画布名}-{节点标题}`（画布名/节点标题 trim 后，空则回退「画布 N」/「节点」）。
  - asset_id 去重（跨集复用同一素材只导一次，label 取首次出现的画布/节点）。
- 上限：最多 50 项，超出 422 `too_many_items`（提示分批）。
- 调 `_export_assets`，返回 ZIP（文件名「华埠导出-项目名-时间.zip」）。

---

## 3. 客户端契约

- `api/client.ts`：`exportProject(projectId)` → `POST /api/projects/{id}/export`，
  返回 blob 触发下载（复用现有 ZIP 下载逻辑，或直接 `window.location`/fetch blob）。
- `OverviewView`（多集总览）加「导出全部」按钮，点击调 `exportProject` 下载。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/export.py` | 服务端（抽 _export_assets + 新端点） |
| `apps/server/tests/test_project_export.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/*Overview*` | 客户端（导出按钮，路径按现有总览组件） |

**不碰**：`generate.py`、`overview.py` 统计逻辑、`models.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_project_export.py tests/test_export.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 只导出「有产物」的节点，脚本/空节点不导。
2. 上限沿用 export（50 项 / 512MiB），超限提示分批。
3. 不导 text 产物（与 export 现有范围一致，只导 image/audio/video 资产）。
