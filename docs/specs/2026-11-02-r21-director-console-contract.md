# R21 导演台（分镜体检台）契约（主会话冻结，子代理只读）

基线：`534f51d`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 导演台做什么，不做什么

`director` 是最后一个占位节点（有渲染、无专属链路、`Dock` 不给创建、通道指向不存在的模型品类）。
LibTV 的 TV Director 是"读画布上下文 + 批量优化提示词"的对话面板；本项目**已经有**
`AgentPanel`（侧栏「对话」）承担自由对话与画布操作，再做一套对话只会重复。

所以导演台走另一条路：**在生成之前把整组镜头体检一遍，并把能归一的地方一键归一**。

| 做 | 不做 |
|---|---|
| 读画布现有分镜结构，逐镜列出问题（缺提示词 / 缺运动描述 / 缺配音台词 / 缺统一设定 / 参考图不一致 / 镜头没成组） | 不调模型、不生成、不扣费 |
| 一键批量修复：补默认运动描述、补统一设定、统一音色、统一参考图 | 不自动改用户写好的非空内容 |
| 修复前给出**逐条计划**（改哪些节点、改成什么），确认后才写 | 不做"AI 自动导演剧本"这类需要模型能力的功能 |

理由与 R20 相同：本项目还没有真实供应商成功调用记录（preflight F1 红），
凡是"点了要靠模型"的能力都无法验证；而体检 + 归一完全是确定性逻辑，可以逐条测。

## 1. 文件所有权（写者唯一）

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`Dock.tsx`、`Dock.test.tsx`、`store/canvas.ts`、`nodes/DirectorNode.tsx`、最终门禁 |
| 子代理 `director-inspect` | `apps/client/src/canvas/director/inspect.ts`、`inspect.test.ts` |
| 子代理 `director-fix` | `apps/client/src/canvas/director/fixes.ts`、`fixes.test.ts` |
| 主会话（或 `director-ui`） | `apps/client/src/canvas/director/DirectorPanel.tsx`、`.css`、`.test.tsx` |

## 2. 体检层契约（`canvas/director/inspect.ts`）

纯函数：不读 store、不发请求、不改入参。输入就是画布的 `nodes / edges / groups`。

```ts
import type { Edge } from '@xyflow/react'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'

/** 一条体检发现 */
export interface DirectorFinding {
  /** 稳定的问题类型，界面按它分组、测试按它断言 */
  code: FindingCode
  /** 严重度：blocker = 现在生成一定出问题；warn = 出来会不一致 */
  severity: 'blocker' | 'warn'
  /** 中文一句话，能直接显示 */
  message: string
  /** 涉及的节点 id（0..n 个）；界面据此"定位回画布" */
  nodeIds: string[]
  /** 所属镜头（没成组的发现用 null） */
  groupId: string | null
}

export type FindingCode =
  | 'group_skipped'          // 分组没能构成镜头（复用 rows.ts 的跳过原因）
  | 'missing_image_prompt'   // 图片节点没有提示词
  | 'missing_video_motion'   // 视频节点没有运动描述
  | 'missing_audio_text'     // 有音频节点但台词为空
  | 'missing_context'        // 图片提示词里没有统一设定（无【设定】段）
  | 'refs_inconsistent'      // 同组内外参考图不一致
  | 'no_video_node'          // 只有图片、没有视频镜头
  | 'ungrouped_image'        // 画布上有图片节点不属于任何镜头组

export interface DirectorReport {
  findings: DirectorFinding[]
  /** 统计：总镜头数、有 blocker 的镜头数等，界面顶部一句话概览 */
  summary: {
    shots: number
    skipped: number
    blockers: number
    warnings: number
    /** 参与体检的图片节点数 */
    images: number
  }
}

export function inspectCanvas(input: {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
}): DirectorReport
```

### 规则（确定性，逐条要测）

1. **镜头认定复用** `storyboard-table/rows.ts` 的 `deriveRows`：不另写一套派生规则。
   被 `deriveRows` 跳过的分组 → 一条 `group_skipped`（`severity: 'warn'`，message 用它的 reason）。
2. 每个镜头（`deriveRows` 出来的 row）依次检查：
   - `imagePrompt.trim()` 为空 → `missing_image_prompt`（blocker，`nodeIds: [imageNodeId]`）
   - 有视频节点且 `videoPrompt.trim()` 为空 → `missing_video_motion`（blocker）
   - 有音频节点且 `audioPrompt.trim()` 为空 → `missing_audio_text`（warn）
   - 图片提示词里**不含统一设定标记** → `missing_context`（warn）。标记由 §3 定义。
   - 该组所有含 `refAssetIds` 的节点，参考图集合**不完全一致** → `refs_inconsistent`（warn，
     `nodeIds` 列出所有不一致的节点）
   - 没有视频节点 → `no_video_node`（warn）
3. 画布上 kind 为 `image`、且不属于任何 `deriveRows` 成功镜头组的节点 →
   `ungrouped_image`（warn）。`character` 节点**不算**（它是角色卡，本来就不成组）。
4. 排序：blocker 在前，同严重度按 `groupId`（null 最后）→ `code` → `nodeIds[0]` 升序，保证稳定。
5. `summary.shots = deriveRows().rows.length`、`skipped = skipped.length`、
   `blockers/warnings` 按 findings 计数、`images` = 输入里 kind==='image' 的节点数。
6. 空画布 → 全 0，`findings: []`，不报错。

## 3. 统一设定标记（`director/fixes.ts` 导出，inspect 复用）

```ts
export const CONTEXT_MARK = '【统一设定】'
export function hasContextMark(prompt: string): boolean
```

- 判定：`prompt.includes(CONTEXT_MARK)`。剧本的 `【角色：X】` 与它互不干扰。
- `inspect` 必须 import 这个函数，**不要自己写一份 `includes`**（两处口径会漂）。

## 4. 修复层契约（`canvas/director/fixes.ts`）

纯函数：产出"要改成什么"，不写 store。

```ts
export type FixKind = 'fill_motion' | 'fill_context' | 'unify_voice' | 'unify_refs'

export interface FixRequest {
  kind: FixKind
  /** fill_context 用的统一设定正文（trim 后为空则该项不可用） */
  context?: string
  /** unify_voice 用的音色 id */
  voice?: string
  /** unify_refs 用的参考图 id 列表（0..3） */
  refAssetIds?: readonly string[]
}

export interface FixChange {
  nodeId: string
  title: string
  /** 只含真正变化的键 */
  patch: { prompt?: string; voice?: string; refAssetIds?: string[] }
  /** 一句话说明这次改了什么，给预览用 */
  note: string
}

export type FixResult =
  | { ok: true; changes: FixChange[]; skipped: { nodeId: string; title: string; reason: string }[] }
  | { ok: false; reason: string }

export function planFixes(
  input: { nodes: readonly CanvasNode[]; edges: readonly Edge[]; groups: readonly CanvasGroup[] },
  request: FixRequest,
): FixResult
```

### 规则（逐条要测）

- `fill_motion`：只对**镜头内**的视频节点生效，且 `prompt.trim()` 为空才补
  （`DEFAULT_STORYBOARD_MOTION`，从 `storyboard/planner` import，**不要另写一句**）。
  已有非空运动描述的节点进 `skipped`，`reason: '已有运动描述，未覆盖'`。
- `fill_context`：只对**镜头内**的图片节点生效，且 `!hasContextMark(prompt)` 才追加
  `'\n\n' + CONTEXT_MARK + '\n' + context`；追加后超过 `PARAM_PROMPT_MAX`（4000，从
  `store/graphCodec` import）→ 该节点进 `skipped`，`reason` 说明会超上限。
  `context` trim 后为空 → 整体 `{ ok: false, reason: '统一设定是空的，先写一句再统一' }`。
- `unify_voice`：只对**镜头内**的音频节点生效；`voice` 为空 → 整体失败。
  已等于目标音色的进 `skipped`（`reason: '音色已经是这个'`）。
- `unify_refs`：只对**图片**节点（镜头内 + 未成组的图片都算？**只算镜头内的图片**）生效；
  已与目标完全一致（同序同内容）进 `skipped`；`refAssetIds` 超过 3 → 整体失败。
- `changes` 只包含 `patch` 非空的项；`patch` 只含真正变化的键。
- 全部 `skipped` 且无变化 → `{ ok: true, changes: [], skipped }`，不是错误。

## 5. store 动作（`store/canvas.ts`，主会话写）

```ts
/** 把导演台算出的修复计划写回画布；整批一次 edit（一条撤销） */
applyFixes: (changes: readonly FixChange[]) => { applied: number; message?: string }
```

- 空数组 → `{ applied: 0, message: '没有需要修改的节点' }`
- 逐条 `updateNodeData`，与 R19 `applyCharacter` 同一套写法（只写 patch 里的键）

## 6. 界面（`director/DirectorPanel.tsx`）

- 顶部概览：「N 个镜头 · M 个必须先修 · K 个提醒」
- 发现列表：按 severity 分组，每条显示 message + `定位` 按钮（把 `nodeIds[0]` 交给既有节点焦点通道）
- 修复区：四个动作各一个按钮 + 各自需要的输入
  - 补运动描述（无输入）
  - 补统一设定（多行输入，显示码点计数）
  - 统一音色（下拉，候选 = 目录里 audio 模型 voices 合并去重）
  - 统一参考图（当前选中图片节点的参考图？不 —— 用"从素材库选"最多 3 张）
- 每次点按钮 → `planFixes` → **先在面板里列出将改哪些节点、改成什么** → 用户点「应用」才写
- 应用后提示「已修改 N 个节点（可撤销）」，并刷新体检报告
- 不生成、不扣费

## 7. Dock 入口

`Dock.tsx` 第 8 个入口：`{ kind: 'director', label: '导演台', hint: '体检 · 批量归一', icon: 'text' }`。

## 8. 生成通道

`MODEL_CHANNEL.director = 'text'`（导演台可让文本模型写"导演阐述"类内容），
两侧各加一行（`packages/shared/src/nodeKind.ts`、`apps/server/app/node_kinds.py`），与服务端用例同步。

## 9. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 体检 | `cd apps/client && pnpm vitest run src/canvas/director/inspect.test.ts` | exit 0；§2 六条规则逐条 |
| 修复 | `cd apps/client && pnpm vitest run src/canvas/director/fixes.test.ts` | exit 0；§4 四类逐条 + 三个整体失败 |
| 面板 | `cd apps/client && pnpm vitest run src/canvas/director/DirectorPanel.test.tsx` | exit 0 |
| 通道 | `cd packages/shared && pnpm vitest run src/nodeKind.test.ts`；`cd apps/server && .venv/bin/python -m pytest tests/test_node_kinds.py -q` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 10. 边界

- 不改既有 9 种节点行为；不改 `deriveRows`（只复用）。
- 不调模型、不生成、不扣费、不发请求。
- 不覆盖用户已写好的非空内容（超出可修复范围的只报告，不自动改）。
- `character` 节点不参与"未成组图片"判定。
