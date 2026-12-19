export interface SelectedNodeLike {
  selected?: boolean
}

export interface TargetEdgeLike {
  target: string
}

const selectedCountCache = new WeakMap<readonly SelectedNodeLike[], number>()
const incomingCountsCache = new WeakMap<readonly TargetEdgeLike[], ReadonlyMap<string, number>>()

export function selectedNodeCount(nodes: readonly SelectedNodeLike[]): number {
  const cached = selectedCountCache.get(nodes)
  if (cached !== undefined) return cached
  const count = nodes.reduce((total, node) => total + (node.selected ? 1 : 0), 0)
  selectedCountCache.set(nodes, count)
  return count
}

export function incomingEdgeCounts(edges: readonly TargetEdgeLike[]): ReadonlyMap<string, number> {
  const cached = incomingCountsCache.get(edges)
  if (cached) return cached
  const counts = new Map<string, number>()
  for (const edge of edges) counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1)
  incomingCountsCache.set(edges, counts)
  return counts
}

export function incomingEdgeCount(edges: readonly TargetEdgeLike[], nodeId?: string): number {
  return nodeId ? incomingEdgeCounts(edges).get(nodeId) ?? 0 : 0
}
