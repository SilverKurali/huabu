import {
  audioBusyReasonOf,
  compareAudioBatchSnapshot,
  deriveAudioBatchSnapshot,
  type AudioBatchPlan,
  type AudioBatchPlanItem,
  type AudioBatchSnapshot,
} from './audioBatch'
import {
  runMediaBatch,
  type MediaBatchAdapter,
  type MediaBatchOutcome,
  type MediaBatchRunnerDeps,
} from './runMediaBatch'

/**
 * 分镜配音批量生成的执行器。
 *
 * 复用 `runMediaBatch` 的受护内核（与 R9 图片、R10 视频同一份串行/幂等/上下文护栏），
 * 只做配音这一层的适配：
 * - 目标节点是本镜**音频节点**（不是图片/视频：提交前 derive 还会再核一次节点类型）；
 * - 提交内容是本镜音频节点自己的台词与音色，`voice` 原样传给 `generate`；
 * - 快照含同组图片/视频的产物与忙态 —— 不含正文引用的镜头才进批次，执行时再判一次；
 * - 只提交选中的音频节点，绝不自动跑上游或其它类型节点，也不改任何节点参数。
 */

export type AudioBatchRunnerDeps = MediaBatchRunnerDeps
export type AudioBatchOutcome = MediaBatchOutcome

/** 配音批量的适配器：把内核的通用步骤映射到"本镜音频节点 + 本镜台词/音色" */
export const audioBatchAdapter: MediaBatchAdapter<AudioBatchSnapshot, AudioBatchPlanItem> = {
  noun: '配音',
  targetNodeId: (item) => item.audioNodeId,
  derive: (item, graph) => deriveAudioBatchSnapshot({
    groupId: item.groupId,
    audioNodeId: item.audioNodeId,
    nodes: graph.nodes,
    edges: graph.edges,
    groups: graph.groups,
    // 执行期用**确认时冻结的**真实音色目录：运行中目录变化不该凭空作废已付费批次
    voices: item.model.voices,
  }),
  compare: compareAudioBatchSnapshot,
  // 与候选/确认同一口径：配音自己或同组图片/视频在跑都跳过这一镜（只跳过，不停止整批）
  busyReason: (snapshot) => {
    const busy = audioBusyReasonOf(snapshot)
    return busy ? `${busy}，已跳过（避免重复提交与重复扣费）` : ''
  },
  payload: (item) => ({
    modelKey: item.model.key,
    prompt: item.prompt,
    referenceIds: item.referenceIds,
    // 音色原样传；确认时已按真实目录校验过，这里绝不替换/补默认值
    ...(item.voice ? { voice: item.voice } : {}),
  }),
  wallet: (item) => ({ is_free: item.model.isFree, free_credit_rate: item.model.freeCreditRate }),
}

export async function runAudioBatch(
  plan: AudioBatchPlan,
  deps: AudioBatchRunnerDeps,
): Promise<AudioBatchOutcome> {
  return runMediaBatch(plan, deps, audioBatchAdapter)
}
