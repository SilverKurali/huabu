# R84 素材库增强 · 重命名 / 批量删除 / 批量打标签

> 依赖：素材库（`routers/library.py` 的 catalog/tags/rate/validate/delete）、素材中心（`canvas/media-library/`）。
> 搜索已由 catalog 的 `q`（文件名子串）+ `tag` 承担，本项不重复造轮子。

## 目标

补齐素材中心里用户最常用的管理缺口：

1. **重命名**：改素材的显示名（`filename`），不动文件与 `storage_key`。
2. **批量删除**：勾选多个素材一次删除，被画布/运行中任务引用的单独挡下并回报。
3. **批量打标签**：把同一组标签整体替换到所有勾选的素材上（与单条 `tags` 语义一致）。

## 语义决策

1. **服务端**（`routers/library.py`，全部只作用于当前登录用户自己的素材，管理员不例外）：
   - `PATCH /api/library/{asset_id}/rename`，body `{filename}` → `{id, label}`。
     trim + 非空（422 `empty_filename`）+ 长度上限 255（pydantic 判 422）；属主校验 404。
   - `POST /api/library/batch-delete`，body `{asset_ids}` → `{deleted, skipped, blocked[]}`。
     逐条复用单删的「属主 + 引用检查」：被 `CanvasNode.asset_id` 或未终态 `Task.asset_id`
     引用 → `blocked`（`asset_in_use` + 标签）；不属于我 / 不存在 → `skipped`；其余删除行+文件。
     非法 UUID 在归一化阶段丢弃、不计入 `skipped`（与 `validate-assets` 同口径，不当越权探针）。
   - `POST /api/library/batch-tags`，body `{asset_ids, tags}` → `{updated, skipped}`。
     标签走同一套 `_normalize_tags`（trim/去空/去重/截断 10），空数组 = 清空；单标签 >32 字 422。
   - 批量上限 `BATCH_MAX_IDS = 100`（比 `validate-assets` 的 500 收得更紧，删除更重）。
2. **客户端**（`canvas/media-library/`）：
   - `client.ts`：`renameAsset` / `batchDeleteAssets` / `batchTagAssets`。
   - `catalog.ts`：`MANAGE_MAX`、`toggleManaged`、`removeManaged`（纯函数，可测）。
   - `LibraryCard.tsx`：每卡加「重命名」按钮（`window.prompt` 输入，沿用标签/评分的轻交互风格）；
     进管理模式时勾选框从「加入画布」切到「批量勾选」。
   - 新 `ManagePanel.tsx`：与 `SelectionPanel` 并列互斥，批量删除/打标签/清空；CSS 加 `ml-btn--danger`。
   - `MediaLibraryDialog.tsx`：顶栏加「批量管理/退出管理」开关；管理模式接管右栏。

## 文件清单

- 改 `apps/server/app/routers/library.py`（rename + batch-delete + batch-tags）。
- 新 `apps/server/tests/test_library_rename_batch.py`（12 例）。
- 改 `apps/client/src/api/client.ts`。
- 改 `apps/client/src/canvas/media-library/catalog.ts`、`LibraryCard.tsx`、`MediaLibraryDialog.tsx`、`MediaLibraryDialog.css`。
- 新 `apps/client/src/canvas/media-library/ManagePanel.tsx`。
- 改 `apps/client/src/canvas/media-library/catalog.test.ts`、`MediaLibraryDialog.test.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
