# Work5 画布生产可用完善 · Builder-Check（只读）

> 会话名：**Work5 画布生产可用完善**
> 角色：DeepSeek 实现者（本会话只读核查）；Codex 规划与验收
> 分支：`codex/canvas-flow-reliability` @ `cfbd236`
> 基线能力：`767a826` 中文编辑台 + SQL 持久队列
> 本轮**只读**：未改产品代码、未安装、未建分支、未 `git add/commit/push`、未跑全仓测试、未连接真实模型或真实服务器，未读 `.env`/密钥/业务库/用户素材。

## 0. 判定口径

- 只把**代码事实 + 可复现触发**当缺口依据；"有代码"不等于"新手能发现"，"能跑测试"不等于"客户现场可用"。
- 每条缺口给出：代码锚点 → 复现触发 → 最小**完整**修复（能独立交付、不半成品）→ 测试。
- 已有能力不重造，见 §2。

## 1. 五项最影响交付的确定缺口（按优先级）

### G1 · 没有撤销/重做，误删不可逆（P0）

- **锚点**：`apps/client/src/store/canvas.ts:380-384`（`onNodesChange`/`onEdgesChange` 直接 `applyNodeChanges`，无历史栈）；全仓 `apps/client/src` 无 `undo/redo` 任何实现；删除入口只有 `apps/client/src/canvas/Toolbar.tsx:154-160`（删**第一个选中**节点）与 React Flow 默认 `deleteKeyCode='Backspace'`（`@xyflow/react` 12.12.0，`dist/esm/index.js:3767`）；`apps/client/src/canvas/Canvas.tsx:135-163` 未传 `deleteKeyCode`。
- **复现**：框选 5 个节点 → 按 Backspace → 5 个节点与全部连线立即消失，无确认、无撤销。按 `Delete` 键完全无反应（Windows 用户的直觉键）。连线只能"点中细线 + Backspace"断开，没有 hover 删除入口，也没有重连（未挂 `onReconnect`）。
- **最小完整修复**：store 内加 `past[]/future[]` 快照（`{nodes, edges, groups}`，不含 viewport），在**提交点**入栈（addNode / 删除 / 连线 / 断线 / 分组 / 粘贴 / 拖入素材 / 拖动结束 `onNodeDragStart` 前）；`select`、`dimensions` 类 change 不得产生历史（否则点一下就一条）；`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` + Dock 上两个按钮，切画布清空，上限 50 条；同时 `deleteKeyCode={['Delete','Backspace']}`、给连线加 hover 删除与 `onReconnect`。
- **测试**：加节点→撤销→节点数回退；删连线节点→撤销后**节点和连线一起回来**；仅 `select` 变更不新增历史；拖动一次只产生一条历史；切画布后历史清空；撤销后新编辑清空 redo。

### G2 · 保存失败与冲突对用户完全不可见，关窗即丢（P0）

- **锚点**：`apps/client/src/pages/CanvasPage.tsx:93-115`（失败分支只有注释"其他错误保留 dirty，下次变更再试"，**没有任何重试定时器**，且 `dirty` 已为 true，effect 依赖 `[canvasId, dirty, nodes, edges, viewport, groups, loadFromServer]` 不会重跑 → 永久不重试）；`CanvasPage.tsx:28` 的 `conflict` 状态**从未渲染**（死代码），冲突时直接 `loadFromServer` 覆盖本地未保存编辑；`apps/client/src/canvas/TopBar.tsx:280-282` 状态文案由 `dirty` 推导，所以失败时永远显示"保存中…"；`apps/client/src/project/store.ts:69,95,112,139,162` 写了 6 次 `error`，但 `App.tsx:33`、`ProjectsView.tsx`、`CanvasPage.tsx` 均**不读**它 → 服务器没起来时客户看到的是空白画布，零提示。
- **复现**：①拔网线/停服务后拖动节点 → 顶栏停在"保存中…"，无红色提示、无重试；②两台客户端同开一张画布，后保存方静默覆盖前者的编辑；③关掉客户端再开 → 最近 ≤1.2s 的编辑消失（无 `beforeunload` 兜底，`apps/client/src` 无该监听）。
- **最小完整修复**：store 增加 `saveState: 'saved'|'saving'|'dirty'|'error'` + `saveError` + `retrySave()`；顶栏按真实状态显示，error 时红色"未保存 · 重试"可点；失败按 2s/5s/15s 退避自动重试直到成功；把已存在的 `conflict` 渲染成可操作横幅（"别处已修改" + 重新载入 / 保留本地），不再静默覆盖；每次变更把 `{canvasId, snapshot, savedAt}` 写入 localStorage 草稿，加载时比对版本并提示"有未保存草稿，恢复/丢弃"；渲染 `project store.error`（含启动失败）为带重试的错误页。
- **测试**：保存 reject → 状态为 error 且 2s 后自动再发一次 PUT；成功回到 saved；409 → 横幅出现且本地编辑仍在；草稿写入/恢复/版本一致时丢弃；boot 失败渲染错误与重试。

### G3 · 不能复制/粘贴/重复节点（含选区内部连线）（P1）

- **锚点**：`apps/client/src/store/canvas.ts` 无 `copy/paste/duplicate`；全仓 `apps/client/src` 仅 `studios/host/StudioHost.tsx:661` 出现 clipboard（iframe `allow`），与画布无关。
- **复现**：做一条"文本→图片→视频"链，想再复制一条 → 只能从 Dock 重新加 3 个节点、重填 3 个提示词、重选 3 个模型、重连 2 条线。`Ctrl+C/V/D` 全部无效。
- **最小完整修复**：`copySelection()`（只收选区，连同**两端都在选区内**的边）、`paste(offset)`（全部 id 重映射，边与 `groups.memberIds` 同步重映射，偏移 +40/+40 并多级累加）、`duplicate()` = 复制+粘贴并选中新节点；快捷键在输入框/textarea/contenteditable 聚焦时必须让位（判断 `target.closest('input,textarea,[contenteditable]')`）；复制数据保留 `prompt/modelId/voice/refAssetIds/assetId`，清掉 `taskId`，`status` 复位（有 assetId 则 `succeeded`，否则 `idle`）。
- **测试**：复制 2 个相连节点 → 粘贴得 2 新节点 + 1 条新边、且新边不指向原节点；跨选区边不被复制；连续两次粘贴 id 不重复；textarea 内 `Ctrl+C` 不触发画布复制。

### G4 · 画布/流程不能导出、导入、备份（P1）

- **锚点**：无任何导出/导入代码；服务端 `apps/server/app/routers/canvas.py` 仅 `GET/PUT/PATCH/DELETE`（第 120/215/232/253/263 行），**没有** export/import/backup 接口 → 本项必须**纯客户端**实现才符合本轮写入边界。
- **复现**：客户问"我的流程能备份/带走吗""换台电脑还能用吗" → 目前只能靠数据库备份，界面给不出任何答案。演示前也无法把一张调好的画布复制成"干净模板"。
- **最小完整修复**：顶栏菜单加「导出流程」→ 生成 `.huabu.json`（`{schema:'huabu.canvas/1', exportedAt, canvas:{name, viewport, nodes, edges, groups}}`，节点复用 `api/client.ts:408 nodeDataToDto` 的字段形状，保证能原样回灌）；「导入流程」→ 选文件、校验 schema 与形状、弹确认（追加 / 替换），**全部 id 重映射**（节点、边、`member_ids`；`asset_id` 保留，`status` 复位为 `idle/succeeded`，丢弃 `task_id`），完成后 `flushSave()`；未知 schema 版本给出明确拒绝文案并计数丢弃的坏节点。
- **测试**：导出→导入往返保持拓扑、提示词、模型、分组；导入后 id 与来源不同且不撞已有节点；坏版本被拒且有提示；追加模式不产生重复边。

### G5 · 素材进不来（无拖放、无粘贴），空画布没有画布内引导（P1）

- **锚点**：上传只在 `LibraryPicker.tsx:57-70,133`（文件选择器），挂载点仅 `nodes/PromptPanel.tsx:364`、`nodes/TranscribePanel.tsx:277`，加上 `AgentPanel.tsx:133` 的上传按钮；`apps/client/src/canvas` 与 `LibraryPicker` 中 `onDrop/onDragOver/paste` **均无**；画布空状态提示只有 `SidePanel.tsx:348-351` 的「大纲」页（默认页是「对话」，用户看不到）；`apps/client/electron/main.cjs` 无 `will-navigate` 守卫 → 现在把图片拖进窗口会**把渲染进程导航到 file://**（演示现场级故障）。
- **复现**：新建画布 → 客户手上就有一张图 → 试着把图拖进画布：没有任何反应区，等于把整个界面拖走了；或 `Ctrl+V` 粘一张截图：无反应。空画布中央除点阵外没有任何"下一步做什么"。
- **最小完整修复**：画布容器级 `dragover/drop`（`preventDefault` 也必须挂，顺带堵住导航）按 mime 路由到 `uploadImage/uploadAudio/uploadVideo`（`api/client.ts:523-534`），在落点建成对应类型节点（有选中节点且类型匹配则填入该节点）；窗口级 `paste` 支持剪贴板图片；空画布（`nodes.length === 0 && !placement`）渲染一行引导"从底部 + 添加节点，或把图片/音频拖进来"+ 拖入时高亮落区。
- **测试**：drop 图片 → 调 `uploadImage` 并在落点产生 image 节点且 `assetId` 正确；drop 音频 → audio 节点；粘贴剪贴板图片走同一路径；`dragover` 被 `preventDefault`（防导航）；空画布显示引导、有节点后消失。

## 2. 已有能力（不要重造）

| 能力 | 现状与锚点 |
| --- | --- |
| 连线合法性 | 自连/环路/类型不匹配全部拒绝，手动与 Agent 共用 `canvas/connection.ts:29-48`，已测（`store/canvas.test.ts:17-26`） |
| 连线语义可读 | 边上有方向箭头 + "参考图 · 已就绪/上游生成中/待上游生成"标签（`Canvas.tsx:100-120`） |
| 框选/多选/平移分离 | 原生框选 + 手型模式互斥（`Canvas.tsx:147-152`、`store/canvas.ts:253-256`） |
| 分组 | 框选后自动建组、组框随成员包围盒贴合、双击改名、组内一键运行、侧栏大纲定位（`store/canvas.ts:258-286`、`GroupFrames.tsx`、`SidePanel.tsx:217-388`）；删除成员后空组在下次加载被清理（`store/canvas.ts:440-452`） |
| 画布改名 / 新建 / 删除 | `TopBar.tsx:211-277`、`project/store.ts:130-193`（**项目**改名与节点改名仍缺） |
| 视口持久化 | 存/取 viewport，范围夹在 0.1–8（`store/canvas.ts:454-458`、`store/canvas.test.ts:27-32`） |
| 保存串行与版本 | 同画布合并、跨画布隔离、拿最新版本续写（`store/canvas.ts:86-162`，7 条专项测试） |
| 放置层 | 跟随鼠标、贴边自动平移、ESC/右键取消（`PlacementLayer.tsx`） |
| 运行与阻塞 | 拓扑序批量运行、重复提交拦截、上游失败阻塞并透传原因、生成前强制落盘（`runnerStore.ts`、`inputs.ts`） |
| 上传接口 | `uploadImage/uploadAudio/uploadVideo` 已存在（`api/client.ts:523-534`），只差入口与拖放 |
| 新手引导 | 5 步高亮引导、目标缺失自动跳过、设置里可重放（`onboarding/`） |

## 3. 缺口状态速查

| 交互 | 状态 | 说明 |
| --- | --- | --- |
| 撤销/重做 | ✗ 无 | G1 |
| 复制/粘贴/重复节点 | ✗ 无 | G3 |
| 删除节点 | △ 半可用 | 仅 Backspace + 单节点工具栏按钮；无确认、无撤销、无批量入口 |
| 断线 | △ 半可用 | 只能选中细线后 Backspace；无 hover 删除、无重连 |
| 重命名 | △ 半可用 | 画布 ✓、分组 ✓；项目 ✗、节点 ✗（`NodeCard.tsx:62` 只显示） |
| 分组 | ✓ 可用 | 见 §2 |
| 导入素材 | △ 半可用 | 仅节点面板内文件选择；无拖放、无粘贴 |
| 画布导入导出/备份 | ✗ 无 | G4 |
| 空状态 | △ 半可用 | 仅侧栏「大纲」页文案；画布内无引导 |
| 可见错误 | ✗ 不足 | 保存失败/冲突/启动失败均不可见（G2） |
| 保存失败重试 | ✗ 无 | 无退避重试（G2） |
| 防丢失 | ✗ 无 | 无草稿、无 `beforeunload`；关窗丢最后编辑（G2） |

## 4. 本会话写入边界（后续实施时）

- **可改**：`apps/client/src/canvas/**`、`apps/client/src/store/**`、`apps/client/src/project/**`、`apps/client/src/pages/CanvasPage.tsx`、相关 `*.test.*` 与 `apps/client/src/test/setup.ts`。
- **不改**：`studios/**`、语言包、`api/client.ts` 基础请求层（只读复用 `uploadImage/saveCanvas/nodeDataToDto`）、`electron/**`、`package.json`/lockfile、`apps/server/**`、`deploy/**`、`integrations/**`。打包由另一会话负责。
- 因此 G2 的关窗兜底走**渲染进程 localStorage 草稿**，G5 的防导航走**窗口级 `dragover` 拦截**，都不触碰 Electron 主进程。
- 验证方式：`pnpm --filter @huabu/client test` + `typecheck`；全仓统一回归与浏览器实机证据由 Codex 收口。
- 现存回归基线：客户端 33 个测试文件；`scripts/verify-canvas.sh` = shared + client test + client typecheck + client build + server pytest。

## 5. 建议实施顺序

G2 → G1 → G3 → G4 → G5。

理由：G2 是"客户现场不丢数据"的底线，且改动集中在 store/顶栏，风险最低、可最先提交；G1 与 G3/G4/G5 都复用同一套快照与 id 重映射工具，先做 G1 能把后续三项的实现成本压下来。
