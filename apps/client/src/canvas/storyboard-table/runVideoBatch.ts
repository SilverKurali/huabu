import {
  compareVideoBatchSnapshot,
  deriveVideoBatchSnapshot,
  videoBusyReasonOf,
  type VideoBatchPlan,
  type VideoBatchPlanItem,
  type VideoBatchSnapshot,
} from './videoBatch'
import {
  runMediaBatch,
  type MediaBatchAdapter,
  type MediaBatchOutcome,
  type MediaBatchRunnerDeps,
} from './runMediaBatch'

/**
 * 分镜视频批量生成的执行器。
 *
 * 复用 `runMediaBatch` 的受护内核（与 R9 图片批量同一份锁/幂等/上下文护栏），
 * 只做视频这一层的适配：
 * - 目标节点是本镜**视频节点**（不是图片节点：提交前 derive 还会再核一次节点类型）；
 * - 快照含源图片的产物/状态/任务号 —— 源图重新生成或开始生成，这一镜就跳过；
 * - 只提交选中视频节点自己的模型/提示词/引用，绝不自动跑图片/配音/其它节点。
 */

export type VideoBatchRunnerDeps = MediaBatchRunnerDeps
export type VideoBatchOutcome = MediaBatchOutcome

/** 视频批量的适配器：把内核的通用步骤映射到"本镜视频节点 + 本镜图片输入" */
export const videoBatchAdapter: MediaBatchAdapter<VideoBatchSnapshot, VideoBatchPlanItem> = {
  noun: '视频',
  targetNodeId: (item) => item.videoNodeId,
  derive: (item, graph) => deriveVideoBatchSnapshot({
    groupId: item.groupId,
    videoNodeId: item.videoNodeId,
    nodes: graph.nodes,
    edges: graph.edges,
    groups: graph.groups,
  }),
  compare: compareVideoBatchSnapshot,
  // 与候选/确认同一口径：目标视频或本镜配音在跑都跳过这一镜（只跳过，不停止整批）
  busyReason: (snapshot) => {
    const busy = videoBusyReasonOf(snapshot)
    return busy ? `${busy}，已跳过（避免重复提交与重复扣费）` : ''
  },
  payload: (item) => ({
    modelKey: item.model.key,
    prompt: item.prompt,
    referenceIds: item.referenceIds,
  }),
  wallet: (item) => ({ is_free: item.model.isFree, free_credit_rate: item.model.freeCreditRate }),
}

export async function runVideoBatch(
  plan: VideoBatchPlan,
  deps: VideoBatchRunnerDeps,
): Promise<VideoBatchOutcome> {
  return runMediaBatch(plan, deps, videoBatchAdapter)
}
