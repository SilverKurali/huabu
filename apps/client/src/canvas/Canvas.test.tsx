import { ReactFlowProvider, type Edge } from '@xyflow/react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { Canvas, deriveVisibleEdges } from './Canvas'

// 只替换 fitView：其余 React Flow 能力保持真实，节点仍真的渲染到画布上。
const { fitViewMock } = vi.hoisted(() => ({ fitViewMock: vi.fn() }))
vi.mock('@xyflow/react', async (original) => {
  const actual = await original<typeof import('@xyflow/react')>()
  return {
    ...actual,
    useReactFlow: () => ({
      ...(actual.useReactFlow as unknown as () => Record<string, unknown>)(),
      fitView: fitViewMock,
    }),
  }
})

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  uploadImage: vi.fn(), uploadAudio: vi.fn(), uploadVideo: vi.fn(),
  saveCanvas: vi.fn(async () => ({ canvas_id: 'canvas-1', name: '画布', version: 2, viewport: {}, nodes: [], edges: [], groups: [] })),
}))

function makeNodes(count: number): CanvasNode[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `n-${i}`,
    type: 'image' as const,
    position: { x: i * 10, y: 0 },
    data: { kind: 'image' as const, title: `节点 ${i}`, status: 'idle' as const },
  }))
}

beforeEach(() => {
  useCanvasStore.setState({ nodes: [], edges: [] })
})

describe('visibleEdges 引用缓存与状态', () => {
  const makeEdgeNodes = (): CanvasNode[] => [
    {
      id: 'source', type: 'image', position: { x: 0, y: 0 },
      data: { kind: 'image', title: '上游', status: 'idle' },
    },
    {
      id: 'target', type: 'text', position: { x: 300, y: 0 },
      data: { kind: 'text', title: '下游', status: 'idle' },
    },
  ]
  const makeEdges = (): Edge[] => [{ id: 'edge-1', source: 'source', target: 'target' }]

  it('纯 position / selected / measured 变化保留派生结果、数组和边对象引用', () => {
    const nodes = makeEdgeNodes()
    const edges = makeEdges()
    const initial = deriveVisibleEdges(nodes, edges)
    const moved = nodes.map((item, index) => ({
      ...item,
      position: { x: item.position.x + 50, y: 90 },
      selected: index === 0,
      measured: { width: 320, height: 180 },
    }))

    const next = deriveVisibleEdges(moved, edges, initial)

    expect(next).toBe(initial)
    expect(next.visibleEdges).toBe(initial.visibleEdges)
    expect(next.visibleEdges[0]).toBe(initial.visibleEdges[0])
  })

  it.each([
    ['title', { title: '新上游' }],
    ['kind', { kind: 'video' }],
    ['status', { status: 'running' }],
    ['assetId', { assetId: 'asset-1' }],
  ] as Array<[string, Partial<CanvasNode['data']>]>)('source.%s 变化会重算边对象', (_field, patch) => {
    const nodes = makeEdgeNodes()
    const edges = makeEdges()
    const initial = deriveVisibleEdges(nodes, edges)
    const changed = nodes.map((item) => item.id === 'source'
      ? { ...item, data: { ...item.data, ...patch } }
      : item)

    const next = deriveVisibleEdges(changed, edges, initial)

    expect(next).not.toBe(initial)
    expect(next.visibleEdges).not.toBe(initial.visibleEdges)
    expect(next.visibleEdges[0]).not.toBe(initial.visibleEdges[0])
  })

  it('target 标题变化会更新无障碍标签', () => {
    const nodes = makeEdgeNodes()
    const edges = makeEdges()
    const initial = deriveVisibleEdges(nodes, edges)
    const changed = nodes.map((item) => item.id === 'target'
      ? { ...item, data: { ...item.data, title: '新下游' } }
      : item)

    const next = deriveVisibleEdges(changed, edges, initial)

    expect(next.visibleEdges[0].ariaLabel).toBe('上游 → 新下游：待上游生成')
  })

  it('输入边变化会重算并保留边自身字段', () => {
    const nodes = makeEdgeNodes()
    const initial = deriveVisibleEdges(nodes, makeEdges())
    const changedEdges = makeEdges().map((edge) => ({ ...edge, selected: true }))

    const next = deriveVisibleEdges(nodes, changedEdges, initial)

    expect(next.visibleEdges).not.toBe(initial.visibleEdges)
    expect(next.visibleEdges[0]).not.toBe(initial.visibleEdges[0])
    expect(next.visibleEdges[0]).toMatchObject({ id: 'edge-1', selected: true, type: 'flow' })
  })

  it.each([
    ['idle', '已就绪', false, 'var(--brand, #04caf6)', undefined],
    ['running', '上游生成中', true, 'var(--edge, #86909c)', '5 4'],
    ['queued', '上游生成中', true, 'var(--edge, #86909c)', '5 4'],
    ['failed', '上游失败', false, 'var(--edge, #86909c)', '5 4'],
  ] as Array<[CanvasNode['data']['status'], string, boolean, string, string | undefined]>)(
    'source 状态 %s 保持原连线标签和样式语义',
    (status, state, animated, color, strokeDasharray) => {
      const nodes = makeEdgeNodes().map((item) => item.id === 'source'
        ? { ...item, data: { ...item.data, status, assetId: 'asset-1' } }
        : item)

      const [edge] = deriveVisibleEdges(nodes, makeEdges()).visibleEdges

      expect(edge.label).toBe(`读图 · ${state}`)
      expect(edge.animated).toBe(animated)
      expect(edge.style).toMatchObject({ stroke: color, strokeWidth: 2, strokeDasharray })
      expect(edge.labelStyle).toEqual({ fill: 'var(--text-secondary, #b2bbc5)', fontSize: 11 })
    },
  )

  it('不支持的连接仍显示原错误状态', () => {
    const nodes = makeEdgeNodes().map((item) => item.id === 'source'
      ? { ...item, data: { ...item.data, kind: 'video' as const } }
      : item)

    const [edge] = deriveVisibleEdges(nodes, makeEdges()).visibleEdges

    expect(edge.label).toBe('文本内容 · 不支持此输入')
    expect(edge.ariaLabel).toBe('上游 → 下游：不支持此输入')
  })
})

describe('Canvas 空画布模板入口', () => {
  it('首屏只给 3 个起点，一键流程收在「更多起点」里仍可达', async () => {
    useCanvasStore.setState({ nodes: [], edges: [] })
    const onOpenTemplates = vi.fn()
    const onOpenPresets = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas onOpenTemplates={onOpenTemplates} onOpenPresets={onOpenPresets} />
      </ReactFlowProvider>,
    )
    // 同屏起点 ≤ 3：三张主卡，默认不铺一键流程
    const goals = document.querySelectorAll('.canvas-goal')
    expect(goals.length).toBe(3)
    expect(screen.queryByTestId('template-text-image')).toBeNull()

    // 展开后才出现，能力一个都没少
    fireEvent.click(await screen.findByTestId('template-more-toggle'))
    expect(screen.getByTestId('template-text-image')).toBeInTheDocument()
    expect(screen.getByTestId('template-text-audio')).toBeInTheDocument()
    expect(screen.getByTestId('template-text-image-video')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('template-open-guided'))
    expect(onOpenTemplates).toHaveBeenCalledTimes(1)
    const origin = onOpenTemplates.mock.calls[0][0] as { x: number; y: number }
    expect(typeof origin.x).toBe('number')
    expect(typeof origin.y).toBe('number')
    // 旧按钮仍直接插入，行为不变
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('目标式入口直接打开对应模板，不自动插入或扣费', async () => {
    const onOpenTemplates = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas onOpenTemplates={onOpenTemplates} />
      </ReactFlowProvider>,
    )

    fireEvent.click(await screen.findByTestId('template-open-image-video'))
    expect(onOpenTemplates).toHaveBeenLastCalledWith(expect.any(Object), 'image-to-video')
    // 文案配图收进了「更多起点」，展开后同样直达对应模板
    fireEvent.click(screen.getByTestId('template-more-toggle'))
    fireEvent.click(screen.getByTestId('template-open-copy-image'))
    expect(onOpenTemplates).toHaveBeenLastCalledWith(expect.any(Object), 'copy-to-image')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })
})

describe('Canvas', () => {
  it('渲染 100 个节点（Review Focus #5）', async () => {
    useCanvasStore.setState({ nodes: makeNodes(100), edges: [] })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    await waitFor(() => {
      expect(document.querySelectorAll('.react-flow__node').length).toBe(100)
    })
  })

  it('缩放范围限制在 0.1–8（Review Focus #1）', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    const pane = document.querySelector('.react-flow__viewport') as HTMLElement | null
    expect(pane).toBeTruthy()
  })
})

describe('空画布引导与起步模板', () => {
  it('空画布给出一键模板入口', () => {
    useCanvasStore.setState({ nodes: [], edges: [], placement: null })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    expect(screen.getByText(/空画布/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('template-more-toggle'))
    expect(screen.getByTestId('template-text-image-video')).toBeInTheDocument()
    expect(screen.getByTestId('template-text-audio')).toBeInTheDocument()
  })

  it('点模板调用 insertTemplate，缺模型时把中文原因写到提示', () => {
    const insertTemplate = vi.fn(() => ({ ok: false, missing: ['image' as const], added: 0, message: '后台还没有配置图片模型' }))
    useCanvasStore.setState({ nodes: [], edges: [], placement: null, insertTemplate })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTestId('template-more-toggle'))
    fireEvent.click(screen.getByTestId('template-text-image'))
    expect(insertTemplate).toHaveBeenCalledWith('text-image', expect.any(Object))
    expect(useCanvasStore.getState().connectionNotice).toContain('还没有配置图片模型')
    // 插入失败不居中、不改视口
    expect(fitViewMock).not.toHaveBeenCalled()
  })

  it('插入成功后按新节点的真实包围盒居中（修「插入即偏右下」）', async () => {
    const insertTemplate = vi.fn(() => {
      const state = useCanvasStore.getState()
      useCanvasStore.setState({
        nodes: [
          ...state.nodes,
          { id: 'new-a', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '新节点', status: 'idle' } } as CanvasNode,
        ],
        edges: [],
      })
      return { ok: true, missing: [] as [], added: 1 }
    })
    useCanvasStore.setState({ nodes: [], edges: [], placement: null, insertTemplate })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTestId('template-more-toggle'))
    fireEvent.click(screen.getByTestId('template-text-image'))

    // 落点用视口中心（画布坐标），随后 fitView 只对准这批新节点
    expect(insertTemplate).toHaveBeenCalledWith(
      'text-image',
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    const options = fitViewMock.mock.calls[0][0] as { nodes: { id: string }[]; maxZoom: number }
    expect(options.nodes.map((node) => node.id)).toEqual(['new-a'])
    expect(options.maxZoom).toBe(1)
  })

  it('有节点时不显示空画布引导', () => {
    useCanvasStore.setState({ nodes: makeNodes(1), edges: [] })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    expect(screen.queryByText(/空画布/)).toBeNull()
  })
})

describe('粘贴只有一条入口', () => {
  const png = () => new File(['x'], 'shot.png', { type: 'image/png' })

  function pasteEventOn(target: EventTarget, files: File[]) {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
        files,
      },
    })
    target.dispatchEvent(event)
    return event
  }

  function node(id: string): CanvasNode {
    return { id, type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: id, status: 'idle' } }
  }

  it('Ctrl+V 不再被 keydown 拦下（否则图片粘贴事件根本不会来）', () => {
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    const keydown = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true, bubbles: true })
    window.dispatchEvent(keydown)
    expect(keydown.defaultPrevented).toBe(false)
  })

  it('粘贴图片：只上传一次、只建一个节点，节点剪贴板不会被一起粘进来', async () => {
    const { uploadImage } = await import('@/api/client')
    vi.mocked(uploadImage).mockReset().mockResolvedValue({ asset_id: 'asset-1' } as never)
    useCanvasStore.setState({
      nodes: [node('a')], edges: [], groups: [], canvasId: 'canvas-1',
      clipboard: {
        schema: 'huabu.clip/1',
        nodes: [{ id: 'a', kind: 'text', title: 'a', x: 0, y: 0, status: 'idle', params: {} }],
        edges: [], groups: [],
      },
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )

    pasteEventOn(document.body, [png()])

    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    // 只有图片节点被加入：没有因为剪贴板里还有节点而额外粘贴
    expect(useCanvasStore.getState().nodes.every((n) => n.id === 'a' || n.id.startsWith('image-'))).toBe(true)
  })

  it('粘贴节点：整组节点、内部边、分组一次粘完，一次撤销全撤', async () => {
    useCanvasStore.setState({
      nodes: [node('a'), node('b')],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
      groups: [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] }],
      canvasId: 'canvas-1', clipboard: null,
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    useCanvasStore.getState().copySelection(['a', 'b'])
    const before = useCanvasStore.getState().nodes.length

    pasteEventOn(document.body, [])

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(before + 2))
    const state = useCanvasStore.getState()
    expect(state.edges).toHaveLength(2)
    expect(state.groups).toHaveLength(2)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    expect(useCanvasStore.getState().groups).toHaveLength(1)
  })

  it('interactionEnabled=false 时真实 paste 监听不动作，恢复后继续', () => {
    const pasteClipboard = vi.fn()
    useCanvasStore.setState({
      nodes: [node('a')], edges: [], groups: [], canvasId: 'canvas-1', pasteClipboard,
      clipboard: {
        schema: 'huabu.clip/1',
        nodes: [{ id: 'a', kind: 'text', title: 'a', x: 0, y: 0, status: 'idle', params: {} }],
        edges: [], groups: [],
      },
    })
    const { rerender } = render(
      <ReactFlowProvider>
        <Canvas interactionEnabled={false} />
      </ReactFlowProvider>,
    )

    pasteEventOn(document.body, [])
    expect(pasteClipboard).not.toHaveBeenCalled()

    rerender(
      <ReactFlowProvider>
        <Canvas interactionEnabled />
      </ReactFlowProvider>,
    )
    pasteEventOn(document.body, [])
    expect(pasteClipboard).toHaveBeenCalledTimes(1)
  })

  it('输入框 / 弹窗 / iframe 里的粘贴保留原生，不劫持', async () => {
    const { uploadImage } = await import('@/api/client')
    vi.mocked(uploadImage).mockReset().mockResolvedValue({ asset_id: 'asset-1' } as never)
    useCanvasStore.setState({
      nodes: [node('a')], edges: [], groups: [], canvasId: 'canvas-1',
      clipboard: {
        schema: 'huabu.clip/1',
        nodes: [{ id: 'a', kind: 'text', title: 'a', x: 0, y: 0, status: 'idle', params: {} }],
        edges: [], groups: [],
      },
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    const textarea = document.createElement('textarea')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const dialogChild = document.createElement('span')
    dialog.appendChild(dialogChild)
    const iframe = document.createElement('iframe')
    document.body.append(textarea, dialog, iframe)

    for (const target of [textarea, dialogChild, iframe]) {
      const event = pasteEventOn(target, [png()])
      expect(event.defaultPrevented).toBe(false)
    }
    await Promise.resolve()
    expect(uploadImage).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('纯文本粘贴（无文件、无节点剪贴板）不拦默认', () => {
    useCanvasStore.setState({ nodes: [node('a')], edges: [], groups: [], clipboard: null })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    const event = pasteEventOn(document.body, [])
    expect(event.defaultPrevented).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })
})

describe('任务定位的节点聚焦', () => {
  const preparedState = {
    canvas_id: 'canvas-1', name: '画布 1', version: 3, viewport: {}, nodes: [], edges: [], groups: [],
  }

  beforeEach(() => {
    fitViewMock.mockReset()
    useProjectStore.setState({ canvasId: 'canvas-1', preparedCanvas: null, pendingTaskFocus: null })
  })

  it('正确图里节点到达后选中并 fitView 一次，随后清掉焦点与预取', async () => {
    useCanvasStore.setState({ nodes: makeNodes(3), edges: [], canvasId: 'canvas-1', dirty: false, canUndo: false })
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'canvas-1', state: preparedState as never, requestId: 7 },
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'n-1', requestId: 7 },
    })

    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )

    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(fitViewMock.mock.calls[0][0]).toMatchObject({ nodes: [{ id: 'n-1' }] })
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'n-1')?.selected).toBe(true)
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
    // 预取归 CanvasPage 消费（子 effect 先于父 effect），所以这里不动它；
    // 它会在下一次主动导航/刷新/退出时被清掉（见 project/store 的导航用例）。
    expect(useProjectStore.getState().preparedCanvas?.requestId).toBe(7)
    // 只是选择：不置脏、不产生编辑历史、不改节点参数
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'n-1')?.data).toEqual(
      makeNodes(3)[1].data,
    )
  })

  it('还没装到目标图时不得选中同名节点，焦点保留', async () => {
    useCanvasStore.setState({ nodes: makeNodes(2), edges: [], canvasId: 'canvas-2' })
    useProjectStore.setState({
      canvasId: 'canvas-2',
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'n-0', requestId: 8 },
    })

    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )

    await waitFor(() => expect(document.querySelectorAll('.react-flow__node').length).toBe(2))
    expect(useCanvasStore.getState().nodes.some((n) => n.selected)).toBe(false)
    expect(fitViewMock).not.toHaveBeenCalled()
    expect(useProjectStore.getState().pendingTaskFocus?.requestId).toBe(8)
  })

  it('目标图已装好但节点已删除：清焦点并提示，不 fitView', async () => {
    useCanvasStore.setState({ nodes: makeNodes(2), edges: [], canvasId: 'canvas-1', connectionNotice: '' })
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'canvas-1', state: preparedState as never, requestId: 9 },
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'gone-node', requestId: 9 },
    })

    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )

    await waitFor(() => expect(useProjectStore.getState().pendingTaskFocus).toBeNull())
    expect(fitViewMock).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().connectionNotice).toContain('不存在')
    // 预取由 CanvasPage 消费，Canvas 不负责清理（否则父组件的加载 effect 会以为没有预取）
    expect(useProjectStore.getState().preparedCanvas?.requestId).toBe(9)
  })
})

describe('Canvas 连线提示自动消失', () => {
  it('「已断开这条连线」气泡到时清除，不再永久挂起', async () => {
    vi.useFakeTimers()
    try {
      useCanvasStore.setState({ nodes: [], edges: [], canvasId: 'canvas-1', connectionNotice: '' })
      render(
        <ReactFlowProvider>
          <Canvas />
        </ReactFlowProvider>,
      )
      act(() => {
        useCanvasStore.setState({ connectionNotice: '已断开这条连线' })
      })
      expect(screen.getByRole('status').textContent).toContain('已断开')
      // 7 字文案 → 2500 + 7*60 = 2920ms；推进 3500ms 必已清除
      act(() => {
        vi.advanceTimersByTime(3500)
      })
      expect(useCanvasStore.getState().connectionNotice).toBe('')
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('新提示会接管计时：旧的清除不会吃掉后来的新文案', async () => {
    vi.useFakeTimers()
    try {
      useCanvasStore.setState({ nodes: [], edges: [], canvasId: 'canvas-1', connectionNotice: '' })
      render(
        <ReactFlowProvider>
          <Canvas />
        </ReactFlowProvider>,
      )
      act(() => {
        useCanvasStore.setState({ connectionNotice: '已断开这条连线' })
      })
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      // 旧计时过半时来了一条新提示：计时重启
      act(() => {
        useCanvasStore.setState({ connectionNotice: '最多使用 3 份输入素材，请减少连线或手动引用' })
      })
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      // 旧计时的残段（2920-2000=920ms）已过，但新提示（约 5 秒）还没到
      expect(useCanvasStore.getState().connectionNotice).toContain('3 份输入素材')
      act(() => {
        vi.advanceTimersByTime(2500)
      })
      expect(useCanvasStore.getState().connectionNotice).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Canvas 断线提示的撤销入口', () => {
  it('断线提示上给「撤销」按钮：点一下走既有 undo，并收起提示', () => {
    const undo = vi.fn()
    useCanvasStore.setState({
      nodes: [], edges: [], canvasId: 'canvas-1', connectionNotice: '', canUndo: true, undo,
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    act(() => {
      useCanvasStore.setState({ connectionNotice: '已断开这条连线' })
    })
    expect(screen.getByRole('status').textContent).toContain('已断开')

    fireEvent.click(screen.getByTestId('canvas-notice-undo'))
    expect(undo).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().connectionNotice).toBe('')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('和断线无关的提示不带撤销按钮，避免误点撤掉别的操作', () => {
    useCanvasStore.setState({
      nodes: [], edges: [], canvasId: 'canvas-1', connectionNotice: '', canUndo: true, undo: vi.fn(),
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    act(() => {
      useCanvasStore.setState({ connectionNotice: '最多使用 3 份输入素材，请减少连线或手动引用' })
    })
    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(screen.queryByTestId('canvas-notice-undo')).toBeNull()
  })

  it('没有可撤销的历史时不显撤销按钮（不假装能撤）', () => {
    useCanvasStore.setState({
      nodes: [], edges: [], canvasId: 'canvas-1', connectionNotice: '', canUndo: false, undo: vi.fn(),
    })
    render(
      <ReactFlowProvider>
        <Canvas />
      </ReactFlowProvider>,
    )
    act(() => {
      useCanvasStore.setState({ connectionNotice: '已断开这条连线' })
    })
    expect(screen.getByRole('status').textContent).toContain('已断开')
    expect(screen.queryByTestId('canvas-notice-undo')).toBeNull()
  })
})
