import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_THEME } from '../../../../packages/shared/src/theme'
import { AdminThemeProvider } from '../AdminThemeProvider'
import App, { NAV } from '../App'
import { createAdminAntdTheme } from '../theme'

const api = vi.hoisted(() => ({
  getDashboardSummary: vi.fn(),
  getOverviewData: vi.fn(),
  getTrends: vi.fn(),
  fetchDismissedTodos: vi.fn(),
  getModels: vi.fn(),
  getProviders: vi.fn(),
  consoleTasks: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const OVERVIEW = {
  todo: { pending_recharges: 0, low_balance_users: 0, disabled_models: 0, disabled_providers: 0 },
  health: {
    today_tasks: 1,
    tasks_delta: null,
    today_failed: 0,
    fail_rate: 0,
    top_failures: [],
    last_error: null,
  },
  money: { today_credits: 100, today_cny: 1, credits_delta: null, week_recharged_cny: 0 },
  users: { total: 1, active_7d: 1 },
  issues: {
    keys_all_cooling: [],
    failing_models: [],
    stale_recharges: [],
    providers_without_models: [],
    providers_without_keys: [],
    cooldown_seconds: 90,
  },
}

function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
}

function loginAsAdmin() {
  localStorage.setItem('huabu_admin_token', 't')
  localStorage.setItem('huabu_admin_role', 'admin')
  localStorage.setItem('huabu_admin_account', 'root')
}

/**
 * jsdom 没有布局引擎，量不出 scrollWidth。
 * 这里守的是"能导致整页横向滚动的结构性原因"：flex 子项 min-width 未归零、
 * 表格没开内部滚动、操作列没钉在右侧。真实像素验收交给 Codex 的浏览器步骤。
 */
describe('布局：横向滚动只留在表格里', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    window.location.hash = '#/'
    api.getDashboardSummary.mockResolvedValue(null)
    api.getOverviewData.mockResolvedValue(OVERVIEW)
    api.getTrends.mockResolvedValue(null)
    api.fetchDismissedTodos.mockResolvedValue({ ttl_days: 7, dismissed: [] })
    api.getModels.mockResolvedValue([
      {
        uid: 'm1',
        id: 'agnes-image-2.5',
        provider: 'p1',
        provider_name: 'Agnes',
        display_name: 'Agnes 图片 2.5',
        kind: 'image',
        credit_rate: 15,
        supports_reference: true,
        enabled: true,
        cost_unit: 'per_image',
        is_free: false,
      },
    ])
    api.getProviders.mockResolvedValue([])
  })

  it('1280 宽：内容区 minWidth=0，表格内部横向滚动，操作列固定在右侧', async () => {
    setViewport(1280)
    loginAsAdmin()
    window.location.hash = '#/models'
    render(<App />)

    await screen.findByText('Agnes 图片 2.5')

    const content = screen.getByTestId('app-content')
    // React 对无单位 0 有时落到 '0'、有时是 '0px'，两者都表示已归零
    expect(content.style.minWidth).toMatch(/^0(px)?$/)

    const scroller = document.querySelector('.ant-table-content') as HTMLElement
    expect(scroller).not.toBeNull()
    expect(scroller.style.overflowX).toBe('auto')

    expect(document.querySelector('.ant-table-cell-fix-right')).not.toBeNull()
  })

  it('1280 宽：侧栏展开，菜单文字可见', async () => {
    setViewport(1280)
    loginAsAdmin()
    render(<App />)
    await screen.findByText('需要你处理')
    expect(screen.getByText('任务日志')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收起导航' })).toBeInTheDocument()
  })

  it('969 宽：侧栏默认收起，用页头按钮展开（不再有压住标题的浮动触发器）', async () => {
    setViewport(969)
    loginAsAdmin()
    render(<App />)

    // 标题区域先出现，且没有被折叠触发器覆盖的浮层按钮
    expect(await screen.findByText('需要你处理')).toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: '展开导航' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('.ant-layout-sider-collapsed')).not.toBeNull()
    // antd 默认触发器被关掉：页面上不应有 .ant-layout-sider-trigger
    expect(document.querySelector('.ant-layout-sider-trigger')).toBeNull()

    fireEvent.click(toggle)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute(
        'aria-expanded',
        'true',
      ),
    )
    // 展开后菜单文字可读，最后一项也在
    expect(await screen.findByText('公告与开关')).toBeInTheDocument()
  })

  it('侧栏自己可纵向滚动（矮视口下菜单不被裁掉）', async () => {
    setViewport(969)
    loginAsAdmin()
    render(<App />)
    await screen.findByText('需要你处理')
    fireEvent.click(screen.getByRole('button', { name: '展开导航' }))
    const sider = document.querySelector('.ant-layout-sider') as HTMLElement
    expect(sider.style.overflowY).toBe('auto')
    expect(sider.style.height).toBe('100%')
  })

  it('侧栏 7 组完整覆盖 20 个入口，且发件邮箱归入「系统与客户端」', () => {
    expect(NAV.map((g) => g.group)).toEqual([
      '运营总览',
      '通道与计费',
      '用户与账务',
      '监控与排错',
      '内容与沟通',
      '智能运维',
      '系统与客户端',
    ])
    const total = NAV.reduce((sum, g) => sum + g.items.length, 0)
    expect(total).toBe(20)
    const sysGroup = NAV.find((g) => g.group === '系统与客户端')
    expect(sysGroup?.items.map((i) => i.label)).toEqual(['发件邮箱', '公告与开关'])
  })

  it('侧栏快捷搜索按菜单名与说明过滤，并隐藏无匹配分组', async () => {
    setViewport(1280)
    loginAsAdmin()
    render(<App />)
    await screen.findByText('需要你处理')

    const search = screen.getByRole('textbox', { name: '搜索菜单' })
    fireEvent.change(search, { target: { value: '案例审核' } })

    expect(screen.getByText('案例审核')).toBeInTheDocument()
    expect(screen.getByText('内容与沟通')).toBeInTheDocument()
    expect(screen.queryByText('任务日志')).toBeNull()
    expect(screen.queryByText('通道与计费')).toBeNull()
    expect(screen.queryByText('系统与客户端')).toBeNull()

    // 支持按 hint 关键字匹配
    fireEvent.change(search, { target: { value: '验证码发件' } })
    expect(screen.getByText('发件邮箱')).toBeInTheDocument()
    expect(screen.getByText('系统与客户端')).toBeInTheDocument()
    expect(screen.queryByText('案例审核')).toBeNull()

    // 无匹配时展示空提示，Escape 清空恢复全部菜单
    fireEvent.change(search, { target: { value: '不存在的页面xyz' } })
    expect(screen.getByText('没有匹配的菜单项')).toBeInTheDocument()
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(screen.getByText('任务日志')).toBeInTheDocument()
    expect(screen.getByText('案例审核')).toBeInTheDocument()
  })

  it('顶栏显示紧凑面包屑（分组 / 当前页），且账号标识为中性胶囊而非青色 Tag', async () => {
    setViewport(1280)
    loginAsAdmin()
    window.location.hash = '#/models'
    render(<App />)
    await screen.findByText('Agnes 图片 2.5')

    const breadcrumb = screen.getByRole('navigation', { name: '当前位置' })
    expect(breadcrumb).toHaveTextContent('通道与计费')
    expect(breadcrumb).toHaveTextContent('模型 / 定价')
    // 顶栏不再重复渲染 h1，避免与页内 PageHeader 双重标题
    const header = document.querySelector('.ant-layout-header') as HTMLElement
    expect(header.querySelector('h1')).toBeNull()

    // 账号标识不占用品牌青 Tag
    const badge = screen.getByTestId('admin-account-badge')
    expect(badge).toHaveTextContent('root')
    expect(badge).toHaveClass('admin-account-pill')
    expect(badge).not.toHaveClass('ant-tag-cyan')
    expect(header.querySelector('.ant-tag-cyan')).toBeNull()
  })

  it('链接与信息提示条复用品牌青/石墨表面，且两字中文按钮不插入空格', () => {
    const config = createAdminAntdTheme(DEFAULT_THEME)
    expect(config.token).toMatchObject({
      colorInfo: DEFAULT_THEME.colors.primary,
      colorLink: DEFAULT_THEME.colors.primary,
      colorLinkHover: DEFAULT_THEME.colors.primaryHover,
      colorLinkActive: DEFAULT_THEME.colors.primary,
    })
    expect(config.components?.Button).toMatchObject({
      colorLink: DEFAULT_THEME.colors.primary,
      colorLinkHover: DEFAULT_THEME.colors.primaryHover,
    })
    expect(config.components?.Alert).toMatchObject({
      colorInfoBg: DEFAULT_THEME.colors.controlsBg,
      colorInfoBorder: DEFAULT_THEME.colors.border.l2,
    })

    // 未登录态渲染登录页：两字中文按钮应保持「登录」而非「登 录」
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }),
    )
    try {
      render(
        <AdminThemeProvider>
          <App />
        </AdminThemeProvider>,
      )
      const submitBtn = screen.getByRole('button', { name: '登录' })
      expect(submitBtn.textContent).toBe('登录')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
