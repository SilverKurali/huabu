/**
 * 画布类 op 的前端执行器。
 *
 * 为什么在前端执行：画布状态（节点、连线、选中、未落库的本地编辑）都在前端 store 里，
 * 服务端拿到的 `nodes` 只是提示词用的瘦身快照。让服务端"读画布"就等于让它读一份过期
 * 副本，所以读/写都在这里做，执行结果再回灌给模型。
 *
 * 三条防上下文爆炸规则（照抄 Toonflow 的思路）：
 * 1. `get_canvas` 只给概览，看内容必须按范围调 `find_nodes` / `get_nodes` / `get_edges`；
 * 2. 已知 ID 直接读目标，不要全量列举；
 * 3. 分批处理只保留摘要与 cursor，不要把每页详情堆回上下文。
 *
 * 所有写操作都走 store 既有动作：`deleteNodes` / `renameNode` / `selectNodes` /
 * `onNodesChange` —— 它们内部各自 `edit()`，因此**一次写 op = 一条撤销记录**。
 */

import { useCanvasStore } from '@/store/canvas'

import { clip, type CanvasView, type ToolResult } from './types'

/** 单页节点数上限（与后端校验一致，这里再夹一次） */
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 30

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function clampLimit(value: unknown): number {
  const n = asNumber(value)
  if (n === undefined) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(n)))
}

/** cursor 就是下一页的偏移量（数字字符串），不透明但可被模型原样回传 */
function parseCursor(value: unknown): number {
  const raw = asString(value)
  if (!raw) return 0
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function nextCursor(offset: number, total: number): string | undefined {
  return offset < total ? String(offset) : undefined
}

/** 正在生成/排队的节点：不允许被 Agent 删掉（与 store 的 isBusy 判据一致） */
function looksBusy(status: string, taskId: string | undefined): boolean {
  return Boolean(taskId) || status === 'queued' || status === 'running'
}

/** 从 store 现取一份只读视图：保证读到的是"此刻"的画布，而不是上一轮的快照 */
export function readCanvasView(): CanvasView {
  const state = useCanvasStore.getState()
  return {
    nodes: state.nodes.map((node) => ({
      id: node.id,
      kind: node.data.kind,
      title: node.data.title,
      prompt: node.data.prompt,
      modelId: node.data.modelId,
      status: node.data.status,
      assetId: node.data.assetId,
      taskId: node.data.taskId,
      selected: Boolean(node.selected),
      x: node.position.x,
      y: node.position.y,
      data: { ...node.data } as Record<string, unknown>,
    })),
    edges: state.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
  }
}

function brief(node: CanvasView['nodes'][number]): string {
  const prompt = node.prompt ? `｜提示词：${node.prompt.slice(0, 40)}` : ''
  return `${node.id} [${node.kind}] ${node.title}${prompt}`
}

// ---------------------------------------------------------------- 只读 op

export function opGetCanvas(op: Record<string, unknown>): ToolResult {
  const view = readCanvasView()
  const include = asStringArray(op.include)
  const limit = clampLimit(op.limit)
  const offset = parseCursor(op.cursor)
  const byKind = new Map<string, number>()
  for (const node of view.nodes) byKind.set(node.kind, (byKind.get(node.kind) ?? 0) + 1)
  const kinds = [...byKind.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => `${kind}×${count}`)
    .join('、')
  const selected = view.nodes.filter((node) => node.selected)
  const page = view.nodes.slice(offset, offset + limit)
  const lines = [
    `概览：共 ${view.nodes.length} 个节点、${view.edges.length} 条连线，选中 ${selected.length} 个。`,
    kinds ? `类型分布：${kinds}。` : '画布是空的。',
    include.includes('node_types') ? '节点类型只有 text/image/video/audio/transcribe/edit/script/director/character。' : '',
    selected.length > 0 ? `选中的节点：${selected.map((n) => `${n.id}（${n.title}）`).join('、')}。` : '',
    // 规则 1：概览只给 id + 标题，要看内容得按范围再查
    page.length > 0
      ? `节点列表（第 ${offset + 1}–${offset + page.length} 个）：\n${page.map((n) => `- ${brief(n)}`).join('\n')}`
      : '',
  ].filter(Boolean)
  const cursor = nextCursor(offset + page.length, view.nodes.length)
  if (cursor) lines.push(`还有更多，用 get_canvas{cursor:"${cursor}"} 继续。`)
  return {
    tool: 'get_canvas',
    ok: true,
    summary: clip(lines.join('\n')),
    data: { total: view.nodes.length, edges: view.edges.length, selected: selected.length },
  }
}

export function opFindNodes(op: Record<string, unknown>): ToolResult {
  const view = readCanvasView()
  const query = (asString(op.query) ?? '').trim().toLowerCase()
  const types = asStringArray(op.types)
  const selectedOnly = asBool(op.selected_only) === true
  const limit = clampLimit(op.limit)
  const offset = parseCursor(op.cursor)
  const matched = view.nodes.filter((node) => {
    if (types.length > 0 && !types.includes(node.kind)) return false
    if (selectedOnly && !node.selected) return false
    if (!query) return true
    return (
      node.title.toLowerCase().includes(query) ||
      (node.prompt ?? '').toLowerCase().includes(query) ||
      node.id.toLowerCase().includes(query)
    )
  })
  const page = matched.slice(offset, offset + limit)
  const head = matched.length === 0
    ? '没有匹配的节点。'
    : `匹配 ${matched.length} 个节点（第 ${offset + 1}–${offset + page.length} 个）：`
  const cursor = nextCursor(offset + page.length, matched.length)
  return {
    tool: 'find_nodes',
    ok: true,
    summary: clip(
      [head, ...page.map((n) => `- ${brief(n)} @(${Math.round(n.x)},${Math.round(n.y)})`)].join('\n')
        + (cursor ? `\n还有更多，用 cursor:"${cursor}" 继续。` : ''),
    ),
    data: { total: matched.length },
  }
}

/** 按 path 逐层取值；取不到返回 undefined（不抛，模型给的路径经常是猜的） */
function walkPath(value: unknown, path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      const index = Number.parseInt(key, 10)
      if (!Number.isFinite(index)) return undefined
      current = current[index]
    } else {
      current = (current as Record<string, unknown>)[key]
    }
  }
  return current
}

/** 文本切片：长字符串按 text_offset/text_limit 分页，并标出还有多少没给 */
function sliceText(value: unknown, offset: number, limit: number): unknown {
  if (typeof value !== 'string') return value
  if (offset === 0 && value.length <= limit) return value
  const part = value.slice(offset, offset + limit)
  const rest = value.length - (offset + part.length)
  return rest > 0 ? `${part}…（还有 ${rest} 字符，用 text_offset=${offset + part.length} 继续）` : part
}

export function opGetNodes(op: Record<string, unknown>): ToolResult {
  const view = readCanvasView()
  const ids = asStringArray(op.node_ids).slice(0, 20)
  if (ids.length === 0) {
    return { tool: 'get_nodes', ok: false, summary: 'node_ids 不能为空' }
  }
  const fields = asStringArray(op.fields)
  const wanted = fields.length > 0 ? fields : ['label', 'type', 'position']
  const dataKeys = asStringArray(op.data_keys)
  const path = asStringArray(op.path)
  const valueOffset = Math.max(0, Math.trunc(asNumber(op.value_offset) ?? 0))
  const valueLimit = Math.min(100, Math.max(1, Math.trunc(asNumber(op.value_limit) ?? 30)))
  const textOffset = Math.max(0, Math.trunc(asNumber(op.text_offset) ?? 0))
  const textLimit = Math.min(4000, Math.max(1, Math.trunc(asNumber(op.text_limit) ?? 1000)))

  const blocks: string[] = []
  const missing: string[] = []
  for (const id of ids) {
    const node = view.nodes.find((n) => n.id === id)
    if (!node) {
      missing.push(id)
      continue
    }
    const upstream = view.edges.filter((e) => e.target === id).map((e) => e.source)
    const downstream = view.edges.filter((e) => e.source === id).map((e) => e.target)
    const projected: Record<string, unknown> = {}
    for (const field of wanted) {
      if (field === 'label') projected.label = node.title
      else if (field === 'type') projected.type = node.kind
      else if (field === 'position') projected.position = { x: Math.round(node.x), y: Math.round(node.y) }
      else if (field === 'ports') projected.ports = { in: upstream, out: downstream }
      else if (field === 'data') {
        const entries = Object.entries(node.data)
        const kept = dataKeys.length > 0 ? entries.filter(([k]) => dataKeys.includes(k)) : entries
        projected.data = Object.fromEntries(
          kept.filter(([, v]) => v !== undefined && v !== null && v !== ''),
        )
      } else if (field === 'outputs') {
        projected.outputs = {
          status: node.status,
          asset_id: node.assetId,
          task_id: node.taskId,
          model_id: node.modelId,
        }
      }
    }
    // path 优先：它比 fields 更精确（例如 path=["data","prompt"]）
    const payload = path.length > 0 ? walkPath(projected, path) : projected
    let value = payload
    if (Array.isArray(value)) {
      value = { items: value.slice(valueOffset, valueOffset + valueLimit), total: value.length }
    }
    if (value !== null && typeof value === 'object') {
      // 逐字段做文本分页，避免一个超长提示词把整条结果吃满
      const sliced: Record<string, unknown> = {}
      for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        sliced[key] = sliceText(raw, textOffset, textLimit)
      }
      value = sliced
    } else {
      value = sliceText(value, textOffset, textLimit)
    }
    blocks.push(`- ${id}:\n${JSON.stringify(value, null, 1)}`)
  }
  if (blocks.length === 0) {
    return {
      tool: 'get_nodes',
      ok: false,
      summary: `这些节点不存在：${missing.join('、')}（先用 find_nodes 查真实 id）`,
    }
  }
  const tail = missing.length > 0 ? `\n不存在的节点：${missing.join('、')}` : ''
  return {
    tool: 'get_nodes',
    ok: true,
    summary: clip(`节点详情（${blocks.length} 个）：\n${blocks.join('\n')}${tail}`),
    data: { found: blocks.length, missing },
  }
}

export function opGetEdges(op: Record<string, unknown>): ToolResult {
  const view = readCanvasView()
  const ids = new Set(asStringArray(op.node_ids))
  const direction = asString(op.direction) ?? 'both'
  const limit = Math.min(200, Math.max(1, Math.trunc(asNumber(op.limit) ?? 100)))
  const offset = parseCursor(op.cursor)
  const matched = view.edges.filter((edge) => {
    if (ids.size === 0) return true
    const incoming = ids.has(edge.target)
    const outgoing = ids.has(edge.source)
    if (direction === 'incoming') return incoming
    if (direction === 'outgoing') return outgoing
    return incoming || outgoing
  })
  const page = matched.slice(offset, offset + limit)
  const cursor = nextCursor(offset + page.length, matched.length)
  const head = matched.length === 0 ? '没有匹配的连线。' : `连线 ${matched.length} 条（第 ${offset + 1}–${offset + page.length} 条）：`
  return {
    tool: 'get_edges',
    ok: true,
    summary: clip(
      [head, ...page.map((e) => `- ${e.source} → ${e.target}（edge ${e.id}）`)].join('\n')
        + (cursor ? `\n还有更多，用 cursor:"${cursor}" 继续。` : ''),
    ),
    data: { total: matched.length },
  }
}

/** 每个节点"能对它做什么"：写 op 的可用性按当前状态算，别让模型去试错 */
export function opGetNodeTools(op: Record<string, unknown>): ToolResult {
  const view = readCanvasView()
  const ids = asStringArray(op.node_ids).slice(0, 20)
  if (ids.length === 0) return { tool: 'get_node_tools', ok: false, summary: 'node_ids 不能为空' }
  const lines: string[] = []
  for (const id of ids) {
    const node = view.nodes.find((n) => n.id === id)
    if (!node) {
      lines.push(`- ${id}：不存在`)
      continue
    }
    const tools = ['get_nodes', 'move_nodes', 'rename_nodes', 'select_nodes']
    const downstream = view.edges.filter((e) => e.source === id)
    const busy = looksBusy(node.status, node.taskId)
    if (busy) {
      tools.push('（正在运行，不能删除/改提示词）')
    } else {
      if (downstream.length === 0) tools.push('delete_nodes')
      else tools.push(`delete_nodes（被拒：有 ${downstream.length} 条下游连线）`)
      if (node.kind !== 'transcribe' && node.kind !== 'director') tools.push('set_prompt')
      tools.push('set_model', 'run')
    }
    lines.push(`- ${id}（${node.kind}｜${node.title}）：${tools.join('、')}`)
  }
  return {
    tool: 'get_node_tools',
    ok: true,
    summary: clip(`节点可用操作：\n${lines.join('\n')}`),
    data: { count: lines.length },
  }
}

// ---------------------------------------------------------------- 写 op

/** 批量移动：beginDrag/endDrag 包住整批位置改动，N 个节点只留一条撤销记录 */
export function opMoveNodes(op: Record<string, unknown>): ToolResult {
  const raw = op.moves
  if (!Array.isArray(raw)) return { tool: 'move_nodes', ok: false, summary: 'moves 必须是数组' }
  const store = useCanvasStore.getState()
  const existing = new Set(store.nodes.map((node) => node.id))
  const moves: { id: string; x: number; y: number }[] = []
  const skipped: string[] = []
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asString(record.id)
    const x = asNumber(record.x)
    const y = asNumber(record.y)
    if (!id || x === undefined || y === undefined || !existing.has(id)) {
      skipped.push(id ?? '?')
      continue
    }
    moves.push({ id, x, y })
  }
  if (moves.length === 0) {
    return { tool: 'move_nodes', ok: false, summary: `没有可移动的节点（不存在：${skipped.join('、') || '无'}）` }
  }
  // 一次拖动 = 一条历史：中间逐帧改位置不入栈
  store.beginDrag()
  store.onNodesChange(
    moves.map((move) => ({
      type: 'position' as const,
      id: move.id,
      position: { x: move.x, y: move.y },
      dragging: false,
    })),
  )
  store.endDrag()
  return {
    tool: 'move_nodes',
    ok: true,
    summary: `已移动 ${moves.length} 个节点：${moves.map((m) => `${m.id}→(${Math.round(m.x)},${Math.round(m.y)})`).join('、')}`
      + (skipped.length > 0 ? `；跳过不存在的：${skipped.join('、')}` : ''),
    data: { moved: moves.length, skipped },
  }
}

export function opRenameNodes(op: Record<string, unknown>): ToolResult {
  const raw = op.renames
  if (!Array.isArray(raw)) return { tool: 'rename_nodes', ok: false, summary: 'renames 必须是数组' }
  const store = useCanvasStore.getState()
  const existing = new Set(store.nodes.map((node) => node.id))
  const done: string[] = []
  const skipped: string[] = []
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asString(record.id)
    const title = asString(record.title)?.trim()
    if (!id || !title || !existing.has(id)) {
      skipped.push(id ?? '?')
      continue
    }
    store.renameNode(id, title)
    done.push(`${id}→${title}`)
  }
  if (done.length === 0) {
    return { tool: 'rename_nodes', ok: false, summary: `没有改名成功（不存在或标题为空：${skipped.join('、') || '无'}）` }
  }
  return {
    tool: 'rename_nodes',
    ok: true,
    summary: `已改名 ${done.length} 个：${done.join('、')}`
      + (skipped.length > 0 ? `；跳过：${skipped.join('、')}` : ''),
    data: { renamed: done.length },
  }
}

/**
 * 删除节点：三道闸门（照 lead 的要求）。
 *
 * 1. 单轮 ≤10（服务端已校验，这里再夹一次）；
 * 2. 正在运行/排队的节点不删（store 也会拦，这里提前给出原因）；
 * 3. **有下游连线的节点不删** —— 直接删会把下游节点的输入抽走，等于悄悄改了别人的流程；
 *    让模型先说明为什么该删，再让用户自己删。
 *
 * 真正的删除走 store.deleteNodes：一次原子改动（节点 + 关联边 + 分组成员）→ 一条撤销记录。
 */
export function opDeleteNodes(op: Record<string, unknown>): ToolResult {
  const ids = asStringArray(op.ids).slice(0, 10)
  if (ids.length === 0) return { tool: 'delete_nodes', ok: false, summary: 'ids 不能为空' }
  const store = useCanvasStore.getState()
  const byId = new Map(store.nodes.map((node) => [node.id, node]))
  const blocked: string[] = []
  const allowed: string[] = []
  for (const id of ids) {
    const node = byId.get(id)
    if (!node) {
      blocked.push(`${id}（不存在）`)
      continue
    }
    if (looksBusy(node.data.status, node.data.taskId)) {
      blocked.push(`${id}（正在运行）`)
      continue
    }
    const downstream = store.edges.filter((edge) => edge.source === id)
    if (downstream.length > 0) {
      blocked.push(`${id}（有 ${downstream.length} 条下游连线，先断线再删）`)
      continue
    }
    allowed.push(id)
  }
  let deleted = 0
  if (allowed.length > 0) {
    const result = store.deleteNodes(allowed)
    deleted = result.deleted
    for (const title of result.blocked) blocked.push(`${title}（正在运行）`)
  }
  const summary = [
    deleted > 0 ? `已删除 ${deleted} 个节点（可撤销）` : '没有删除任何节点',
    blocked.length > 0 ? `拒绝：${blocked.join('、')}` : '',
  ].filter(Boolean).join('；')
  return {
    tool: 'delete_nodes',
    ok: deleted > 0,
    summary,
    data: { deleted, blocked },
  }
}

/**
 * 删除连线：如果这条边是目标节点**唯一**的输入边，拒绝删除。
 * 理由与删节点同理 —— 删掉唯一输入等于把下游节点变成"没素材可跑"。
 */
export function opDeleteEdges(op: Record<string, unknown>): ToolResult {
  const ids = asStringArray(op.edge_ids).slice(0, 10)
  if (ids.length === 0) return { tool: 'delete_edges', ok: false, summary: 'edge_ids 不能为空' }
  const store = useCanvasStore.getState()
  const blocked: string[] = []
  const allowed: string[] = []
  for (const id of ids) {
    const edge = store.edges.find((item) => item.id === id)
    if (!edge) {
      blocked.push(`${id}（不存在）`)
      continue
    }
    const siblings = store.edges.filter((item) => item.target === edge.target && item.id !== id)
    if (siblings.length === 0) {
      blocked.push(`${id}（是 ${edge.target} 唯一的输入边，断了它就跑不起来）`)
      continue
    }
    allowed.push(id)
  }
  for (const id of allowed) store.deleteEdge(id)
  const summary = [
    allowed.length > 0 ? `已断开 ${allowed.length} 条连线（可撤销）` : '没有断开任何连线',
    blocked.length > 0 ? `拒绝：${blocked.join('、')}` : '',
  ].filter(Boolean).join('；')
  return {
    tool: 'delete_edges',
    ok: allowed.length > 0,
    summary,
    data: { deleted: allowed.length, blocked },
  }
}

export function opSelectNodes(op: Record<string, unknown>): ToolResult {
  const ids = asStringArray(op.ids).slice(0, 50)
  const store = useCanvasStore.getState()
  const existing = ids.filter((id) => store.nodes.some((node) => node.id === id))
  store.selectNodes(existing)
  return {
    tool: 'select_nodes',
    ok: true,
    summary: existing.length > 0
      ? `已选中 ${existing.length} 个节点：${existing.join('、')}`
      : '已清空选中',
    data: { selected: existing.length },
  }
}

/** 画布类 op 的统一入口；不认识的返回 null，由上层决定怎么处理 */
export function executeCanvasOp(op: Record<string, unknown>): ToolResult | null {
  switch (op.op) {
    case 'get_canvas':
      return opGetCanvas(op)
    case 'find_nodes':
      return opFindNodes(op)
    case 'get_nodes':
      return opGetNodes(op)
    case 'get_edges':
      return opGetEdges(op)
    case 'get_node_tools':
      return opGetNodeTools(op)
    case 'move_nodes':
      return opMoveNodes(op)
    case 'rename_nodes':
      return opRenameNodes(op)
    case 'delete_nodes':
      return opDeleteNodes(op)
    case 'delete_edges':
      return opDeleteEdges(op)
    case 'select_nodes':
      return opSelectNodes(op)
    default:
      return null
  }
}

/** 画布类 op 名单（AgentPanel 用它区分"新 op"与原有 5 个 op） */
export const CANVAS_OP_NAMES = [
  'get_canvas',
  'find_nodes',
  'get_nodes',
  'get_edges',
  'get_node_tools',
  'move_nodes',
  'rename_nodes',
  'delete_nodes',
  'delete_edges',
  'select_nodes',
] as const
