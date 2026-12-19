import type { NodeStatus } from '@huabu/shared'
import type { Edge } from '@xyflow/react'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import { walletGate } from '@/canvas/balances'
import { collectInputs } from '@/canvas/inputs'
import type { CanvasBinding, CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  assessReferences,
  modelInfoOf,
  sameInputs,
  sameList,
  unique,
  type AssetKindMap,
  type BatchInputSnapshot,
  type BatchModelInfo,
} from './batchCommon'
import { modelKey } from './dubbing'
import { deriveRows, isRowBusy, type StoryboardTableRow } from './rows'

/**
 * 分镜图片批量生成的**纯规划**（无 React、无 store 写入、不发请求）。
 *
 * 这里只回答三件事：
 * 1. 表里哪些镜头现在真的能出图，每镜用哪个模型、真实价格、卡在哪；
 * 2. 用户勾的这一组选择合不合法（1..12、都还可用）；
 * 3. 确认那一刻要冻结哪些内容（成员 / 参数 / 上游产物 / 引用），
 *    好让执行器在轮到某一镜之前发现"参数变了"就跳过，不拿旧快照付费。
 *
 * 边界：
 * - 候选只来自 `deriveRows`（与表格完全同一套"合法镜头"判定），这里绝不改画布；
 * - 引用素材的类型**只能由服务端元数据（`validateAssets` 的 kind）定论**：
 *   本地只能按节点类型推测。推测出的"图片参考"只用于提示，**不当硬阻塞** ——
 *   否则一个其实是 text 的产物会让"不支持参考图"的模型被误拦；
 *   反过来，权威 kind 是 audio/video 的引用必须在确认时挡住（图片节点引用不了）；
 * - 价格/钱包用 `priceNote` / `walletGate` 的原口径，不拼跨钱包的合计。
 */

/** 一次批量最多生成的镜头数（界面与执行器共用这一条） */
export const IMAGE_BATCH_LIMIT = 12

/**
 * 服务端权威的素材类型（`validateAssets` 原样返回的 kind）。
 *
 * 与视频批量共用同一份定义：两批执行器的"什么算图片/文本"不能各有一套。
 */
export type { AssetKindMap } from './batchCommon'

/** 规划输入：调用方传当前画布快照与真实目录/余额，函数本身只读 */
export interface ImageBatchContext {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
  models: readonly ModelDto[]
  credits: number
  freeCredits: number
}

/** 一镜当前选中的模型（真名 + 真价 + 通道 + 是否支持参考图）：与视频批量同一份形状 */
export type ImageBatchModelInfo = BatchModelInfo

/** 直接输入来源的产物快照：上游产物被重新生成过就不能再用旧快照提交 */
export type ImageBatchInputSnapshot = BatchInputSnapshot

/** 确认那一刻冻结的一镜内容（执行器/计划在提交前逐字段对照） */
export interface ImageBatchSnapshot {
  groupId: string
  /** 分组完整成员（排序后比较，顺序不影响语义） */
  members: string[]
  imageNodeId: string
  /** 这一镜的视频节点（有视频就必须有图片→视频边，由合法行保证） */
  videoNodeId: string | null
  modelId: string | null
  prompt: string
  voice: string | null
  assetId: string | null
  status: NodeStatus
  taskId: string | null
  referenceIds: string[]
  inputs: ImageBatchInputSnapshot[]
}

export type ImageBatchSnapshotResult =
  | { ok: true; snapshot: ImageBatchSnapshot }
  | { ok: false; reason: string }

/** 表格里一镜的候选状态 */
export interface ImageBatchItem {
  groupId: string
  name: string
  /** 表内序号（1 起），与分镜表一致 */
  order: number
  imageNodeId: string
  /** 节点上保存的模型标识；没选就是 null */
  modelId: string | null
  /** 目录里找不到就是 null（不虚构） */
  model: ImageBatchModelInfo | null
  /** 真实价格文案（按该模型的通道），无模型时为空串 */
  priceLabel: string
  wallet: 'paid' | 'free' | null
  hasAsset: boolean
  status: NodeStatus
  /** 不能选/不能生成的原因；可选时为空串 */
  blockedReason: string
  selectable: boolean
  /** 默认勾选（无产物且可执行） */
  defaultSelected: boolean
  /** 本次提交会带上的全部引用（与原节点面板同一份 collectInputs 结果） */
  referenceIds: string[]
  /**
   * 需要"支持参考图"模型才算合格的引用。
   *
   * 拿不到服务端 kind 时这里是**推测**（上游图片产物 + 手动参考图），只用来提示；
   * 拿到 kind 后这里是权威的 image 引用，才参与硬阻塞。
   */
  imageReferenceIds: string[]
  /** 其余引用（文本/转写产物等）：不要求模型支持参考图 */
  textReferenceIds: string[]
  /** 权威判定出的硬问题（引用类型不支持 / 图片参考但模型不支持）；空串=没问题或还没复核 */
  referenceProblem: string
  /** 还没拿到权威 kind 时的提示（不是阻塞原因） */
  referenceHint: string
  /** 候选那一刻的冻结快照：确认时用它比对"还是不是同一份参数" */
  snapshot: ImageBatchSnapshot
}

export interface ImageBatchTable {
  items: ImageBatchItem[]
  /** 默认勾选的镜头 id（表内顺序，最多 IMAGE_BATCH_LIMIT 个） */
  defaultSelected: string[]
  selectableCount: number
  /** 本轮是否按服务端权威素材类型计算（false = 引用类型是推测的） */
  referenceKindsKnown: boolean
}

export interface ImageBatchPlanItem {
  groupId: string
  name: string
  imageNodeId: string
  /** 提交时原样交给 `generate` 的提示词与引用（与候选快照同一份） */
  prompt: string
  referenceIds: string[]
  /** 确认时 fresh 目录里的模型（能力/价格/通道都以它为准） */
  model: ImageBatchModelInfo
  snapshot: ImageBatchSnapshot
}

/**
 * 已确认的批次。
 *
 * `binding` / `token` / `navigation` 是**确认那一刻**的完整上下文：执行器在每个
 * await 之后、每次网络/节点/余额写入之前都拿它跟现读值比一次，任何一项变了就不再
 * 提交后续镜头，也不往新图/新账号写结果。
 */
export interface ImageBatchPlan {
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  items: ImageBatchPlanItem[]
}

export interface ImageBatchPlanInput {
  /** 派生每镜冻结内容时用的画布快照：必须是**确认这一刻**的实时状态 */
  context: ImageBatchContext
  /** 用户勾选、并且要提交的那些候选（候选那一刻已冻结快照） */
  items: readonly ImageBatchItem[]
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  /** 确认前刚复核过的模型目录 */
  freshModels: readonly ModelDto[]
  /** 确认前刚复核过的素材归属（validateAssets 原样结果，权威 kind） */
  ownedAssets: readonly OwnedAssetMeta[]
  balances: { credits: number; freeCredits: number }
}

export type ImageBatchPlanResult =
  | { ok: true; plan: ImageBatchPlan }
  | { ok: false; message: string }

/**
 * 本地能**推测**出的图片引用（拿不到服务端 kind 时用）。
 *
 * 与 PromptPanel 同一口径：上游图片节点已有产物、手动挑的参考图。
 * 这只是推测 —— 真伪由 `validateAssets` 的 kind 定论。
 */
function guessedImageReferences(
  row: StoryboardTableRow,
  nodes: readonly CanvasNode[],
  edges: readonly Edge[],
): string[] {
  const node = nodes.find((item) => item.id === row.imageNodeId)
  const fromUpstream = edges
    .filter((edge) => edge.target === row.imageNodeId)
    .map((edge) => nodes.find((item) => item.id === edge.source))
    .filter((source): source is CanvasNode => Boolean(source))
    .filter((source) => source.data.kind === 'image' && Boolean(source.data.assetId))
    .map((source) => source.data.assetId as string)
  return unique([...fromUpstream, ...(node?.data.refAssetIds ?? [])])
}

function rowModel(
  row: StoryboardTableRow,
  nodes: readonly CanvasNode[],
  models: readonly ModelDto[],
): { modelId: string | null; found: ModelDto | undefined; info: ImageBatchModelInfo | null } {
  const node = nodes.find((item) => item.id === row.imageNodeId)
  const modelId = node?.data.modelId?.trim() ? node.data.modelId : null
  const found = modelId ? models.find((model) => modelKey(model) === modelId) : undefined
  return { modelId, found, info: found ? modelInfoOf(found) : null }
}

/** 派生候选表：只读，绝不改画布、绝不发请求 */
export function planImageBatch(
  context: ImageBatchContext,
  referenceKinds?: AssetKindMap,
): ImageBatchTable {
  const { nodes, edges, groups } = context
  const rows = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] }).rows

  const items: ImageBatchItem[] = []
  for (const row of rows) {
    const { modelId, found, info } = rowModel(row, nodes, context.models)
    const inputs = collectInputs(row.imageNodeId, [...nodes], [...edges])
    const guessed = guessedImageReferences(row, nodes, edges)
    const references = assessReferences(
      inputs.referenceIds,
      guessed,
      referenceKinds,
      Boolean(found?.supports_reference),
      '图片节点',
    )

    const problems: string[] = []
    if (isRowBusy(row)) {
      problems.push('正在生成中（等这一镜结束后再选）')
    }
    if (!modelId) {
      problems.push('没有选图片模型')
    } else if (!found) {
      problems.push(`所选模型（${modelId}）已不在当前目录里`)
    } else if (found.kind !== 'image') {
      problems.push('所选模型不是图片模型')
    }
    if (inputs.errors.length > 0) {
      problems.push(`上游未就绪：${inputs.errors.join('；')}`)
    }
    if (!row.imagePrompt.trim() && inputs.referenceIds.length === 0) {
      problems.push('既没有提示词也没有参考素材，无从生成')
    }
    if (references.problem) {
      problems.push(references.problem)
    }

    const derived = deriveImageBatchSnapshot({
      groupId: row.groupId,
      imageNodeId: row.imageNodeId,
      nodes, edges, groups,
    })
    if (!derived.ok) {
      problems.push(derived.reason)
      continue
    }

    items.push({
      groupId: row.groupId,
      name: row.name,
      order: row.order,
      imageNodeId: row.imageNodeId,
      modelId,
      model: info,
      priceLabel: info?.price.label ?? '',
      wallet: info ? (info.isFree ? 'free' : 'paid') : null,
      hasAsset: Boolean(row.imageAssetId),
      status: row.imageStatus,
      blockedReason: problems[0] ?? '',
      selectable: problems.length === 0,
      // 默认只勾"没有图片产物、现在能执行"的镜头；有旧图的必须显式选
      defaultSelected: problems.length === 0 && !row.imageAssetId,
      referenceIds: derived.snapshot.referenceIds,
      imageReferenceIds: references.imageReferenceIds,
      textReferenceIds: references.textReferenceIds,
      referenceProblem: references.problem,
      referenceHint: references.hint,
      snapshot: derived.snapshot,
    })
  }

  const defaultSelected = items
    .filter((item) => item.defaultSelected)
    .slice(0, IMAGE_BATCH_LIMIT)
    .map((item) => item.groupId)

  return {
    items,
    defaultSelected,
    selectableCount: items.filter((item) => item.selectable).length,
    referenceKindsKnown: Boolean(referenceKinds),
  }
}

export type ImageBatchSelectionResult =
  | { ok: true; chosen: ImageBatchItem[] }
  | { ok: false; message: string }

/** 校验勾选：1..12 个、都在表里、都还能执行；超限明确阻止，不偷偷截断 */
export function validateImageBatchSelection(
  items: readonly ImageBatchItem[],
  selectedIds: readonly string[],
): ImageBatchSelectionResult {
  const wanted = new Set(selectedIds)
  if (wanted.size === 0) {
    return { ok: false, message: '请至少选择 1 个镜头（一次最多 12 个）' }
  }
  if (wanted.size > IMAGE_BATCH_LIMIT) {
    return {
      ok: false,
      message: `一次最多批量生成 ${IMAGE_BATCH_LIMIT} 个镜头（当前选了 ${wanted.size} 个），请减少选择，不会自动截断`,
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
export function deriveImageBatchSnapshot(input: {
  groupId: string
  imageNodeId: string
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
}): ImageBatchSnapshotResult {
  const { groupId, imageNodeId, nodes, edges, groups } = input
  const model = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] })
  const row = model.rows.find((item) => item.groupId === groupId)
  if (!row) {
    // 分组被删、成员变化、图片↔视频那条必需的边被删掉…… 都算"已不是合法镜头"，
    // 没有这一条的话，参数看起来没变（边不在快照里）就还会照常提交并计费。
    const skipped = model.skipped.find((item) => item.groupId === groupId)
    return {
      ok: false,
      reason: skipped ? `这已不是合法镜头：${skipped.reason}` : '镜头分组已不存在',
    }
  }
  if (row.imageNodeId !== imageNodeId) {
    return { ok: false, reason: '图片节点已变化' }
  }
  const node = nodes.find((item) => item.id === imageNodeId)
  if (!node || node.data.kind !== 'image') return { ok: false, reason: '图片节点已不存在或类型已改变' }
  const inputs = collectInputs(imageNodeId, [...nodes], [...edges])
  return {
    ok: true,
    snapshot: {
      groupId,
      members: [...new Set(row.groupId === groupId ? (groups.find((item) => item.id === groupId)?.memberIds ?? []) : [])].sort(),
      imageNodeId,
      videoNodeId: row.videoNodeId,
      modelId: node.data.modelId?.trim() ? node.data.modelId : null,
      prompt: node.data.prompt ?? '',
      voice: node.data.voice ?? null,
      assetId: node.data.assetId ?? null,
      status: node.data.status,
      taskId: node.data.taskId ?? null,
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
 * 顺序按"用户最可能做了哪件事"排：成员 → 节点 → 模型 → 提示词 → 产物 → 上游 → 引用。
 */
export function compareImageBatchSnapshot(
  expected: ImageBatchSnapshot,
  current: ImageBatchSnapshot,
): string | null {
  if (!sameList(expected.members, current.members)) return '分组成员已变化'
  if (expected.imageNodeId !== current.imageNodeId) return '图片节点已变化'
  if (expected.videoNodeId !== current.videoNodeId) return '视频节点或图生视频连线已变化'
  if (expected.modelId !== current.modelId) return '模型已改变'
  if (expected.prompt !== current.prompt) return '提示词已改变'
  if ((expected.voice ?? null) !== (current.voice ?? null)) return '声音参数已改变'
  if ((expected.assetId ?? null) !== (current.assetId ?? null)) return '已有产物已变化'
  if (!sameInputs(expected.inputs, current.inputs)) return '上游产物已变化'
  if (!sameList(expected.referenceIds, current.referenceIds)) return '参考素材已改变'
  return null
}

/**
 * 确认：把"勾选的镜头 + 刚复核过的目录/归属/余额 + 完整上下文"冻结成一份批次。
 *
 * 两条硬规则：
 * 1. **同一来源**：候选快照（候选那一刻的模型/提示词/引用/成员/上游产物）与
 *    确认这一刻实时派生的快照必须逐字段一致。fresh 目录/素材校验都是 await，
 *    期间用户可能已经改了模型或加了参考 —— 那就整批 0 提交，绝不"新 context 套旧校验"。
 * 2. **权威素材类型**：只接受 text / image；audio/video 直接拒绝；只有 image 要求
 *    模型支持参考图（text 产物不能把"不支持参考图"的模型误拦）。
 */
export function buildImageBatchPlan(input: ImageBatchPlanInput): ImageBatchPlanResult {
  if (input.items.length === 0) {
    return { ok: false, message: '未生成任何图片：请至少选择 1 个镜头' }
  }
  if (input.items.length > IMAGE_BATCH_LIMIT) {
    return {
      ok: false,
      message: `未生成任何图片：一次最多生成 ${IMAGE_BATCH_LIMIT} 个镜头（当前 ${input.items.length} 个）`,
    }
  }
  if (new Set(input.items.map((item) => item.groupId)).size !== input.items.length) {
    return { ok: false, message: '未生成任何图片：选择里有重复的镜头，请重新勾选' }
  }
  if (new Set(input.items.map((item) => item.imageNodeId)).size !== input.items.length) {
    return { ok: false, message: '未生成任何图片：多个镜头指向同一个图片节点，请重新勾选' }
  }

  const kinds: AssetKindMap = new Map(input.ownedAssets.map((asset) => [asset.id, asset.kind]))
  const problems: string[] = []
  const items: ImageBatchPlanItem[] = []

  for (const item of input.items) {
    const prefix = `${item.name}：`
    // 1) 同一来源：确认这一刻的实时快照必须与候选时完全一致
    const current = deriveImageBatchSnapshot({
      groupId: item.groupId,
      imageNodeId: item.imageNodeId,
      nodes: input.context.nodes,
      edges: input.context.edges,
      groups: input.context.groups,
    })
    if (!current.ok) {
      problems.push(`${prefix}${current.reason}，请重新核对`)
      continue
    }
    const drift = compareImageBatchSnapshot(item.snapshot, current.snapshot)
    if (drift) {
      problems.push(`${prefix}${drift}，请重新核对后再生成`)
      continue
    }

    // 1b) 确认等待期间这一镜是否已经开始/还在跑：taskId 与 busy 状态不当"漂移"看，
    //     但必须在这里重判 —— 否则会先替它付费，等轮到它才发现忙。
    if (
      current.snapshot.taskId
      || current.snapshot.status === 'queued'
      || current.snapshot.status === 'running'
    ) {
      problems.push(`${prefix}现在正在生成中，请等它结束或刷新后再确认`)
      continue
    }
    // 1c) 输入就绪 / 引用数量这些"每镜自己的阻塞条件"同样按当前状态重判
    const liveInputs = collectInputs(item.imageNodeId, [...input.context.nodes], [...input.context.edges])
    if (liveInputs.errors.length > 0) {
      problems.push(`${prefix}上游未就绪：${liveInputs.errors.join('；')}`)
      continue
    }

    // 2) 模型：以候选快照里的 modelId 为唯一来源，fresh 目录必须还有同一个
    const modelId = item.snapshot.modelId
    if (!modelId) {
      problems.push(`${prefix}没有选图片模型`)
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
    if (fresh.kind !== 'image') {
      problems.push(`${prefix}所选模型已不是图片模型`)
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

    // 3) 权威素材类型：text/image 之外一律不行；只有 image 要求参考图能力
    const references = assessReferences(
      current.snapshot.referenceIds,
      [],
      kinds,
      fresh.supports_reference,
      '图片节点',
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

    // 4) 钱包：按该模型的真实通道判；免费用完时按服务端规则半价转付费兜底
    const gate = walletGate(fresh, input.balances)
    if (gate.blocked) {
      problems.push(`${prefix}${gate.message}`)
      continue
    }

    items.push({
      groupId: item.groupId,
      name: item.name,
      imageNodeId: item.imageNodeId,
      prompt: current.snapshot.prompt,
      referenceIds: [...current.snapshot.referenceIds],
      model: freshInfo,
      snapshot: current.snapshot,
    })
  }

  if (problems.length > 0) {
    return { ok: false, message: `未生成任何图片：${problems.join('；')}` }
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
