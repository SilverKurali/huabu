import {
  compareImageBatchSnapshot,
  deriveImageBatchSnapshot,
  type ImageBatchPlan,
  type ImageBatchPlanItem,
  type ImageBatchSnapshot,
} from './imageBatch'
import {
  runMediaBatch,
  type MediaBatchAdapter,
  type MediaBatchOutcome,
  type MediaBatchRunnerDeps,
} from './runMediaBatch'

/**
 * 分镜图片批量生成的执行器（R9 的对外入口）。
 *
 * 受护逻辑已经抽到 `runMediaBatch`（图片与视频共用同一份），这里只留
 * 图片批量的那一层适配：目标节点是本镜图片节点、快照是本镜图片的参数、
 * 提交内容是本镜图片的模型/提示词/引用。行为与 R9 逐字一致：
 * - 只提交选中的 image 节点，不自动跑上游/视频/音频；
 * - 每一镜轮到之前重新核对，漂移就跳过；
 * - 结果未确认时不重试、不伪造终态。
 */

/** 图片批量的适配器：把内核的通用步骤映射回"图片节点"的语义 */
export const imageBatchAdapter: MediaBatchAdapter<ImageBatchSnapshot, ImageBatchPlanItem> = {
  noun: '图片',
  targetNodeId: (item) => item.imageNodeId,
  derive: (item, graph) => deriveImageBatchSnapshot({
    groupId: item.groupId,
    imageNodeId: item.imageNodeId,
    nodes: graph.nodes,
    edges: graph.edges,
    groups: graph.groups,
  }),
  compare: compareImageBatchSnapshot,
  busyReason: (snapshot) => (
    snapshot.taskId || snapshot.status === 'running' || snapshot.status === 'queued'
      ? '正在生成中，已跳过（避免重复提交与重复扣费）'
      : ''
  ),
  payload: (item) => ({
    modelKey: item.model.key,
    prompt: item.prompt,
    referenceIds: item.referenceIds,
  }),
  wallet: (item) => ({ is_free: item.model.isFree, free_credit_rate: item.model.freeCreditRate }),
}

/** R9 的名字原样保留：面板 / runnerStore / 旧测试都还按它调用 */
export type ImageBatchRunnerDeps = MediaBatchRunnerDeps
export type ImageBatchOutcome = MediaBatchOutcome

export async function runImageBatch(
  plan: ImageBatchPlan,
  deps: ImageBatchRunnerDeps,
): Promise<ImageBatchOutcome> {
  return runMediaBatch(plan, deps, imageBatchAdapter)
}
