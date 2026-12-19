import { describe, expect, it } from 'vitest'

import { incomingEdgeCount, incomingEdgeCounts, selectedNodeCount } from './graphDerived'

describe('图派生数据缓存', () => {
  it('同一 nodes 引用共享选中数，换引用后重新计算', () => {
    const nodes = [{ selected: true }, {}, { selected: true }]
    expect(selectedNodeCount(nodes)).toBe(2)
    expect(selectedNodeCount(nodes)).toBe(2)
    nodes[1].selected = true
    expect(selectedNodeCount(nodes)).toBe(2)
    expect(selectedNodeCount([...nodes])).toBe(3)
  })

  it('同一 edges 引用共享入边索引，按目标正确计数', () => {
    const edges = [
      { target: 'a' },
      { target: 'b' },
      { target: 'a' },
    ]
    expect(incomingEdgeCounts(edges)).toBe(incomingEdgeCounts(edges))
    expect(incomingEdgeCount(edges, 'a')).toBe(2)
    expect(incomingEdgeCount(edges, 'b')).toBe(1)
    expect(incomingEdgeCount(edges, 'missing')).toBe(0)
    expect(incomingEdgeCount(edges)).toBe(0)
  })
})
