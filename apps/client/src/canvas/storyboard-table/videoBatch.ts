import type { NodeStatus } from '@huabu/shared'
import type { Edge } from '@xyflow/react'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import { walletGate } from '@/canvas/balances'
import { collectInputs } from '@/canvas/inputs'
import type { CanvasBinding, CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  assessReferences,
  kindLabel,
  modelInfoOf,
  sameInputs,
  sameList,
  type AssetKindMap,
  type BatchInputSnapshot,
  type BatchModelInfo,
} from './batchCommon'
import { modelKey } from './dubbing'
import { deriveRows, type StoryboardTableRow } from './rows'

/**
 * 分镜视频批量生成的**纯规划**（无 React、无 store 写入、不发请求）。
 *
 * 与图片批量的区别只有一处：目标节点是**视频节点**，而它的输入必须是
 * **这一镜自己的、已经就绪的图片**。所以这里额外冻结"源图片快照"：
 * 源图的产物、状态、任务号一变，这一镜就不能再拿旧快照去付费。
 *
 * 边界：
 * - 候选只来自 `deriveRows`（与表格同一套"合法镜头"判定）：没有视频节点的镜头
 *   **照样列出**，但不可选，并明确说"不会自动创建视频节点"；
 * - 绝不自动跑上游图片/配音/其它节点，绝不改画布（不建节点、不加边、不改参数）；
 * - 引用素材的类型**只能由服务端元数据（`validateAssets` 的 kind）定论**：
 *   权威 kind 是 audio/video 的引用必须挡住；源图必须是权威的 image；
 * - 价格/钱包沿用 `priceNote` / `walletGate` 的原口径，不拼跨钱包合计；
 * - 没有新时长/分辨率/比例参数：现 API 不支持，这里也不伪造。
 */

/** 一次批量最多生成的镜头数（界面与执行器共用这一条） */
export const VIDEO_BATCH_LIMIT = 12

/** 规划输入：调用方传当前画布快照与真实目录/余额，函数本身只读 */
export interface VideoBatchContext {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
  models: readonly ModelDto[]
  credits: number
  freeCredits: number
}

/** 一镜当前选中的视频模型：与图片批量同一份形状（真名/真价/通道/参考图能力） */
export type VideoBatchModelInfo = BatchModelInfo

/** 源图片（本镜图片）的快照：它才是这次视频生成的真实输入 */
export interface VideoSourceSnapshot {
  imageNodeId: string
  assetId: string | null
  status: NodeStatus
  taskId: string | null
}

/** 确认那一刻冻结的一镜内容（执行器/计划在提交前逐字段对照） */
export interface VideoBatchSnapshot {
  groupId: string
  /** 分组完整成员（排序后比较，顺序不影响语义） */
  members: string[]
  imageNodeId: string
  videoNodeId: string
  /** 源图（本镜图片）的产物/状态/任务号：任何一个变了都不能用旧快照 */
  sourceAssetId: string | null
  sourceStatus: NodeStatus
  sourceTaskId: string | null
  modelId: string | null
  prompt: string
  assetId: string | null
  status: NodeStatus
  taskId: string | null
  /** 本镜配音节点（可选成员）：它也在跑时这一镜同样不能提交 */
  audioNodeId: string | null
  audioStatus: NodeStatus | null
  audioTaskId: string | null
  referenceIds: string[]
  inputs: BatchInputSnapshot[]
}

export type VideoBatchSnapshotResult =
  | { ok: true; snapshot: VideoBatchSnapshot }
  | { ok: false; reason: string }

/** 表格里一镜的候选状态 */
export interface VideoBatchItem {
  groupId: string
  name: string
  /** 表内序号（1 起），与分镜表一致 */
  order: number
  imageNodeId: string
  /** 这一镜的视频节点；没有就是 null（列出但不可选，绝不自动创建） */
  videoNodeId: string | null
  /** 节点上保存的模型标识；没选就是 null */
  modelId: string | null
  /** 目录里找不到就是 null（不虚构） */
  model: VideoBatchModelInfo | null
  /** 真实价格文案（按该模型的通道），无模型时为空串 */
  priceLabel: string
  wallet: 'paid' | 'free' | null
  /** 视频节点上已有产物：勾选会重新生成并再次扣费 */
  hasVideo: boolean
  /** 视频节点自己的状态 */
  status: NodeStatus
  /** 源图片是否真的就绪（有产物、状态 idle/succeeded、没有任务号） */
  sourceReady: boolean
  sourceAssetId: string | null
  sourceStatus: NodeStatus
  /** 不能选/不能生成的原因；可选时为空串 */
  blockedReason: string
  selectable: boolean
  /** 默认勾选（没有视频产物且可执行） */
  defaultSelected: boolean
  /** 本次提交会带上的全部引用（与原节点面板同一份 collectInputs 结果） */
  referenceIds: string[]
  /** 需要"支持参考图"模型才算合格的引用（权威 kind 后才是硬阻塞） */
  imageReferenceIds: string[]
  /** 其余引用（文本产物等）：不要求模型支持参考图 */
  textReferenceIds: string[]
  /** 权威判定出的硬问题；空串=没问题或还没复核 */
  referenceProblem: string
  /** 还没拿到权威 kind 时的提示（不是阻塞原因） */
  referenceHint: string
  /** 候选那一刻的冻结快照；没有视频节点时为 null */
  snapshot: VideoBatchSnapshot | null
}

export interface VideoBatchTable {
  items: VideoBatchItem[]
  /** 默认勾选的镜头 id（表内顺序，最多 VIDEO_BATCH_LIMIT 个） */
  defaultSelected: string[]
  selectableCount: number
  /** 本轮是否按服务端权威素材类型计算（false = 引用类型是推测的） */
  referenceKindsKnown: boolean
}

export interface VideoBatchPlanItem {
  groupId: string
  name: string
  imageNodeId: string
  videoNodeId: string
  /** 提交时原样交给 `generate` 的提示词与引用（与候选快照同一份） */
  prompt: string
  referenceIds: string[]
  /** 确认时 fresh 目录里的模型（能力/价格/通道都以它为准） */
  model: VideoBatchModelInfo
  snapshot: VideoBatchSnapshot
}

/**
 * 已确认的批次。
 *
 * `binding` / `token` / `navigation` 是**确认那一刻**的完整上下文：执行器在每个
 * await 之后、每次网络/节点/余额写入之前都拿它跟现读值比一次。
 */
export interface VideoBatchPlan {
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  items: VideoBatchPlanItem[]
}

export interface VideoBatchPlanInput {
  /** 派生每镜冻结内容时用的画布快照：必须是**确认这一刻**的实时状态 */
  context: VideoBatchContext
  /** 用户勾选、并且要提交的那些候选（候选那一刻已冻结快照） */
  items: readonly VideoBatchItem[]
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  /** 确认前刚复核过的模型目录 */
  freshModels: readonly ModelDto[]
  /** 确认前刚复核过的素材归属（validateAssets 原样结果，权威 kind） */
  ownedAssets: readonly OwnedAssetMeta[]
  balances: { credits: number; freeCredits: number }
}

export type VideoBatchPlanResult =
  | { ok: true; plan: VideoBatchPlan }
  | { ok: false; message: string }

/** 图片就绪判定：有产物、状态 idle/succeeded、没有任务号，三者缺一不可 */
interface SourceState {
  ready: boolean
  assetId: string | null
  status: NodeStatus
  taskId: string | null
  reason: string
}

function sourceStateOf(row: StoryboardTableRow): SourceState {
  const assetId = row.imageAssetId ?? null
  const status = row.imageStatus
  const taskId = row.imageTaskId ?? null
  const base = { assetId, status, taskId }
  if (status === 'failed') {
    return { ...base, ready: false, reason: '本镜图片生成失败，请先重新生成图片' }
  }
  if (status === 'queued' || status === 'running') {
    return { ...base, ready: false, reason: '本镜图片正在生成中，等它结束再生成视频' }
  }
  if (taskId) {
    return { ...base, ready: false, reason: '本镜图片还有未结束的任务，等它结束再生成视频' }
  }
  if (!assetId) {
    return { ...base, ready: false, reason: '本镜图片还没有产物，先在分镜表批量生成图片' }
  }
  return { ...base, ready: true, reason: '' }
}

/**
 * 这一镜"除了源图片之外"的忙态规则：目标视频自己在跑、或本镜配音在跑都算忙。
 *
 * **候选、确认、执行三处共用这一条**（都只看快照字段）：否则会出现
 * "候选把配音忙的镜头挡住、确认/执行却照常提交"这种口径不一致的付费缺口。
 * 源图片的忙/任务由 `sourceStateOf`/`sourceProblemOf` 单独给出更精确的原因。
 */
export function videoBusyReasonOf(snapshot: VideoBatchSnapshot): string {
  if (snapshot.taskId || snapshot.status === 'queued' || snapshot.status === 'running') {
    return '视频正在生成中'
  }
  if (
    snapshot.audioTaskId
    || snapshot.audioStatus === 'queued'
    || snapshot.audioStatus === 'running'
  ) {
    return '这一镜的配音还在生成中'
  }
  return ''
}

/**
 * 本地能**推测**出的图片引用：本镜图片自己的产物。
 *
 * 与 PromptPanel 同一口径只做提示 —— 真伪由 `validateAssets` 的 kind 定论。
 */
function guessedImageReferences(source: SourceState): string[] {
  return source.assetId ? [source.assetId] : []
}

/** 派生候选表：只读，绝不改画布、绝不发请求 */
export function planVideoBatch(
  context: VideoBatchContext,
  referenceKinds?: AssetKindMap,
): VideoBatchTable {
  const { nodes, edges, groups } = context
  const rows = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] }).rows

  const items: VideoBatchItem[] = []
  for (const row of rows) {
    const videoNodeId = row.videoNodeId
    const videoNode = videoNodeId ? nodes.find((item) => item.id === videoNodeId) : undefined
    const modelId = videoNode?.data.modelId?.trim() ? videoNode.data.modelId : null
    const found = modelId ? context.models.find((model) => modelKey(model) === modelId) : undefined
    const info = found ? modelInfoOf(found) : null
    const source = sourceStateOf(row)
    const inputs = videoNodeId
      ? collectInputs(videoNodeId, [...nodes], [...edges])
      : { referenceIds: [] as string[], connections: [], errors: [] as string[] }
    const references = assessReferences(
      inputs.referenceIds,
      guessedImageReferences(source),
      referenceKinds,
      Boolean(found?.supports_reference),
      '视频节点',
    )
    const includesSource = !source.assetId || inputs.referenceIds.includes(source.assetId)

    let snapshot: VideoBatchSnapshot | null = null
    let snapshotProblem = ''
    if (videoNodeId) {
      const derived = deriveVideoBatchSnapshot({
        groupId: row.groupId,
        videoNodeId,
        nodes, edges, groups,
      })
      if (derived.ok) snapshot = derived.snapshot
      else snapshotProblem = derived.reason
    }

    const problems: string[] = []
    if (!videoNodeId) {
      problems.push('此镜没有视频节点（不会自动创建，请先在画布上给这一镜加一个视频节点）')
    } else {
      // 与确认/执行同一口径：视频或本镜配音在跑都保守阻塞，并说明真实原因
      const busy = snapshot ? videoBusyReasonOf(snapshot) : ''
      if (busy) problems.push(`${busy}（等这一镜结束后再选）`)
      if (snapshotProblem) problems.push(snapshotProblem)
      if (!modelId) {
        problems.push('没有选视频模型')
      } else if (!found) {
        problems.push(`所选模型（${modelId}）已不在当前目录里`)
      } else if (found.kind !== 'video') {
        problems.push('所选模型不是视频模型')
      } else if (!found.supports_reference) {
        problems.push('这个视频模型不支持图片参考，不能拿本镜图片生成视频')
      }
    }
    if (!source.ready) {
      problems.push(source.reason)
    } else if (videoNodeId) {
      // 源图的权威类型必须**自己**是 image：assessReferences 只看"这个引用允许不允许"，
      // 一份 text 产物同样会被它放行，于是候选看起来可选、确认时却被整批拦掉。
      // 这里提前把它挡在候选阶段，和确认阶段（buildVideoBatchPlan）同一口径。
      if (referenceKinds) {
        const sourceKind = source.assetId ? referenceKinds.get(source.assetId) : undefined
        if (!sourceKind) {
          problems.push('本镜图片的产物不属于当前账号或文件已丢失')
        } else if (sourceKind !== 'image') {
          problems.push(`本镜图片的产物实际不是图片（${kindLabel(sourceKind)}），不能作为视频输入`)
        }
      }
      if (inputs.errors.length > 0) {
        problems.push(`上游未就绪：${inputs.errors.join('；')}`)
      } else if (!includesSource) {
        problems.push('本镜图片没有进入视频节点的输入（图片→视频连线已变）')
      }
    }
    if (videoNodeId && references.problem) {
      problems.push(references.problem)
    }

    items.push({
      groupId: row.groupId,
      name: row.name,
      order: row.order,
      imageNodeId: row.imageNodeId,
      videoNodeId,
      modelId,
      model: info,
      priceLabel: info?.price.label ?? '',
      wallet: info ? (info.isFree ? 'free' : 'paid') : null,
      hasVideo: Boolean(row.videoAssetId),
      status: row.videoStatus ?? 'idle',
      sourceReady: source.ready,
      sourceAssetId: source.assetId,
      sourceStatus: source.status,
      blockedReason: problems[0] ?? '',
      selectable: problems.length === 0,
      // 默认只勾"没有视频产物、现在能执行"的镜头；已有视频的必须显式选
      defaultSelected: problems.length === 0 && !row.videoAssetId,
      referenceIds: inputs.referenceIds,
      imageReferenceIds: references.imageReferenceIds,
      textReferenceIds: references.textReferenceIds,
      referenceProblem: references.problem,
      referenceHint: references.hint,
      snapshot,
    })
  }

  const defaultSelected = items
    .filter((item) => item.defaultSelected)
    .slice(0, VIDEO_BATCH_LIMIT)
    .map((item) => item.groupId)

  return {
    items,
    defaultSelected,
    selectableCount: items.filter((item) => item.selectable).length,
    referenceKindsKnown: Boolean(referenceKinds),
  }
}

export type VideoBatchSelectionResult =
  | { ok: true; chosen: VideoBatchItem[] }
  | { ok: false; message: string }

/** 校验勾选：1..12 个、都在表里、都还能执行；超限明确阻止，不偷偷截断 */
export function validateVideoBatchSelection(
  items: readonly VideoBatchItem[],
  selectedIds: readonly string[],
): VideoBatchSelectionResult {
  const wanted = new Set(selectedIds)
  if (wanted.size === 0) {
    return { ok: false, message: '请至少选择 1 个镜头（一次最多 12 个）' }
  }
  if (wanted.size > VIDEO_BATCH_LIMIT) {
    return {
      ok: false,
      message: `一次最多批量生成 ${VIDEO_BATCH_LIMIT} 个镜头（当前选了 ${wanted.size} 个），请减少选择，不会自动截断`,
    }
  }
  // 表内顺序，不用点击顺序：确认窗口里看到的顺序要与执行顺序一致
  const chosen = items.filter((item) => wanted.has(item.groupId))
  if (chosen.length !== wanted.size) {
    return { ok: false, message: '有镜头已不在表里（分组或成员已变化），请重新选择' }
  }
  const blocked = chosen.find((item) => !item.selectable)
  if (blocked) {
    return { ok: false, message: `${blocked.name} 现在不能生成：${blocked.blockedReason}` }
  }
  return { ok: true, chosen }
}

/** 派生某一镜的冻结内容（执行器在提交前再派生一次做对照） */
export function deriveVideoBatchSnapshot(input: {
  groupId: string
  videoNodeId: string
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
}): VideoBatchSnapshotResult {
  const { groupId, videoNodeId, nodes, edges, groups } = input
  const model = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] })
  const row = model.rows.find((item) => item.groupId === groupId)
  if (!row) {
    // 分组被删、成员变化、图片↔视频那条必需的边被删掉…… 都算"已不是合法镜头"
    const skipped = model.skipped.find((item) => item.groupId === groupId)
    return {
      ok: false,
      reason: skipped ? `这已不是合法镜头：${skipped.reason}` : '镜头分组已不存在',
    }
  }
  if (row.videoNodeId !== videoNodeId) {
    return { ok: false, reason: '视频节点或图生视频连线已变化' }
  }
  const node = nodes.find((item) => item.id === videoNodeId)
  if (!node || node.data.kind !== 'video') {
    return { ok: false, reason: '视频节点已不存在或类型已改变' }
  }
  const imageNode = nodes.find((item) => item.id === row.imageNodeId)
  if (!imageNode || imageNode.data.kind !== 'image') {
    return { ok: false, reason: '本镜图片节点已不存在或类型已改变' }
  }
  const inputs = collectInputs(videoNodeId, [...nodes], [...edges])
  return {
    ok: true,
    snapshot: {
      groupId,
      members: [...new Set(groups.find((item) => item.id === groupId)?.memberIds ?? [])].sort(),
      imageNodeId: row.imageNodeId,
      videoNodeId,
      sourceAssetId: row.imageAssetId ?? null,
      sourceStatus: row.imageStatus,
      sourceTaskId: row.imageTaskId ?? null,
      modelId: node.data.modelId?.trim() ? node.data.modelId : null,
      prompt: node.data.prompt ?? '',
      assetId: node.data.assetId ?? null,
      status: node.data.status,
      taskId: node.data.taskId ?? null,
      audioNodeId: row.audioNodeId,
      audioStatus: row.audioStatus,
      audioTaskId: row.audioTaskId ?? null,
      referenceIds: [...inputs.referenceIds],
      inputs: inputs.connections.map((connection) => ({
        sourceId: connection.sourceId,
        assetId: connection.assetId ?? null,
      })),
    },
  }
}

/**
 * 快照漂移：返回中文原因，`null` 表示"还是确认时的那个镜头"。
 *
 * 顺序按"用户最可能做了哪件事"排：成员 → 节点 → 源图 → 模型 → 提示词 → 产物 → 上游 → 引用。
 */
export function compareVideoBatchSnapshot(
  expected: VideoBatchSnapshot,
  current: VideoBatchSnapshot,
): string | null {
  if (!sameList(expected.members, current.members)) return '分组成员已变化'
  if (expected.imageNodeId !== current.imageNodeId) return '本镜图片节点已变化'
  if (expected.videoNodeId !== current.videoNodeId) return '视频节点或图生视频连线已变化'
  if (
    (expected.sourceAssetId ?? null) !== (current.sourceAssetId ?? null)
    || expected.sourceStatus !== current.sourceStatus
    || (expected.sourceTaskId ?? null) !== (current.sourceTaskId ?? null)
  ) {
    return '本镜图片已变化（可能重新生成或开始生成了）'
  }
  if (expected.modelId !== current.modelId) return '模型已改变'
  if (expected.prompt !== current.prompt) return '提示词已改变'
  if ((expected.assetId ?? null) !== (current.assetId ?? null)) return '已有产物已变化'
  if (!sameInputs(expected.inputs, current.inputs)) return '上游产物已变化'
  if (!sameList(expected.referenceIds, current.referenceIds)) return '参考素材已改变'
  return null
}

/** 源图是否仍然就绪（确认/轮到该镜前都重判一次，不用旧快照付费） */
function sourceProblemOf(snapshot: VideoBatchSnapshot): string {
  if (!snapshot.sourceAssetId) return '本镜图片还没有产物，先在分镜表批量生成图片'
  if (snapshot.sourceStatus === 'failed') return '本镜图片生成失败，请先重新生成图片'
  if (snapshot.sourceStatus === 'queued' || snapshot.sourceStatus === 'running') {
    return '本镜图片正在生成中，等它结束再生成视频'
  }
  if (snapshot.sourceTaskId) return '本镜图片还有未结束的任务，等它结束再生成视频'
  return ''
}

/**
 * 确认：把"勾选的镜头 + 刚复核过的目录/归属/余额 + 完整上下文"冻结成一份批次。
 *
 * 三条硬规则：
 * 1. **同一来源**：候选快照（成员/源图/视频参数/引用/上游产物）与确认这一刻实时
 *    派生的快照必须逐字段一致；fresh 目录/素材校验都是 await，期间任何漂移都整批
 *    0 提交，绝不"新 context 套旧校验"。
 * 2. **权威素材**：源图必须是权威的 image 且归当前账号；其它引用只接受 text/image；
 *    audio/video 直接拒绝；只有 image 要求模型支持参考图。
 * 3. **真实目标**：提交的节点 id 必须就是这一镜的视频节点，模型 kind 必须是 video；
 *    不能把视频节点冒作图片节点过旧校验。
 */
export function buildVideoBatchPlan(input: VideoBatchPlanInput): VideoBatchPlanResult {
  if (input.items.length === 0) {
    return { ok: false, message: '未生成任何视频：请至少选择 1 个镜头' }
  }
  if (input.items.length > VIDEO_BATCH_LIMIT) {
    return {
      ok: false,
      message: `未生成任何视频：一次最多生成 ${VIDEO_BATCH_LIMIT} 个镜头（当前 ${input.items.length} 个）`,
    }
  }
  if (new Set(input.items.map((item) => item.groupId)).size !== input.items.length) {
    return { ok: false, message: '未生成任何视频：选择里有重复的镜头，请重新勾选' }
  }
  if (new Set(input.items.map((item) => item.videoNodeId)).size !== input.items.length) {
    return { ok: false, message: '未生成任何视频：多个镜头指向同一个视频节点，请重新勾选' }
  }

  const kinds: AssetKindMap = new Map(input.ownedAssets.map((asset) => [asset.id, asset.kind]))
  const problems: string[] = []
  const items: VideoBatchPlanItem[] = []

  for (const item of input.items) {
    const prefix = `${item.name}：`
    if (!item.videoNodeId || !item.snapshot) {
      problems.push(`${prefix}此镜没有视频节点，未提交`)
      continue
    }
    // 1) 同一来源：确认这一刻的实时快照必须与候选时完全一致
    const current = deriveVideoBatchSnapshot({
      groupId: item.groupId,
      videoNodeId: item.videoNodeId,
      nodes: input.context.nodes,
      edges: input.context.edges,
      groups: input.context.groups,
    })
    if (!current.ok) {
      problems.push(`${prefix}${current.reason}，请重新核对`)
      continue
    }
    const drift = compareVideoBatchSnapshot(item.snapshot, current.snapshot)
    if (drift) {
      problems.push(`${prefix}${drift}，请重新核对后再生成`)
      continue
    }

    // 1b) 这一镜是否已经开始/还在跑（目标视频或本镜配音）：
    //     忙态不当"漂移"看，但必须在这里按**同一口径**重判 —— 否则会先替它付费，
    //     等轮到它才发现忙；候选挡住了、确认却放行，就是付费缺口。
    const busy = videoBusyReasonOf(current.snapshot)
    if (busy) {
      problems.push(`${prefix}${busy}，请等它结束或刷新后再确认`)
      continue
    }
    // 1c) 源图必须仍然就绪：failed/忙/带任务/没产物都付不了这张钱
    const sourceProblem = sourceProblemOf(current.snapshot)
    if (sourceProblem) {
      problems.push(`${prefix}${sourceProblem}`)
      continue
    }
    // 1d) 输入就绪 / 引用数量这些"每镜自己的阻塞条件"同样按当前状态重判
    const liveInputs = collectInputs(
      item.videoNodeId,
      [...input.context.nodes],
      [...input.context.edges],
    )
    if (liveInputs.errors.length > 0) {
      problems.push(`${prefix}上游未就绪：${liveInputs.errors.join('；')}`)
      continue
    }
    if (!liveInputs.referenceIds.includes(current.snapshot.sourceAssetId as string)) {
      problems.push(`${prefix}本镜图片没有进入视频节点的输入（图片→视频连线已变）`)
      continue
    }

    // 2) 模型：以候选快照里的 modelId 为唯一来源，fresh 目录必须还有同一个
    const modelId = item.snapshot.modelId
    if (!modelId) {
      problems.push(`${prefix}没有选视频模型`)
      continue
    }
    if (item.modelId !== modelId || item.model?.key !== modelId) {
      problems.push(`${prefix}模型与确认时的快照不一致，请重新核对`)
      continue
    }
    const fresh = input.freshModels.find((model) => modelKey(model) === modelId)
    if (!fresh) {
      problems.push(`${prefix}所选模型已不在最新模型目录里`)
      continue
    }
    if (fresh.kind !== 'video') {
      problems.push(`${prefix}所选模型已不是视频模型`)
      continue
    }
    if (!fresh.supports_reference) {
      problems.push(`${prefix}这个视频模型已不支持图片参考，不能拿本镜图片生成视频`)
      continue
    }
    const freshInfo = modelInfoOf(fresh)
    // 价格与扣费通道必须与展示给用户的完全一致，否则不扣这张钱
    if (
      !item.model
      || freshInfo.creditRate !== item.model.creditRate
      || freshInfo.isFree !== item.model.isFree
      || freshInfo.freeCreditRate !== item.model.freeCreditRate
    ) {
      problems.push(`${prefix}价格或扣费通道已变化，请重新核对`)
      continue
    }

    // 3) 权威素材：源图必须是 image；其它引用只接受 text/image
    const sourceKind = kinds.get(current.snapshot.sourceAssetId as string)
    if (!sourceKind) {
      problems.push(`${prefix}本镜图片的产物不属于当前账号或文件已丢失`)
      continue
    }
    if (sourceKind !== 'image') {
      problems.push(`${prefix}本镜图片的产物不是图片（${kindLabel(sourceKind)}），不能作为视频输入`)
      continue
    }
    const references = assessReferences(
      current.snapshot.referenceIds,
      [],
      kinds,
      fresh.supports_reference,
      '视频节点',
    )
    if (references.problem) {
      problems.push(`${prefix}${references.problem}`)
      continue
    }
    if (references.textReferenceIds.length + references.imageReferenceIds.length
      !== current.snapshot.referenceIds.length) {
      problems.push(`${prefix}引用的素材类型无法确认，请刷新后重新核对`)
      continue
    }

    // 4) 钱包：按该模型的真实通道判，免费不足不拿付费顶替
    const gate = walletGate(fresh, input.balances)
    if (gate.blocked) {
      problems.push(`${prefix}${gate.message}`)
      continue
    }

    items.push({
      groupId: item.groupId,
      name: item.name,
      imageNodeId: item.imageNodeId,
      videoNodeId: item.videoNodeId,
      prompt: current.snapshot.prompt,
      referenceIds: [...current.snapshot.referenceIds],
      model: freshInfo,
      snapshot: current.snapshot,
    })
  }

  if (problems.length > 0) {
    return { ok: false, message: `未生成任何视频：${problems.join('；')}` }
  }
  return {
    ok: true,
    plan: {
      binding: input.binding,
      token: input.token,
      navigation: input.navigation,
      items,
    },
  }
}
