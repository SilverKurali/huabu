# R74 · 两个工作台 ↔ 客户端 联动契约

> 把「基础双向搬运」（客户端素材 → 工作台、工作台导出 → 回存画布）升级为三向联动闭环。
> 全部纯前端（apps/client），不新增服务端接口。

---

## 0. 现状基线

- 已有：单素材 seed / 空台 / 分镜批量成片（客户端 → 工作台）。
- 已有：导出回存 = 上传新素材 + 建新画布节点（工作台 → 客户端）。
- 上游能力：PhotoCraft 0.17.0 无命令 API（只合成 drop 注入 + 导出捕获）；FilmCraft 0.14.0 暴露 window.filmcraft（importFiles / execute / readFile / files / openProject）。
- FilmCraft `file.exportMedia` 只出视频（h264/mov/gif），**无单帧 PNG 导出** → 「视频台 → 图片台」必须用客户端已有抽帧能力（`frameCapture.ts` 的 `captureVideoFrame`）。

---

## 1. 方向③ 导出回存全局联动（自动刷新 + 通知 + 聚焦）

语义决策：

1. **事件总线**用 `window.CustomEvent`（零依赖、不引入 zustand 循环依赖、可被任意组件订阅）。
   - 事件名常量 `STUDIO_EXPORT_SAVED_EVENT = 'huabu:studio-export-saved'`。
   - `detail`：`{ assetId, nodeId, format, studio }`。
2. **回存成功后**（`saveStudioExportToCanvas` 里 guard 复核通过、节点已建）：
   - 画布聚焦：`useCanvasStore.getState().selectNodes([nodeId])`（新节点选中 + 高亮）。
   - 画布提示：`useCanvasStore.getState().setConnectionNotice('已回存「<名>」为新素材，并聚焦到画布新节点')`。
   - 广播事件：`emitStudioExportSaved({...})`。
3. **素材库订阅**：`MediaLibraryDialog` 内 `useEffect` 订阅事件 → `setReloadKey(k => k + 1)`（开着时自动刷新，不打断用户勾选态）。
4. 回存失败 / guard 失效（`STALE_BEFORE/AFTER_UPLOAD_MESSAGE`）一律**不**广播、不聚焦、不提示成功。

---

## 2. 方向① 工作台内「从素材库导入」反向联动

语义决策：

1. 宿主壳（`StudioHost`）顶栏「导入本地文件」旁新增「从素材库导入」按钮（仅 `phase === 'ready'` 且 `hello.methods.includes('import')` 时显示）。
2. 点击打开**内嵌素材选择器** `StudioLibraryPicker`（新组件，zIndex 高于工作台 iframe）。
   - 复用 `fetchLibraryCatalog`（分页/搜索/类型筛选）与 `catalog.ts` 的 `toPicked` / `togglePicked` / `MAX_SELECTION`。
   - 只勾选、不预览、不上传、不加入画布；确认按钮「导入工作台（N）」。
   - 按工作台过滤：图片台只显示 image，视频台显示 image + video（音频进剪辑台可作背景音，保留）。
3. 确认后：对每个 `PickedItem` 用 `fetchAssetBlobData` 取 Blob → `toStudioFile` → 复用宿主已有 import RPC（抽 `importStudioFiles(files: StudioFile[])`，与 `importLocalFiles` 共用同一实现）。
4. 导入结果沿用宿主现有 `pushNotice` 提示；失败不阻塞选择器关闭。

---

## 3. 方向② 跨工作台联动（图片台 ↔ 视频台）

语义决策：

1. 导出卡片（`captured`）在「回存为画布素材」旁新增「送进{另一台}」按钮：
   - 图片台（photo）→ 目标「视频剪辑台」；
   - 视频台（film）→ 目标「图像编辑台」。
   - 仅当外层传了 `onSendToStudio` 回调时显示。
2. **跨台 = 关闭当前 + 打开另一台，把当前导出产物作为 seed 带进去**（不重复上传、不建中间节点）。
3. `session.ts` 新增 `openSeed(kind, seed, label?)`：`set({ session: { kind, seeds: [seed], label } })`，与 `open` / `openBatch` 并列。
4. `StudioSessionHost` 渲染逻辑扩展：`session.seeds?.length > 0` 时**图片台也走 seeds 路径**（原来只有 `kind === 'film'` 走 seeds）。
   - `StudioHost` 的 `seedsForImport` 已对图片台 `slice(0, 1)` 并过滤视频，无需改。
5. **视频台 → 图片台需抽帧**：新增 `extractFirstFrameSeed(artifact): Promise<StudioSeed>`（integration.ts），
   - 创建 `<video muted preload="auto">` + `URL.createObjectURL(blob)` → 等 `loadeddata` → `video.pause()` → `captureVideoFrame({ video, frozenTime: 0 })` → 取 PNG blob → `StudioSeed`。
   - 失败（解码失败 / 抽帧失败）时 `pushNotice` 报错，不切台。
6. `StudioHostProps` 新增 `onSendToStudio?(artifact: StudioExportArtifact, target: StudioKind) => void`。
7. 目标台 seed 的 `sourceAssetId` 置空（导出产物尚不是库内素材，避免误导派生关系）。

---

## 4. 边界与不变量

- 所有新增改动纯前端，不触碰服务端 schema / 路由。
- 素材仍只以 Blob 进工作台，URL/token 不进 iframe。
- 导出回存仍**只建新素材、不覆盖原件**；跨台联动**不触发上传**（除非目标台用户再手动回存）。
- 事件订阅必须清理（`addEventListener` 配对 `removeEventListener`），避免工作台反复开关后重复刷新。
- 抽帧遵循 `captureVideoFrame` 已有校验（readyState / seeking / dimensions / encode），不做任何放宽。

---

## 5. 文件清单

- 新增 `apps/client/src/studios/sync.ts`：事件常量 + `emitStudioExportSaved` / `onStudioExportSaved`。
- 新增 `apps/client/src/studios/StudioLibraryPicker.tsx`（+ `.css`）：内嵌素材选择器。
- 改 `apps/client/src/studios/integration.ts`：`selectNodes` + `setConnectionNotice` + `emit` + `extractFirstFrameSeed`。
- 改 `apps/client/src/studios/host/StudioHost.tsx`：`onSendToStudio` prop + 「从素材库导入」按钮 + 「送进另一台」按钮 + 抽 `importStudioFiles`。
- 改 `apps/client/src/studios/session.ts`：`openSeed`。
- 改 `apps/client/src/studios/StudioSessionHost.tsx`：seeds 路径扩展到图片台 + 实现 `onSendToStudio`。
- 改 `apps/client/src/canvas/media-library/MediaLibraryDialog.tsx`：订阅刷新事件。
- 改 `apps/client/src/studios/types.ts`：`StudioHostProps` 加 `onSendToStudio`。

## 6. 测试

- `apps/client/src/studios/sync.test.ts`：emit/on 配对 + unsubscribe。
- `apps/client/src/studios/integration.test.ts`：补 `saveStudioExportToCanvas` 成功后 selectNodes + emit + notice；`extractFirstFrameSeed`（mock video）。
- `apps/client/src/studios/StudioLibraryPicker.test.tsx`：过滤/勾选/确认回调。
- 既有 `host.test.tsx` / `renderer.test.ts` 不回归（`onSendToStudio` 可选）。
