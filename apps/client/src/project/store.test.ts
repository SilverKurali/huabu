import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, copyProject, deleteCanvas, deleteProject, getCanvas, getProjectCanvas, listCanvases, listProjects, makeCanvas, renameCanvas, saveCanvas } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import * as projectStore from './store'

const { useProjectStore } = projectStore

type LeaveConfirmationHandler = (request: {
  description: string
  confirmLabel: string
}) => Promise<boolean>

let unregisterLeaveConfirmation: (() => void) | undefined

function mockLeaveConfirmation(result: boolean) {
  const register = (projectStore as unknown as {
    registerCanvasLeaveConfirmation?: (handler: LeaveConfirmationHandler) => () => void
  }).registerCanvasLeaveConfirmation
  expect(register).toBeTypeOf('function')
  const handler = vi.fn(async () => result)
  unregisterLeaveConfirmation = register!(handler)
  return handler
}

afterEach(() => {
  unregisterLeaveConfirmation?.()
  unregisterLeaveConfirmation = undefined
})

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  listCanvases: vi.fn(),
  getCanvas: vi.fn(),
  getProjectCanvas: vi.fn(),
  makeCanvas: vi.fn(),
  listProjects: vi.fn(),
  copyProject: vi.fn(),
  deleteProject: vi.fn(),
  deleteCanvas: vi.fn(),
  renameCanvas: vi.fn(),
}))

// 身份可变：用于验证"异步期间换了账号，旧导航结果不得提交"
const identityState = vi.hoisted(() => ({ userId: 'user-a' }))
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: identityState.userId }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

/** 让"未保存保护/flushSave"这类 await 跑完的宏任务 tick（不是计时等待） */
const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

const canvasState = (id: string) => ({
  canvas_id: id, name: `画布 ${id}`, version: 2,
  viewport: {}, nodes: [], edges: [], groups: [],
})

const node = {
  id: 'a', type: 'text' as const, position: { x: 0, y: 0 },
  data: { kind: 'text' as const, title: 'a', status: 'idle' as const },
}

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  identityState.userId = 'user-a'
  vi.mocked(listCanvases).mockReset().mockResolvedValue([{ id: 'c1', name: '画布 1' }, { id: 'c2', name: '画布 2' }])
  vi.mocked(getCanvas).mockReset().mockResolvedValue(canvasState('c2') as never)
  vi.mocked(makeCanvas).mockReset().mockResolvedValue({ id: 'c-new', name: '画布 3' } as never)
  vi.mocked(getProjectCanvas).mockReset().mockResolvedValue(canvasState('c1') as never)
  useProjectStore.setState({
    projectId: 'p1', canvasId: 'c1', loading: false, error: '', failure: null, view: 'canvas',
    canvases: [{ id: 'c1', name: '画布 1' }, { id: 'c2', name: '画布 2' }],
    preparedCanvas: null, pendingTaskFocus: null,
  })
  useCanvasStore.setState({
    canvasId: 'c1', nodes: [node], edges: [], groups: [], dirty: true, version: 2,
    saveStatus: 'dirty', saveError: '', saveAttempts: 0, draftStatus: 'idle', draftError: '',
    draftOffer: null, conflict: null, conflictBackup: null,
  })
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'c1', name: '画布 1', version: 3, viewport: {}, nodes: [], edges: [], groups: [],
  })
})

describe('切画布不会静默丢掉未保存内容', () => {
  it('保存成功时直接切走', async () => {
    await useProjectStore.getState().openCanvas('c2')
    expect(useProjectStore.getState().canvasId).toBe('c2')
  })

  it('保存失败但本机草稿写好时也直接切走（内容可恢复）', async () => {
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    await useProjectStore.getState().openCanvas('c2')
    expect(useProjectStore.getState().canvasId).toBe('c2')
    expect(useCanvasStore.getState().draftStatus).toBe('written')
  })

  it('服务器与本地备份双双失败时通过注入的 FormDialog guard 询问；拒绝则留在原画布', async () => {
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const confirm = vi.spyOn(window, 'confirm')
    const leaveConfirmation = mockLeaveConfirmation(false)

    await useProjectStore.getState().openCanvas('c2')

    expect(leaveConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('断网'),
      confirmLabel: '仍要继续',
    }))
    expect(confirm).not.toHaveBeenCalled()
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    storage.mockRestore()
  })

  it('用户在 FormDialog 确认后才切走', async () => {
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    mockLeaveConfirmation(true)

    await useProjectStore.getState().openCanvas('c2')

    expect(useProjectStore.getState().canvasId).toBe('c2')
    storage.mockRestore()
  })

  it('没有未保存内容时不打扰用户', async () => {
    useCanvasStore.setState({ dirty: false })
    const confirm = vi.spyOn(window, 'confirm')
    await useProjectStore.getState().openCanvas('c2')
    expect(confirm).not.toHaveBeenCalled()
    expect(useProjectStore.getState().canvasId).toBe('c2')
  })

  it('点当前画布不触发保存与确认', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    await useProjectStore.getState().openCanvas('c1')
    expect(confirm).not.toHaveBeenCalled()
    expect(saveCanvas).not.toHaveBeenCalled()
  })
})

describe('openTaskTarget：受保护的定位', () => {
  it('保存与本机备份双失败且用户取消 FormDialog：不请求目标、位置不变', async () => {
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const leaveConfirmation = mockLeaveConfirmation(false)

    const result = await useProjectStore.getState().openTaskTarget('p9', 'c9', 'image-1')

    expect(leaveConfirmation).toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.message).toBeTruthy()
    // 用户取消后一个目标请求都不许发
    expect(listCanvases).not.toHaveBeenCalled()
    expect(getCanvas).not.toHaveBeenCalled()
    expect(useProjectStore.getState().projectId).toBe('p1')
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
    storage.mockRestore()
  })

  it('预取 404 不改变当前画布，给"目标已删除或不可访问"', async () => {
    vi.mocked(getCanvas).mockRejectedValue(new ApiError('not_found', '画布不存在', 404))

    const result = await useProjectStore.getState().openTaskTarget('p1', 'c2', 'image-1')

    expect(result).toEqual({ ok: false, message: '目标已删除或不可访问' })
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().projectId).toBe('p1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })

  it('目标画布不在该项目列表里：不发画布请求', async () => {
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c1', name: '画布 1' }])

    const result = await useProjectStore.getState().openTaskTarget('p1', 'c9', 'image-1')

    expect(result.ok).toBe(false)
    expect(result.message).toBe('目标已删除或不可访问')
    expect(getCanvas).not.toHaveBeenCalled()
    expect(useProjectStore.getState().canvasId).toBe('c1')
  })

  it('打开的是任务所属项目与画布，不是项目首图', async () => {
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c8', name: '首图' }, { id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockResolvedValue(canvasState('c9') as never)

    const result = await useProjectStore.getState().openTaskTarget('p9', 'c9', 'image-7')

    expect(result).toEqual({ ok: true })
    const state = useProjectStore.getState()
    expect(state.projectId).toBe('p9')
    expect(state.canvasId).toBe('c9')
    expect(state.view).toBe('canvas')
    expect(state.canvases.map((c) => c.id)).toEqual(['c8', 'c9'])
    // 预取状态与焦点必须属于同一张目标画布
    expect(state.preparedCanvas?.canvasId).toBe('c9')
    expect(state.preparedCanvas?.state?.canvas_id).toBe('c9')
    expect(state.pendingTaskFocus?.canvasId).toBe('c9')
    expect(state.pendingTaskFocus?.nodeId).toBe('image-7')
  })

  it('已在目标画布：不重新拉取，本地未保存内容原样保留', async () => {
    useCanvasStore.setState({
      canvasId: 'c1', nodes: [{ id: 'local-1', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '本地', status: 'idle' } }],
      dirty: true,
    })

    const result = await useProjectStore.getState().openTaskTarget('p1', 'c1', 'image-3')

    expect(result).toEqual({ ok: true })
    expect(getCanvas).not.toHaveBeenCalled()
    expect(listCanvases).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local-1'])
    expect(useCanvasStore.getState().dirty).toBe(true)
    // 显式 handoff：告知页面"内容已在本地，别 GET"，而不是普通的"空预取"
    expect(useProjectStore.getState().preparedCanvas).toMatchObject({ canvasId: 'c1', state: null })
    expect(useProjectStore.getState().pendingTaskFocus).toMatchObject({ canvasId: 'c1', nodeId: 'image-3' })
  })

  it('异步期间换了账号：旧导航结果不提交', async () => {
    const slow = deferred<never>()
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])

    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'image-1')
    identityState.userId = 'user-b'
    slow.resolve(canvasState('c9') as never)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })

  it('异步期间再次导航：先发后到的旧结果不覆盖新目标', async () => {
    const first = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c2', name: '画布 2' }, { id: 'c8', name: '画布 8' }])
    // 按画布 id 决定行为：两次导航是并发的，用 mockReturnValueOnce 的队列顺序来区分
    // 谁拿到哪个响应本身就不确定（那不是被测行为）。
    vi.mocked(getCanvas).mockImplementation(async (id: string) => (
      id === 'c2' ? (first.promise as never) : (canvasState('c8') as never)
    ))

    const stale = useProjectStore.getState().openTaskTarget('p1', 'c2', 'n-old')
    const fresh = await useProjectStore.getState().openTaskTarget('p1', 'c8', 'n-new')

    expect(fresh).toEqual({ ok: true })
    first.resolve(canvasState('c2') as never)
    const staleResult = await stale

    expect(staleResult.ok).toBe(false)
    expect(useProjectStore.getState().canvasId).toBe('c8')
    expect(useProjectStore.getState().preparedCanvas?.canvasId).toBe('c8')
    expect(useProjectStore.getState().pendingTaskFocus?.nodeId).toBe('n-new')
  })

  it('主动切画布会清掉上一次定位留下的预取与焦点', async () => {
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'c1', state: canvasState('c1') as never, requestId: 1 },
      pendingTaskFocus: { canvasId: 'c1', nodeId: 'n-1', requestId: 1 },
    })

    await useProjectStore.getState().openCanvas('c2')

    expect(useProjectStore.getState().canvasId).toBe('c2')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })

  it('退出登录（reset）清掉预取与焦点', () => {
    useProjectStore.setState({
      preparedCanvas: { canvasId: 'c1', state: canvasState('c1') as never, requestId: 1 },
      pendingTaskFocus: { canvasId: 'c1', nodeId: 'n-1', requestId: 1 },
    })

    useProjectStore.getState().reset()

    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })
})

describe('定位导航必须按"登录会话"作废（同账号换 token 也算换会话）', () => {
  it('同账号重新登录（sub 不变、token 变）后旧导航结果不提交', async () => {
    localStorage.setItem('huabu_token', 'token-a')
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)

    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'image-1')
    // 同一 userId、新签发 token：sessionKey 里只有 server+userId，挡不住这种情况
    localStorage.setItem('huabu_token', 'token-a-relogin')
    slow.resolve(canvasState('c9') as never)

    const result = await pending
    expect(result.ok).toBe(false)
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })

  it('手动切图的意图一发出就作废在飞定位（不等它切完）', async () => {
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)
    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'n-1')

    // openCanvas 卡在保存上：意图已发生，画布还没切
    const save = deferred<never>()
    vi.mocked(saveCanvas).mockReturnValueOnce(save.promise as never)
    const switching = useProjectStore.getState().openCanvas('c2')

    slow.resolve(canvasState('c9') as never)
    await pending
    // 旧定位绝不能在新导航开始之后落地
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()

    save.resolve(canvasState('c1') as never)
    await switching
    expect(useProjectStore.getState().canvasId).toBe('c2')
  })

  it('新建画布会作废在飞定位，新画布不被旧导航覆盖', async () => {
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)
    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'n-1')

    await useProjectStore.getState().newCanvas()
    slow.resolve(canvasState('c9') as never)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(useProjectStore.getState().canvasId).toBe('c-new')
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })
})

describe('已在加载中的画布：定位不得重新 GET 覆盖本地编辑', () => {
  it('从项目页回到已加载的同项目画布：只取画布列表、带回正确 projectId 与焦点', async () => {
    // 项目页（view=projects）但画布内容仍是 c1，且有未保存编辑
    useProjectStore.setState({ view: 'projects', projectId: 'p1', canvasId: 'c1' })
    useCanvasStore.setState({
      canvasId: 'c1',
      nodes: [{ id: 'local-1', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '本地', status: 'idle' } }],
      dirty: true,
    })

    const result = await useProjectStore.getState().openTaskTarget('p1', 'c1', 'image-1')

    expect(result).toEqual({ ok: true })
    expect(getCanvas).not.toHaveBeenCalled()
    const state = useProjectStore.getState()
    expect(state.view).toBe('canvas')
    expect(state.projectId).toBe('p1')
    expect(state.canvasId).toBe('c1')
    expect(state.preparedCanvas).toMatchObject({ canvasId: 'c1', state: null })
    expect(state.pendingTaskFocus).toMatchObject({ canvasId: 'c1', nodeId: 'image-1' })
    // 本地未保存内容与脏标记都不能被动
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['local-1'])
    expect(useCanvasStore.getState().dirty).toBe(true)
  })

  it('目标画布与已加载画布不同：走受保护加载并带回目标 projectId/canvasId', async () => {
    useProjectStore.setState({ view: 'projects', projectId: 'p9', canvasId: 'c8' })
    useCanvasStore.setState({ canvasId: 'c1', nodes: [], dirty: false })
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c8', name: '首图' }, { id: 'c9', name: '目标' }])
    vi.mocked(getCanvas).mockResolvedValue(canvasState('c9') as never)

    const result = await useProjectStore.getState().openTaskTarget('p9', 'c9', 'n-9')

    expect(result).toEqual({ ok: true })
    expect(useProjectStore.getState().canvasId).toBe('c9')
    expect(useProjectStore.getState().preparedCanvas?.canvasId).toBe('c9')
  })
})

describe('fix2：显式作废任务定位（顶栏刷新 / 错误态重载共用）', () => {
  it('cancelTaskNavigation 会在旧定位尚未返回时作废它', async () => {
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)

    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'image-1')
    useProjectStore.getState().cancelTaskNavigation()
    slow.resolve(canvasState('c9') as never)

    const result = await pending
    expect(result.ok).toBe(false)
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })

  it('任务定位到"已加载画布"时给的是显式 handoff（state=null），普通导航不带它', async () => {
    useCanvasStore.setState({ canvasId: 'c1', nodes: [node], dirty: true })
    useProjectStore.setState({ view: 'projects', projectId: 'p1', canvasId: 'c1' })

    const result = await useProjectStore.getState().openTaskTarget('p1', 'c1', 'a')

    expect(result).toEqual({ ok: true })
    const prepared = useProjectStore.getState().preparedCanvas
    expect(prepared).toMatchObject({ canvasId: 'c1', state: null })
    expect(getCanvas).not.toHaveBeenCalled()
  })
})

describe('fix2 Minor2：loading 由请求自己拥有', () => {
  it('任务定位被 goHome 作废后不得残留 loading', async () => {
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)

    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'n-1')
    await tick()  // 未保存保护是一次 await：等它过去再断言 loading
    expect(useProjectStore.getState().loading).toBe(true)

    useProjectStore.getState().goHome()
    slow.resolve(canvasState('c9') as never)
    await pending

    expect(useProjectStore.getState().loading).toBe(false)
    expect(useProjectStore.getState().view).toBe('projects')
  })

  it('被作废的任务定位不得清掉新导航自己的 loading', async () => {
    const slow = deferred<never>()
    vi.mocked(listCanvases).mockResolvedValue([{ id: 'c9', name: '目标画布' }])
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)
    const pending = useProjectStore.getState().openTaskTarget('p9', 'c9', 'n-1')

    const opening = deferred<never>()
    vi.mocked(getProjectCanvas).mockReturnValueOnce(opening.promise as never)
    const switching = useProjectStore.getState().openProject('p1')
    await tick()
    expect(useProjectStore.getState().loading).toBe(true)

    slow.resolve(canvasState('c9') as never)
    await pending
    // 新导航（打开项目）还在飞：loading 必须仍然是 true
    expect(useProjectStore.getState().loading).toBe(true)

    opening.resolve(canvasState('c1') as never)
    await switching
    expect(useProjectStore.getState().loading).toBe(false)
  })
})

describe('模板市场导航', () => {
  it('goMarket 切到 market，backToProjects 回到 projects', () => {
    useProjectStore.getState().goMarket()
    expect(useProjectStore.getState().view).toBe('market')

    useProjectStore.getState().backToProjects()
    expect(useProjectStore.getState().view).toBe('projects')
  })

  it('goCharacters 切到 characters', () => {
    useProjectStore.getState().goCharacters()
    expect(useProjectStore.getState().view).toBe('characters')
  })
})

describe('动作失败改走 FormDialog 出口', () => {
  it('复制项目失败：记录服务端原文，不写列表错误、不调原生 alert', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(copyProject).mockRejectedValue(new Error('复制接口原文'))

    await useProjectStore.getState().duplicateProject('p1')

    expect(useProjectStore.getState().failure).toEqual({
      title: '复制项目失败',
      message: '复制接口原文',
    })
    expect(useProjectStore.getState().error).toBe('')
    expect(alert).not.toHaveBeenCalled()

    useProjectStore.getState().dismissFailure()
    expect(useProjectStore.getState().failure).toBeNull()
  })

  it('删除项目失败：原文进 failure，项目列表与位置都不动', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(deleteProject).mockRejectedValue(new Error('删除接口原文'))

    await useProjectStore.getState().removeProject('p1')

    expect(useProjectStore.getState().failure).toEqual({
      title: '删除项目失败',
      message: '删除接口原文',
    })
    expect(useProjectStore.getState().projectId).toBe('p1')
    expect(useProjectStore.getState().canvases.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(alert).not.toHaveBeenCalled()
  })

  it('删除画布失败（非 404）：保留画布列表，只记录原文', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(deleteCanvas).mockRejectedValue(new ApiError('server_error', '删除画布原文', 500))

    await useProjectStore.getState().removeCanvas('c2')

    expect(useProjectStore.getState().failure).toEqual({
      title: '删除画布失败',
      message: '删除画布原文',
    })
    expect(useProjectStore.getState().canvases.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(useProjectStore.getState().canvasId).toBe('c1')
    expect(alert).not.toHaveBeenCalled()
  })

  it('删除画布 404 仍按幂等成功处理，不弹失败', async () => {
    vi.mocked(deleteCanvas).mockRejectedValue(new ApiError('not_found', '画布不存在', 404))

    await useProjectStore.getState().removeCanvas('c2')

    expect(useProjectStore.getState().failure).toBeNull()
    expect(useProjectStore.getState().canvases.map((c) => c.id)).toEqual(['c1'])
  })

  it('重命名画布失败：原文进 failure，画布名保持旧值', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(renameCanvas).mockRejectedValue(new Error('重命名接口原文'))

    await useProjectStore.getState().renameCanvas('c1', '新名字')

    expect(useProjectStore.getState().failure).toEqual({
      title: '重命名画布失败',
      message: '重命名接口原文',
    })
    expect(useProjectStore.getState().canvases.find((c) => c.id === 'c1')?.name).toBe('画布 1')
    expect(alert).not.toHaveBeenCalled()
  })

  it('退出后迟到的失败不写回 failure（不会弹给下一个账号）', async () => {
    let reject!: (reason?: unknown) => void
    const pending = new Promise<never>((_, fail) => { reject = fail })
    vi.mocked(copyProject).mockReturnValue(pending)

    const running = useProjectStore.getState().duplicateProject('p1')
    useProjectStore.getState().reset()
    reject(new Error('迟到的复制失败'))
    await running

    expect(useProjectStore.getState().failure).toBeNull()
  })

  it('删除已成功但列表刷新失败：不报删除失败，也不会让用户再删一次', async () => {
    vi.mocked(deleteProject).mockResolvedValue()
    vi.mocked(listProjects).mockRejectedValue(new Error('列表刷新失败原文'))
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: '项目一', folder: '' },
        { id: 'p2', name: '项目二', folder: '' },
      ],
    })

    await useProjectStore.getState().removeProject('p1')

    expect(useProjectStore.getState().failure).toBeNull()
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(['p2'])
  })
})
