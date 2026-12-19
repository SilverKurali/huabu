import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchTheme, getTask } from '@/api/client'
import { ThemeProvider } from '@/theme/ThemeProvider'
import { installComputedStyleVariables } from '@/test/computedStyle'

import { ErrorDrawer } from './ErrorDrawer'
import { ToastStack } from './ToastStack'
import { useTaskStore, type TaskNotice } from './store'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchTheme: vi.fn(),
  // 抽屉的「结算」一句按真实净扣显示：测试里必须离线，不许打真服务端
  getTask: vi.fn(),
}))

const failedNotice: TaskNotice = {
  id: 'task-1',
  nodeId: 'node-1',
  nodeTitle: '主视觉',
  modelId: 'image-model',
  status: 'failed',
  errorCode: 'provider_timeout',
  errorMessage: 'upstream request timed out after 60s',
  createdAt: 1,
  finishedAt: 2,
}

beforeEach(() => {
  installComputedStyleVariables()
  vi.mocked(fetchTheme).mockReset().mockResolvedValue(null)
  vi.mocked(getTask).mockReset().mockRejectedValue(new Error('offline'))
  useTaskStore.setState({ notices: [failedNotice], drawerOpen: false, activeId: null })
})

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('style')
  vi.restoreAllMocks()
})

describe('失败提示与详情', () => {
  it('Drawer 关闭时 inert 且 aria-hidden，不允许隐藏控件继续接收焦点', () => {
    const { container } = render(<ErrorDrawer />)
    const root = container.firstElementChild as HTMLElement

    expect(root).toHaveAttribute('inert')
    expect(root).toHaveAttribute('aria-hidden', 'true')
  })

  it('Toast 显示上游译文，不改原始错误，详情按钮提供可访问 Tooltip', () => {
    const { container } = render(<ThemeProvider><ToastStack /></ThemeProvider>)

    expect(getComputedStyle(container.firstElementChild as HTMLElement).zIndex).toBe('100')
    expect(screen.getByText('模型生成超时。这类请求有时只是慢，重试一次往往能出结果。')).toBeInTheDocument()
    expect(useTaskStore.getState().notices[0]).toEqual(failedNotice)

    const details = screen.getByRole('button', { name: '查看详情' })
    expect(details).not.toHaveAttribute('title')
    fireEvent.focus(details)
    expect(screen.getByRole('tooltip')).toHaveTextContent('查看失败原因与原始信息')
    fireEvent.keyDown(details, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('打开时管理焦点与背景，Esc 关闭后触发器消失则聚焦持久任务入口', () => {
    render(
      <>
        <button id="topbar-resource-trigger">持续任务入口</button>
        <ToastStack />
        <ErrorDrawer />
      </>,
    )
    const persistent = screen.getByRole('button', { name: '持续任务入口' })
    const details = screen.getByRole('button', { name: '查看详情' })
    act(() => details.focus())
    fireEvent.click(details)

    const dialog = screen.getByRole('dialog', { name: '任务详情' })
    expect(dialog).toHaveFocus()
    expect(persistent).toHaveAttribute('inert')

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(useTaskStore.getState().drawerOpen).toBe(false)
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
    expect(persistent).not.toHaveAttribute('inert')
    expect(persistent).toHaveFocus()
  })

  it('ErrorDrawer 使用同一译文且保留完整原文，收起按钮提供 Tooltip', () => {
    useTaskStore.setState({ drawerOpen: true, activeId: failedNotice.id })
    const { container } = render(<ThemeProvider><ErrorDrawer /></ThemeProvider>)

    expect(getComputedStyle(container.querySelector('aside')!).zIndex).toBe('80')
    expect(getComputedStyle(screen.getByText('任务详情')).fontSize).toBe('18px')
    expect(screen.getByText('模型生成超时。这类请求有时只是慢，重试一次往往能出结果。')).toBeInTheDocument()
    // 英文原文不再直出在第一行，只出现在「原始信息」详情层（带 上游原文： 前缀与错误码）
    const raw = container.querySelector('pre')
    expect(raw?.textContent).toContain(failedNotice.errorMessage!)
    expect(raw?.textContent).toContain(`错误码：${failedNotice.errorCode}`)
    expect(useTaskStore.getState().notices[0]).toEqual(failedNotice)

    const close = screen.getByRole('button', { name: '收起' })
    expect(close).not.toHaveAttribute('title')
    fireEvent.focus(close)
    expect(screen.getByRole('tooltip')).toHaveTextContent('收起任务详情，返回画布')
    expect(screen.getByRole('tooltip')).not.toHaveAttribute('inert')
  })
})

describe('失败详情不替服务端承诺退款', () => {
  const taskDto = (creditCost: number) => ({
    id: failedNotice.id,
    status: 'failed',
    error_code: failedNotice.errorCode ?? null,
    error_message: failedNotice.errorMessage ?? null,
    asset_id: null,
    credit_cost: creditCost,
  })

  it('净扣为 0 时说"没有净扣积分"，并指向账本，而不是写死"已自动退回"', async () => {
    vi.mocked(getTask).mockResolvedValue(taskDto(0))
    useTaskStore.setState({ drawerOpen: true, activeId: failedNotice.id })
    render(<ThemeProvider><ErrorDrawer /></ThemeProvider>)

    expect(await screen.findByText('本次没有净扣积分（以任务中心的结算记录为准）')).toBeInTheDocument()
    expect(screen.queryByText(/已自动退回/)).toBeNull()
    expect(getTask).toHaveBeenCalledWith(failedNotice.id)
  })

  it('真的扣了就说净扣多少，不把补扣说成退款', async () => {
    vi.mocked(getTask).mockResolvedValue(taskDto(3))
    useTaskStore.setState({ drawerOpen: true, activeId: failedNotice.id })
    render(<ThemeProvider><ErrorDrawer /></ThemeProvider>)

    expect(await screen.findByText('本次净扣 3 积分（以任务中心的结算记录为准）')).toBeInTheDocument()
    expect(screen.queryByText(/退回/)).toBeNull()
  })

  it('读不到结算结果时一个字都不说', async () => {
    useTaskStore.setState({ drawerOpen: true, activeId: failedNotice.id })
    render(<ThemeProvider><ErrorDrawer /></ThemeProvider>)

    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(/净扣/)).toBeNull()
    expect(screen.queryByText(/退回/)).toBeNull()
  })

  it('窗口级 Esc 也能关：焦点被挪出抽屉时不会关不掉', () => {
    useTaskStore.setState({ drawerOpen: true, activeId: failedNotice.id })
    render(<ThemeProvider><ErrorDrawer /></ThemeProvider>)

    expect(screen.getByRole('dialog', { name: '任务详情' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useTaskStore.getState().drawerOpen).toBe(false)
  })
})

describe('通知的 × 只有一种含义：关闭', () => {
  it('失败通知也有关闭：× 关掉通知，「详情」才是看原因', () => {
    render(<ThemeProvider><ToastStack /></ThemeProvider>)

    const details = screen.getByRole('button', { name: '查看详情' })
    const close = screen.getByRole('button', { name: '关闭' })
    expect(details).not.toBe(close)

    fireEvent.click(close)
    expect(useTaskStore.getState().notices).toHaveLength(0)
    // 关闭不等于"打开详情"
    expect(useTaskStore.getState().drawerOpen).toBe(false)
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
  })

  it('非失败通知同样只有 × 一个关闭入口，不出现「详情」', () => {
    useTaskStore.setState({
      notices: [{ ...failedNotice, id: 'task-2', status: 'succeeded', errorCode: undefined, errorMessage: undefined }],
      drawerOpen: false,
      activeId: null,
    })
    render(<ThemeProvider><ToastStack /></ThemeProvider>)

    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
  })

  it('窄屏顶栏换成两行时，通知落到顶栏下沿，不压第二行的「运行全部」', () => {
    const bar = document.createElement('div')
    bar.className = 'tb-bar'
    Object.defineProperty(bar, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        top: 0, bottom: 96, height: 96, left: 0, right: 1280, width: 1280, x: 0, y: 0,
        toJSON: () => ({}),
      }),
    })
    document.body.appendChild(bar)

    const { container } = render(<ThemeProvider><ToastStack /></ThemeProvider>)
    const stack = container.firstElementChild as HTMLElement
    // 顶栏下沿 96 + 8 间距：写死 top:60 会正好压住第二行的运行组
    expect(stack.style.top).toBe('104px')

    bar.remove()
  })
})
