import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { useCanvasStore } from '@/store/canvas'

import { Canvas } from './Canvas'
import { Dock } from './Dock'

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

function node(id: string, selected = false) {
  return {
    id,
    type: 'text' as const,
    position: { x: 0, y: 0 },
    selected,
    data: { kind: 'text' as const, title: id, status: 'idle' as const },
  }
}

async function mountDock() {
  render(
    <ReactFlowProvider>
      <Canvas />
      <Dock />
    </ReactFlowProvider>,
  )
  return screen.getByTestId('dock-paste')
}

beforeEach(() => {
  fitViewMock.mockReset()
  useCanvasStore.setState({
    nodes: [node('a'), node('b')],
    edges: [{ id: 'e1', source: 'a', target: 'b' }],
    groups: [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] }],
    clipboard: null,
    canvasId: 'canvas-1',
    canUndo: false,
    canRedo: false,
    connectionNotice: '',
  })
})
afterEach(cleanup)

describe('常驻粘贴入口', () => {
  it('没有选中任何节点时也能看到粘贴按钮；剪贴板为空时禁用', async () => {
    // 故意保持零选中（点空白取消选择后的状态）
    expect(useCanvasStore.getState().nodes.some((n) => n.selected)).toBe(false)
    const button = await mountDock()
    expect(button).toBeDisabled()
  })

  it('复制后点空白取消选择，粘贴按钮仍然可用且能粘回整组', async () => {
    const button = await mountDock()

    act(() => { useCanvasStore.getState().copySelection(['a', 'b']) })
    // 模拟"点空白取消选择"
    act(() => { useCanvasStore.getState().selectNodes([]) })
    expect(useCanvasStore.getState().nodes.some((n) => n.selected)).toBe(false)

    await waitFor(() => expect(screen.getByTestId('dock-paste')).toBeEnabled())
    fireEvent.click(screen.getByTestId('dock-paste'))

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(4))
    expect(useCanvasStore.getState().edges).toHaveLength(2)
    expect(useCanvasStore.getState().groups).toHaveLength(2)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    expect(useCanvasStore.getState().groups).toHaveLength(1)
  })

  it('同账号切到空画布后仍能找到粘贴入口（不会为了按钮去选中旧节点）', async () => {
    const button = await mountDock()
    useCanvasStore.getState().copySelection(['a', 'b'])

    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-2', name: '空画布', version: 1,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      } as never)
    })
    expect(useCanvasStore.getState().nodes).toHaveLength(0)

    await waitFor(() => expect(screen.getByTestId('dock-paste')).toBeEnabled())
    fireEvent.click(screen.getByTestId('dock-paste'))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(useCanvasStore.getState().groups).toHaveLength(1)
  })

  it('粘贴按钮不会改变选中状态以外的东西（不强制选中旧节点）', async () => {
    await mountDock()
    act(() => { useCanvasStore.getState().copySelection(['a']) })
    act(() => { useCanvasStore.getState().selectNodes([]) })

    const before = useCanvasStore.getState().nodes.length
    expect(useCanvasStore.getState().nodes.filter((n) => n.selected)).toHaveLength(0)
    expect(before).toBe(2)
  })
})

describe('Dock 模板入口（非空画布也能找到）', () => {
  it('菜单里的"从模板开始"回传落点，且不改画布', () => {
    const onOpenTemplates = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenTemplates={onOpenTemplates} />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const entry = screen.getByTestId('dock-templates')
    expect(entry).toHaveTextContent('从模板开始')

    const before = useCanvasStore.getState().nodes.length
    fireEvent.click(entry)
    expect(onOpenTemplates).toHaveBeenCalledTimes(1)
    const origin = onOpenTemplates.mock.calls[0][0] as { x: number; y: number }
    expect(Number.isFinite(origin.x)).toBe(true)
    expect(Number.isFinite(origin.y)).toBe(true)
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
    // 点完菜单收起
    expect(screen.queryByTestId('dock-templates')).not.toBeInTheDocument()
  })

  it('菜单项卸载时把焦点还给稳定的添加按钮', () => {
    render(
      <ReactFlowProvider>
        <Dock onOpenTemplates={() => {}} />
      </ReactFlowProvider>,
    )
    const add = screen.getByTitle('添加节点')
    add.focus()
    fireEvent.click(add)
    const entry = screen.getByTestId('dock-templates')
    entry.focus()

    fireEvent.click(entry)

    expect(screen.queryByTestId('dock-templates')).not.toBeInTheDocument()
    expect(add).toHaveFocus()
    expect(add).toHaveAttribute('aria-label', '添加')
  })
})

describe('Dock 分镜创作入口（常显，且不动原有入口）', () => {
  it('不打开菜单也能看到"分镜创作"按钮，点击回传落点且不改画布', () => {
    const onOpenStoryboard = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenStoryboard={onOpenStoryboard} />
      </ReactFlowProvider>,
    )
    const entry = screen.getByTestId('dock-storyboard')
    expect(entry).toHaveTextContent('分镜创作')

    const before = useCanvasStore.getState().nodes.length
    const groupsBefore = useCanvasStore.getState().groups.length
    fireEvent.click(entry)
    expect(onOpenStoryboard).toHaveBeenCalledTimes(1)
    const origin = onOpenStoryboard.mock.calls[0][0] as { x: number; y: number }
    expect(Number.isFinite(origin.x)).toBe(true)
    expect(Number.isFinite(origin.y)).toBe(true)
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
    expect(useCanvasStore.getState().groups).toHaveLength(groupsBefore)
  })

  it('添加菜单里也有分镜创作入口，与常显按钮同一个回调', () => {
    const onOpenStoryboard = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenStoryboard={onOpenStoryboard} />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menuEntry = screen.getByTestId('dock-storyboard-menu')
    expect(menuEntry).toHaveTextContent('分镜创作')
    fireEvent.click(menuEntry)
    expect(onOpenStoryboard).toHaveBeenCalledTimes(1)
    // 点完菜单收起
    expect(screen.queryByTestId('dock-storyboard-menu')).not.toBeInTheDocument()
  })

  it('原有 5 类节点与模板入口完整保留', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenTemplates={() => {}} onOpenStoryboard={() => {}} />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    for (const label of ['文本', '图片', '音频', '视频', '转文字']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
    expect(screen.getByTestId('dock-templates')).toHaveTextContent('从模板开始')
  })
})

describe('Dock 剧本入口（第 6 个创建入口）', () => {
  beforeEach(() => {
    useCanvasStore.setState({ placement: null })
  })

  it('添加菜单里有「剧本 · 场次 · 拆镜」，点击走既有的 setPlacement 通道', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    const entry = within(menu).getByText('剧本').closest('button')
    expect(entry).not.toBeNull()
    expect(entry).toHaveTextContent('场次 · 拆镜')

    fireEvent.click(entry!)
    // 走的是既有通道：只记下"下一个落点要建哪种节点"，不自己造节点
    expect(useCanvasStore.getState().placement).toBe('script')
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    // 点完菜单收起
    expect(screen.queryByLabelText('添加内容')).toBeNull()
    // Canvas 挂载后的目录请求在用例结束后才落地，收尾等它一下，别留 act 警告
    await act(async () => {})
  })

  it('6 类节点齐全（原有 5 类一个都没少）', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    for (const label of ['文本', '图片', '音频', '视频', '转文字', '剧本']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
    await act(async () => {})
  })
})

describe('Dock 分镜成片入口（常显，且不动原有入口）', () => {
  it('不打开菜单也能看到"分镜成片"，点击回传且不改画布', () => {
    const onOpenAssembly = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenAssembly={onOpenAssembly} />
      </ReactFlowProvider>,
    )
    const entry = screen.getByTestId('dock-assembly')
    expect(entry).toHaveTextContent('分镜成片')

    const before = useCanvasStore.getState().nodes.length
    const groupsBefore = useCanvasStore.getState().groups.length
    fireEvent.click(entry)
    expect(onOpenAssembly).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
    expect(useCanvasStore.getState().groups).toHaveLength(groupsBefore)
  })

  it('分镜创作与分镜成片两个入口同时存在、互不覆盖', () => {
    const onOpenStoryboard = vi.fn()
    const onOpenAssembly = vi.fn()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenStoryboard={onOpenStoryboard} onOpenAssembly={onOpenAssembly} />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTestId('dock-storyboard'))
    fireEvent.click(screen.getByTestId('dock-assembly'))
    expect(onOpenStoryboard).toHaveBeenCalledTimes(1)
    expect(onOpenAssembly).toHaveBeenCalledTimes(1)
  })

  it('原有入口完整保留：5 类节点 + 模板 + 分镜创作 + 分镜成片', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock onOpenTemplates={() => {}} onOpenStoryboard={() => {}} onOpenAssembly={() => {}} />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    for (const label of ['文本', '图片', '音频', '视频', '转文字']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
    expect(screen.getByTestId('dock-templates')).toHaveTextContent('从模板开始')
    expect(screen.getByTestId('dock-storyboard')).toHaveTextContent('分镜创作')
    expect(screen.getByTestId('dock-assembly')).toHaveTextContent('分镜成片')
  })
})

describe('Dock 角色卡入口（第 7 个创建入口）', () => {
  beforeEach(() => {
    useCanvasStore.setState({ placement: null })
  })

  it('添加菜单里有「角色卡 · 设定 · 参考图 · 音色」，点击走既有的 setPlacement 通道', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    const entry = within(menu).getByText('角色卡').closest('button')
    expect(entry).not.toBeNull()
    expect(entry).toHaveTextContent('设定 · 参考图 · 音色')

    fireEvent.click(entry!)
    // 与其它入口同一条通道：只记落点类型，节点由 PlacementLayer 落位时创建
    expect(useCanvasStore.getState().placement).toBe('character')
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(screen.queryByLabelText('添加内容')).toBeNull()
    await act(async () => {})
  })

  it('7 类节点齐全（原有 6 类一个都没少）', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    for (const label of ['文本', '图片', '音频', '视频', '转文字', '剧本', '角色卡']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
    await act(async () => {})
  })
})

describe('Dock 导演台入口（第 8 个创建入口）', () => {
  beforeEach(() => {
    useCanvasStore.setState({ placement: null })
  })

  it('添加菜单里有「导演台 · 体检 · 批量归一」，点击走既有的 setPlacement 通道', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    const entry = within(menu).getByText('导演台').closest('button')
    expect(entry).not.toBeNull()
    expect(entry).toHaveTextContent('体检 · 批量归一')

    fireEvent.click(entry!)
    // 与其它入口同一条通道：只记落点类型，节点由 PlacementLayer 落位时创建
    expect(useCanvasStore.getState().placement).toBe('director')
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(screen.queryByLabelText('添加内容')).toBeNull()
    await act(async () => {})
  })

  it('8 类节点齐全（原有 7 类一个都没少）', async () => {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    for (const label of ['文本', '图片', '音频', '视频', '转文字', '剧本', '角色卡', '导演台']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
    await act(async () => {})
  })

  it('添加菜单底部有「30 秒图解」入口：点击关闭菜单并打开节点图解', async () => {
    const { useNodeGuide } = await import('@/onboarding/nodeGuideStore')
    useNodeGuide.getState().close()
    render(
      <ReactFlowProvider>
        <Canvas />
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    fireEvent.click(screen.getByTestId('dock-node-guide'))
    // 菜单收起 + 图解弹窗打开
    expect(screen.queryByLabelText('添加内容')).toBeNull()
    expect(useNodeGuide.getState().open).toBe(true)
    useNodeGuide.getState().close()
    await act(async () => {})
  })
})

describe('Dock 自动布局', () => {
  it('目标不足两个节点时禁用，不执行也不 fitView', async () => {
    useCanvasStore.setState({ nodes: [{ ...node('only'), selected: true }], edges: [], groups: [] })
    await mountDock()

    const button = screen.getByTestId('dock-auto-layout')
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(fitViewMock).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes[0].position).toEqual({ x: 0, y: 0 })
  })

  it('整理两个以上选中节点，只 fitView 选区并保留选中语义', async () => {
    useCanvasStore.setState({
      nodes: [
        { ...node('a', true), position: { x: 500, y: 500 }, measured: { width: 400, height: 200 } },
        { ...node('b', true), position: { x: 800, y: 700 }, measured: { width: 300, height: 300 } },
        { ...node('keep'), position: { x: 20, y: 30 } },
      ],
      edges: [
        { id: 'inside', source: 'a', target: 'b' },
        { id: 'outside', source: 'keep', target: 'a' },
      ],
      groups: [],
    })
    await mountDock()

    fireEvent.click(screen.getByTestId('dock-auto-layout'))

    const state = useCanvasStore.getState()
    expect(state.nodes.map((item) => item.position)).toEqual([
      { x: 500, y: 500 },
      { x: 996, y: 500 },
      { x: 20, y: 30 },
    ])
    expect(state.nodes.map((item) => Boolean(item.selected))).toEqual([true, true, false])
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(fitViewMock.mock.calls[0][0]).toMatchObject({
      nodes: [{ id: 'a' }, { id: 'b' }], padding: 0.2, duration: 260,
    })
  })

  it('没有两个选中节点时整理并收口全图；已排好也可只收口不写历史', async () => {
    await mountDock()
    const button = screen.getByTestId('dock-auto-layout')
    expect(button).toBeEnabled()

    fireEvent.click(button)
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(fitViewMock.mock.calls[0][0]).toMatchObject({ nodes: [{ id: 'a' }, { id: 'b' }] })
    expect(useCanvasStore.getState().canUndo).toBe(true)

    fitViewMock.mockClear()
    useCanvasStore.setState({ dirty: false })
    fireEvent.click(button)
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(true)
  })

  it('环路仍执行布局，通过现有 connectionNotice 提示且不改边', async () => {
    const edges = [
      { id: 'ab', source: 'a', target: 'b' },
      { id: 'ba', source: 'b', target: 'a' },
    ]
    useCanvasStore.setState({ edges, groups: [] })
    await mountDock()

    fireEvent.click(screen.getByTestId('dock-auto-layout'))

    expect(useCanvasStore.getState().connectionNotice).toContain('循环连线')
    expect(useCanvasStore.getState().edges).toBe(edges)
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
  })
})

describe('Dock 分组菜单、Esc 关闭与缩放适配', () => {
  it('添加菜单按「基础创作」（5项）和「短剧与导演」（3项）分组', async () => {
    await mountDock()
    fireEvent.click(screen.getByTitle('添加节点'))
    const menu = screen.getByLabelText('添加内容')
    const basic = within(menu).getByRole('group', { name: '基础创作' })
    const drama = within(menu).getByRole('group', { name: '短剧与导演' })
    expect(within(basic).getAllByRole('button')).toHaveLength(5)
    expect(within(drama).getAllByRole('button')).toHaveLength(3)
    await act(async () => {})
  })

  it('添加菜单展开时按 Escape 关闭并把焦点还给添加按钮', async () => {
    render(
      <ReactFlowProvider>
        <Dock />
      </ReactFlowProvider>,
    )
    const add = screen.getByTitle('添加节点')
    fireEvent.click(add)
    expect(screen.getByLabelText('添加内容')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByLabelText('添加内容')).toBeNull()
    expect(add).toHaveFocus()
  })

  it('点击缩放比例按钮触发 fitView 适配画布', async () => {
    await mountDock()
    const zoomBtn = screen.getByTestId('dock-zoom')
    expect(zoomBtn.tagName).toBe('BUTTON')
    fireEvent.click(zoomBtn)
    expect(fitViewMock).toHaveBeenCalledWith({ padding: 0.2, duration: 260 })
  })
})
