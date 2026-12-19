import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getCanvas, getProjectCanvas, listCanvases, refreshBalances, saveCanvas,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import CanvasPage from './CanvasPage'

/**
 * 集成回归：**真实的 CanvasPage + 真实 Canvas + React Flow**，只把网络与页面外壳
 * （顶栏、侧栏、工具栏等与定位无关的 chrome）换成桩。
 *
 * 为什么单独一个文件：`CanvasPage.test.tsx` 把 `@/canvas/Canvas` 整个 mock 掉了，
 * 于是"预取画布被消费、本地未保存内容不被覆盖、节点真的被选中/fitView"这些
 * CanvasPage 与 Canvas 的协作根本没被执行过。这里补上那一段。
 */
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
  getCanvas: vi.fn(),
  getProjectCanvas: vi.fn(),
  saveCanvas: vi.fn(),
  listCanvases: vi.fn(),
  refreshBalances: vi.fn(),
}))

vi.mock('@/canvas/TopBar', () => ({ TopBar: () => <div>顶栏</div> }))
vi.mock('@/canvas/SidePanel', () => ({ SidePanel: () => <div>侧栏</div> }))
vi.mock('@/canvas/Toolbar', () => ({ Toolbar: () => null }))
vi.mock('@/canvas/Dock', () => ({ Dock: () => null }))
vi.mock('@/components/NoticeBanner', () => ({ NoticeBanner: () => null }))
vi.mock('@/studios/StudioSessionHost', () => ({ StudioSessionHost: () => null }))
vi.mock('@/task/ErrorDrawer', () => ({ ErrorDrawer: () => null }))
vi.mock('@/task/ToastStack', () => ({ ToastStack: () => null }))
vi.mock('@/onboarding/Onboarding', () => ({ Onboarding: () => null }))
vi.mock('@/canvas/guided/GuidedTemplateDialog', () => ({
  GuidedTemplateDialog: () => <div data-testid="guided-dialog" />,
}))
vi.mock('@/store/appConfig', () => ({
  useAppConfig: <T,>(selector: (state: Record<string, unknown>) => T): T =>
    selector({
      loaded: true, load: () => {}, client_notice: '', noticeDismissed: true,
      feature_video: false, feature_recharge: true, setNoticeDismissed: () => {},
    }),
}))

const localNode = (id: string): CanvasNode => ({
  id, type: 'text', position: { x: 0, y: 0 },
  data: { kind: 'text', title: id, status: 'idle' },
})

const serverCanvas = (canvasId: string, nodeIds: string[]) => ({
  canvas_id: canvasId, name: `画布 ${canvasId}`, version: 9,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: nodeIds.map((id, index) => ({
    id, kind: 'text', title: `服务器 ${id}`, x: index * 10, y: 0, status: 'idle', params: {},
  })),
  edges: [], groups: [],
})

function renderPage(ui?: React.ReactNode) {
  return render(
    <ReactFlowProvider>
      {ui ?? <CanvasPage onLogout={() => {}} />}
    </ReactFlowProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  localStorage.setItem('huabu_onboarding_done', '1')
  fitViewMock.mockReset()
  useProjectStore.setState({
    view: 'canvas', projectId: 'p1', canvasId: 'canvas-1',
    canvases: [{ id: 'canvas-1', name: '画布 canvas-1' }],
    loading: false, error: '', preparedCanvas: null, pendingTaskFocus: null,
  })
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: null, version: 1,
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0,
    conflict: null, conflictBackup: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, connectionNotice: '',
  })
  vi.mocked(getCanvas).mockReset().mockResolvedValue(serverCanvas('canvas-1', ['srv']) as never)
  vi.mocked(saveCanvas).mockReset()
  vi.mocked(listCanvases).mockReset().mockResolvedValue([{ id: 'canvas-1', name: '画布 canvas-1' }])
  vi.mocked(getProjectCanvas).mockReset()
    .mockResolvedValue(serverCanvas('canvas-1', ['srv']) as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
})
afterEach(cleanup)

describe('定位导航的预取与真实焦点消费', () => {
  it('预取画布一次装载、不发 GET，选中目标节点并 fitView 一次', async () => {
    const prepared = serverCanvas('canvas-1', ['image-9'])
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'canvas-1', state: prepared as never, requestId: 11 },
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'image-9', requestId: 11 },
    })

    renderPage()

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['image-9'])
    })
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(fitViewMock.mock.calls[0][0]).toMatchObject({ nodes: [{ id: 'image-9' }] })
    expect(getCanvas).not.toHaveBeenCalled()

    // 节点真的被选中（React Flow 也认这个状态），且没有产生编辑历史/脏标记
    await waitFor(() => {
      expect(document.querySelector('.react-flow__node[data-id="image-9"]')?.className)
        .toContain('selected')
    })
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
    // 预取由页面自己消费；它的清理时机是下一次主动导航/刷新/退出（见 project/store 用例）
    expect(useProjectStore.getState().preparedCanvas?.canvasId).toBe('canvas-1')
  })

  it('StrictMode 重入：预取仍只消费一次、不发 GET', async () => {
    const prepared = serverCanvas('canvas-1', ['image-9'])
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'canvas-1', state: prepared as never, requestId: 12 },
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'image-9', requestId: 12 },
    })

    renderPage(
      <StrictMode>
        <CanvasPage onLogout={() => {}} />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['image-9'])
    })
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(getCanvas).not.toHaveBeenCalled()
  })

  it('目标节点已删除：清焦点并提示，不选中任何节点、不 fitView', async () => {
    useProjectStore.setState({
      preparedCanvas: {
        canvasId: 'canvas-1', state: serverCanvas('canvas-1', ['a', 'b']) as never, requestId: 13,
      },
      pendingTaskFocus: { canvasId: 'canvas-1', nodeId: 'gone', requestId: 13 },
    })

    renderPage()

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a', 'b'])
    })
    await waitFor(() => expect(useProjectStore.getState().pendingTaskFocus).toBeNull())
    expect(fitViewMock).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().connectionNotice).toContain('不存在')
  })
})

describe('从项目页回到已加载的画布', () => {
  it('不重新 GET，本地未保存内容与脏标记原样保留，目标节点被选中', async () => {
    // 画布内容已经是 canvas-1，且有未保存的本地节点；当前在项目页
    useCanvasStore.setState({
      canvasId: 'canvas-1', nodes: [localNode('local-1')], edges: [], groups: [],
      dirty: true, version: 9,
    })
    useProjectStore.setState({ view: 'projects', projectId: 'p1', canvasId: 'canvas-1' })

    const result = await useProjectStore.getState().openTaskTarget('p1', 'canvas-1', 'local-1')
    expect(result).toEqual({ ok: true })
    expect(getCanvas).not.toHaveBeenCalled()

    renderPage()

    // 本地内容没被服务器内容替换
    await waitFor(() => expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local-1']))
    expect(getCanvas).not.toHaveBeenCalled()
    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().dirty).toBe(true)
    expect(useProjectStore.getState().view).toBe('canvas')
    expect(useProjectStore.getState().projectId).toBe('p1')
    expect(useProjectStore.getState().canvasId).toBe('canvas-1')
  })
})

describe('普通切图仍按原路径加载', () => {
  it('切到未加载的画布会 GET 一次并替换内容', async () => {
    useCanvasStore.setState({ canvasId: 'canvas-old', nodes: [localNode('old-node')], dirty: false })
    useProjectStore.setState({ view: 'canvas', projectId: 'p1', canvasId: 'canvas-2' })
    vi.mocked(getCanvas).mockResolvedValue(serverCanvas('canvas-2', ['fresh']) as never)

    renderPage()

    await waitFor(() => expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['fresh']))
    expect(getCanvas).toHaveBeenCalledTimes(1)
    expect(getCanvas).toHaveBeenCalledWith('canvas-2')
    expect(useCanvasStore.getState().canvasId).toBe('canvas-2')
  })
})

describe('fix2：没有显式 handoff 的挂载一律刷新', () => {
  it('已加载画布普通重挂载会重新 GET（不把"是否已加载"当成免请求）', async () => {
    useCanvasStore.setState({
      canvasId: 'canvas-1', nodes: [localNode('local-1')], edges: [], groups: [],
      dirty: false, version: 9,
    })
    vi.mocked(getCanvas).mockResolvedValue(serverCanvas('canvas-1', ['fresh']) as never)

    renderPage()

    await waitFor(() => expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['fresh']))
    expect(getCanvas).toHaveBeenCalledTimes(1)
    expect(screen.getByText('顶栏')).toBeInTheDocument()
  })
})

describe('fix2：普通导航必须重新 GET，只有任务定位才做 handoff 保留', () => {
  it('从项目页普通打开同一张已加载画布：仍按原路径 GET 并刷新内容', async () => {
    // 本地内容停在 canvas-1（干净），当前在项目页
    useCanvasStore.setState({
      canvasId: 'canvas-1', nodes: [localNode('stale-local')], edges: [], groups: [],
      dirty: false, version: 9,
    })
    useProjectStore.setState({ view: 'projects', projectId: 'p1', canvasId: 'canvas-1' })
    vi.mocked(getCanvas).mockResolvedValue(serverCanvas('canvas-1', ['fresh-from-server']) as never)

    // 普通打开项目（不是任务定位）：必须走原来的加载路径
    await act(async () => { await useProjectStore.getState().openProject('p1') })
    renderPage()

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['fresh-from-server'])
    })
    expect(getCanvas).toHaveBeenCalledTimes(1)
    expect(getCanvas).toHaveBeenCalledWith('canvas-1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
  })

  it('任务定位到同一张画布仍保留本地未保存内容（显式 handoff，不 GET）', async () => {
    useCanvasStore.setState({
      canvasId: 'canvas-1', nodes: [localNode('local-dirty')], edges: [], groups: [],
      dirty: true, version: 9, canUndo: true,
    })
    useProjectStore.setState({ view: 'projects', projectId: 'p1', canvasId: 'canvas-1' })

    await act(async () => {
      await useProjectStore.getState().openTaskTarget('p1', 'canvas-1', 'local-dirty')
    })
    renderPage()

    await waitFor(() => expect(fitViewMock).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local-dirty'])
    expect(useCanvasStore.getState().dirty).toBe(true)
    expect(useCanvasStore.getState().canUndo).toBe(true)
    expect(getCanvas).not.toHaveBeenCalled()
    expect(getProjectCanvas).not.toHaveBeenCalled()
  })
})

describe('fix2：错误态的"重新加载画布"作废在飞的任务定位', () => {
  it('点重新加载会清掉别处留下的定位状态，并真的重新取当前画布', async () => {
    // 有一个指向别的画布、尚未完成的定位残留
    useProjectStore.setState({
      view: 'canvas', projectId: 'p1', canvasId: 'canvas-1',
      preparedCanvas: { canvasId: 'canvas-9', state: null, requestId: 5 },
      pendingTaskFocus: { canvasId: 'canvas-9', nodeId: 'image-9', requestId: 5 },
    })
    vi.mocked(getCanvas).mockRejectedValueOnce(new Error('断网'))
    vi.mocked(getCanvas).mockResolvedValueOnce(serverCanvas('canvas-1', ['reloaded']) as never)

    renderPage()
    await waitFor(() => expect(screen.getByText(/断网/)).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重新加载画布' }))
    })

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['reloaded'])
    })
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
    expect(getCanvas).toHaveBeenCalledTimes(2)
    expect(getCanvas).toHaveBeenLastCalledWith('canvas-1')
  })
})
