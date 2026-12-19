# R25 分镜生产线条（Pipeline Strip）契约（主会话冻结，子代理只读）

基线：`23a4ef9`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

分镜表已经有三个批量入口（批量生成图片 / 批量生成视频 / 批量生成配音），R24 又给了
整条链的预算。但用户仍然要靠自己回答三个问题：

1. **现在卡在哪一步**？（12 镜里 9 个有图、3 个有视频、0 个配音）
2. **下一步该点哪个按钮**？
3. **这一步要花多少钱**？

这三个问题都是纯派生的，不该让人用眼睛数。本轮在分镜表顶部加一条**生产线**：
三段（图 → 视频 → 配音）各自显示进度与花费，并把"下一步"高亮出来。

不自己执行生成（三个批量入口已经存在，而且各自带着模型确认、预算确认、停止与续跑逻辑；
再写一套执行只会分叉）。这里只负责**看清 + 跳过去**。

## 1. 文件所有权

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`StoryboardTableDialog.tsx` / `.css` 接线、最终门禁 |
| 子代理 `pipeline-core` | `apps/client/src/canvas/storyboard-table/pipeline.ts`、`pipeline.test.ts` |

## 2. 纯函数契约（`storyboard-table/pipeline.ts`）

```ts
import type { YourBudgetEstimate } from '@/canvas/budget/estimate'
import type { StoryboardTableModel } from './rows'

export type PipelineStage = 'image' | 'video' | 'audio'

/** 阶段顺序就是用户的生产顺序，固定不变 */
export const STAGE_ORDER = ['image', 'video', 'audio'] as const

export interface StageProgress {
  stage: PipelineStage
  /** 这个阶段一共要做多少个（= 表里需要该阶段的镜头数） */
  total: number
  /** 已经有产物的个数 */
  done: number
  /** 还差多少（total - done） */
  pending: number
  /** 是否全部完成（total > 0 且 pending === 0） */
  complete: boolean
}

export interface PipelinePlan {
  stages: StageProgress[]
  /**
   * 下一步该做的阶段：
   * - 按 `STAGE_ORDER` 找第一个 `pending > 0` 的；
   * - 全部完成或表里一个镜头都没有 → null。
   */
  next: PipelineStage | null
  /** 全部完成（至少有一个镜头，且三段都 complete） */
  allComplete: boolean
  /** 表里一个镜头都没有 */
  empty: boolean
}

/**
 * 从分镜表模型派生生产线进度。
 *
 * 刻意**不接收预算**：预算是 R24 的 `estimateStoryboardBudget`，界面自己按阶段合并，
 * 这里只管"做了多少、还差多少"。两件事分开才各自可测。
 */
export function planPipeline(model: StoryboardTableModel): PipelinePlan
```

### 规则（逐条要测）

1. **`total` 的口径**：
   - `image`：表里**每一个**镜头都算（一个镜头必有一张图，`imageNodeId` 是必填的）
   - `video`：只算 `videoNodeId !== null` 的镜头（纯图片分镜本来就没有视频节点）
   - `audio`：只算 `audioNodeId !== null` 的镜头（没建配音节点的不算缺配音）
2. **`done` 的口径**：对应节点 `assetId` 非空即为已完成
   （`imageAssetId` / `videoAssetId` / `audioAssetId`）。
3. `pending = total - done`，恒 ≥ 0（`done` 不可能超过 `total`，但要防御性 `Math.max(0, …)`）。
4. `complete = total > 0 && pending === 0`。**`total === 0` 不算完成**——
   "没有视频节点"和"视频都做完了"是两件完全不同的事，不能都显示成绿色对勾。
5. `next`：按 `image → video → audio` 顺序找第一个 `pending > 0` 的阶段。
6. `allComplete`：至少有一个镜头（`empty === false`）且三段都 `complete`。
7. `empty`：`model.rows.length === 0`。此时三段 `total/done/pending` 全 0、`complete` 全 false、`next === null`。
8. 纯函数：不改入参、不读 store、不发请求。

## 3. 界面接线（主会话）

`StoryboardTableDialog` 顶部（预算行下方）加一条生产线：

- 三个 chip，按 `STAGE_ORDER` 顺序：`图片 9/12 · 24 积分`、`视频 3/12 · 180 积分`、`配音 0/12 · 12 积分`。
  - 积分来自 R24 的 `estimateStoryboardBudget`：该通道 `credits`。
  - `complete` 的 chip 打勾样式；`total === 0` 的 chip 显示 `—`（不显示 `0/0`）。
  - `next` 那个 chip 高亮，并在后面标一句「下一步」。
- 点 chip → 调用既有的 `requestBatch(stage)`（三个批量入口共用同一条通道，**不要新写执行逻辑**）。
  - `total === 0` 的 chip 禁用（点进去也没有可选项）。
- 预算为 0（都做完了）时不显示积分，只显示进度。

## 4. 验收

| 项 | 命令 | 预期 |
|---|---|---|
| 纯函数 | `cd apps/client && pnpm vitest run src/canvas/storyboard-table/pipeline.test.ts` | exit 0；§2 八条逐条 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 5. 边界

- 不自己执行生成、不扣费、不改节点。
- 不改三个批量入口的任何行为（只调用 `requestBatch`）。
- 不把进度写进 store（派生值）。
- 不新增依赖。
