import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'
import { canRun, skipReason, topoOrder, upstreamOf } from './runner'

type Data = { kind: string; modelId?: string; prompt?: string; refAssetIds?: string[] }

const node = (id: string, x = 0, y = 0): CanvasNode =>
  ({ id, position: { x, y }, data: { kind: 'image' } }) as unknown as CanvasNode

const edge = (source: string, target: string): Edge => ({ id: `${source}->${target}`, source, target })

const ids = (nodes: CanvasNode[] | null) => (nodes ? nodes.map((n) => n.id) : null)

describe('topoOrder', () => {
  it('空画布返回空数组（不是 null）', () => {
    expect(topoOrder([], [])).toEqual([])
  })

  it('链式依赖：上游一定排在下游前面', () => {
    const order = topoOrder([node('c'), node('b'), node('a')], [edge('a', 'b'), edge('b', 'c')])
    expect(ids(order)).toEqual(['a', 'b', 'c'])
  })

  it('菱形：源头先出、汇点必在两条支路之后', () => {
    const nodes = [node('d'), node('b'), node('c'), node('a')]
    const edges = [edge('a', 'b'), edge('a', 'c'), edge('b', 'd'), edge('c', 'd')]
    const order = ids(topoOrder(nodes, edges))!
    expect(order[0]).toBe('a')
    expect(order[3]).toBe('d')
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('d'))
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('d'))
  })

  it('独立节点按位置从上到下、从左到右（结果稳定，可复现）', () => {
    const nodes = [node('right', 200, 0), node('bottom', 0, 300), node('left', 0, 0), node('top', 100, 0)]
    expect(ids(topoOrder(nodes, []))).toEqual(['left', 'top', 'right', 'bottom'])
  })

  it('有环返回 null —— 连错了不能盲目执行', () => {
    const nodes = [node('a'), node('b'), node('c')]
    expect(topoOrder(nodes, [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')])).toBeNull()
  })

  it('自环也返回 null', () => {
    expect(topoOrder([node('a')], [edge('a', 'a')])).toBeNull()
  })

  it('指向不存在节点的悬空连线被忽略，不拖垮整张图', () => {
    const order = topoOrder([node('a'), node('b')], [edge('ghost', 'a'), edge('b', 'vanished')])
    expect(ids(order)).toEqual(['a', 'b'])
  })

  it('重复连线不改变顺序（同一条边连两遍是历史数据里的常见脏数据）', () => {
    const order = topoOrder([node('b'), node('a')], [edge('a', 'b'), edge('a', 'b')])
    expect(ids(order)).toEqual(['a', 'b'])
  })

  it('多个互不相连的子图都能排完', () => {
    const nodes = [node('a1'), node('a2'), node('b1'), node('b2')]
    const edges = [edge('a1', 'a2'), edge('b1', 'b2')]
    const order = ids(topoOrder(nodes, edges))!
    expect(order).toHaveLength(4)
    expect(order.indexOf('a1')).toBeLessThan(order.indexOf('a2'))
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('b2'))
  })

  it('只跟一个上游相连的节点也会被排到它后面（哪怕画得更靠上）', () => {
    const order = ids(topoOrder([node('down', 0, 0), node('up', 0, 500)], [edge('up', 'down')]))!
    expect(order).toEqual(['up', 'down'])
  })
})

describe('upstreamOf', () => {
  it('只返回直接相连的上游，不穿透到更上一层', () => {
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')]
    expect(upstreamOf('c', edges)).toEqual(['b'])
  })

  it('多个上游按连线顺序返回', () => {
    const edges = [edge('a', 'c'), edge('b', 'c')]
    expect(upstreamOf('c', edges)).toEqual(['a', 'b'])
  })

  it('没有上游时返回空数组', () => {
    expect(upstreamOf('a', [edge('b', 'c')])).toEqual([])
    expect(upstreamOf('missing', [])).toEqual([])
  })
})

describe('canRun', () => {
  const asNode = (data: Data, id = 'n1') =>
    ({ id, position: { x: 0, y: 0 }, data }) as unknown as Node<Data>

  it('没选模型一律不能跑', () => {
    expect(canRun(asNode({ kind: 'image', prompt: '一只猫' }))).toBe(false)
    expect(canRun(asNode({ kind: 'transcribe' }))).toBe(false)
  })

  it('转文字节点只要模型，不需要提示词', () => {
    expect(canRun(asNode({ kind: 'transcribe', modelId: 'asr-1' }))).toBe(true)
  })

  it('普通节点要有非空提示词', () => {
    expect(canRun(asNode({ kind: 'image', modelId: 'm' }))).toBe(false)
    expect(canRun(asNode({ kind: 'image', modelId: 'm', prompt: '   ' }))).toBe(false)
    expect(canRun(asNode({ kind: 'image', modelId: 'm', prompt: '一只猫' }))).toBe(true)
  })

  it('有参考素材也能跑（图生图不需要提示词）', () => {
    expect(canRun(asNode({ kind: 'image', modelId: 'm', refAssetIds: ['a1'] }))).toBe(true)
    expect(canRun(asNode({ kind: 'image', modelId: 'm', refAssetIds: [] }))).toBe(false)
  })

  it('有上游连线也能跑（提示词从上游透传）', () => {
    expect(canRun(asNode({ kind: 'image', modelId: 'm' }), [edge('up', 'n1')])).toBe(true)
  })

  it('连线连的是别的节点不算数', () => {
    expect(canRun(asNode({ kind: 'image', modelId: 'm' }), [edge('up', 'other')])).toBe(false)
  })

  it('不传 edges 参数时不崩（默认空数组）', () => {
    expect(canRun(asNode({ kind: 'image', modelId: 'm', prompt: 'x' }))).toBe(true)
  })
})

describe('skipReason：没被批量运行带走时，给人一句人话', () => {
  const node = (kind: string, patch: Record<string, unknown> = {}) =>
    ({ id: `${kind}-1`, data: { kind, title: '节点', ...patch } }) as never

  it('能跑的节点返回 null（不带原因）', () => {
    expect(skipReason(node('image', { modelId: 'm1', prompt: '一只猫' }))).toBeNull()
    expect(skipReason(node('transcribe', { modelId: 'm1' }))).toBeNull()
  })

  it('内容节点（剧本/文本）已经写好时，说明它不需要运行', () => {
    const reason = skipReason(node('script', { prompt: '【分集大纲】第 1 集' }))
    expect(reason).toContain('内容节点')
    expect(reason).toContain('不需要运行')
  })

  it('内容节点还是空的，就让它去填内容', () => {
    expect(skipReason(node('script', { prompt: '  ' }))).toContain('还没写内容')
  })

  it('图片/视频节点没选模型时说没选模型', () => {
    expect(skipReason(node('image', { prompt: '一只猫' }))).toBe('还没选模型')
  })

  it('选了模型但内容、素材、上游都没有时说清楚缺什么', () => {
    expect(skipReason(node('video', { modelId: 'm1' }))).toContain('还是空的')
  })
})
