import type { XYPosition } from '@xyflow/react'

export const AUTO_LAYOUT_COLUMN_GAP = 96
export const AUTO_LAYOUT_ROW_GAP = 56
export const AUTO_LAYOUT_FALLBACK_WIDTH = 350
export const AUTO_LAYOUT_FALLBACK_HEIGHT = 420

export interface AutoLayoutNode {
  id: string
  position: XYPosition
  measured?: { width?: number; height?: number }
  width?: number
  height?: number
}

export interface AutoLayoutEdge {
  source: string
  target: string
}

export interface AutoLayoutResult {
  positions: ReadonlyMap<string, XYPosition>
  changed: boolean
  hadCycle: boolean
}

function usableSize(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export function autoLayoutNodeSize(node: AutoLayoutNode): { width: number; height: number } {
  return {
    width: usableSize(node.measured?.width ?? node.width, AUTO_LAYOUT_FALLBACK_WIDTH),
    height: usableSize(node.measured?.height ?? node.height, AUTO_LAYOUT_FALLBACK_HEIGHT),
  }
}

export function computeAutoLayout(
  nodes: readonly AutoLayoutNode[],
  edges: readonly AutoLayoutEdge[],
): AutoLayoutResult {
  const positions = new Map<string, XYPosition>()
  if (nodes.length === 0) return { positions, changed: false, hadCycle: false }

  const order = new Map(nodes.map((node, index) => [node.id, index]))
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]))
  const incoming = new Map(nodes.map((node) => [node.id, [] as string[]]))
  let hadCycle = false

  for (const edge of edges) {
    if (!order.has(edge.source) || !order.has(edge.target)) continue
    if (edge.source === edge.target) hadCycle = true
    outgoing.get(edge.source)!.push(edge.target)
    incoming.get(edge.target)!.push(edge.source)
  }

  const indices = new Map<string, number>()
  const lowlinks = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const components: string[][] = []
  let nextIndex = 0

  function connect(id: string) {
    indices.set(id, nextIndex)
    lowlinks.set(id, nextIndex)
    nextIndex++
    stack.push(id)
    onStack.add(id)

    for (const target of outgoing.get(id)!) {
      if (!indices.has(target)) {
        connect(target)
        lowlinks.set(id, Math.min(lowlinks.get(id)!, lowlinks.get(target)!))
      } else if (onStack.has(target)) {
        lowlinks.set(id, Math.min(lowlinks.get(id)!, indices.get(target)!))
      }
    }

    if (lowlinks.get(id) !== indices.get(id)) return
    const component: string[] = []
    let member: string
    do {
      member = stack.pop()!
      onStack.delete(member)
      component.push(member)
    } while (member !== id)
    if (component.length > 1) hadCycle = true
    components.push(component)
  }

  for (const node of nodes) {
    if (!indices.has(node.id)) connect(node.id)
  }

  const componentOf = new Map<string, number>()
  const componentOrder: number[] = []
  components.forEach((component, index) => {
    component.sort((a, b) => order.get(a)! - order.get(b)!)
    componentOrder.push(order.get(component[0])!)
    for (const id of component) componentOf.set(id, index)
  })

  const componentEdges = components.map(() => new Set<number>())
  const indegree = components.map(() => 0)
  for (const node of nodes) {
    const source = componentOf.get(node.id)!
    for (const target of outgoing.get(node.id)!) {
      const destination = componentOf.get(target)!
      if (source === destination || componentEdges[source].has(destination)) continue
      componentEdges[source].add(destination)
      indegree[destination]++
    }
  }

  const layers = components.map(() => 0)
  const ready = components.flatMap((_, index) => indegree[index] === 0 ? [index] : [])
  while (ready.length > 0) {
    ready.sort((a, b) => componentOrder[a] - componentOrder[b])
    const source = ready.shift()!
    for (const destination of componentEdges[source]) {
      layers[destination] = Math.max(layers[destination], layers[source] + 1)
      indegree[destination]--
      if (indegree[destination] === 0) ready.push(destination)
    }
  }

  const columns = new Map<number, AutoLayoutNode[]>()
  for (const node of nodes) {
    const layer = layers[componentOf.get(node.id)!]
    const column = columns.get(layer) ?? []
    column.push(node)
    columns.set(layer, column)
  }

  const origin = {
    x: Math.min(...nodes.map((node) => node.position.x)),
    y: Math.min(...nodes.map((node) => node.position.y)),
  }
  let changed = false
  let x = origin.x
  for (const layer of [...columns.keys()].sort((a, b) => a - b)) {
    const column = columns.get(layer)!
    const sizes = new Map(column.map((node) => [node.id, autoLayoutNodeSize(node)]))
    const width = Math.max(...column.map((node) => sizes.get(node.id)!.width))
    let y = origin.y
    for (const node of column) {
      const position = { x, y }
      positions.set(node.id, position)
      if (node.position.x !== x || node.position.y !== y) changed = true
      y += sizes.get(node.id)!.height + AUTO_LAYOUT_ROW_GAP
    }
    x += width + AUTO_LAYOUT_COLUMN_GAP
  }

  return { positions, changed, hadCycle }
}
