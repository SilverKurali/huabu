import type { StoryboardTableModel, StoryboardTableRow } from './rows'

/**
 * 分镜生产线：把"这张表做到哪一步了"从行数据里**派生**出来（R25 契约 §2）。
 *
 * 只回答两个问题：每个阶段要做多少个、已经做出几个，以及下一步该做哪段。
 * 刻意不接收预算 —— 预算是 R24 的 `estimateStoryboardBudget`，界面自己按阶段合并；
 * 进度和钱分开算，才各自可测、也不会因为模型目录变动让进度跟着跳。
 *
 * 边界：不读 store、不发请求、不改入参；同样输入永远同样输出，可以在每次渲染时直接算。
 */

/** 一条生产线上的三段；顺序就是用户的生产顺序，固定不变 */
export type PipelineStage = 'image' | 'video' | 'audio'

/** 阶段顺序就是用户的生产顺序，固定不变 */
export const STAGE_ORDER = ['image', 'video', 'audio'] as const

export interface StageProgress {
  stage: PipelineStage
  /** 这个阶段一共要做多少个（= 表里需要该阶段的镜头数） */
  total: number
  /** 已经有产物的个数 */
  done: number
  /** 还差多少（total - done，恒 ≥ 0） */
  pending: number
  /** 是否全部完成（total > 0 且 pending === 0） */
  complete: boolean
}

export interface PipelinePlan {
  /** 按 `STAGE_ORDER` 排好，位置即生产顺序，界面不要重排 */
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
 * 产物 id 是否算"有"。
 *
 * 空串要当成没有：服务端回读的脏数据、以及历史上"清空但没删字段"的节点都出现过长
 * 度为 0 的 assetId，把它算成已完成会让进度条虚高、用户以为已经扣过钱出过东西了。
 */
function hasAsset(assetId: string | undefined): boolean {
  return typeof assetId === 'string' && assetId.trim().length > 0
}

/**
 * 单段的进度。
 *
 * `total` 和 `done` 的口径刻意分开记：
 * - `total` 看的是"这个镜头**有没有**该阶段的节点"（图片节点必填，视频/配音可选）；
 * - `done` 只看产物本身，不再回头问节点还在不在。
 *
 * 为什么要分开：视频/配音节点是可选的，"没有视频节点"和"视频都做完了"是两件完全
 * 不同的事。反过来，节点被删掉而 assetId 残留时，`done` 会大于 `total` —— 这种
 * 脏数据在这里表现为 `pending` 被夹到 0（而不是负数），由 `complete` 的 `total > 0`
 * 那条兜住，界面不会把它显示成绿色对勾。
 */
function countStage(stage: PipelineStage, rows: readonly StoryboardTableRow[]): StageProgress {
  let total = 0
  let done = 0
  for (const row of rows) {
    if (stage === 'image') {
      // 图片节点是每个镜头的必备件：表里有一行，就一定欠一张图
      total += 1
      if (hasAsset(row.imageAssetId)) done += 1
    } else if (stage === 'video') {
      if (row.videoNodeId !== null) total += 1
      if (hasAsset(row.videoAssetId)) done += 1
    } else {
      if (row.audioNodeId !== null) total += 1
      if (hasAsset(row.audioAssetId)) done += 1
    }
  }
  const pending = Math.max(0, total - done)
  return { stage, total, done, pending, complete: total > 0 && pending === 0 }
}

/**
 * 从分镜表模型派生生产线进度。
 *
 * 刻意**不接收预算**：预算是 R24 的 `estimateStoryboardBudget`，界面自己按阶段合并，
 * 这里只管"做了多少、还差多少"。两件事分开才各自可测。
 */
export function planPipeline(model: StoryboardTableModel): PipelinePlan {
  const stages = STAGE_ORDER.map((stage) => countStage(stage, model.rows))
  const empty = model.rows.length === 0
  const next = stages.find((stage) => stage.pending > 0)?.stage ?? null
  // 没有镜头时下一段必然是 null，但 allComplete 还要单独挡住：三段都"没欠东西"
  // 不等于这条片子做完了，空表不能亮绿灯
  const allComplete = !empty && stages.every((stage) => stage.complete)
  return { stages, next, allComplete, empty }
}
