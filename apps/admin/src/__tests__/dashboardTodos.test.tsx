import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Workspace from '../pages/Workspace'

const noop = () => {}

const api = vi.hoisted(() => ({
  getDashboardSummary: vi.fn(),
  fetchDismissedTodos: vi.fn(),
  restoreDashboardTodo: vi.fn(),
  dismissDashboardTodo: vi.fn(),
  getOverviewData: vi.fn(),
  getTrends: vi.fn(),
  setModelEnabled: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const DAY = 86_400_000
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString()

const TODO = {
  key: 'todo:low_balance',
  kind: 'low_balance',
  severity: 'medium' as const,
  title: '3 位用户余额不足 50',
  impact: '他们会在第 4 次生成被拦',
  since: null,
  action: { label: '去处理', href: '#/users' },
}

const SUMMARY = {
  window: {
    kind: '1d',
    date_from: '2026-11-29T15:00:00Z',
    date_to: '2026-11-30T15:00:00Z',
    timezone: 'Asia/Shanghai',
    updated_at: '2026-11-30T15:00:00Z',
    fallback_from: null,
    granularity: 'hour',
    buckets: 24,
  },
  kpis: {
    tasks: { value: 12, prev: 10, delta_pct: 20, series: [] },
    success_rate: { value: 0.9, prev: 0.8, delta_pct: 0.1, p50_ms: 1000, p95_ms: 2000, series: [] },
    spend: {
      value_credits: -5,
      value_cny: -0.05,
      prev: 0,
      delta_pct: null,
      cost_cny: null,
      cost_configured: false,
      cny_rate: 0.01,
      series: [],
    },
    recharge: { value_cny: 100, prev: 0, delta_pct: null, series: [] },
  },
  series: { points: [], previous: [] },
  funnel: [],
  todo: [TODO],
  top_models: [],
  top_providers: [],
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  window.history.replaceState(null, '', '#/')
  api.getDashboardSummary.mockImplementation(async () => clone(SUMMARY))
  api.fetchDismissedTodos.mockImplementation(async () => ({ ttl_days: 7, dismissed: [] }))
  api.restoreDashboardTodo.mockImplementation(async (key: string) => ({ ok: true, key, restored: true }))
})

async function renderWorkspace() {
  render(<Workspace onNavigate={noop} />)
  await screen.findByTestId('todo-row')
}

describe('工作台「已忽略」面板（审计 1-1 / 1-2）', () => {
  it('没有忽略记录时不出这颗按钮', async () => {
    await renderWorkspace()
    expect(screen.queryByTestId('todo-dismissed-toggle')).toBeNull()
  })

  it('有忽略记录时显示条数，展开后列出条目与恢复入口', async () => {
    api.fetchDismissedTodos.mockImplementation(async () => ({
      ttl_days: 7,
      dismissed: [{ key: TODO.key, until: inDays(5), by: 'admin', expired: false }],
    }))
    render(<Workspace onNavigate={noop} />)

    const toggle = await screen.findByTestId('todo-dismissed-toggle')
    expect(toggle).toHaveTextContent('已忽略 1 条')
    // 被忽略的那条不该同时出现在待办队列里
    expect(screen.queryByTestId('todo-row')).toBeNull()

    fireEvent.click(toggle)
    const rows = await screen.findAllByTestId('todo-dismissed-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent('3 位用户余额不足 50')
    expect(rows[0]).toHaveTextContent('天后重新提醒')
    expect(screen.getByTestId('todo-dismissed-row').querySelector('[data-kind="restore"]')).not.toBeNull()
  })

  it('点恢复会真的调后端，并把这条从已忽略里去掉', async () => {
    api.fetchDismissedTodos.mockImplementation(async () => ({
      ttl_days: 7,
      dismissed: [{ key: TODO.key, until: inDays(5), by: 'admin', expired: false }],
    }))
    render(<Workspace onNavigate={noop} />)

    fireEvent.click(await screen.findByTestId('todo-dismissed-toggle'))
    fireEvent.click(await screen.findByRole('button', { name: /恢复：3 位用户余额不足 50/ }))

    await waitFor(() => expect(api.restoreDashboardTodo).toHaveBeenCalledWith(TODO.key))
    // 恢复后重新拉一次汇总：待办要立刻回到队列里
    await waitFor(() => expect(api.fetchDismissedTodos.mock.calls.length).toBeGreaterThan(1))
  })

  it('过期条目不装成还在生效', async () => {
    api.fetchDismissedTodos.mockImplementation(async () => ({
      ttl_days: 7,
      dismissed: [{ key: TODO.key, until: inDays(-1), by: 'admin', expired: true }],
    }))
    render(<Workspace onNavigate={noop} />)

    fireEvent.click(await screen.findByTestId('todo-dismissed-toggle'))
    const row = await screen.findByTestId('todo-dismissed-row')
    expect(row).toHaveTextContent('已过期')
    expect(row).not.toHaveTextContent('天后重新提醒')
  })

  it('已忽略清单拿不到时不影响主数据展示（次要信息降级）', async () => {
    api.fetchDismissedTodos.mockImplementation(async () => {
      throw new Error('404')
    })
    await renderWorkspace()
    expect(screen.queryByTestId('todo-dismissed-toggle')).toBeNull()
    expect(screen.getByTestId('todo-row')).toBeInTheDocument()
  })
})

describe('已忽略条目的中文名（不露出原始 key）', () => {
  it('被忽略的类别不在当前待办里时，用类别中文名兜底', async () => {
    api.fetchDismissedTodos.mockImplementation(async () => ({
      ttl_days: 7,
      dismissed: [{ key: 'stuck_tasks', until: inDays(3), by: 'admin', expired: false }],
    }))
    render(<Workspace onNavigate={noop} />)

    fireEvent.click(await screen.findByTestId('todo-dismissed-toggle'))
    const row = await screen.findByTestId('todo-dismissed-row')
    expect(row).toHaveTextContent('任务卡在运行态')
    expect(row).not.toHaveTextContent('stuck_tasks')
  })

  it('点忽略后立刻出现在已忽略面板里（不等 30 秒轮询）', async () => {
    api.dismissDashboardTodo.mockImplementation(async (key: string) => ({
      ok: true,
      key,
      until: inDays(7),
      ttl_days: 7,
    }))
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('todo-row')

    fireEvent.click(screen.getAllByRole('button', { name: /^忽略：/ })[0])

    const toggle = await screen.findByTestId('todo-dismissed-toggle')
    expect(toggle).toHaveTextContent('已忽略 1 条')
    fireEvent.click(toggle)
    const row = await screen.findByTestId('todo-dismissed-row')
    expect(row).toHaveTextContent('天后重新提醒')
  })
})

describe('金额图不编汇率（审计 4-6）', () => {
  const withSeries = (cnyRate: number | undefined) => {
    const summary = clone(SUMMARY) as Record<string, unknown>
    const kpis = summary.kpis as Record<string, Record<string, unknown>>
    // 序列是纯数字数组（numSeries 对每项做 num()），不是 {ts, value}
    kpis.spend.series = [-105]
    kpis.recharge.series = [301]
    if (cnyRate === undefined) delete kpis.spend.cny_rate
    else kpis.spend.cny_rate = cnyRate
    return summary
  }

  it('服务端没给 cny_rate 时，消耗不折算成金额并写明原因', async () => {
    api.getDashboardSummary.mockImplementation(async () => withSeries(undefined))
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByTestId('money-no-rate')).toHaveTextContent('未配置积分汇率')
    // 不能再画出「消耗 ¥x.xx」这种看起来真实的金额
    expect(screen.queryByText(/消耗 ¥/)).toBeNull()
  })

  it('给了汇率才显示折算口径', async () => {
    api.getDashboardSummary.mockImplementation(async () => withSeries(0.01))
    render(<Workspace onNavigate={noop} />)

    await screen.findByText(/消耗 ¥/)
    expect(screen.queryByTestId('money-no-rate')).toBeNull()
    expect(screen.getByText(/1\.00 分\/积分折算/)).toBeInTheDocument()
  })
})
