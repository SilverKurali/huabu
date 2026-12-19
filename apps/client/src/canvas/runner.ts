import type { Edge, Node } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'

/**
 * 拓扑排序：把画布上的节点按依赖关系排成可执行顺序。
 * 上游先跑完，下游才能拿到参考图。
 *
 * 有环时返回 null —— 画布上出现环说明用户连错了，不能盲目执行。
 */
export function topoOrder(nodes: CanvasNode[], edges: Edge[]): CanvasNode[] | null {
  const indeg = new Map<string, number>()
  const out = new Map<string, string[]>()

  for (const n of nodes) {
    indeg.set(n.id, 0)
    out.set(n.id, [])
  }
  for (const e of edges) {
    if (!indeg.has(e.target) || !indeg.has(e.source)) continue
    indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1)
    out.get(e.source)?.push(e.target)
  }

  // Kahn 算法，同层按画布位置从上到下、从左到右，保证结果稳定
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const ready = nodes
    .filter((n) => (indeg.get(n.id) ?? 0) === 0)
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)

  const order: CanvasNode[] = []
  while (ready.length > 0) {
    const n = ready.shift()!
    order.push(n)
    for (const t of out.get(n.id) ?? []) {
      const left = (indeg.get(t) ?? 0) - 1
      indeg.set(t, left)
      if (left === 0) {
        const node = byId.get(t)
        if (node) ready.push(node)
      }
    }
  }

  return order.length === nodes.length ? order : null
}

export function collectDownstreamIds(edges: readonly Edge[], nodeId: string): string[] {
  const outgoing = new Map<string, string[]>()
  for (const edge of edges) {
    const targets = outgoing.get(edge.source)
    if (targets) targets.push(edge.target)
    else outgoing.set(edge.source, [edge.target])
  }

  const ids = [nodeId]
  const visited = new Set(ids)
  for (let index = 0; index < ids.length; index++) {
    for (const target of outgoing.get(ids[index]) ?? []) {
      if (visited.has(target)) continue
      visited.add(target)
      ids.push(target)
    }
  }
  return ids
}

/** 某个节点的上游节点 id（直接相连） */
export function upstreamOf(nodeId: string, edges: Edge[]): string[] {
  return edges.filter((e) => e.target === nodeId).map((e) => e.source)
}

/** 判断节点是否具备执行条件：有模型 + 有提示词（转文字节点只要模型） */
export function canRun(node: Node<{ kind: string; modelId?: string; prompt?: string; refAssetIds?: string[] }>, edges: Edge[] = []): boolean {
  if (!node.data.modelId) return false
  if (node.data.kind === 'transcribe') return true
  return Boolean(node.data.prompt?.trim() || node.data.refAssetIds?.length || edges.some((e) => e.target === node.id))
}

/**
 * 「运行全部」没带走这个节点时，给人看的原因。能跑就返回 null。
 *
 * 起因：短剧模板一次落下「剧本 + 角色卡」两个节点，剧本节点是**内容节点**
 * （分集大纲已经写在里面、也不需要模型），`canRun` 因此为 false；而运行全部
 * 原来把它无声丢掉，用户点了运行只看到角色卡在跑，会以为剧本坏了。
 * 所以这里把"为什么没跑"说清楚，而不是留空白。
 */
export function skipReason(
  node: Node<{ kind: string; modelId?: string; prompt?: string; refAssetIds?: string[] }>,
  edges: Edge[] = [],
): string | null {
  if (canRun(node, edges)) return null
  const hasUpstream = edges.some((e) => e.target === node.id)
  if (node.data.kind === 'transcribe') return '还没选模型'
  if (node.data.kind === 'script' || node.data.kind === 'text') {
    if (node.data.prompt?.trim()) {
      return '这是内容节点：文字已经写在里面，不需要运行（点节点上的「拆成 N 个镜头」或「AI 续写」继续）'
    }
    return '还没写内容（先填提示词，或先连上游）'
  }
  if (!node.data.modelId) return '还没选模型'
  if (!node.data.prompt?.trim() && !node.data.refAssetIds?.length && !hasUpstream) {
    return '还是空的（填提示词、加参考素材，或先连上游）'
  }
  return '缺少可运行的内容'
}
