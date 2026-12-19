import type { NodeStatus } from '@huabu/shared'
import type { Edge } from '@xyflow/react'

import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import { walletGate } from '@/canvas/balances'
import { collectInputs } from '@/canvas/inputs'
import type { CanvasBinding, CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  modelInfoOf,
  sameInputs,
  sameList,
  type BatchInputSnapshot,
  type BatchModelInfo,
} from './batchCommon'
import { dubbingTextProblem, modelKey } from './dubbing'
import { deriveRows } from './rows'

/**
 * 分镜配音批量生成的**纯规划**（无 React、无 store 写入、不发请求）。
 *
 * 与图片/视频批量的区别只有"目标节点是本镜的音频节点"，以及一条本轮特别收窄的
 * 边界（builder-check 已定，spec 有记）：
 *
 * **服务端 worker 对 audio 用的是 `upstream_text or prompt`** —— 只要音频节点有自己的
 * 上游正文（text / transcribe → audio 连线）或手动引用里的文本素材，真正被朗读的
 * 就不是节点上的 prompt。批量面板只能预览 prompt，那样"确认听到的内容"与"实际
 * 听到的内容"会不一致，所以本轮批量**只处理无任何入边、无任何手动引用的独立台词配音**：
 * 含引用的行明确禁选，并引导用户定位到原节点自己确认/移除引用，绝不自动删引用。
 * 原单节点与整图运行的引用能力完整保留。
 *
 * 边界：
 * - 候选只来自 `deriveRows`（与表格同一套"合法镜头"判定）；没有音频节点的镜头
 *   **照样列出**，但不可选，并明确说"不会自动创建"；
 * - 台词、模型、音色一律读节点已保存的值；音色是否合法**只认真实目录**，目录里
 *   没有音色就绝不编造、也绝不替用户换一个音色去付费；
 * - 说话人只进节点标题，绝不拼进朗读正文；
 * - 价格/钱包沿用 `priceNote` / `walletGate` 原口径，不拼跨钱包合计。
 */

/** 一次批量最多生成的镜头数（界面与执行器共用这一条） */
export const AUDIO_BATCH_LIMIT = 12

/** 规划输入：调用方传当前画布快照与真实目录/余额，函数本身只读 */
export interface AudioBatchContext {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
  models: readonly ModelDto[]
  credits: number
  freeCredits: number
}

/** 目录里的一个真实音色（id + 展示名） */
export interface AudioVoiceOption {
  id: string
  label: string
}

/**
 * 一镜当前选中的配音模型。
 *
 * 在图片/视频共用的 `BatchModelInfo` 之上**额外冻结真实音色目录**：
 * 没有这一份，"节点上的 voice 还合不合法"就无法证明，只能靠猜。
 */
export interface AudioBatchModelInfo extends BatchModelInfo {
  voices: readonly AudioVoiceOption[]
}

/** 音频节点的上游正文来源（有就必须禁选：服务端会用它代替 prompt） */
export interface AudioBatchBodyReference {
  inboundSourceIds: string[]
  manualRefIds: string[]
}

/** 确认那一刻冻结的一镜内容（执行器/计划在提交前逐字段对照） */
export interface AudioBatchSnapshot {
  groupId: string
  /** 分组完整成员（排序后比较，顺序不影响语义） */
  members: string[]
  imageNodeId: string
  videoNodeId: string | null
  audioNodeId: string
  modelId: string | null
  /** 节点上保存的音色；没有就是 null */
  voice: string | null
  /** 确认目录里该模型的真实音色 id（证明 voice 合法，也用于发现音色目录变化） */
  voiceIds: string[]
  prompt: string
  assetId: string | null
  status: NodeStatus
  taskId: string | null
  /** 音频节点的入边来源：非空就不属于"独立台词"，本轮不批量 */
  inboundSourceIds: string[]
  /** 音频节点的手动引用：非空同样会让上游正文覆盖台词 */
  manualRefIds: string[]
  referenceIds: string[]
  inputs: BatchInputSnapshot[]
  /** 同组其它成员的真实忙态：任一在跑，这一镜也不提交 */
  imageStatus: NodeStatus
  imageTaskId: string | null
  videoStatus: NodeStatus | null
  videoTaskId: string | null
}

export type AudioBatchSnapshotResult =
  | { ok: true; snapshot: AudioBatchSnapshot }
  | { ok: false; reason: string }

/** 表格里一镜的候选状态 */
export interface AudioBatchItem {
  groupId: string
  name: string
  /** 表内序号（1 起），与分镜表一致 */
  order: number
  /** 本镜的图片节点（镜头形态保证恰好 1 个）：没有配音节点时"定位"回落到它 */
  imageNodeId: string
  /** 这一镜的配音节点；没有就是 null（列出但不可选，绝不自动创建） */
  audioNodeId: string | null
  /** 节点上保存的模型标识；没选就是 null */
  modelId: string | null
  /** 目录里找不到就是 null（不虚构） */
  model: AudioBatchModelInfo | null
  /** 真实音色文案（目录标签优先，找不到就如实显示 id；没有音色就是「无音色」） */
  voiceText: string
  /** 真实价格文案（按该模型的通道），无模型时为空串 */
  priceLabel: string
  wallet: 'paid' | 'free' | null
  /** 音频节点上已有产物：勾选会重新生成并再次扣费 */
  hasAsset: boolean
  /** 音频节点自己的状态 */
  status: NodeStatus | null
  /** 台词预览：节点已保存的 prompt 原文（不裁剪、不拼说话人） */
  prompt: string
  /** 不能选/不能生成的原因；可选时为空串 */
  blockedReason: string
  selectable: boolean
  /** 默认勾选（没有音频产物且可执行） */
  defaultSelected: boolean
  /**
   * 这一镜的配音节点带正文引用（入边或手动引用）。
   *
   * 不是"错误"，而是本批次的明确边界：这类镜头本轮批量不接，原因与出口都在
   * `blockedReason` 里说清楚，界面据此给出"定位到原节点"的引导。
   */
  hasBodyReference: boolean
  /** 候选那一刻的冻结快照；没有音频节点时为 null */
  snapshot: AudioBatchSnapshot | null
}

export interface AudioBatchTable {
  items: AudioBatchItem[]
  /** 默认勾选的镜头 id（表内顺序，最多 AUDIO_BATCH_LIMIT 个） */
  defaultSelected: string[]
  selectableCount: number
}

export interface AudioBatchPlanItem {
  groupId: string
  name: string
  audioNodeId: string
  /** 提交时原样交给 `generate` 的台词与音色（与候选快照同一份） */
  prompt: string
  voice: string | null
  /** 本轮恒为空数组（含引用的镜头根本不进批次），保留字段以复用同一套执行器 */
  referenceIds: string[]
  /** 确认时 fresh 目录里的模型（能力/价格/通道/音色都以它为准） */
  model: AudioBatchModelInfo
  snapshot: AudioBatchSnapshot
}

/**
 * 已确认的批次。
 *
 * `binding` / `token` / `navigation` 是**确认那一刻**的完整上下文：执行器在每个
 * await 之后、每次网络/节点/余额写入之前都拿它跟现读值比一次。
 */
export interface AudioBatchPlan {
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  items: AudioBatchPlanItem[]
}

export interface AudioBatchPlanInput {
  /** 派生每镜冻结内容时用的画布快照：必须是**确认这一刻**的实时状态 */
  context: AudioBatchContext
  /** 用户勾选、并且要提交的那些候选（候选那一刻已冻结快照） */
  items: readonly AudioBatchItem[]
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  /** 确认前刚复核过的模型目录 */
  freshModels: readonly ModelDto[]
  /**
   * 确认前刚复核过的素材归属。
   *
   * 配音批量不接受任何引用（含引用的镜头在候选阶段就禁选），所以这里不参与判定；
   * 保留字段是为了与共享面板的 `BatchPanelBuildInput` 形状一致，不多写一套入口。
   */
  ownedAssets: readonly OwnedAssetMeta[]
  balances: { credits: number; freeCredits: number }
}

export type AudioBatchPlanResult =
  | { ok: true; plan: AudioBatchPlan }
  | { ok: false; message: string }

/** 模型信息 + 真实音色目录：音色合法性只能由目录定论 */
export function audioModelInfoOf(model: ModelDto): AudioBatchModelInfo {
  return {
    ...modelInfoOf(model),
    voices: (model.voices ?? []).map((voice) => ({ id: voice.id, label: voice.label })),
  }
}

/**
 * 配音节点的上游正文来源。
 *
 * `inbound` 是 text / transcribe → audio 的连线（服务端拼成 `upstream_text`），
 * `manual` 是节点自己的 `refAssetIds`（同样会被装进 `params` 变成上游正文）。
 * 两者任一非空，真正被朗读的就不再是节点 prompt。
 */
function bodyReferenceOf(
  audioNodeId: string | null,
  nodes: readonly CanvasNode[],
  edges: readonly Edge[],
): AudioBatchBodyReference {
  if (!audioNodeId) return { inboundSourceIds: [], manualRefIds: [] }
  const node = nodes.find((item) => item.id === audioNodeId)
  return {
    inboundSourceIds: edges.filter((edge) => edge.target === audioNodeId).map((edge) => edge.source),
    manualRefIds: [...(node?.data.refAssetIds ?? [])],
  }
}

/**
 * "这段配音不是独立台词"的用户可见说明（候选与确认共用同一句话）。
 *
 * 刻意不用实现术语（服务端 / 入边 / 目录）：用户只需要知道**为什么不能批量**、
 * **下一步去哪做**。真相是这段配音会用上游文字或引用素材朗读，与节点上可预览的
 * 台词可能不一致，所以只能回到原配音节点单独生成。
 */
export const AUDIO_BODY_REFERENCE_HINT = '这段配音使用了上游文字或引用素材，'
  + '请到原配音节点确认内容后单独生成；若要批量生成，请先移除引用。'

/**
 * 这一镜"除了台词本身"的忙态规则。
 *
 * **候选、确认、执行三处共用这一条**（只看快照字段）：配音自己、同组图片、
 * 同组视频任一在跑都算忙，否则会出现"候选挡住了、执行却照常付费"的缺口。
 */
export function audioBusyReasonOf(snapshot: AudioBatchSnapshot): string {
  if (snapshot.taskId || snapshot.status === 'queued' || snapshot.status === 'running') {
    return '配音正在生成中'
  }
  if (snapshot.imageTaskId || snapshot.imageStatus === 'queued' || snapshot.imageStatus === 'running') {
    return '这一镜的图片还在生成中'
  }
  if (
    snapshot.videoTaskId
    || snapshot.videoStatus === 'queued'
    || snapshot.videoStatus === 'running'
  ) {
    return '这一镜的视频还在生成中'
  }
  return ''
}

/** 台词是不是这一次能读的那一版：空 / 超 2000 码点都不提交 */
function promptProblemOf(prompt: string): string {
  return dubbingTextProblem(prompt) ?? ''
}

/**
 * 两份音色列表是不是同一份（按 id + 展示名比，顺序无关）。
 *
 * 只比"用户看到的那一组音色"：新增/删除音色，或同一个 id 的展示名变了，都算目录变化 ——
 * 用户确认时看到的是旧列表，实际扣费可能落在另一套音色上，必须先 0 提交重新核对。
 * 单纯顺序变化不算（用户看不到区别，也没有任何付费语义差异）。
 */
export function sameVoiceCatalog(
  a: readonly AudioVoiceOption[],
  b: readonly AudioVoiceOption[],
): boolean {
  if (a.length !== b.length) return false
  const labels = new Map(a.map((voice) => [voice.id, voice.label]))
  return b.every((voice) => labels.get(voice.id) === voice.label)
}

/** 音色与真实目录是否一致：返回中文原因，空串表示可用 */
function voiceProblemOf(
  voice: string | null,
  voices: readonly AudioVoiceOption[],
): string {
  if (voices.length === 0) {
    return voice
      ? `这个配音模型现在没有音色选项，节点上却存着旧音色（${voice}），请到原配音节点确认`
      : ''
  }
  if (!voice) return '这个配音模型需要先选一个音色（不会替你自动选一个去付费）'
  if (!voices.some((item) => item.id === voice)) {
    return `所选音色（${voice}）已不在这个配音模型的音色列表里，请到原配音节点重新选择`
  }
  return ''
}

/** 一镜现在的模型：节点保存的 modelId 必须能在目录里找到，找不到就是 null（不虚构） */
function rowModel(
  audioNodeId: string | null,
  nodes: readonly CanvasNode[],
  models: readonly ModelDto[],
): { modelId: string | null; found: ModelDto | undefined; info: AudioBatchModelInfo | null; voice: string | null } {
  const node = audioNodeId ? nodes.find((item) => item.id === audioNodeId) : undefined
  const raw = node?.data.modelId?.trim() ? node.data.modelId : ''
  const modelId = raw || null
  const found = modelId ? models.find((model) => modelKey(model) === modelId) : undefined
  const voice = node?.data.voice?.trim() ? node.data.voice : null
  return { modelId, found, info: found ? audioModelInfoOf(found) : null, voice }
}

/** 派生候选表：只读，绝不改画布、绝不发请求 */
export function planAudioBatch(context: AudioBatchContext): AudioBatchTable {
  const { nodes, edges, groups } = context
  const rows = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] }).rows

  const items: AudioBatchItem[] = []
  for (const row of rows) {
    const audioNodeId = row.audioNodeId
    const { modelId, found, info, voice } = rowModel(audioNodeId, nodes, context.models)
    const reference = bodyReferenceOf(audioNodeId, nodes, edges)
    const hasBodyReference = reference.inboundSourceIds.length > 0 || reference.manualRefIds.length > 0

    let snapshot: AudioBatchSnapshot | null = null
    let snapshotProblem = ''
    if (audioNodeId) {
      const derived = deriveAudioBatchSnapshot({
        groupId: row.groupId,
        audioNodeId,
        nodes, edges, groups,
        // 候选用当前真实目录固话音色：目录里没有的音色证明不了合法性
        voices: info?.voices,
      })
      if (derived.ok) snapshot = derived.snapshot
      else snapshotProblem = derived.reason
    }

    const problems: string[] = []
    if (!audioNodeId) {
      problems.push('此镜没有配音节点（本批不会自动创建，请先在分镜表里给这一镜添加配音）')
    } else {
      if (snapshotProblem) problems.push(snapshotProblem)
      if (hasBodyReference) problems.push(AUDIO_BODY_REFERENCE_HINT)
      const busy = snapshot ? audioBusyReasonOf(snapshot) : ''
      if (busy) problems.push(`${busy}（等这一镜结束后再选）`)
      const promptProblem = promptProblemOf(row.audioPrompt)
      if (promptProblem) problems.push(promptProblem)
      if (!modelId) {
        problems.push('没有选配音模型')
      } else if (!found) {
        problems.push(`所选模型（${modelId}）已不在当前目录里`)
      } else if (found.kind !== 'audio') {
        problems.push('所选模型不是配音模型')
      } else {
        const voiceProblem = voiceProblemOf(voice, info?.voices ?? [])
        if (voiceProblem) problems.push(voiceProblem)
      }
    }

    items.push({
      groupId: row.groupId,
      name: row.name,
      order: row.order,
      imageNodeId: row.imageNodeId,
      audioNodeId,
      modelId,
      model: info,
      voiceText: voiceTextOf(voice, info),
      priceLabel: info?.price.label ?? '',
      wallet: info ? (info.isFree ? 'free' : 'paid') : null,
      hasAsset: Boolean(row.audioAssetId),
      status: row.audioStatus,
      prompt: row.audioPrompt,
      blockedReason: problems[0] ?? '',
      selectable: problems.length === 0,
      // 默认只勾"没有音频产物、现在能执行"的镜头；已有音频的必须显式选
      defaultSelected: problems.length === 0 && !row.audioAssetId,
      hasBodyReference,
      snapshot,
    })
  }

  const defaultSelected = items
    .filter((item) => item.defaultSelected)
    .slice(0, AUDIO_BATCH_LIMIT)
    .map((item) => item.groupId)

  return {
    items,
    defaultSelected,
    selectableCount: items.filter((item) => item.selectable).length,
  }
}

/** 音色文案：目录里有就用真实标签，找不到就如实回退 id（不编造） */
export function voiceTextOf(voice: string | null, model: AudioBatchModelInfo | null): string {
  if (!voice) return '无音色'
  return model?.voices.find((item) => item.id === voice)?.label ?? voice
}

export type AudioBatchSelectionResult =
  | { ok: true; chosen: AudioBatchItem[] }
  | { ok: false; message: string }

/** 校验勾选：1..12 个、都在表里、都还能执行；超限明确阻止，不偷偷截断 */
export function validateAudioBatchSelection(
  items: readonly AudioBatchItem[],
  selectedIds: readonly string[],
): AudioBatchSelectionResult {
  const wanted = new Set(selectedIds)
  if (wanted.size === 0) {
    return { ok: false, message: `请至少选择 1 个镜头（一次最多 ${AUDIO_BATCH_LIMIT} 个）` }
  }
  if (wanted.size > AUDIO_BATCH_LIMIT) {
    return {
      ok: false,
      message: `一次最多批量生成 ${AUDIO_BATCH_LIMIT} 个镜头的配音（当前选了 ${wanted.size} 个），`
        + '请减少选择，不会自动截断',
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

/**
 * 派生某一镜的冻结内容（执行器在提交前再派生一次做对照）。
 *
 * `voices` 是"这次判定用的音色目录"：候选/确认用**实时目录**（目录变了就能发现），
 * 执行器用**确认时冻结的那一份**（运行期间目录变化不会凭空作废已付费的批次）。
 */
export function deriveAudioBatchSnapshot(input: {
  groupId: string
  audioNodeId: string
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
  voices?: readonly AudioVoiceOption[] | null
}): AudioBatchSnapshotResult {
  const { groupId, audioNodeId, nodes, edges, groups, voices } = input
  const model = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] })
  const row = model.rows.find((item) => item.groupId === groupId)
  if (!row) {
    // 分组被删、成员变化、组里出现第二个音频节点…… 都算"已不是合法镜头"，
    // 没有这一条的话，参数看起来没变（成员/边不在快照里）就还会照常提交并计费。
    const skipped = model.skipped.find((item) => item.groupId === groupId)
    return {
      ok: false,
      reason: skipped ? `这已不是合法镜头：${skipped.reason}` : '镜头分组已不存在',
    }
  }
  if (row.audioNodeId !== audioNodeId) {
    return { ok: false, reason: '配音节点已变化' }
  }
  const node = nodes.find((item) => item.id === audioNodeId)
  if (!node || node.data.kind !== 'audio') {
    return { ok: false, reason: '配音节点已不存在或类型已改变' }
  }
  const inputs = collectInputs(audioNodeId, [...nodes], [...edges])
  const reference = bodyReferenceOf(audioNodeId, nodes, edges)
  return {
    ok: true,
    snapshot: {
      groupId,
      members: [...new Set(groups.find((item) => item.id === groupId)?.memberIds ?? [])].sort(),
      imageNodeId: row.imageNodeId,
      videoNodeId: row.videoNodeId,
      audioNodeId,
      modelId: node.data.modelId?.trim() ? node.data.modelId : null,
      voice: node.data.voice?.trim() ? node.data.voice : null,
      voiceIds: (voices ?? []).map((voice) => voice.id),
      prompt: node.data.prompt ?? '',
      assetId: node.data.assetId ?? null,
      status: node.data.status,
      taskId: node.data.taskId ?? null,
      inboundSourceIds: reference.inboundSourceIds,
      manualRefIds: reference.manualRefIds,
      referenceIds: [...inputs.referenceIds],
      inputs: inputs.connections.map((connection) => ({
        sourceId: connection.sourceId,
        assetId: connection.assetId ?? null,
      })),
      imageStatus: row.imageStatus,
      imageTaskId: row.imageTaskId ?? null,
      videoStatus: row.videoStatus,
      videoTaskId: row.videoTaskId ?? null,
    },
  }
}

/**
 * 快照漂移：返回中文原因，`null` 表示"还是确认时的那个镜头"。
 *
 * 顺序按"用户最可能做了哪件事"排：成员 → 节点 → 模型 → 音色 → 目录 → 台词 → 产物 → 正文来源。
 * 状态/任务号故意不在这里判：那是"忙"，由 `audioBusyReasonOf` 给更准确的原因。
 */
export function compareAudioBatchSnapshot(
  expected: AudioBatchSnapshot,
  current: AudioBatchSnapshot,
): string | null {
  if (!sameList(expected.members, current.members)) return '分组成员已变化'
  if (expected.imageNodeId !== current.imageNodeId) return '本镜图片节点已变化'
  if ((expected.videoNodeId ?? null) !== (current.videoNodeId ?? null)) {
    return '本镜视频节点或图生视频连线已变化'
  }
  if (expected.audioNodeId !== current.audioNodeId) return '配音节点已变化'
  if ((expected.modelId ?? null) !== (current.modelId ?? null)) return '配音模型已改变'
  if ((expected.voice ?? null) !== (current.voice ?? null)) return '音色已改变'
  if (!sameList(expected.voiceIds, current.voiceIds)) return '这个配音模型的音色列表已变化'
  if (expected.prompt !== current.prompt) return '台词已改变'
  if ((expected.assetId ?? null) !== (current.assetId ?? null)) return '已有音频产物已变化'
  // 正文来源先于"上游产物"判：加了引用时两处都会变，但用户要看到的是
  // "这段配音会用上游文字朗读"这个可操作的结论，而不是一句泛泛的"上游产物变了"
  if (
    !sameList(expected.inboundSourceIds, current.inboundSourceIds)
    || !sameList(expected.manualRefIds, current.manualRefIds)
  ) {
    return '配音内容来源已变化（这段配音使用了上游文字或引用素材），请到原配音节点确认内容后单独生成'
  }
  if (!sameInputs(expected.inputs, current.inputs)) return '上游产物已变化'
  if (!sameList(expected.referenceIds, current.referenceIds)) return '参考素材已改变'
  return null
}

/**
 * 确认：把"勾选的镜头 + 刚复核过的目录/余额 + 完整上下文"冻结成一份批次。
 *
 * 四条硬规则：
 * 1. **同一来源**：候选快照与确认这一刻实时派生的快照必须逐字段一致；fresh 目录
 *    是 await，期间任何漂移都整批 0 提交，绝不"新 context 套旧校验"。
 * 2. **独立台词**：确认这一刻仍必须无任何入边、无手动引用 —— 否则实际朗读的不是
 *    节点 prompt，用户确认的内容就是假的。
 * 3. **真实音色**：以 fresh 目录为准；音色消失或模型已无音色目录都整批 0 提交，
 *    让用户自己修正，绝不静默换一个（那是拿用户的钱换声音）。
 * 4. **真实目标**：提交的节点 id 必须就是这一镜的音频节点，模型 kind 必须是 audio。
 */
export function buildAudioBatchPlan(input: AudioBatchPlanInput): AudioBatchPlanResult {
  if (input.items.length === 0) {
    return { ok: false, message: '未生成任何配音：请至少选择 1 个镜头' }
  }
  if (input.items.length > AUDIO_BATCH_LIMIT) {
    return {
      ok: false,
      message: `未生成任何配音：一次最多生成 ${AUDIO_BATCH_LIMIT} 个镜头`
        + `（当前 ${input.items.length} 个）`,
    }
  }
  if (new Set(input.items.map((item) => item.groupId)).size !== input.items.length) {
    return { ok: false, message: '未生成任何配音：选择里有重复的镜头，请重新勾选' }
  }
  const nodeIds = input.items
    .map((item) => item.audioNodeId)
    .filter((id): id is string => Boolean(id))
  if (new Set(nodeIds).size !== nodeIds.length) {
    return { ok: false, message: '未生成任何配音：多个镜头指向同一个配音节点，请重新勾选' }
  }

  const problems: string[] = []
  const items: AudioBatchPlanItem[] = []

  for (const item of input.items) {
    const prefix = `${item.name}：`
    if (!item.audioNodeId || !item.snapshot) {
      problems.push(`${prefix}此镜没有配音节点，未提交`)
      continue
    }
    // 1) 同一来源：确认这一刻的实时快照必须与候选时完全一致
    const current = deriveAudioBatchSnapshot({
      groupId: item.groupId,
      audioNodeId: item.audioNodeId,
      nodes: input.context.nodes,
      edges: input.context.edges,
      groups: input.context.groups,
      voices: item.model?.voices ?? null,
    })
    if (!current.ok) {
      problems.push(`${prefix}${current.reason}，请重新核对`)
      continue
    }
    // 1a) 边界重判优先于"漂移"：含正文引用的镜头要拿到可操作的引导，
    //     而不是一句"某字段变了"。它同样意味着整批 0 提交。
    const reference = {
      inboundSourceIds: current.snapshot.inboundSourceIds,
      manualRefIds: current.snapshot.manualRefIds,
    }
    if (reference.inboundSourceIds.length > 0 || reference.manualRefIds.length > 0) {
      problems.push(`${prefix}${AUDIO_BODY_REFERENCE_HINT}`)
      continue
    }
    const drift = compareAudioBatchSnapshot(item.snapshot, current.snapshot)
    if (drift) {
      problems.push(`${prefix}${drift}，请重新核对后再生成`)
      continue
    }
    // 1b) 忙态按**同一口径**重判：否则会先替它付费，等轮到它才发现忙
    const busy = audioBusyReasonOf(current.snapshot)
    if (busy) {
      problems.push(`${prefix}${busy}，请等它结束或刷新后再确认`)
      continue
    }
    // 1c) 台词重判：空台词 / 超长台词都不能提交
    const promptProblem = promptProblemOf(current.snapshot.prompt)
    if (promptProblem) {
      problems.push(`${prefix}${promptProblem}`)
      continue
    }

    // 2) 模型：以快照里的 modelId 为唯一来源，fresh 目录必须还有同一个
    const modelId = current.snapshot.modelId
    if (!modelId) {
      problems.push(`${prefix}没有选配音模型`)
      continue
    }
    if (item.modelId !== modelId || item.model?.key !== modelId) {
      problems.push(`${prefix}模型与确认时的快照不一致，请重新核对`)
      continue
    }
    const fresh = input.freshModels.find((model) => modelKey(model) === modelId)
    if (!fresh) {
      problems.push(`${prefix}所选配音模型已不在最新模型目录里`)
      continue
    }
    if (fresh.kind !== 'audio') {
      problems.push(`${prefix}所选模型已不是配音模型`)
      continue
    }
    const freshInfo = audioModelInfoOf(fresh)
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

    // 3) 音色：先比"候选时给用户看的音色列表"与 fresh 是否同一份 ——
    //    只校验当前 voice 还在不在是不够的：新增/删除其它音色、或同一个音色的展示名
    //    变了，用户都可能为"另一套音色"付钱，同样必须先 0 提交重新核对。
    if (item.model && !sameVoiceCatalog(item.model.voices, freshInfo.voices)) {
      problems.push(`${prefix}音色列表已变化，请重新核对后再确认（不会替你自动换一个音色）`)
      continue
    }
    const voice = current.snapshot.voice
    const freshVoiceProblem = voiceProblemOf(voice, freshInfo.voices)
    if (freshVoiceProblem) {
      problems.push(`${prefix}${freshVoiceProblem}`)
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
      audioNodeId: item.audioNodeId,
      prompt: current.snapshot.prompt,
      voice,
      referenceIds: [...current.snapshot.referenceIds],
      model: freshInfo,
      // 音色目录换成 fresh 的真实那一份：执行器重派生时用同一份做对照
      snapshot: { ...current.snapshot, voiceIds: freshInfo.voices.map((one) => one.id) },
    })
  }

  if (problems.length > 0) {
    return { ok: false, message: `未生成任何配音：${problems.join('；')}` }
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
