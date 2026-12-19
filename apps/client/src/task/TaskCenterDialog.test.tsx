import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, fetchAssetBlobData, listTaskHistory, type TaskHistoryItem, type TaskHistoryPage } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import { TaskCenterDialog } from './TaskCenterDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listTaskHistory: vi.fn(),
  fetchAssetBlobData: vi.fn(),
}))

const item = (patch: Partial<TaskHistoryItem> = {}): TaskHistoryItem => ({
  id: 't-1',
  model_id: 'flux-dev',
  wallet: 'paid',
  status: 'succeeded',
  phase: 'finalizing',
  created_at: '2026-10-30T04:00:00+00:00',
  started_at: null,
  finished_at: '2026-10-30T04:01:00+00:00',
  canvas_id: 'canvas-1',
  node_id: 'image-1',
  error_code: null,
  error_message: null,
  target: {
    project_id: 'p1',
    project_name: '项目甲',
    canvas_name: '画布一',
    canvas_available: true,
    node_available: true,
  },
  result: { asset_id: 'asset-1', kind: 'image', available: true },
  charges: { has_records: true, entries: [{ wallet: 'paid', bucket: null, debited: 10, refunded: 0, net: 10 }] },
  ...patch,
})

const page = (items: TaskHistoryItem[], next: string | null = null): TaskHistoryPage => ({
  items,
  next_cursor: next,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function open() {
  const onClose = vi.fn()
  const view = render(<TaskCenterDialog onClose={onClose} />)
  return { ...view, onClose }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  vi.mocked(listTaskHistory).mockReset()
  vi.mocked(fetchAssetBlobData).mockReset()
  useProjectStore.setState({ openTaskTarget: vi.fn(async () => ({ ok: true })) })
  // 节点名靠当前画布内存查表：每个用例从"没有画布"起步，互不污染
  useCanvasStore.setState({ canvasId: null, nodes: [], edges: [] })
})
afterEach(cleanup)

describe('打开即拉第一页，空/失败分开显示', () => {
  it('默认取 20 条并以任务 ID 渲染', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()

    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())
    expect(vi.mocked(listTaskHistory).mock.calls[0][0]).toEqual({ limit: 20 })
    expect(screen.getByRole('dialog', { name: '任务中心' })).toBeInTheDocument()
  })

  it('空历史显示"暂无任务记录"，不是错误', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([]))
    open()

    await waitFor(() => expect(screen.getByText('暂无任务记录')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('首屏失败给出原因与重试；重试成功后列表出现', async () => {
    vi.mocked(listTaskHistory).mockRejectedValueOnce(new ApiError('error', '请先登录', 401))
    const { onClose } = open()

    await waitFor(() => expect(screen.getByText('请先登录')).toBeInTheDocument())
    expect(screen.queryByText('暂无任务记录')).toBeNull()  // 失败不能伪装成空

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()]))
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('不会顺手预读整页媒体', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([item(), item({ id: 't-2' })]))
    open()
    await waitFor(() => expect(screen.getAllByText('flux-dev')).toHaveLength(2))
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
  })
})

describe('刷新失败保留旧页并明确过期', () => {
  it('刷新失败时旧列表还在，并标注"刷新失败，当前为上次结果"', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'old' })]))
    open()
    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockRejectedValueOnce(new Error('断网'))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    await waitFor(() => expect(screen.getByText('刷新失败，当前为上次结果')).toBeInTheDocument())
    expect(screen.getByText('flux-dev')).toBeInTheDocument()
    expect(screen.queryByText('暂无任务记录')).toBeNull()
  })

  it('刷新成功替换列表并清掉过期提示', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'old' })]))
    open()
    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockRejectedValueOnce(new Error('断网'))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(screen.getByText('刷新失败，当前为上次结果')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'new', model_id: 'video-gen' })]))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    await waitFor(() => expect(screen.getByText('video-gen')).toBeInTheDocument())
    expect(screen.queryByText('刷新失败，当前为上次结果')).toBeNull()
  })
})

describe('筛选与请求世代', () => {
  it('切换筛选会重置游标并带上状态', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()], 'cursor-1'))
    open()
    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockClear()
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'f', status: 'failed' })]))
    fireEvent.click(screen.getByRole('button', { name: '失败' }))

    await waitFor(() => expect(vi.mocked(listTaskHistory)).toHaveBeenCalled())
    expect(vi.mocked(listTaskHistory).mock.calls[0][0]).toEqual({ limit: 20, status: 'failed' })
  })

  it('旧筛选的迟到响应不能覆盖新筛选的结果', async () => {
    const slowAll = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(slowAll.promise)
    open()

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'failed-1', status: 'failed', model_id: 'failed-model' })]))
    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    await waitFor(() => expect(screen.getByText('failed-model')).toBeInTheDocument())

    // 「全部」的请求现在才回来：必须被丢弃
    await act(async () => {
      slowAll.resolve(page([item({ id: 'stale', model_id: 'stale-model' })]))
      await Promise.resolve()
    })
    expect(screen.queryByText('stale-model')).toBeNull()
    expect(screen.getByText('failed-model')).toBeInTheDocument()
  })
})

describe('分页追加去重与单击锁', () => {
  it('加载更多按 cursor 追加，重复 id 不重复渲染', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 't-1', model_id: '第一页' })], 'cursor-1'))
    open()
    await waitFor(() => expect(screen.getByText('第一页')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockResolvedValueOnce(
      page([item({ id: 't-1', model_id: '第一页' }), item({ id: 't-2', model_id: '第二页' })]),
    )
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))

    await waitFor(() => expect(screen.getByText('第二页')).toBeInTheDocument())
    expect(screen.getAllByText('第一页')).toHaveLength(1)
    expect(vi.mocked(listTaskHistory).mock.calls[1][0]).toEqual({ limit: 20, cursor: 'cursor-1' })
  })

  it('同一页重复点击只发一次请求', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()], 'cursor-1'))
    open()
    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())

    const more = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(more.promise)
    const button = screen.getByRole('button', { name: '加载更多' })
    fireEvent.click(button)
    fireEvent.click(button)

    expect(vi.mocked(listTaskHistory).mock.calls.filter((call) => call[0]?.cursor)).toHaveLength(1)
    await act(async () => {
      more.resolve(page([item({ id: 't-9' })]))
      await Promise.resolve()
    })
  })
})

describe('身份与关闭守卫', () => {
  it('同账号重新登录（token 变了）后旧响应不落地', async () => {
    const slow = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(slow.promise)
    open()

    // 同一账号重新登录：新签发 token，sub 相同但字符串不同
    localStorage.setItem('huabu_token', 'token-a-relogin')
    await act(async () => {
      slow.resolve(page([item({ model_id: '旧账号响应' })]))
      await Promise.resolve()
    })

    expect(screen.queryByText('旧账号响应')).toBeNull()
  })

  it('切换服务器地址后旧响应不落地', async () => {
    const slow = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(slow.promise)
    open()

    localStorage.setItem('huabu_server', 'http://other:9000')
    await act(async () => {
      slow.resolve(page([item({ model_id: '旧服务器响应' })]))
      await Promise.resolve()
    })

    expect(screen.queryByText('旧服务器响应')).toBeNull()
  })

  it('关闭后旧响应不再写回，重新打开只显示新请求', async () => {
    const slow = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(slow.promise)
    const first = open()
    first.unmount()

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '重新打开' })]))
    open()
    await waitFor(() => expect(screen.getByText('重新打开')).toBeInTheDocument())

    await act(async () => {
      slow.resolve(page([item({ model_id: '关闭前的旧响应' })]))
      await Promise.resolve()
    })
    expect(screen.queryByText('关闭前的旧响应')).toBeNull()
    expect(screen.getByText('重新打开')).toBeInTheDocument()
  })
})

describe('展开详情、复制与下载', () => {
  it('展开失败任务显示安全检查过的原因与账本，不显示"已退款"', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(
      page([
        item({
          id: 'failed-1',
          status: 'failed',
          error_code: 'provider_error',
          error_message: '生成服务未能完成该任务，请稍后重试',
          charges: { has_records: true, entries: [{ wallet: 'paid', bucket: null, debited: 5, refunded: 0, net: 5 }] },
        }),
      ]),
    )
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 failed-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 failed-1/ }))

    expect(screen.getByText('生成服务未能完成该任务，请稍后重试')).toBeInTheDocument()
    expect(screen.getByText(/累计扣除 5/)).toBeInTheDocument()
    expect(screen.queryByText(/已退/)).toBeNull()
  })

  it('没有账本行时展开显示"暂无账本记录"', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(
      page([item({ id: 'no-ledger', charges: { has_records: false, entries: [] } })]),
    )
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 no-ledger/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 no-ledger/ }))
    expect(screen.getByText('暂无账本记录')).toBeInTheDocument()
  })

  it('复制任务 ID', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '复制任务 ID' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('t-1'))
    expect(await screen.findByText('已复制任务 ID')).toBeInTheDocument()
  })

  it('下载走认证请求 + Blob URL，并在触发后释放 URL', async () => {
    const blob = new Blob(['x'], { type: 'image/png' })
    vi.mocked(fetchAssetBlobData).mockResolvedValue({ blob, mime: 'image/png', name: 'asset-1' })
    const createObjectURL = vi.fn(() => 'blob:task-result')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '下载结果' }))

    await waitFor(() => expect(click).toHaveBeenCalled())
    expect(fetchAssetBlobData).toHaveBeenCalledWith('asset-1')
    expect(createObjectURL).toHaveBeenCalledWith(blob)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:task-result')
    click.mockRestore()
  })

  it('下载返回时弹窗已关闭：不触发下载、不泄露 URL', async () => {
    const slow = deferred<{ blob: Blob; mime: string; name: string }>()
    vi.mocked(fetchAssetBlobData).mockReturnValueOnce(slow.promise)
    const createObjectURL = vi.fn(() => 'blob:late')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    const view = open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '下载结果' }))

    view.unmount()
    await act(async () => {
      slow.resolve({ blob: new Blob(['x']), mime: 'image/png', name: 'asset-1' })
      await Promise.resolve()
    })
    expect(click).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
    click.mockRestore()
  })

  it('下载返回时已换账号：不触发下载', async () => {
    const slow = deferred<{ blob: Blob; mime: string; name: string }>()
    vi.mocked(fetchAssetBlobData).mockReturnValueOnce(slow.promise)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '下载结果' }))

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      slow.resolve({ blob: new Blob(['x']), mime: 'image/png', name: 'asset-1' })
      await Promise.resolve()
    })
    expect(click).not.toHaveBeenCalled()
    click.mockRestore()
  })

  it('素材不可下载时不显示下载按钮', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(
      page([item({ id: 'gone', result: { asset_id: 'a', kind: 'image', available: false } })]),
    )
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 gone/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 gone/ }))
    expect(screen.queryByRole('button', { name: '下载结果' })).toBeNull()
    expect(screen.getByText('结果文件已不存在，无法下载')).toBeInTheDocument()
  })

  it('下载失败给出明确原因，不静默', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValue(new ApiError('asset_failed', '素材加载失败', 404))
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '下载结果' }))
    expect(await screen.findByText('素材不可用，无法下载')).toBeInTheDocument()
  })
})

describe('定位节点', () => {
  it('成功后关闭任务中心', async () => {
    const openTaskTarget = vi.fn(async () => ({ ok: true }))
    useProjectStore.setState({ openTaskTarget })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    const { onClose } = open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    // 定位必须带上本次请求的寿命 signal（关闭弹窗时用它作废尚未提交的导航）
    await waitFor(() => expect(openTaskTarget).toHaveBeenCalledWith(
      'p1', 'canvas-1', 'image-1', { signal: expect.any(AbortSignal) },
    ))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('取消保存或不成功时留在弹窗并显示原因，不宣称成功', async () => {
    const openTaskTarget = vi.fn(async () => ({ ok: false, message: '目标已删除或不可访问' }))
    useProjectStore.setState({ openTaskTarget })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    const { onClose } = open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    expect(await screen.findByText('目标已删除或不可访问')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('节点已删除只能打开画布，并说明原因', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(
      page([
        item({
          id: 'node-gone',
          target: {
            project_id: 'p1', project_name: '项目甲', canvas_name: '画布一',
            canvas_available: true, node_available: false,
          },
        }),
      ]),
    )
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 node-gone/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 node-gone/ }))
    expect(screen.getByRole('button', { name: '打开画布' })).toBeInTheDocument()
    expect(screen.getByText(/节点已不存在/)).toBeInTheDocument()
  })

  it('目标画布已删除时不给定位入口', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(
      page([
        item({
          id: 'canvas-gone',
          target: {
            project_id: null, project_name: null, canvas_name: null,
            canvas_available: false, node_available: false,
          },
        }),
      ]),
    )
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 canvas-gone/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 canvas-gone/ }))
    expect(screen.queryByRole('button', { name: '定位节点' })).toBeNull()
    expect(screen.queryByRole('button', { name: '打开画布' })).toBeNull()
    expect(screen.getByText(/目标已删除/)).toBeInTheDocument()
  })
})

describe('listTaskHistory 的查询串', () => {
  it('只带实际传入的参数，并用 URLSearchParams 编码', async () => {
    const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client')
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
      JSON.stringify({ items: [], next_cursor: null }), { status: 200 },
    ))
    vi.stubGlobal('fetch', fetchMock)
    localStorage.setItem('huabu_server', 'http://api:8000')

    await actual.listTaskHistory({ limit: 5, status: 'failed', cursor: 'v1.abc+/=' })

    const url = String(fetchMock.mock.calls[0][0])
    const query = new URLSearchParams(url.split('?')[1])
    expect(url.startsWith('http://api:8000/api/tasks?')).toBe(true)
    expect(query.get('limit')).toBe('5')
    expect(query.get('status')).toBe('failed')
    expect(query.get('cursor')).toBe('v1.abc+/=')

    await actual.listTaskHistory()
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://api:8000/api/tasks')
    vi.unstubAllGlobals()
  })
})

describe('刷新与分页互斥（不让旧游标把新列表顶掉）', () => {
  it('刷新进行中挂起游标：不能按旧游标追加，刷新失败后旧页保留且加载态结束', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '旧页' })], 'cursor-1'))
    open()
    await waitFor(() => expect(screen.getByText('旧页')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '加载更多' })).toBeInTheDocument()

    const refresh = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(refresh.promise)
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    // 刷新期间不允许按旧游标继续追加
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
    expect(screen.getByRole('button', { name: '刷新' })).toBeDisabled()

    await act(async () => {
      refresh.reject(new ApiError('error', '断网', 500))
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByText('刷新失败，当前为上次结果')).toBeInTheDocument())
    expect(screen.getByText('旧页')).toBeInTheDocument()
    // 加载态必须收尾：刷新可以再点
    expect(screen.getByRole('button', { name: '刷新' })).not.toBeDisabled()
    // 刷新失败后列表已过期：不拿旧游标继续翻页
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  })

  it('刷新成功后才允许用新游标加载更多', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '第一版' })], 'cursor-old'))
    open()
    await waitFor(() => expect(screen.getByText('第一版')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'n1', model_id: '新版' })], 'cursor-new'))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(screen.getByText('新版')).toBeInTheDocument())

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'n2', model_id: '第二页' })]))
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(screen.getByText('第二页')).toBeInTheDocument())
    expect(vi.mocked(listTaskHistory).mock.calls.at(-1)?.[0]).toEqual({ limit: 20, cursor: 'cursor-new' })
  })
})

describe('弹窗寿命绑定一次登录会话', () => {
  it('同账号换 token 后：旧响应作废、旧行清空，并按新身份重取', async () => {
    const slow = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(slow.promise)
    open()

    localStorage.setItem('huabu_token', 'token-a-relogin')
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '新会话行' })]))
    await act(async () => {
      slow.resolve(page([item({ model_id: '旧会话行' })]))
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByText('新会话行')).toBeInTheDocument())
    expect(screen.queryByText('旧会话行')).toBeNull()
  })

  it('换服务器后刷新失败：不得保留旧服务器的行', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '旧服务器行' })]))
    open()
    await waitFor(() => expect(screen.getByText('旧服务器行')).toBeInTheDocument())

    localStorage.setItem('huabu_server', 'http://other:9000')
    vi.mocked(listTaskHistory).mockRejectedValueOnce(new ApiError('error', '新服务器连不上', 502))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    await waitFor(() => expect(screen.getByText('新服务器连不上')).toBeInTheDocument())
    expect(screen.queryByText('旧服务器行')).toBeNull()
    expect(screen.queryByText('刷新失败，当前为上次结果')).toBeNull()
  })

  it('复制期间换了账号：不显示"已复制"', async () => {
    const slow = deferred<void>()
    const writeText = vi.fn(() => slow.promise)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '复制任务 ID' }))

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      slow.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByText('已复制任务 ID')).toBeNull()
  })

  it('定位期间换了账号：不关闭弹窗、不宣称成功', async () => {
    const slow = deferred<{ ok: boolean }>()
    const openTaskTarget = vi.fn(() => slow.promise)
    useProjectStore.setState({ openTaskTarget })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    const { onClose } = open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      slow.resolve({ ok: true })
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
  })
})

/** 模拟"另一个窗口改了登录态"：storage 事件触发会话复核（同文件内不重启组件） */
function dispatchStorage() {
  window.dispatchEvent(new StorageEvent('storage', { key: 'huabu_token' }))
}

describe('fix2：旧异步动作在会话重启后不得复活', () => {
  it('复制：会话先重启、再返回旧结果，不得给新会话显示"已复制"', async () => {
    const slow = deferred<void>()
    const writeText = vi.fn(() => slow.promise)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '复制任务 ID' }))

    // 先换 token 并让弹窗重置/重取（ownerRef 已被替换成新会话）
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '新会话行' })]))
    localStorage.setItem('huabu_token', 'token-a-relogin')
    await act(async () => {
      dispatchStorage()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByText('新会话行')).toBeInTheDocument())

    // 旧复制现在才完成：当前身份与新 owner 相同，但它属于旧会话，不能被认领
    await act(async () => {
      slow.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByText('已复制任务 ID')).toBeNull()
  })

  it('定位：会话先重启、再返回旧成功结果，不得关闭新会话的弹窗', async () => {
    const slow = deferred<{ ok: boolean }>()
    const openTaskTarget = vi.fn(() => slow.promise)
    useProjectStore.setState({ openTaskTarget })
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()]))
    const { onClose } = open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '新会话行' })]))
    localStorage.setItem('huabu_token', 'token-a-relogin')
    await act(async () => {
      dispatchStorage()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByText('新会话行')).toBeInTheDocument())

    await act(async () => {
      slow.resolve({ ok: true })
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('fix2：busy 只追最新请求世代', () => {
  it('旧筛选请求永不结束，也不会一直锁住刷新', async () => {
    const oldFilter = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(oldFilter.promise)
    open()

    // 切到"失败"：新请求立即成功
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '失败页' })]))
    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    await waitFor(() => expect(screen.getByText('失败页')).toBeInTheDocument())

    // 旧筛选（全部）还没回来，但已经被新筛选取代：不应再占用 busy
    expect(screen.getByRole('button', { name: '刷新' })).not.toBeDisabled()
  })

  it('旧会话请求的 finally 落在新会话请求期间：不得把新 busy 减掉', async () => {
    const oldSessionRequest = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(oldSessionRequest.promise)
    open()

    // 会话重启：清空并重新取第一页（新请求挂起中）
    const newSessionRequest = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(newSessionRequest.promise)
    localStorage.setItem('huabu_token', 'token-a-relogin')
    await act(async () => {
      dispatchStorage()
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '刷新' })).toBeDisabled()

    // 旧会话请求这时才结束：新请求仍在飞，busy 必须仍然是"忙"
    await act(async () => {
      oldSessionRequest.resolve(page([item({ model_id: '旧会话行' })]))
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '刷新' })).toBeDisabled()
    expect(screen.queryByText('旧会话行')).toBeNull()

    // 新请求落地后才解除
    await act(async () => {
      newSessionRequest.resolve(page([item({ model_id: '新会话行' })]))
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByText('新会话行')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '刷新' })).not.toBeDisabled()
  })
})

describe('fix2 Minor1：busy 旗标按请求所有权清理', () => {
  it('旧定位的 finally 不得解除新定位的"定位中"', async () => {
    const first = deferred<{ ok: boolean; message?: string }>()
    const second = deferred<{ ok: boolean; message?: string }>()
    const openTaskTarget = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    useProjectStore.setState({ openTaskTarget })
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 t-1/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    // 会话重启（旧定位作废），新会话重新取到一条任务并再点一次定位
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item()]))
    localStorage.setItem('huabu_token', 'token-a-relogin')
    await act(async () => {
      dispatchStorage()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /展开任务 t-1/ }).length).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: /展开任务 t-1/ }))
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '定位节点' })).toBeDisabled())

    // 旧定位这时才结束：它不能替新定位解除"定位中"
    await act(async () => {
      first.resolve({ ok: false, message: '旧结果' })
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '定位节点' })).toBeDisabled()

    await act(async () => {
      second.resolve({ ok: false, message: '新结果' })
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '定位节点' })).not.toBeDisabled())
  })

  it('分页请求在飞时切筛选：新页的"加载更多"不能被旧请求卡住', async () => {
    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ model_id: '第一页' })], 'cursor-1'))
    open()
    await waitFor(() => expect(screen.getByText('第一页')).toBeInTheDocument())

    const more = deferred<TaskHistoryPage>()
    vi.mocked(listTaskHistory).mockReturnValueOnce(more.promise)
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))

    vi.mocked(listTaskHistory).mockResolvedValueOnce(page([item({ id: 'f1', model_id: '失败页' })], 'cursor-new'))
    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    await waitFor(() => expect(screen.getByText('失败页')).toBeInTheDocument())

    // 旧分页请求还没回来，但已经被新筛选取代：新页可以正常翻页
    const button = await screen.findByRole('button', { name: '加载更多' })
    expect(button).not.toBeDisabled()

    await act(async () => {
      more.resolve(page([item({ id: 'stale', model_id: '旧续页' })]))
      await Promise.resolve()
    })
    expect(screen.queryByText('旧续页')).toBeNull()
    expect(screen.getByRole('button', { name: '加载更多' })).not.toBeDisabled()
  })
})

describe('类型只按真实字段展示', () => {
  it('有结果时按 result.kind 显示类型；未完成任务没有 result，不猜类型', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([
      item({ id: 'done-1', result: { asset_id: 'a-1', kind: 'video', available: true } }),
      item({ id: 'run-1', status: 'running', phase: 'running', result: null }),
    ]))
    render(<TaskCenterDialog onClose={() => {}} />)

    const rows = await screen.findAllByTestId('task-item')
    expect(within(rows[0]).getByText('视频')).toBeInTheDocument()

    // 未完成任务：模型名里可能带 video/image 字样，但界面不能据此推断类型
    expect(within(rows[1]).queryByText('视频')).toBeNull()
    expect(within(rows[1]).queryByText('图片')).toBeNull()
    expect(within(rows[1]).queryByText('音频')).toBeNull()
    expect(within(rows[1]).queryByText('文本')).toBeNull()
  })

  it('Esc 关闭弹窗，关闭后焦点回到打开前的位置', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = '打开任务中心'
    document.body.appendChild(trigger)
    trigger.focus()

    vi.mocked(listTaskHistory).mockResolvedValue(page([item()]))
    const onClose = vi.fn()
    const view = render(<TaskCenterDialog onClose={onClose} />)
    await screen.findByText('flux-dev')

    const panel = document.querySelector('.tc-panel') as HTMLElement
    await waitFor(() => expect(document.activeElement).toBe(panel))

    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    view.unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })
})

describe('行首是节点名，失败原因不用展开就看得到', () => {
  const node = (id: string, title: string) => ({
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title },
  })

  it('同画布的失败任务：行首显示节点名，模型名退成次要信息，原因中文常显', async () => {
    useCanvasStore.setState({
      canvasId: 'canvas-1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      nodes: [node('image-1', '首图 · 开场')] as any,
      edges: [],
    })
    vi.mocked(listTaskHistory).mockResolvedValue(page([
      item({ status: 'failed', error_code: 'provider_busy', error_message: 'upstream busy' }),
    ]))
    open()

    await waitFor(() => expect(screen.getByText('首图 · 开场')).toBeInTheDocument())
    // 模型名没有消失，只是退到后面
    expect(screen.getByText('flux-dev')).toBeInTheDocument()
    // 原因不展开就可见，且是中文译文（不是供应商英文原文）
    expect(screen.getByText('上游模型服务当前繁忙（限流），稍等片刻重试通常就能成功。')).toBeInTheDocument()
    expect(screen.queryByText('upstream busy')).toBeNull()
  })

  it('节点不在当前画布内存里时回退模型名，行首不留空白', async () => {
    useCanvasStore.setState({ canvasId: 'another-canvas', nodes: [], edges: [] })
    vi.mocked(listTaskHistory).mockResolvedValue(page([item({ status: 'failed', node_id: 'gone-1' })]))
    open()

    await waitFor(() => expect(screen.getByText('flux-dev')).toBeInTheDocument())
    const title = document.querySelector('.tc-item-title')
    expect(title?.textContent).toBe('flux-dev')
    expect(title?.textContent?.trim().length).toBeGreaterThan(0)
  })

  it('展开后只补错误码与供应商原文，不重复常显的原因', async () => {
    vi.mocked(listTaskHistory).mockResolvedValue(page([
      item({
        id: 'failed-raw',
        status: 'failed',
        error_code: 'provider_bad_response',
        error_message: 'vendor returned {"code":500}',
      }),
    ]))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 failed-raw/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /展开任务 failed-raw/ }))

    expect(screen.getByText('供应商返回的数据格式异常，可能该模型暂时不可用，请过一会儿重试一次。')).toBeInTheDocument()
    // 错误码在行内与展开区块各出现一次（行内常显、展开给全字段），不算重复原因
    expect(document.querySelectorAll('.tc-item-code')).toHaveLength(1)
    expect(screen.getByText(/错误码：provider_bad_response/)).toBeInTheDocument()
    expect(screen.getByText(/vendor returned/)).toBeInTheDocument()
  })
})
