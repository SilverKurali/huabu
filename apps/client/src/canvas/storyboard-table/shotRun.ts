import type { StoryboardTableRow } from './rows'

/**
 * 「跑这一镜」要提交哪些节点。
 *
 * 分镜表里每一行是一个镜头（图 + 可选视频 + 可选配音）。用户想要的是"这一镜全跑完"，
 * 而不是分别点三次批量面板。运行器本身支持 `run(only)` 只跑指定节点，
 * 所以这里只回答一个问题：**这一镜有哪些节点该跑、哪些跑不了、为什么**。
 *
 * 不判断"有没有模型"就提交会怎样：运行器的 `canRun` 会把这些节点跳过，
 * 结果是一个都不跑、进度条一闪而过，用户看不出发生了什么。所以这里提前说明。
 */

export type ShotChannel = 'image' | 'video' | 'audio'

export interface ShotRunPlan {
  /** 该提交的节点 id，顺序固定 image → video → audio（与生产顺序一致） */
  nodeIds: string[]
  /** 已经有产物、跳过不跑的通道 */
  done: ShotChannel[]
  /** 没有对应节点的通道（纯图片分镜没有视频） */
  absent: ShotChannel[]
  /** 跑不了的通道及原因（中文，直接显示） */
  blockers: { channel: ShotChannel; reason: string }[]
  /** 一个都不跑时的总原因；能跑时为空串 */
  message: string
}

/** 通道 → 该通道在 row 上的节点 id 与产物字段 */
const CHANNELS: { channel: ShotChannel; nodeId: (row: StoryboardTableRow) => string | null; assetId: (row: StoryboardTableRow) => string | undefined }[] = [
  { channel: 'image', nodeId: (row) => row.imageNodeId, assetId: (row) => row.imageAssetId },
  { channel: 'video', nodeId: (row) => row.videoNodeId, assetId: (row) => row.videoAssetId },
  { channel: 'audio', nodeId: (row) => row.audioNodeId, assetId: (row) => row.audioAssetId },
]

const CHANNEL_LABEL: Record<ShotChannel, string> = {
  image: '图片', video: '视频', audio: '配音',
}

/**
 * 算一个镜头的运行计划。
 *
 * @param hasModel 该节点是否已经选了模型（由调用方从 store 里查）。
 *                 没选模型的节点运行器会跳过，所以这里直接判成 blocker 而不是交给运行器。
 * @param running  该镜头是否正被别的批次占用（忙的节点不能重复提交）
 */
export function planShotRun(
  row: StoryboardTableRow,
  options: { hasModel: (nodeId: string) => boolean; busy?: boolean },
): ShotRunPlan {
  const nodeIds: string[] = []
  const done: ShotChannel[] = []
  const absent: ShotChannel[] = []
  const blockers: { channel: ShotChannel; reason: string }[] = []

  for (const entry of CHANNELS) {
    const nodeId = entry.nodeId(row)
    if (!nodeId) {
      absent.push(entry.channel)
      continue
    }
    if (entry.assetId(row)) {
      done.push(entry.channel)
      continue
    }
    if (options.busy) {
      blockers.push({ channel: entry.channel, reason: '这一镜正在生成中，等它跑完' })
      continue
    }
    if (!options.hasModel(nodeId)) {
      blockers.push({ channel: entry.channel, reason: `${CHANNEL_LABEL[entry.channel]}节点还没选模型` })
      continue
    }
    nodeIds.push(nodeId)
  }

  let message = ''
  if (nodeIds.length === 0) {
    if (blockers.length > 0) {
      // 有东西该跑但跑不了：把第一条原因说清楚，别只说"不能跑"
      message = blockers.map((item) => item.reason).join('；')
    } else if (done.length > 0) {
      message = '这一镜的产物都齐了，没有要跑的'
    } else {
      message = '这一镜还没有可运行的节点'
    }
  }

  return { nodeIds, done, absent, blockers, message }
}

/** 一镜里最小的可运行集合（至少一个通道能跑）才允许点按钮 */
export function canRunShot(plan: ShotRunPlan): boolean {
  return plan.nodeIds.length > 0
}
