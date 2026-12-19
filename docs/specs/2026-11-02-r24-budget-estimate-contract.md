# R24 生产预算预估（整条链成本）契约（主会话冻结，子代理只读）

基线：`f30efd7`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

一条 12 镜的短剧要跑：12 张图 + 12 条视频 + 12 段配音。用户在点「批量生成」之前
**没有任何地方告诉他这要花多少积分**——每个节点只显示自己那一项的价格，
用户要自己加 36 次，还得记住哪个模型是免费通道。余额不够时是跑到一半才失败。

本轮做**只读预估**：把整条链要花的积分算出来，和当前两个钱包对照，缺多少说清楚。
不扣费、不提交、不改任何节点。

## 1. 文件所有权

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`StoryboardTableDialog.tsx` 接线、最终门禁 |
| 子代理 `budget-core` | `apps/client/src/canvas/budget/estimate.ts`、`estimate.test.ts` |

## 2. 纯函数契约（`canvas/budget/estimate.ts`）

```ts
import type { ModelDto } from '@/api/client'
import type { StoryboardTableModel } from '@/canvas/storyboard-table/rows'

/** 一条链里的三种花钱通道 */
export type CostChannel = 'image' | 'video' | 'audio'

export interface ChannelCost {
  channel: CostChannel
  /** 参与估算的条目数（= 有多少个镜头需要这个通道） */
  count: number
  /** 每个条目的积分（同一通道内可能不同：不同镜头选了不同模型） */
  /** 合计积分 */
  credits: number
  /** 有任何一个条目用的是「按用量结算」的模型（预扣值不等于最终花费） */
  metered: boolean
  /** 有任何一个条目找不到可用模型（这时 credits 不可信，界面要说明） */
  missing: number
}

export interface BudgetEstimate {
  /** 按通道拆开，顺序固定 image → video → audio */
  channels: ChannelCost[]
  /** 合计积分（只统计能算出来的） */
  total: number
  /** 缺模型的条目总数：> 0 时 total 是下限，不是准确值 */
  missing: number
  /** 有多少条目走免费通道（免费积分结算，不扣付费钱） */
  freeItems: number
  /** 付费通道要花的积分 */
  paid: number
  /** 免费通道要花的免费积分 */
  freeCredits: number
}

/**
 * 从分镜表模型 + 模型目录估算整条链成本。
 *
 * @param preferFree 优先用免费通道模型（默认 true：目录里有免费的就按免费的算）
 */
export function estimateStoryboardBudget(
  model: StoryboardTableModel,
  models: readonly ModelDto[],
  options?: { preferFree?: boolean },
): BudgetEstimate
```

### 规则（逐条要测）

1. **只统计"还没做"的条目**：某个镜头的对应节点已经有 `assetId`（已生成）→ **不计入**
   该通道（用户不会为已存在的产物再付一次钱）。三个通道分别判断：
   图片看 `imageAssetId`、视频看 `videoAssetId`、配音看 `audioAssetId`。
2. **没有对应节点的镜头不进该通道**：例如镜头没有视频节点（`videoNodeId === null`）
   → 视频通道不计这一镜；没有音频节点 → 配音通道不计。`count` 反映真实条目数。
3. **模型选择**：每个条目用**节点自己记着的模型**（`row.imageModelId` 之类）。
   如果模型目录里找不到（下架 / 空）→ 按目录里该通道的默认模型估（与
   `store/canvas.ts` 的 `defaultModelFor` 同口径：积分升序 → id 升序取第一条）；
   连默认都没有 → `missing++`，该条目不贡献积分，**不要按 0 算**。
   > `StoryboardTableRow` 目前只暴露了 `audioModelId`。图片/视频的模型 id **不在 row 上**——
   > 所以 `estimateStoryboardBudget` 增加第三个入参 `options.modelOf?: (nodeId: string) => string | undefined`，
   > 由调用方从 store 里按节点 id 取。**签名以本文件为准**：
   > `options?: { preferFree?: boolean; modelOf?: (nodeId: string) => string | undefined }`
4. **免费通道**：`model.is_free === true` → 计入 `freeItems` 与 `freeCredits`
   （用 `free_credit_rate ?? 1`），**不计入** `paid`。
5. **按用量结算**（`cost_unit === 'per_1m_token'` 之类）：预扣值仍计入 `credits`，但该通道
   `metered = true`，界面要写「按用量最终结算，预扣 N」。不猜最终金额。
6. 顺序固定 `image → video → audio`；三个通道即使 `count === 0` 也要出现（界面按位置渲染）。
7. 空模型（0 个镜头）→ 全 0、三个通道 `count: 0`、`missing: 0`。
8. 纯函数：不改入参、不读 store、不发请求。

## 3. 界面接线（主会话）

分镜表顶部 `sbt-summary` 附近加一行只读预估：

- 文案：`预计 48 积分（图 12 · 视频 24 · 配音 12）`；
  有付费/免费拆分时追加 `付费 36 / 免费 12`；
  有 `metered` 通道时追加 `（文本类按用量最终结算）`；
  有 `missing > 0` 时追加 `；N 项找不到可用模型，实际会更贵`。
- 与钱包对照：付费积分不足 → 追加「付费余额差 N」，并且**只提示不禁用**
  （预估是参考值，最终以服务端结算为准；禁用会挡住用户自己判断）。

## 4. 验收

| 项 | 命令 | 预期 |
|---|---|---|
| 纯函数 | `cd apps/client && pnpm vitest run src/canvas/budget/estimate.test.ts` | exit 0；§2 八条逐条 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 5. 边界

- **不扣费、不提交、不改节点**；纯只读。
- 不预估文本节点的 token 费用（按用量，猜不了）；只标 `metered`。
- 不把预估写进任何 store 字段（它是派生值，存下来必然与真实目录漂移）。
- 不新增依赖。
