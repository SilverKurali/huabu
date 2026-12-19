import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { exportProject, fetchPendingNodes, generate, type PendingNode } from '@/api/client'

import {
  ProjectOverview,
  type ProjectOverviewCanvas,
  type ProjectOverviewData,
} from './ProjectOverview'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  exportProject: vi.fn(),
  fetchPendingNodes: vi.fn(),
  generate: vi.fn(),
}))

/** 极简 Response 替身：只实现组件真正读的 ok / status / json() */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const canvas = (
  id: string,
  patch: Partial<ProjectOverviewCanvas> = {},
): ProjectOverviewCanvas => ({
  id,
  name: `第 ${id} 集`,
  created_at: '2026-11-02T10:00:00Z',
  version: 1,
  nodes: 0,
  images: 0,
  videos: 0,
  audios: 0,
  done: 0,
  groups: 0,
  ...patch,
})

/**
 * 3 集的项目：第 1 集 24 节点 / 12 有产物 / 6 分组（契约 §2 的样例数字），
 * 后两集故意取不同的量级，好让"数字来自响应"这件事可被证伪。
 */
function overviewData(patch: Partial<ProjectOverviewData> = {}): ProjectOverviewData {
  return {
    project_id: 'p-1',
    name: '我的短剧',
    canvases: [
      canvas('1', { version: 12, nodes: 24, images: 12, videos: 12, done: 12, groups: 6 }),
      canvas('2', { version: 3, nodes: 18, images: 9, videos: 9, done: 9, groups: 4 }),
      canvas('3', { version: 1, nodes: 18, images: 9, videos: 9, done: 9, groups: 2 }),
    ],
    totals: { canvases: 3, nodes: 60, done: 30 },
    ...patch,
  }
}

let onClose: ReturnType<typeof vi.fn>
let onOpenCanvas: ReturnType<typeof vi.fn>

function mount(projectId = 'p-1') {
  return render(
    <ProjectOverview projectId={projectId} onClose={onClose} onOpenCanvas={onOpenCanvas} />,
  )
}

/** 首屏：请求一直挂着，用来断言 loading 是真实存在的一态 */
async function mountWithPendingFetch() {
  let release!: (res: Response) => void
  const stub = vi.fn(
    () => new Promise<Response>((resolve) => {
      release = resolve
    }),
  )
  vi.stubGlobal('fetch', stub)
  const view = mount()
  await waitFor(() => expect(screen.getByTestId('po-loading')).toBeInTheDocument())
  return { view, release, stub }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  onClose = vi.fn()
  onOpenCanvas = vi.fn()
  vi.spyOn(window, 'alert').mockImplementation(() => {})
  vi.mocked(exportProject).mockReset()
  vi.mocked(fetchPendingNodes).mockReset()
  vi.mocked(generate).mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('项目总览：首屏三态', () => {
  it('先 loading，到齐后按响应渲染 N 行，顶部汇总数字来自 totals', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))

    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())

    expect(screen.queryByTestId('po-loading')).not.toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByTestId('po-summary')).toHaveTextContent('共 3 集 · 60 个节点 · 30 个产物')
    // 集名、版本号、创建时间都要在行里（不是只给个 id）
    expect(screen.getByTestId('po-row-2')).toHaveTextContent('第 2 集')
    expect(screen.getByTestId('po-row-2')).toHaveTextContent('v3')
    expect(screen.getByTestId('po-row-2')).toHaveTextContent('2026')
  })

  it('每行数字来自响应的 done/nodes，写「产物 12/24」而不是百分比或完成度', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))

    await waitFor(() => expect(screen.getByTestId('po-stats-1')).toBeInTheDocument())

    const stats = screen.getByTestId('po-stats-1')
    expect(stats).toHaveTextContent('节点 24 · 产物 12/24 · 分组 6')
    // 诚实措辞的底线：这里既不给百分比，也不声称"完成"
    expect(stats.textContent).not.toMatch(/%/)
    expect(stats.textContent).not.toMatch(/完成|进度/)
    // 不同数据的行要跟着变，证明数字不是写死的
    expect(screen.getByTestId('po-stats-3')).toHaveTextContent('节点 18 · 产物 9/18 · 分组 2')
  })

  it('空项目给空态文案，不是加载中也不是错误', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData({
      canvases: [],
      totals: { canvases: 0, nodes: 0, done: 0 },
    })))

    await waitFor(() => expect(screen.getByTestId('po-empty')).toBeInTheDocument())
    expect(screen.getByTestId('po-empty')).toHaveTextContent('这个项目还没有画布，先新建一集')
    expect(screen.queryByTestId('po-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('po-list')).not.toBeInTheDocument()
    // 空项目仍然可以关窗
    fireEvent.click(screen.getByTestId('po-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('项目总览：请求失败', () => {
  it('HTTP 失败给错误 + 重试，点重试真的重发请求并渲染成功结果', async () => {
    const stub = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: '数据库开小差了' }, 500))
      .mockResolvedValueOnce(jsonResponse(overviewData()))
    vi.stubGlobal('fetch', stub)
    mount()

    await waitFor(() => expect(screen.getByTestId('po-error')).toBeInTheDocument())
    expect(screen.getByTestId('po-error-text')).toHaveTextContent('数据库开小差了')
    // 失败绝不能被渲染成空列表
    expect(screen.queryByTestId('po-empty')).not.toBeInTheDocument()
    expect(screen.queryByTestId('po-list')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('po-retry'))

    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())
    expect(stub).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('po-error')).not.toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('连不上服务器时给的是网络文案，而不是空列表', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    mount()

    await waitFor(() => expect(screen.getByTestId('po-error')).toBeInTheDocument())
    expect(screen.getByTestId('po-error-text')).toHaveTextContent('连不上服务器')
    expect(screen.queryByTestId('po-empty')).not.toBeInTheDocument()
  })

  it('401 提示登录状态已失效，并保留重试入口', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ detail: 'unauthorized' }, 401)))
    mount()

    await waitFor(() => expect(screen.getByTestId('po-error')).toBeInTheDocument())
    expect(screen.getByTestId('po-error-text')).toHaveTextContent('登录状态已失效')
    expect(screen.getByTestId('po-retry')).toBeInTheDocument()
  })

  it('200 但结构不对（没有 canvases 数组）也按失败处理', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ project_id: 'p-1' })))
    mount()

    await waitFor(() => expect(screen.getByTestId('po-error')).toBeInTheDocument())
    expect(screen.getByTestId('po-error-text')).toHaveTextContent('数据格式不对')
    expect(screen.queryByTestId('po-empty')).not.toBeInTheDocument()
  })
})

describe('项目总览：交互', () => {
  it('请求带上 projectId 与本地 token', async () => {
    localStorage.setItem('huabu_server', 'http://127.0.0.1:8011')
    // 签名显式带上 (url, init)：mock.calls 才有可断言的位置，也不用再强转
    const stub = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(overviewData()))
    vi.stubGlobal('fetch', stub)
    mount('p-9')

    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())
    expect(stub.mock.calls[0][0]).toBe('http://127.0.0.1:8011/api/projects/p-9/overview')
    const headers = stub.mock.calls[0][1]?.headers as Record<string, string> | undefined
    expect(headers?.Authorization).toBe('Bearer token-a')
  })

  it('点「打开」把该行 canvasId 交给 onOpenCanvas', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))
    await waitFor(() => expect(screen.getByTestId('po-open-2')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('po-open-2'))
    expect(onOpenCanvas).toHaveBeenCalledWith('2')
    expect(onOpenCanvas).toHaveBeenCalledTimes(1)
    // 打开是父层的决定，窗口自己不擅自关闭
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Esc 关闭，且重复触发只关一次', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))
    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())

    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Tab / Shift+Tab 在项目总览内循环，不落到背后的项目页', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))
    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())

    const first = screen.getByTestId('po-generate-all')
    const last = screen.getByTestId('po-open-3')
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })

  it('点遮罩关闭；点窗口内部不关闭', async () => {
    const { release } = await mountWithPendingFetch()
    release(jsonResponse(overviewData()))
    await waitFor(() => expect(screen.getByTestId('po-list')).toBeInTheDocument())

    fireEvent.mouseDown(screen.getByTestId('project-overview'))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(screen.getByTestId('po-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('卸载后迟到的响应不写状态', async () => {
    const errorSpy = vi.spyOn(console, 'error')
    const { view, release } = await mountWithPendingFetch()

    view.unmount()
    await act(async () => {
      release(jsonResponse(overviewData()))
      await Promise.resolve()
    })

    // 已经不在文档里，也就没有任何行被渲染出来
    expect(document.body.textContent).toBe('')
    expect(errorSpy).not.toHaveBeenCalled()
    expect(onOpenCanvas).not.toHaveBeenCalled()
  })
})

describe('项目总览：导出与批量生产反馈', () => {
  function pendingNode(id: string, modelId = 'model-a'): PendingNode {
    return {
      node_id: id,
      canvas_id: 'canvas-1',
      kind: 'image',
      title: id,
      model_id: modelId,
      prompt: `提示 ${id}`,
      voice: null,
      ref_asset_ids: [],
    }
  }

  async function mountReady() {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(overviewData())))
    mount()
    await screen.findByTestId('po-list')
  }

  it('导出失败用 FormDialog 保留原文，关闭提示不重新导出或关闭总览', async () => {
    vi.mocked(exportProject).mockRejectedValue(new Error('导出权限原文'))
    await mountReady()
    fireEvent.click(screen.getByTestId('po-export'))

    const dialog = await screen.findByRole('alertdialog', { name: '导出失败' })
    expect(dialog).toHaveAccessibleDescription('导出权限原文')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(exportProject).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('点生产全部先弹确认框，取消时不触发批量请求或扣费', async () => {
    await mountReady()
    fireEvent.click(screen.getByTestId('po-generate-all'))

    const confirm = await screen.findByRole('dialog', { name: '批量生产全部待生成节点' })
    expect(confirm).toHaveAccessibleDescription(/扣除积分/)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '批量生产全部待生成节点' })).toBeNull())
    expect(fetchPendingNodes).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('没有待生成节点时保留原说明，不调用生成接口', async () => {
    vi.mocked(fetchPendingNodes).mockResolvedValue({ items: [], total: 0 })
    await mountReady()
    fireEvent.click(screen.getByTestId('po-generate-all'))
    await screen.findByRole('dialog', { name: '批量生产全部待生成节点' })
    fireEvent.click(screen.getByRole('button', { name: '开始生产' }))

    const dialog = await screen.findByRole('alertdialog', { name: '批量生成' })
    expect(dialog).toHaveAccessibleDescription('没有待生成的媒体节点（图片/视频/音频且无产物）')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(generate).not.toHaveBeenCalled()
    expect(fetchPendingNodes).toHaveBeenCalledTimes(1)
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('批量摘要保留成功和失败数量，关闭提示不追加生成', async () => {
    vi.mocked(fetchPendingNodes).mockResolvedValue({
      items: [pendingNode('missing-model', ''), pendingNode('node-ok'), pendingNode('node-failed')],
      total: 3,
    })
    vi.mocked(generate)
      .mockResolvedValueOnce({ task_id: 'task-ok', credit_cost: 0, credits_left: 10 })
      .mockRejectedValueOnce(new Error('单节点失败'))
    await mountReady()
    fireEvent.click(screen.getByTestId('po-generate-all'))
    await screen.findByRole('dialog', { name: '批量生产全部待生成节点' })
    fireEvent.click(screen.getByRole('button', { name: '开始生产' }))

    const dialog = await screen.findByRole('alertdialog', { name: '批量生成完成' })
    expect(dialog).toHaveAccessibleDescription('批量生成完成：成功 1 个，失败 2 个')
    expect(generate).toHaveBeenCalledTimes(2)
    expect(generate).toHaveBeenNthCalledWith(1, 'node-ok', 'model-a', '提示 node-ok', [], '1024x1024', undefined)
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(generate).toHaveBeenCalledTimes(2)
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('批量入口失败保留服务端原文，不执行任何节点生成', async () => {
    vi.mocked(fetchPendingNodes).mockRejectedValue(new Error('批量接口原文'))
    await mountReady()
    fireEvent.click(screen.getByTestId('po-generate-all'))
    await screen.findByRole('dialog', { name: '批量生产全部待生成节点' })
    fireEvent.click(screen.getByRole('button', { name: '开始生产' }))

    const dialog = await screen.findByRole('alertdialog', { name: '批量生成失败' })
    expect(dialog).toHaveAccessibleDescription('批量接口原文')
    expect(generate).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })
})
