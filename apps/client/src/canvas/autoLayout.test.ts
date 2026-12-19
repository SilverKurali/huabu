import { describe, expect, it } from 'vitest'

import {
  AUTO_LAYOUT_COLUMN_GAP,
  AUTO_LAYOUT_ROW_GAP,
  autoLayoutNodeSize,
  computeAutoLayout,
  type AutoLayoutNode,
} from './autoLayout'

function node(
  id: string,
  position = { x: 0, y: 0 },
  size: Partial<Pick<AutoLayoutNode, 'measured' | 'width' | 'height'>> = {},
): AutoLayoutNode {
  return { id, position, ...size }
}

function positions(result: ReturnType<typeof computeAutoLayout>) {
  return Object.fromEntries(result.positions)
}

describe('computeAutoLayout', () => {
  it('按依赖最长路径分层，同层保持输入顺序', () => {
    const nodes = [
      node('d', { x: 900, y: 800 }),
      node('b', { x: 20, y: 30 }),
      node('c', { x: 100, y: 200 }),
      node('a', { x: 10, y: 40 }),
    ]
    const result = computeAutoLayout(nodes, [
      { source: 'a', target: 'd' },
      { source: 'b', target: 'd' },
      { source: 'a', target: 'c' },
      { source: 'c', target: 'd' },
    ])

    expect(positions(result)).toEqual({
      a: { x: 10, y: 506 },
      b: { x: 10, y: 30 },
      c: { x: 456, y: 30 },
      d: { x: 902, y: 30 },
    })
    expect(result.hadCycle).toBe(false)
  })

  it('尺寸优先 measured，再 width/height，缺失时兜底 350×420', () => {
    const nodes = [
      node('a', { x: 10, y: 20 }, {
        measured: { width: 500, height: 100 }, width: 900, height: 900,
      }),
      node('b', { x: 800, y: 20 }, { width: 200, height: 300 }),
      node('c', { x: 1200, y: 20 }),
    ]
    const result = computeAutoLayout(nodes, [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'c' },
    ])

    expect(result.positions.get('a')).toEqual({ x: 10, y: 20 })
    expect(result.positions.get('b')).toEqual({ x: 10 + 500 + AUTO_LAYOUT_COLUMN_GAP, y: 20 })
    expect(result.positions.get('c')).toEqual({
      x: 10 + 500 + AUTO_LAYOUT_COLUMN_GAP + 200 + AUTO_LAYOUT_COLUMN_GAP,
      y: 20,
    })
  })

  it('同列逐节点累计实际高度与间距，列宽使用该层最大宽度', () => {
    const nodes = [
      node('wide', { x: 50, y: 60 }, { measured: { width: 600, height: 100 } }),
      node('short', { x: 50, y: 60 }, { width: 180, height: 240 }),
      node('next', { x: 50, y: 60 }, { measured: { width: 220, height: 80 } }),
    ]
    const result = computeAutoLayout(nodes, [{ source: 'short', target: 'next' }])

    expect(result.positions.get('wide')).toEqual({ x: 50, y: 60 })
    expect(result.positions.get('short')).toEqual({ x: 50, y: 60 + 100 + AUTO_LAYOUT_ROW_GAP })
    expect(result.positions.get('next')).toEqual({ x: 50 + 600 + AUTO_LAYOUT_COLUMN_GAP, y: 60 })
  })

  it('孤立节点和悬空边安全参与布局，且不修改输入', () => {
    const nodes = [node('a', { x: -50, y: 90 }), node('b', { x: 100, y: -20 })]
    const edges = [
      { source: 'missing', target: 'a' },
      { source: 'b', target: 'also-missing' },
    ]
    const nodesBefore = structuredClone(nodes)
    const edgesBefore = structuredClone(edges)

    const result = computeAutoLayout(nodes, edges)

    expect(nodes).toEqual(nodesBefore)
    expect(edges).toEqual(edgesBefore)
    expect(positions(result)).toEqual({
      a: { x: -50, y: -20 },
      b: { x: -50, y: -20 + 420 + AUTO_LAYOUT_ROW_GAP },
    })
  })

  it('空图与单节点安全', () => {
    expect(computeAutoLayout([], [])).toEqual({
      positions: new Map(), changed: false, hadCycle: false,
    })
    const single = computeAutoLayout([node('only', { x: 12, y: 34 })], [])
    expect(single.changed).toBe(false)
    expect(single.positions.get('only')).toEqual({ x: 12, y: 34 })
  })

  it('自连与多节点环路有限终止并标记，环外依赖仍按最长路径排列', () => {
    const nodes = [node('a'), node('b'), node('c'), node('outside')]
    const edges = [
      { source: 'a', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'b', target: 'c' },
    ]
    const before = structuredClone(edges)

    const result = computeAutoLayout(nodes, edges)

    expect(result.hadCycle).toBe(true)
    expect(edges).toEqual(before)
    expect(result.positions.get('a')?.x).toBe(0)
    expect(result.positions.get('b')?.x).toBe(0)
    expect(result.positions.get('c')?.x).toBe(350 + AUTO_LAYOUT_COLUMN_GAP)
    expect(result.positions.get('outside')?.x).toBe(0)
    expect(result.positions.size).toBe(4)
  })

  it('边顺序不影响结果，重复执行幂等且第二次为 no-op', () => {
    const nodes = [
      node('c', { x: 900, y: 900 }),
      node('a', { x: 10, y: 20 }),
      node('b', { x: 300, y: 40 }),
    ]
    const forward = [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }]
    const first = computeAutoLayout(nodes, forward)
    const reversed = computeAutoLayout(nodes, [...forward].reverse())
    expect(positions(reversed)).toEqual(positions(first))

    const laidOut = nodes.map((item) => ({ ...item, position: first.positions.get(item.id)! }))
    const second = computeAutoLayout(laidOut, forward)
    expect(second.changed).toBe(false)
    expect(positions(second)).toEqual(positions(first))
  })

  it('所有输出节点矩形保持不重叠', () => {
    const nodes = ['a', 'b', 'c', 'd', 'e'].map((id, index) => node(
      id,
      { x: 0, y: 0 },
      { measured: { width: 300 + index * 20, height: 100 + index * 30 } },
    ))
    const result = computeAutoLayout(nodes, [
      { source: 'a', target: 'd' },
      { source: 'b', target: 'd' },
      { source: 'c', target: 'e' },
    ])
    const sizes = new Map(nodes.map((item) => [item.id, autoLayoutNodeSize(item)]))
    const rectangles = nodes.map((item) => ({
      id: item.id,
      ...result.positions.get(item.id)!,
      ...sizes.get(item.id)!,
    }))

    for (let i = 0; i < rectangles.length; i++) {
      for (let j = i + 1; j < rectangles.length; j++) {
        const a = rectangles[i]!
        const b = rectangles[j]!
        const separated = a.x + a.width <= b.x || b.x + b.width <= a.x
          || a.y + a.height <= b.y || b.y + b.height <= a.y
        expect(separated, `${a.id} 与 ${b.id} 不应重叠`).toBe(true)
      }
    }
  })
})
