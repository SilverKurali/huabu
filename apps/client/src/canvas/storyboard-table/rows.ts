import type { NodeStatus } from '@huabu/shared'
import type { Edge } from '@xyflow/react'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

/**
 * 分镜表：从**已保存**的分组/节点/连线派生镜头行。
 *
 * 派生规则刻意收得很窄 —— 只有"分组明确包含 1 个图片节点、可选 1 个视频节点，
 * 且两个节点之间真的有一条 image → video 连线"的分组才算一个镜头：
 *
 * - 成员来自 `group.memberIds`（显式成员），绝不用"中心点落在框里"的旧兜底去猜；
 * - 成员必须都存在、不能重复、也不能同时被另一个分组认领；
 * - 一个镜头最多一个视频节点；图片与视频节点之外的类型一律不算镜头；
 * - 任何一条不满足就**整组跳过**并给出原因，绝不猜、绝不改节点。
 *
 * 排序按分组 y、x、id，只影响列表顺序 —— 不改画布、不写 store。
 */

export interface StoryboardTableRow {
  groupId: string
  /** 镜头名（分组名），直接来自用户的命名 */
  name: string
  /** 表内序号：1 起，只在列表里有意义 */
  order: number
  imageNodeId: string
  videoNodeId: string | null
  /** 图片提示词是完整已保存内容（含统一设定），不裁剪、不拆分 */
  imagePrompt: string
  videoPrompt: string
  imageStatus: NodeStatus
  videoStatus: NodeStatus | null
  imageAssetId?: string
  videoAssetId?: string
  imageTaskId?: string
  videoTaskId?: string
  /**
   * 配音（可选 1 个音频节点）。
   *
   * 台词就是那个 **audio 节点的已保存 prompt**：不另存一份表内草稿，
   * 所以关掉窗口再打开看到的永远是节点上真实的台词，而不是"上次输入过什么"。
   * 模型/音色同样读节点自己的 `modelId` / `voice`。
   */
  audioNodeId: string | null
  audioPrompt: string
  audioStatus: NodeStatus | null
  audioAssetId?: string
  audioTaskId?: string
  audioModelId?: string
  audioVoice?: string
}

export interface SkippedStoryboardGroup {
  groupId: string
  name: string
  reason: string
}

export interface StoryboardTableModel {
  rows: StoryboardTableRow[]
  skipped: SkippedStoryboardGroup[]
}

export interface StoryboardTableSource {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
}

/** 稳定排序：y → x → id。画布上从上到下、从左到右，同位置时 id 兜底 */
function byCanvasOrder(a: CanvasGroup, b: CanvasGroup): number {
  if (a.y !== b.y) return a.y - b.y
  if (a.x !== b.x) return a.x - b.x
  return a.id.localeCompare(b.id)
}

const groupName = (group: CanvasGroup): string => (group.name ?? '').trim() || group.id

export function deriveRows({ nodes, edges, groups }: StoryboardTableSource): StoryboardTableModel {
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const ordered = [...groups].sort(byCanvasOrder)

  // 每个节点被哪些分组"明确"认领：空成员列表的旧分组不认领任何节点
  const claims = new Map<string, string[]>()
  for (const group of ordered) {
    for (const id of new Set(group.memberIds)) {
      const list = claims.get(id)
      if (!list) claims.set(id, [group.id])
      else if (!list.includes(group.id)) list.push(group.id)
    }
  }
  const nameOf = new Map(ordered.map((group) => [group.id, groupName(group)]))

  const rows: StoryboardTableRow[] = []
  const skipped: SkippedStoryboardGroup[] = []

  for (const group of ordered) {
    const name = groupName(group)
    const skip = (reason: string) => skipped.push({ groupId: group.id, name, reason })
    const members = group.memberIds

    if (members.length === 0) {
      skip('分组没有成员列表（旧分组），无法确定镜头节点')
      continue
    }
    if (new Set(members).size !== members.length) {
      skip('分组成员重复登记，无法确定镜头节点')
      continue
    }
    const shared = members.filter((id) => (claims.get(id)?.length ?? 0) > 1)
    if (shared.length > 0) {
      const others = new Set<string>()
      for (const id of shared) {
        for (const other of claims.get(id) ?? []) {
          if (other !== group.id) others.add(nameOf.get(other) ?? other)
        }
      }
      skip(`节点同时属于多个分组（${[...others].join('、')}），不按镜头处理`)
      continue
    }
    const missing = members.filter((id) => !nodeById.has(id))
    if (missing.length > 0) {
      skip(`分组成员已不存在（缺失 ${missing.length} 个节点），不按镜头处理`)
      continue
    }

    const groupNodes = members.map((id) => nodeById.get(id) as CanvasNode)
    const foreign = groupNodes.filter((node) => (
      node.data.kind !== 'image' && node.data.kind !== 'video' && node.data.kind !== 'audio'
    ))
    if (foreign.length > 0) {
      skip(`组内有 ${foreign.length} 个非图片/视频/音频节点，不按镜头处理`)
      continue
    }
    const images = groupNodes.filter((node) => node.data.kind === 'image')
    const videos = groupNodes.filter((node) => node.data.kind === 'video')
    if (images.length !== 1) {
      skip(`组内有 ${images.length} 个图片节点（镜头需要恰好 1 个），不按镜头处理`)
      continue
    }
    if (videos.length > 1) {
      skip(`组内有 ${videos.length} 个视频节点（最多 1 个），不按镜头处理`)
      continue
    }
    // 配音最多 1 个：两个音频节点时无法判断哪个是本镜的台词，整组跳过而不是挑一个
    const audios = groupNodes.filter((node) => node.data.kind === 'audio')
    if (audios.length > 1) {
      skip(`组内有 ${audios.length} 个音频节点（最多 1 个），不按镜头处理`)
      continue
    }

    const image = images[0]
    const video = videos[0] ?? null
    const audio = audios[0] ?? null
    // 图片→视频的连线规则不变；音频不需要连线（它挂在本组里，参数由节点自己保存）
    if (video && !edges.some((edge) => edge.source === image.id && edge.target === video.id)) {
      skip('组内图片与视频节点之间没有连线，不按镜头处理')
      continue
    }

    rows.push({
      groupId: group.id,
      name,
      order: 0, // 排序后统一编号
      imageNodeId: image.id,
      videoNodeId: video?.id ?? null,
      imagePrompt: image.data.prompt ?? '',
      videoPrompt: video?.data.prompt ?? '',
      imageStatus: image.data.status,
      videoStatus: video?.data.status ?? null,
      imageAssetId: image.data.assetId,
      videoAssetId: video?.data.assetId,
      imageTaskId: image.data.taskId,
      videoTaskId: video?.data.taskId,
      // 台词的唯一来源就是那个 audio 节点的已保存 prompt，不另存表内草稿
      audioNodeId: audio?.id ?? null,
      audioPrompt: audio?.data.prompt ?? '',
      audioStatus: audio?.data.status ?? null,
      audioAssetId: audio?.data.assetId,
      audioTaskId: audio?.data.taskId,
      audioModelId: audio?.data.modelId,
      audioVoice: audio?.data.voice,
    })
  }

  return { rows: rows.map((row, index) => ({ ...row, order: index + 1 })), skipped }
}

/**
 * 真实状态文案：有旧素材不代表这一次成功。
 *
 * queued/running/failed 一律说真实状态（旧图仍可预览，但不能标成"已完成"），
 * idle + 有素材才算"已导入"（导入素材或历史成功产物）。
 */
export function nodeStatusLabel(status: NodeStatus, hasAsset: boolean): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return '生成中'
    case 'failed':
      return '生成失败'
    case 'succeeded':
      // 状态说成功但没有产物（历史上数据不全、或结果为空）：不能谎称"已生成"
      return hasAsset ? '已生成' : '无产物'
    default:
      return hasAsset ? '已导入' : '未生成'
  }
}

/**
 * 配音状态文案。
 *
 * 和图片/视频的区别只有一处：idle + 有产物叫「已有音频」—— 那段音频是**以前**
 * 生成的，不能因为节点上现在有台词就宣称它读的是现在这版台词（由调用方另给提示）。
 */
export function audioStatusLabel(status: NodeStatus, hasAsset: boolean): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return '生成中'
    case 'failed':
      return '生成失败'
    case 'succeeded':
      return hasAsset ? '已生成' : '无产物'
    default:
      return hasAsset ? '已有音频' : '未生成'
  }
}

/** 行是否正在执行：这类行不允许写提示词 / 添加配音（与节点级 busy 同一口径） */
export function isRowBusy(row: {
  imageStatus: NodeStatus
  videoStatus: NodeStatus | null
  imageTaskId?: string
  videoTaskId?: string
  /** 配音节点是可选的：没有 audio 时这两个字段缺省，不算忙 */
  audioStatus?: NodeStatus | null
  audioTaskId?: string
}): boolean {
  return Boolean(row.imageTaskId)
    || Boolean(row.videoTaskId)
    || Boolean(row.audioTaskId)
    || row.imageStatus === 'queued'
    || row.imageStatus === 'running'
    || row.videoStatus === 'queued'
    || row.videoStatus === 'running'
    || row.audioStatus === 'queued'
    || row.audioStatus === 'running'
}
