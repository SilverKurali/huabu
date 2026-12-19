import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto } from '@/api/client'
import { resultDataFromDto, resultVersionsToDto } from '@/api/client'

import { parseStudios, type StudioSceneState } from './studioScenes'

/**
 * 画布图的编解码层。
 *
 * 同一套规则要被三个入口复用：复制/粘贴、流程文件（huabu.canvas/1）导入、
 * 本机备份（huabu.draft/1）恢复。所以这里必须是纯函数：不读 localStorage、
 * 不发请求、不碰 React —— 只有这样才能在 store、对话框、测试里用同一套语义。
 */
export interface GraphDraft {
  nodes: CanvasNodeDto[]
  edges: CanvasEdgeDto[]
  groups: CanvasGroupDto[]
  /**
   * 画布级 3D 场景（跟着画布走，不跟着节点走）。
   *
   * 它没有自己的节点：导演台是一个 studio，场景是整块画布的状态。
   * 缺省（`undefined`）表示这份图没有场景；显式 `null` 表示写入方清空过。
   */
  studios?: StudioSceneState
}

/**
 * 数量与长度上限。
 *
 * 来历：导入的是用户从别处拿来的文件，可能是手改过的、被截断的、甚至故意做的。
 * 没有上限时，一个 20 万节点的 JSON 会在 React Flow 里把主线程钉死 ——
 * 界面看起来像是崩溃了，而用户只知道"导入一下画布就卡住了"。
 * 上限取的是远超正常创作规模、又能保证渲染不死的值。
 */
export const GRAPH_LIMITS: {
  maxNodes: number
  maxEdges: number
  maxGroups: number
  maxStringLength: number
} = {
  maxNodes: 500,
  maxEdges: 2000,
  maxGroups: 200,
  /** id / title / prompt / name 等单字段上限：正常文案远小于这个长度 */
  maxStringLength: 2000,
}

/** 画布支持的节点类型。与 @huabu/shared 的 NodeKind 保持一致，运行时用它判定类型合法性。 */
/**
 * 可编辑参数白名单。
 *
 * 其它键（api_key / token / provider / task_id / billing / status ……）一律不落库：
 * 流程文件不是凭据载体，也不该把执行态伪装成内容带进画布。
 */
export const EDITABLE_PARAMS: readonly string[] = [
  'prompt', 'model_id', 'voice', 'ref_asset_ids', 'result_versions', 'selected_asset_id',
]
/** 与后端 GenerateIn.prompt 的上限一致，长提示词不能被通用字符串上限误拒 */
export const PARAM_PROMPT_MAX = 4000
/** 与后端参考素材上限一致 */
export const PARAM_REFS_MAX = 3
export const PARAM_ID_MAX = 200

export const NODE_KINDS: readonly string[] = [
  'image',
  'video',
  'audio',
  'text',
  'transcribe',
  'edit',
  'script',
  'director',
  'character',
]

export interface GraphIssue {
  path: string
  message: string
}

export type GraphValidation =
  | { ok: true; graph: GraphDraft }
  | { ok: false; issues: GraphIssue[] }

/** 一次最多报告多少条问题。畸形文件可能每一行都坏，报几万条没有意义还会撑爆界面。 */
const MAX_ISSUES = 100

interface IssueSink {
  add(path: string, message: string): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isText = (value: unknown): value is string => typeof value === 'string'

/** 把 unknown 收窄成数组；不是数组就返回 null，调用方自己决定怎么报错 */
const asArray = (value: unknown): unknown[] | null =>
  Array.isArray(value) ? (value as unknown[]) : null

function makeSink(): IssueSink & { issues: GraphIssue[] } {
  const issues: GraphIssue[] = []
  const add = (path: string, message: string) => {
    if (issues.length > MAX_ISSUES) return
    if (issues.length === MAX_ISSUES) {
      issues.push({ path: '$', message: `问题过多，仅报告前 ${MAX_ISSUES} 条` })
      return
    }
    issues.push({ path, message })
  }
  return { issues, add }
}

/** 读必填文本字段；返回 ok + 值，避免调用方依赖类型收窄。 */
function readText(
  value: unknown, path: string, maxLength: number, sink: IssueSink,
): { ok: boolean; value: string } {
  if (!isText(value)) {
    sink.add(path, '必须是非空字符串')
    return { ok: false, value: '' }
  }
  if (!value.trim()) {
    sink.add(path, '不能为空字符串')
    return { ok: false, value: '' }
  }
  if (value.length > maxLength) {
    sink.add(path, `长度超过上限（最多 ${maxLength} 个字符）`)
    return { ok: false, value: '' }
  }
  return { ok: true, value }
}

/** 读必填数值字段；NaN / Infinity 一律当作坏数据，它们进画布会让节点直接消失。 */
function readNumber(
  value: unknown, path: string, sink: IssueSink,
): { ok: boolean; value: number } {
  if (isFiniteNumber(value)) return { ok: true, value }
  sink.add(path, value === undefined ? '缺少数值字段' : '必须是有限数值（不能是 NaN 或 Infinity）')
  return { ok: false, value: 0 }
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/**
 * 参数校验：白名单 + 类型 + 上限，返回只含白名单键的新对象。
 *
 * 缺省或 null 视为空参数（老文件常见），但"存在却不是对象"属于结构错误，
 * 必须整份拒绝 —— 否则一个字符串 params 会被静默当成空参数，用户以为导进来了。
 */
function readParams(raw: unknown, path: string, sink: IssueSink): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (!isRecord(raw)) {
    sink.add(path, '参数必须是对象')
    return {}
  }
  const params: Record<string, unknown> = {}

  if (raw.prompt !== undefined && raw.prompt !== null) {
    if (!isText(raw.prompt)) sink.add(`${path}.prompt`, '提示词必须是字符串')
    else if (raw.prompt.length > PARAM_PROMPT_MAX) {
      sink.add(`${path}.prompt`, `提示词过长（上限 ${PARAM_PROMPT_MAX} 字）`)
    } else params.prompt = raw.prompt
  }

  for (const key of ['model_id', 'voice'] as const) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (!isText(value) || !value.trim()) {
      sink.add(`${path}.${key}`, key === 'model_id' ? '模型 id 必须是非空字符串' : '音色必须是非空字符串')
    } else if (value.length > PARAM_ID_MAX) {
      sink.add(`${path}.${key}`, `取值过长（上限 ${PARAM_ID_MAX} 字）`)
    } else params[key] = value
  }

  if (raw.ref_asset_ids !== undefined && raw.ref_asset_ids !== null) {
    if (!Array.isArray(raw.ref_asset_ids)) {
      sink.add(`${path}.ref_asset_ids`, '参考素材必须是数组')
    } else if (raw.ref_asset_ids.length > PARAM_REFS_MAX) {
      sink.add(`${path}.ref_asset_ids`, `参考素材最多 ${PARAM_REFS_MAX} 个`)
    } else {
      const refs: string[] = []
      let bad = false
      for (const ref of raw.ref_asset_ids) {
        if (!isText(ref) || !ref.trim() || ref.length > PARAM_ID_MAX) { bad = true; break }
        refs.push(ref)
      }
      if (bad) sink.add(`${path}.ref_asset_ids`, '参考素材必须是非空字符串 id')
      else if (refs.length > 0) params.ref_asset_ids = refs
    }
  }

  if (raw.result_versions !== undefined || raw.selected_asset_id !== undefined) {
    const result = resultDataFromDto({
      asset_id: null,
      result_versions: raw.result_versions as CanvasNodeDto['result_versions'],
      selected_asset_id: raw.selected_asset_id as string | null | undefined,
    })
    params.result_versions = resultVersionsToDto(result.resultVersions)
    params.selected_asset_id = result.assetId ?? null
  }

  return params
}

/**
 * 结构 + 数值校验，并做"执行态剥离"。
 *
 * 为什么要剥离执行态（task_id / billing / status）：
 * - task_id 指向的是**服务端上一次**生成任务。复制出来的节点如果带着它，
 *   界面会去轮询一个不属于这张画布的任务，轻则一直转圈，重则把别人的结果画上来。
 * - billing 是服务端只读的结算摘要，属于旧任务；跟着节点跑到新画布上就是假账。
 * - status 反映的是运行状态，导入的节点还没跑过，只能是 idle。
 * 反过来 asset_id / title / params / 坐标是**内容**，必须原样保留，否则粘贴出来就是空壳。
 *
 * 为什么任一 issue 就整份拒绝、不返回部分结果：
 * 半个画布比没有画布更危险 —— 用户会以为导入成功，然后在残缺的拓扑上继续生成，
 * 产出和预期对不上，还找不到是哪一步丢的。宁可让用户看到"哪里坏了、去改文件"。
 */
export function validateGraph(
  raw: unknown,
  options?: { limits?: Partial<typeof GRAPH_LIMITS>; allowedKinds?: readonly string[] },
): GraphValidation {
  if (!isRecord(raw)) {
    return { ok: false, issues: [{ path: '$', message: '画布数据顶层必须是对象' }] }
  }

  const maxString = clampLimit(options?.limits?.maxStringLength, GRAPH_LIMITS.maxStringLength)
  const maxNodes = clampLimit(options?.limits?.maxNodes, GRAPH_LIMITS.maxNodes)
  const maxEdges = clampLimit(options?.limits?.maxEdges, GRAPH_LIMITS.maxEdges)
  const maxGroups = clampLimit(options?.limits?.maxGroups, GRAPH_LIMITS.maxGroups)
  const allowed = new Set<string>(options?.allowedKinds ?? NODE_KINDS)

  const sink = makeSink()

  // ---- 顶层结构：一次把能看见的形状问题全报出来 ----
  const nodesIn = asArray(raw.nodes)
  const edgesIn = asArray(raw.edges)
  // groups 是后加的字段：老文件没有它，缺省视为空数组而不是报错
  const groupsIn = raw.groups === undefined ? [] : asArray(raw.groups)
  if (!nodesIn) sink.add('nodes', '节点列表必须是数组')
  if (!edgesIn) sink.add('edges', '连线列表必须是数组')
  if (!groupsIn) sink.add('groups', '分组列表必须是数组')
  if (!nodesIn || !edgesIn || !groupsIn) return { ok: false, issues: sink.issues }

  if (nodesIn.length > maxNodes) sink.add('nodes', `节点数量超过上限（最多 ${maxNodes} 个）`)
  if (edgesIn.length > maxEdges) sink.add('edges', `连线数量超过上限（最多 ${maxEdges} 条）`)
  if (groupsIn.length > maxGroups) sink.add('groups', `分组数量超过上限（最多 ${maxGroups} 个）`)
  if (sink.issues.length > 0) return { ok: false, issues: sink.issues }

  // ---- 节点 ----
  const nodes: CanvasNodeDto[] = []
  const nodeIds = new Set<string>()
  nodesIn.forEach((item, index) => {
    const path = `nodes[${index}]`
    if (!isRecord(item)) {
      sink.add(path, '节点必须是对象')
      return
    }
    const id = readText(item.id, `${path}.id`, maxString, sink)
    const kind = readText(item.kind, `${path}.kind`, maxString, sink)
    const title = readText(item.title, `${path}.title`, maxString, sink)
    const x = readNumber(item.x, `${path}.x`, sink)
    const y = readNumber(item.y, `${path}.y`, sink)

    let kindAllowed = false
    if (kind.ok) {
      kindAllowed = allowed.has(kind.value)
      if (!kindAllowed) {
        sink.add(`${path}.kind`, `节点类型不在允许范围内（允许：${[...allowed].join('、')}）`)
      }
    }

    let idUnique = false
    if (id.ok) {
      if (nodeIds.has(id.value)) sink.add(`${path}.id`, `节点 id 重复（${id.value}）`)
      else {
        nodeIds.add(id.value)
        idUnique = true
      }
    }

    if (!(idUnique && kindAllowed && title.ok && x.ok && y.ok)) return

    // status 不校验：它在任何取值下都被强制改写成 idle，报错只会制造噪音
    const assetId = isText(item.asset_id) && item.asset_id.length <= maxString ? item.asset_id : null
    // params：只收白名单键，且逐项校验类型与长度。任意对象不再被原样带进画布。
    const params = readParams(item.params, `nodes[${index}].params`, sink)
    const result = resultDataFromDto({
      asset_id: assetId,
      params,
      result_versions: item.result_versions as CanvasNodeDto['result_versions'],
      selected_asset_id: item.selected_asset_id as string | null | undefined,
    })
    if (result.resultVersions || item.result_versions !== undefined || item.selected_asset_id !== undefined) {
      params.result_versions = resultVersionsToDto(result.resultVersions)
      params.selected_asset_id = result.assetId ?? null
    }
    nodes.push({
      id: id.value,
      kind: kind.value,
      title: title.value,
      x: x.value,
      y: y.value,
      status: 'idle',
      params,
      asset_id: result.assetId ?? null,
    })
  })

  // 分层短路：节点层坏了就先修节点层。否则"节点没通过 → 所有边都报悬空"，
  // 真正的病因会被上百条噪音淹没。
  if (sink.issues.length > 0) return { ok: false, issues: sink.issues }

  // ---- 边 ----
  const edges: CanvasEdgeDto[] = []
  const edgeIds = new Set<string>()
  edgesIn.forEach((item, index) => {
    const path = `edges[${index}]`
    if (!isRecord(item)) {
      sink.add(path, '连线必须是对象')
      return
    }
    const id = readText(item.id, `${path}.id`, maxString, sink)
    const source = readText(item.source, `${path}.source`, maxString, sink)
    const target = readText(item.target, `${path}.target`, maxString, sink)

    let idUnique = false
    if (id.ok) {
      if (edgeIds.has(id.value)) sink.add(`${path}.id`, `连线 id 重复（${id.value}）`)
      else {
        edgeIds.add(id.value)
        idUnique = true
      }
    }

    // 端点不存在的边进画布只会变成一条点不到的幽灵线，直接判死
    if (source.ok && !nodeIds.has(source.value)) sink.add(`${path}.source`, '连线起点不是已存在的节点')
    if (target.ok && !nodeIds.has(target.value)) sink.add(`${path}.target`, '连线终点不是已存在的节点')

    // 自连边在这里刻意不单独报错：它本身就是一个环，交给下面的环检测统一拒绝，
    // 这样用户看到的是"存在环"这种能直接指导修复的结论，而不是零散的"第 n 条边自连"。
    if (!(idUnique && source.ok && target.ok)) return
    edges.push({ id: id.value, source: source.value, target: target.value })
  })

  if (sink.issues.length > 0) return { ok: false, issues: sink.issues }

  // 环：画布是 DAG，环意味着永远排不出执行顺序，整份拒绝而不是帮用户剪边
  if (hasCycle(edges)) {
    return {
      ok: false,
      issues: [{ path: 'edges', message: '连线成环（含自连）：导入后流程无法执行，整份拒绝' }],
    }
  }

  // ---- 分组 ----
  const groups: CanvasGroupDto[] = []
  const groupIds = new Set<string>()
  groupsIn.forEach((item, index) => {
    const path = `groups[${index}]`
    if (!isRecord(item)) {
      sink.add(path, '分组必须是对象')
      return
    }
    const id = readText(item.id, `${path}.id`, maxString, sink)
    const name = readText(item.name, `${path}.name`, maxString, sink)
    const x = readNumber(item.x, `${path}.x`, sink)
    const y = readNumber(item.y, `${path}.y`, sink)
    const w = readNumber(item.w, `${path}.w`, sink)
    const h = readNumber(item.h, `${path}.h`, sink)

    const sizeOk = w.ok && h.ok && w.value > 0 && h.value > 0
    if (w.ok && w.value <= 0) sink.add(`${path}.w`, '分组宽度必须大于 0')
    if (h.ok && h.value <= 0) sink.add(`${path}.h`, '分组高度必须大于 0')

    let idUnique = false
    if (id.ok) {
      if (groupIds.has(id.value)) sink.add(`${path}.id`, `分组 id 重复（${id.value}）`)
      else {
        groupIds.add(id.value)
        idUnique = true
      }
    }

    // 未知成员不报错：分组是"描述性"数据，成员节点丢了就少框一个，
    // 不值得为它拒掉用户整份文件；先记录下来，再决定分组本身要不要留。
    const members: string[] = []
    const rawMembers: unknown[] = Array.isArray(item.member_ids) ? item.member_ids : []
    for (const member of rawMembers) {
      if (!isText(member) || !nodeIds.has(member) || members.includes(member)) continue
      members.push(member)
    }

    if (!(idUnique && name.ok && x.ok && y.ok && sizeOk)) return
    // 清洗后一个成员都不剩的分组是空壳：留着会显示一个框住空气的框
    if (members.length === 0) return

    groups.push({
      id: id.value,
      name: name.value,
      x: x.value,
      y: y.value,
      w: w.value,
      h: h.value,
      member_ids: members,
    })
  })

  if (sink.issues.length > 0) return { ok: false, issues: sink.issues }

  // ---- 画布级场景 ----
  // 场景格式高于本机时**整份拒绝**：导入是"接手别人的画布"，读不懂还把节点导进来，
  // 等于让用户在一份本机无法如实保存的画布上继续干活（保存要么丢场景、要么被拒绝）。
  // 这与"未知顶层字段静默过滤"是两回事：节点字段丢了顶多少一个提示，
  // 场景丢了是十分钟的摆位没了。
  const studioRead = parseStudios(raw.studios)
  if (studioRead.blocked) {
    sink.add('studios', studioRead.blocked)
    return { ok: false, issues: sink.issues }
  }
  const hasScenes = Object.keys(studioRead.scenes).length > 0
  return {
    ok: true,
    graph: hasScenes
      ? { nodes, edges, groups, studios: studioRead.scenes }
      : { nodes, edges, groups },
  }
}

/**
 * 有向边是否成环（自连也算环）。
 *
 * 用显式栈做迭代 DFS，而不是递归：导入上限是 2000 条边，
 * 一条长链的递归深度足以把栈打爆，那会变成"导入大文件就崩"的偶发问题。
 */
export function hasCycle(edges: { source: string; target: string }[]): boolean {
  const adjacency = new Map<string, string[]>()
  const vertices = new Set<string>()
  for (const edge of edges) {
    vertices.add(edge.source)
    vertices.add(edge.target)
    const out = adjacency.get(edge.source)
    if (out) out.push(edge.target)
    else adjacency.set(edge.source, [edge.target])
  }

  /** 0 = 未访问，1 = 在当前 DFS 栈上，2 = 已确认无环 */
  const state = new Map<string, 0 | 1 | 2>()
  for (const start of vertices) {
    if ((state.get(start) ?? 0) !== 0) continue
    state.set(start, 1)
    const stack: { id: string; next: number }[] = [{ id: start, next: 0 }]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const out = adjacency.get(top.id) ?? []
      if (top.next >= out.length) {
        state.set(top.id, 2)
        stack.pop()
        continue
      }
      const next = out[top.next]
      top.next += 1
      const nextState = state.get(next) ?? 0
      // 回到栈上的节点 = 有环；自连边在这里同样命中
      if (nextState === 1) return true
      if (nextState === 0) {
        state.set(next, 1)
        stack.push({ id: next, next: 0 })
      }
    }
  }
  return false
}

/**
 * 清理悬空边、空分组、未知分组成员（不改变节点）。
 *
 * 与 validateGraph 的分工：这里只处理"描述性残留"，不判死。
 * 悬空边画出来是一条没头没尾的线，空分组是一个框住空气的框，
 * 丢掉它们不损失任何可执行内容，所以只清理、不报错。
 * 节点原样返回（连对象引用都不换）：调用方常把它当作"节点没被动过"的保证。
 */
export function pruneGraph(graph: GraphDraft): GraphDraft {
  const nodeIds = new Set(graph.nodes.map((node) => node.id))

  const edges = graph.edges.filter(
    (edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target),
  )

  const groups: CanvasGroupDto[] = []
  for (const group of graph.groups) {
    const members: string[] = []
    for (const memberId of group.member_ids ?? []) {
      if (!nodeIds.has(memberId) || members.includes(memberId)) continue
      members.push(memberId)
    }
    if (members.length === 0) continue
    groups.push({ ...group, member_ids: members })
  }

  return { nodes: [...graph.nodes], edges, groups }
}

/**
 * 全量 id 重映射：节点/边/组 id 全部换新，边端点与分组成员同步换，坐标按 offset 平移。
 *
 * 为什么要换 id：粘贴/导入是把一张图并进已有画布，沿用旧 id 会直接和现有节点撞车
 * （React Flow 的节点 id 一撞，两个节点就会互相顶掉）。
 *
 * 为什么分组成员也要一起改：分组只存 member_ids，不跟着改就会留下
 * "框还在、成员全丢"的幽灵分组 —— 用户的分组意图就这么被悄悄删掉了。
 * 边端点同理，否则粘贴出来的连线全部悬空。
 *
 * newId 的约定：节点传它的节点类型（如 'image'），边传 'edge'，分组传 'group'，
 * 调用方可以据此拼前缀；不关心的话直接返回时间戳/自增 id 即可。
 */
export function remapGraph(
  graph: GraphDraft,
  options: { newId: (kind: string) => string; offset?: { x: number; y: number } },
): { graph: GraphDraft; idMap: Record<string, string> } {
  // 偏移可能是从拖拽事件里算出来的，带 NaN 时宁可不平移，也不能把 NaN 写进坐标
  const dx = isFiniteNumber(options.offset?.x) ? options.offset.x : 0
  const dy = isFiniteNumber(options.offset?.y) ? options.offset.y : 0

  const idMap: Record<string, string> = {}
  const used = new Set<string>()

  /** 写映射表时绕开原型链上的键名，避免 id 恰好叫 __proto__/constructor 时污染或丢失 */
  const put = (oldId: string, newId: string) => {
    if (oldId === '__proto__' || oldId === 'constructor' || oldId === 'prototype') return
    idMap[oldId] = newId
  }
  const lookup = (oldId: string): string | null => {
    if (oldId === '__proto__' || oldId === 'constructor' || oldId === 'prototype') return null
    return Object.prototype.hasOwnProperty.call(idMap, oldId) ? idMap[oldId] : null
  }

  /** 生成器偶尔撞号时兜底加后缀：宁可 id 丑一点，也不能让两个节点共用一个 id */
  const fresh = (kind: string): string => {
    const base = options.newId(kind)
    let candidate = base
    let suffix = 2
    while (used.has(candidate)) {
      candidate = `${base}#${suffix}`
      suffix += 1
    }
    used.add(candidate)
    return candidate
  }

  const nodes: CanvasNodeDto[] = graph.nodes.map((node) => {
    const id = fresh(node.kind)
    put(node.id, id)
    return { ...node, id, x: node.x + dx, y: node.y + dy }
  })

  const edges: CanvasEdgeDto[] = graph.edges.map((edge) => {
    const id = fresh('edge')
    put(edge.id, id)
    // 悬空端点在合法图里不存在；真遇到了就保留原值，交给 pruneGraph 去清
    return { id, source: lookup(edge.source) ?? edge.source, target: lookup(edge.target) ?? edge.target }
  })

  const groups: CanvasGroupDto[] = graph.groups.map((group) => {
    const id = fresh('group')
    put(group.id, id)
    const members: string[] = []
    for (const memberId of group.member_ids ?? []) {
      const mapped = lookup(memberId)
      if (mapped && !members.includes(mapped)) members.push(mapped)
    }
    return { ...group, id, x: group.x + dx, y: group.y + dy, member_ids: members }
  })

  return { graph: { nodes, edges, groups }, idMap }
}
