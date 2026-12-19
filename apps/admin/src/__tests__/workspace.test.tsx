import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '../api'
import Workspace from '../pages/Workspace'

const noop = () => {}

/**
 * 工作台的降级路径：汇总接口（/api/admin/dashboard/summary）还没上线时，
 * 页面必须靠旧的 /api/admin/overview 继续可用，并明确告诉运营「看到的是基础数据」。
 * L1–L4 的正常形态在 dashboard.test.tsx 里覆盖。
 */

const OVERVIEW = {
  updated_at: '2026-11-29T12:00:00+08:00',
  todo: {
    pending_recharges: 2,
    low_balance_users: 1,
    disabled_models: 1,
    disabled_providers: 1,
  },
  health: {
    today_tasks: 10,
    tasks_delta: 0.2,
    today_failed: 4,
    fail_rate: 0.4,
    top_failures: [{ model_id: 'm-1', display_name: 'M1', failed: 4, total: 10 }],
    last_error: 'timeout',
  },
  money: {
    today_credits: 100,
    today_cny: 1,
    credits_delta: null,
    week_recharged_cny: 0,
  },
  users: { total: 8, active_7d: 3 },
  issues: {
    keys_all_cooling: [],
    failing_models: [
      { model_id: 'volcengine/seedream-4', model_uid: 'muid-1', display_name: 'Seedream 4', failed: 12, total: 20 },
    ],
    stale_recharges: [],
    providers_without_models: [],
    providers_without_keys: [],
    cooldown_seconds: 90,
  },
}

const api = vi.hoisted(() => ({
  getDashboardSummary: vi.fn(),
  dismissDashboardTodo: vi.fn(),
  fetchDismissedTodos: vi.fn(),
  getOverviewData: vi.fn(),
  getTrends: vi.fn(),
  setModelEnabled: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  window.history.replaceState(null, '', '#/')
  // 后端汇总接口尚未上线：明确 404
  api.getDashboardSummary.mockRejectedValue(new ApiError('not_found', '请求失败（404）', 404))
  api.getOverviewData.mockImplementation(async () => clone(OVERVIEW))
  api.getTrends.mockResolvedValue({
    hours: 24,
    points: [{ ts: '2026-11-29T11:00:00+08:00', tasks: 4, failed: 1 }],
  })
  api.fetchDismissedTodos.mockResolvedValue({ ttl_days: 7, dismissed: [] })
  api.setModelEnabled.mockResolvedValue(undefined)
})

afterEach(() => {
  window.history.replaceState(null, '', '#/')
})

describe('工作台降级路径（汇总接口 404）', () => {
  it('先出骨架屏与「正在读取运营数据…」，不是空白', () => {
    api.getDashboardSummary.mockReturnValue(new Promise(() => {}))
    render(<Workspace onNavigate={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent('正在读取运营数据…')
  })

  it('降级后明确说明只有基础数据，并保留旧待办', async () => {
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('汇总接口暂不可用，显示基础数据')).toBeInTheDocument()
    expect(screen.getByText('2 笔充值工单待核对')).toBeInTheDocument()
    expect(screen.getByText('1 个供应商被停用')).toBeInTheDocument()
    expect(screen.getByText('1 个模型被停用')).toBeInTheDocument()
    expect(screen.getByText('1 位用户付费余额不足 50')).toBeInTheDocument()
    // 旧待办没有稳定 key，不能给「忽略」按钮（忽略是类别级、7 天生效）
    expect(screen.queryByRole('button', { name: /忽略/ })).toBeNull()
  })

  it('基础指标照样渲染，今日充值拿不到就写「—」而不是编 0', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByText('汇总接口暂不可用，显示基础数据')

    // 数值 / 单位 / 环比前缀都是分开的节点，按卡片 textContent 断言
    expect(screen.getByTestId('kpi-tasks')).toHaveTextContent('今日任务数')
    expect(screen.getByTestId('kpi-tasks')).toHaveTextContent('10')
    expect(screen.getByTestId('kpi-tasks')).toHaveTextContent('对比昨日 +20.0%') // tasks_delta 0.2
    expect(screen.getByTestId('kpi-success_rate')).toHaveTextContent('60.0') // 1 - fail_rate 0.4
    expect(screen.getByTestId('kpi-spend')).toHaveTextContent('100')
    expect(screen.getByTestId('kpi-spend')).toHaveTextContent('积分')
    expect(screen.getByText('今日充值')).toBeInTheDocument()
    expect(screen.getByText('近 7 天 ¥0（今日需汇总接口）')).toBeInTheDocument()
  })

  it('没有待办时给出检查范围', async () => {
    api.getOverviewData.mockResolvedValue({
      ...clone(OVERVIEW),
      todo: { pending_recharges: 0, low_balance_users: 0, disabled_models: 0, disabled_providers: 0 },
      issues: {
        keys_all_cooling: [],
        failing_models: [],
        stale_recharges: [],
        providers_without_models: [],
        providers_without_keys: [],
        cooldown_seconds: 90,
      },
    })
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('当前没有需要处理的事项')).toBeInTheDocument()
    expect(screen.getByText('刚刚检查过：余额、供应商、模型、工单、任务健康')).toBeInTheDocument()
  })

  it('停用失败模型按 model_uid 提交（不是 model_id，A19）', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByText('失败集中的模型')

    fireEvent.click(screen.getByRole('button', { name: /停\s*用/ }))
    fireEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }))

    await waitFor(() => expect(api.setModelEnabled).toHaveBeenCalledWith('muid-1', false))
  })
})
