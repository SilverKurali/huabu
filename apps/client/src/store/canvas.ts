import { modelChannel, type CanvasNodeData, type NodeKind } from '@huabu/shared'
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type XYPosition,
  type Viewport,
} from '@xyflow/react'
import { create } from 'zustand'

import { listModels, type ModelDto } from '@/api/client'
import { applyCharacterToTarget, type CharacterSource } from '@/canvas/character/applyCharacter'
import type { FixChange } from '@/canvas/director/fixes'
import { connectionError } from '@/canvas/connection'
import { autoLayoutNodeSize, computeAutoLayout } from '@/canvas/autoLayout'

import {
  ApiError,
  NetworkError,
  getCanvas,
  nodeDataToDto,
  resultDataFromDto,
  saveCanvas,
  type CanvasNodeDto,
  type CanvasState,
  type OwnedAssetMeta,
} from '@/api/client'
import {
  DRAFT_SCHEMA,
  describeDraftOffer,
  readDraft,
  removeDraft,
  writeDraft,
  type CanvasDraft,
  type DraftOffer,
} from './draft'
import { currentIdentity, sessionKey } from './identity'
import {
  mergeViewportStudios,
  readViewportStudios,
  type StudioSceneKind,
  type StudioScenePayload,
  type StudioSceneState,
} from './studioScenes'
import { runAssetDrop, type AssetDropResult, type DropKind } from '@/canvas/assetDrop'
import { reconcileLoadedTasks } from '@/canvas/reconcileTasks'
import { startCanvasTaskWatch } from '@/task/canvasTaskWatch'
import {
  buildClipboard,
  pasteGraph,
  type ClipPayload,
} from './clipboard'
import { HISTORY_LIMIT, createHistory, sameSnapshot, type GraphSnapshot } from './history'
import { confirmOwnedAssetIds } from './assetOwnership'
import { MAX_SAVE_BYTES, checkCanvasBudget } from './canvasBudget'
import { MAX_FLOW_BYTES, prepareImport, type ImportPlan } from './flowFile'
import { describeMissing, findTemplate, missingKinds, type TemplateId } from './templates'
import { remapGraph, type GraphDraft } from './graphCodec'
import type { GuidedPlan } from '@/canvas/guided/templateSpecs'
import {
  STORYBOARD_DUBBING_SPEAKER_LIMIT,
  STORYBOARD_DUBBING_TEXT_LIMIT,
  dubbingNodeTitle,
  modelKey,
} from '@/canvas/storyboard-table/dubbing'
import {
  buildStoryboardGraph,
  normalizeStoryboardRefs,
  planStoryboard,
  type StoryboardForm,
} from '@/canvas/storyboard/planner'
import { uploadAudio, uploadImage, uploadVideo } from '@/api/client'
import { uploadDocument, type DocumentUploadResult } from '@/api/uploadDocument'
import { reconcileNodes } from './reconcile'
import { nextRetryDelay, type SaveStatus } from './saveState'
import { useProjectStore } from '@/project/store'

export type CanvasNode = Node<CanvasNodeData>

/** Agent 可以下发的画布操作 */
export type AgentOperation =
  | { op: 'add_node'; id?: string; kind: NodeKind; title?: string; prompt?: string; x?: number; y?: number; model_id?: string }
  | { op: 'connect'; source: string; target: string }
  | { op: 'set_prompt'; id: string; prompt: string }
  | { op: 'set_model'; id: string; model_id: string }
  | { op: 'run'; ids: string[] }

export interface CanvasGroup {
  id: string
  name: string
  x: number
  y: number
  w: number
  h: number
  /** 成员节点 id。框的位置由成员算包围盒得出，节点移动会自动贴合 */
  memberIds: string[]
}

const TITLES: Record<NodeKind, string> = {
  image: '图片节点',
  video: '视频节点',
  audio: '音频节点',
  text: '文本节点',
  transcribe: '转文字节点',
  edit: '智能剪辑',
  // 新建剧本节点的默认标题；用户改成自己的剧名后不再跟随
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

let seq = 1

/** 节点是否正在执行：这类节点不允许被删除/被导入替换覆盖 */
function isBusy(node: CanvasNode): boolean {
  return Boolean(node.data.taskId)
    || node.data.status === 'queued'
    || node.data.status === 'running'
}

const BUSY_DELETE_MESSAGE = (titles: string[]): string =>
  `${titles.length} 个节点正在生成中（${titles.join('、')}），请等它结束后再删除，避免留下已扣款的孤儿任务`

// ---------- 撤销/重做 ----------

const history = createHistory(HISTORY_LIMIT)
/** 嵌套编辑深度：一次批量操作只留一条历史 */
let editDepth = 0
/** 拖动起点快照：拖动过程中的每一帧都不单独入栈 */
let dragStart: GraphSnapshot | null = null
/** 剪贴板与连续粘贴的偏移序号（不持久化） */
let pasteSeq = 0

/** 只有这些字段属于"用户编辑"，轮询写入的 status/assetId/taskId 不进历史 */
const HISTORY_EDIT_FIELDS = new Set(['title', 'prompt', 'modelId', 'voice', 'refAssetIds'])
/** 连续输入型字段：1.5 秒内的连续修改合并成一条历史，否则打一个字就多一条撤销 */
const COALESCE_FIELDS = new Set(['prompt', 'voice'])
const COALESCE_MS = 1500
let lastCoalesced: { nodeId: string; at: number } | null = null

function snapshotGraph(): GraphSnapshot {
  const { nodes, edges, groups } = useCanvasStore.getState()
  return { nodes, edges, groups }
}

function syncHistoryDepth() {
  const depths = history.depths()
  useCanvasStore.setState({ canUndo: depths.canUndo, canRedo: depths.canRedo })
}

/** 同步编辑：整个回调只产生一条历史；嵌套调用由外层统一记账 */
function edit<T>(mutate: () => T): T {
  if (editDepth > 0) return mutate()
  const before = snapshotGraph()
  editDepth++
  try {
    return mutate()
  } finally {
    editDepth--
    if (!sameSnapshot(before, snapshotGraph())) history.commit(before)
    syncHistoryDepth()
  }
}

/**
 * 把历史快照放回画布。
 *
 * 节点集合/位置来自快照，但执行态（任务、产物、结算警告）仍以当前服务端状态为准：
 * 撤销不能把已扣款的成功产物退回成"运行中"，也不能让失败任务复活。
 */
function applyHistorySnapshot(snapshot: GraphSnapshot) {
  const current = useCanvasStore.getState()
  const nodes = reconcileNodes(snapshot.nodes, current.nodes)
  const ids = new Set(nodes.map((node) => node.id))
  useCanvasStore.setState({
    dirty: true,
    nodes,
    edges: snapshot.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
    groups: snapshot.groups.flatMap((group) => {
      if (group.memberIds.length === 0) return [group]
      const memberIds = group.memberIds.filter((id) => ids.has(id))
      return memberIds.length > 0 ? [{ ...group, memberIds }] : []
    }),
    connectionNotice: '',
  })
}

/** 分镜流程的落点：没有任何内容时用入口给的坐标，否则排到既有内容最右侧之后 */
function storyboardOrigin(
  origin: { x: number; y: number },
  nodes: CanvasNode[],
  groups: CanvasGroup[],
): { x: number; y: number } {
  const rights: number[] = []
  for (const node of nodes) {
    rights.push(node.position.x + (node.measured?.width ?? STORYBOARD_FALLBACK_NODE_W))
  }
  for (const group of groups) rights.push(group.x + group.w)
  if (rights.length === 0) return origin
  return { x: Math.max(...rights) + STORYBOARD_APPEND_GAP, y: origin.y }
}

/**
 * 素材中心插入时的默认模型 / 音色预填。
 *
 * 为什么必须在**插入的同一个事务之前**填好：节点卡上的 PromptPanel 一挂载（收起态也挂）
 * 就会跑两条"补默认值"的 effect —— 模型不在可选列表里就写回第一个，音色不合法就写回第一个。
 * 这两次都是 `updateNodeData`，各自会产生一条历史，于是"加入素材"这条批量操作会被拆成
 * 三四条撤销记录：用户按一次撤销只退掉自动补的默认值，节点还在（看起来像撤销失效）。
 *
 * 所以这里按 PromptPanel 自己的选择规则先算好写进节点：
 * - 同 `kind` 的模型里按 `credit_rate` 升序、再按 `id` 升序取第一个（与面板的
 *   `usableModels` 排序完全一致；新节点没有上游图片，因此不做能力过滤）；
 * - 模型 id 用面板同一个表达式 `String(uid ?? id)`；
 * - 音色取该模型 `voices[0].id`；没有音色列表就不写（面板那边同样不会写）。
 *
 * 目录里没有该类型的模型时**什么都不填**：宁可不写，也不虚构一个不存在的模型 id。
 */
function defaultModelFor(models: readonly ModelDto[], kind: string): ModelDto | null {
  // 按**生成通道**挑模型，不是按节点品类：script 节点借 text 模型，
  // 用 node.kind 直接比会永远挑不到（与 PromptPanel 同一口径）
  const channel = modelChannel(kind as NodeKind)
  const list = models.filter((model) => model.kind === channel)
  if (list.length === 0) return null
  const sorted = [...list].sort(
    (a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id),
  )
  return sorted[0]
}

/** 与 PromptPanel 一致的模型标识（同一模型可在多个供应商下各有一条，优先 uid） */
function modelKeyOf(model: ModelDto): string {
  return String(model.uid ?? model.id)
}

/** 卡片上挂了 PromptPanel 的节点类型（转文字节点用的是 TranscribePanel，单独判） */
const PANEL_KINDS = new Set<string>([
  'image', 'video', 'audio', 'text', 'script', 'director', 'edit',
  // 角色卡的 CharacterPanel 底部就是 PromptPanel：同样会补默认模型/音色，
  // 不列进来会让"插入素材时多出几条撤销记录"的老问题在角色卡上重演
  'character',
])

/**
 * 在"给定模型目录"下，这个已有节点会不会被 PromptPanel 补/改默认值？
 *
 * 这是上面那段注释的另一半：我们发布新目录时，**已有节点**的面板也会看到它，
 * 一旦它发现"节点里的模型不在列表里"就会写回新的默认模型（音色同理），
 * 各自又是一条历史 —— 用户按一次撤销只退掉那次改写，R7 加进去的素材还在。
 * 所以插入前要能判断"发布这份目录会不会动到旧节点"，用的是面板自己的规则：
 * - 该类型在目录里没有模型 → 两条 effect 都直接返回，不写；
 * - 有图片输入时才按能力筛（上游图片产物 / 手动挑的参考图），再做价格+id 排序；
 * - 模型那条 effect 先算 `next = 可用列表第一项 ?? ''`，**`next === 当前值` 就直接返回**，
 *   所以"当前没选模型、可用列表又恰好为空"时它什么都不写（不能判成改写，否则用户
 *   刷新多少次都过不去）；反过来"当前有旧模型、筛选后列表为空"时 next 会变成 ''，
 *   那一次是真的会把旧模型清掉，必须算改写；
 * - 模型没被改写、且当前值确实是可用模型之一时，才轮到音色：没有音色列表却存了音色 →
 *   会清空，音色不在列表 → 会写第一个。
 */
function panelWouldRewrite(
  node: CanvasNode,
  models: readonly ModelDto[],
  nodes: readonly CanvasNode[],
  edges: readonly Edge[],
): boolean {
  // 转文字节点用的是 TranscribePanel：它的自动补值只有一条窄规则 ——
  // "模型为空、且目录里有 transcribe 模型" 时写入**目录第一项**（不排序、不校验已存在的值、
  // 也没有音色）。已存了非空模型（哪怕已经下架）它都不动，所以这里也照这个规则判，
  // 不能因为"它没有 PromptPanel"就整类放过。
  if (node.data.kind === 'transcribe') {
    if (node.data.modelId) return false
    return models.some((model) => model.kind === 'transcribe')
  }
  if (!PANEL_KINDS.has(String(node.data.kind))) return false
  // 面板在 script 节点上筛的是 text 模型；这里必须跟着通道走，否则"目录里没有
  // script 品类模型"会把一次真实的默认模型改写误判成"不会改写"
  const channel = modelChannel(node.data.kind)
  const kindModels = models.filter((model) => model.kind === channel)
  if (kindModels.length === 0) return false

  const upstreamImage = edges.some((edge) => {
    if (edge.target !== node.id) return false
    const source = nodes.find((item) => item.id === edge.source)
    // 角色卡的产物是图片（定妆照），必须和 image 一样算"有图片输入"。
    // 漏掉它会让下面按能力筛模型的那一步与面板的真实行为不一致：
    // 面板筛了（只留支持参考图的模型），这里没筛，于是"发布新目录会不会改写旧节点"
    // 判成 false，插入素材时又多出一条撤销记录。
    const kind = source?.data.kind
    return (kind === 'image' || kind === 'character') && Boolean(source?.data.assetId)
  })
  const manualImages = node.data.refAssetIds?.length ?? 0
  const hasImageInput = upstreamImage
    || (manualImages > 0 && (channel === 'image' || channel === 'text'))

  let usable = kindModels
  if (hasImageInput) {
    if (channel === 'image') usable = kindModels.filter((model) => model.supports_reference)
    else if (channel === 'text') usable = kindModels.filter((model) => model.supports_image_input)
  }
  usable = [...usable].sort((a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id))

  const current = String(node.data.modelId ?? '')
  // 面板的两步：先看当前值还在不在可用列表里（在就不写，哪怕有更便宜的新模型），
  // 不在才取可用列表第一项写回 —— 但**新值与当前值相同就直接 return 不写**。
  // 少这一步会把"当前为空 + 可用列表也为空"误判成改写（面板其实什么都不做），
  // 用户刷新多少次都过不去。
  const stillValid = usable.some((model) => modelKeyOf(model) === current)
  if (!stillValid) {
    const next = usable.length > 0 ? modelKeyOf(usable[0]) : ''
    if (next !== current) return true
  }

  // 角色卡的音色是"给配音用的角色音色"，挂在角色卡自己身上，不跟任何模型绑定：
  // CharacterPanel 没有任何按模型清空音色的 effect，所以这里不能按 PromptPanel 的
  // 音色规则判它，否则一次目录发布会给角色卡记下一条"音色被清空"的假历史。
  if (node.data.kind === 'character') return false

  // 模型不写时，只有当前值真的是某个可用模型，音色那条 effect 才会动
  const model = kindModels.find((item) => modelKeyOf(item) === current)
  if (!model) return false
  const voices = model.voices ?? []
  if (voices.length === 0) return Boolean(node.data.voice)
  return !voices.some((voice) => voice.id === node.data.voice)
}

/** 图定义 → 画布节点/边/分组（插入图、导入预算、模板共用同一套构造） */
function partsFromGraph(graph: GraphDraft): {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
} {
  const nodes: CanvasNode[] = graph.nodes.map((node) => ({
    id: node.id,
    type: node.kind,
    position: { x: node.x, y: node.y },
    data: {
      kind: node.kind as NodeKind,
      title: node.title,
      status: (node.status as CanvasNodeData['status']) ?? 'idle',
      ...resultDataFromDto(node),
      prompt: typeof node.params?.prompt === 'string' ? node.params.prompt : undefined,
      modelId: typeof node.params?.model_id === 'string' ? node.params.model_id : undefined,
      voice: typeof node.params?.voice === 'string' ? node.params.voice : undefined,
      refAssetIds: Array.isArray(node.params?.ref_asset_ids)
        ? (node.params.ref_asset_ids as string[])
        : undefined,
    },
  }))
  const edges: Edge[] = graph.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }))
  const groups: CanvasGroup[] = graph.groups.map((group) => ({
    id: group.id, name: group.name, x: group.x, y: group.y, w: group.w, h: group.h,
    memberIds: (group.member_ids ?? []).filter((id) => nodes.some((node) => node.id === id)),
  })).filter((group) => group.memberIds.length > 0)
  return { nodes, edges, groups }
}

/** 导入时绑定的上下文：await 期间换账号/换服务器/换画布都必须作废 */
export interface ImportBind {
  session: string
  epoch: number
  canvasId: string
}

export interface ImportPreview {
  plan: ImportPlan
  bind: ImportBind
}

/** 撤销/重做会删掉快照里没有的节点：其中有活动任务时必须拦下 */
function busyNodesDroppedBy(next: GraphSnapshot): CanvasNode[] {
  const nextIds = new Set(next.nodes.map((node) => node.id))
  return useCanvasStore.getState().nodes.filter((node) => isBusy(node) && !nextIds.has(node.id))
}

interface SaveSnapshot {
  canvasId: string
  /**
   * 入队那一刻的会话（服务器 + 用户）。
   * saveCanvas 内部读的是"当前"地址与 token，所以排队快照必须自己带身份：
   * 否则换号/换服务器之后，旧快照会借用新身份发出去。
   */
  session: string
  /** 会话世代：同一账号重新登录也算新世代，旧世代响应一律不采信 */
  epoch: number
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
  viewport: Viewport
  /**
   * 画布级 3D 场景（见 `store/studioScenes.ts` 的借位说明）。
   *
   * 它**不放进 `viewport` 那份快照**：`setViewport` 是整对象替换，场景留在
   * viewport 里会被用户拖一下画布抹掉。所以进快照时单独抓一份引用，
   * 发送前再合并回 `viewport.studios`。
   *
   * 它**不进画布 undo 栈**：`applyHistorySnapshot` 是整份替换 nodes，
   * 场景是画布级附加信息、与 nodes 无关，因此天然不在历史里。
   * 方向台自己有撤销栈（`studios/director3d/history.ts`），两边不打架。
   */
  studios: StudioSceneState
  /** 非空表示场景格式高于本机：只允许查看，拒绝保存覆盖 */
  blocked: boolean
  /** 入队那一刻的版本，仅在拿不到更新版本时兜底 */
  version: number
}

interface SaveOutcome {
  ok: boolean
  conflict?: boolean
  error?: unknown
  /** 会话/画布已变，本次结果作废：不写状态、不排重试、不上报失败 */
  aborted?: boolean
  /** 场景格式高于本机：本次没有发送，也不能当成普通失败去重试 */
  blocked?: boolean
  /** 这次保存属于哪块画布：失败处理必须据此判断是否还在同一画布上 */
  canvasId?: string
}

interface QueuedSave {
  snap: SaveSnapshot
  resolve: (outcome: SaveOutcome) => void
}

/**
 * 持久化队列：自动保存与"生成前强制保存"共用同一条串行链。
 *
 * 并发的两次保存如果各自带着同一个版本号提交，第二次必然被服务端判为
 * 409 冲突（自己和自己撞）。所以这里同一时刻只允许一个 PUT 在飞。
 *
 * 每次入队都绑定「那一刻的画布快照」：排队期间用户切到别的画布，
 * 排队的请求仍然保存它当初那块画布，不会把 B 的数据写到 A 上，
 * 也不会因为切换而丢掉 A 在排队期间的新编辑。合并只发生在同一画布内。
 */
let saving = false
let waiting: QueuedSave[] = []
/** 会话世代：登录/切换身份/主动重置时 +1 */
let sessionEpoch = 0
/** 每个「会话 + 画布」最后一次成功保存拿到的版本号，串行续写与切走后都靠它 */
const lastVersion = new Map<string, number>()

function currentSession(): string {
  return sessionKey(currentIdentity())
}

/**
 * 画布世代：每次 loadFromServer 与 beginSession 都 +1。
 *
 * 刻意独立于 sessionEpoch —— 后者只服务于保存队列（排队快照、重试、
 * 版本记忆），把画布切换塞进去会改变既有保存语义。但"切到 B 再切回 A"
 * 时 canvasId 会变回原值，只看 id 挡不住延迟返回的异步结果，
 * 所以模板插入还需要这一层世代。
 */
let canvasEpoch = 0

/** 引导模板的节点横向间距（与基础模板一致） */
const GUIDED_GAP_X = 420

/** 分镜流程的追加落点：既有内容最右侧之后留 80px */
const STORYBOARD_APPEND_GAP = 80
/** 未测量节点的兜底宽度：与 GroupFrames 的 NODE_W 一致 */
const STORYBOARD_FALLBACK_NODE_W = 350

/**
 * 模型目录请求序号：早发晚到的响应不能覆盖更新的目录。
 *
 * 引导弹窗在插入成功后会把"刚刚复核过的目录"同步发布进来并 ++ 本序号，
 * 让仍在飞（甚至是在插入之前发出的）loadModels 变成过期请求。
 */
let modelsRequestSeq = 0
/** 目录刷新的 in-flight 去重：并发挂载的面板共用同一次请求（R90） */
let modelsRefreshInFlight: Promise<void> | null = null

/**
 * 任务看门狗的解挂函数（`task/canvasTaskWatch.ts`）。
 *
 * 为什么要有它：`reconcileLoadedTasks()` 原先只在 `loadFromServer()` 末尾被调一次，
 * 于是"在弹窗里点了生成、再把弹窗关掉"的节点再没人回收，永远停在排队中
 * （`docs/verification/ux-walkthrough-2026-11-15.md` §1.2）。看门狗让它在画布开着
 * 期间一直盯着，**不依赖任何弹窗是否还挂载**。
 *
 * 每次 `loadFromServer` 重挂一次：旧画布的定时器必须收掉，否则换了画布还在扫旧节点
 * （扫描读的是当前 store，不会写错人，但那是白烧的请求）。
 */
let stopTaskWatch: (() => void) | null = null

/**
 * 把"拉目录失败"翻译成一句用户看得懂的话。
 *
 * 分成三类是因为三种成因的下一步动作不同：连不上要查网络/服务地址，5xx 是服务端
 * 的事，其余多半是偶发。**不许**把这些都糊成"没有模型"（§1.3）。
 */
function modelsErrorText(error: unknown): string {
  if (error instanceof NetworkError) return '读不到模型目录：连不上服务器（检查网络或服务地址）'
  if (error instanceof ApiError) {
    return `读不到模型目录：服务端返回 ${error.status}${error.message ? `（${error.message}）` : ''}`
  }
  return '读不到模型目录：请求失败，请重试'
}

/** 画布上还有没有"挂着 taskId 且仍是排队/运行中"的节点（看门狗的唯一判据） */
function hasPendingTaskNodes(nodes: readonly CanvasNode[]): boolean {
  return nodes.some(
    (node) => Boolean(node.data.taskId)
      && (node.data.status === 'queued' || node.data.status === 'running'),
  )
}

/**
 * 余额写入版本（纯内存计数器）。
 *
 * 用途只有一个：**迟到的余额响应不能覆盖更晚的余额写入**。
 * 典型竞态：A 终态发起 `/me` 刷新（读回 97）但响应很慢，期间 B 的 generate
 * 回执已经把余额写成 94 —— A 回来时绑定/token/画布都没变，光靠上下文守卫挡不住。
 * 发起刷新时记住版本，落地前要求版本没变过。
 *
 * 它不参与持久化、不进撤销历史，也不改变 `setBalances` 的接口语义。
 */
let balancesWriteSeq = 0

/** 当前余额写入版本：发起余额刷新时记下，响应回来时再比一次 */
export function balancesRevision(): number {
  return balancesWriteSeq
}

/** 弹窗打开时绑定一次。缺画布或缺身份时返回 null，调用方必须拒绝插入。 */
export interface CanvasBinding {
  session: string
  canvasId: string
  epoch: number
  canvasEpoch: number
}

export function canvasBinding(): CanvasBinding | null {
  const { canvasId } = useCanvasStore.getState()
  const identity = currentIdentity()
  if (!canvasId || !identity) return null
  return { session: sessionKey(identity), canvasId, epoch: sessionEpoch, canvasEpoch }
}

/** 现读现比：会话、画布、保存世代、画布世代四者全部一致才算同一个绑定。 */
export function isSameBinding(bind: CanvasBinding): boolean {
  const { canvasId } = useCanvasStore.getState()
  return (
    Boolean(canvasId)
    && canvasId === bind.canvasId
    && sessionEpoch === bind.epoch
    && canvasEpoch === bind.canvasEpoch
    && currentSession() === bind.session
  )
}

/**
 * 分镜表专用绑定核对：在 `isSameBinding` 之上再要求"导航目标就是已装载的那张图"。
 *
 * `canvasBinding()` 只能反映**已装载**的画布 store。切画布时 `project/store` 的
 * `canvasId` 先变，随后才 GET 并 `loadFromServer`；在这个间隙里画布 store 里仍是
 * 旧图，光比 `isSameBinding` 会认为一切正常，于是分镜表的写入会落到一张用户
 * 已经离开的图上（随后被丢弃或被自动保存覆盖）。所以这里多问一次导航目标。
 */
export function isSameStoryboardBinding(bind: CanvasBinding): boolean {
  if (useProjectStore.getState().canvasId !== bind.canvasId) return false
  return isSameBinding(bind)
}

// ---------- 素材中心：批量把素材插回画布 ----------

/** 一次最多插入的素材数（与素材中心 UI 的勾选上限一致） */
export const LIBRARY_INSERT_LIMIT = 12
/** 节点标题最长保留的 Unicode 字符数（按码点算，emoji 不算两个） */
export const LIBRARY_LABEL_LIMIT = 128

/** 素材中心选中的一项。`kind` 与 GET /api/library/catalog 的 kind 一致。 */
export interface LibraryInsertItem {
  assetId: string
  /** 只允许这三类：图片 / 音频 / 视频 */
  kind: 'image' | 'audio' | 'video'
  /** 展示名（文件名或"格式 · 时间"），最长 128 个 Unicode 字符 */
  label: string
}

/** 批量插入结果：`added` 是真正落到画布上的节点数，失败恒为 0 */
export interface LibraryInsertResult {
  ok: boolean
  added: number
  message?: string
}

function versionKey(session: string, canvasId: string): string {
  return `${session}|${canvasId}`
}

/** 快照所属的会话是否仍然是当前会话（世代与身份都要对上） */
function isLiveSnapshot(snap: SaveSnapshot): boolean {
  return snap.epoch === sessionEpoch && currentSession() === snap.session
}

function snapshotCurrent(): SaveSnapshot | null {
  const { canvasId, nodes, edges, groups, viewport, studioScenes, studioBlocked, version } =
    useCanvasStore.getState()
  if (!canvasId) return null
  return {
    canvasId,
    session: currentSession(),
    epoch: sessionEpoch,
    nodes,
    edges,
    groups,
    viewport,
    studios: studioScenes,
    blocked: studioBlocked !== '',
    version,
  }
}

/** 会话已变：本次结果作废，任何状态都不写 */
function abortedOutcome(snap: SaveSnapshot): SaveOutcome {
  return { ok: false, aborted: true, canvasId: snap.canvasId }
}

async function persist(snap: SaveSnapshot): Promise<SaveOutcome> {
  // 发出去之前先核对会话：绝不借用新账号/新服务器的凭据发送旧画布的快照
  if (!isLiveSnapshot(snap)) return abortedOutcome(snap)

  // 场景格式高于本机：宁可不保存，也不把别人的场景写没（load 时已标脏并提示）
  if (snap.blocked) return { ok: false, blocked: true, canvasId: snap.canvasId }

  // 版本号要取"落笔这一刻"的最新成功版本：排队的请求可能比前一次保存更早入队，
  // 用入队时的版本会拿旧号提交，直接被服务端判成冲突。
  const key = versionKey(snap.session, snap.canvasId)
  const now = useCanvasStore.getState()
  const latest = lastVersion.get(key)
  const version =
    now.canvasId === snap.canvasId
      ? Math.max(now.version, latest ?? now.version)
      : (latest ?? snap.version)
  try {
    const saved = await saveCanvas(snap.canvasId, {
      // 场景独立成片，发出去时合并回 `viewport.studios`（借位原因见 studioScenes.ts）。
      // 本画布没有场景时这里**不带** `studios` 键：服务端按「缺省即保留」处理，
      // 于是任何不认识这个键的调用方（含已经发布的老客户端）保存后都不会把场景抹掉。
      viewport: mergeViewportStudios(snap.viewport, snap.studios),
      nodes: snap.nodes.map((n) => nodeDataToDto(n.id, n.position, n.data)),
      edges: snap.edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      groups: snap.groups.map((g) => ({ ...g, member_ids: g.memberIds })),
      version,
    })
    // 请求期间换了账号/服务器/世代：响应不再可信，版本号也不回写
    if (!isLiveSnapshot(snap)) return abortedOutcome(snap)
    lastVersion.set(key, saved.version)
    const after = useCanvasStore.getState()
    if (after.canvasId === snap.canvasId) {
      // 保存过程中又改了东西就继续标脏，等下一次保存把它带走
      const untouched =
        after.nodes === snap.nodes &&
        after.edges === snap.edges &&
        after.groups === snap.groups &&
        after.viewport === snap.viewport &&
        after.studioScenes === snap.studios
      useCanvasStore.setState({ version: saved.version, dirty: !untouched })
    }
    // 已经切到别的画布：只记录版本号，绝不把别的画布的数据或版本写回去
    return { ok: true }
  } catch (error) {
    if (!isLiveSnapshot(snap)) return abortedOutcome(snap)
    const conflict = error instanceof ApiError && error.status === 409
    return { ok: false, conflict, error, canvasId: snap.canvasId }
  }
}

async function drainSaves(): Promise<void> {
  saving = true
  try {
    while (waiting.length > 0) {
      // 只合并同一会话同一画布的请求：不同画布、不同账号各写各的，绝不能互相顶替
      const head = waiting[0].snap
      const batch = waiting.filter(
        (item) => item.snap.canvasId === head.canvasId
          && item.snap.session === head.session
          && item.snap.epoch === head.epoch,
      )
      waiting = waiting.filter((item) => !batch.includes(item))
      // 同一画布的多条请求取最后一条（最新编辑），合并成一次 PUT
      const snap = batch[batch.length - 1].snap
      const outcome = await persist(snap)
      for (const item of batch) item.resolve({ ...outcome, canvasId: snap.canvasId })
    }
  } finally {
    saving = false
  }
}

/** 入队一次保存；返回的 Promise 在本请求（或同画布合并后的那一批）落盘后结算 */
function enqueueSave(): Promise<SaveOutcome> {
  return new Promise<SaveOutcome>((resolve) => {
    const snap = snapshotCurrent()
    if (!snap) {
      resolve({ ok: false })
      return
    }
    waiting.push({ snap, resolve })
    if (!saving) void drainSaves()
  })
}

/**
 * 自动重试定时器。
 *
 * 只允许一个在飞：新失败覆盖旧定时器，避免同一块画布堆出多条重试。
 * 触发时必须再核对画布，旧画布的失败绝不能替新画布发请求。
 */
let retryTimer: ReturnType<typeof setTimeout> | null = null

function clearSaveRetry() {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function scheduleSaveRetry(delay: number, canvasId: string, session: string, epoch: number) {
  clearSaveRetry()
  retryTimer = setTimeout(() => {
    retryTimer = null
    const state = useCanvasStore.getState()
    // 画布、身份、世代任意一个变了都不再重试：那已经不是同一次编辑上下文
    if (state.canvasId !== canvasId) return
    if (epoch !== sessionEpoch || currentSession() !== session) return
    if (state.saveStatus !== 'error') return
    void state.retrySave()
  }, delay)
}

/** 把当前内存状态打成草稿；身份不明时返回 null（调用方要如实报不可用） */
function buildDraft(baseVersion: number): CanvasDraft | null {
  const state = useCanvasStore.getState()
  const identity = currentIdentity()
  if (!state.canvasId || !identity) return null
  return {
    schema: DRAFT_SCHEMA,
    canvasId: state.canvasId,
    server: identity.server,
    userId: identity.userId,
    baseVersion,
    savedAt: Date.now(),
    // 视图对象原样透传：服务端 viewport_json 本来就是自由 JSON，这里把它们
    // 压成 {x,y,zoom} 会把将来任何画布级附加信息（含 3D 场景）在建草稿时丢掉。
    // 场景另走 `studios` 字段，与画布侧保持同一套语义（缺省=保留、null=删除）。
    viewport: {
      ...(state.viewport as Record<string, unknown>),
      x: state.viewport.x,
      y: state.viewport.y,
      zoom: state.viewport.zoom,
    },
    studios: state.studioScenes,
    nodes: state.nodes.map((node) => nodeDataToDto(node.id, node.position, node.data)),
    edges: state.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
    groups: state.groups.map((group) => ({ ...group, member_ids: group.memberIds })),
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '画布保存失败，请检查网络或稍后重试'
}

/**
 * 服务端节点 DTO → 画布节点。
 *
 * loadFromServer 与 restoreDraft 共用：恢复草稿不能走另一套映射，
 * 否则"从服务器恢复"和"从草稿恢复"会得到两个不同的节点状态。
 */
function fromDto(n: CanvasNodeDto): CanvasNode {
  const taskId = n.task_id ?? undefined
  const saved = n.status as CanvasNodeData['status']
  // 服务端没有在跑的任务却存着 queued/running：这是残留状态
  // （任务早已结束，客户端又把旧状态存了回去）。留着会让节点永远不能再生成。
  const status = !taskId && (saved === 'queued' || saved === 'running') ? 'idle' : saved
  return {
    id: n.id,
    type: n.kind,
    position: { x: n.x, y: n.y },
    data: {
      kind: n.kind as NodeKind,
      title: n.title,
      status,
      ...resultDataFromDto(n),
      prompt: typeof n.params?.prompt === 'string' ? n.params.prompt : undefined,
      modelId: typeof n.params?.model_id === 'string' ? n.params.model_id : undefined,
      voice: typeof n.params?.voice === 'string' ? n.params.voice : undefined,
      ratio: typeof n.params?.ratio === 'string' ? n.params.ratio : undefined,
      resolution: typeof n.params?.resolution === 'string' ? n.params.resolution : undefined,
      duration: typeof n.params?.duration === 'string' || typeof n.params?.duration === 'number'
        ? String(n.params.duration)
        : undefined,
      refAssetIds: Array.isArray(n.params?.ref_asset_ids)
        ? (n.params.ref_asset_ids as string[])
        : undefined,
      // 服务端仍在跑的任务：挂载后据此恢复轮询，不重新提交
      taskId,
      // 结算警告（如"结算后余额为负"）来自服务端任务，刷新后仍然可见
      billingWarning: n.billing?.warning ?? undefined,
    },
  }
}

/**
 * 节点 kind 是否是前端注册过的类型（nodeTypes 的 9 种之一）。
 *
 * 历史事故：画布 Agent 把模型编造的 kind（中文「图片」、storyboard、带空格的
 * 别名）原样写进节点 type，React Flow 渲染未注册类型直接抛错 → 整个画布白屏，
 * 而且脏节点一旦被自动保存，**每次刷新都会再崩**。这里是入库/入画布前的
 * 统一闸门：不认识的一律当坏数据丢弃，绝不让它进渲染树。
 */
const KNOWN_KINDS = new Set<string>(Object.keys(TITLES))

function isKnownKind(kind: unknown): kind is NodeKind {
  return typeof kind === 'string' && KNOWN_KINDS.has(kind)
}

/**
 * 统一处理保存结果。
 *
 * - 成功：清掉失败计数、删除已经不需要的本机草稿；
 * - 409：保留本地（绝不拉服务器覆盖），落一份草稿并等用户选择；
 * - 其他失败：进入错误态并按退避排重试；
 * - 旧画布的结果：直接丢弃，不污染当前画布的状态。
 */
function applySaveOutcome(outcome: SaveOutcome): { ok: boolean; conflict?: boolean } {
  // 会话已变：结果整体作废（保存状态由新会话自己的加载结果决定）
  if (outcome.aborted) return { ok: false }

  const state = useCanvasStore.getState()
  const target = outcome.canvasId
  const sameCanvas = Boolean(target) && state.canvasId === target

  // 场景格式高于本机：这次没有发出去，也不能当普通失败去排重试（重试一万次也白搭）。
  // 文案在加载时已经写进 studioBlocked，这里只把它显示到保存状态栏上。
  if (outcome.blocked) {
    if (sameCanvas) {
      useCanvasStore.setState({
        saveStatus: 'error',
        saveError: state.studioBlocked || '场景格式高于本机，这次没有保存',
        saveAttempts: 0,
        dirty: true,
      })
    }
    return { ok: false }
  }

  if (outcome.ok) {
    // 别的画布的成功不能顺手清掉当前画布已排的重试
    if (!sameCanvas || !target) return { ok: true }
    clearSaveRetry()
    useCanvasStore.setState({
      saveStatus: 'saved',
      saveError: '',
      saveAttempts: 0,
      conflict: null,
    })
    // 已经落盘的内容不再需要本机草稿；保存期间又有新编辑时先留着
    if (!useCanvasStore.getState().dirty) {
      const identity = currentIdentity()
      if (identity) removeDraft(identity, target)
      useCanvasStore.setState({ draftStatus: 'idle', draftError: '' })
    }
    return { ok: true }
  }

  // 切走画布后的旧结果：不写任何状态，也不替新画布排重试
  if (!sameCanvas || !target) return { ok: false, conflict: outcome.conflict }

  if (outcome.conflict) {
    clearSaveRetry()
    const backup = buildDraft(useCanvasStore.getState().version)
    useCanvasStore.setState({
      saveStatus: 'conflict',
      saveError: '服务器上的这张画布已被另一个窗口更新',
      saveAttempts: 0,
      // 内容还没进服务器，必须继续算"未保存"，否则关窗提醒与自动保存都会失效
      dirty: true,
      conflict: { serverVersion: null, detectedAt: Date.now() },
      conflictBackup: backup ?? useCanvasStore.getState().conflictBackup,
      // 新的冲突要重新选择，旧结论不能继续显示
      conflictResolution: null,
    })
    useCanvasStore.getState().writeDraftNow()
    return { ok: false, conflict: true }
  }

  const attempts = state.saveAttempts + 1
  useCanvasStore.setState({
    saveStatus: 'error',
    saveError: messageOf(outcome.error),
    saveAttempts: attempts,
    dirty: true,
  })
  const delay = nextRetryDelay(attempts)
  if (delay !== null) scheduleSaveRetry(delay, target, currentSession(), sessionEpoch)
  return { ok: false }
}

interface CanvasStore {
  nodes: CanvasNode[]
  edges: Edge[]
  canvasId: string | null
  version: number
  viewport: Viewport
  setViewport: (viewport: Viewport) => void
  /**
   * 画布级 3D 场景（借 `viewport.studios` 落库，见 `store/studioScenes.ts`）。
   *
   * 独立成片是必须的：`setViewport` 整对象替换，场景留在 viewport 里会被一次平移抹掉。
   * 它不进画布 undo 栈（历史只装 nodes），方向台有自己的撤销栈，两边互不干扰。
   */
  studioScenes: StudioSceneState
  /** 写场景（`null` = 用户明确清空；undefined 语义由 `studioScenes` 的键是否存在表达） */
  setStudioScene: (kind: StudioSceneKind, payload: StudioScenePayload | null) => void
  /** 非空 = 这份画布的场景格式高于本机：只许看，拒绝保存覆盖 */
  studioBlocked: string
  setStudioBlocked: (message: string) => void
  connectionNotice: string
  setConnectionNotice: (message: string) => void
  dirty: boolean
  /** 每次「一键刷新」+1，用于强制产物重新拉取 */
  reloadToken: number
  /** 全局模型目录：所有节点共享，避免每个节点各拉一次 */
  models: ModelDto[]
  modelsLoaded: boolean
  /** 上次成功拉取目录的时间（R90：后台增删/停用模型后客户端自动同步的门闸） */
  modelsFetchedAt: number
  /**
   * 最近一次拉目录失败的原因（空串 = 没出错）。
   *
   * 为什么必须有它：`modelsLoaded` 只回答"试过了没"，不回答"读到没有"。
   * 原先 `loadModels` 的 catch 也把 `modelsLoaded` 置 true，于是"目录读取失败"
   * 和"后台确实没有模型"在界面上长得一模一样 —— 用户看到「没有可用的图片模型，
   * 先刷新页面再试」，而真正的成因（没网/服务端 5xx）无处可查
   * （`docs/verification/ux-walkthrough-2026-11-15.md` §1.3）。
   */
  modelsError: string
  /**
   * 用户显式重试拉目录：清掉错误、无视 15s 新鲜度门闸，失败会重新写回 `modelsError`。
   * 顶栏在 `modelsError` 非空时给出这个动作，别让用户只能靠"刷新整个页面"。
   */
  retryModels: () => Promise<void>
  /** 目录过期（超过 maxAgeMs 没拉过）才真的发请求；新鲜就吃缓存 */
  refreshModelsIfStale: (maxAgeMs?: number) => Promise<void>
  credits: number
  /** 当前可用免费积分（日期桶） */
  freeCredits: number
  freeWallet: import('@/api/client').FreeWalletDto | null
  setCredits: (n: number) => void
  /** 一次写入两个钱包；wallet 省略时保留已有的免费窗口信息（部分刷新） */
  setBalances: (paid: number, free: number, wallet?: import('@/api/client').FreeWalletDto | null) => void
  /** 待放置的节点类型：非空时节点跟随鼠标，左键落位 */
  placement: NodeKind | null
  setPlacement: (kind: NodeKind | null) => void
  /** 框选模式：开启后拖拽画框，松手后框保留并显示浮动操作 */
  boxMode: boolean
  /** 框选矩形（屏幕坐标）；null 表示没有框 */
  boxRect: { x: number; y: number; w: number; h: number } | null
  /** 框内的节点 id */
  boxNodeIds: string[]
  setBoxMode: (on: boolean) => void
  setBox: (rect: { x: number; y: number; w: number; h: number } | null, ids?: string[]) => void
  /** 手型模式：只平移画布，不触发框选 */
  handMode: boolean
  setHandMode: (on: boolean) => void
  /** 已保存的分组 */
  groups: CanvasGroup[]
  addGroup: (rect: { x: number; y: number; w: number; h: number }, memberIds?: string[]) => CanvasGroup
  renameGroup: (id: string, name: string) => void
  removeGroup: (id: string) => void
  /** 执行 Agent 返回的操作，返回实际生效的条数 */
  applyOperations: (ops: AgentOperation[]) => number
  /**
   * 把角色卡节点应用到当前选中的其它节点；整批一次 edit（一条撤销）。
   *
   * 不生成、不发请求、不扣费；`skipped` 带中文原因，面板直接展示给用户。
   */
  applyCharacter: (characterNodeId: string) => {
    applied: number
    skipped: { id: string; title: string; reason: string }[]
    message?: string
  }
  /**
   * 把导演台算出的修复计划写回画布。
   *
   * 与 `applyCharacter` 同一套写法：整批一个 `edit()` ⇒ 一次撤销全回退；
   * 每条只写 `patch` 里真正出现的键，没变化的键写回去等于伪造一次内容更新。
   */
  applyFixes: (changes: readonly FixChange[]) => { applied: number; message?: string }
  addNode: (kind: NodeKind, position: XYPosition) => string
  /**
   * 插入一个**已经填好**标题与提示词的节点（技能库/案例库用）。
   *
   * 与「先 addNode 再 updateNodeData」的区别只在撤销粒度：这里整次插入只留一条历史，
   * 一次撤销就能把它整体拿走；两步调用会留下两条历史（先撤提示词再撤节点）。
   */
  addFilledNode: (
    kind: NodeKind,
    position: XYPosition,
    patch: { title?: string; prompt?: string; modelId?: string; voice?: string; refAssetIds?: string[] },
  ) => string
  updateNodeData: (id: string, patch: Partial<CanvasNodeData>) => void
  onNodesChange: (changes: NodeChange<CanvasNode>[]) => void
  onEdgesChange: (changes: EdgeChange[]) => void
  onConnect: (connection: Connection) => void
  loadFromServer: (state: CanvasState) => void
  markSaved: () => void
  bumpReload: () => void
  loadModels: () => Promise<void>
  /** 立刻把当前画布落库（生成前调用，避免"节点还不存在"） */
  flushSave: () => Promise<void>
  /** 保存并返回是否冲突，供自动保存使用 */
  save: () => Promise<{ ok: boolean; conflict?: boolean }>
  /** 保存状态：界面与关窗提醒的唯一判断来源 */
  saveStatus: SaveStatus
  saveError: string
  /** 连续失败次数，决定退避档位 */
  saveAttempts: number
  /** 非空表示服务端版本已比本地新，等用户选择如何处理 */
  conflict: { serverVersion: number | null; detectedAt: number } | null
  /** 冲突发生时本地内容的快照，供"下载本地备份"与恢复使用 */
  conflictBackup: CanvasDraft | null
  /**
   * 这次冲突最后采用了哪一边：keep-local＝本地内容已写回服务器，
   * use-server＝载入了服务器版本。界面文案必须据此说话，不能一律说"已载入服务器版本"。
   */
  conflictResolution: 'keep-local' | 'use-server' | null
  /** 最近一次本机草稿写入结果；失败时必须如实展示，不能谎称已备份 */
  draftStatus: 'idle' | 'written' | 'failed' | 'unavailable'
  draftError: string
  /** 载入画布时发现的本机草稿（内容与服务器不同才出现，含旧基线与空画布） */
  draftOffer: DraftOffer | null
  /** 撤销/重做是否可用（历史深度同步到界面按钮） */
  canUndo: boolean
  canRedo: boolean
  /** 画布剪贴板（复制过的选区），不持久化 */
  clipboard: ClipPayload | null
  writeDraftNow: () => void
  restoreDraft: () => void
  discardDraft: () => void
  /** 立即重试保存（冲突期间不生效，必须显式选择保留哪边） */
  retrySave: () => Promise<void>
  /** 冲突处理：use-server 先留本地备份再载入服务器；keep-local 用最新版本号重写本地 */
  resolveConflict: (action: 'keep-local' | 'use-server') => Promise<void>
  /** 用户确认已下载/不再需要冲突时的本地备份 */
  clearConflictBackup: () => void
  /** 进入新会话（登录/切号/切服务器）：作废旧排队、旧重试与版本记忆 */
  beginSession: () => void
  // ---------- Task 2：基础编辑 ----------
  /** 拖动开始（一次拖动只记一条历史） */
  beginDrag: () => void
  endDrag: () => void
  undo: () => void
  redo: () => void
  renameNode: (id: string, title: string) => void
  /** 批量删除：有活动任务的节点被拦截并给出原因 */
  deleteNodes: (ids: string[]) => { deleted: number; blocked: string[] }
  deleteEdge: (id: string) => void
  /** 把连线改接到另一个端点；校验与手动连线一致 */
  reconnectEdge: (
    edgeId: string,
    connection: { source: string; target: string },
  ) => { ok: boolean; notice?: string }
  /** 自动整理选中节点（至少两个）或整张图；只改位置和受影响的显式分组框 */
  autoLayout: () => { changed: boolean; hadCycle: boolean; nodeIds: string[] }
  /** 只选中这些节点（其余取消选中） */
  selectNodes: (ids: string[]) => void
  copySelection: (ids: string[]) => number
  pasteClipboard: () => number
  duplicateSelection: (ids: string[]) => number
  /** 插入一份图定义（导入流程/模板/粘贴共用）；replace 遇活动任务整体拒绝 */
  insertGraph: (graph: GraphDraft, mode: 'append' | 'replace') => { added: number; blocked: string[] }
  insertTemplate: (
    id: TemplateId,
    origin: { x: number; y: number },
  ) => { ok: boolean; missing: NodeKind[]; added: number; message?: string }
  /**
   * 插入引导模板（商品图/参考图生视频/文案配图）构建好的流程。
   *
   * 顺序是刻意的：先按合并后的画布做容量预检（超限零修改），再把**刚刚复核过的
   * 模型目录**同步发布进 store（新节点首次挂载就能看到所选模型，不会被 PromptPanel
   * 的自动选择改成别的），最后一次性 insertGraph —— 一次撤销即可整体复原。
   * 本方法不生成、不扣费、不保存。
   */
  insertGuided: (
    plan: GuidedPlan,
    origin: { x: number; y: number },
    validatedModels: ModelDto[],
  ) => { ok: boolean; added: number; message?: string }
  /**
   * 插入分镜创作向导整理好的整批流程（每镜头一个分组）。
   *
   * 顺序与插入引导模板一致，但多一道绑定复核：调用方传入打开窗口时绑定的
   * `expectedBinding`，这里现读现比 —— 换账号/换服务器/切画布（含 A→B→A）
   * 之后一律整批拒绝。全部通过才发布刚复核过的目录，再一次 insertGraph，
   * 所以一次撤销即可整体移除。不生成、不扣费、不保存。
   */
  insertStoryboard: (
    form: StoryboardForm,
    origin: { x: number; y: number },
    validatedModels: ModelDto[],
    expectedBinding: CanvasBinding,
    /**
     * 本批次**刚刚**做过的素材归属校验结果（`validateAssets` 原样返回）。
     *
     * `form.referenceAssetId` 与 `form.referenceAssetIds` 合并去重后的**每一张**
     * 都必须精确命中同 id 且 `kind === 'image'`：缺任一张就整批拒绝 —— 既不能
     * 静默降级成无图插入（或只带剩下几张），也不能靠"上一次校验过"的旧结论。
     * 无图的老调用可以不传（完全兼容）。
     */
    validatedAssets?: OwnedAssetMeta[],
  ) => { ok: boolean; added: number; message?: string }
  /**
   * 把素材中心勾选的 1..12 个素材**一次性原子**插回画布（同步，绝不发请求）。
   *
   * 归属与类型由调用方先做完 `POST /api/library/validate-assets` 再传进来；
   * 这里只做"现读现比"的复核：绑定、条数、归属/类型精确覆盖、标签、落点、预算
   * 任何一条不满足就整批零写（画布/历史/选中态/connectionNotice 全都不动）。
   * 全部通过才在**同一个 edit** 里追加节点 —— 一次撤销移除整批、一次重做恢复整批。
   * 只建 image/audio/video 节点且状态恒为 idle：不生成、不扣费、不加边/分组。
   *
   * `validatedModels` 是本次刚复核过的模型目录：新节点会在同一个事务里**预填**默认
   * 模型与合法音色（规则与 PromptPanel 完全一致），并把它发布到 store，这样节点卡上的
   * 面板挂载后不会再"补默认值"写历史 —— 否则一次加入会被拆成多条撤销记录。
   */
  insertLibraryAssets: (
    items: LibraryInsertItem[],
    expectedBinding: CanvasBinding,
    /** 本次**刚做完**的 POST /api/library/validate-assets 原样结果 */
    validatedAssets: OwnedAssetMeta[],
    /** 本次**刚复核过**的模型目录（`listModels` 原样结果），用于预填默认模型/音色 */
    validatedModels: ModelDto[],
    origin?: { x: number; y: number },
  ) => LibraryInsertResult
  /** 拖入/粘贴的文件：逐个上传并按顺序建节点，切换画布/账号后不再插入 */
  dropAssets: (
    files: File[],
    point: { x: number; y: number },
  ) => Promise<AssetDropResult>
  /**
   * 解析并准备导入（含素材归属确认）。绑定当前会话/世代/画布，
   * 后续 applyImport 会重新核对，避免把别处的结果写到当前画布。
   */
  previewImport: (text: string) => Promise<
    { ok: true; preview: ImportPreview } | { ok: false; issues: string[] }
  >
  /**
   * 从文件开始导入：**读取之前**先做体积预检，并在第一次异步读之前绑定
   * 会话/世代/画布。读文件、校验、归属确认之后各核对一次，
   * 期间切了画布就不把结果落到新画布。
   */
  beginImport: (file: File) => Promise<
    { ok: true; preview: ImportPreview } | { ok: false; issues: string[] }
  >
  /**
   * 应用导入：先按"合并后的整张画布"做容量预检（节点数/保存体积），
   * 超量或活动任务占用时零修改、不产生历史。
   */
  applyImport: (preview: ImportPreview, mode: 'append' | 'replace') => {
    ok: boolean
    added?: number
    blocked?: string[]
    reason?: string
  }
  /**
   * 切画布/切项目/退出前的内容保护。
   * 返回 ok=false 表示"服务器没存上、本机也没备份成功"，调用方必须让用户确认。
   */
  prepareLeaveCanvas: () => Promise<{ ok: boolean; reason?: string }>
  /**
   * 分镜表：一次原子写入同一镜头的图片提示词与视频提示词。
   *
   * 写入前同步核对导航目标、画布绑定（含世代）、组成员与节点类型、图片→视频连线、
   * 原 prompt 快照（发现外部修改就不覆盖）、执行态与保存预算；任何一项不符都
   * **零写入**，并把原因交回给窗口——草稿留在窗口里，由用户决定下一步。
   * 通过后两个 prompt 落在同一条历史里：一次撤销/重做同时还原/重放两处。
   */
  saveStoryboardPrompts: (input: StoryboardPromptSaveInput) => StoryboardPromptSaveResult
  /**
   * 分镜表配音：给这一镜**新建一个** audio 节点（台词 = 节点 prompt），
   * 并在同一个历史事务里把它加进本镜的 memberIds。
   *
   * 为什么是"新建节点"而不是表里另存一份台词：画布上已经有真实的音频节点、
   * PromptPanel 的模型/音色/生成/计费链路，再存一份表内数据就是第二个数据源。
   * 所以台词与声音参数只有节点这一个权威来源：关窗再开看到的是节点上的真实值，
   * 修改和生成都在原节点里做（本方法**不生成、不扣费、不建连线**）。
   *
   * 写入前同步核对导航目标 / 完整绑定 / 分组完整成员快照 / 唯一认领 / 节点类型 /
   * 图片→视频边 / 忙碌 / 台词长度 / 模型与音色 / 预算 / 目录发布副作用，
   * 任何一项不符都**零写入、无空历史**，原因交回窗口，草稿留在窗口里。
   */
  saveStoryboardDubbing: (input: StoryboardDubbingInput) => StoryboardDubbingResult
}

/** 一个镜头行的成员节点 id（图片必有；视频、配音各可选一个） */
export interface StoryboardRowMembers {
  image: string
  video?: string
  /** 已有配音节点（编辑既有提示词时必须一起核对；新建配音时缺省） */
  audio?: string
}

export interface StoryboardPromptDraft {
  image: string
  video?: string
}

export interface StoryboardPromptSaveInput {
  /** 打开分镜表时绑定的画布/会话 */
  binding: CanvasBinding
  groupId: string
  /** 打开编辑那一刻该分组的成员 */
  members: StoryboardRowMembers
  /** 打开编辑那一刻读到的已保存 prompt（原样比对，发现外部修改就拒绝） */
  expected: StoryboardPromptDraft
  /** 要写入的 prompt：原样保存，不裁剪、不截断、不拆分 */
  prompt: StoryboardPromptDraft
}

export type StoryboardPromptSaveFailure =
  /** 导航目标已换画布（旧图还没卸载的间隙） */
  | 'navigation'
  /** 画布/账号/世代已变 */
  | 'binding'
  /** 分组成员与打开时不一致（含分组被删除、被别的分组认领） */
  | 'group'
  /** 组成员节点缺失或类型不符 */
  | 'node'
  /** 图片→视频连线已不存在 */
  | 'edge'
  /** 提示词已在别处被修改 */
  | 'snapshot'
  /** 节点正在生成 */
  | 'busy'
  /** 写入后超出保存上限 */
  | 'budget'

export type StoryboardPromptSaveResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: StoryboardPromptSaveFailure; message: string }

/** 分镜表配音：台词/说话人上限与节点标题规则统一放在 `storyboard-table/dubbing` */
export { STORYBOARD_DUBBING_SPEAKER_LIMIT, STORYBOARD_DUBBING_TEXT_LIMIT }
/** 新配音节点与本组原成员之间的横向间距 */
const DUBBING_GAP_X = 40

export interface StoryboardDubbingInput {
  /** 打开配音面板时绑定的画布/会话 */
  binding: CanvasBinding
  groupId: string
  /** 打开配音面板那一刻该分组的**完整**成员（新建配音时 audio 必须缺省） */
  members: StoryboardRowMembers
  /** 台词：必填，最多 2000 Unicode 码点；原样保存到节点 prompt，不裁剪不拆分 */
  text: string
  /** 可选说话人：最多 40 码点，只用于节点标题 */
  speaker?: string
  /** 选中的 audio 模型（必须属于本次刚复核的目录，按 `uid ?? id` 命中） */
  modelId: string
  /** 音色：模型有 voices 时必须选中其中之一；没有 voices 不写 */
  voice?: string
  /** 本次**刚复核过**的模型目录（同时用于预填校验与发布，规则同 R7） */
  validatedModels: ModelDto[]
}

export type StoryboardDubbingFailure =
  /** 导航目标已换画布（旧图还没卸载的间隙） */
  | 'navigation'
  /** 画布/账号/世代已变 */
  | 'binding'
  /** 分组成员与打开配音面板时不一致（含分组被删除、被别的分组认领） */
  | 'group'
  /** 组成员节点缺失或类型不符 */
  | 'node'
  /** 图片→视频连线已不存在 */
  | 'edge'
  /** 原组任一成员正在生成 */
  | 'busy'
  /** 这一镜已经有配音节点（不允许第二份） */
  | 'duplicate'
  /** 台词为空 / 超长 */
  | 'text'
  /** 模型不在本次目录里，或音色不属于该模型 */
  | 'model'
  /** 发布新目录会改写已有节点的模型/音色 */
  | 'catalog'
  /** 写入后超出保存上限 */
  | 'budget'

export type StoryboardDubbingResult =
  | { ok: true; nodeId: string }
  | { ok: false; reason: StoryboardDubbingFailure; message: string }

export const useCanvasStore = create<CanvasStore>()((set, get) => ({
  nodes: [],
  edges: [],
  canvasId: null,
  version: 1,
  viewport: { x: 0, y: 0, zoom: 1 },
  setViewport: (viewport) => set({ viewport, dirty: true }),
  studioScenes: {},
  setStudioScene: (kind, payload) => set((state) => ({
    studioScenes: { ...state.studioScenes, [kind]: payload },
    dirty: true,
  })),
  studioBlocked: '',
  setStudioBlocked: (studioBlocked) => set({ studioBlocked }),
  connectionNotice: '',
  setConnectionNotice: (connectionNotice) => set({ connectionNotice }),
  dirty: false,
  saveStatus: 'saved' as SaveStatus,
  saveError: '',
  saveAttempts: 0,
  conflict: null,
  conflictBackup: null,
  conflictResolution: null,
  draftStatus: 'idle' as const,
  draftError: '',
  draftOffer: null,
  canUndo: false,
  canRedo: false,
  clipboard: null,
  reloadToken: 0,
  models: [],
  modelsLoaded: false,
  modelsFetchedAt: 0,
  modelsError: '',
  credits: 0,
  freeCredits: 0,
  freeWallet: null,
  setCredits: (n) => {
    // 任何真实余额写入都让更早发起的余额刷新失效（见 balancesRevision）
    balancesWriteSeq++
    set({ credits: n })
  },
  setBalances: (paid, free, wallet) => {
    balancesWriteSeq++
    set((s) => ({
      credits: paid,
      freeCredits: free,
      // 只拿到数字（例如 Agent 回复里的 paid/free_credits_left）时不能把窗口信息抹掉
      freeWallet: wallet === undefined ? s.freeWallet : wallet,
    }))
  },
  placement: null,
  setPlacement: (kind) => set({ placement: kind }),
  boxMode: false,
  boxRect: null,
  boxNodeIds: [],
  groups: [],
  handMode: false,
  setHandMode: (on) => set(() => ({ handMode: on, boxMode: false, boxRect: null, boxNodeIds: [] })),
  setBoxMode: (on) =>
    set(() => ({ boxMode: on, handMode: false, boxRect: null, boxNodeIds: [] })),
  setBox: (rect, ids = []) => set(() => ({ boxRect: rect, boxNodeIds: ids })),

  addGroup: (rect, memberIds = []) => {
    // 自动命名：扫描已有「分组 N」取最大编号 +1，
    // 用数量算会在删除后重名（删了 2 个再建就又是「分组 2」）
    const used = get()
      .groups.map((g) => {
        const m = /^分组 (\d+)$/.exec(g.name)
        return m ? Number(m[1]) : 0
      })
      .filter((n) => n > 0)
    const n = (used.length ? Math.max(...used) : 0) + 1
    const group: CanvasGroup = {
      id: `group-${Date.now().toString(36)}`,
      name: `分组 ${n}`,
      ...rect,
      memberIds,
    }
    edit(() => set((s) => ({ dirty: true, groups: [...s.groups, group] })))
    return group
  },

  renameGroup: (id, name) =>
    edit(() => set((s) => ({
      dirty: true,
      groups: s.groups.map((g) => (g.id === id ? { ...g, name: name.trim() || g.name } : g)),
    }))),

  removeGroup: (id) =>
    edit(() => set((s) => ({ dirty: true, groups: s.groups.filter((g) => g.id !== id) }))),

  applyOperations: (ops) => edit(() => {
    let applied = 0
    const aliases = new Map<string, string>()
    const resolve = (id: string) => aliases.get(id) ?? id
    // 模型输出的 operations 是外部输入：字段类型一概先验再用，
    // 任何一条坏操作只能被丢弃，绝不能让异常冒出去打断整批或崩掉画布
    for (const op of ops) {
      const st = get()
      if (op.op === 'add_node') {
        // kind 白名单：模型偶尔编造「storyboard」/中文别名，未注册的节点
        // type 会让 React Flow 抛错白屏（见 isKnownKind 注释）
        const kind = isKnownKind(op.kind) ? op.kind : null
        if (!kind) continue
        const id = `${kind}-${crypto.randomUUID()}`
        if (typeof op.id === 'string' && op.id) aliases.set(op.id, id)
        // 未指定位置就摆在已有节点的右侧
        const maxX = st.nodes.reduce((m, n) => Math.max(m, n.position.x), 0)
        const x = typeof op.x === 'number' ? op.x : st.nodes.length ? maxX + 450 : 120
        const y = typeof op.y === 'number' ? op.y : 120
        set((s) => ({
          dirty: true,
          nodes: [
            ...s.nodes,
            {
              id,
              type: kind,
              position: { x, y },
              data: {
                kind,
                title: (typeof op.title === 'string' && op.title) || `${TITLES[kind]} ${s.nodes.length + 1}`,
                status: 'idle' as const,
                prompt: typeof op.prompt === 'string' ? op.prompt : undefined,
                modelId: typeof op.model_id === 'string' ? op.model_id : undefined,
              },
            },
          ],
        }))
        applied++
      } else if (op.op === 'connect') {
        if (typeof op.source !== 'string' || typeof op.target !== 'string' || !op.source || !op.target) continue
        const source = resolve(op.source)
        const target = resolve(op.target)
        const error = connectionError({ source, target }, st.nodes, st.edges)
        if (error) { set({ connectionNotice: error }); continue }
        if (st.nodes.some((n) => n.id === source) && st.nodes.some((n) => n.id === target)) {
          set((s) => ({
            dirty: true,
            edges: addEdge(
              { id: `agent-${source}-${target}`, source, target },
              s.edges,
            ),
          }))
          applied++
        }
      } else if (op.op === 'set_prompt') {
        if (typeof op.id === 'string' && typeof op.prompt === 'string' &&
            st.nodes.some((n) => n.id === resolve(op.id))) {
          get().updateNodeData(resolve(op.id), { prompt: op.prompt })
          applied++
        }
      } else if (op.op === 'set_model') {
        if (typeof op.id === 'string' && typeof op.model_id === 'string' &&
            st.nodes.some((n) => n.id === resolve(op.id))) {
          get().updateNodeData(resolve(op.id), { modelId: op.model_id })
          applied++
        }
      } else if (op.op === 'run') {
        // run 由面板触发，这里只把别名换成真实 id；ids 不是数组就当没给
        if (Array.isArray(op.ids)) {
          op.ids = (op.ids as unknown[]).filter((v): v is string => typeof v === 'string').map(resolve)
          applied++
        }
      }
    }
    return applied
  }),

  applyCharacter: (characterNodeId) => {
    const state = get()
    const character = state.nodes.find((node) => node.id === characterNodeId)
    // 节点可能刚被删掉、也可能拿到的是别的 kind 的 id：两种都只能说"不存在"，
    // 不能静默返回空结果（面板会以为成功并把 0 个当成"已应用"）
    if (!character || character.data.kind !== 'character') {
      return { applied: 0, skipped: [], message: '角色卡节点不存在' }
    }
    // 目标 = 选中集合里除自己以外的所有节点
    const targets = state.nodes.filter((node) => node.selected && node.id !== characterNodeId)
    if (targets.length === 0) {
      return { applied: 0, skipped: [], message: '先选中要应用角色的节点' }
    }

    const source: CharacterSource = {
      name: character.data.title ?? '',
      setting: character.data.prompt ?? '',
      refAssetIds: character.data.refAssetIds ?? [],
      voice: character.data.voice,
    }
    const skipped: { id: string; title: string; reason: string }[] = []

    // 整批一个 edit：`updateNodeData` 内部的 edit 是嵌套调用，被外层统一记账，
    // 所以一次撤销就能把这一批全部退回
    return edit(() => {
      let applied = 0
      for (const target of targets) {
        const outcome = applyCharacterToTarget(source, {
          id: target.id,
          kind: target.data.kind,
          prompt: target.data.prompt ?? '',
          refAssetIds: target.data.refAssetIds ?? [],
          // 目标当前音色：纯函数要据此判断"写音色"到底是真变化还是一次空写
          voice: target.data.voice,
        })
        if (!outcome.ok) {
          skipped.push({ id: target.id, title: target.data.title, reason: outcome.reason })
          continue
        }
        // 只写 patch 里真正出现的键：没变化的键写回去等于伪造一次内容更新，
        // 会多出一条"打开就能撤销"的空历史
        if (Object.keys(outcome.patch).length > 0) get().updateNodeData(target.id, outcome.patch)
        applied++
      }
      return { applied, skipped }
    })
  },

  applyFixes: (changes) => {
    if (changes.length === 0) return { applied: 0, message: '没有需要修改的节点' }
    return edit(() => {
      let applied = 0
      for (const change of changes) {
        if (Object.keys(change.patch).length === 0) continue
        // 节点可能在预览与确认之间被删掉了：跳过，不要写一个不存在的 id
        if (!get().nodes.some((node) => node.id === change.nodeId)) continue
        get().updateNodeData(change.nodeId, change.patch)
        applied++
      }
      return { applied }
    })
  },

  addNode: (kind, position) => {
    const id = `${kind}-${crypto.randomUUID()}`
    seq++
    edit(() => set((s) => ({
      dirty: true,
      nodes: [
        ...s.nodes,
        {
          id,
          type: kind,
          position,
          data: { kind, title: `${TITLES[kind]} ${seq - 1}`, status: 'idle' },
        },
      ],
    })))
    return id
  },

  addFilledNode: (kind, position, patch) => edit(() => {
    const id = get().addNode(kind, position)
    const filled: Partial<CanvasNodeData> = {}
    if (patch.title) filled.title = patch.title
    if (patch.prompt !== undefined) filled.prompt = patch.prompt
    // 技能「插入并生成」要求节点一落盘就带着模型：否则运行器会判它"没有模型"跳过
    if (patch.modelId) filled.modelId = patch.modelId
    // 社区角色兑换：角色卡落盘就带着音色与参考图，撤销一次整体拿走
    if (patch.voice) filled.voice = patch.voice
    if (patch.refAssetIds) filled.refAssetIds = patch.refAssetIds
    if (Object.keys(filled).length > 0) get().updateNodeData(id, filled)
    return id
  }),

  updateNodeData: (id, patch) => {
    const fields = Object.keys(patch)
    if (fields.length === 0) return
    const target = get().nodes.find((node) => node.id === id)
    if (!target) return
    const unchanged = fields.every((field) => {
      const key = field as keyof CanvasNodeData
      return Object.is(target.data[key], patch[key])
    })
    if (unchanged) return
    const apply = () => set((s) => ({
      dirty: true,
      nodes: s.nodes.map((n) => {
        if (n.id !== id) return n
        const nextPatch = { ...patch }
        if (nextPatch.status === 'failed' && nextPatch.assetId === undefined) {
          delete nextPatch.assetId
        }
        if (nextPatch.status === 'succeeded' && nextPatch.assetId?.trim()) {
          const nextAssetId = nextPatch.assetId
          const versions = [...(nextPatch.resultVersions ?? n.data.resultVersions ?? [])]
          const seen = new Set(versions.map((version) => version.assetId))
          if (n.data.assetId && n.data.assetId !== nextAssetId && !seen.has(n.data.assetId)) {
            versions.push({ assetId: n.data.assetId })
            seen.add(n.data.assetId)
          }
          if (!seen.has(nextAssetId)) {
            const taskId = nextPatch.taskId ?? n.data.taskId
            versions.push({ assetId: nextAssetId, ...(taskId ? { taskId } : {}), createdAt: Date.now() })
          }
          nextPatch.resultVersions = versions
        }
        return { ...n, data: { ...n.data, ...nextPatch } }
      }),
    }))
    // 轮询写入的 status/assetId/taskId/billingWarning 是执行态，不该产生撤销点
    if (!fields.some((field) => HISTORY_EDIT_FIELDS.has(field))) {
      apply()
      return
    }
    const continuous = fields.every((field) => COALESCE_FIELDS.has(field))
    const now = Date.now()
    const sameSpot = lastCoalesced
      && lastCoalesced.nodeId === id
      && now - lastCoalesced.at < COALESCE_MS
    if (continuous && sameSpot) {
      // 连续打字：并入上一条历史，避免"打一个字一条撤销"
      apply()
      lastCoalesced = { nodeId: id, at: now }
      return
    }
    edit(apply)
    lastCoalesced = continuous ? { nodeId: id, at: now } : null
  },

  renameNode: (id, title) => {
    const clean = title.trim()
    if (!clean) return
    const node = get().nodes.find((n) => n.id === id)
    if (!node || node.data.title === clean) return
    get().updateNodeData(id, { title: clean.slice(0, 80) })
  },

  deleteNodes: (ids) => edit(() => {
    const wanted = new Set(ids)
    const targets = get().nodes.filter((node) => wanted.has(node.id))
    if (targets.length === 0) return { deleted: 0, blocked: [] }

    // 正在生成的节点直接拦截：后端 409 也会拒，但让用户在画布上就看到原因
    const busy = targets.filter(isBusy)
    const deletable = targets.filter((node) => !isBusy(node))
    if (busy.length > 0) {
      set({ connectionNotice: BUSY_DELETE_MESSAGE(busy.map((node) => node.data.title)) })
    }
    if (deletable.length === 0) return { deleted: 0, blocked: busy.map((node) => node.data.title) }

    const removeIds = new Set(deletable.map((node) => node.id))
    set((s) => ({
      dirty: true,
      nodes: s.nodes.filter((node) => !removeIds.has(node.id)),
      // 关联连线一并清理，不留悬空边
      edges: s.edges.filter((edge) => !removeIds.has(edge.source) && !removeIds.has(edge.target)),
      groups: s.groups
        .map((group) => ({
          ...group,
          memberIds: group.memberIds.filter((id) => !removeIds.has(id)),
        }))
        .filter((group) => group.memberIds.length > 0),
      connectionNotice: busy.length > 0
        ? `已删除 ${deletable.length} 个节点；${BUSY_DELETE_MESSAGE(busy.map((node) => node.data.title))}`
        : `已删除 ${deletable.length} 个节点`,
    }))
    return { deleted: deletable.length, blocked: busy.map((node) => node.data.title) }
  }),

  deleteEdge: (id) => {
    const edge = get().edges.find((item) => item.id === id)
    if (!edge) return
    edit(() => set((s) => ({
      dirty: true,
      edges: s.edges.filter((item) => item.id !== id),
      connectionNotice: '已断开这条连线',
    })))
  },

  reconnectEdge: (edgeId, connection) => {
    const state = get()
    const edge = state.edges.find((item) => item.id === edgeId)
    if (!edge) return { ok: false, notice: '这条连线已经不存在' }
    if (!connection.source || !connection.target) {
      return { ok: false, notice: '请把连线拖到另一节点的输入点' }
    }
    // 校验时先把自己摘出去，否则"改接到同一个下游"会被当成重复连接
    const others = state.edges.filter((item) => item.id !== edgeId)
    const error = connectionError({ source: connection.source, target: connection.target }, state.nodes, others)
    if (error) {
      set({ connectionNotice: error })
      return { ok: false, notice: error }
    }
    edit(() => set((s) => ({
      dirty: true,
      connectionNotice: '已重新连接',
      edges: s.edges.map((item) => item.id === edgeId
        ? { ...item, source: connection.source, target: connection.target, selected: false }
        : item),
    })))
    return { ok: true }
  },

  autoLayout: () => {
    const state = get()
    const selected = state.nodes.filter((node) => node.selected)
    const targets = selected.length >= 2 ? selected : state.nodes
    const targetIds = new Set(targets.map((node) => node.id))
    const layout = computeAutoLayout(
      targets,
      state.edges.filter((edge) => targetIds.has(edge.source) && targetIds.has(edge.target)),
    )
    const result = { changed: layout.changed, hadCycle: layout.hadCycle, nodeIds: [...targetIds] }
    if (!layout.changed) return result

    const movedIds = new Set(
      targets
        .filter((node) => {
          const position = layout.positions.get(node.id)
          return position && (position.x !== node.position.x || position.y !== node.position.y)
        })
        .map((node) => node.id),
    )
    const nodes = state.nodes.map((node) => {
      const position = layout.positions.get(node.id)
      return position && (position.x !== node.position.x || position.y !== node.position.y)
        ? { ...node, position }
        : node
    })
    let groupsChanged = false
    const groups = state.groups.map((group) => {
      if (group.memberIds.length === 0 || !group.memberIds.some((id) => movedIds.has(id))) return group
      const members = nodes.filter((node) => group.memberIds.includes(node.id))
      if (members.length === 0) return group
      const minX = Math.min(...members.map((node) => node.position.x))
      const minY = Math.min(...members.map((node) => node.position.y))
      const maxX = Math.max(...members.map((node) => node.position.x + autoLayoutNodeSize(node).width))
      const maxY = Math.max(...members.map((node) => node.position.y + autoLayoutNodeSize(node).height))
      const box = { x: minX - 32, y: minY - 32, w: maxX - minX + 64, h: maxY - minY + 64 }
      if (group.x === box.x && group.y === box.y && group.w === box.w && group.h === box.h) return group
      groupsChanged = true
      return { ...group, ...box }
    })

    edit(() => set({
      dirty: true,
      nodes,
      groups: groupsChanged ? groups : state.groups,
    }))
    return result
  },

  onNodesChange: (changes) => {
    // 删除统一走 deleteNodes：节点 + 关联边 + 分组成员一次原子改动、一次撤销。
    // 不再在这里各自清边/清组（那样部分删除撤销不回来）。
    const removals: string[] = []
    const rest: NodeChange<CanvasNode>[] = []
    for (const change of changes) {
      if (change.type === 'remove') removals.push((change as { id: string }).id)
      else rest.push(change)
    }

    if (removals.length > 0) {
      const state = get()
      const busy = state.nodes.filter((node) => removals.includes(node.id) && isBusy(node))
      if (busy.length > 0) {
        // 正在生成的节点不删：只把它们取消选中，不动图、不动边
        const blockedIds = new Set(busy.map((node) => node.id))
        set({
          connectionNotice: BUSY_DELETE_MESSAGE(busy.map((node) => node.data.title)),
          nodes: state.nodes.map((node) => (blockedIds.has(node.id) ? { ...node, selected: false } : node)),
        })
      }
      const allowed = removals.filter((id) => !busy.some((node) => node.id === id))
      if (allowed.length > 0) {
        const result = get().deleteNodes(allowed)
        if (busy.length > 0) {
          // deleteNodes 只看到空闲 id，会把忙碌原因覆盖掉，这里补回完整说明
          set({
            connectionNotice: `已删除 ${result.deleted} 个节点；`
              + BUSY_DELETE_MESSAGE(busy.map((node) => node.data.title)),
          })
        }
      }
    }

    if (rest.length === 0) return
    // 选择/尺寸测量只是 UI 状态：不改图、不置脏、不触发整图保存。
    // 位置变化确实改了内容（要置脏、要能保存），但拖动由 beginDrag/endDrag 记账，
    // 逐帧入栈会让撤销失去意义，所以位置变化不单独记历史。
    const dirtyWorthy = rest.some((change) => change.type !== 'select' && change.type !== 'dimensions')
    const historyWorthy = rest.some(
      (change) => change.type !== 'select' && change.type !== 'dimensions' && change.type !== 'position',
    )
    const applyRest = () => set((s) => ({
      ...(dirtyWorthy ? { dirty: true } : {}),
      nodes: applyNodeChanges(rest, s.nodes),
    }))
    if (historyWorthy) edit(applyRest)
    else applyRest()
  },

  onEdgesChange: (changes) => {
    // 边的选中同样是 UI 状态：不置脏，避免点一下就整图保存、多窗口互相 409
    const structural = changes.some((change) => change.type !== 'select')
    const applyChanges = () => set((s) => ({
      ...(structural ? { dirty: true } : {}),
      edges: applyEdgeChanges(changes, s.edges),
    }))
    if (structural) edit(applyChanges)
    else applyChanges()
  },

  insertGraph: (graph, mode) => edit(() => {
    const state = get()
    if (mode === 'replace') {
      // 替换是破坏性操作：有任务在跑就整体拒绝，不让用户留下已扣款的孤儿
      const busy = state.nodes.filter(isBusy)
      if (busy.length > 0) {
        const titles = busy.map((node) => node.data.title)
        set({ connectionNotice: `不能替换画布：${BUSY_DELETE_MESSAGE(titles)}` })
        return { added: 0, blocked: titles }
      }
    }
    const { nodes, edges, groups } = partsFromGraph(graph)

    set((s) => (mode === 'replace'
      ? { dirty: true, nodes, edges, groups, connectionNotice: `已替换为导入的流程（${nodes.length} 个节点）` }
      : {
          dirty: true,
          nodes: [...s.nodes, ...nodes],
          edges: [...s.edges, ...edges],
          groups: [...s.groups, ...groups],
          connectionNotice: `已追加导入 ${nodes.length} 个节点`,
        }))
    return { added: nodes.length, blocked: [] as string[] }
  }),

  insertTemplate: (id, origin) => {
    const template = findTemplate(id)
    if (!template) return { ok: false, missing: [] as NodeKind[], added: 0, message: '没有这个模板' }
    const modelFor = (kind: NodeKind) => get().models.find((model) => model.kind === kind)?.uid
      ?? get().models.find((model) => model.kind === kind)?.id
    const missing = missingKinds(template, (kind) => modelFor(kind))
    if (missing.length > 0) {
      return { ok: false, missing, added: 0, message: describeMissing(missing) }
    }
    const graph = template.build({
      origin,
      modelFor: (kind) => modelFor(kind),
      newId: (kind) => `${kind}-${crypto.randomUUID()}`,
    })
    const result = get().insertGraph(graph, 'append')
    set({ connectionNotice: `已添加模板「${template.name}」` })
    return { ok: true, missing: [], added: result.added }
  },

  insertGuided: (plan, origin, validatedModels) => {
    if (!plan.ok || plan.nodes.length === 0) {
      return { ok: false, added: 0, message: plan.blockers[0] ?? '流程计划不完整，未插入任何节点' }
    }
    const state = get()
    if (!state.canvasId) return { ok: false, added: 0, message: '画布还没准备好' }

    // 1) 以 UUID 生成图定义：同一份计划插两次也不会撞 id
    const ids = plan.nodes.map((node) => `${node.kind}-${crypto.randomUUID()}`)
    const graph: GraphDraft = {
      nodes: plan.nodes.map((node, index) => ({
        id: ids[index],
        kind: node.kind,
        title: node.title,
        x: origin.x + index * GUIDED_GAP_X,
        y: origin.y,
        status: 'idle',
        params: {
          prompt: node.prompt,
          model_id: node.modelId,
          ...(node.refAssetIds?.length ? { ref_asset_ids: node.refAssetIds } : {}),
        },
        asset_id: null,
      })),
      edges: plan.links.map(([from, to]) => ({
        id: `edge-${ids[from]}-${ids[to]}`,
        source: ids[from],
        target: ids[to],
      })),
      groups: [],
    }

    // 2) 容量预检按"合并后的整张画布"算：超限整批拒绝，绝不留半张图
    const incoming = partsFromGraph(graph)
    const budget = checkCanvasBudget({
      nodes: [...state.nodes, ...incoming.nodes],
      edges: [...state.edges, ...incoming.edges],
      groups: [...state.groups, ...incoming.groups],
      viewport: state.viewport,
    })
    if (!budget.ok) return { ok: false, added: 0, message: budget.reason }

    // 3) 同步发布刚复核过的目录，并让更早发出的 loadModels 全部过期
    if (validatedModels.length > 0) {
      modelsRequestSeq++
      set({ models: validatedModels, modelsLoaded: true, modelsFetchedAt: Date.now() })
    }

    // 4) 一次插入 = 一条历史
    const result = get().insertGraph(graph, 'append')
    const titles = plan.nodes.map((node) => node.title).join('、')
    set({ connectionNotice: `已插入「${titles}」（${result.added} 个节点，未生成、未扣费）` })
    return { ok: true, added: result.added }
  },

  insertStoryboard: (form, origin, validatedModels, expectedBinding, validatedAssets) => {
    // 1) 现读现比：会话、画布、保存世代、画布世代任一变化都整批拒绝
    if (!isSameBinding(expectedBinding)) {
      return { ok: false, added: 0, message: '插入期间画布或账号已变化，未插入任何节点' }
    }
    const state = get()
    if (!state.canvasId) return { ok: false, added: 0, message: '画布还没准备好' }

    // 1b) 角色参考图：单张与多张合并去重后，**每一张**都必须带着本次校验证明进来。
    //     缺任一张就整批拒绝 —— 只校验"至少有一张对"等于放过了伪造/丢失的那几张。
    //     前置在这里：图、历史、目录都不会被这条失败的调用碰到。
    const refs = normalizeStoryboardRefs(form)
    if (!refs.ok) return { ok: false, added: 0, message: refs.blocker }
    const proofs = validatedAssets ?? []
    for (const [index, id] of refs.ids.entries()) {
      const proof = proofs.find((asset) => asset?.id === id)
      if (!proof || proof.kind !== 'image') {
        return {
          ok: false,
          added: 0,
          message: refs.ids.length > 1
            ? `第 ${index + 1} 张角色参考图（${id}）未通过本次归属校验或不是图片，`
              + '未插入任何节点（请重新选择后再试）'
            : '角色参考图未通过本次归属校验，未插入任何节点（请重新选择后再试）',
        }
      }
    }

    // 2) 只用本次复核过的目录：(重新)计划，任何 blocker 都不产出半张图
    const plan = planStoryboard(form, validatedModels)
    if (!plan.ok) {
      return { ok: false, added: 0, message: plan.blockers[0] ?? '分镜资料不完整，未插入任何节点' }
    }

    // 3) 落点：已有内容就放到最右侧之后 80px，绝不移动或覆盖旧节点
    const graph = buildStoryboardGraph(plan, storyboardOrigin(origin, state.nodes, state.groups), (kind) => (
      `${kind}-${crypto.randomUUID()}`
    ))

    // 4) 合并后的整张画布做容量预检：超限零修改，不留可撤销的半批
    const incoming = partsFromGraph(graph)
    const budget = checkCanvasBudget({
      nodes: [...state.nodes, ...incoming.nodes],
      edges: [...state.edges, ...incoming.edges],
      groups: [...state.groups, ...incoming.groups],
      viewport: state.viewport,
    })
    if (!budget.ok) return { ok: false, added: 0, message: budget.reason }

    // 5) 成功前不动任何状态：先发布刚复核过的目录（让更早的 loadModels 过期），
    //    再一次 insertGraph —— 一次撤销移除整批
    if (validatedModels.length > 0) {
      modelsRequestSeq++
      set({ models: validatedModels, modelsLoaded: true, modelsFetchedAt: Date.now() })
    }
    const result = get().insertGraph(graph, 'append')
    // 定位反馈：选中刚插入的整批（只改选中态，不写历史、不置脏）
    get().selectNodes(graph.nodes.map((node) => node.id))
    set({
      connectionNotice: `已插入分镜流程：${plan.shots.length} 个镜头、${result.added} 个节点、`
        + `${incoming.edges.length} 条连线、${incoming.groups.length} 个分组（未生成、未扣费）`,
    })
    return { ok: true, added: result.added }
  },

  insertLibraryAssets: (items, expectedBinding, validatedAssets, validatedModels, origin) => {
    // 1) 绑定复核（现读现比）：换账号/换服务器/切画布（含 A→B→A）/同图重载/
    //    登录世代变化都算"不再是同一个上下文"。这一条不过就整批零写。
    //
    //    这里用 `isSameStoryboardBinding`（= `isSameBinding` + "导航目标就是这张图"）：
    //    切画布时 `canvasId` 先变、随后才 GET 并 `loadFromServer`，中间那段间隙里
    //    画布 store 里还是旧图，只比绑定会认为一切正常，于是素材会落到用户已经离开的图上。
    if (!isSameStoryboardBinding(expectedBinding)) {
      return { ok: false, added: 0, message: '素材库窗口打开后画布或账号已变化，未加入任何素材' }
    }
    const state = get()
    // 1b) 读完 state 再确认一次：画布必须存在，且就是调用方绑定的那张
    if (!state.canvasId || state.canvasId !== expectedBinding.canvasId) {
      return { ok: false, added: 0, message: '素材库窗口打开后画布或账号已变化，未加入任何素材' }
    }

    // 2) 去重（按 assetId 保留首次出现顺序），去重后必须是 1..12 条
    const seen = new Set<string>()
    const unique: { assetId: string; kind: string; label: string }[] = []
    for (const one of items ?? []) {
      const assetId = typeof one?.assetId === 'string' ? one.assetId : ''
      // 空 id 命不中任何归属证明，留给下一步整批拒绝；这里只对非空 id 去重
      if (assetId && seen.has(assetId)) continue
      if (assetId) seen.add(assetId)
      unique.push({
        assetId,
        kind: typeof one?.kind === 'string' ? one.kind : '',
        label: typeof one?.label === 'string' ? one.label : '',
      })
    }
    if (unique.length === 0) {
      return { ok: false, added: 0, message: '请先选择要加入画布的素材（至少 1 个），未加入任何素材' }
    }
    if (unique.length > LIBRARY_INSERT_LIMIT) {
      return {
        ok: false,
        added: 0,
        message: `一次最多加入 ${LIBRARY_INSERT_LIMIT} 个素材（当前选了 ${unique.length} 个），未加入任何素材`,
      }
    }

    // 3) 类型白名单 + 归属/类型精确覆盖：每个 item 都必须在本次校验结果里找到
    //    同 id 且同 kind 的记录。缺一条 / kind 变了就整批拒绝 —— 不能靠"上次校验过"的旧结论。
    const allowedKinds = new Set(['image', 'audio', 'video'])
    const proofs = new Map<string, Set<string>>()
    for (const asset of validatedAssets ?? []) {
      if (!asset || typeof asset.id !== 'string') continue
      const kinds = proofs.get(asset.id) ?? new Set<string>()
      kinds.add(String(asset.kind))
      proofs.set(asset.id, kinds)
    }
    for (const one of unique) {
      if (!allowedKinds.has(one.kind)) {
        return {
          ok: false,
          added: 0,
          message: '有素材类型不在支持范围内（只支持图片、音频、视频），未加入任何素材',
        }
      }
      if (!proofs.get(one.assetId)?.has(one.kind)) {
        return {
          ok: false,
          added: 0,
          message: '有素材未通过本次归属校验或类型已变化，未加入任何素材',
        }
      }
    }

    // 4) 标签：按 Unicode 码点截断到 128（emoji 不会被劈成半个），空白回退类型默认名
    const prepared = unique.map((one) => {
      const kind = one.kind as 'image' | 'audio' | 'video'
      const clipped = Array.from(one.label).slice(0, LIBRARY_LABEL_LIMIT).join('')
      return { assetId: one.assetId, kind, title: clipped.trim() ? clipped : TITLES[kind] }
    })

    // 5) 落点：既有内容最右侧 80px 之后（与分镜插入同一套算法），空画布才用 origin。
    //    只追加新节点，不移动/不覆盖任何旧节点、边、分组、参考图。
    const startY = origin?.y
      ?? (state.nodes.length > 0 ? Math.min(...state.nodes.map((node) => node.position.y)) : 0)
    const spot = storyboardOrigin({ x: origin?.x ?? 0, y: startY }, state.nodes, state.groups)
    // 5b) 预填默认模型与合法音色（规则见 `defaultModelFor`）：这些值必须和节点
    //     在**同一个 edit** 里落盘，否则节点卡上的 PromptPanel 一挂载就会补默认值，
    //     把"一次加入"拆成多条撤销记录，用户按一次撤销只退掉自动补的默认值。
    //    目录只认传进来的这一份新鲜结果，**不读** store 里可能还没加载完/已过期的旧目录：
    //    宁可什么都不填，也不拿一个还没准备好的目录去猜默认值。
    const freshCatalog = Array.isArray(validatedModels) ? validatedModels : []
    const catalogs = new Map<string, ReturnType<typeof defaultModelFor>>()
    const added: CanvasNode[] = prepared.map((one, index) => {
      if (!catalogs.has(one.kind)) catalogs.set(one.kind, defaultModelFor(freshCatalog, one.kind))
      const model = catalogs.get(one.kind) ?? null
      const voices = model?.voices ?? []
      const data: CanvasNode['data'] = {
        kind: one.kind,
        title: one.title,
        // 只建 idle 空壳节点：不设 taskId、不伪造成功态、不写 credits、不调用任何生成逻辑
        status: 'idle',
        assetId: one.assetId,
      }
      // 目录里没有该类型模型时什么都不填：不虚构模型/音色
      if (model) data.modelId = modelKeyOf(model)
      if (voices.length > 0) data.voice = voices[0].id
      return {
        id: `${one.kind}-${crypto.randomUUID()}`,
        type: one.kind,
        position: { x: spot.x + index * GUIDED_GAP_X, y: spot.y },
        data,
      }
    })

    // 6) 预算预检按"合并后的整张画布"算：超限整批拒绝，绝不留半批可撤销的节点
    const budget = checkCanvasBudget({
      nodes: [...state.nodes, ...added],
      edges: [...state.edges],
      groups: [...state.groups],
      viewport: state.viewport,
    })
    if (!budget.ok) return { ok: false, added: 0, message: budget.reason }

    // 6b) 发布目录之前先算清副作用：新目录会不会让**已有节点**被面板改写？
    //     只要"新目录会改写、而现在的目录不会"，这次加入就等于顺手改了旧内容
    //     （还会多出一条历史，让一次撤销看起来失效），所以整批拒绝、让用户先刷新。
    //     注意只拒绝"本次更新**新引起**的"改写：本来就已经会被改写的节点不算我们的账。
    const offenders = state.nodes.filter((node) => (
      !panelWouldRewrite(node, state.models ?? [], state.nodes, state.edges)
      && panelWouldRewrite(node, freshCatalog, state.nodes, state.edges)
    ))
    if (offenders.length > 0) {
      const names = offenders.slice(0, 3).map((node) => node.data.title).join('、')
      return {
        ok: false,
        added: 0,
        message: `画布上已有 ${offenders.length} 个节点（${names}${offenders.length > 3 ? ' 等' : ''}）`
          + '的模型或音色会因这次模型目录更新被改动。为了不动已有内容，这次没有加入素材；'
          + '请先刷新画布，再重新加入。',
      }
    }

    // 7) 先发布刚复核过的目录，并让更早发出的 loadModels 全部过期：
    //    面板挂载时看到的必须就是"预填时用的这一份"，否则它会把默认值再写一遍。
    //
    //    这里**包括空目录**：后台把某类型模型全下架/禁用之后，`listModels()` 回来的就是
    //    `[]`。若因为"空就不发布"而留着 store 里的旧目录，面板会拿旧目录判"预填的模型不合法"，
    //    反过来把旧 model/voice 写回节点，又多一条历史、把撤销污染掉。
    //    空目录是权威答案（"现在没有可用模型"），必须原样覆盖。
    if (Array.isArray(validatedModels)) {
      modelsRequestSeq++
      set({ models: validatedModels, modelsLoaded: true, modelsFetchedAt: Date.now() })
    }
    // 8) 全部插入在**同一个 edit** 里完成 → 一次撤销移除整批、一次重做恢复整批。
    //    这里不写 connectionNotice、不改选中态（提示由调用方负责）。
    edit(() => set((prev) => ({ dirty: true, nodes: [...prev.nodes, ...added] })))
    // 9) 清掉提示词输入合并窗口：紧接着的打字要另起一条历史，不能被并进这次插入
    lastCoalesced = null
    return { ok: true, added: added.length, message: `已加入 ${added.length} 个素材到画布（未生成、未扣费）` }
  },

  dropAssets: async (files, point): Promise<AssetDropResult> => {
    const state = get()
    if (!state.canvasId || files.length === 0) {
      return { inserted: 0, skipped: [], aborted: false } satisfies AssetDropResult
    }
    const session = currentSession()
    const epoch = sessionEpoch
    const canvasId = state.canvasId
    const bind = { session, canvasId }
    // 上传期间任何一次 await 之后都要能判断"还在不在原上下文"
    const stillMine = () =>
      currentSession() === session && sessionEpoch === epoch && get().canvasId === canvasId

    // 先只上传、把成功的素材收集起来（不碰图、不写历史）：
    // 绝不能在等待网络期间持有编辑事务，否则切画布后会把 A 的图压进 B 的历史。
    const collected: { kind: DropKind; assetId: string }[] = []
    // 文档上传额外带回了正文前缀（head）：插入时要写进 params.prompt，否则用户
    // 拖进来一份剧本还要自己再粘一遍才能生成。按 assetId 存——insert 回调只给 id。
    const documentMeta = new Map<string, DocumentUploadResult>()
    const result = await runAssetDrop({
      files,
      bind,
      // 上传在别处读完就立即校验归属：这里只用它对当前 canvasId/session 做前后核对
      isCurrent: (expected): boolean => currentSession() === expected.session
        && useCanvasStore.getState().canvasId === expected.canvasId,
      upload: async (kind: DropKind, file: File): Promise<string> => {
        if (kind === 'document') {
          const document = await uploadDocument(file)
          documentMeta.set(document.asset_id, document)
          return document.asset_id
        }
        const result = kind === 'image'
          ? await uploadImage(file)
          : kind === 'audio'
            ? await uploadAudio(file)
            : await uploadVideo(file)
        return result.asset_id
      },
      // 这里不插入节点，只登记成功项；插入留到确认上下文没变之后一次性做
      insert: (kind, assetId) => {
        collected.push({ kind, assetId })
      },
    })

    if (!stillMine()) {
      // 上传期间切了画布/换了账号/重新登录：一个都不插，也不写任何历史
      return { ...result, inserted: 0, aborted: true }
    }
    if (collected.length === 0) return result

    // 一次性原子插入：整批只产生一条历史、一次 dirty
    edit(() => {
      collected.forEach((item, index) => {
        const document = documentMeta.get(item.assetId)
        // 文档落成**文本节点**：assetId 指向全文（正文只读展示 + 下载按钮），
        // params.prompt 放前 4000 字——那是 graphCodec.PARAM_PROMPT_MAX 与后端
        // GenerateIn.prompt 共同的硬上限，多塞会被整份拒绝而不是截断。
        const kind = (document ? 'text' : item.kind) as NodeKind
        const id = get().addNode(kind, {
          x: point.x + index * 40,
          y: point.y + index * 40,
        })
        get().updateNodeData(id, {
          title: document
            ? `${TITLES[kind]}（导入文档）`
            : `${TITLES[kind]}（导入素材）`,
          status: 'succeeded',
          assetId: item.assetId,
          ...(document ? { prompt: document.head } : {}),
        })
      })
    })
    const documents = [...documentMeta.values()]
    // 提示词只装得下前 4000 字（graphCodec 与后端 GenerateIn 的上限），
    // 而附件是全文——这句话必须说出来，否则用户会以为生成用的是整份剧本。
    const documentNote =
      documents.length > 0
        ? `已导入 ${documents.length} 份文档：正文共 ${documents.reduce((sum, d) => sum + d.chars, 0)} 字，提示词只填了前 4000 字（改提示词不会改附件）`
        : undefined

    return { ...result, inserted: collected.length, documentNote }
  },

  beginDrag: () => {
    // 一次拖动只留一条历史：拖动过程中每帧都在改 position，逐帧入栈会让撤销失去意义
    if (!dragStart) dragStart = snapshotGraph()
  },

  endDrag: () => {
    const start = dragStart
    dragStart = null
    if (!start) return
    if (!sameSnapshot(start, snapshotGraph())) history.commit(start)
    syncHistoryDepth()
  },

  undo: () => {
    const next = history.peekUndo()
    if (!next) return
    // 撤销会把快照里没有的节点删掉：其中有正在生成的就拦下，避免留已扣款孤儿
    const busy = busyNodesDroppedBy(next)
    if (busy.length > 0) {
      set({
        connectionNotice: `撤销会删掉正在生成的节点（${busy.map((n) => n.data.title).join('、')}），请等它结束后再撤销`,
      })
      return
    }
    const current = snapshotGraph()
    const target = history.undo(current)
    if (!target) return
    applyHistorySnapshot(target)
    syncHistoryDepth()
  },

  redo: () => {
    const next = history.peekRedo()
    if (!next) return
    const busy = busyNodesDroppedBy(next)
    if (busy.length > 0) {
      set({
        connectionNotice: `重做会删掉正在生成的节点（${busy.map((n) => n.data.title).join('、')}），请等它结束后再试`,
      })
      return
    }
    const current = snapshotGraph()
    const target = history.redo(current)
    if (!target) return
    applyHistorySnapshot(target)
    syncHistoryDepth()
  },

  selectNodes: (ids) => {
    const wanted = new Set(ids)
    let changed = false
    const nodes = get().nodes.map((node) => {
      const selected = wanted.has(node.id)
      if (node.selected === selected) return node
      changed = true
      return { ...node, selected }
    })
    if (changed) set({ nodes })
  },

  copySelection: (ids) => {
    const state = get()
    const payload = buildClipboard({
      nodes: state.nodes, edges: state.edges, groups: state.groups, selectedIds: ids,
    })
    if (!payload) {
      set({ connectionNotice: '先选中要复制的节点' })
      return 0
    }
    // 新的复制内容重置粘贴偏移，避免越粘越远
    pasteSeq = 0
    set({
      clipboard: payload,
      connectionNotice: payload.groups.length > 0
        ? `已复制 ${payload.nodes.length} 个节点、${payload.groups.length} 个完整分组`
        : `已复制 ${payload.nodes.length} 个节点`,
    })
    return payload.nodes.length
  },

  pasteClipboard: () => {
    const payload = get().clipboard
    if (!payload) {
      set({ connectionNotice: '剪贴板是空的：先选中节点按 Ctrl+C' })
      return 0
    }
    pasteSeq++
    const offset = { x: 40 * pasteSeq, y: 40 * pasteSeq }
    const { graph, idMap } = pasteGraph(payload, {
      newId: (kind: string) => `${kind}-${crypto.randomUUID()}`,
      offset,
    })
    let added = 0
    edit(() => {
      added = get().insertGraph(graph, 'append').added
      // 粘贴完选中新节点，方便接着拖走或再复制
      get().selectNodes(Object.values(idMap))
    })
    set({ connectionNotice: `已粘贴 ${added} 个节点` })
    return added
  },

  duplicateSelection: (ids) => {
    const copied = get().copySelection(ids)
    if (copied === 0) return 0
    return get().pasteClipboard()
  },

  beginImport: async (file) => {
    const state = get()
    if (!state.canvasId) return { ok: false, issues: ['没有打开的画布'] }

    // 体积预检必须在读取之前：8MB 的 JSON 读进内存再拒绝，纯属白花时间
    if (!(file.size <= MAX_FLOW_BYTES)) {
      return {
        ok: false,
        issues: [`文件过大（上限 ${Math.round(MAX_FLOW_BYTES / 1024 / 1024)}MB），未读取也未改动画布`],
      }
    }

    // 第一次异步读之前就把身份/世代/画布定下来
    const bind: ImportBind = {
      session: currentSession(),
      epoch: sessionEpoch,
      canvasId: state.canvasId,
    }
    const stillMine = () =>
      bind.epoch === sessionEpoch
      && currentSession() === bind.session
      && useCanvasStore.getState().canvasId === bind.canvasId

    let text: string
    try {
      text = await file.text()
    } catch {
      return { ok: false, issues: ['读取文件失败，画布未改动'] }
    }
    if (!stillMine()) {
      return { ok: false, issues: ['读取文件期间切换了画布或账号，导入已取消（画布未改动）'] }
    }

    const plan = await prepareImport(text, {
      current: () => currentIdentity(),
      confirmOwned: (ids) => confirmOwnedAssetIds(ids),
    })
    if (!plan.ok) {
      return { ok: false, issues: plan.issues.map((item) => `${item.path}：${item.message}`) }
    }
    if (!stillMine()) {
      return { ok: false, issues: ['校验期间切换了画布或账号，导入已取消（画布未改动）'] }
    }
    return { ok: true, preview: { plan, bind } }
  },

  previewImport: async (text) => {
    const state = get()
    if (!state.canvasId) return { ok: false, issues: ['没有打开的画布'] }
    // 绑定发起时的会话/世代/画布：归属查询可能要等一会儿
    const bind: ImportBind = {
      session: currentSession(),
      epoch: sessionEpoch,
      canvasId: state.canvasId,
    }
    const plan = await prepareImport(text, {
      current: () => currentIdentity(),
      confirmOwned: (ids) => confirmOwnedAssetIds(ids),
    })
    if (!plan.ok) {
      return { ok: false, issues: plan.issues.map((item) => `${item.path}：${item.message}`) }
    }
    return { ok: true, preview: { plan, bind } }
  },

  applyImport: (preview, mode) => {
    const { plan, bind } = preview
    // 归属/网络查询期间换过账号、世代或画布：这次结果不能落到当前画布
    if (
      bind.epoch !== sessionEpoch
      || currentSession() !== bind.session
      || get().canvasId !== bind.canvasId
    ) {
      return { ok: false, reason: '导入期间切换了画布或账号，已取消（画布未改动）' }
    }

    const state = get()
    if (mode === 'replace') {
      const busy = state.nodes.filter(isBusy)
      if (busy.length > 0) {
        const titles = busy.map((node) => node.data.title)
        set({ connectionNotice: `不能替换画布：${BUSY_DELETE_MESSAGE(titles)}` })
        return { ok: false, blocked: titles, reason: BUSY_DELETE_MESSAGE(titles) }
      }
    }

    /**
     * 每次应用都重新生成全部 id：不受信文件里的 id 一律不复用。
     * 否则往同一张画布追加时，外部 id 会与现有节点撞车（原节点被覆盖、组计数错乱），
     * 同一份文件连续导入两次也应该各自是全新节点。
     */
    const remapped = remapGraph(plan.graph, {
      newId: (kind: string) => `${kind}-${crypto.randomUUID()}`,
    })
    const incoming = partsFromGraph(remapped.graph)
    const prospective = mode === 'replace'
      ? incoming
      : {
          nodes: [...state.nodes, ...incoming.nodes],
          edges: [...state.edges, ...incoming.edges],
          groups: [...state.groups, ...incoming.groups],
        }
    // 合并后的整张画布才是要保存的东西：在这里预检，超量就一个节点都不改
    const budget = checkCanvasBudget({ ...prospective, viewport: state.viewport })
    if (!budget.ok) {
      set({ connectionNotice: budget.reason })
      return { ok: false, reason: budget.reason }
    }

    const result = get().insertGraph(remapped.graph, mode)
    // 画布级场景跟着文件走：替换时用文件里那份；文件里没有场景就**保留当前**的，
    // 免得"导入一份老文件"顺手抹掉十分钟的摆位。追加模式不动场景（场景是画布级的，
    // 追加几个节点不该把整块场景换成别人的）。
    const incomingScenes = plan.graph.studios
    if (mode === 'replace' && incomingScenes) {
      get().setStudioBlocked('')
      set({ studioScenes: incomingScenes })
    }
    return { ok: true, added: result.added }
  },

  onConnect: (connection) => {
    const error = connectionError(connection, get().nodes, get().edges)
    if (error) { set({ connectionNotice: error }); return }
    edit(() => set((s) => ({
      dirty: true,
      connectionNotice: '已连接：下游将使用上游结果',
      edges: addEdge(
        { ...connection, style: { stroke: 'var(--edge, #86909c)' } },
        s.edges,
      ),
    })))
  },

  loadFromServer: (state) => {
    // 换画布（含 A→B→A）：旧绑定一律作废
    canvasEpoch++
    // 先把上一块画布的看门狗摘掉，再动 store：否则它会立刻被这次 set 唤醒，
    // 拿新画布的节点去对账一次（重复请求，且"旧画布的事"本来就不该由它管）。
    stopTaskWatch?.()
    stopTaskWatch = null
    const loadedGroups = (state.groups ?? []).map((g) => ({
      id: g.id, name: g.name, x: g.x, y: g.y, w: g.w, h: g.h,
      memberIds: (g.member_ids ?? []) as string[],
    }))
    // 注意：这里**不能**写成 `return set(...)` —— 函数体后面的"加载后动作"
    // （对账 + 看门狗）会被 return 吃掉，变成永远不执行的死代码。
    // 这个坑真实发生过：`reconcileLoadedTasks()` 从 2026-11-06 加进来起就一直写在
    // `return` 后面，一次都没跑过，所以"刷新页面能救回来"其实也救不回来。
    set((prev) => {
      // 坏 kind 闸门：服务器上若已存了非法 kind（历史上 Agent 写进去的），
      // 直接滤掉——渲染它们会白屏，画布等于永久打不开。滤掉的节点下次
      // 保存自然消失，配对的连线在下面按存在性过滤。
      const nodes: CanvasNode[] = state.nodes
        .filter((n) => isKnownKind(n.kind))
        .map(fromDto)
      // 让后续新建节点的序号不与已有节点冲突
      const maxSeq = nodes.reduce((max, n) => {
        const m = /-(\d+)$/.exec(n.id)
        return m ? Math.max(max, Number(m[1])) : max
      }, 0)
      seq = maxSeq + 1

      const keptGroups = loadedGroups.filter((g) =>
        g.memberIds.length > 0 ? nodes.some((n) => g.memberIds.includes(n.id)) : nodes.some((n) => {
          const cx = n.position.x + 175 // NODE_W / 2
          const cy = n.position.y + 210 // NODE_H / 2
          return cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h
        }),
      )

      const version = state.version ?? 1
      // 载入权威服务器内容后，再比对本机草稿：只要内容不同就提供恢复，
      // 旧基线/空画布也照常提供，由用户明确选择，不替用户藏起来
      const identity = currentIdentity()
      const candidate = identity ? readDraft(identity, state.canvas_id) : null
      const offer = candidate
        ? describeDraftOffer(candidate, {
            version, nodes: state.nodes, edges: state.edges, groups: state.groups ?? [],
          })
        : null

      // 画布已经换了：旧画布的重试、冲突提示与编辑历史一律作废
      clearSaveRetry()
      history.reset()
      const keepBackup = Boolean(
        prev.conflictBackup && prev.conflictBackup.canvasId === state.canvas_id,
      )

      // 连线两端都必须在存活节点上：被滤掉的脏节点留下的悬空边一起清掉
      const nodeIds = new Set(nodes.map((n) => n.id))
      // viewport 透传 + 拆出场景：服务端 viewport_json 是自由 JSON，
      // 客户端以前把它当定长结构体重建，等于主动丢弃所有画布级附加信息。
      // 这里先展开原对象再覆盖校验过的 x/y/zoom，未知键原样留着。
      const read = readViewportStudios(state.viewport)
      return {
        nodes,
        edges: state.edges
          .filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target))
          .map((e) => ({ id: e.id, source: e.source, target: e.target })),
        // 丢掉没有成员的分组：空框没意义，删光节点的分组也该消失
        groups: keptGroups,
        canvasId: state.canvas_id,
        viewport: {
          ...read.viewport,
          x: typeof state.viewport.x === 'number' ? state.viewport.x : 0,
          y: typeof state.viewport.y === 'number' ? state.viewport.y : 0,
          zoom: typeof state.viewport.zoom === 'number' ? Math.min(8, Math.max(0.1, state.viewport.zoom)) : 1,
        } as Viewport,
        studioScenes: read.scenes,
        studioBlocked: read.blocked,
        connectionNotice: read.blocked,
        version,
        // 清掉空分组后要标脏，否则服务端还留着这些垃圾
        dirty: keptGroups.length !== loadedGroups.length,
        saveStatus: 'saved' as SaveStatus,
        saveError: '',
        saveAttempts: 0,
        conflict: null,
        draftStatus: 'idle' as const,
        draftError: '',
        draftOffer: offer,
        // 上一块画布的本地备份不能挂到新画布上；结论跟着备份一起走
        conflictBackup: keepBackup ? prev.conflictBackup : null,
        conflictResolution: keepBackup ? prev.conflictResolution : null,
        canUndo: false,
        canRedo: false,
      }
    })
    // 对账挂着旧 taskId 的排队/运行节点：任务在服务端可能早已终态
    // （刷新/重开应用期间失败或成功），不接回来的节点会永远"排队中"且无法重跑。
    // 用的是 set 之后的状态（`get()`），所以必须放在 set 之后。
    reconcileLoadedTasks()
    // 上面那次是"加载时扫一遍"；看门狗负责"画布开着就一直盯着"——
    // 用户关掉生成弹窗之后，没有任何弹窗还在轮询，只能靠它把结果收回来
    stopTaskWatch = startCanvasTaskWatch({
      hasPendingTasks: () => hasPendingTaskNodes(get().nodes),
      // 漏斗只有一个：扫的动作永远是 reconcileLoadedTasks（含 per-taskId 去重与退避）
      reconcile: () => reconcileLoadedTasks(),
      subscribe: (onChange) => useCanvasStore.subscribe(onChange),
    })
  },

  writeDraftNow: () => {
    const state = get()
    if (!state.canvasId) return
    if (!currentIdentity()) {
      // 身份不明时绝不退回到共享键：那会让同机器上的另一个账号看到这份草稿
      set({ draftStatus: 'unavailable', draftError: '无法确认当前账号身份，本机备份未写入' })
      return
    }
    const snapshot = buildDraft(state.version)
    if (!snapshot) {
      set({ draftStatus: 'unavailable', draftError: '本机备份未写入' })
      return
    }
    const result = writeDraft(snapshot)
    if (result.ok) set({ draftStatus: 'written', draftError: '' })
    else set({ draftStatus: 'failed', draftError: result.message })
  },

  restoreDraft: () => {
    const offer = get().draftOffer
    if (!offer) return
    const draft = offer.draft
    // 编辑内容回到草稿，但任务/产物/结算这些执行态仍以服务器为准：
    // 恢复草稿不能把"已扣款的成功产物"退回成运行中，也不能让失败任务复活。
    const nodes = reconcileNodes(draft.nodes.map(fromDto), get().nodes)
    const ids = new Set(nodes.map((node) => node.id))
    // 草稿里的场景：草稿自己写了就用草稿的，没写就沿用当前画布已有的
    // （老版本写的草稿没有 studios，不能因为它恢复一次就把画布里的场景清掉）
    const draftScenes = draft.studios ?? readViewportStudios(draft.viewport).scenes
    const keepScenes = Object.keys(draftScenes).length > 0 ? draftScenes : get().studioScenes
    edit(() => set(() => ({
      nodes,
      edges: draft.edges
        .filter((edge) => ids.has(edge.source) && ids.has(edge.target))
        .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
      groups: draft.groups
        .map((group) => ({
          id: group.id, name: group.name, x: group.x, y: group.y, w: group.w, h: group.h,
          memberIds: (group.member_ids ?? []).filter((id) => ids.has(id)),
        }))
        .filter((group) => group.memberIds.length > 0),
      // 草稿里的 viewport 同样原样透传（可能带着画布级附加信息）；
      // 场景优先用草稿自己那份，草稿没写就沿用当前画布已有的，绝不因为恢复草稿而丢场景。
      viewport: draft.viewport as Viewport,
      studioScenes: keepScenes,
      studioBlocked: '',
      draftOffer: null,
      // 恢复草稿＝用户明确选择用本地内容覆盖服务器。
      // 版本号保持服务器当前值（不是草稿基线），否则一保存就撞 409。
      dirty: true,
      saveStatus: 'dirty' as SaveStatus,
      saveError: '',
      saveAttempts: 0,
    })))
  },

  clearConflictBackup: () => set({ conflictBackup: null, conflictResolution: null }),

  beginSession: () => {
    // 换账号/换服务器/重新登录：世代 +1，排队的旧快照与旧重试一律作废
    sessionEpoch++
    // 同一账号重新登录也要让模板插入的旧绑定失效
    canvasEpoch++
    // 世代一变，旧的任务看门狗就作废：它盯的是"上一次装载的那张图/那个账号"，
    // 留着它既会拿新状态白扫（重复 getTask），也可能把上一个账号的事算到新账号头上。
    // 重新装载画布（`loadFromServer`）会重新挂一个 —— 不变量：`canvasEpoch++` ⇒ 旧表作废。
    stopTaskWatch?.()
    stopTaskWatch = null
    clearSaveRetry()
    const pending = waiting
    waiting = []
    for (const item of pending) {
      item.resolve({ ok: false, aborted: true, canvasId: item.snap.canvasId })
    }
    lastVersion.clear()
    history.reset()
    dragStart = null
    lastCoalesced = null
    pasteSeq = 0
    set({
      clipboard: null,
      canUndo: false,
      canRedo: false,
      saveStatus: 'saved' as SaveStatus,
      saveError: '',
      saveAttempts: 0,
      conflict: null,
      conflictBackup: null,
      conflictResolution: null,
      draftStatus: 'idle' as const,
      draftError: '',
      draftOffer: null,
    })
  },

  prepareLeaveCanvas: async () => {
    const state = get()
    if (!state.canvasId) return { ok: true }
    if (!state.dirty) return { ok: true }
    // 先落本机草稿：这是"服务器存不上也不丢"的兜底
    state.writeDraftNow()
    try {
      await get().flushSave()
      return { ok: true }
    } catch (error) {
      // 只有草稿真的写进去了才算内容可恢复；写不进去必须让用户决定要不要丢
      const draftWritten = get().draftStatus === 'written'
      return { ok: draftWritten, reason: messageOf(error) }
    }
  },

  saveStoryboardPrompts: (input) => {
    const { binding, groupId, members, expected, prompt } = input

    // 1) 导航目标必须还是已装载的这张图：切画布的间隙里画布 store 仍是旧图
    if (useProjectStore.getState().canvasId !== binding.canvasId) {
      return {
        ok: false,
        reason: 'navigation',
        message: '画布已切换（或正在切换），未保存任何提示词（草稿留在窗口里）',
      }
    }
    // 2) 会话 / 画布 / 保存世代 / 画布世代
    if (!isSameBinding(binding)) {
      return {
        ok: false,
        reason: 'binding',
        message: '画布或账号已变化，未保存任何提示词（草稿留在窗口里）',
      }
    }

    const state = get()

    // 3) 组成员必须和打开编辑时完全一致：多一个、少一个、重复都不写。
    //    带配音的镜头把 audio 也算进快照 —— 成员变了照样拒绝，不因为多了配音就放宽。
    const group = state.groups.find((item) => item.id === groupId)
    if (!group) {
      return {
        ok: false,
        reason: 'group',
        message: '这个镜头分组已不存在，未保存任何提示词（草稿留在窗口里）',
      }
    }
    const wanted = [
      members.image,
      ...(members.video ? [members.video] : []),
      ...(members.audio ? [members.audio] : []),
    ]
    const actual = group.memberIds
    const sameMembers = actual.length === wanted.length
      && new Set(actual).size === actual.length
      && wanted.every((id) => actual.includes(id))
    if (!sameMembers) {
      return {
        ok: false,
        reason: 'group',
        message: '分组成员已变化，未保存任何提示词（草稿留在窗口里）',
      }
    }

    // 3b) 这些节点不能被**另一个**分组同时认领：同一节点落在两个镜头里是歧义的，
    //     分镜表派生会整组跳过；写入层必须自己拒绝，不能指望界面先挡过。
    const claimedElsewhere = state.groups
      .filter((item) => item.id !== groupId)
      .filter((item) => item.memberIds.some((id) => wanted.includes(id)))
      .map((item) => (item.name ?? '').trim() || item.id)
    if (claimedElsewhere.length > 0) {
      return {
        ok: false,
        reason: 'group',
        message: `镜头节点同时属于另一个分组（${claimedElsewhere.join('、')}），`
          + '未保存任何提示词（草稿留在窗口里）',
      }
    }

    // 4) 节点仍存在且类型对得上（防止节点被换成别的类型后把 prompt 写错地方）
    const imageNode = state.nodes.find((node) => node.id === members.image)
    const videoNode = members.video
      ? state.nodes.find((node) => node.id === members.video)
      : undefined
    // 配音成员只参与快照核对与忙碌判断：它自己的 prompt/model/voice 不在这个动作里改
    const audioNode = members.audio
      ? state.nodes.find((node) => node.id === members.audio)
      : undefined
    if (
      !imageNode
      || imageNode.data.kind !== 'image'
      || (members.video && (!videoNode || videoNode.data.kind !== 'video'))
      || (members.audio && (!audioNode || audioNode.data.kind !== 'audio'))
    ) {
      return {
        ok: false,
        reason: 'node',
        message: '镜头节点已变化（缺失或类型不符），未保存任何提示词（草稿留在窗口里）',
      }
    }

    // 5) 图片 → 视频 那条边必须还在，否则这一镜已经不是"图生视频"的镜头
    if (
      videoNode
      && !state.edges.some((edge) => edge.source === imageNode.id && edge.target === videoNode.id)
    ) {
      return {
        ok: false,
        reason: 'edge',
        message: '图片→视频连线已变化，未保存任何提示词（草稿留在窗口里）',
      }
    }

    // 6) 原 prompt 快照：别处已经改过就不覆盖
    const imageNow = imageNode.data.prompt ?? ''
    const videoNow = videoNode ? (videoNode.data.prompt ?? '') : ''
    if (imageNow !== (expected.image ?? '') || (videoNode && videoNow !== (expected.video ?? ''))) {
      return {
        ok: false,
        reason: 'snapshot',
        message: '这个镜头的提示词已在别处被修改，未保存（草稿留在窗口里，避免覆盖外部修改）',
      }
    }

    // 7) 正在生成的节点不写：任务结束时服务端会用自己的参数覆盖
    if (
      isBusy(imageNode)
      || (videoNode ? isBusy(videoNode) : false)
      || (audioNode ? isBusy(audioNode) : false)
    ) {
      return {
        ok: false,
        reason: 'busy',
        message: '节点正在生成中，暂不写入提示词（草稿留在窗口里）',
      }
    }

    // 8) 内容没有变化：不写、也不产生一条空历史
    const nextImage = prompt.image ?? ''
    const nextVideo = videoNode ? (prompt.video ?? '') : ''
    if (nextImage === imageNow && nextVideo === videoNow) return { ok: true, changed: false }

    const withPrompt = (node: CanvasNode, text: string): CanvasNode => ({
      ...node,
      data: { ...node.data, prompt: text },
    })

    // 9) 保存预算按"写入后的整张画布"算：超限就零修改（中文按 UTF-8 字节计）
    const budget = checkCanvasBudget({
      nodes: state.nodes.map((node) => {
        if (node.id === imageNode.id) return withPrompt(node, nextImage)
        if (videoNode && node.id === videoNode.id) return withPrompt(node, nextVideo)
        return node
      }),
      edges: state.edges,
      groups: state.groups,
      viewport: state.viewport,
    })
    if (!budget.ok) {
      return {
        ok: false,
        reason: 'budget',
        message: `写入后画布约 ${(budget.bytes / 1024 / 1024).toFixed(1)}MB，超过保存上限 `
          + `${(MAX_SAVE_BYTES / 1024 / 1024).toFixed(1)}MB，未写入任何内容`,
      }
    }

    // 10) 一次原子写入 = 一条历史：撤销/重做同时作用于两个 prompt
    edit(() => set((s) => ({
      dirty: true,
      nodes: s.nodes.map((node) => {
        if (node.id === imageNode.id) return withPrompt(node, nextImage)
        if (videoNode && node.id === videoNode.id) return withPrompt(node, nextVideo)
        return node
      }),
    })))
    // 输入合并窗口作废：否则紧接着在节点参数里改同一个 prompt 会被并进这一条历史，
    // 撤销一次就跨过了"这次保存"，用户再也分不清自己撤销掉的是哪一步。
    lastCoalesced = null
    return { ok: true, changed: true }
  },

  saveStoryboardDubbing: (input) => {
    const { binding, groupId, members, text, speaker, modelId, voice, validatedModels } = input

    // 1) 导航目标必须还是已装载的这张图（切画布的间隙里 store 仍是旧图）
    if (useProjectStore.getState().canvasId !== binding.canvasId) {
      return {
        ok: false,
        reason: 'navigation',
        message: '画布已切换（或正在切换），未添加配音（草稿留在窗口里）',
      }
    }
    // 2) 会话 / 画布 / 保存世代 / 画布世代
    if (!isSameBinding(binding)) {
      return {
        ok: false,
        reason: 'binding',
        message: '画布或账号已变化，未添加配音（草稿留在窗口里）',
      }
    }

    // 3) 台词：必填、按码点限长（原样保存，不裁剪）
    const prompt = typeof text === 'string' ? text : ''
    const textLength = Array.from(prompt).length
    if (!prompt.trim()) {
      return { ok: false, reason: 'text', message: '台词不能为空，未添加配音（草稿留在窗口里）' }
    }
    if (textLength > STORYBOARD_DUBBING_TEXT_LIMIT) {
      return {
        ok: false,
        reason: 'text',
        message: `台词最多 ${STORYBOARD_DUBBING_TEXT_LIMIT} 个字符（当前 ${textLength}），未添加配音`,
      }
    }

    const state = get()

    // 4) 这一镜已经有配音：不允许第二份，避免出现两个"台词来源"
    if (members.audio) {
      return {
        ok: false,
        reason: 'duplicate',
        message: '这一镜已经有配音节点：请定位到原音频节点修改或生成，未重复创建',
      }
    }

    // 5) 分组必须存在，成员必须与打开配音面板时**完全一致**（多一个、少一个、重复都不行）
    const group = state.groups.find((item) => item.id === groupId)
    if (!group) {
      return {
        ok: false,
        reason: 'group',
        message: '这个镜头分组已不存在，未添加配音（草稿留在窗口里）',
      }
    }
    const wanted = [members.image, ...(members.video ? [members.video] : [])]
    const actual = group.memberIds
    const sameMembers = actual.length === wanted.length
      && new Set(actual).size === actual.length
      && wanted.every((id) => actual.includes(id))
    if (!sameMembers) {
      return {
        ok: false,
        reason: 'group',
        message: '分组成员已变化，未添加配音（草稿留在窗口里）',
      }
    }

    // 5b) 同一批节点不能被别的分组认领：否则这一镜在表里本来就是歧义的
    const claimedElsewhere = state.groups
      .filter((item) => item.id !== groupId)
      .filter((item) => item.memberIds.some((id) => wanted.includes(id)))
      .map((item) => (item.name ?? '').trim() || item.id)
    if (claimedElsewhere.length > 0) {
      return {
        ok: false,
        reason: 'group',
        message: `镜头节点同时属于另一个分组（${claimedElsewhere.join('、')}），`
          + '未添加配音（草稿留在窗口里）',
      }
    }

    // 6) 节点仍存在且类型对得上
    const nodeById = new Map(state.nodes.map((node) => [node.id, node]))
    const imageNode = nodeById.get(members.image)
    const videoNode = members.video ? nodeById.get(members.video) : undefined
    if (
      !imageNode
      || imageNode.data.kind !== 'image'
      || (members.video && (!videoNode || videoNode.data.kind !== 'video'))
    ) {
      return {
        ok: false,
        reason: 'node',
        message: '镜头节点已变化（缺失或类型不符），未添加配音（草稿留在窗口里）',
      }
    }

    // 6b) 快照没带 audio，但分组里其实已经有一个音频节点了（别的窗口刚加过）：
    //     这时再加就是第二个台词来源，同样拒绝。
    if (actual.some((id) => nodeById.get(id)?.data.kind === 'audio')) {
      return {
        ok: false,
        reason: 'duplicate',
        message: '这一镜分组里已经有音频节点（可能在别处刚添加），未重复创建',
      }
    }

    // 7) 图片 → 视频 的那条边必须还在（与派生/提示词保存同一口径）
    if (
      videoNode
      && !state.edges.some((edge) => edge.source === imageNode.id && edge.target === videoNode.id)
    ) {
      return {
        ok: false,
        reason: 'edge',
        message: '图片→视频连线已变化，未添加配音（草稿留在窗口里）',
      }
    }

    // 8) 原组任一成员正在生成：等它结束（任务结束时服务端会用自己的参数覆盖）
    if (isBusy(imageNode) || (videoNode ? isBusy(videoNode) : false)) {
      return {
        ok: false,
        reason: 'busy',
        message: '这一镜有节点正在生成中，暂不添加配音（草稿留在窗口里）',
      }
    }

    // 9) 模型/音色只认本次刚复核过的目录：不猜、不虚构
    const catalog = Array.isArray(validatedModels) ? validatedModels : []
    const audioModel = catalog.find((model) => model.kind === 'audio' && modelKey(model) === modelId)
    if (!audioModel) {
      return {
        ok: false,
        reason: 'model',
        message: '所选的配音模型不在本次复核的模型目录里，未添加配音（草稿留在窗口里）',
      }
    }
    const voices = audioModel.voices ?? []
    let nextVoice: string | undefined
    if (voice) {
      // 用户**明确选过**音色：这次复核的目录里必须仍然有它。
      // 这里刻意不区分"目录里还有其它音色"和"这个模型已经没有音色"：
      // 曾经选中、现在消失的音色一律拒绝，绝不静默丢掉用户的选择（草稿留在窗口里）。
      if (!voices.some((item) => item.id === voice)) {
        return {
          ok: false,
          reason: 'model',
          message: '所选音色已不属于这个配音模型（或该模型现在已没有音色），'
            + '未添加配音（草稿留在窗口里）',
        }
      }
      nextVoice = voice
    } else if (voices.length > 0) {
      // 模型有音色却没选：与面板规则一致，必须明确选一个，不能替用户猜
      return {
        ok: false,
        reason: 'model',
        message: '这个配音模型需要先选一个音色，未添加配音（草稿留在窗口里）',
      }
    }
    // 本来就没有音色、也没选：不写 voice（不编造一个不存在的音色）

    // 10) 全部准备在写入之前：UUID、落点、标题、节点数据
    const groupNodes = wanted.map((id) => nodeById.get(id) as CanvasNode)
    const right = Math.max(...groupNodes.map(
      (node) => node.position.x + (node.measured?.width ?? STORYBOARD_FALLBACK_NODE_W),
    ))
    const addedNode: CanvasNode = {
      id: `audio-${crypto.randomUUID()}`,
      type: 'audio',
      // 摆在本组原成员右侧、与图片节点同一行；分组边框由成员包围盒自动贴合
      position: { x: right + DUBBING_GAP_X, y: imageNode.position.y },
      data: {
        kind: 'audio',
        title: dubbingNodeTitle(typeof speaker === 'string' ? speaker : ''),
        // 只建 idle 空壳：不生成、不扣费、不设任务、不伪造产物
        status: 'idle',
        prompt,
        // 初始模型/音色和节点同一个事务落盘，面板挂载后不会再补默认值（否则多一条历史）
        modelId: modelKey(audioModel),
        ...(nextVoice ? { voice: nextVoice } : {}),
      },
    }
    const nextGroups = state.groups.map((item) => (
      item.id === groupId ? { ...item, memberIds: [...item.memberIds, addedNode.id] } : item
    ))

    // 11) 预算按合并后的整张画布算（UTF-8 字节 + 节点数），超限整批拒绝
    const budget = checkCanvasBudget({
      nodes: [...state.nodes, addedNode],
      edges: state.edges,
      groups: nextGroups,
      viewport: state.viewport,
    })
    if (!budget.ok) {
      return { ok: false, reason: 'budget', message: `未添加配音：${budget.reason}` }
    }

    // 12) 发布这份目录之前先算副作用（R7 的旧节点保护）：只要"新目录会改写、现在的不会"，
    //     这次加入就等于顺手改了旧内容，还会多出历史 —— 整批拒绝，让用户先刷新。
    const offenders = state.nodes.filter((node) => (
      !panelWouldRewrite(node, state.models ?? [], state.nodes, state.edges)
      && panelWouldRewrite(node, catalog, state.nodes, state.edges)
    ))
    if (offenders.length > 0) {
      const names = offenders.slice(0, 3).map((node) => node.data.title).join('、')
      return {
        ok: false,
        reason: 'catalog',
        message: `画布上已有 ${offenders.length} 个节点（${names}${offenders.length > 3 ? ' 等' : ''}）`
          + '的模型或音色会因这次模型目录更新被改动。为了不动已有内容，这次没有添加配音；'
          + '请先刷新画布，再重新添加。',
      }
    }

    // 13) 先发布刚复核过的目录（含空目录）并让更早发出的 loadModels 过期，
    //     这样新节点面板挂载时看到的就是"预填时用的那一份"。
    if (Array.isArray(validatedModels)) {
      modelsRequestSeq++
      set({ models: validatedModels, modelsLoaded: true, modelsFetchedAt: Date.now() })
    }

    // 14) 节点 + 成员关系在**同一个 edit** 里落地：一次撤销/重做一起还原/重放
    edit(() => set((prev) => ({
      dirty: true,
      nodes: [...prev.nodes, addedNode],
      groups: prev.groups.map((item) => (
        item.id === groupId ? { ...item, memberIds: [...item.memberIds, addedNode.id] } : item
      )),
    })))
    // 15) 清掉输入合并窗口：紧接着的台词/音色输入要另起一条历史
    lastCoalesced = null
    return { ok: true, nodeId: addedNode.id }
  },

  discardDraft: () => {
    const state = get()
    const identity = currentIdentity()
    if (identity && state.canvasId) removeDraft(identity, state.canvasId)
    set({ draftOffer: null, draftStatus: 'idle', draftError: '' })
  },

  markSaved: () => set({ dirty: false }),
  bumpReload: () => set((s) => ({ reloadToken: s.reloadToken + 1 })),
  loadModels: async () => {
    // 成功：替换目录 + 记时间 + 清错误；失败：记错误，**不置 modelsLoaded**。
    //
    // 这里刻意不把失败也算成"已加载"：`modelsLoaded` 是"目录可用"的信号，
    // 置 true 会让界面把"读不到"说成"没有模型"（§1.3 的原始 bug）。
    // 代价是失败后 `modelsLoaded` 一直为 false —— 各面板的 `if (!modelsLoaded) loadModels()`
    // 只挂在 mount 上（依赖里没有别的触发器），不会因此变成死循环；
    // 而 `refreshModelsIfStale` 对空目录一律判过期，30s 心跳仍会自动补拉一次。
    // 唯一新增的护栏：只让**最新一次**请求、且**同一会话**的响应落地。
    const seq = ++modelsRequestSeq
    const session = currentSession()
    // 同一账号重新登录（beginSession）时 session 字符串不变，必须靠世代才挡得住
    const epoch = sessionEpoch
    try {
      const list = await listModels()
      if (seq !== modelsRequestSeq || sessionEpoch !== epoch || currentSession() !== session) return
      set({ models: list, modelsLoaded: true, modelsFetchedAt: Date.now(), modelsError: '' })
    } catch (error) {
      if (seq !== modelsRequestSeq || sessionEpoch !== epoch || currentSession() !== session) return
      // 保留已有目录（可能是上一轮成功拉到的），只把"这次没读到"这件事记下来
      set({ modelsError: modelsErrorText(error) })
    }
  },

  refreshModelsIfStale: async (maxAgeMs = 15000) => {
    // 后台增删/停用模型 → 客户端目录自动同步（R90）。节点面板挂载、窗口重新
    // 聚焦都会问一次，但新鲜目录直接吃缓存：一屏节点逐个挂载不会打爆接口。
    // 空目录（还没拉过 / 刚被清空）一律算过期：没有缓存可吃。
    const s = get()
    if (s.models.length > 0 && Date.now() - s.modelsFetchedAt < maxAgeMs) return
    // in-flight 去重：多个面板同时挂载（Agent 批量建节点、撤销重做重挂）都
    // 发现目录过期时共用同一次请求；loadModels 的 seq 护栏只保证响应落地
    // 顺序，挡不住重复发请求。
    if (modelsRefreshInFlight) return modelsRefreshInFlight
    modelsRefreshInFlight = s
      .loadModels()
      .catch(() => {})
      .finally(() => {
        modelsRefreshInFlight = null
      })
    return modelsRefreshInFlight
  },

  retryModels: async () => {
    // 显式重试：用户点了「重试」，就必须真的发请求 —— 先把新鲜度门闸清零、
    // 把上一次的错误清掉，再走同一条 loadModels（不另写一份拉取逻辑）。
    set({ modelsError: '', modelsFetchedAt: 0 })
    await get().loadModels()
  },

  flushSave: async () => {
    if (!get().canvasId) return
    set({ saveStatus: 'saving' as SaveStatus })
    const outcome = await enqueueSave()
    const result = applySaveOutcome(outcome)
    // 生成前保存必须真的落地，否则会基于未保存的拓扑提交任务
    if (!result.ok) {
      if (outcome.error instanceof Error) throw outcome.error
      throw new Error(outcome.aborted ? '登录状态已改变，已取消这次保存' : '画布保存失败')
    }
  },

  save: async () => {
    if (!get().canvasId) return { ok: false as const }
    set({ saveStatus: 'saving' as SaveStatus })
    const outcome = await enqueueSave()
    return applySaveOutcome(outcome)
  },

  retrySave: async () => {
    const state = get()
    // 冲突必须人工选择保留哪一边，重试只会把远端悄悄盖掉
    if (state.saveStatus === 'conflict') return
    if (!state.canvasId) return
    clearSaveRetry()
    await get().save()
  },

  resolveConflict: async (action) => {
    const state = get()
    const canvasId = state.canvasId
    if (!canvasId || !state.conflict) return

    // 与保存快照一样绑定会话：await 期间换账号/换服务器/重新登录，这次处理整体作废。
    // 否则延迟回来的 GET 会把别处的服务器内容载入当前画布，甚至用新凭据把旧内容 PUT 上去。
    const session = currentSession()
    const epoch = sessionEpoch
    const stillMine = () =>
      currentSession() === session
      && sessionEpoch === epoch
      && useCanvasStore.getState().canvasId === canvasId

    // 两个分支都先把本地内容落到内存快照与本机草稿，供"下载/恢复本地备份"
    const backup = buildDraft(state.version)
    set({ conflictBackup: backup ?? state.conflictBackup })
    get().writeDraftNow()

    let fresh: CanvasState
    try {
      fresh = await getCanvas(canvasId)
    } catch (error) {
      if (!stillMine()) return
      // 取不到服务器版本时保留冲突状态：两个选择都还在，用户可以再点一次
      set({
        saveStatus: 'conflict' as SaveStatus,
        saveError: `暂时取不到服务器版本：${messageOf(error)}`,
        saveAttempts: 0,
      })
      return
    }
    // 期间切了画布 / 换了会话：旧响应绝不能写进当前画布
    if (!stillMine()) return

    set({ conflict: null, conflictResolution: action })
    if (action === 'use-server') {
      // 载入服务器版本：本地内容已经在本机草稿 + conflictBackup 里留好了
      get().loadFromServer(fresh)
      return
    }

    // 以本地为准：用服务器最新版本号把本地快照写回去，只覆盖用户明确要求覆盖的结果
    lastVersion.set(versionKey(session, canvasId), fresh.version)
    set({ version: fresh.version, saveStatus: 'dirty' as SaveStatus, saveError: '', saveAttempts: 0 })
    if (!stillMine()) return
    // 覆盖写也是一次真实保存：先进入保存中，界面才不会在 PUT 还没回来时声称成功
    set({ saveStatus: 'saving' as SaveStatus })
    const outcome = await enqueueSave()
    applySaveOutcome(outcome)
  },
}))
