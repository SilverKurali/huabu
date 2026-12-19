# R20 图片拼合（联系表）契约（主会话冻结，子代理只读）

基线：`e352406`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**，改动只由主会话进行。

## 0. 为什么是「拼合」，不是「图层分离 / 去字幕 / 片段重拍」

`docs/specs/竞品解剖-LibTV.md` §3 记录了 LibTV 工具栏的全部算子。逐条对照本树现状：

| LibTV 算子 | 本树现状 | 本轮裁决 |
|---|---|---|
| 高清 / 多角度 / 变体 | ✅ `operators.py` 三个付费算子 | — |
| 宫格切分 | ✅ R13 `canvas/grid-split/` | — |
| 分离音视频 / 逐帧拉片 | ✅ R16 音轨提取 / 截帧 | — |
| **图层分离** | ❌ | **不做**：需要分割模型（mask），没有真实供应商时无法验证效果，做了只能是个按钮 |
| **元素编辑** | ❌ | **不做**：同上（局部重绘） |
| **去字幕 / 片段重拍** | ❌ | **不做**：同上（视频 inpainting / 局部重生成） |
| **720 度全景** | ❌ | **不做**：真实价值依赖模型生成真全景图，本地投影变换只能做展示不能做生成 |
| **拼合（联系表）** | ❌ | **做**：纯本地确定性像素合成，零模型依赖；且与 R13 宫格切分**互逆**，是分镜/角色卡场景的真实需求 |

不做四个 AI 算子的理由是同一条：**它们全部依赖模型能力，而本项目当前没有真实供应商成功调用记录（preflight F1 红）**。加一个点了没反应的按钮，比不加更糟。

## 1. 功能定义

用户在画布上选中 **2–9 个有产物的图片节点**，点顶栏「拼合图片」，弹窗里选版式与样式，实时预览，确认后生成**一张新图片**并插入画布。

- 输入：选中的图片节点（按画布坐标 y → x → id 排序，与分镜表同口径）
- 输出：一张 PNG，作为新图片节点插入（一次 `edit()`，一次撤销整批移除）
- 不上传服务端以外的任何东西：走既有 `uploadImage`（与宫格切分同一路径）

## 2. 文件所有权（写者唯一）

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`Toolbar.tsx` 接线、最终门禁 |
| 子代理 `contact-sheet-core` | `apps/client/src/canvas/contact-sheet/sheetLayout.ts`、`sheetLayout.test.ts`、`sheetRender.ts`、`sheetRender.test.ts` |
| 子代理 `contact-sheet-save` | `apps/client/src/canvas/contact-sheet/saveSheet.ts`、`saveSheet.test.ts` |
| 主会话（团队席位满） | `apps/client/src/canvas/contact-sheet/ContactSheetDialog.tsx`、`.css`、`.test.tsx`、`ContactSheetAction.tsx`、`sheetSource.ts`（实现期新增，见 §9 修订记录）、`sheetSource.test.ts` |

> 团队席位已满 8，UI 与 Action 由主会话自己写。

## 3. 版式层契约（`contact-sheet/sheetLayout.ts`）

纯函数，不碰 DOM、不碰 canvas、不发请求。

```ts
/** 一次拼合最多几张：与分镜上限一致，再多一张联系表就没人看得清 */
export const MAX_SHEET_SOURCES = 9
/** 最少几张：一张图不叫拼合 */
export const MIN_SHEET_SOURCES = 2
/** 可选列数 */
export const SHEET_COLUMNS = [2, 3] as const
export type SheetColumns = (typeof SHEET_COLUMNS)[number]
/** 单格目标边长（px）：输出按这个边长等比缩放，不放大源图 */
export const CELL_EDGE = 512
/** 间距（px）与底色选项 */
export const SHEET_GAPS = [0, 8, 16] as const
export const SHEET_BACKGROUNDS = ['#000000', '#ffffff', '#1a1a1a'] as const
/** 输出画布边长上限：避免 3×3 × 512 + 间距撑爆 canvas */
export const MAX_SHEET_EDGE = 4096

export interface SheetSource {
  id: string
  title: string
  /** 解码后的像素尺寸 */
  width: number
  height: number
}

export type SheetFit = 'cover' | 'contain'

export interface SheetLayoutInput {
  columns: SheetColumns
  gap: number
  fit: SheetFit
}

export interface SheetCell {
  sourceIndex: number
  /** 目标画布上的落位与尺寸（已含 cover/contain 的缩放结果） */
  x: number
  y: number
  width: number
  height: number
  /** cover 时需要从源图裁掉的部分（源图坐标系）；contain 时为全图 */
  crop: { sx: number; sy: number; sw: number; sh: number }
}

export interface SheetLayout {
  columns: number
  rows: number
  /** 输出画布尺寸 */
  width: number
  height: number
  cells: SheetCell[]
}

export type SheetLayoutError =
  | { ok: false; code: 'too_few'; message: string }
  | { ok: false; code: 'too_many'; message: string; count: number }
  | { ok: false; code: 'too_large'; message: string; width: number; height: number }
  | { ok: false; code: 'empty_source'; message: string; index: number }

export type SheetLayoutResult = { ok: true; layout: SheetLayout } | SheetLayoutError

/** 按 2/3 列把源图排成网格；行数 = ceil(n / columns)，最后一行不足时左对齐不留占位 */
export function planSheet(sources: readonly SheetSource[], input: SheetLayoutInput): SheetLayoutResult
/** 选中的节点 → 拼合顺序：y → x → id（与分镜表 byCanvasOrder 同口径） */
export function orderSources<T extends { position: { x: number; y: number }; id: string }>(
  nodes: readonly T[],
): T[]
```

### 版式规则（逐条要测）

1. 源图数 < 2 → `too_few`；> 9 → `too_many`（message 带实际条数）。
2. 任一源图 `width <= 0 || height <= 0` → `empty_source`（message 带序号）。
3. **单格边长固定 `CELL_EDGE` = 512**，输出画布 = `columns * 512 + (columns + 1) * gap` × `rows * 512 + (rows + 1) * gap`（gap 是外边距与内间距同一个值）。
4. 输出边长 > `MAX_SHEET_EDGE`（4096）→ `too_large`。3 列 × 9 张 = 3 行，`3*512 + 4*16 = 1600`，远小于上限；这条是给未来改 `CELL_EDGE` 留的闸，**必须有测试**。
5. `fit: 'cover'`：源图等比缩放到**铺满** 512×512，超出部分居中裁掉（`crop` 记为裁掉后仍保留的那块，坐标在**源图**坐标系）。
6. `fit: 'contain'`：源图等比缩放到**装进** 512×512，完整可见，四周留底色（`crop` = 全图）。
7. **绝不放大源图**：`scale = min(1, ...)` 只用于 `contain`；`cover` 因为要铺满所以允许放大（这条写进注释，测试钉住两种模式下的缩放差异）。
8. 最后一行不足列数时**左对齐**，右侧留空（不拉伸占位）。
9. `orderSources`：y 升序 → x 升序 → id 升序，与 `storyboard-table/rows.ts` 的 `byCanvasOrder` 同一口径（**不要另写规则**）。

## 4. 渲染层契约（`contact-sheet/sheetRender.ts`）

```ts
export interface RenderedSheet {
  canvas: HTMLCanvasElement
  width: number
  height: number
}

/**
 * 把已解码的源图按 layout 画到一张新 canvas 上。
 * `images[i]` 必须对应 `sources[i]`（调用方保证顺序一致）。
 */
export function renderSheet(
  layout: SheetLayout,
  images: readonly CanvasImageSource[],
  background: string,
): RenderedSheet

/** canvas → PNG Blob；失败抛 Error（调用方要给用户中文原因） */
export function sheetToPngBlob(canvas: HTMLCanvasElement): Promise<Blob>
```

- 画布先铺 `background`，再逐格 `drawImage`。**两种填充方式统一走 9 参数形式**：
  `contain` 的居中留边已由版式层算进 `cell.x / cell.y / cell.width / cell.height`，
  `crop` 恒为全图，9 参数与"5 参数 + 手动偏移"逐像素等价（`sheetRender.test.ts` 用
  `contain` 的 `[0,0,2048,1024, 0,128, 512,256]` 钉住）。统一写法少一条分支，也少一处可能漂移的地方。
- 可选第 4 个参数 `{ createCanvas }` 供测试注入（与 R13 `gridSplit` 同一惯例），生产默认 `document.createElement`。
- 不修改入参、不改源图。
- 输出 `image/png`。

## 5. 保存层契约（`contact-sheet/saveSheet.ts`）

```ts
export const MAX_SHEET_PNG_BYTES = 10 * 1024 * 1024   // 与服务端 MAX_IMAGE_MB 一致
export const SHEET_TITLE_LIMIT = 128                  // 与宫格切分 GRID_TITLE_LIMIT 同值

export interface SheetSaveContext {
  binding: CanvasBinding
  sources: string[]          // 源节点 id，按拼合顺序
  canvasId: string
}

/** 打开弹窗那一刻读一次；之后每次 await 都要用 isSheetSaveContextLive 复核 */
export function readSheetSaveContext(sourceIds: readonly string[]): SheetSaveContext | null
export function isSheetSaveContextLive(context: SheetSaveContext): boolean

export type SheetSaveResult =
  | { ok: true; nodeId: string }
  | { ok: false; reason: string }

export async function saveSheetAsNode(input: {
  png: Blob
  width: number
  height: number
  title: string
  context: SheetSaveContext
}): Promise<SheetSaveResult>
```

规则：
1. `png.size > MAX_SHEET_PNG_BYTES` → `{ ok:false, reason:'拼合结果超过 10MB，请减少张数或降低格数' }`，**不上传**。
2. `title` trim 后为空 → 用 `拼合 <N> 张`；超过 128 码点按码点截断 + `…`。
3. 上传前、上传后、插入前**各复核一次** `isSheetSaveContextLive`（切画布 / 换账号 / 同账号重登都会让它失效），失效就零写入。
4. 插入的撤销粒度：**一次撤销整体移除**。实现是 `addFilledNode('image', …)`（内部一个 `edit()`）
   再跟一次 `updateNodeData({ status, assetId })`。这条成立的前提是 `status` / `assetId`
   不在 `store/canvas.ts` 的 `HISTORY_EDIT_FIELDS`（执行态不产生撤销点）——
   **已用真实 store 实测**：一次 `undo()` 节点整体消失，两次 `undo()` 才退回更早的一次标题修改。
   ⚠️ 如果有人把 `assetId` 加进 `HISTORY_EDIT_FIELDS`，这里会退化成"撤销后留下一个 idle 空节点"，
   那条用例（`saveSheet.test.ts` 的「一次撤销把新节点整体移除」）就是这条隐式依赖的报警器。
5. **不生成、不扣费**：这是本地像素合成，与 R13 宫格切分同性质。

## 6. 界面契约（主会话写）

- 入口：顶栏 `Toolbar`，**选中 2–9 个有产物的图片节点**时才出现「拼合图片」按钮（不摆禁用按钮假装有）。
  超过 9 张时按钮**整个消失**（与"不摆假按钮"同一取舍）；此时算子里仍照常显示，用户可用分两次拼合。
  混合选中时只统计图片节点，视频被忽略且不提示（数字只算图片张数）。
- 弹窗（portal）：
  - 版式：列数（2 / 3）、间距（0 / 8 / 16）、底色（黑 / 白 / 深灰）、填充方式（铺满裁切 / 完整留边）
  - 实时预览：按 `planSheet` + `renderSheet` 缩放到舞台内显示
  - 源清单：按拼合顺序列出节点标题与尺寸，不可拖动重排（顺序 = 画布顺序，规则唯一）
  - 「保存为新图片节点」：调 `saveSheetAsNode`；成功后先调 `onSaved(nodeId)` 再关窗
    （**窗口一关，里面的"已保存"就没人看得见** —— 实测这条提示从未进入 DOM，
    所以结果反馈由画布层的 `connectionNotice` 承担）；失败显示中文原因不关窗
  - Esc / 遮罩点击关闭；关闭后焦点回到入口

## 7. 修订记录（实现期，已复核）

| 编号 | 原写法 | 实际 | 理由 |
|---|---|---|---|
| V1 | §4「`contain` 走 5 参数」 | 统一 9 参数 | 语义等价，少一条分支（见 §4 说明） |
| V2 | §5「插入在**一个** `edit()` 里」 | `addFilledNode` + 执行态 `updateNodeData` | 撤销粒度实测成立；机制是"执行态不进历史"，已加警告注释 |
| V3 | §2 所有权表无 `sheetSource.ts` | 实现期新增 141 行 | 只组合既有 `fetchAssetBlobData`，未引入契约外能力；已补测试 9 例 |
| V4 | §6「成功提示 + 关窗」 | `onSaved` 回调 + 画布 `connectionNotice` | 提示要留在画布上，不能随窗口消失 |
| V5 | §6「≥2 才出现」 | 2–9，超过 9 张入口消失 | 与"不摆假按钮"一致；契约此前漏写高边界 |

## 8. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 版式 | `cd apps/client && pnpm vitest run src/canvas/contact-sheet/sheetLayout.test.ts` | exit 0；§3 九条规则逐条 |
| 渲染 | `cd apps/client && pnpm vitest run src/canvas/contact-sheet/sheetRender.test.ts` | exit 0；cover/contain 落位、底色、PNG 输出 |
| 保存 | `cd apps/client && pnpm vitest run src/canvas/contact-sheet/saveSheet.test.ts` | exit 0；§5 五条规则 |
| 界面 | `cd apps/client && pnpm vitest run src/canvas/contact-sheet/ContactSheetDialog.test.tsx` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 9. 边界

- 不改既有 9 种节点、不改 `operators.py`、不改服务端、不改计费、不改队列、不改 `EDITABLE_PARAMS`。
- 不新引入依赖（canvas 2D + `uploadImage` 都是现成的）。
- 不改宫格切分（R13）的任何行为；拼合与它是两条独立链路。
- 界面文案不承诺"智能排版"：版式是固定网格，顺序是画布顺序。
