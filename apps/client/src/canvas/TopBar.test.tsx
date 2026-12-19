import { readFileSync } from 'node:fs'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getBillingInfo, getCanvas, getMyRecharges, refreshBalances, validateAssets, type FreeWalletDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'
import { MAX_FLOW_BYTES } from '@/store/flowFile'

import { useRunner } from './runnerStore'

import { TopBar } from './TopBar'

const topBarCss = readFileSync('src/canvas/TopBar.css', 'utf8')

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getCanvas: vi.fn(), refreshBalances: vi.fn(),
  getBillingInfo: vi.fn(), getMyRecharges: vi.fn(),
  listModels: vi.fn(async () => []),
  validateAssets: vi.fn(async () => []),
}))

const wallet = (patch: Partial<FreeWalletDto> = {}): FreeWalletDto => ({
  balance: 40,
  daily_grant: 40,
  day: '2026-10-31',
  timezone: 'Asia/Shanghai',
  window_open: true,
  grant_at: '2026-10-31T07:00:00+08:00',
  expires_at: '2026-11-01T00:00:00+08:00',
  ...patch,
})

function mount(interactionEnabled = true) {
  return render(<TopBar onLogout={() => {}} interactionEnabled={interactionEnabled} />)
}

function openResources() {
  fireEvent.click(screen.getByRole('button', { name: '创作资源' }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 0, freeCredits: 0, freeWallet: null })
  vi.mocked(getBillingInfo).mockReset().mockResolvedValue({ plans: [], payment: { methods: [], note: '' } })
  vi.mocked(getMyRecharges).mockReset().mockResolvedValue([])
  vi.mocked(getCanvas).mockReset()
  useCanvasStore.setState({
    nodes: [], edges: [], credits: 120, freeCredits: 40, freeWallet: wallet(), dirty: false,
    modelsError: '', refreshModelsIfStale: vi.fn(async () => {}),
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('顶栏双钱包展示', () => {
  it('付费与免费分开显示，充值入口保留', async () => {
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 120, freeCredits: 40, freeWallet: wallet() })
    const { container } = mount()
    await act(async () => {})
    expect(screen.getByText('付费积分 120')).toBeInTheDocument()
    expect(screen.getByText('免费积分 40')).toBeInTheDocument()
    expect(container.querySelector('[data-tour="topbar-credits"]')).not.toBeNull()
  })

  it('付费为负时显示欠款与充值入口并变红', () => {
    useCanvasStore.setState({ credits: -7 })
    const { container } = mount()
    const entry = container.querySelector('[data-tour="topbar-credits"]') as HTMLElement
    expect(screen.getByText('付费积分欠 7 · 去充值')).toBeInTheDocument()
    // 欠款需要醒目：文字走危险色令牌（浅色白标下同一个令牌会被主题换成深红，
    // 写死十六进制会在浅色底上失去对比度，所以这里断言令牌而不是具体 rgb）
    expect(screen.getByText('付费积分欠 7 · 去充值')).toHaveStyle({ color: 'var(--danger, #ef4444)' })
    expect(entry.style.background).toContain('var(--danger, #ef4444)')
  })

  it('免费窗口未开时显示 0 与发放时刻', () => {
    useCanvasStore.setState({ freeWallet: wallet({ window_open: false, balance: 0 }) })
    mount()
    expect(screen.getByText('免费积分 0（07:00 发放）')).toBeInTheDocument()
  })

  it('欠款与免费窗口关闭可以同时出现（两个钱包互不影响）', () => {
    useCanvasStore.setState({ credits: -3, freeCredits: 0, freeWallet: wallet({ window_open: false }) })
    mount()
    expect(screen.getByText('付费积分欠 3 · 去充值')).toBeInTheDocument()
    expect(screen.getByText('免费积分 0（07:00 发放）')).toBeInTheDocument()
  })
})

describe('顶栏的余额刷新入口', () => {
  it('关掉充值弹窗后重新拉一次双钱包', async () => {
    const { container } = mount()
    vi.mocked(refreshBalances).mockClear()
    fireEvent.click(container.querySelector('[data-tour="topbar-credits"]') as HTMLElement)
    await waitFor(() => expect(getBillingInfo).toHaveBeenCalled())
    // 点遮罩关闭
    fireEvent.click(screen.getByText('充值付费积分').closest('div[style*="fixed"]') as HTMLElement)
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())
  })
})

describe('顶栏保存状态', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
      draftStatus: 'idle', draftError: '', dirty: false,
    })
  })

  it('有未保存编辑时显示待保存，不谎称已保存', () => {
    useCanvasStore.setState({ dirty: true })
    mount()
    expect(screen.getByText('待保存')).toBeInTheDocument()
    expect(screen.queryByText('已保存')).toBeNull()
  })

  it('保存失败时显示失败原因与次数，点重试会真的重试', () => {
    const retrySave = vi.fn(async () => {})
    useCanvasStore.setState({
      dirty: true, saveStatus: 'error', saveError: '无法连接服务器', saveAttempts: 1, retrySave,
    })
    mount()
    expect(screen.getByText('保存失败·第 1 次重试')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(retrySave).toHaveBeenCalledTimes(1)
  })

  it('自动重试停下后仍然可手动重试', () => {
    useCanvasStore.setState({
      dirty: true, saveStatus: 'error', saveAttempts: 9, retrySave: vi.fn(async () => {}),
    })
    mount()
    expect(screen.getByText('保存失败·自动重试已暂停')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('版本冲突显示待处理，不给"重试"这种会覆盖远端的按钮', () => {
    useCanvasStore.setState({ dirty: true, saveStatus: 'conflict' })
    mount()
    expect(screen.getByText('版本冲突·待处理')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('本机备份写不进去时如实提示，不假装已备份', () => {
    useCanvasStore.setState({
      draftStatus: 'failed', draftError: '本机存储已满，本机备份未写入，请清理后重试',
    })
    mount()
    expect(screen.getByText(/本机存储已满/)).toBeInTheDocument()
  })

  it('本机备份成功时只做低调提示，不占用主状态', () => {
    useCanvasStore.setState({ dirty: true, draftStatus: 'written' })
    mount()
    expect(screen.getByText('待保存')).toBeInTheDocument()
  })
})

describe('顶栏可访问提示', () => {
  const refreshModelsIfStale = useCanvasStore.getState().refreshModelsIfStale

  beforeEach(() => {
    useCanvasStore.setState({ freeWallet: null, refreshModelsIfStale: vi.fn(async () => {}) })
  })

  afterEach(() => {
    cleanup()
    useCanvasStore.setState({
      modelsError: '', draftStatus: 'idle', draftError: '', refreshModelsIfStale,
    })
  })

  it('菜单与禁用中的模型目录重试都保留可聚焦的原因提示', async () => {
    useCanvasStore.setState({
      modelsError: '无法连接模型目录服务',
      retryModels: vi.fn(() => new Promise<void>(() => {})),
    })
    mount()
    await act(async () => {})

    const menu = screen.getByRole('button', { name: '菜单' })
    expect(menu).not.toHaveAttribute('title')
    fireEvent.focus(menu)
    expect(screen.getByRole('tooltip')).toHaveTextContent('项目、画布与流程操作')
    fireEvent.keyDown(menu, { key: 'Escape' })

    const retry = screen.getByRole('button', { name: '模型目录读取失败 · 重试' })
    expect(retry).not.toHaveAttribute('title')
    fireEvent.click(retry)
    expect(retry).toBeDisabled()
    fireEvent.focus(retry.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('无法连接模型目录服务')
  })

  it('本机草稿错误通过 ARIA 描述与 Tooltip 提供，不只放原生 title', async () => {
    useCanvasStore.setState({
      draftStatus: 'failed', draftError: '本机存储已满，本机备份未写入，请清理后重试',
    })
    const { container } = mount()
    await act(async () => {})
    const draft = container.querySelector('.tb-draft-error') as HTMLElement

    expect(draft).not.toHaveAttribute('title')
    expect(draft).toHaveAttribute('aria-describedby')
    fireEvent.focus(draft)
    expect(screen.getByRole('tooltip')).toHaveTextContent('本机存储已满')
  })
})

describe('流程导入导出', () => {
  beforeEach(() => {
    // beginImport 需要当前画布；没有画布会直接拒绝
    useCanvasStore.setState({ canvasId: 'canvas-1', version: 3, dirty: false })
    useCanvasStore.getState().beginSession()
    vi.mocked(validateAssets).mockResolvedValue([])
  })

  const flowText = (schema = 'huabu.canvas/1') => JSON.stringify(schema === 'huabu.draft/1'
    ? {
        schema, canvasId: 'canvas-1', server: 'http://localhost:8000', userId: 'user-a',
        baseVersion: 4, savedAt: Date.now(), viewport: { x: 0, y: 0, zoom: 1 },
        nodes: [{
          id: 'backup-1', kind: 'text', title: '备份节点', x: 0, y: 0, status: 'idle', params: { prompt: '写点东西' },
        }],
        edges: [], groups: [],
      }
    : {
        schema, origin: { server: 'http://localhost:8000', userId: 'user-a' },
        canvas: { name: '客户的流程', viewport: { x: 0, y: 0, zoom: 1 } },
        graph: {
          nodes: [{ id: 'f-1', kind: 'text', title: '流程节点', x: 0, y: 0, status: 'idle', params: {} }],
          edges: [], groups: [],
        },
        materials: { assetIds: [] },
      })

  function fakeFile(content: string | Promise<string>, extra: { size?: number } = {}) {
    const text = typeof content === 'string'
      ? vi.fn(async () => content)
      : vi.fn(() => content)
    return { file: { name: 'flow.json', size: extra.size ?? 100, text } as unknown as File, text }
  }

  function pick(file: File) {
    const input = document.querySelector('[data-testid="flow-file-input"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    return input
  }

  it('导出下载 huabu.canvas/2，不含登录态', async () => {
    useCanvasStore.setState({
      nodes: [{
        id: 'n1', type: 'text', position: { x: 0, y: 0 },
        data: { kind: 'text', title: '节点', status: 'running', taskId: 'task-1', prompt: '猫' },
      }],
      edges: [], groups: [],
    })
    // jsdom 的 Blob 没有 text()：直接捕获写进 Blob 的字符串
    const blobs: string[] = []
    vi.stubGlobal('Blob', class {
      constructor(parts: string[]) { blobs.push(parts.join('')) }
    })
    const createObjectURL = vi.fn(() => 'blob:x')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    mount()
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    fireEvent.click(screen.getByText('导出流程（.json）'))

    expect(click).toHaveBeenCalled()
    expect(createObjectURL).toHaveBeenCalled()
    const parsed = JSON.parse(blobs[0])
    // 写成字面量而不是 FLOW_SCHEMA：这是唯一一条从**外部**锁住"导出的文件声明自己是第几版"的断言，
    // 跟着常量写就永远抓不到版本被误改。
    expect(parsed.schema).toBe('huabu.canvas/2')
    expect(parsed.graph.nodes[0].task_id).toBeUndefined()
    expect(parsed.graph.nodes[0].status).toBe('idle')

    click.mockRestore()
    vi.unstubAllGlobals()
  })

  it('导入坏文件：明确报错且画布零修改', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'keep', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'keep', status: 'idle' } }],
      edges: [], groups: [],
    })
    mount()
    pick(fakeFile('{坏 JSON').file)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert').textContent).toContain('导入失败')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['keep'])
  })

  it('超过体积上限在读取前就拒绝（不读文件、不改画布）', async () => {
    useCanvasStore.setState({ nodes: [], edges: [], groups: [] })
    mount()
    const { file, text } = fakeFile(flowText(), { size: MAX_FLOW_BYTES + 1 })
    pick(file)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(text).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('过大')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('读取失败：报错且零修改', async () => {
    useCanvasStore.setState({ nodes: [], edges: [], groups: [] })
    mount()
    pick(fakeFile(Promise.reject(new Error('EACCES'))).file)

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert').textContent).toContain('读取文件失败')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('读文件期间切了画布：取消导入并保持新画布不动', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [],
    })
    let release!: (value: string) => void
    const deferred = new Promise<string>((resolve) => { release = resolve })
    mount()
    pick(fakeFile(deferred).file)

    // 读取还没回来就切到别的画布
    act(() => {
      useCanvasStore.setState({ canvasId: 'canvas-2' })
    })
    release(flowText())

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert').textContent).toContain('读取文件期间切换')
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['old'])
  })

  it('三选：默认追加，成功后可一次撤销', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [],
    })
    mount()
    pick(fakeFile(flowText()).file)

    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('import-append'))

    // 导入的节点会拿到全新 id（不复用文件里的 id）
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(useCanvasStore.getState().nodes[1].data.title).toBe('流程节点')
    expect(useCanvasStore.getState().nodes[0].id).toBe('old')
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['old'])
  })

  it('三选：替换是危险动作，有未保存编辑时会提示', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [], dirty: true,
    })
    mount()
    pick(fakeFile(flowText()).file)

    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    expect(screen.getByText(/替换会把它们丢弃/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('import-replace'))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(1))
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('流程节点')
    expect(useCanvasStore.getState().nodes[0].id).not.toBe('old')
  })

  it('三选：取消与 Esc 都是零修改，不"顺手"追加', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [], dirty: false,
    })
    mount()
    pick(fakeFile(flowText()).file)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['old'])
    expect(useCanvasStore.getState().canUndo).toBe(false)

    pick(fakeFile(flowText()).file)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    fireEvent.keyDown(screen.getByRole('dialog', { name: '导入流程' }).querySelector('div')!, { key: 'Escape' })
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['old'])
  })

  it('同一次 Esc 只有一个关闭所有者，取消通知只写一次', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [], dirty: false,
    })
    const notice = vi.spyOn(useCanvasStore.getState(), 'setConnectionNotice')
    mount()
    pick(fakeFile(flowText()).file)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())

    fireEvent.keyDown(screen.getByRole('dialog', { name: '导入流程' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '导入流程' })).toBeNull()
    expect(notice).toHaveBeenCalledTimes(1)
  })

  it('interactionEnabled=false 时全局 Escape 不取消导入，恢复后生效', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: 'old', status: 'idle' } }],
      edges: [], groups: [], dirty: false,
    })
    const { rerender } = mount(false)
    pick(fakeFile(flowText()).file)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument()
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['old'])

    rerender(<TopBar onLogout={() => {}} interactionEnabled />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '导入流程' })).toBeNull()
  })

  it('导入已下载的画布备份 huabu.draft/1 也能恢复', async () => {
    useCanvasStore.setState({ nodes: [], edges: [], groups: [] })
    mount()
    pick(fakeFile(flowText('huabu.draft/1')).file)

    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    expect(screen.getByText(/huabu\.draft\/1/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('import-append'))

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(1))
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('备份节点')
    expect(useCanvasStore.getState().nodes[0].data.prompt).toBe('写点东西')
  })

  it('跨账号导入时素材引用被清空并在对话框里提示', async () => {
    useCanvasStore.setState({ nodes: [], edges: [], groups: [] })
    mount()
    const foreign = JSON.stringify({
      schema: 'huabu.canvas/1',
      origin: { server: 'http://elsewhere:8000', userId: 'user-z' },
      canvas: { name: '别处', viewport: { x: 0, y: 0, zoom: 1 } },
      graph: {
        nodes: [{ id: 'x', kind: 'image', title: '图', x: 0, y: 0, status: 'idle', params: {}, asset_id: 'foreign-asset' }],
        edges: [], groups: [],
      },
      materials: { assetIds: ['foreign-asset'] },
    })
    pick(fakeFile(foreign).file)

    await waitFor(() => expect(screen.getByRole('dialog', { name: '导入流程' })).toBeInTheDocument())
    expect(screen.getByText(/素材引用已清空/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('import-append'))

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(1))
    expect(useCanvasStore.getState().nodes[0].data.kind).toBe('image')
    expect(useCanvasStore.getState().nodes[0].data.assetId).toBeUndefined()
  })
})

describe('顶栏任务中心入口', () => {
  it('点任务中心调用 onOpenTasks；不传回调时不渲染入口', () => {
    const onOpenTasks = vi.fn()
    const { unmount } = render(<TopBar onLogout={() => {}} onOpenTasks={onOpenTasks} />)
    openResources()
    fireEvent.click(screen.getByRole('menuitem', { name: '任务中心' }))
    expect(onOpenTasks).toHaveBeenCalledTimes(1)
    unmount()

    render(<TopBar onLogout={() => {}} />)
    expect(screen.queryByRole('button', { name: '任务中心' })).toBeNull()
  })
})

describe('创作资源菜单', () => {
  it('收起资源入口，支持方向键、Esc 与外点关闭并管理焦点', () => {
    render(
      <TopBar
        onLogout={() => {}}
        onOpenSkillLibrary={() => {}}
        onOpenCaseLibrary={() => {}}
        onOpenTasks={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '创作资源' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('topbar-skill-library')).toBeNull()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const menu = screen.getByRole('menu', { name: '创作资源' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('topbar-skill-library')).toHaveFocus()

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(screen.getByTestId('topbar-case-library')).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'End' })
    expect(screen.getByRole('menuitem', { name: '任务中心' })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()

    openResources()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: '任务中心' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('鼠标点开菜单时，没有悬停的「技能库」不弹说明，悬停才显示', () => {
    render(
      <TopBar
        onLogout={() => {}}
        onOpenSkillLibrary={() => {}}
        onOpenCaseLibrary={() => {}}
        onOpenTasks={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '创作资源' })
    // 浏览器点按钮的次序是 mousedown → focus → click；打开后菜单把焦点交给首项
    fireEvent.mouseDown(trigger)
    fireEvent.click(trigger)

    const entry = screen.getByTestId('topbar-skill-library')
    expect(entry).toHaveFocus()
    // 隐藏状态下 dom-accessibility-api 不给名字，按 aria-describedby 拿到那个气泡本体
    const hint = document.getElementById(entry.getAttribute('aria-describedby') as string) as HTMLElement
    expect(hint).toHaveAttribute('role', 'tooltip')
    expect(hint).toHaveTextContent('')
    // 焦点落在首项不算悬停：说明气泡不许自己冒出来
    expect(hint).not.toBeVisible()

    // 真悬停时照常显示，指针移开就收回去
    fireEvent.mouseEnter(entry)
    expect(hint).toBeVisible()
    expect(hint).toHaveTextContent('技能库：浏览技能模板，把它的提示词直接插进画布')
    fireEvent.mouseLeave(entry, { relatedTarget: document.body })
    expect(hint).not.toBeVisible()
  })
})

describe('工作台层级与关闭命中', () => {
  it('顶栏保持 chrome 层级；菜单自身命中不关闭，画布命中关闭', () => {
    const style = document.createElement('style')
    style.textContent = topBarCss
    document.head.appendChild(style)
    mount()
    const header = document.querySelector('.tb-bar') as HTMLElement
    expect(getComputedStyle(header).zIndex).toBe('var(--z-chrome, 30)')

    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    const inside = screen.getByText('导出流程（.json）')
    fireEvent.mouseDown(inside)
    expect(inside).toBeInTheDocument()

    fireEvent.mouseDown(document.body)
    expect(screen.queryByText('导出流程（.json）')).toBeNull()
    style.remove()
  })
})

describe('分享覆盖时的顶栏全局监听', () => {
  it('禁用时主菜单外点不关闭，恢复后关闭', () => {
    const { rerender } = mount(false)
    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    fireEvent.mouseDown(document.body)

    expect(screen.getByText('导出流程（.json）')).toBeInTheDocument()

    rerender(<TopBar onLogout={() => {}} interactionEnabled />)
    fireEvent.mouseDown(document.body)
    expect(screen.queryByText('导出流程（.json）')).toBeNull()
  })

  it('禁用时资源菜单外点不关闭，恢复后关闭', () => {
    const { rerender } = render(
      <TopBar onLogout={() => {}} onOpenTasks={() => {}} interactionEnabled={false} />,
    )
    openResources()
    fireEvent.mouseDown(document.body)

    expect(screen.getByRole('menu', { name: '创作资源' })).toBeInTheDocument()

    rerender(<TopBar onLogout={() => {}} onOpenTasks={() => {}} interactionEnabled />)
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu', { name: '创作资源' })).toBeNull()
  })
})

describe('顶栏 FormDialog 危险操作与未保存保护', () => {
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    useProjectStore.setState({
      projects: [{ id: 'p1', name: '项目', folder: '' }],
      projectId: 'p1',
      canvasId: 'c1',
      canvases: [{ id: 'c1', name: '画布 1' }, { id: 'c2', name: '画布 2' }],
      loading: false,
      error: '',
      preparedCanvas: null,
      pendingTaskFocus: null,
    })
    useCanvasStore.setState({ canvasId: 'c1', dirty: true, loadModels: vi.fn(async () => {}) })
  })

  it('刷新前取消未保存确认：不请求画布，也不作废任务导航', async () => {
    const prepared = { canvasId: 'c9', state: null, requestId: 3 }
    useProjectStore.setState({ preparedCanvas: prepared })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    mount()

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    const dialog = await screen.findByRole('dialog', { name: '刷新画布' })
    expect(dialog).toHaveTextContent('当前有未保存的改动，刷新会丢弃它们。继续？')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(getCanvas).not.toHaveBeenCalled()
    expect(useProjectStore.getState().preparedCanvas).toEqual(prepared)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('确认刷新后异步防重复提交，完成后关闭弹窗', async () => {
    const pending = deferred<Awaited<ReturnType<typeof getCanvas>>>()
    vi.mocked(getCanvas).mockReturnValue(pending.promise)
    mount()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByRole('dialog', { name: '刷新画布' })

    fireEvent.click(screen.getByRole('button', { name: '继续刷新' }))
    fireEvent.click(screen.getByRole('button', { name: '刷新中…' }))
    expect(getCanvas).toHaveBeenCalledTimes(1)
    expect(getCanvas).toHaveBeenCalledWith('c1')

    await act(async () => {
      pending.resolve({
        canvas_id: 'c1', name: '画布 1', version: 2,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      })
    })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '刷新画布' })).toBeNull())
  })

  it('刷新失败保留服务端原文，关闭提示不自动重试', async () => {
    vi.mocked(getCanvas).mockRejectedValue(new Error('刷新接口原文'))
    mount()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await screen.findByRole('dialog', { name: '刷新画布' })
    fireEvent.click(screen.getByRole('button', { name: '继续刷新' }))

    const dialog = await screen.findByRole('alertdialog', { name: '刷新失败' })
    expect(dialog).toHaveAccessibleDescription('刷新接口原文')
    // 确认弹窗已经收起，画布上的内容与状态保持原样
    expect(screen.queryByRole('dialog', { name: '刷新画布' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(getCanvas).toHaveBeenCalledTimes(1)
  })

  it('删除项目取消不执行，确认后异步只删除一次', async () => {
    const pending = deferred<void>()
    const removeProject = vi.spyOn(useProjectStore.getState(), 'removeProject').mockReturnValue(pending.promise)
    mount()
    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
    await screen.findByRole('dialog', { name: '删除项目' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(removeProject).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
    await screen.findByRole('dialog', { name: '删除项目' })
    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
    fireEvent.click(screen.getByRole('button', { name: '删除中…' }))
    expect(removeProject).toHaveBeenCalledTimes(1)
    expect(removeProject).toHaveBeenCalledWith('p1')

    await act(async () => { pending.resolve() })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除项目' })).toBeNull())
  })

  it('删除画布取消不执行，确认后才调用原删除动作', async () => {
    const removeCanvas = vi.spyOn(useProjectStore.getState(), 'removeCanvas').mockResolvedValue()
    mount()
    fireEvent.click(document.querySelector('.tb-canvas-name')!.closest('button')!)
    fireEvent.click(await screen.findByRole('button', { name: '删除 画布 1' }))
    await screen.findByRole('dialog', { name: '删除画布' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(removeCanvas).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: '删除 画布 1' }))
    await screen.findByRole('dialog', { name: '删除画布' })
    fireEvent.click(screen.getByRole('button', { name: '删除画布' }))

    await waitFor(() => expect(removeCanvas).toHaveBeenCalledWith('c1'))
    expect(removeCanvas).toHaveBeenCalledTimes(1)
  })
})

describe('fix2：顶栏刷新作废在飞的任务定位', () => {
  it('点刷新会清掉任务定位留下的预取与焦点（旧结果不能再落地）', async () => {
    useProjectStore.setState({
      projectId: 'p1', canvasId: 'c1',
      preparedCanvas: { canvasId: 'c9', state: null, requestId: 3 },
      pendingTaskFocus: { canvasId: 'c9', nodeId: 'image-1', requestId: 3 },
    })
    vi.mocked(getCanvas).mockResolvedValue({
      canvas_id: 'c1', name: '画布 1', version: 2, viewport: {}, nodes: [], edges: [], groups: [],
    } as never)

    mount()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    await waitFor(() => expect(getCanvas).toHaveBeenCalledWith('c1'))
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
    expect(useProjectStore.getState().pendingTaskFocus).toBeNull()
  })
})

describe('异常组合下的顶栏结构（像素验收交给浏览器，这里守可达性）', () => {
  afterEach(() => {
    cleanup()
    useRunner.setState({
      running: false, cancelFlag: false, total: 0, done: 0, current: '', failed: [], warnings: [],
    })
  })

  it('保存失败 + 本机备份失败 + 运行长标题时，重试/停止后续/刷新都还在，完整标题不丢', async () => {
    useCanvasStore.setState({
      dirty: true,
      saveStatus: 'error',
      saveError: '无法连接服务器',
      saveAttempts: 1,
      draftStatus: 'failed',
      draftError: '本机存储已满，本机备份未写入，请清理后重试',
    })
    useRunner.setState({
      running: true,
      total: 5,
      done: 2,
      current: '镜头 12 · 参考图生视频（首尾帧与主体一致性）',
    })

    const { container } = mount()
    await act(async () => {})

    // 三个关键动作都在 DOM 里，且没有被折叠进菜单
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止后续' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新' })).toBeInTheDocument()

    // 运行中的节点标题完整保留在 title 里（窄屏换行、宽屏省略号都能读全文）
    const progress = container.querySelector('.tb-run-progress') as HTMLElement
    expect(progress.textContent).toContain('镜头 12')
    expect(progress.getAttribute('title')).toContain('首尾帧与主体一致性')

    // 执行组与账户组保持为顶栏直接子节点，收缩时各组独立保留关键动作
    expect(container.querySelector('header.tb-bar > .tb-group--run')).not.toBeNull()
    expect(container.querySelector('header.tb-bar > .tb-group--account')).not.toBeNull()

    // 保存状态文字与重试按钮分离：文字可以换行，按钮固定不被压掉
    expect(container.querySelector('.tb-save-text')?.textContent).toContain('保存失败')
    expect(container.querySelector('.tb-save-retry')).not.toBeNull()
    expect(container.querySelector('.tb-draft-error')?.getAttribute('aria-describedby')).not.toBeNull()
  })
})

describe('分镜表入口', () => {
  it('顶栏有分镜表入口，点击把控制权交给页面', () => {
    const onOpen = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenStoryboardTable={onOpen} />)
    openResources()
    const entry = screen.getByTestId('topbar-storyboard-table')
    expect(entry).toHaveTextContent('分镜表')
    fireEvent.click(entry)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('没接入口时不渲染按钮（其余顶栏不变）', () => {
    render(<TopBar onLogout={() => {}} />)
    expect(screen.queryByTestId('topbar-storyboard-table')).not.toBeInTheDocument()
    expect(screen.getByText('付费积分 120')).toBeInTheDocument()
  })
})

describe('素材中心入口', () => {
  it('顶栏有素材中心入口，点击把控制权交给页面', () => {
    const onOpen = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenMediaLibrary={onOpen} />)
    openResources()
    const entry = screen.getByTestId('topbar-media-library')
    expect(entry).toHaveTextContent('素材中心')
    fireEvent.click(entry)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('没接入口时不渲染按钮，旧入口都还在', () => {
    const onTable = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenStoryboardTable={onTable} />)
    openResources()
    expect(screen.queryByTestId('topbar-media-library')).not.toBeInTheDocument()
    expect(screen.getByTestId('topbar-storyboard-table')).toBeInTheDocument()
    expect(screen.getByText('付费积分 120')).toBeInTheDocument()
  })
})

describe('技能库 / 案例库入口', () => {
  it('顶栏有技能库入口，点击把控制权交给页面', () => {
    const onOpen = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenSkillLibrary={onOpen} />)
    openResources()
    const entry = screen.getByTestId('topbar-skill-library')
    expect(entry).toHaveTextContent('技能库')
    fireEvent.click(entry)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: '创作资源' })).toHaveFocus()
  })

  it('顶栏有案例库入口，点击把控制权交给页面', () => {
    const onOpen = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenCaseLibrary={onOpen} />)
    openResources()
    const entry = screen.getByTestId('topbar-case-library')
    expect(entry).toHaveTextContent('案例库')
    fireEvent.click(entry)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('没接入口时不渲染这两个按钮，既有入口不受影响', () => {
    const onLibrary = vi.fn()
    render(<TopBar onLogout={() => {}} onOpenMediaLibrary={onLibrary} />)
    openResources()
    expect(screen.queryByTestId('topbar-skill-library')).not.toBeInTheDocument()
    expect(screen.queryByTestId('topbar-case-library')).not.toBeInTheDocument()
    expect(screen.getByTestId('topbar-media-library')).toBeInTheDocument()
  })
})

describe('账户菜单：个人中心 / 设置 / 退出收进一处', () => {
  it('顶栏只剩一个账户入口，三个动作都在菜单里', () => {
    mount()
    // 右侧不再有平级的「个人中心 / 退出」按钮
    expect(screen.queryByRole('button', { name: '个人中心' })).toBeNull()
    expect(screen.queryByRole('button', { name: '退出' })).toBeNull()
    const trigger = screen.getByTestId('topbar-account')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByRole('menu', { name: '账户' })
    expect(menu).toBeInTheDocument()
    expect(screen.getByTestId('topbar-profile')).toHaveTextContent('个人中心')
    expect(screen.getByRole('menuitem', { name: '重新观看新手引导' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '退出登录' })).toBeInTheDocument()
  })

  it('个人中心：点一下交给页面并收起菜单', () => {
    mount()
    fireEvent.click(screen.getByTestId('topbar-account'))
    fireEvent.click(screen.getByTestId('topbar-profile'))
    expect(screen.queryByRole('menu')).toBeNull()
    // goProfile 会把 location.hash 切到「我的」页，这里只断言菜单确实收起了
    expect(screen.getByTestId('topbar-account')).toHaveAttribute('aria-expanded', 'false')
  })

  it('退出登录：调用 onLogout', () => {
    const onLogout = vi.fn()
    render(<TopBar onLogout={onLogout} />)
    fireEvent.click(screen.getByTestId('topbar-account'))
    fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }))
    expect(onLogout).toHaveBeenCalledTimes(1)
  })

  it('Esc 关闭菜单并把焦点还给触发按钮', () => {
    mount()
    const trigger = screen.getByTestId('topbar-account')
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('点外部收起菜单', () => {
    mount()
    fireEvent.click(screen.getByTestId('topbar-account'))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('弹窗接管键盘时不响应外部点击', () => {
    mount(false)
    fireEvent.click(screen.getByTestId('topbar-account'))
    fireEvent.mouseDown(document.body)
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })
})

describe('顶栏三组权重（样式合约）', () => {
  it('三组各有一档弹性与分隔线，账户组贴右侧不再抢宽度', () => {
    // 文档组吃剩余空间，执行组按内容收缩，账户组固定不伸缩
    expect(topBarCss).toMatch(/\.tb-group--doc\s*\{[^}]*flex:\s*1 1/)
    expect(topBarCss).toMatch(/\.tb-group--run\s*\{[^}]*flex:\s*0 1 auto/)
    expect(topBarCss).toMatch(/\.tb-group--account\s*\{[^}]*flex:\s*0 0 auto/)
    // 两组之间靠发丝线分层，而不是靠颜色或阴影
    expect(topBarCss).toMatch(/\.tb-group--account\s*\{[^}]*border-left:\s*1px solid var\(--stroke-subtle/)
    // 拼接构造，避免样式守卫把这条断言本身当成违规写法
    expect(topBarCss).not.toMatch(new RegExp('transition' + ':\\s*all'))
  })

  it('危险动作走危险色令牌，不写死十六进制', () => {
    expect(topBarCss).toMatch(/\.tb-menu-item--danger\s*\{[^}]*var\(--danger/)
  })
})

describe('项目菜单：把这张画布发布为案例', () => {
  it('菜单里有一项入口，没有画布时给一句提示而不是静默无反应', async () => {
    // 显式清掉项目/画布：本文件其它用例会往 store 里塞数据，store 是模块级的
    useProjectStore.setState({ projectId: null, canvasId: null })
    mount()
    fireEvent.click(screen.getByRole('button', { name: '菜单' }))
    fireEvent.click(screen.getByRole('button', { name: '把这张画布发布为案例' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('先打开一张画布')
    // 点完菜单要收起，不留在原地
    expect(screen.queryByText('把这张画布发布为案例')).toBeNull()
  })
})

describe('顶栏左侧菜单去重、回收站文案与 Esc 关闭', () => {
  it('项目菜单合并为唯一的「返回全部项目」，删除提示与回收站一致', async () => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: '演示项目', folder: '' }],
      projectId: 'p1',
      canvasId: 'c1',
      canvases: [{ id: 'c1', name: '主画布' }],
    })
    mount()
    const menuTrigger = screen.getByRole('button', { name: '菜单' })
    fireEvent.click(menuTrigger)

    expect(screen.getByRole('button', { name: '返回全部项目' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '回到主页' })).toBeNull()
    expect(screen.queryByRole('button', { name: '全部项目' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
    const dialog = await screen.findByRole('dialog', { name: '删除项目' })
    expect(dialog).toHaveAccessibleDescription(/移入回收站，可随时恢复/)
    expect(dialog).not.toHaveAccessibleDescription(/不可撤销/)
  })

  it('项目菜单与画布切换菜单按 Esc 关闭并归还焦点', () => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: '演示项目', folder: '' }],
      projectId: 'p1',
      canvasId: 'c1',
      canvases: [{ id: 'c1', name: '主画布' }],
    })
    mount()

    const menuTrigger = screen.getByRole('button', { name: '菜单' })
    fireEvent.click(menuTrigger)
    expect(screen.getByRole('menu', { name: '项目菜单' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '项目菜单' })).toBeNull()
    expect(menuTrigger).toHaveFocus()

    const canvasTrigger = screen.getByRole('button', { name: '主画布' })
    fireEvent.click(canvasTrigger)
    expect(screen.getByRole('menu', { name: '切换画布' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '切换画布' })).toBeNull()
    expect(canvasTrigger).toHaveFocus()
  })
})
