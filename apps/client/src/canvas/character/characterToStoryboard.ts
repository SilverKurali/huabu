import type { CanvasNodeData } from '@huabu/shared'

/**
 * 角色卡 → 分镜拆镜参数的换算。
 *
 * 为什么需要这一层：R19 的角色卡要用户手动「应用到所选节点」，而 R18 的拆镜是
 * 一次性建出 N 个镜头——两道工序之间没有任何衔接，用户建完镜头还得逐个贴角色。
 *
 * 这里把角色卡换算成分镜层**本来就有的两个字段**，不新增任何存储：
 * - 设定正文 → `StoryboardForm.context`（会拼进每个图片镜头的 prompt）
 * - 参考图   → `StoryboardForm.referenceAssetId`（写进每个图片节点的 ref_asset_ids）
 *
 * 于是"带角色拆镜"只是把两个已有参数填上，拆镜链路一个字都不用改。
 */

/** 角色卡节点在画布上承载的数据（全部是既有字段） */
export interface CharacterNodeData {
  title?: string
  prompt?: string
  refAssetIds?: string[]
}

export interface CharacterShotParams {
  /** 拼进每个镜头 prompt 的统一设定；空串表示这个角色没写设定 */
  context: string
  /** 每个图片镜头共用的参考图；空表示这个角色没有参考图 */
  referenceAssetId: string
  /** 角色名（用于界面回显与提示文案） */
  name: string
}

/**
 * 从角色卡节点算拆镜参数。
 *
 * 设定正文原样传给 `context`（不在这里加 `【角色：X】` 标记）：
 * 分镜层的 context 是"统一画面设定"，它本来就会被拼进每条 prompt；
 * 再套一层角色标记会让同一段设定在改角色时无法整体替换。
 * 角色名交给界面显示，不进 prompt。
 */
export function characterToShotParams(data: CharacterNodeData): CharacterShotParams {
  const name = (data.title ?? '').trim()
  const context = (data.prompt ?? '').trim()
  const referenceAssetId = (data.refAssetIds ?? []).find((id) => Boolean(id?.trim()))?.trim() ?? ''
  return { context, referenceAssetId, name }
}

/** 画布上可选的「带角色拆镜」候选：kind 是 character 且没被删除 */
export function characterCandidates(
  nodes: readonly { id: string; data: CanvasNodeData }[],
): { id: string; label: string; params: CharacterShotParams }[] {
  return nodes
    .filter((node) => node.data.kind === 'character')
    .map((node) => ({
      id: node.id,
      label: (node.data.title ?? '').trim() || '未命名角色',
      params: characterToShotParams(node.data),
    }))
}

/**
 * 选了角色但拆不出可用素材时的中文原因。
 *
 * 三种情况分开说，因为它们对应三种完全不同的处置：
 * 没写设定 → 去补文案；没参考图 → 去素材库挑一张；都没写 → 这个角色还没开始填。
 * 混成一句"角色不可用"用户不知道该动哪里。
 */
export function characterBlocker(params: CharacterShotParams): string {
  if (!params.name) return '这个角色卡还没有名字，先在角色卡上填一个'
  if (!params.context && !params.referenceAssetId) {
    return `「${params.name}」还没有设定正文和参考图，拆镜时带不上任何东西`
  }
  return ''
}
