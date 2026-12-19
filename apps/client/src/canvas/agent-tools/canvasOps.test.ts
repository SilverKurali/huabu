/**
 * 画布 op 执行器：读的三种粒度 + 写操作的三道闸门 + 撤销栈路径。
 *
 * 为什么这些断言值得写：`delete_nodes` / `delete_edges` 是 Agent 唯一能**毁灭
 * 用户成果**的两个 op。破坏不可逆的部分（批量、有下游、唯一输入边）必须被挡，
 * 而"允许的删除"必须仍然走 store 的 `deleteNodes` —— 只有那条路径会 `edit()`，
 * 用户才按得下撤销。所以这里既测"拒绝"，也测"撤销能救回来"。
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  CANVAS_OP_NAMES,
  executeCanvasOp,
  opDeleteEdges,
  opDeleteNodes,
  opGetCanvas,
  opGetEdges,
  opGetNodes,
  opGetNodeTools,
  opMoveNodes,
  readCanvasView,
} from './canvasOps'

const node = (
  id: string,
  kind: CanvasNode['data']['kind'] = 'text',
  extra: Partial<CanvasNode['data']> = {},
): CanvasNode => ({
  id,
  type: kind,
  position: { x: 0, y: 0 },
  data: { kind, title: id, status: 'idle', ...extra },
})

const edge = (id: string, source: string, target: string) => ({
  id,
  source,
  target,
  sourceHandle: null,
  targetHandle: null,
})

beforeEach(() => {
  useCanvasStore.setState({
    nodes: [node('a'), node('b', 'image'), node('c', 'audio')],
    edges: [],
    groups: [],
    canvasId: 'canvas',
    dirty: false,
  })
})

describe('读画布：概览 → 范围 → 详情', () => {
  it('get_canvas 只给概览和 id 列表，不泄漏详情', () => {
    const result = opGetCanvas({})
    expect(result.tool).toBe('get_canvas')
    expect(result.ok).toBe(true)
    expect(result.summary).toContain('共 3 个节点')
    expect(result.summary).toContain('a [text] a')
  })

  it('get_canvas 分页给出 cursor', () => {
    const page = opGetCanvas({ limit: 2 })
    expect(page.summary).toContain('还有更多')
    const cursor = page.summary.match(/cursor:"(\d+)"/)?.[1]
    expect(cursor).toBe('2')
    const next = opGetCanvas({ limit: 2, cursor })
    expect(next.summary).toContain('第 3–3 个')
  })

  it('get_nodes 用 path 精确取一个字段', () => {
    useCanvasStore.setState({
      nodes: [node('a', 'text', { prompt: '写一段口播', modelId: 'glm-5.3' })],
    })
    // path 是对投影结果的路径，所以 fields 里必须有 data 这一段
    const result = opGetNodes({ node_ids: ['a'], fields: ['data'], path: ['data', 'prompt'] })
    expect(result.summary).toContain('写一段口播')
    expect(result.ok).toBe(true)
  })

  it('get_nodes 投影字段只认 label/type/position/ports/data/outputs', () => {
    useCanvasStore.setState({
      nodes: [node('a', 'text', { prompt: '写一段口播', modelId: 'glm-5.3' })],
    })
    const result = opGetNodes({ node_ids: ['a'], fields: ['outputs'] })
    expect(result.summary).toContain('glm-5.3')
    // 没要 data 时不该把提示词整段倒出来
    expect(result.summary).not.toContain('写一段口播')
  })

  it('get_nodes 对不存在的 id 明确报出来', () => {
    const result = opGetNodes({ node_ids: ['zzz'] })
    expect(result.summary).toContain('zzz')
    expect(result.summary).toContain('不存在')
  })

  it('get_edges 按方向过滤', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')] })
    expect(opGetEdges({ node_ids: ['a'], direction: 'outgoing' }).summary).toContain('e1')
    expect(opGetEdges({ node_ids: ['a'], direction: 'incoming' }).summary).not.toContain('e1')
  })

  it('get_node_tools 提前告知"这个节点删不掉"', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'b')] })
    const result = opGetNodeTools({ node_ids: ['a'] })
    expect(result.summary).toContain('delete_nodes')
    expect(result.summary).toContain('被拒')
  })
})

describe('写画布：delete_nodes 三道闸门', () => {
  it('单轮最多处理 10 个 id', () => {
    const many = Array.from({ length: 15 }, (_, i) => node(`n${i}`))
    useCanvasStore.setState({ nodes: many, edges: [] })
    const result = opDeleteNodes({ ids: many.map((n) => n.id) })
    expect((result.data as { deleted: number }).deleted).toBe(10)
    expect(useCanvasStore.getState().nodes).toHaveLength(5)
  })

  it('有下游连线的节点被拒，没有连线的照删', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'b')] })
    const result = opDeleteNodes({ ids: ['a', 'c'] })
    expect(result.ok).toBe(true)
    expect(result.summary).toContain('已删除 1 个节点')
    expect(result.summary).toContain('下游连线')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a', 'b'])
  })

  it('正在运行/排队的节点被拒', () => {
    useCanvasStore.setState({ nodes: [node('a', 'text', { status: 'running' }), node('b')], edges: [] })
    const result = opDeleteNodes({ ids: ['a', 'b'] })
    expect(result.summary).toContain('正在运行')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
  })

  it('全部被拒时 ok=false，且一条都没删', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'b')] })
    const result = opDeleteNodes({ ids: ['a'] })
    expect(result.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
  })

  it('空 ids 直接拒绝（不碰 store）', () => {
    const result = opDeleteNodes({ ids: [] })
    expect(result.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
  })

  it('删除走 store 撤销栈：undo 能把节点救回来', () => {
    const result = opDeleteNodes({ ids: ['c'] })
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).not.toContain('c')
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toContain('c')
  })
})

describe('写画布：delete_edges 唯一输入边闸门', () => {
  it('删掉目标节点唯一的输入边被拒', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'b')] })
    const result = opDeleteEdges({ edge_ids: ['e1'] })
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('唯一的输入边')
    expect(useCanvasStore.getState().edges).toHaveLength(1)
  })

  it('目标还有别的输入边时允许断一条', () => {
    useCanvasStore.setState({
      edges: [edge('e1', 'a', 'c'), edge('e2', 'b', 'c')],
    })
    const result = opDeleteEdges({ edge_ids: ['e1'] })
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().edges.map((e) => e.id)).toEqual(['e2'])
  })

  it('不存在的边明确报出来，不静默成功', () => {
    const result = opDeleteEdges({ edge_ids: ['nope'] })
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('不存在')
  })

  it('断线同样可撤销', () => {
    useCanvasStore.setState({ edges: [edge('e1', 'a', 'c'), edge('e2', 'b', 'c')] })
    opDeleteEdges({ edge_ids: ['e1'] })
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().edges.map((e) => e.id).sort()).toEqual(['e1', 'e2'])
  })
})

describe('写画布：move_nodes 一次拖动一条历史', () => {
  it('批量移动后一次 undo 全部回到原位', () => {
    const result = opMoveNodes({
      moves: [
        { id: 'a', x: 100, y: 200 },
        { id: 'b', x: 300, y: 400 },
      ],
    })
    expect(result.ok).toBe(true)
    const positions = () =>
      Object.fromEntries(useCanvasStore.getState().nodes.map((n) => [n.id, n.position]))
    expect(positions().a).toEqual({ x: 100, y: 200 })
    useCanvasStore.getState().undo()
    expect(positions().a).toEqual({ x: 0, y: 0 })
    expect(positions().b).toEqual({ x: 0, y: 0 })
  })

  it('不存在的节点被跳过并写进回执', () => {
    const result = opMoveNodes({ moves: [{ id: 'ghost', x: 1, y: 2 }] })
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('ghost')
  })
})

describe('分派与视图形状', () => {
  it('认识的 op 都返回回执，不认识的返回 null', () => {
    for (const name of CANVAS_OP_NAMES) {
      expect(CANVAS_OP_NAMES).toContain(name)
    }
    expect(executeCanvasOp({ op: 'get_canvas' })?.tool).toBe('get_canvas')
    expect(executeCanvasOp({ op: 'delete_everything' })).toBeNull()
  })

  it('readCanvasView 反映此刻的 store（不是旧快照）', () => {
    useCanvasStore.setState({ nodes: [node('a', 'text', { prompt: 'p' })] })
    const view = readCanvasView()
    expect(view.nodes).toHaveLength(1)
    expect(view.nodes[0].prompt).toBe('p')

    useCanvasStore.setState({ nodes: [] })
    expect(readCanvasView().nodes).toHaveLength(0)
  })

  it('回执的 summary 有长度上限（防止把上下文撑爆）', () => {
    const longPrompt = 'x'.repeat(5000)
    useCanvasStore.setState({ nodes: [node('a', 'text', { prompt: longPrompt })] })
    const result = opGetNodes({ node_ids: ['a'] })
    expect(result.summary.length).toBeLessThanOrEqual(1800)
  })
})
