import { describe, expect, it } from 'vitest'

import type { CanvasNode } from './canvas'
import { CLIP_SCHEMA, buildClipboard, isClipPayload, pasteGraph } from './clipboard'

const node = (id: string, patch: Partial<CanvasNode['data']> = {}, x = 0): CanvasNode => ({
  id,
  type: 'text',
  position: { x, y: 0 },
  data: { kind: 'text', title: id, status: 'idle', ...patch },
})

const groups = [
  { id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] },
  { id: 'g2', name: '分组 2', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b', 'c'] },
]

describe('复制选区', () => {
  it('只收选区内节点与两端都在选区内的边', () => {
    const payload = buildClipboard({
      nodes: [node('a'), node('b'), node('c')],
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'b', target: 'c' },
      ],
      groups: [],
      selectedIds: ['a', 'b'],
    })
    expect(payload?.schema).toBe(CLIP_SCHEMA)
    expect(payload?.nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(payload?.edges.map((e) => e.id)).toEqual(['e1'])
  })

  it('只有整组成员都被选中才复制分组', () => {
    const base = { nodes: [node('a'), node('b'), node('c')], edges: [], groups }
    expect(buildClipboard({ ...base, selectedIds: ['a', 'b'] })?.groups.map((g) => g.id)).toEqual(['g1'])
    expect(buildClipboard({ ...base, selectedIds: ['a', 'b', 'c'] })?.groups.map((g) => g.id)).toEqual(['g1', 'g2'])
    expect(buildClipboard({ ...base, selectedIds: ['a'] })?.groups).toEqual([])
  })

  it('清掉执行态：不带任务 id，按有无产物复位状态', () => {
    const payload = buildClipboard({
      nodes: [
        node('a', { status: 'running', taskId: 'task-1' }),
        node('b', { status: 'succeeded', assetId: 'asset-1', billingWarning: '余额为负' }),
      ],
      edges: [],
      groups: [],
      selectedIds: ['a', 'b'],
    })
    expect(payload?.nodes[0].status).toBe('idle')
    expect(payload?.nodes[0]).not.toHaveProperty('task_id')
    expect(payload?.nodes[1].status).toBe('succeeded')
    expect(payload?.nodes[1].asset_id).toBe('asset-1')
    expect(payload?.nodes[1].billing).toBeUndefined()
  })

  it('没有有效选区时返回 null', () => {
    expect(buildClipboard({ nodes: [node('a')], edges: [], groups: [], selectedIds: [] })).toBeNull()
    expect(buildClipboard({ nodes: [node('a')], edges: [], groups: [], selectedIds: ['ghost'] })).toBeNull()
  })

  it('可判别剪贴板载荷', () => {
    expect(isClipPayload({ schema: CLIP_SCHEMA, nodes: [] })).toBe(true)
    expect(isClipPayload({ schema: 'other', nodes: [] })).toBe(false)
    expect(isClipPayload(null)).toBe(false)
  })
})

describe('粘贴重映射', () => {
  it('节点/边/组与成员全部换 id，坐标按偏移平移，原载荷不被修改', () => {
    const payload = buildClipboard({
      nodes: [node('a', {}, 0), node('b', {}, 100)],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
      groups: [groups[0]],
      selectedIds: ['a', 'b'],
    })!
    let n = 0
    const { graph, idMap } = pasteGraph(payload, {
      newId: (kind) => `${kind}-${++n}`,
      offset: { x: 40, y: 40 },
    })

    expect(graph.nodes.map((node) => node.id)).toEqual(['text-1', 'text-2'])
    expect(graph.edges[0].source).toBe('text-1')
    expect(graph.edges[0].target).toBe('text-2')
    expect(graph.groups[0].member_ids).toEqual(['text-1', 'text-2'])
    expect(graph.nodes[0].x).toBe(40)
    expect(graph.nodes[1].x).toBe(140)
    // 边与分组 id 也会映射（newId 收到 'edge'/'group'）
    expect(idMap).toMatchObject({ a: 'text-1', b: 'text-2' })
    // 纯函数：原载荷不变
    expect(payload.nodes.map((node) => node.id)).toEqual(['a', 'b'])
    expect(payload.groups[0].member_ids).toEqual(['a', 'b'])
  })
})
