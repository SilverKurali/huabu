import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  NetworkError, generate, getProjectCanvas, getTask, listCanvases, listProjects,
  listTaskHistory, refreshBalances, saveCanvas, type ModelDto, type TaskDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'
import { useRunner } from '@/canvas/runnerStore'
import {
  buildImageBatchPlan, planImageBatch, type ImageBatchPlan,
} from '@/canvas/storyboard-table/imageBatch'
import { canvasBinding, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'
import { useTaskStore } from '@/task/store'

import App from './App'

vi.mock('./pages/CanvasPage', () => ({
  default: ({ interactionEnabled }: { interactionEnabled?: boolean }) => (
    <div data-testid="canvas-page" data-interaction-enabled={interactionEnabled}>
      画布工作区
    </div>
  ),
}))
vi.mock('./pages/Login', () => ({
  default: ({ onSuccess }: { onSuccess: (token: string) => void }) => (
    <button onClick={() => onSuccess('token-fresh')}>登录入口</button>
  ),
}))
vi.mock('./pages/ShareView', async () => {
  const { useState } = await import('react')
  return {
    default: ({ token }: { token: string }) => {
      const [draft, setDraft] = useState('')
      return (
        <div>
          <div>公开分享：{token}</div>
          <input
            aria-label="分享评论草稿"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      )
    },
  }
})
vi.mock('./project/ExploreView', async () => {
  const { useState } = await import('react')
  return {
    default: () => {
      const [draft, setDraft] = useState('')
      return (
        <div>
          <div>作品广场</div>
          <input
            aria-label="广场搜索草稿"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      )
    },
  }
})

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listProjects: vi.fn(),
  createProject: vi.fn(),
  listCanvases: vi.fn(),
  getProjectCanvas: vi.fn(),
  saveCanvas: vi.fn(),
  listTaskHistory: vi.fn(),
  generate: vi.fn(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
}))

const emptyCanvas = {
  canvas_id: 'canvas-1', name: '画布 1', version: 1,
  viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
}

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  localStorage.clear()
  useProjectStore.setState({
    view: 'canvas', projects: [], projectId: null, canvases: [], canvasId: null,
    loading: false, error: '', failure: null,
  })
  vi.mocked(listProjects).mockReset()
  vi.mocked(listCanvases).mockReset().mockResolvedValue([{ id: 'canvas-1', name: '画布 1' }])
  vi.mocked(getProjectCanvas).mockReset().mockResolvedValue(emptyCanvas)
  vi.mocked(saveCanvas).mockReset().mockResolvedValue(emptyCanvas as never)
  vi.mocked(listTaskHistory).mockReset()
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-1', version: 3, dirty: false,
    saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null, conflictBackup: null,
    draftStatus: 'idle', draftError: '', draftOffer: null,
    credits: 99, freeCredits: 40, freeWallet: null, models: [], modelsLoaded: true,
  })
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(generate).mockReset()
  vi.mocked(getTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
  useRunner.getState().reset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('hash 分享路由', () => {
  function changeHash(hash: string) {
    act(() => {
      window.history.replaceState(null, '', hash || '/')
      fireEvent(window, new HashChangeEvent('hashchange'))
    })
  }

  async function renderLoadedExplore() {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '项目', folder: '' }])
    const beginSession = vi.spyOn(useCanvasStore.getState(), 'beginSession')
    const boot = vi.spyOn(useProjectStore.getState(), 'boot')
    render(<App />)
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())
    act(() => { useProjectStore.setState({ view: 'explore' }) })
    expect(screen.getByText('作品广场')).toBeInTheDocument()
    expect(beginSession).toHaveBeenCalledTimes(1)
    expect(boot).toHaveBeenCalledTimes(1)
    expect(listProjects).toHaveBeenCalledTimes(1)
    return { beginSession, boot }
  }

  it('初次 hash 直接打开公开分享页，匿名时不启动会话', () => {
    window.history.replaceState(null, '', '#/share/work%20one')
    const beginSession = vi.spyOn(useCanvasStore.getState(), 'beginSession')

    render(<App />)

    expect(screen.getByText('公开分享：work one')).toBeVisible()
    expect(screen.getByText('登录入口')).not.toBeVisible()
    expect(beginSession).not.toHaveBeenCalled()
    expect(listProjects).not.toHaveBeenCalled()
  })

  it('分享覆盖期间保持已登录广场及其草稿挂载', async () => {
    await renderLoadedExplore()
    fireEvent.change(screen.getByLabelText('广场搜索草稿'), { target: { value: '保留搜索' } })

    changeHash('#/share/work%20two')

    expect(screen.getByText('公开分享：work two')).toBeVisible()
    expect(screen.getByText('作品广场')).toBeInTheDocument()
    expect(screen.getByLabelText('广场搜索草稿')).toHaveValue('保留搜索')
  })

  it('广场分享往返保留原视图和任务中心且只启动一次', async () => {
    const { beginSession, boot } = await renderLoadedExplore()
    vi.mocked(listTaskHistory).mockResolvedValue({ items: [], next_cursor: null })
    act(() => { useProjectStore.setState({ view: 'projects' }) })
    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument())
    act(() => { useProjectStore.setState({ view: 'explore' }) })
    fireEvent.change(screen.getByLabelText('广场搜索草稿'), { target: { value: '保留搜索' } })

    changeHash('#/share/work-one')
    changeHash('')

    await waitFor(() => expect(screen.getByText('作品广场')).toBeInTheDocument())
    expect(useProjectStore.getState().view).toBe('explore')
    expect(screen.getByLabelText('广场搜索草稿')).toHaveValue('保留搜索')
    expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument()
    expect(beginSession).toHaveBeenCalledTimes(1)
    expect(boot).toHaveBeenCalledTimes(1)
  })

  it('分享通过显式 prop 停用画布交互并在返回时恢复', async () => {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '项目', folder: '' }])
    render(<App />)
    await waitFor(() => expect(screen.getByTestId('canvas-page')).toBeInTheDocument())
    expect(screen.getByTestId('canvas-page')).toHaveAttribute('data-interaction-enabled', 'true')

    changeHash('#/share/work-one')
    expect(screen.getByTestId('canvas-page')).toHaveAttribute('data-interaction-enabled', 'false')

    changeHash('')
    expect(screen.getByTestId('canvas-page')).toHaveAttribute('data-interaction-enabled', 'true')
  })

  it('进入分享及 A 切 B 聚焦新内容，返回恢复原焦点', async () => {
    await renderLoadedExplore()
    const original = screen.getByLabelText('广场搜索草稿')
    original.focus()
    expect(original).toHaveFocus()

    changeHash('#/share/work-a')
    expect(screen.getByTestId('share-focus')).toHaveFocus()

    screen.getByLabelText('分享评论草稿').focus()
    changeHash('#/share/work-b')
    expect(screen.getByTestId('share-focus')).toHaveFocus()

    changeHash('')
    expect(original).toHaveFocus()
  })

  it('hashchange 提交后浏览器隐藏导致失焦时仍恢复进入前元素', async () => {
    await renderLoadedExplore()
    const original = screen.getByLabelText('广场搜索草稿')
    original.focus()
    const loseFocus = () => original.blur()
    window.addEventListener('hashchange', loseFocus, { once: true })

    changeHash('#/share/work-a')
    expect(screen.getByTestId('share-focus')).toHaveFocus()

    changeHash('')
    expect(original).toHaveFocus()
  })

  it('任务中心仍打开时分享返回优先聚焦可见 dialog panel', async () => {
    await renderLoadedExplore()
    vi.mocked(listTaskHistory).mockResolvedValue({ items: [], next_cursor: null })
    act(() => { useProjectStore.setState({ view: 'projects' }) })
    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument())
    const panel = document.querySelector<HTMLElement>('.tc-panel')!
    await waitFor(() => expect(panel).toHaveFocus())
    act(() => { useProjectStore.setState({ view: 'explore' }) })
    const outside = screen.getByLabelText('广场搜索草稿')
    outside.focus()

    changeHash('#/share/work-one')
    expect(screen.getByTestId('share-focus')).toHaveFocus()
    changeHash('')

    expect(panel).toHaveFocus()
    expect(outside).not.toHaveFocus()
  })

  it('分享页清空 hash 返回时恢复登录守卫且不启动匿名会话', () => {
    window.history.replaceState(null, '', '#/share/work-one')
    const beginSession = vi.spyOn(useCanvasStore.getState(), 'beginSession')
    render(<App />)
    expect(screen.getByText('公开分享：work-one')).toBeVisible()

    changeHash('')

    expect(screen.getByText('登录入口')).toBeVisible()
    expect(screen.queryByText('公开分享：work-one')).toBeNull()
    expect(beginSession).not.toHaveBeenCalled()
    expect(listProjects).not.toHaveBeenCalled()
  })

  it('后续变成无效 hash 时不保留旧的分享视图', () => {
    window.history.replaceState(null, '', '#/share/work-one')
    render(<App />)

    changeHash('#/share/not/valid')

    expect(screen.getByText('登录入口')).toBeVisible()
    expect(screen.queryByText('公开分享：work-one')).toBeNull()
  })

  it('初次 hash 含 malformed 百分号时回退登录而不抛错', () => {
    window.history.replaceState(null, '', '#/share/%')

    expect(() => render(<App />)).not.toThrow()

    expect(screen.getByText('登录入口')).toBeVisible()
    expect(screen.queryByText(/^公开分享：/)).toBeNull()
  })

  it('有效分享变成 malformed UTF-8 时回退登录而不抛错', () => {
    window.history.replaceState(null, '', '#/share/work-one')
    const addListener = vi.spyOn(window, 'addEventListener')
    render(<App />)
    const registration = addListener.mock.calls.find(([type]) => type === 'hashchange')
    expect(registration).toBeDefined()
    window.history.replaceState(null, '', '#/share/%E0%A4%A')

    expect(() => act(() => {
      const listener = registration?.[1]
      if (typeof listener === 'function') listener(new HashChangeEvent('hashchange'))
    })).not.toThrow()

    expect(screen.getByText('登录入口')).toBeVisible()
    expect(screen.queryByText('公开分享：work-one')).toBeNull()
  })

  it('有效分享 A 切到 B 时重置评论等组件内状态', () => {
    window.history.replaceState(null, '', '#/share/work-a')
    render(<App />)
    fireEvent.change(screen.getByLabelText('分享评论草稿'), { target: { value: 'A 的评论' } })

    changeHash('#/share/work-b')

    expect(screen.getByText('公开分享：work-b')).toBeVisible()
    expect(screen.getByLabelText('分享评论草稿')).toHaveValue('')
  })

  it('卸载时移除 hashchange 监听', () => {
    const addListener = vi.spyOn(window, 'addEventListener')
    const removeListener = vi.spyOn(window, 'removeEventListener')
    try {
      const { unmount } = render(<App />)
      const registration = addListener.mock.calls.find(([type]) => type === 'hashchange')
      expect(registration).toBeDefined()

      unmount()

      expect(removeListener).toHaveBeenCalledWith('hashchange', registration?.[1])
    } finally {
      addListener.mockRestore()
      removeListener.mockRestore()
    }
  })
})

describe('启动失败不能变成可编辑的空画布', () => {
  it('服务器连不上时显示真实原因与重试/返回登录，不渲染画布', async () => {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockRejectedValue(new NetworkError())

    render(<App />)

    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument())
    expect(screen.getByText(/无法连接服务器/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回登录' })).toBeInTheDocument()
    expect(screen.queryByText('画布工作区')).toBeNull()
  })

  it('点重试会重新走启动流程，成功后进入画布', async () => {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockRejectedValueOnce(new NetworkError())
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '我的项目', folder: '' }])

    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())
    expect(useProjectStore.getState().error).toBe('')
  })

  it('返回登录会清掉本机登录态，回到登录入口', async () => {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockRejectedValue(new NetworkError())

    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: '返回登录' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '返回登录' }))
    await waitFor(() => expect(screen.getByText('登录入口')).toBeInTheDocument())
    expect(localStorage.getItem('huabu_token')).toBeNull()
  })
})

describe('退出登录不能假装内容已经保住', () => {
  const node = (id: string): CanvasNode => ({
    id, type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: id, status: 'idle' },
  })

  async function bootThenProjects() {
    localStorage.setItem('huabu_token', 'token-abc')
    localStorage.setItem(
      'huabu_token',
      `x.${Buffer.from(JSON.stringify({ sub: 'user-a' })).toString('base64url')}.y`,
    )
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '项目', folder: '' }])
    render(<App />)
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())
    act(() => { useProjectStore.setState({ view: 'projects' }) })
  }

  it('保存失败且本机备份也失败时用 FormDialog 确认；取消则原地不动', async () => {
    await bootThenProjects()
    useCanvasStore.setState({ nodes: [node('a')], dirty: true })
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    const dialog = await screen.findByRole('dialog', { name: '未保存的修改' })
    expect(dialog).toHaveTextContent(
      '画布没能保存到服务器（断网），本机备份也没有写入成功。现在退出会丢失这些编辑。仍要退出？',
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(localStorage.getItem('huabu_token')).not.toBeNull()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    expect(screen.getByText('项目')).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()

    setItem.mockRestore()
    confirm.mockRestore()
  })

  it('确认放弃未保存修改后才退出登录', async () => {
    await bootThenProjects()
    useCanvasStore.setState({ nodes: [node('a')], dirty: true })
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await screen.findByRole('dialog', { name: '未保存的修改' })
    fireEvent.click(screen.getByRole('button', { name: '仍要退出' }))

    await screen.findByText('登录入口')
    expect(localStorage.getItem('huabu_token')).toBeNull()
    expect(useCanvasStore.getState().nodes).toEqual([])
  })

  it('本机备份成功时允许直接退出，并清空上个账号的钱包/模型/任务提示', async () => {
    await bootThenProjects()
    useCanvasStore.setState({
      nodes: [node('a')], dirty: true, credits: 120, freeCredits: 40, modelsLoaded: true,
    })
    useTaskStore.setState({
      notices: [{ id: 't1', nodeId: 'a', nodeTitle: 'a', modelId: 'm', status: 'running', createdAt: 1 }],
    })
    useRunner.setState({ running: true, total: 3, current: 'a' })
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    const confirm = vi.spyOn(window, 'confirm')

    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(screen.getByText('登录入口')).toBeInTheDocument())

    expect(confirm).not.toHaveBeenCalled()
    const canvas = useCanvasStore.getState()
    expect(canvas.credits).toBe(0)
    expect(canvas.freeCredits).toBe(0)
    expect(canvas.freeWallet).toBeNull()
    expect(canvas.models).toEqual([])
    expect(canvas.modelsLoaded).toBe(false)
    expect(canvas.nodes).toEqual([])
    expect(useTaskStore.getState().notices).toEqual([])
    expect(useRunner.getState().running).toBe(false)
    expect(useProjectStore.getState().canvasId).toBeNull()

    confirm.mockRestore()
  })
})

describe('任务中心的双入口与退出清理', () => {
  async function openProjects() {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '项目', folder: '' }])
    render(<App />)
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())
    act(() => { useProjectStore.setState({ view: 'projects' }) })
    await waitFor(() => expect(screen.getByText('项目')).toBeInTheDocument())
  }

  it('项目页入口打开同一个任务中心弹窗，关闭后消失', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue({ items: [], next_cursor: null })
    await openProjects()

    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('暂无任务记录')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '任务中心' })).toBeNull())
  })

  it('打开/关闭任务中心不动原有的生成通知', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue({ items: [], next_cursor: null })
    useTaskStore.setState({
      notices: [{ id: 't1', nodeId: 'a', nodeTitle: 'a', modelId: 'm', status: 'running', createdAt: 1 }],
    })
    await openProjects()

    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    expect(useTaskStore.getState().notices.map((n) => n.id)).toEqual(['t1'])
  })

  it('退出登录会关掉任务中心并回到登录页', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue({ items: [], next_cursor: null })
    await openProjects()
    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '退出' }))

    await waitFor(() => expect(screen.getByText('登录入口')).toBeInTheDocument())
    expect(screen.queryByRole('dialog', { name: '任务中心' })).toBeNull()
    expect(localStorage.getItem('huabu_token')).toBeNull()
  })
})

/**
 * 登出必须让旧批次彻底失效（R9 回归）。
 *
 * 真实缺陷：`resetUserState` 直接 `useRunner.setState` 清字段，但**没有推进运行
 * 世代**；登出前那一批的 generate/poll 迟到回来时仍被视为"当前实例"，于是它的
 * 镜头标题、失败/未确认信息会被写回刚退出（或新账号）的运行条上。
 */
describe('退出登录让在跑的批次彻底失效', () => {
  const tokenFor = (sub: string) => [
    btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
    btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
    'sig',
  ].join('.')

  const imageNode: CanvasNode = {
    id: 'img-1', type: 'image', position: { x: 0, y: 0 },
    data: { kind: 'image', title: '第一镜', status: 'idle', prompt: '画面', modelId: 'uid-image-a' },
  }
  const shotGroup: CanvasGroup = {
    id: 'g-1', name: '镜头 1', x: 0, y: 0, w: 420, h: 440, memberIds: ['img-1'],
  }
  const imageModel: ModelDto = {
    uid: 'uid-image-a', id: 'image-a', provider: 'p', display_name: '图片模型 A',
    kind: 'image', credit_rate: 3, supports_reference: true,
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }

  function batchPlan(): ImageBatchPlan {
    const state = useCanvasStore.getState()
    const context = {
      nodes: state.nodes,
      edges: state.edges,
      groups: state.groups,
      models: state.models,
      credits: state.credits,
      freeCredits: state.freeCredits,
    }
    const table = planImageBatch(context)
    const binding = canvasBinding()
    if (!binding) throw new Error('测试需要真实画布绑定')
    const result = buildImageBatchPlan({
      context,
      items: table.items,
      binding,
      token: currentToken(),
      navigation: useProjectStore.getState().canvasId,
      freshModels: state.models,
      ownedAssets: [],
      balances: { credits: state.credits, freeCredits: state.freeCredits },
    })
    if (!result.ok) throw new Error(result.message)
    return result.plan
  }

  it('登出后旧批次的任务迟到返回：运行条上没有旧标题/未确认信息', async () => {
    localStorage.setItem('huabu_token', tokenFor('user-a'))
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '我的项目', folder: '' }])
    vi.mocked(getProjectCanvas).mockResolvedValue({
      canvas_id: 'canvas-1', name: '画布 1', version: 3,
      viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
    })
    useCanvasStore.setState({
      nodes: [imageNode], edges: [], groups: [shotGroup], canvasId: 'canvas-1',
      version: 3, dirty: false, models: [imageModel], modelsLoaded: true,
      credits: 100, freeCredits: 0,
    })
    useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p1' })

    render(<App />)
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())

    const gate = deferred<TaskDto>()
    let resolveGenerate!: (value: { task_id: string; credits_left: number; credit_cost: number }) => void
    vi.mocked(generate).mockReset().mockReturnValue(new Promise((res) => { resolveGenerate = res }) as never)
    vi.mocked(getTask).mockReset().mockReturnValue(gate.promise as never)
    vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)

    let batch: Promise<void> | undefined
    await act(async () => {
      batch = useRunner.getState().runStoryboardImages(batchPlan())
    })
    await waitFor(() => expect(useRunner.getState().mode).toBe('images'))

    // 真实登出入口（退出按钮在项目视图里）
    act(() => { useProjectStore.setState({ view: 'projects' }) })
    await waitFor(() => expect(screen.getByRole('button', { name: '退出' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(screen.getByText('登录入口')).toBeInTheDocument())

    // 旧批次的回执与终态现在才回来
    await act(async () => {
      resolveGenerate({ task_id: 'late-task', credits_left: 97, credit_cost: 3 })
      gate.resolve({
        id: 'late-task', status: 'succeeded', asset_id: 'late-asset',
        error_code: null, error_message: null, credit_cost: 3,
      })
      if (batch) await batch
    })

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('canvas')
    expect(state.current).toBe('')
    expect(state.done).toBe(0)
    expect(state.pending).toEqual([])
    expect(state.failed).toEqual([])
    // 迟到结果也没有写到任何节点上
    expect(useCanvasStore.getState().nodes.find((one) => one.id === 'img-1')?.data.assetId).toBeUndefined()
  })
})

describe('项目动作失败出口挂在 App 外壳', () => {
  async function renderLoadedCanvas() {
    localStorage.setItem('huabu_token', 'token-abc')
    vi.mocked(listProjects).mockResolvedValue([{ id: 'p1', name: '项目', folder: '' }])
    render(<App />)
    await waitFor(() => expect(screen.getByText('画布工作区')).toBeInTheDocument())
  }

  it('store.failure 由 FormDialog 显示，确认后清空', async () => {
    await renderLoadedCanvas()

    act(() => {
      useProjectStore.setState({ failure: { title: '复制项目失败', message: '复制接口原文' } })
    })
    const dialog = await screen.findByRole('alertdialog', { name: '复制项目失败' })
    expect(dialog).toHaveAccessibleDescription('复制接口原文')

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(useProjectStore.getState().failure).toBeNull()
  })

  it('公开分享时不渲染内部失败弹窗（不把内部错误带进公开页）', async () => {
    await renderLoadedCanvas()

    act(() => {
      window.history.replaceState(null, '', '#/share/work-one')
      fireEvent(window, new HashChangeEvent('hashchange'))
    })
    expect(await screen.findByText('公开分享：work-one')).toBeVisible()

    act(() => {
      useProjectStore.setState({ failure: { title: '复制项目失败', message: '复制接口原文' } })
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})
