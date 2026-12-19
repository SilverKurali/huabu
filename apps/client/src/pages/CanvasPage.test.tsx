import { StrictMode } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getCanvas, refreshBalances, saveCanvas } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import CanvasPage from './CanvasPage'

const { topBarRenderMock } = vi.hoisted(() => ({ topBarRenderMock: vi.fn() }))

vi.mock('@/canvas/Canvas', () => ({
  Canvas: ({
    onOpenTemplates,
    interactionEnabled,
  }: {
    onOpenTemplates?: (origin: { x: number; y: number }) => void
    interactionEnabled?: boolean
  }) => (
    <div data-testid="stage" data-interaction-enabled={interactionEnabled}>
      <button data-testid="stage-open-guided" onClick={() => onOpenTemplates?.({ x: 1, y: 2 })}>模板</button>
    </div>
  ),
}))
vi.mock('@/canvas/TopBar', () => ({
  TopBar: ({
    onOpenStoryboardTable,
    onOpenMediaLibrary,
    onOpenSkillLibrary,
    onOpenCaseLibrary,
    interactionEnabled,
  }: {
    onOpenStoryboardTable?: () => void
    onOpenMediaLibrary?: () => void
    onOpenSkillLibrary?: () => void
    onOpenCaseLibrary?: () => void
    interactionEnabled?: boolean
  }) => {
    topBarRenderMock()
    return (
      <div data-testid="topbar" data-interaction-enabled={interactionEnabled}>
        顶栏
        <button data-testid="topbar-open-table" onClick={() => onOpenStoryboardTable?.()}>分镜表</button>
        <button data-testid="topbar-open-library" onClick={() => onOpenMediaLibrary?.()}>素材中心</button>
        <button data-testid="topbar-open-skills" onClick={() => onOpenSkillLibrary?.()}>技能库</button>
        <button data-testid="topbar-open-cases" onClick={() => onOpenCaseLibrary?.()}>案例库</button>
      </div>
    )
  },
}))
vi.mock('@/canvas/SidePanel', () => ({ SidePanel: () => <div>侧栏</div> }))
vi.mock('@/canvas/Toolbar', () => ({ Toolbar: () => null }))
vi.mock('@/canvas/Dock', () => ({
  Dock: ({
    onOpenTemplates,
    onOpenStoryboard,
    onOpenAssembly,
  }: {
    onOpenTemplates?: (origin: { x: number; y: number }) => void
    onOpenStoryboard?: (origin: { x: number; y: number }) => void
    onOpenAssembly?: () => void
  }) => (
    <div>
      <button data-testid="dock-open-guided" onClick={() => onOpenTemplates?.({ x: 3, y: 4 })}>模板</button>
      <button data-testid="dock-open-storyboard" onClick={() => onOpenStoryboard?.({ x: 5, y: 6 })}>分镜创作</button>
      <button data-testid="dock-open-assembly" onClick={() => onOpenAssembly?.()}>分镜成片</button>
    </div>
  ),
}))

vi.mock('@/canvas/storyboard-table/StoryboardTableDialog', () => ({
  StoryboardTableDialog: ({
    onClose,
    onRevealNode,
  }: {
    onClose: () => void
    onRevealNode: (nodeId: string) => void
  }) => (
    <div data-testid="storyboard-table-page">
      <button data-testid="storyboard-table-page-close" onClick={onClose}>关闭</button>
      <button data-testid="storyboard-table-page-reveal" onClick={() => onRevealNode('srv')}>定位</button>
    </div>
  ),
}))

vi.mock('@/canvas/assembly/VideoAssemblyDialog', () => ({
  VideoAssemblyDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="assembly-dialog-page">
      <button data-testid="assembly-dialog-page-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))
vi.mock('@/canvas/media-library/MediaLibraryDialog', () => ({
  MediaLibraryDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="media-library-page">
      <button data-testid="media-library-page-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))
vi.mock('@/canvas/skill-library/SkillLibraryDialog', () => ({
  SkillLibraryDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="skill-library-page">
      <button data-testid="skill-library-page-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))
vi.mock('@/canvas/case-library/CaseLibraryDialog', () => ({
  CaseLibraryDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="case-library-page">
      <button data-testid="case-library-page-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))
vi.mock('@/components/NoticeBanner', () => ({ NoticeBanner: () => null }))
vi.mock('@/studios/StudioSessionHost', () => ({ StudioSessionHost: () => null }))
vi.mock('@/task/ErrorDrawer', () => ({ ErrorDrawer: () => null }))
vi.mock('@/task/ToastStack', () => ({ ToastStack: () => null }))
vi.mock('@/onboarding/Onboarding', () => ({ Onboarding: () => null }))
vi.mock('@/store/appConfig', () => ({
  useAppConfig: <T,>(selector: (state: Record<string, unknown>) => T): T =>
    selector({
      loaded: true, load: () => {}, client_notice: '', noticeDismissed: true,
      feature_video: false, feature_recharge: true, setNoticeDismissed: () => {},
    }),
}))

vi.mock('@/canvas/guided/GuidedTemplateDialog', () => ({
  GuidedTemplateDialog: ({ origin, onClose }: { origin: { x: number; y: number }; onClose: () => void }) => (
    <div data-testid="guided-dialog" data-origin={`${origin.x},${origin.y}`}>
      <button data-testid="guided-dialog-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))

vi.mock('@/canvas/storyboard/StoryboardDialog', () => ({
  StoryboardDialog: ({ origin, onClose }: { origin: { x: number; y: number }; onClose: () => void }) => (
    <div data-testid="storyboard-dialog-page" data-origin={`${origin.x},${origin.y}`}>
      <button data-testid="storyboard-dialog-page-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getCanvas: vi.fn(), saveCanvas: vi.fn(), refreshBalances: vi.fn(),
}))

const node = (id: string): CanvasNode => ({
  id, type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: id, status: 'idle' },
})

const serverCanvas = {
  canvas_id: 'canvas-1', name: '画布 1', version: 4,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [{ id: 'srv', kind: 'text', title: '服务器节点', x: 0, y: 0, status: 'idle', params: {} }],
  edges: [], groups: [],
}

/** 等首次载入完成：节点列表变成服务器内容 */
async function loaded() {
  await waitFor(() => {
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['srv'])
  })
}

beforeEach(() => {
  topBarRenderMock.mockReset()
  localStorage.clear()
  localStorage.setItem('huabu_onboarding_done', '1')
  useProjectStore.setState({ canvasId: 'canvas-1' })
  useCanvasStore.setState({
    // 刚挂载/刚启动：内容还没装载（生产里 boot 后就是这个状态）
    nodes: [], edges: [], groups: [], canvasId: null, version: 4,
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0,
    conflict: null, conflictBackup: null, draftStatus: 'idle', draftError: '', draftOffer: null,
  })
  vi.mocked(getCanvas).mockReset().mockResolvedValue(serverCanvas as never)
  vi.mocked(saveCanvas).mockReset().mockResolvedValue(serverCanvas as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
})
afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('分享覆盖时的画布交互开关', () => {
  it('把 interactionEnabled 显式传给 Canvas 和 TopBar', async () => {
    render(<CanvasPage onLogout={() => {}} interactionEnabled={false} />)
    await loaded()

    expect(screen.getByTestId('stage')).toHaveAttribute('data-interaction-enabled', 'false')
    expect(screen.getByTestId('topbar')).toHaveAttribute('data-interaction-enabled', 'false')
  })

  it('交互停用时自动保存、草稿和 beforeunload 保护继续', async () => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
    render(<CanvasPage onLogout={() => {}} interactionEnabled={false} />)
    await loaded()
    vi.useFakeTimers()
    await act(async () => {
      useCanvasStore.setState({ nodes: [node('local')], dirty: true })
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(useCanvasStore.getState().draftStatus).toBe('written')

    const blocked = new Event('beforeunload', { cancelable: true })
    await act(async () => { window.dispatchEvent(blocked) })
    expect(blocked.defaultPrevented).toBe(true)

    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })
})

describe('保存失败的可见反馈与重试', () => {
  it('自动保存失败后给出原因与重试，画布仍在', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('无法连接服务器'))
    await act(async () => { useCanvasStore.setState({ dirty: true }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1200) })

    expect(useCanvasStore.getState().saveStatus).toBe('error')
    expect(screen.getByText(/无法连接服务器/)).toBeInTheDocument()
    expect(screen.getByTestId('stage')).toBeInTheDocument()

    vi.mocked(saveCanvas).mockResolvedValueOnce(serverCanvas as never)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '立即重试' }))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(useCanvasStore.getState().saveStatus).toBe('saved')
  })

  it('保存失败时写下按身份与画布隔离的本机草稿', async () => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('断网'))
    await act(async () => { useCanvasStore.setState({ dirty: true }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1200) })

    expect(useCanvasStore.getState().draftStatus).toBe('written')
    const keys = Object.keys(localStorage).filter((key) => key.startsWith('huabu_draft:v1:'))
    expect(keys).toHaveLength(1)
    expect(keys[0]).toContain('user-a')
    expect(keys[0]).toContain('canvas-1')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['srv'])
  })
})

describe('持久化订阅与保存语义', () => {
  beforeEach(() => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
  })

  it('拖动、缩放和分组变化不重渲染页面根', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    vi.useFakeTimers()
    await act(async () => { useCanvasStore.setState({ dirty: true }) })
    topBarRenderMock.mockClear()

    await act(async () => {
      const state = useCanvasStore.getState()
      useCanvasStore.setState({
        nodes: state.nodes.map((item) => ({
          ...item,
          position: { x: 120, y: 80 },
          selected: true,
          measured: { width: 320, height: 180 },
        })),
        edges: [...state.edges],
        viewport: { x: 40, y: 60, zoom: 1.5 },
        groups: [{ id: 'group-1', name: '分组', x: 0, y: 0, w: 400, h: 300, memberIds: ['srv'] }],
      })
    })

    expect(topBarRenderMock).not.toHaveBeenCalled()
  })

  it('内容变化仍重启自动保存与草稿防抖，并使用最新视口', async () => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockClear()

    await act(async () => {
      useCanvasStore.setState({ nodes: [node('local')], dirty: true })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    await act(async () => {
      useCanvasStore.setState({ viewport: { x: 35, y: 45, zoom: 2 } })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })

    expect(useCanvasStore.getState().draftStatus).toBe('written')
    expect(saveCanvas).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(599) })
    expect(saveCanvas).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })

    expect(saveCanvas).toHaveBeenCalledTimes(1)
    expect(vi.mocked(saveCanvas).mock.calls[0][1]).toMatchObject({
      viewport: { x: 35, y: 45, zoom: 2 },
    })
  })

  it('冲突期间仍写本机草稿，但不自动覆盖服务器', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockClear()
    await act(async () => {
      useCanvasStore.setState({
        nodes: [node('local')], dirty: true, saveStatus: 'conflict',
        conflict: { serverVersion: null, detectedAt: Date.now() },
      })
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(useCanvasStore.getState().draftStatus).toBe('written')
    expect(saveCanvas).not.toHaveBeenCalled()
  })

  it('卸载画布不等防抖，立即写草稿并保存', async () => {
    const { unmount } = render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockClear()
    await act(async () => {
      useCanvasStore.setState({ nodes: [node('local')], dirty: true })
    })

    unmount()

    expect(useCanvasStore.getState().draftStatus).toBe('written')
    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })
})

describe('版本冲突必须由用户选择', () => {
  it('冲突横幅只提供选择，不会自己拉服务器覆盖本地', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    await act(async () => {
      useCanvasStore.setState({
        nodes: [node('local')], dirty: true, saveStatus: 'conflict',
        conflict: { serverVersion: null, detectedAt: Date.now() },
      })
    })

    expect(screen.getByText(/另一个窗口/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '以本地为准' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '载入服务器版本' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下载本地备份' })).toBeInTheDocument()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local'])
  })

  it('点"以本地为准"才去取最新版本号，本地内容不被替换', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => {
      useCanvasStore.setState({
        nodes: [node('local')], dirty: true, saveStatus: 'conflict',
        conflict: { serverVersion: null, detectedAt: Date.now() },
      })
    })
    vi.mocked(getCanvas).mockClear()
    vi.mocked(saveCanvas).mockClear()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '以本地为准' }))
    })

    await waitFor(() => expect(getCanvas).toHaveBeenCalledWith('canvas-1'))
    await waitFor(() => expect(saveCanvas).toHaveBeenCalled())
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local'])
  })
})

describe('冲突处理后的本地备份', () => {
  it('载入服务器版本后仍可下载刚才的本地备份，确认后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => {
      useCanvasStore.setState({
        conflict: null,
        dirty: false,
        conflictBackup: {
          schema: 'huabu.draft/1', canvasId: 'canvas-1', server: 'http://localhost:8000',
          userId: 'user-a', baseVersion: 4, savedAt: Date.now(),
          viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
        },
      })
    })

    expect(screen.getByText(/本地备份仍然保留/)).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    })
    expect(screen.queryByText(/本地备份仍然保留/)).toBeNull()
    expect(useCanvasStore.getState().conflictBackup).toBeNull()
  })
})

describe('本机草稿的恢复入口', () => {
  it('检测到草稿时提供恢复，不自动覆盖服务器内容', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    await act(async () => {
      useCanvasStore.setState({
        draftOffer: {
          stale: false,
          blank: false,
          draft: {
            schema: 'huabu.draft/1', canvasId: 'canvas-1', server: 'http://localhost:8000',
            userId: 'user-a', baseVersion: 4, savedAt: Date.now(),
            viewport: { x: 0, y: 0, zoom: 1 },
            nodes: [
              { id: 'draft-1', kind: 'text', title: '草稿节点', x: 1, y: 2, status: 'idle', params: {} },
            ],
            edges: [], groups: [],
          },
        },
      })
    })

    expect(screen.getByText(/未同步的本机草稿/)).toBeInTheDocument()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['srv'])

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '恢复草稿' }))
    })
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['draft-1'])
  })

  it('本机备份写不进去时就地提示，不谎称已备份', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => {
      useCanvasStore.setState({ draftStatus: 'failed', draftError: '本机存储已满，本机备份未写入' })
    })
    expect(screen.getByText(/本机存储已满/)).toBeInTheDocument()
  })
})

describe('关窗前的提醒', () => {
  it('有未保存内容时拦 beforeunload，保存干净后不拦', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    await act(async () => { useCanvasStore.setState({ dirty: true }) })
    const blocked = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(blocked)
    expect(blocked.defaultPrevented).toBe(true)

    await act(async () => {
      useCanvasStore.setState({ dirty: false, saveStatus: 'saved' })
    })
    const allowed = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(allowed)
    expect(allowed.defaultPrevented).toBe(false)
  })
})

describe('加载失败', () => {
  it('画布拉不下来时显示原因与重载入口，不当成空画布', async () => {
    vi.mocked(getCanvas).mockRejectedValueOnce(new Error('服务器开小差'))
    render(<CanvasPage onLogout={() => {}} />)
    await waitFor(() => expect(screen.getByText(/服务器开小差/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '重新加载画布' })).toBeInTheDocument()
  })
})

describe('关窗瞬间的草稿保护', () => {
  it('关窗时同步写草稿，不等 600ms 防抖', async () => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    await act(async () => { useCanvasStore.setState({ dirty: true }) })
    // 立刻关窗：定时器还来不及跑
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(useCanvasStore.getState().draftStatus).toBe('written')
    expect(Object.keys(localStorage).some((k) => k.startsWith('huabu_draft:v1:'))).toBe(true)
  })
})

describe('草稿提示要区分旧基线与空画布', () => {
  const offer = (patch: { stale?: boolean; blank?: boolean }) => ({
    stale: false, blank: false,
    draft: {
      schema: 'huabu.draft/1', canvasId: 'canvas-1', server: 'http://localhost:8000',
      userId: 'user-a', baseVersion: 4, savedAt: Date.now(),
      viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
    },
    ...patch,
  })

  it('旧基线草稿明确提示服务器已被别处更新', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => { useCanvasStore.setState({ draftOffer: offer({ stale: true }) }) })
    expect(screen.getByText(/旧基线/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复草稿' })).toBeInTheDocument()
  })

  it('空画布草稿明确提示是空快照，仍然可以恢复', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => { useCanvasStore.setState({ draftOffer: offer({ blank: true }) }) })
    expect(screen.getByText(/空画布/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复草稿' })).toBeInTheDocument()
  })
})

describe('冲突处理后横幅文案与用户的选择一致', () => {
  const backup = {
    schema: 'huabu.draft/1', canvasId: 'canvas-1', server: 'http://localhost:8000',
    userId: 'user-a', baseVersion: 4, savedAt: Date.now(),
    viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
  }

  async function mountWithBackup(resolution: 'keep-local' | 'use-server' | null) {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => {
      useCanvasStore.setState({
        conflict: null, dirty: false, conflictBackup: backup, conflictResolution: resolution,
      })
    })
  }

  it('选择"以本地为准"保存成功后，不再声称已载入服务器版本', async () => {
    await mountWithBackup('keep-local')
    expect(screen.getByText(/本地备份仍然保留/)).toBeInTheDocument()
    expect(screen.queryByText(/已载入服务器版本/)).toBeNull()
    expect(screen.getByText(/已按你的选择用本地内容/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下载本地备份' })).toBeInTheDocument()
  })

  it('选择"载入服务器版本"后才提示已载入服务器版本', async () => {
    await mountWithBackup('use-server')
    expect(screen.getByText(/已载入服务器版本/)).toBeInTheDocument()
    expect(screen.getByText(/本地备份仍然保留/)).toBeInTheDocument()
  })

  it('选择未知时用通用文字，不冒充任何一种结论', async () => {
    await mountWithBackup(null)
    expect(screen.getByText(/本地备份仍然保留/)).toBeInTheDocument()
    expect(screen.queryByText(/已载入服务器版本/)).toBeNull()
    expect(screen.queryByText(/已按你的选择用本地内容/)).toBeNull()
  })
})

describe('以本地为准：覆盖写入的真实结果', () => {
  // 冲突备份要靠身份解析才写得出来（buildDraft 需要 currentIdentity）
  beforeEach(() => {
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
  })

  const conflictState = () => {
    useCanvasStore.setState({
      nodes: [{
        id: 'local', type: 'text', position: { x: 0, y: 0 },
        data: { kind: 'text', title: 'local', status: 'idle' },
      }],
      edges: [], groups: [], dirty: true, version: 4,
      saveStatus: 'conflict', conflict: { serverVersion: null, detectedAt: Date.now() },
      conflictBackup: null, conflictResolution: null,
    })
  }

  it('GET 成功但覆盖 PUT 还在飞时不声称保存成功', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => { conflictState() })

    let finish!: (value: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '以本地为准' }))
      })
      await waitFor(() => expect(saveCanvas).toHaveBeenCalled())

      expect(screen.getByText(/正在写回服务器/)).toBeInTheDocument()
      expect(screen.queryByText(/保存成功/)).toBeNull()
    } finally {
      // 无论断言是否通过都要放掉这次 PUT，否则保存队列会卡住后续用例
      await act(async () => { finish(serverCanvas as never) })
    }
  })

  it('GET 成功但覆盖 PUT 网络失败时如实报失败，并保留可下载备份', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    await act(async () => { conflictState() })

    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('无法连接服务器'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '以本地为准' }))
    })

    await waitFor(() => expect(useCanvasStore.getState().saveStatus).toBe('error'))
    expect(screen.getByText(/写回服务器失败/)).toBeInTheDocument()
    // 失败原因会同时出现在"保存失败"横幅与备份横幅里
    expect(screen.getAllByText(/无法连接服务器/).length).toBeGreaterThan(0)
    expect(screen.queryByText(/保存成功/)).toBeNull()
    expect(screen.getByRole('button', { name: '下载本地备份' })).toBeInTheDocument()
    // 本地内容与草稿都还在，等用户决定
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local'])
    expect(useCanvasStore.getState().draftStatus).toBe('written')
  })
})

describe('引导模板弹窗的页面级入口', () => {
  it('空画布入口打开弹窗，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('stage-open-guided'))
    const dialog = await screen.findByTestId('guided-dialog')
    expect(dialog).toHaveAttribute('data-origin', '1,2')
    fireEvent.click(screen.getByTestId('guided-dialog-close'))
    await waitFor(() => expect(screen.queryByTestId('guided-dialog')).not.toBeInTheDocument())
  })

  it('非空画布的 Dock 入口同样能打开', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('dock-open-guided'))
    const dialog = await screen.findByTestId('guided-dialog')
    expect(dialog).toHaveAttribute('data-origin', '3,4')
  })

  it('project store 的 canvasId 一变就立即关闭，不等新画布加载', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('stage-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()

    // 只改 project store：此时并没有新的 loadFromServer 发生
    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(screen.queryByTestId('guided-dialog')).not.toBeInTheDocument())
  })
})

describe('任务中心定位：预取画布只消费一次', () => {
  const targetCanvas = {
    canvas_id: 'canvas-9', name: '目标画布', version: 7,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [{ id: 'image-9', kind: 'image', title: '任务目标', x: 10, y: 20, status: 'succeeded', params: {} }],
    edges: [], groups: [],
  }

  function primePrepared() {
    useProjectStore.setState({
      view: 'canvas',
      projectId: 'p9',
      canvasId: 'canvas-9',
      canvases: [{ id: 'canvas-9', name: '目标画布' }],
      preparedCanvas: { canvasId: 'canvas-9', state: targetCanvas as never, requestId: 41 },
      pendingTaskFocus: { canvasId: 'canvas-9', nodeId: 'image-9', requestId: 41 },
    })
  }

  it('有预取状态时直接用预取内容装载，不发 GET', async () => {
    primePrepared()
    render(<CanvasPage onLogout={() => {}} />)

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['image-9'])
    })
    expect(getCanvas).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().version).toBe(7)
  })

  it('StrictMode 重入也不发第二次 GET', async () => {
    primePrepared()
    render(
      <StrictMode>
        <CanvasPage onLogout={() => {}} />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['image-9'])
    })
    expect(getCanvas).not.toHaveBeenCalled()
  })

  it('没有预取时普通切图仍按原路径 GET 一次', async () => {
    // 内容还停在 canvas-1，项目切到 canvas-2：这是一次真实切图，必须重新 GET
    useProjectStore.setState({
      view: 'canvas', projectId: 'p1', canvasId: 'canvas-2',
      preparedCanvas: null, pendingTaskFocus: null,
    })
    useCanvasStore.setState({ canvasId: 'canvas-1' })
    vi.mocked(getCanvas).mockResolvedValue({ ...serverCanvas, canvas_id: 'canvas-2' } as never)

    render(<CanvasPage onLogout={() => {}} />)

    await waitFor(() => expect(getCanvas).toHaveBeenCalledWith('canvas-2'))
    expect(getCanvas).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().canvasId).toBe('canvas-2')
  })
})

describe('分镜创作弹窗的页面级入口', () => {
  it('Dock 常显入口打开窗口，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    const dialog = await screen.findByTestId('storyboard-dialog-page')
    expect(dialog).toHaveAttribute('data-origin', '5,6')
    fireEvent.click(screen.getByTestId('storyboard-dialog-page-close'))
    await waitFor(() => expect(screen.queryByTestId('storyboard-dialog-page')).not.toBeInTheDocument())
  })

  it('两个弹窗互斥：打开分镜会关掉模板，反之亦然', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    expect(await screen.findByTestId('storyboard-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('guided-dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()
    expect(screen.queryByTestId('storyboard-dialog-page')).not.toBeInTheDocument()
  })

  it('切画布立即关闭分镜窗口，不等新画布加载', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    expect(await screen.findByTestId('storyboard-dialog-page')).toBeInTheDocument()

    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(screen.queryByTestId('storyboard-dialog-page')).not.toBeInTheDocument())
  })

  it('原有模板入口、侧栏与后台宿主都还在', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.getByTestId('stage')).toBeInTheDocument()
    expect(screen.getByTestId('dock-open-guided')).toBeInTheDocument()
    expect(screen.getByText('侧栏')).toBeInTheDocument()
    expect(screen.getByText('顶栏')).toBeInTheDocument()
  })
})

describe('分镜成片入口（Dock 常显 → CanvasPage 挂弹窗）', () => {
  it('点击"分镜成片"打开弹窗，可以关闭', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    expect(screen.queryByTestId('assembly-dialog-page')).toBeNull()
    fireEvent.click(screen.getByTestId('dock-open-assembly'))
    expect(screen.getByTestId('assembly-dialog-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('assembly-dialog-page-close'))
    expect(screen.queryByTestId('assembly-dialog-page')).toBeNull()
  })

  it('与分镜创作、模板窗口互斥：同一时刻只留一个', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    expect(screen.getByTestId('storyboard-dialog-page')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('dock-open-assembly'))
    expect(screen.getByTestId('assembly-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('storyboard-dialog-page')).toBeNull()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(screen.getByTestId('guided-dialog')).toBeInTheDocument()
    expect(screen.queryByTestId('assembly-dialog-page')).toBeNull()
  })

  it('切画布立即卸载弹窗（不把旧画布的成片窗口带过去）', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('dock-open-assembly'))
    expect(screen.getByTestId('assembly-dialog-page')).toBeInTheDocument()

    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    expect(screen.queryByTestId('assembly-dialog-page')).toBeNull()
  })
})

describe('分镜表：顶栏入口与窗口互斥', () => {
  it('顶栏入口打开分镜表，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.queryByTestId('storyboard-table-page')).toBeNull()
    fireEvent.click(screen.getByTestId('topbar-open-table'))
    expect(await screen.findByTestId('storyboard-table-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('storyboard-table-page-close'))
    await waitFor(() => expect(screen.queryByTestId('storyboard-table-page')).not.toBeInTheDocument())
  })

  it('四个创作窗口互斥：分镜表与另外三个互相挤掉', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('topbar-open-table'))
    expect(await screen.findByTestId('storyboard-table-page')).toBeInTheDocument()
    expect(screen.queryByTestId('guided-dialog')).toBeNull()

    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    expect(await screen.findByTestId('storyboard-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('storyboard-table-page')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-table'))
    expect(await screen.findByTestId('storyboard-table-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('dock-open-assembly'))
    expect(await screen.findByTestId('assembly-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('storyboard-table-page')).toBeNull()
  })

  it('切画布立即关闭分镜表（不把旧画布的窗口带过去）', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('topbar-open-table'))
    expect(await screen.findByTestId('storyboard-table-page')).toBeInTheDocument()

    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(screen.queryByTestId('storyboard-table-page')).not.toBeInTheDocument())
  })

  it('定位走既有的节点焦点通道：设置一次性焦点并关闭窗口', async () => {
    useProjectStore.setState({
      projectId: 'project-1',
      canvases: [{ id: 'canvas-1', name: '画布 1' }],
    })
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('topbar-open-table'))

    await act(async () => {
      fireEvent.click(screen.getByTestId('storyboard-table-page-reveal'))
    })

    await waitFor(() => expect(screen.queryByTestId('storyboard-table-page')).toBeNull())
    expect(useProjectStore.getState().pendingTaskFocus).toMatchObject({
      canvasId: 'canvas-1',
      nodeId: 'srv',
    })
  })
})

describe('素材中心：顶栏入口与五窗口互斥', () => {
  // 上一个用例的"任务定位"会在 project store 留下预取/一次性焦点；本组用例
  // 走的是普通导航路径，先把它们清干净，避免误命中预取导致不发 GET
  beforeEach(() => {
    useProjectStore.setState({ preparedCanvas: null, pendingTaskFocus: null })
  })

  it('顶栏入口打开素材中心，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.queryByTestId('media-library-page')).toBeNull()
    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('media-library-page-close'))
    await waitFor(() => expect(screen.queryByTestId('media-library-page')).not.toBeInTheDocument())
  })

  it('五个窗口互斥：素材中心与另外四个互相挤掉', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()
    expect(screen.queryByTestId('guided-dialog')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-table'))
    expect(await screen.findByTestId('storyboard-table-page')).toBeInTheDocument()
    expect(screen.queryByTestId('media-library-page')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('dock-open-assembly'))
    expect(await screen.findByTestId('assembly-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('media-library-page')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('dock-open-storyboard'))
    expect(await screen.findByTestId('storyboard-dialog-page')).toBeInTheDocument()
    expect(screen.queryByTestId('media-library-page')).toBeNull()
  })

  it('切画布立即关闭素材中心（不把旧画布的窗口带过去）', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()

    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(screen.queryByTestId('media-library-page')).not.toBeInTheDocument())
  })

  it('原有侧栏、模板入口、分镜入口、任务宿主都还在', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.getByTestId('stage')).toBeInTheDocument()
    expect(screen.getByTestId('dock-open-guided')).toBeInTheDocument()
    expect(screen.getByTestId('dock-open-storyboard')).toBeInTheDocument()
    expect(screen.getByTestId('dock-open-assembly')).toBeInTheDocument()
    expect(screen.getByTestId('topbar-open-table')).toBeInTheDocument()
    expect(screen.getByText('侧栏')).toBeInTheDocument()
  })
})

describe('技能库 / 案例库：顶栏入口与七窗口互斥', () => {
  beforeEach(() => {
    useProjectStore.setState({ preparedCanvas: null, pendingTaskFocus: null })
  })

  it('顶栏入口打开技能库，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.queryByTestId('skill-library-page')).toBeNull()
    fireEvent.click(screen.getByTestId('topbar-open-skills'))
    expect(await screen.findByTestId('skill-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('skill-library-page-close'))
    await waitFor(() => expect(screen.queryByTestId('skill-library-page')).not.toBeInTheDocument())
  })

  it('顶栏入口打开案例库，关闭后消失', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()
    expect(screen.queryByTestId('case-library-page')).toBeNull()
    fireEvent.click(screen.getByTestId('topbar-open-cases'))
    expect(await screen.findByTestId('case-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('case-library-page-close'))
    await waitFor(() => expect(screen.queryByTestId('case-library-page')).not.toBeInTheDocument())
  })

  it('技能库与案例库互相挤掉，也会挤掉素材中心和模板窗口', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('topbar-open-skills'))
    expect(await screen.findByTestId('skill-library-page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('topbar-open-cases'))
    expect(await screen.findByTestId('case-library-page')).toBeInTheDocument()
    expect(screen.queryByTestId('skill-library-page')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-library'))
    expect(await screen.findByTestId('media-library-page')).toBeInTheDocument()
    expect(screen.queryByTestId('case-library-page')).toBeNull()

    fireEvent.click(screen.getByTestId('topbar-open-skills'))
    expect(await screen.findByTestId('skill-library-page')).toBeInTheDocument()
    expect(screen.queryByTestId('media-library-page')).toBeNull()

    fireEvent.click(screen.getByTestId('dock-open-guided'))
    expect(await screen.findByTestId('guided-dialog')).toBeInTheDocument()
    expect(screen.queryByTestId('skill-library-page')).toBeNull()
  })

  it('切画布立即关闭技能库与案例库（不把旧画布的窗口带过去）', async () => {
    render(<CanvasPage onLogout={() => {}} />)
    await loaded()

    fireEvent.click(screen.getByTestId('topbar-open-skills'))
    expect(await screen.findByTestId('skill-library-page')).toBeInTheDocument()
    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(screen.queryByTestId('skill-library-page')).not.toBeInTheDocument())

    fireEvent.click(screen.getByTestId('topbar-open-cases'))
    expect(await screen.findByTestId('case-library-page')).toBeInTheDocument()
    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-3' })
    })
    await waitFor(() => expect(screen.queryByTestId('case-library-page')).not.toBeInTheDocument())
  })
})
