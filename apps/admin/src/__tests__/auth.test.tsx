import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import App from '../App'

const api = vi.hoisted(() => ({
  consoleTasks: vi.fn(),
  adminTasks: vi.fn(),
  adminTaskSummary: vi.fn(),
  getDashboardSummary: vi.fn(),
  getOverviewData: vi.fn(),
  getTrends: vi.fn(),
  fetchDismissedTodos: vi.fn(),
  getModels: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  // 桌面宽度：侧栏默认展开，菜单文字可见
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  localStorage.clear()
  sessionStorage.clear()
  window.location.hash = '#/'
  api.consoleTasks.mockResolvedValue({ items: [], total: 0, page: 1, size: 20 })
  // 任务日志页现在打新端点（/api/admin/tasks）；旧端点只在降级时用
  api.adminTasks.mockResolvedValue({ items: [], total: 0, next_cursor: null, total_capped: false })
  api.adminTaskSummary.mockResolvedValue({
    status_counts: {},
    model_counts: [],
    error_top: [],
    latency: { p50_ms: null, p95_ms: null, sample: 0 },
  })
  api.getDashboardSummary.mockResolvedValue(null)
  api.getTrends.mockResolvedValue(null)
  api.fetchDismissedTodos.mockResolvedValue({ ttl_days: 7, dismissed: [] })
  api.getModels.mockResolvedValue([])
})

describe('登录与权限', () => {
  it('没有 token 时只给登录页', () => {
    render(<App />)
    expect(screen.getByText('huabu 管理后台')).toBeInTheDocument()
    expect(screen.queryByText('工作台')).not.toBeInTheDocument()
  })

  it('operator 账号明确提示没有管理权限，而不是进去一片 403', () => {
    localStorage.setItem('huabu_admin_token', 't')
    localStorage.setItem('huabu_admin_role', 'operator')
    render(<App />)
    expect(screen.getByText('当前账号没有管理权限')).toBeInTheDocument()
    expect(screen.queryByText('工作台')).not.toBeInTheDocument()
  })

  it('admin 账号进入分组侧栏', async () => {
    localStorage.setItem('huabu_admin_token', 't')
    localStorage.setItem('huabu_admin_role', 'admin')
    api.getOverviewData.mockResolvedValue(null)
    render(<App />)
    // 页面主体先渲染出来，再确认侧栏分组入口在。
    // 拿不到数据时页面只该说"正在读取"，不能先摆出"没有待办/生成正常"的结论。
    expect(await screen.findByText('正在读取运营数据…')).toBeInTheDocument()
    expect(screen.queryByText('当前没有待办')).toBeNull()
    expect(screen.getByText('任务日志')).toBeInTheDocument()
    expect(screen.getByText('Agent 操作记录')).toBeInTheDocument()
    await waitFor(() => expect(api.fetchDismissedTodos).toHaveBeenCalled())
  })

  it('hash 路由直达任务日志页（刷新/深链接可用）', async () => {
    localStorage.setItem('huabu_admin_token', 't')
    localStorage.setItem('huabu_admin_role', 'admin')
    window.location.hash = '#/tasks'
    render(<App />)
    // 深链接进来要真的落到任务日志页：窗口内没数据时给空窗口引导，不是白屏
    expect(await screen.findByTestId('tasks-empty-guide')).toBeInTheDocument()
    await waitFor(() => expect(api.adminTasks).toHaveBeenCalled())
  })

  it('改版前的老会话（只有 token）探测通过后进入后台，不被误挡住', async () => {
    localStorage.setItem('huabu_admin_token', 't')
    api.getOverviewData.mockResolvedValue(null)
    render(<App />)
    expect(await screen.findByText('正在读取运营数据…')).toBeInTheDocument()
    expect(localStorage.getItem('huabu_admin_role')).toBe('admin')
    await waitFor(() => expect(api.fetchDismissedTodos).toHaveBeenCalled())
  })

  it('老会话探测被 403 时按无权限处理', async () => {
    localStorage.setItem('huabu_admin_token', 't')
    const err = new Error('需要管理员权限') as Error & { status: number; code: string }
    err.status = 403
    err.code = 'forbidden'
    api.getOverviewData.mockRejectedValue(err)
    render(<App />)
    expect(await screen.findByText('当前账号没有管理权限')).toBeInTheDocument()
  })
})
