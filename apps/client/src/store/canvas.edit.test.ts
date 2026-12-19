import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas } from '@/api/client'
import { useCanvasStore, type CanvasNode } from './canvas'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

vi.mock('@/api/uploadDocument', () => ({ uploadDocument: vi.fn() }))

vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

const node = (
  id: string,
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id,
  type: patch.kind ?? 'text',
  position,
  data: { kind: 'text', title: id, status: 'idle', ...patch },
})

const edge = (id: string, source: string, target: string) => ({ id, source, target })

function reset(nodes: CanvasNode[], edges = [] as ReturnType<typeof edge>[], groups: never[] | { id: string; name: string; x: number; y: number; w: number; h: number; memberIds: string[] }[] = []) {
  useCanvasStore.setState({
    nodes, edges, groups, canvasId: 'canvas', version: 3, dirty: false,
    saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null, conflictBackup: null,
    conflictResolution: null, draftStatus: 'idle', draftError: '', draftOffer: null,
    canUndo: false, canRedo: false, clipboard: null, models: [], modelsLoaded: false,
  })
  // 历史在 loadFromServer/beginSession 时清空，这里借用 beginSession 的语义
  useCanvasStore.getState().beginSession()
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, nodes: [], edges: [], groups: [],
  } as never)
})

describe('撤销 / 重做', () => {
  it('新增节点可以撤销再重做', () => {
    reset([node('a')])
    const id = useCanvasStore.getState().addNode('image', { x: 100, y: 100 })
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(useCanvasStore.getState().canUndo).toBe(true)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    expect(useCanvasStore.getState().canRedo).toBe(true)

    useCanvasStore.getState().redo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a', id])
  })

  it('删除节点后撤销能把节点、连线与分组成员一起找回', () => {
    reset(
      [node('a'), node('b')],
      [edge('e1', 'a', 'b')],
      [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 500, h: 500, memberIds: ['a', 'b'] }],
    )
    useCanvasStore.getState().deleteNodes(['a'])
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['b'])
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['b'])

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(useCanvasStore.getState().edges.map((e) => e.id)).toEqual(['e1'])
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['a', 'b'])
  })

  it('连线可以撤销', () => {
    reset([node('a'), node('b')])
    useCanvasStore.getState().onConnect({ source: 'a', target: 'b', sourceHandle: null, targetHandle: null })
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().edges).toHaveLength(0)
  })

  it('选择与尺寸测量不产生历史', () => {
    reset([node('a'), node('b')])
    useCanvasStore.getState().onNodesChange([{ type: 'select', id: 'a', selected: true }])
    useCanvasStore.getState().onNodesChange([{ type: 'dimensions', id: 'a', dimensions: { width: 350, height: 220 } }])
    expect(useCanvasStore.getState().nodes[0].selected).toBe(true)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('一次拖动只留一条历史，撤销回到拖动前的位置', () => {
    reset([node('a', {}, { x: 0, y: 0 })])
    useCanvasStore.getState().beginDrag()
    for (const x of [10, 50, 120]) {
      useCanvasStore.getState().onNodesChange([
        { type: 'position', id: 'a', position: { x, y: 0 }, dragging: x !== 120 },
      ])
    }
    useCanvasStore.getState().endDrag()
    expect(useCanvasStore.getState().nodes[0].position.x).toBe(120)
    expect(useCanvasStore.getState().canUndo).toBe(true)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes[0].position.x).toBe(0)
    // 只该有一条：再撤一次已无可撤
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes[0].position.x).toBe(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('连续打字合并成一条历史', () => {
    reset([node('a')])
    useCanvasStore.getState().updateNodeData('a', { prompt: '一' })
    useCanvasStore.getState().updateNodeData('a', { prompt: '一二' })
    useCanvasStore.getState().updateNodeData('a', { prompt: '一二三' })
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes[0].data.prompt).toBeUndefined()
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('撤销不回滚执行态：已完成的产物与状态保持服务端权威', () => {
    reset([node('a')])
    useCanvasStore.getState().addNode('image', { x: 10, y: 10 })
    const id = useCanvasStore.getState().nodes[1].id
    // 轮询写入执行态（不产生历史）
    useCanvasStore.getState().updateNodeData(id, { status: 'succeeded', assetId: 'asset-9' })
    expect(useCanvasStore.getState().canUndo).toBe(true)

    useCanvasStore.getState().undo()
    // 节点按快照被删掉了，但重做回来时执行态不能被回滚
    useCanvasStore.getState().redo()
    const restored = useCanvasStore.getState().nodes.find((n) => n.id === id)
    expect(restored?.data.status).toBe('succeeded')
    expect(restored?.data.assetId).toBe('asset-9')
  })

  it('撤销会删掉正在生成的节点时被拦下并给出原因', () => {
    reset([node('a')])
    useCanvasStore.getState().addNode('video', { x: 0, y: 0 })
    const busyId = useCanvasStore.getState().nodes[1].id
    useCanvasStore.getState().updateNodeData(busyId, { status: 'running', taskId: 'task-1' })

    useCanvasStore.getState().undo()

    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a', busyId])
    expect(useCanvasStore.getState().connectionNotice).toContain('正在生成')
    expect(useCanvasStore.getState().canUndo).toBe(true)
  })

  it('载入服务器内容与切换账号都会清空历史与剪贴板', () => {
    reset([node('a')])
    useCanvasStore.getState().copySelection(['a'])
    useCanvasStore.getState().addNode('image', { x: 0, y: 0 })
    expect(useCanvasStore.getState().canUndo).toBe(true)
    expect(useCanvasStore.getState().clipboard).not.toBeNull()

    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 5, viewport: {}, nodes: [], edges: [], groups: [],
    } as never)
    expect(useCanvasStore.getState().canUndo).toBe(false)

    useCanvasStore.getState().copySelection(['a'])
    useCanvasStore.getState().beginSession()
    expect(useCanvasStore.getState().clipboard).toBeNull()
  })
})

describe('节点结果版本', () => {
  it('V1 → V2 追加并去重，只切 assetId 不改版本列表', () => {
    reset([node('a', { status: 'running', taskId: 'task-1' })])
    useCanvasStore.getState().updateNodeData('a', {
      status: 'succeeded', assetId: 'asset-v1', taskId: undefined,
    })
    useCanvasStore.getState().updateNodeData('a', { status: 'running', taskId: 'task-2' })
    useCanvasStore.getState().updateNodeData('a', {
      status: 'succeeded', assetId: 'asset-v2', taskId: undefined,
    })
    useCanvasStore.getState().updateNodeData('a', {
      status: 'succeeded', assetId: 'asset-v2', taskId: undefined,
    })

    let data = useCanvasStore.getState().nodes[0].data
    expect(data.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
    expect(data.resultVersions?.[0].taskId).toBe('task-1')
    expect(data.resultVersions?.[1].taskId).toBe('task-2')

    useCanvasStore.getState().updateNodeData('a', { assetId: 'asset-v1' })
    data = useCanvasStore.getState().nodes[0].data
    expect(data.assetId).toBe('asset-v1')
    expect(data.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
  })

  it('撤销编辑不会用旧快照截断权威版本与当前选择', () => {
    reset([node('a')])
    useCanvasStore.getState().updateNodeData('a', { prompt: '新提示词' })
    useCanvasStore.getState().updateNodeData('a', { status: 'succeeded', assetId: 'asset-v1' })
    useCanvasStore.getState().updateNodeData('a', { status: 'succeeded', assetId: 'asset-v2' })
    useCanvasStore.getState().updateNodeData('a', { assetId: 'asset-v1' })

    useCanvasStore.getState().undo()

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.prompt).toBeUndefined()
    expect(data.assetId).toBe('asset-v1')
    expect(data.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
  })

  it('重试失败保留旧选择和全部历史产物', () => {
    reset([node('a', {
      status: 'succeeded',
      assetId: 'asset-v1',
      resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
    })])
    useCanvasStore.getState().updateNodeData('a', { status: 'running', taskId: 'task-3' })
    useCanvasStore.getState().updateNodeData('a', {
      status: 'failed', assetId: undefined, taskId: undefined,
    })

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.status).toBe('failed')
    expect(data.assetId).toBe('asset-v1')
    expect(data.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
  })

  it('复制粘贴保留完整版本和选择', () => {
    reset([node('a', {
      status: 'succeeded',
      assetId: 'asset-v1',
      resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
    })])
    useCanvasStore.getState().copySelection(['a'])
    useCanvasStore.getState().pasteClipboard()

    const pasted = useCanvasStore.getState().nodes[1].data
    expect(pasted.assetId).toBe('asset-v1')
    expect(pasted.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
  })
})

describe('无效发布与同值写入', () => {
  it('空补丁、不存在节点和同值补丁不改变引用、dirty 或历史', () => {
    const a = node('a', { prompt: '原文', assetId: 'asset-a', status: 'succeeded' })
    reset([a])
    const before = useCanvasStore.getState().nodes

    useCanvasStore.getState().updateNodeData('a', {})
    useCanvasStore.getState().updateNodeData('missing', { title: '无效' })
    useCanvasStore.getState().updateNodeData('a', { prompt: '原文', assetId: 'asset-a', status: 'succeeded' })

    expect(useCanvasStore.getState().nodes).toBe(before)
    expect(useCanvasStore.getState().nodes[0]?.data.resultVersions).toBe(before[0]?.data.resultVersions)
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('同值选择不发布，真实修改只替换目标节点', () => {
    reset([node('a'), node('b')].map((item) => ({ ...item, selected: false })))
    const before = useCanvasStore.getState().nodes
    useCanvasStore.getState().selectNodes([])
    expect(useCanvasStore.getState().nodes).toBe(before)

    useCanvasStore.getState().selectNodes(['a'])
    const after = useCanvasStore.getState().nodes
    expect(after).not.toBe(before)
    expect(after[0]?.selected).toBe(true)
    expect(after[1]).toBe(before[1])
  })
})

describe('生成参数恢复', () => {
  it('服务端返回数字 duration 时恢复为原档位字符串', () => {
    reset([])
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas',
      name: '画布',
      version: 4,
      viewport: {},
      nodes: [{
        id: 'video-1', kind: 'video', title: '视频', status: 'failed', x: 0, y: 0,
        params: { duration: 10, ratio: '9:16', resolution: '720' },
      }],
      edges: [],
      groups: [],
    } as never)

    expect(useCanvasStore.getState().nodes[0]?.data.duration).toBe('10')
    expect(useCanvasStore.getState().nodes[0]?.data.ratio).toBe('9:16')
    expect(useCanvasStore.getState().nodes[0]?.data.resolution).toBe('720')
  })
})

describe('自动布局', () => {
  it('两个以上选中节点只用内部边整理，未选节点不动，一次 Undo/Redo 恢复节点与分组框', () => {
    const a = {
      ...node('a', {
        prompt: '保留提示词', modelId: 'model-a', assetId: 'asset-a', status: 'succeeded',
      }, { x: 500, y: 500 }),
      selected: true,
      measured: { width: 400, height: 200 },
    }
    const b = {
      ...node('b', { prompt: '保留 b' }, { x: 900, y: 100 }),
      selected: true,
      measured: { width: 300, height: 300 },
    }
    const keep = node('keep', { taskId: 'task-keep', status: 'running' }, { x: 50, y: 60 })
    const legacy = { id: 'legacy', name: '旧分组', x: 1, y: 2, w: 3, h: 4, memberIds: [] }
    reset(
      [a, b, keep],
      [edge('inside', 'a', 'b'), edge('incoming', 'keep', 'a'), edge('outgoing', 'a', 'keep')],
      [
        { id: 'g1', name: '显式分组', x: 0, y: 0, w: 10, h: 10, memberIds: ['a', 'b', 'keep'] },
        legacy,
      ],
    )
    const beforeNodes = useCanvasStore.getState().nodes
    const beforeData = beforeNodes.map((item) => item.data)
    const beforeEdges = useCanvasStore.getState().edges

    const result = useCanvasStore.getState().autoLayout()

    expect(result).toEqual({ changed: true, hadCycle: false, nodeIds: ['a', 'b'] })
    const laidOut = useCanvasStore.getState()
    expect(laidOut.nodes[0].position).toEqual({ x: 500, y: 100 })
    expect(laidOut.nodes[1].position).toEqual({ x: 996, y: 100 })
    expect(laidOut.nodes[2]).toBe(keep)
    expect(laidOut.nodes.map((item) => item.data)).toEqual(beforeData)
    expect(laidOut.nodes[0].selected).toBe(true)
    expect(laidOut.nodes[1].selected).toBe(true)
    expect(laidOut.edges).toBe(beforeEdges)
    expect(laidOut.groups[0]).toEqual({
      id: 'g1', name: '显式分组', memberIds: ['a', 'b', 'keep'],
      x: 18, y: 28, w: 1310, h: 484,
    })
    expect(laidOut.groups[1]).toBe(legacy)
    expect(laidOut.dirty).toBe(true)
    expect(laidOut.canUndo).toBe(true)

    laidOut.undo()
    const undone = useCanvasStore.getState()
    expect(undone.nodes.map((item) => item.position)).toEqual([
      { x: 500, y: 500 }, { x: 900, y: 100 }, { x: 50, y: 60 },
    ])
    expect(undone.groups[0]).toMatchObject({ x: 0, y: 0, w: 10, h: 10 })
    expect(undone.groups[1]).toEqual(legacy)
    expect(undone.canUndo).toBe(false)
    expect(undone.canRedo).toBe(true)

    undone.redo()
    expect(useCanvasStore.getState().nodes.map((item) => item.position)).toEqual([
      { x: 500, y: 100 }, { x: 996, y: 100 }, { x: 50, y: 60 },
    ])
    expect(useCanvasStore.getState().groups[0]).toMatchObject({ x: 18, y: 28, w: 1310, h: 484 })
    expect(useCanvasStore.getState().canUndo).toBe(true)
    expect(useCanvasStore.getState().canRedo).toBe(false)
  })

  it('不足两个选中节点时整理全图', () => {
    reset([
      { ...node('a', {}, { x: 100, y: 100 }), selected: true },
      node('b', {}, { x: 800, y: 800 }),
      node('c', {}, { x: 900, y: 900 }),
    ], [edge('e1', 'a', 'b')])

    const result = useCanvasStore.getState().autoLayout()

    expect(result.nodeIds).toEqual(['a', 'b', 'c'])
    expect(useCanvasStore.getState().nodes.map((item) => item.position)).toEqual([
      { x: 100, y: 100 },
      { x: 100 + 350 + 96, y: 100 },
      { x: 100, y: 100 + 420 + 56 },
    ])
  })

  it('已排好时完全不写图、不置脏、不新增历史', () => {
    reset([
      node('a', {}, { x: 400, y: 400 }),
      node('b', {}, { x: 900, y: 900 }),
    ], [edge('e1', 'a', 'b')], [
      { id: 'g1', name: '组', x: 0, y: 0, w: 10, h: 10, memberIds: ['a', 'b'] },
    ])
    expect(useCanvasStore.getState().autoLayout().changed).toBe(true)
    useCanvasStore.getState().beginSession()
    useCanvasStore.setState({ dirty: false })
    const before = useCanvasStore.getState()

    const result = before.autoLayout()

    const after = useCanvasStore.getState()
    expect(result.changed).toBe(false)
    expect(after.nodes).toBe(before.nodes)
    expect(after.edges).toBe(before.edges)
    expect(after.groups).toBe(before.groups)
    expect(after.dirty).toBe(false)
    expect(after.canUndo).toBe(false)
    expect(after.canRedo).toBe(false)
  })

  it('单节点和空图安全，环路只报告并保留原边', () => {
    reset([])
    expect(useCanvasStore.getState().autoLayout()).toEqual({
      changed: false, hadCycle: false, nodeIds: [],
    })
    reset([node('only', {}, { x: 10, y: 20 })])
    expect(useCanvasStore.getState().autoLayout().changed).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(false)

    const edges = [edge('self', 'a', 'a'), edge('ab', 'a', 'b'), edge('ba', 'b', 'a')]
    reset([node('a'), node('b')], edges)
    const result = useCanvasStore.getState().autoLayout()
    expect(result.hadCycle).toBe(true)
    expect(result.changed).toBe(true)
    expect(useCanvasStore.getState().edges).toBe(edges)
  })
})

describe('复制 / 粘贴 / 重复', () => {
  it('复制两个相连节点，粘贴后内部连线一起重映射', () => {
    reset([node('a'), node('b')], [edge('e1', 'a', 'b')])
    expect(useCanvasStore.getState().copySelection(['a', 'b'])).toBe(2)
    const added = useCanvasStore.getState().pasteClipboard()

    expect(added).toBe(2)
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(4)
    const pasted = state.nodes.slice(2)
    expect(pasted.map((n) => n.id)).not.toContain('a')
    expect(pasted.map((n) => n.id)).not.toContain('b')
    expect(state.edges).toHaveLength(2)
    const newEdge = state.edges[1]
    expect(newEdge.source).toBe(pasted[0].id)
    expect(newEdge.target).toBe(pasted[1].id)
    // 偏移量生效
    expect(pasted[0].position.x).toBe(40)
  })

  it('跨选区的边不会被复制出来变成悬空线', () => {
    reset([node('a'), node('b')], [edge('e1', 'a', 'b')])
    useCanvasStore.getState().copySelection(['a'])
    useCanvasStore.getState().pasteClipboard()
    const state = useCanvasStore.getState()
    expect(state.edges).toHaveLength(1)
    expect(state.edges[0].id).toBe('e1')
  })

  it('只有整组成员被选中时才复制分组', () => {
    reset(
      [node('a'), node('b'), node('c')],
      [],
      [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] }],
    )
    useCanvasStore.getState().copySelection(['a'])
    expect(useCanvasStore.getState().clipboard?.groups).toHaveLength(0)

    useCanvasStore.getState().copySelection(['a', 'b'])
    expect(useCanvasStore.getState().clipboard?.groups).toHaveLength(1)
    useCanvasStore.getState().pasteClipboard()
    const groups = useCanvasStore.getState().groups
    expect(groups).toHaveLength(2)
    expect(groups[1].memberIds).toHaveLength(2)
    expect(groups[1].memberIds).not.toEqual(['a', 'b'])
  })

  it('粘贴清执行态：不带任务 id，有产物才标记成功', () => {
    reset([
      node('a', { status: 'running', taskId: 'task-9' }),
      node('b', { status: 'succeeded', assetId: 'asset-1' }),
    ])
    useCanvasStore.getState().copySelection(['a', 'b'])
    useCanvasStore.getState().pasteClipboard()
    const pasted = useCanvasStore.getState().nodes.slice(2)
    expect(pasted[0].data.status).toBe('idle')
    expect(pasted[0].data.taskId).toBeUndefined()
    expect(pasted[1].data.status).toBe('succeeded')
    expect(pasted[1].data.assetId).toBe('asset-1')
  })

  it('重复（Ctrl+D）只产生一条历史，并选中新节点', () => {
    reset([node('a')])
    const added = useCanvasStore.getState().duplicateSelection(['a'])
    expect(added).toBe(1)
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(2)
    const selected = state.nodes.filter((n) => n.selected)
    expect(selected).toHaveLength(1)
    expect(selected[0].id).not.toBe('a')

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('空剪贴板粘贴会给出提示而不是静默什么都不做', () => {
    reset([node('a')])
    expect(useCanvasStore.getState().pasteClipboard()).toBe(0)
    expect(useCanvasStore.getState().connectionNotice).toContain('剪贴板是空的')
  })

  it('连续粘贴会累积偏移', () => {
    reset([node('a')])
    useCanvasStore.getState().copySelection(['a'])
    useCanvasStore.getState().pasteClipboard()
    useCanvasStore.getState().pasteClipboard()
    const xs = useCanvasStore.getState().nodes.slice(1).map((n) => n.position.x)
    expect(xs).toEqual([40, 80])
  })
})

describe('改名 / 批删 / 断线重连', () => {
  it('节点改名可撤销', () => {
    reset([node('a')])
    useCanvasStore.getState().renameNode('a', '  主角图  ')
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('主角图')
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('a')
  })

  it('空标题与长标题的处理', () => {
    reset([node('a')])
    useCanvasStore.getState().renameNode('a', '   ')
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('a')
    useCanvasStore.getState().renameNode('a', 'x'.repeat(200))
    expect(useCanvasStore.getState().nodes[0].data.title).toHaveLength(80)
  })

  it('批量删除拦截活动任务，其余照删并给出原因', () => {
    reset([
      node('a'),
      node('b', { status: 'running', taskId: 'task-1' }),
    ])
    const result = useCanvasStore.getState().deleteNodes(['a', 'b'])
    expect(result.deleted).toBe(1)
    expect(result.blocked).toEqual(['b'])
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['b'])
    expect(useCanvasStore.getState().connectionNotice).toContain('正在生成')
  })

  it('删除键删除活动任务节点同样被拦下', () => {
    reset([node('b', { status: 'queued', taskId: 'task-2' })])
    useCanvasStore.getState().onNodesChange([{ type: 'remove', id: 'b' }])
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().connectionNotice).toContain('正在生成')
  })

  it('断线并撤销', () => {
    reset([node('a'), node('b')], [edge('e1', 'a', 'b')])
    useCanvasStore.getState().deleteEdge('e1')
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().edges).toHaveLength(1)
  })

  it('重连：换端点成功，撞墙（环路/重复/自连）被拒', () => {
    reset([node('a'), node('b'), node('c', { kind: 'text' })], [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')])

    expect(useCanvasStore.getState().reconnectEdge('e1', { source: 'a', target: 'c' }).ok).toBe(true)
    expect(useCanvasStore.getState().edges.find((e) => e.id === 'e1')).toMatchObject({ source: 'a', target: 'c' })

    // 改成自连
    expect(useCanvasStore.getState().reconnectEdge('e1', { source: 'a', target: 'a' }).ok).toBe(false)
    // 与 e2 重复（b→c）
    expect(useCanvasStore.getState().reconnectEdge('e1', { source: 'b', target: 'c' }).ok).toBe(false)
    expect(useCanvasStore.getState().connectionNotice).toContain('已经连接')
  })
})

describe('导入与模板', () => {
  const graph = () => ({
    nodes: [
      { id: 'n1', kind: 'text', title: '文案', x: 10, y: 20, status: 'idle', params: { prompt: '写点东西' }, asset_id: null },
      { id: 'n2', kind: 'image', title: '出图', x: 400, y: 20, status: 'succeeded', params: {}, asset_id: 'asset-1' },
    ],
    edges: [{ id: 'g-e1', source: 'n1', target: 'n2' }],
    groups: [{ id: 'g1', name: '分组', x: 0, y: 0, w: 800, h: 400, member_ids: ['n1', 'n2'] }],
  })

  it('追加导入一次撤销即可全部撤回', () => {
    reset([node('a')])
    const result = useCanvasStore.getState().insertGraph(graph(), 'append')
    expect(result.added).toBe(2)
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    expect(useCanvasStore.getState().groups).toHaveLength(1)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
  })

  it('替换导入遇活动任务整体拒绝，画布零修改', () => {
    reset([node('a', { status: 'running', taskId: 'task-1' })])
    const result = useCanvasStore.getState().insertGraph(graph(), 'replace')
    expect(result).toMatchObject({ added: 0, blocked: ['a'] })
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    expect(useCanvasStore.getState().connectionNotice).toContain('不能替换')
  })

  it('模板缺模型时明确失败并给中文原因，画布零修改', () => {
    reset([node('a')])
    const result = useCanvasStore.getState().insertTemplate('text-image-video', { x: 0, y: 0 })
    expect(result.ok).toBe(false)
    expect(result.missing).toEqual(['image', 'video'])
    expect(result.message).toContain('还没有配置')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('模板有模型时插入可用链条并预填模型', () => {
    reset([node('a')])
    useCanvasStore.setState({
      models: [
        { uid: 'img-1', id: 'img-1', provider: 'p', display_name: '出图', kind: 'image', credit_rate: 1, supports_reference: false },
        { uid: 'vid-1', id: 'vid-1', provider: 'p', display_name: '视频', kind: 'video', credit_rate: 1, supports_reference: false },
      ],
    })
    const result = useCanvasStore.getState().insertTemplate('text-image-video', { x: 0, y: 0 })
    expect(result.ok).toBe(true)
    expect(result.added).toBe(3)
    const added = useCanvasStore.getState().nodes.slice(1)
    expect(added.map((n) => n.data.kind)).toEqual(['text', 'image', 'video'])
    expect(added[1].data.modelId).toBe('img-1')
    expect(added[2].data.modelId).toBe('vid-1')

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })
})

describe('导入的会话绑定与容量预检', () => {
  const flow = (nodeCount = 2) => JSON.stringify({
    schema: 'huabu.canvas/1',
    origin: { server: 'http://test:8000', userId: 'user-a' },
    canvas: { name: '流程', viewport: { x: 0, y: 0, zoom: 1 } },
    graph: {
      nodes: Array.from({ length: nodeCount }, (_, i) => ({
        id: `n${i}`, kind: 'text', title: `节点 ${i}`, x: i * 400, y: 0, status: 'idle',
        params: {}, asset_id: i === 0 ? 'asset-1' : null,
      })),
      edges: [], groups: [],
    },
    materials: { assetIds: [] },
  })

  it('归属查询期间换画布：导入取消，画布未改动、不产生历史', async () => {
    reset([node('a')])
    let release!: (value: boolean) => void
    const { validateAssets } = await import('@/api/client')
    vi.mocked(validateAssets).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve([])
    }) as never)

    const pendingPreview = useCanvasStore.getState().previewImport(flow())
    await vi.waitFor(() => expect(validateAssets).toHaveBeenCalled())

    // 查询还没回来就切了画布
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'other', name: 'B', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
    } as never)
    release(true)

    const preview = await pendingPreview
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const result = useCanvasStore.getState().applyImport(preview.preview, 'append')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('切换了画布或账号')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('追加后节点数会超过 500 时零修改、不产生历史', async () => {
    const many = Array.from({ length: 500 }, (_, i) => node(`keep-${i}`))
    reset(many)
    const preview = await useCanvasStore.getState().previewImport(flow(2))
    if (!preview.ok) throw new Error('预览失败')
    const result = useCanvasStore.getState().applyImport(preview.preview, 'append')

    expect(result.ok).toBe(false)
    expect(result.reason).toContain('500')
    expect(useCanvasStore.getState().nodes).toHaveLength(500)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('合并后保存体积超限时零修改', async () => {
    reset([node('a', { prompt: 'x'.repeat(1_000_000) })])
    const preview = await useCanvasStore.getState().previewImport(flow(2))
    if (!preview.ok) throw new Error('预览失败')
    // 把导入内容也撑大：单份文件合法，合并后才超限
    const bloated = preview.preview.plan.graph.nodes.map((item, index) => ({
      ...item, params: { prompt: 'y'.repeat(1_500_000) }, id: `big-${index}`,
    }))
    const result = useCanvasStore.getState().applyImport(
      { ...preview.preview, plan: { ...preview.preview.plan, graph: { ...preview.preview.plan.graph, nodes: bloated } } },
      'append',
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('保存上限')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('替换导入遇活动任务在 applyImport 层同样拒绝', async () => {
    reset([node('busy', { status: 'running', taskId: 'task-1' })])
    const preview = await useCanvasStore.getState().previewImport(flow())
    if (!preview.ok) throw new Error('预览失败')
    const result = useCanvasStore.getState().applyImport(preview.preview, 'replace')
    expect(result.ok).toBe(false)
    expect(result.blocked).toEqual(['busy'])
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['busy'])
  })

  it('正常追加成功后可以一次撤销撤回', async () => {
    reset([node('a')])
    const preview = await useCanvasStore.getState().previewImport(flow(2))
    if (!preview.ok) throw new Error('预览失败')
    const result = useCanvasStore.getState().applyImport(preview.preview, 'append')
    expect(result).toMatchObject({ ok: true, added: 2 })
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
  })
})

describe('拖入素材不跨 await 持有编辑事务', () => {
  const png = (name = 'a.png') => new File(['x'], name, { type: 'image/png' })

  it('拖入剧本文档：落成文本节点，assetId 是全文、提示词只填前 4000 字', async () => {
    reset([node('a')])
    const { uploadDocument } = await import('@/api/uploadDocument')
    const head = '剧本正文'.repeat(1000)
    vi.mocked(uploadDocument).mockResolvedValueOnce({
      asset_id: 'doc-1',
      kind: 'text',
      mime: 'text/plain; charset=utf-8',
      bytes: 36000,
      filename: '第一集.txt',
      chars: 12000,
      encoding: 'gb18030',
      head,
    })

    const result = await useCanvasStore
      .getState()
      .dropAssets([new File(['剧本正文'], '第一集.txt', { type: 'text/plain' })], { x: 0, y: 0 })

    expect(result.inserted).toBe(1)
    const state = useCanvasStore.getState()
    const inserted = state.nodes[1]
    expect(inserted.type).toBe('text')
    expect(inserted.data.assetId).toBe('doc-1')
    expect(inserted.data.prompt).toBe(head)
    expect(inserted.data.title).toContain('文档')
    // 提示里必须有两个数字：正文总字数、提示词装了多少 —— 否则用户以为生成用的是全文
    expect(result.documentNote).toContain('12000')
    expect(result.documentNote).toContain('4000')

    // 整批一条历史：撤销一次节点就没了
    state.undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
  })

  it('文档上传失败：不插节点，原因如实带出', async () => {
    reset([node('a')])
    const { uploadDocument } = await import('@/api/uploadDocument')
    vi.mocked(uploadDocument).mockRejectedValueOnce(new Error('这看起来是 ZIP 容器（docx / xlsx / pptx / epub）文件，不是纯文本；请另存为 txt/md 后再上传'))

    const result = await useCanvasStore
      .getState()
      .dropAssets([new File(['PK'], '剧本.txt', { type: 'text/plain' })], { x: 0, y: 0 })

    expect(result.inserted).toBe(0)
    expect(result.skipped[0].reason).toContain('请另存为 txt/md')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
  })

  it('上传途中切到 B：不插入、不写任何历史，Ctrl+Z 不会把 A 的内容带回 B', async () => {
    reset([node('a')])
    const { uploadImage } = await import('@/api/client')
    let finish!: (value: { asset_id: string }) => void
    vi.mocked(uploadImage).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ asset_id: 'asset-1' } as never)
    }) as never)

    const pending = useCanvasStore.getState().dropAssets([png()], { x: 0, y: 0 })
    await vi.waitFor(() => expect(uploadImage).toHaveBeenCalled())

    // 上传还没回来就切到 B
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'other', name: 'B', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
    } as never)
    finish!({ asset_id: 'asset-1' })
    const result = await pending

    expect(result.aborted).toBe(true)
    expect(result.inserted).toBe(0)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('上传等待期间的另一处编辑可以单独撤销（不被吞进同一条历史）', async () => {
    reset([node('a')])
    const { uploadImage } = await import('@/api/client')
    let finish!: () => void
    vi.mocked(uploadImage).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ asset_id: 'asset-1' } as never)
    }) as never)

    const pending = useCanvasStore.getState().dropAssets([png()], { x: 0, y: 0 })
    await vi.waitFor(() => expect(uploadImage).toHaveBeenCalled())

    // 等待期间用户改名（应当成为独立一步历史）
    useCanvasStore.getState().renameNode('a', '上传中改的名')
    finish!()
    await pending

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(2)
    expect(state.nodes[1].id.startsWith('image-')).toBe(true)
    // 步骤一：撤销掉拖入的节点
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    // 步骤二：再撤销改名
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('a')
  })

  it('同号重新登录（新世代）也会中止，且不写历史', async () => {
    reset([node('a')])
    const { uploadImage } = await import('@/api/client')
    let finish!: () => void
    vi.mocked(uploadImage).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ asset_id: 'asset-1' } as never)
    }) as never)

    const pending = useCanvasStore.getState().dropAssets([png()], { x: 0, y: 0 })
    await vi.waitFor(() => expect(uploadImage).toHaveBeenCalled())
    useCanvasStore.getState().beginSession()
    finish!()

    const result = await pending
    expect(result.aborted).toBe(true)
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('正常拖入：整批只产生一条历史', async () => {
    reset([node('a')])
    const { uploadImage } = await import('@/api/client')
    let n = 0
    vi.mocked(uploadImage).mockImplementation(async () => ({ asset_id: `asset-${++n}` } as never))

    const result = await useCanvasStore.getState().dropAssets([png('a.png'), png('b.png')], { x: 0, y: 0 })
    expect(result.inserted).toBe(2)
    expect(useCanvasStore.getState().nodes).toHaveLength(3)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n2) => n2.id)).toEqual(['a'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('删除入口统一原子化', () => {
  it('无忙碌节点的原生 Delete：节点+边+分组成员一起删，一次撤销全部回来', () => {
    reset(
      [node('a'), node('b'), node('c')],
      [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')],
      [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] }],
    )
    useCanvasStore.getState().onNodesChange([{ type: 'remove', id: 'a' }])

    const afterDelete = useCanvasStore.getState()
    expect(afterDelete.nodes.map((n) => n.id)).toEqual(['b', 'c'])
    expect(afterDelete.edges.map((e) => e.id)).toEqual(['e2'])
    expect(afterDelete.groups[0].memberIds).toEqual(['b'])

    useCanvasStore.getState().undo()
    const restored = useCanvasStore.getState()
    expect(restored.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c'])
    expect(restored.edges.map((e) => e.id).sort()).toEqual(['e1', 'e2'])
    expect(restored.groups[0].memberIds).toEqual(['a', 'b'])
  })

  it('忙闲混合删除：只删空闲的（含边与成员），一次撤销恢复', () => {
    reset(
      [node('a'), node('busy', { status: 'running', taskId: 't1' })],
      [edge('e1', 'a', 'busy')],
      [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'busy'] }],
    )
    useCanvasStore.getState().onNodesChange([
      { type: 'remove', id: 'a' },
      { type: 'remove', id: 'busy' },
    ])

    const state = useCanvasStore.getState()
    expect(state.nodes.map((n) => n.id)).toEqual(['busy'])
    expect(state.edges).toHaveLength(0)
    expect(state.groups[0].memberIds).toEqual(['busy'])
    expect(state.connectionNotice).toContain('正在生成')

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id).sort()).toEqual(['a', 'busy'])
    expect(useCanvasStore.getState().edges.map((e) => e.id)).toEqual(['e1'])
  })

  it('只删忙碌节点：图完全不动，也不产生历史', () => {
    reset([node('busy', { status: 'queued', taskId: 't1' })], [edge('e1', 'busy', 'busy')])
    useCanvasStore.getState().onNodesChange([{ type: 'remove', id: 'busy' }])
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['busy'])
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('纯 UI 变化不置脏', () => {
  it('点选节点与尺寸测量不改变 dirty、不产生历史', () => {
    reset([node('a')])
    useCanvasStore.setState({ dirty: false })
    useCanvasStore.getState().onNodesChange([{ type: 'select', id: 'a', selected: true }])
    useCanvasStore.getState().onNodesChange([{ type: 'dimensions', id: 'a', dimensions: { width: 350, height: 220 } }])
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('已经 dirty 时点选不清掉真正的改动', () => {
    reset([node('a')])
    useCanvasStore.setState({ dirty: true })
    useCanvasStore.getState().onNodesChange([{ type: 'select', id: 'a', selected: true }])
    expect(useCanvasStore.getState().dirty).toBe(true)
  })

  it('选中连线不置脏；拖动位置仍然算改动', () => {
    reset([node('a'), node('b')], [edge('e1', 'a', 'b')])
    useCanvasStore.setState({ dirty: false })
    useCanvasStore.getState().onEdgesChange([{ type: 'select', id: 'e1', selected: true }])
    expect(useCanvasStore.getState().dirty).toBe(false)

    useCanvasStore.getState().onNodesChange([{ type: 'position', id: 'a', position: { x: 30, y: 0 } }])
    expect(useCanvasStore.getState().dirty).toBe(true)
  })
})

describe('导入必须重新生成 id（追加到同一画布也不能覆盖原节点）', () => {
  const sourceGraph = () => ({
    nodes: [
      { id: 'demo-text', kind: 'text', title: 'demo-text', x: 0, y: 0, status: 'succeeded', params: { prompt: '原始提示词', model_id: 'm1' }, asset_id: 'text-asset' },
      { id: 'demo-image', kind: 'image', title: 'demo-image', x: 400, y: 0, status: 'succeeded', params: { prompt: '出图提示词', model_id: 'm2' }, asset_id: 'image-asset' },
      { id: 'demo-video', kind: 'video', title: 'demo-video', x: 800, y: 0, status: 'succeeded', params: { prompt: '视频提示词', model_id: 'm3' }, asset_id: 'video-asset' },
    ],
    edges: [
      { id: 'demo-e1', source: 'demo-text', target: 'demo-image' },
      { id: 'demo-e2', source: 'demo-image', target: 'demo-video' },
    ],
    groups: [{ id: 'demo-g1', name: '成片流程', x: 0, y: 0, w: 1200, h: 400, member_ids: ['demo-text', 'demo-image', 'demo-video'] }],
  })

  const toFlowText = (schema: 'huabu.canvas/1' | 'huabu.draft/1') => JSON.stringify(schema === 'huabu.canvas/1'
    ? {
        schema, origin: { server: 'http://test:8000', userId: 'user-a' },
        canvas: { name: '源画布', viewport: { x: 0, y: 0, zoom: 1 } },
        graph: sourceGraph(), materials: { assetIds: ['text-asset', 'image-asset', 'video-asset'] },
      }
    : {
        schema, canvasId: 'canvas-1', server: 'http://test:8000', userId: 'user-a',
        baseVersion: 3, savedAt: Date.now(), viewport: { x: 0, y: 0, zoom: 1 },
        nodes: sourceGraph().nodes, edges: sourceGraph().edges, groups: sourceGraph().groups,
      })

  /** 已经把源画布内容放回当前画布（模拟"导入到同一原画布"） */
  const loadSourceIntoCanvas = () => {
    useCanvasStore.setState({
      nodes: [
        node('demo-text', { prompt: '原始提示词', modelId: 'm1', assetId: 'text-asset', status: 'succeeded' }),
        node('demo-image', { prompt: '出图提示词', modelId: 'm2', assetId: 'image-asset', status: 'succeeded' }),
        node('demo-video', { prompt: '视频提示词', modelId: 'm3', assetId: 'video-asset', status: 'succeeded' }),
      ],
      edges: [
        { id: 'demo-e1', source: 'demo-text', target: 'demo-image' },
        { id: 'demo-e2', source: 'demo-image', target: 'demo-video' },
      ],
      groups: [{ id: 'demo-g1', name: '成片流程', x: 0, y: 0, w: 1200, h: 400, memberIds: ['demo-text', 'demo-image', 'demo-video'] }],
      canvasId: 'canvas-1', version: 3, dirty: false,
    })
    useCanvasStore.getState().beginSession()
  }

  for (const schema of ['huabu.canvas/1', 'huabu.draft/1'] as const) {
    it(`${schema}：追加到同一画布得到 6 个唯一节点、4 条唯一边，原节点提示词与产物不被覆盖`, async () => {
      loadSourceIntoCanvas()
      const preview = await useCanvasStore.getState().previewImport(toFlowText(schema))
      if (!preview.ok) throw new Error('预览失败')
      const result = useCanvasStore.getState().applyImport(preview.preview, 'append')
      expect(result).toMatchObject({ ok: true, added: 3 })

      const state = useCanvasStore.getState()
      expect(state.nodes).toHaveLength(6)
      expect(new Set(state.nodes.map((n) => n.id)).size).toBe(6)
      expect(state.edges).toHaveLength(4)
      expect(new Set(state.edges.map((e) => e.id)).size).toBe(4)

      // 原节点的提示词/产物/状态原样保留（没有被导入的同 id 覆盖）
      for (const [id, prompt, asset] of [
        ['demo-text', '原始提示词', 'text-asset'],
        ['demo-image', '出图提示词', 'image-asset'],
        ['demo-video', '视频提示词', 'video-asset'],
      ] as const) {
        const original = state.nodes.find((n) => n.id === id)
        expect(original?.data.prompt).toBe(prompt)
        expect(original?.data.assetId).toBe(asset)
      }

      // 内部边引用的是新节点，不与原边重复
      const newIds = new Set(state.nodes.filter((n) => !n.id.startsWith('demo-')).map((n) => n.id))
      expect(newIds.size).toBe(3)
      const inboundNewEdges = state.edges.filter((e) => newIds.has(e.source) || newIds.has(e.target))
      expect(inboundNewEdges).toHaveLength(2)
      for (const edge of inboundNewEdges) {
        expect(newIds.has(edge.source)).toBe(true)
        expect(newIds.has(edge.target)).toBe(true)
      }

      // 分组：原组仍是原成员，新组的成员全部是新 id
      expect(state.groups).toHaveLength(2)
      expect(state.groups[0].memberIds.sort()).toEqual(['demo-image', 'demo-text', 'demo-video'])
      expect(state.groups[1].memberIds.every((id) => newIds.has(id))).toBe(true)
      expect(state.groups[1].memberIds).toHaveLength(3)
    })
  }

  it('同一份文件连续追加两次：9 个唯一节点，id 不复用', async () => {
    loadSourceIntoCanvas()
    for (let round = 0; round < 2; round++) {
      const preview = await useCanvasStore.getState().previewImport(toFlowText('huabu.canvas/1'))
      if (!preview.ok) throw new Error('预览失败')
      expect(useCanvasStore.getState().applyImport(preview.preview, 'append')).toMatchObject({ ok: true, added: 3 })
    }
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(9)
    expect(new Set(state.nodes.map((n) => n.id)).size).toBe(9)
    expect(state.edges).toHaveLength(6)
  })

  it('替换模式同样重映射：原 3 个节点被 3 个新 id 取代，原 id 不再存在', async () => {
    loadSourceIntoCanvas()
    const preview = await useCanvasStore.getState().previewImport(toFlowText('huabu.canvas/1'))
    if (!preview.ok) throw new Error('预览失败')
    expect(useCanvasStore.getState().applyImport(preview.preview, 'replace')).toMatchObject({ ok: true })

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(3)
    expect(state.nodes.some((n) => n.id.startsWith('demo-'))).toBe(false)
    expect(state.groups).toHaveLength(1)
    expect(state.groups[0].memberIds.every((id) => state.nodes.some((n) => n.id === id))).toBe(true)
  })

  it('一次撤销把追加的 3 个节点、2 条边与 1 个分组全部撤回', async () => {
    loadSourceIntoCanvas()
    const preview = await useCanvasStore.getState().previewImport(toFlowText('huabu.canvas/1'))
    if (!preview.ok) throw new Error('预览失败')
    useCanvasStore.getState().applyImport(preview.preview, 'append')

    useCanvasStore.getState().undo()
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(3)
    expect(state.nodes.map((n) => n.id).sort()).toEqual(['demo-image', 'demo-text', 'demo-video'])
    expect(state.edges).toHaveLength(2)
    expect(state.groups).toHaveLength(1)
  })

  it('预算拒绝时原图与历史都不动', async () => {
    loadSourceIntoCanvas()
    const many = Array.from({ length: 499 }, (_, i) => node(`keep-${i}`))
    useCanvasStore.setState({ nodes: [...useCanvasStore.getState().nodes, ...many], canUndo: false })
    const preview = await useCanvasStore.getState().previewImport(toFlowText('huabu.canvas/1'))
    if (!preview.ok) throw new Error('预览失败')
    const result = useCanvasStore.getState().applyImport(preview.preview, 'append')
    expect(result.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(502)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})
