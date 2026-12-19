import { describe, expect, it } from 'vitest'

import type { CanvasNodeDto } from '@/api/client'

import {
  GRAPH_LIMITS,
  NODE_KINDS,
  hasCycle,
  pruneGraph,
  remapGraph,
  validateGraph,
  type GraphDraft,
  type GraphIssue,
  type GraphValidation,
  PARAM_PROMPT_MAX,
} from './graphCodec'

/** 原始（未经校验）的节点：这里刻意用 unknown 形状，模拟从 JSON 读出来的数据 */
const rawNode = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'n1',
  kind: 'text',
  title: '文本节点',
  x: 0,
  y: 0,
  status: 'idle',
  params: {},
  ...over,
})

const rawEdge = (id: string, source: string, target: string): Record<string, unknown> => ({ id, source, target })

const rawGroup = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'g1',
  name: '分组',
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  member_ids: ['n1'],
  ...over,
})

/** 已规整的节点（直接构造 GraphDraft 时用） */
const dtoNode = (id: string, x = 0, y = 0): CanvasNodeDto => ({
  id,
  kind: 'text',
  title: id,
  x,
  y,
  status: 'idle',
  params: {},
})

function accept(result: GraphValidation): GraphDraft {
  if (!result.ok) {
    const detail = result.issues.map((issue) => `${issue.path} ${issue.message}`).join('；')
    throw new Error(`预期通过，实际被拒绝：${detail}`)
  }
  return result.graph
}

function reject(result: GraphValidation): GraphIssue[] {
  if (result.ok) throw new Error('预期被拒绝，实际通过了')
  return result.issues
}

const paths = (issues: GraphIssue[]): string[] => issues.map((issue) => issue.path)

describe('validateGraph：正常路径', () => {
  it('合法图通过，并剥离执行态（task_id / billing 消失、status 变 idle、asset_id 保留）', () => {
    const graph = accept(
      validateGraph({
        nodes: [
          rawNode({
            id: 'a',
            kind: 'image',
            title: '主图',
            x: 12.5,
            y: -40,
            status: 'running',
            params: { prompt: '一只猫' },
            asset_id: 'asset-1',
            task_id: 'task-9',
            billing: { credits: 9 },
          }),
        ],
        edges: [],
        groups: [],
      }),
    )

    expect(graph.nodes).toHaveLength(1)
    expect(graph.nodes[0]).toMatchObject({
      id: 'a',
      kind: 'image',
      title: '主图',
      x: 12.5,
      y: -40,
      status: 'idle',
      asset_id: 'asset-1',
      params: { prompt: '一只猫' },
    })
    // 执行态字段必须彻底消失，否则复制出来的节点会去轮询别人的任务
    expect(graph.nodes[0]).not.toHaveProperty('task_id')
    expect(graph.nodes[0]).not.toHaveProperty('billing')
  })

  it('图复制路径保留去重后的版本与有效选择，畸形版本项被忽略', () => {
    const graph = accept(validateGraph({
      nodes: [rawNode({
        id: 'a', kind: 'image', asset_id: 'asset-v2', selected_asset_id: 'asset-v1',
        result_versions: [
          { asset_id: 'asset-v1', task_id: 'task-1', created_at: 10 },
          { asset_id: 'asset-v1' },
          { asset_id: 'asset-v2' },
          null,
          { asset_id: 42 },
        ],
      })],
      edges: [], groups: [],
    }))
    expect(graph.nodes[0].asset_id).toBe('asset-v1')
    expect(graph.nodes[0].params.selected_asset_id).toBe('asset-v1')
    expect(graph.nodes[0].params.result_versions).toEqual([
      { asset_id: 'asset-v1', task_id: 'task-1', created_at: new Date(10).toISOString() },
      { asset_id: 'asset-v2' },
    ])
  })

  it('缺省 groups 视为空数组', () => {
    const graph = accept(validateGraph({ nodes: [rawNode()], edges: [] }))
    expect(graph.groups).toEqual([])
    expect(graph.edges).toEqual([])
    expect(graph.nodes).toHaveLength(1)
  })

  it('未知或非字符串的 status 不报错，统一改成 idle', () => {
    const graph = accept(
      validateGraph({
        nodes: [rawNode({ id: 'a', status: 'exploded' }), rawNode({ id: 'b', status: 42 })],
        edges: [],
        groups: [],
      }),
    )
    expect(graph.nodes.map((node) => node.status)).toEqual(['idle', 'idle'])
  })

  it('params 结构非法时整份拒绝；缺省/null 视为空参数；asset_id 非字符串置空', () => {
    // 字符串参数属于结构错误：静默当空参数会让用户以为导进来了
    const bad = validateGraph({
      nodes: [rawNode({ id: 'a', params: '坏数据' })],
      edges: [], groups: [],
    })
    expect(bad.ok).toBe(false)

    const graph = validateGraph({
      nodes: [rawNode({ id: 'a', params: null, asset_id: 123 }), rawNode({ id: 'b', params: undefined })],
      edges: [], groups: [],
    })
    if (!graph.ok) throw new Error('应当通过')
    expect(graph.graph.nodes[0].params).toEqual({})
    expect(graph.graph.nodes[1].params).toEqual({})
    expect(graph.graph.nodes[0].asset_id).toBeNull()
  })

  it('分组未知成员被静默剔除，成员全丢的分组被丢弃（都不算 issue）', () => {
    const graph = accept(
      validateGraph({
        nodes: [rawNode({ id: 'a' })],
        edges: [],
        groups: [
          rawGroup({ id: 'g1', member_ids: ['a', 'ghost', 'a'] }),
          rawGroup({ id: 'g2', member_ids: ['ghost'] }),
          rawGroup({ id: 'g3', member_ids: [] }),
        ],
      }),
    )
    expect(graph.groups.map((group) => group.id)).toEqual(['g1'])
    expect(graph.groups[0].member_ids).toEqual(['a'])
  })

  it('NODE_KINDS 与画布支持的节点类型一致', () => {
    expect([...NODE_KINDS]).toEqual([
      'image',
      'video',
      'audio',
      'text',
      'transcribe',
      'edit',
      'script',
      'director',
      'character',
    ])
    expect(GRAPH_LIMITS.maxNodes).toBe(500)
    expect(GRAPH_LIMITS.maxEdges).toBe(2000)
    expect(GRAPH_LIMITS.maxGroups).toBe(200)
    expect(GRAPH_LIMITS.maxStringLength).toBe(2000)
  })
})

describe('validateGraph：拒绝畸形数据', () => {
  it('顶层不是对象时拒绝且不抛异常', () => {
    expect(() => validateGraph(undefined)).not.toThrow()
    for (const raw of [null, '一段文字', 42, [rawNode()]]) {
      const issues = reject(validateGraph(raw))
      expect(paths(issues)).toEqual(['$'])
    }
  })

  it('nodes 不是数组时拒绝', () => {
    const issues = reject(validateGraph({ nodes: {}, edges: [] }))
    expect(paths(issues)).toEqual(['nodes'])
  })

  it('坐标 NaN / Infinity 被拒，且不返回部分结果', () => {
    const result = validateGraph({
      nodes: [rawNode({ id: 'a', x: Number.NaN }), rawNode({ id: 'b', y: Number.POSITIVE_INFINITY })],
      edges: [],
      groups: [],
    })
    expect(paths(reject(result))).toEqual(['nodes[0].x', 'nodes[1].y'])
    expect(result).not.toHaveProperty('graph')
  })

  it('节点 id 重复时拒绝并指明位置', () => {
    const issues = reject(
      validateGraph({ nodes: [rawNode({ id: 'a' }), rawNode({ id: 'a' })], edges: [], groups: [] }),
    )
    expect(paths(issues)).toEqual(['nodes[1].id'])
    expect(issues[0].message).toContain('重复')
  })

  it('kind 不在允许范围内时拒绝', () => {
    const issues = reject(validateGraph({ nodes: [rawNode({ kind: 'hologram' })], edges: [], groups: [] }))
    expect(paths(issues)).toEqual(['nodes[0].kind'])

    // 允许列表可被调用方覆盖（例如只放开一种节点的粘贴场景）
    const graph = accept(
      validateGraph(
        { nodes: [rawNode({ kind: 'hologram' })], edges: [], groups: [] },
        { allowedKinds: ['hologram'] },
      ),
    )
    expect(graph.nodes[0].kind).toBe('hologram')
  })

  it('节点数量超过上限时拒绝', () => {
    const nodes = Array.from({ length: 3 }, (_, index) => rawNode({ id: `n${index}` }))
    const issues = reject(
      validateGraph({ nodes, edges: [], groups: [] }, { limits: { maxNodes: 2 } }),
    )
    expect(paths(issues)).toEqual(['nodes'])
    expect(issues[0].message).toContain('2')
  })

  it('字符串长度超过 maxStringLength 时拒绝（默认上限同样生效）', () => {
    const tuned = reject(
      validateGraph(
        { nodes: [rawNode({ title: 'x'.repeat(11) })], edges: [], groups: [] },
        { limits: { maxStringLength: 10 } },
      ),
    )
    expect(paths(tuned)).toEqual(['nodes[0].title'])

    const byDefault = reject(
      validateGraph({
        nodes: [rawNode({ title: 'x'.repeat(GRAPH_LIMITS.maxStringLength + 1) })],
        edges: [],
        groups: [],
      }),
    )
    expect(paths(byDefault)).toEqual(['nodes[0].title'])
  })

  it('悬空边端点被拒', () => {
    const issues = reject(
      validateGraph({
        nodes: [rawNode({ id: 'a' })],
        edges: [rawEdge('e1', 'a', 'ghost')],
        groups: [],
      }),
    )
    expect(paths(issues)).toEqual(['edges[0].target'])
  })

  it('两节点互相指成环时整份拒绝', () => {
    const result = validateGraph({
      nodes: [rawNode({ id: 'a' }), rawNode({ id: 'b' })],
      edges: [rawEdge('e1', 'a', 'b'), rawEdge('e2', 'b', 'a')],
      groups: [],
    })
    const issues = reject(result)
    expect(paths(issues)).toEqual(['edges'])
    expect(issues[0].message).toContain('环')
    expect(result).not.toHaveProperty('graph')
  })

  it('自连边同样被环检测拒绝', () => {
    const issues = reject(
      validateGraph({
        nodes: [rawNode({ id: 'a' })],
        edges: [rawEdge('e1', 'a', 'a')],
        groups: [],
      }),
    )
    expect(paths(issues)).toEqual(['edges'])
  })

  it('分组宽高必须大于 0', () => {
    const issues = reject(
      validateGraph({ nodes: [rawNode()], edges: [], groups: [rawGroup({ w: 0 })] }),
    )
    expect(paths(issues)).toEqual(['groups[0].w'])
  })

  it('分组 id 重复时拒绝', () => {
    const issues = reject(
      validateGraph({
        nodes: [rawNode()],
        edges: [],
        groups: [rawGroup({ id: 'g1' }), rawGroup({ id: 'g1' })],
      }),
    )
    expect(paths(issues)).toEqual(['groups[1].id'])
  })
})

describe('pruneGraph', () => {
  it('移除悬空边，保留两端都存在的边', () => {
    const graph: GraphDraft = {
      nodes: [dtoNode('a'), dtoNode('b')],
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'a', target: 'ghost' },
        { id: 'e3', source: 'ghost', target: 'b' },
      ],
      groups: [],
    }
    expect(pruneGraph(graph).edges.map((edge) => edge.id)).toEqual(['e1'])
  })

  it('剔除未知分组成员并丢弃空分组', () => {
    const graph: GraphDraft = {
      nodes: [dtoNode('a')],
      edges: [],
      groups: [
        { id: 'g1', name: '有成员', x: 0, y: 0, w: 10, h: 10, member_ids: ['a', 'ghost', 'a'] },
        { id: 'g2', name: '全悬空', x: 0, y: 0, w: 10, h: 10, member_ids: ['ghost'] },
        { id: 'g3', name: '没写成员', x: 0, y: 0, w: 10, h: 10 },
      ],
    }
    const pruned = pruneGraph(graph)
    expect(pruned.groups.map((group) => group.id)).toEqual(['g1'])
    expect(pruned.groups[0].member_ids).toEqual(['a'])
  })

  it('不改变节点（连对象引用都保持原样）', () => {
    const graph: GraphDraft = {
      nodes: [dtoNode('a'), dtoNode('b', 100, 200)],
      edges: [{ id: 'e1', source: 'a', target: 'ghost' }],
      groups: [],
    }
    const pruned = pruneGraph(graph)
    expect(pruned.nodes).toEqual(graph.nodes)
    expect(pruned.nodes[0]).toBe(graph.nodes[0])
    expect(pruned.nodes[1]).toBe(graph.nodes[1])
  })
})

describe('remapGraph', () => {
  const base = (): GraphDraft => ({
    nodes: [dtoNode('a', 10, 20), dtoNode('b', 30, 40)],
    edges: [{ id: 'e1', source: 'a', target: 'b' }],
    groups: [{ id: 'g1', name: '组', x: 5, y: 5, w: 100, h: 80, member_ids: ['a', 'b'] }],
  })
  /** 每次调用都推进序号，保证 id 唯一 */
  const makeGenerator = () => {
    let seq = 0
    return (kind: string) => `${kind}-${(seq += 1)}`
  }

  it('节点 / 边 / 组 id 全部换新，边端点与分组成员同步换', () => {
    const { graph, idMap } = remapGraph(base(), { newId: makeGenerator() })

    expect(graph.nodes.map((node) => node.id)).toEqual([idMap.a, idMap.b])
    expect(graph.nodes.some((node) => node.id === 'a' || node.id === 'b')).toBe(false)
    expect(graph.edges[0]).toEqual({ id: idMap.e1, source: idMap.a, target: idMap.b })
    expect(graph.groups[0].id).toBe(idMap.g1)
    expect(graph.groups[0].member_ids).toEqual([idMap.a, idMap.b])
    // idMap 是旧→新，四条记录互不重复
    expect(Object.keys(idMap).sort()).toEqual(['a', 'b', 'e1', 'g1'])
    expect(new Set(Object.values(idMap)).size).toBe(4)
  })

  it('offset 平移节点与分组坐标，宽高不变', () => {
    const { graph } = remapGraph(base(), {
      newId: makeGenerator(),
      offset: { x: 40, y: -25 },
    })
    expect(graph.nodes.map((node) => [node.x, node.y])).toEqual([
      [50, -5],
      [70, 15],
    ])
    expect(graph.groups[0]).toMatchObject({ x: 45, y: -20, w: 100, h: 80 })
  })

  it('id 生成器撞号时仍然给出唯一 id', () => {
    const { graph, idMap } = remapGraph(base(), { newId: () => 'same' })
    const ids = graph.nodes.map((node) => node.id).concat(graph.edges.map((edge) => edge.id))
    expect(new Set(ids).size).toBe(ids.length)
    expect(idMap.a).not.toBe(idMap.b)
  })

  it('是纯函数：原图未被修改', () => {
    const graph = base()
    const snapshot = JSON.stringify(graph)
    const { graph: remapped } = remapGraph(graph, {
      newId: makeGenerator(),
      offset: { x: 7, y: 7 },
    })
    expect(JSON.stringify(graph)).toBe(snapshot)
    expect(remapped.nodes[0]).not.toBe(graph.nodes[0])
    expect(graph.nodes[0].id).toBe('a')
    expect(graph.nodes[0].x).toBe(10)
  })
})

describe('hasCycle', () => {
  it('空边与链式连线都不成环', () => {
    expect(hasCycle([])).toBe(false)
    expect(
      hasCycle([
        { source: 'a', target: 'b' },
        { source: 'b', target: 'c' },
        { source: 'b', target: 'd' },
      ]),
    ).toBe(false)
  })

  it('两节点互指、长环、自连都判成环', () => {
    expect(
      hasCycle([
        { source: 'a', target: 'b' },
        { source: 'b', target: 'a' },
      ]),
    ).toBe(true)
    expect(
      hasCycle([
        { source: 'a', target: 'b' },
        { source: 'b', target: 'c' },
        { source: 'c', target: 'a' },
      ]),
    ).toBe(true)
    expect(hasCycle([{ source: 'a', target: 'a' }])).toBe(true)
  })
})

describe('编辑参数白名单与上限', () => {
  const withParams = (params: unknown) => validateGraph({
    nodes: [rawNode({ id: 'a', params })],
    edges: [], groups: [],
  })

  it('只保留白名单键，凭据与执行字段被剥离', () => {
    const result = withParams({
      prompt: '猫', model_id: 'm1', voice: 'v1', ref_asset_ids: ['r1'],
      api_key: 'sk-secret', token: 'x', task_id: 't1', billing: { warning: 'x' }, provider: 'p',
    })
    if (!result.ok) throw new Error('应当通过')
    expect(result.graph.nodes[0].params).toEqual({
      prompt: '猫', model_id: 'm1', voice: 'v1', ref_asset_ids: ['r1'],
    })
  })

  it('4000 字提示词合法（不被通用 2000 上限误拒），4001 字拒绝', () => {
    expect(withParams({ prompt: 'x'.repeat(PARAM_PROMPT_MAX) }).ok).toBe(true)
    const tooLong = withParams({ prompt: 'x'.repeat(PARAM_PROMPT_MAX + 1) })
    expect(tooLong.ok).toBe(false)
    if (tooLong.ok) return
    expect(tooLong.issues[0].message).toContain('提示词过长')
  })

  it('参考素材最多 3 个，且必须是字符串', () => {
    expect(withParams({ ref_asset_ids: ['a', 'b', 'c'] }).ok).toBe(true)
    expect(withParams({ ref_asset_ids: ['a', 'b', 'c', 'd'] }).ok).toBe(false)
    expect(withParams({ ref_asset_ids: [{ id: 'a' }] }).ok).toBe(false)
    expect(withParams({ ref_asset_ids: 'a' }).ok).toBe(false)
  })

  it('model_id / voice 必须是非空字符串', () => {
    expect(withParams({ model_id: '' }).ok).toBe(false)
    expect(withParams({ voice: 42 }).ok).toBe(false)
    expect(withParams({ model_id: 'm', voice: 'v' }).ok).toBe(true)
  })

  it('提示词类型错误整份拒绝，不静默丢弃', () => {
    expect(withParams({ prompt: 123 }).ok).toBe(false)
  })
})
