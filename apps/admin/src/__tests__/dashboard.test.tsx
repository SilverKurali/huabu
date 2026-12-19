import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '../api'
import type { DashboardSummary } from '../api'
import Workspace from '../pages/Workspace'

const noop = () => {}

/* ------------------------------------------------------------------ 夹具 */

const BASE = Date.UTC(2026, 10, 28, 15, 0, 0) // 固定起点，桶标签稳定
const hourTs = (i: number) => new Date(BASE + i * 3600_000).toISOString()

const points = Array.from({ length: 24 }, (_, i) => ({
  ts: hourTs(i),
  success: i, // 0..23，合计 276
  failed: 2, // 合计 48
  cancelled: 1, // 合计 24
}))

const previous = Array.from({ length: 24 }, (_, i) => ({
  ts: hourTs(i),
  success: 5,
  failed: 1,
  cancelled: 0,
}))

const SUMMARY: DashboardSummary = {
  window: {
    kind: '1d' as const,
    date_from: '2026-11-28T23:00:00+08:00',
    date_to: '2026-11-29T22:40:11+08:00',
    timezone: 'Asia/Shanghai',
    updated_at: '2026-11-29T22:40:11+08:00',
    fallback_from: null as string | null,
    granularity: 'hour' as const,
    buckets: 24,
  },
  updated_at: '2026-11-29T22:40:11+08:00',
  kpis: {
    tasks: { value: 128, prev: 146, delta_pct: -12.33, series: points.map((p) => p.success) },
    success_rate: {
      value: 0.9731,
      prev: 0.95,
      delta_pct: 2.43,
      p50_ms: 4200,
      p95_ms: 18250,
      series: points.map(() => 0.97),
    },
    spend: {
      value_credits: 12345,
      value_cny: 123.45,
      prev: 11400,
      delta_pct: 8.29,
      series: points.map(() => 12),
      cost_cny: null,
      cost_configured: false,
      cny_rate: 0.01,
    },
    recharge: {
      value_cny: 300,
      value_credits: 30000,
      prev: 0,
      delta_pct: null, // 上一期无基数：必须显示「—」
      series: points.map(() => 0),
    },
  },
  series: {
    granularity: 'hour' as const,
    points,
    previous,
    hourly: points,
    yesterday_hourly: previous,
    daily: null,
    previous_daily: null,
  },
  funnel: [
    { stage: 'submitted', label: '提交任务', count: 96 },
    { stage: 'queued', label: '已被 worker 领取', count: 90 },
    { stage: 'succeeded', label: '生成成功', count: 84 },
    { stage: 'paid', label: '付费实扣任务', count: 30 },
  ],
  todo: [
    {
      key: 'low_balance',
      kind: 'low_balance',
      severity: 'low' as const,
      title: '2 位用户付费余额不足',
      impact: '付费通道即将用完',
      since: null,
      action: { label: '查看用户', href: '#/users' },
    },
    {
      key: 'pending_recharge',
      kind: 'pending_recharge',
      severity: 'high' as const,
      title: '3 笔充值工单待核对',
      impact: '3 位用户等待到账',
      since: new Date(Date.now() - 3 * 3600_000).toISOString(),
      action: { label: '去核对', href: '#/recharges' },
    },
    {
      key: 'disabled_model',
      kind: 'disabled_model',
      severity: 'medium' as const,
      title: '1 个模型被停用',
      impact: '对应节点在客户端不显示',
      since: null,
      action: { label: '去模型页', href: '#/models' },
    },
  ],
  top_models: [
    {
      model_id: 'seedream-4',
      provider: 'volcengine',
      tasks: 100,
      succeeded: 88,
      failed: 12,
      fail_rate: 0.12, // > 10% → 红标
      p95_ms: 40100,
      spend_credits: 5000,
    },
    {
      model_id: 'agnes-image-2.5',
      provider: 'agnes',
      tasks: 50,
      succeeded: 49,
      failed: 1,
      fail_rate: 0.02,
      p95_ms: 8000,
      spend_credits: 900,
    },
  ],
  top_providers: [
    {
      provider: 'volcengine',
      tasks: 200,
      succeeded: 196,
      failed: 4,
      fail_rate: 0.02,
      p95_ms: 30000,
      spend_credits: 9000,
    },
  ],
}

const OVERVIEW = {
  todo: { pending_recharges: 2, low_balance_users: 1, disabled_models: 0, disabled_providers: 0 },
  health: {
    today_tasks: 10,
    tasks_delta: 0.2,
    today_failed: 4,
    fail_rate: 0.4,
    top_failures: [],
    last_error: null,
  },
  money: { today_credits: 120, today_cny: 1.2, credits_delta: null, week_recharged_cny: 300 },
  users: { total: 8, active_7d: 3 },
  issues: {
    keys_all_cooling: [],
    failing_models: [],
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

/** 深拷贝夹具：用例之间不共享引用，改一个不影响下一个 */
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  window.history.replaceState(null, '', '#/')
  api.getDashboardSummary.mockImplementation(async () => clone(SUMMARY))
  api.getOverviewData.mockImplementation(async () => clone(OVERVIEW))
  api.getTrends.mockResolvedValue({ hours: 24, points: [] })
  api.dismissDashboardTodo.mockResolvedValue({
    ok: true,
    key: 'pending_recharge',
    until: '2026-12-06T22:40:11+08:00',
    ttl_days: 7,
  })
  api.fetchDismissedTodos.mockResolvedValue({ ttl_days: 7, dismissed: [] })
  api.setModelEnabled.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  window.history.replaceState(null, '', '#/')
})

/* ------------------------------------------------------------------ L1 */

describe('L1 决策条', () => {
  it('四张卡渲染真实数值，delta_pct 为 null 时显示「—」而不是编一个百分比', async () => {
    render(<Workspace onNavigate={noop} />)

    await screen.findByTestId('kpi-tasks')
    // 数值与单位分两段渲染：数值 28px、单位 16px，所以 textContent 里没有空格
    const tasks = screen.getByTestId('kpi-tasks')
    expect(tasks).toHaveTextContent('今日任务数')
    expect(tasks).toHaveTextContent('128')
    expect(tasks).toHaveTextContent('次')
    // 任务数：-12.33% → -12.3%
    // 环比拆成「前缀 + 数值」两段渲染（窄卡里先压缩前缀），所以按卡片 textContent 断言
    expect(tasks).toHaveTextContent('对比昨日 -12.3%')

    // 成功率：0.9731 → 97.3%，副行是 P50/P95（毫秒换算）
    const rate = screen.getByTestId('kpi-success_rate')
    expect(rate).toHaveTextContent('97.3')
    expect(rate).toHaveTextContent('%')
    expect(screen.getByText('P50 4.2 s · P95 18.3 s')).toBeInTheDocument()

    // 消耗：积分 + 折算 ¥；cost_configured=false 就写清「毛利无法计算」，不编毛利
    const spend = screen.getByTestId('kpi-spend')
    expect(spend).toHaveTextContent('12,345')
    expect(spend).toHaveTextContent('积分')
    // 副行只放短文案（卡片可用宽度 ~245px），完整解释在 title
    expect(spend).toHaveTextContent('≈¥123.45 · 毛利无法计算')
    expect(spend.querySelector('.dash-card__meta')?.getAttribute('title')).toContain('毛利无法计算')

    // 充值：delta_pct=null → 「—」
    expect(screen.getByText('¥300')).toBeInTheDocument()
    expect(screen.getByTestId('kpi-recharge')).toHaveTextContent('对比昨日 —')
    expect(screen.queryByText(/对比昨日 \+1?0?0\.0%/)).toBeNull()
  })

  it('退款大于消耗时按「净消耗」显示负数，并说清是退回造成', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.kpis.spend.value_credits = -105
      s.kpis.spend.value_cny = -1.05
      s.kpis.spend.prev = 32
      s.kpis.spend.delta_pct = -428.1
      return s
    })
    render(<Workspace onNavigate={noop} />)

    const spend = await screen.findByTestId('kpi-spend')
    expect(spend).toHaveTextContent('今日净消耗')
    expect(spend).toHaveTextContent('-105')
    expect(spend).toHaveTextContent('退回>消耗')
    expect(spend).not.toHaveTextContent('今日消耗')
  })

  it('小基数（上一期 < 5）不给百分比，只说绝对值变化', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.kpis.tasks.value = 3
      s.kpis.tasks.prev = 1
      s.kpis.tasks.delta_pct = 200
      return s
    })
    render(<Workspace onNavigate={noop} />)

    const tasks = await screen.findByTestId('kpi-tasks')
    expect(tasks).toHaveTextContent('比昨日 +2 次')
    expect(tasks).not.toHaveTextContent('200.0%')
  })

  it('四张卡都能点，各自跳到对应页面（成功率带 only_problem=1）', async () => {
    const onNavigate = vi.fn()
    render(<Workspace onNavigate={onNavigate} />)
    await screen.findByTestId('kpi-success_rate')

    fireEvent.click(screen.getByRole('button', { name: /今日任务数/ }))
    fireEvent.click(screen.getByRole('button', { name: /成功率/ }))
    fireEvent.click(screen.getByRole('button', { name: /今日消耗/ }))
    fireEvent.click(screen.getByRole('button', { name: /今日充值/ }))

    expect(onNavigate.mock.calls.map((c) => c[0])).toEqual([
      'tasks',
      'tasks?only_problem=1',
      'ledger',
      'recharges',
    ])
  })
})

/* ------------------------------------------------------------------ L2 */

describe('L2 待办队列', () => {
  it('按 severity 排序（high → medium → low），并显示影响与已持续时长', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByText('3 笔充值工单待核对')

    const rows = screen.getAllByTestId('todo-row')
    expect(rows.map((r) => r.getAttribute('data-severity'))).toEqual(['high', 'medium', 'low'])
    expect(rows[0]).toHaveTextContent('3 笔充值工单待核对')
    expect(rows[0]).toHaveTextContent('3 位用户等待到账')
    expect(rows[0]).toHaveTextContent('已持续 3 小时')
  })

  it('「忽略」调 dismiss 接口，成功后本地移除该条', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByText('3 笔充值工单待核对')

    fireEvent.click(screen.getByRole('button', { name: /忽略：3 笔充值工单待核对/ }))

    await waitFor(() => expect(api.dismissDashboardTodo).toHaveBeenCalledWith('pending_recharge'))
    await waitFor(() => expect(screen.queryByText('3 笔充值工单待核对')).toBeNull())
    // 其余待办还在，不能整块清空
    expect(screen.getByText('1 个模型被停用')).toBeInTheDocument()
  })

  it('没有待办时给出检查范围，而不是一句「一切正常」', async () => {
    api.getDashboardSummary.mockImplementation(async () => ({ ...clone(SUMMARY), todo: [] }))
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('当前没有需要处理的事项')).toBeInTheDocument()
    expect(screen.getByText('刚刚检查过：余额、供应商、模型、工单、任务健康')).toBeInTheDocument()
    expect(screen.queryByText(/一切正常/)).toBeNull()
  })
})

/* ------------------------------------------------------------------ L3 */

describe('L3 图表', () => {
  it('趋势图每个数据点一根堆叠柱，成功+失败+取消 = 该点任务数', async () => {
    const { container } = render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    const bars = screen.getAllByTestId('trend-bar')
    expect(bars).toHaveLength(24)
    expect(bars[0].querySelectorAll('rect')).toHaveLength(3)

    const sum = bars.reduce(
      (acc, bar) =>
        acc +
        Number(bar.getAttribute('data-success')) +
        Number(bar.getAttribute('data-failed')) +
        Number(bar.getAttribute('data-cancelled')),
      0,
    )
    expect(sum).toBe(276 + 48 + 24)
    // 第 5 个点：success=4 failed=2 cancelled=1 → 7
    expect(
      Number(bars[4].getAttribute('data-success')) +
        Number(bars[4].getAttribute('data-failed')) +
        Number(bars[4].getAttribute('data-cancelled')),
    ).toBe(7)

    const svg = container.querySelector('svg[aria-label*="任务趋势"]')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 960 220')
    expect(svg?.querySelector('title')?.textContent).toContain('堆叠柱')
  })

  it('昨日序列存在才画虚线；没有就不画（也不写成 0）', async () => {
    const { unmount } = render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')
    expect(screen.getByTestId('trend-previous')).toBeInTheDocument()
    expect(screen.getByText('昨日同期（虚线）')).toBeInTheDocument()
    unmount()

    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.series!.previous = []
      s.series!.yesterday_hourly = []
      return s
    })
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')
    expect(screen.queryByTestId('trend-previous')).toBeNull()
    expect(screen.queryByText('昨日同期（虚线）')).toBeNull()
  })

  it('消耗与充值两条序列都画出来，并给出单位', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    expect(screen.getByTestId('money-spend')).toBeInTheDocument()
    expect(screen.getByTestId('money-recharge')).toBeInTheDocument()
    // 「单位」同时出现在图标题与图例里，用 getAllByText 断言至少一处
    expect(screen.getAllByText(/单位：人民币元/).length).toBeGreaterThan(0)
  })

  it('窗口里只有少数桶有数据时，图例点明「只有 N 段有数据」，不让人把空白读成掉到 0', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      // 24 个桶里只有 2 个有消耗，其余全 0（真实库里就是这样：某几天有任务，其余空白）
      s.kpis.spend.series = points.map((_, i) => (i === 3 || i === 7 ? 12 : 0))
      return s
    })
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    const note = screen.getByTestId('money-span-note')
    expect(note.textContent).toBe('窗口内只有 2 个小时段有数据，其余为 0')
  })

  it('每个桶都有数据时不显示「只有 N 段」的提示（不制造噪音）', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    expect(screen.queryByTestId('money-span-note')).toBeNull()
  })

  it('排行表：失败率 > 10% 的行带红标', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByText('seedream-4')

    const models = screen.getByTestId('rank-models')
    const rows = Array.from(models.querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(2)
    expect(rows[0].getAttribute('data-risk')).toBe('high')
    expect(rows[0]).toHaveTextContent('12.0%')
    // 红标是行级（红字 + 首列内嵌红条 + title），不在 72px 的失败率列里塞徽标免得溢出
    expect(rows[0].querySelector('[data-testid="rank-failrate"]')?.getAttribute('title')).toContain('高于 10% 阈值')
    expect(rows[1].querySelector('[data-testid="rank-failrate"]')?.getAttribute('title')).toBeNull()
    expect(rows[1].getAttribute('data-risk')).toBe('ok')

    expect(screen.getByTestId('rank-providers')).toBeInTheDocument()
  })
})

/* ------------------------------------------------------------------ L4 */

describe('L4 漏斗', () => {
  it('四段顺序与每段相对上一段的流失率都对', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    const stages = screen.getAllByTestId('funnel-stage')
    expect(stages.map((s) => s.getAttribute('data-stage'))).toEqual([
      'submitted',
      'queued',
      'succeeded',
      'paid',
    ])
    expect(stages.map((s) => s.getAttribute('data-count'))).toEqual(['96', '90', '84', '30'])

    expect(screen.getByText('提交任务')).toBeInTheDocument()
    expect(screen.getByText('已被 worker 领取')).toBeInTheDocument()
    expect(screen.getByText('生成成功')).toBeInTheDocument()
    expect(screen.getByText('付费实扣任务')).toBeInTheDocument()

    // 第一段没有上一段 → 基线；(96-90)/96=6.25%→6.3，(90-84)/90=6.67%→6.7，(84-30)/84=64.29%→64.3
    // 每段都带「上一段 → 本段」的分子分母，0 条时不写「流失 100%」
    expect(screen.getByText('基线')).toBeInTheDocument()
    expect(screen.getByText('流失 6.3%（96→90）')).toBeInTheDocument()
    expect(screen.getByText('流失 6.7%（90→84）')).toBeInTheDocument()
    expect(screen.getByText('流失 64.3%（84→30）')).toBeInTheDocument()
  })
})

  it('某一段为 0 条时流失率写「—」，不算 100%', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.funnel = [
        { stage: 'submitted', label: '提交任务', count: 6 },
        { stage: 'queued', label: '已被 worker 领取', count: 5 },
        { stage: 'succeeded', label: '生成成功', count: 3 },
        { stage: 'paid', label: '付费实扣任务', count: 0 },
      ]
      return s
    })
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-tasks')

    expect(screen.getByText('流失 16.7%（6→5）')).toBeInTheDocument()
    expect(screen.getByText('流失 40.0%（5→3）')).toBeInTheDocument()
    expect(screen.getByText('—（3→0）')).toBeInTheDocument()
    expect(screen.queryByText(/流失 100.0%/)).toBeNull()
  })

  it('本段多于上一段（口径不同）不写「流失 -14.3%」，本段持平写「持平」', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.funnel = [
        { stage: 'submitted', label: '提交任务', count: 13 },
        { stage: 'queued', label: '已被 worker 领取', count: 7 },
        { stage: 'succeeded', label: '生成成功', count: 8 },
        { stage: 'paid', label: '付费实扣任务', count: 8 },
      ]
      return s
    })
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-tasks')

    expect(screen.getByText('流失 46.2%（13→7）')).toBeInTheDocument()
    // queued 是"领取过"、succeeded 是 status，本段可能更多：据实写「较上段 +」
    expect(screen.getByText('较上段 +14.3%（7→8）')).toBeInTheDocument()
    expect(screen.getByText('持平（8→8）')).toBeInTheDocument()
    expect(screen.queryByText(/流失 -/)).toBeNull()
  })

  it('窗口内没有到账充值时不写「已确认到账」', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.kpis!.recharge = { ...s.kpis!.recharge, value_cny: 0, prev: 0, delta_pct: null }
      return s
    })
    render(<Workspace onNavigate={noop} />)
    const card = await screen.findByTestId('kpi-recharge')
    expect(card).toHaveTextContent('本窗口没有到账充值')
    expect(card).not.toHaveTextContent('已确认到账')
  })

/* ------------------------------------------------------------ 降级 / 时窗 */

describe('优雅降级与时间窗', () => {
  it('汇总接口 404 时退回 overview，并明确说「汇总接口暂不可用，显示基础数据」', async () => {
    api.getDashboardSummary.mockRejectedValue(new ApiError('not_found', '请求失败（404）', 404))
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('汇总接口暂不可用，显示基础数据')).toBeInTheDocument()
    // 基础数据照样出来（来自 overview）
    expect(await screen.findByText('2 笔充值工单待核对')).toBeInTheDocument()
    // 拿不到的今日充值不编数字
    expect(screen.getByText('今日充值')).toBeInTheDocument()
    expect(screen.getByTestId('kpi-recharge')).toHaveTextContent('近 7 天 ¥300（今日需汇总接口）')
    // 漏斗 / 排行说明为什么空，而不是白屏
    expect(screen.getByText('漏斗需要汇总接口；当前只能看到基础指标。')).toBeInTheDocument()
  })

  it('window.fallback_from 有值时提示「近 24 小时无数据，已显示近 30 天」，卡片标题也跟着生效窗口走', async () => {
    api.getDashboardSummary.mockImplementation(async () => {
      const s = clone(SUMMARY)
      s.window.fallback_from = '1d'
      const daily = Array.from({ length: 30 }, (_, i) => ({
        ts: new Date(BASE - (29 - i) * 86400_000).toISOString(),
        success: 1,
        failed: 0,
        cancelled: 0,
      }))
      s.window.granularity = 'day'
      s.window.buckets = 30
      s.series!.granularity = 'day'
      s.series!.hourly = null
      s.series!.yesterday_hourly = null
      s.series!.daily = daily
      s.series!.previous_daily = []
      s.series!.points = daily
      s.series!.previous = []
      return s
    })
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('近 24 小时无数据，已显示近 30 天')).toBeInTheDocument()
    expect(api.getDashboardSummary).toHaveBeenCalledWith('1d')
    // 标题不能继续写「今日」：显示的是 30 天的数
    const tasks = screen.getByTestId('kpi-tasks')
    expect(tasks).toHaveTextContent('近 30 天任务数')
    expect(tasks).not.toHaveTextContent('今日任务数')
    // 30 天口径下昨日同期没有意义，不许画那条虚线
    expect(screen.queryByTestId('trend-previous')).toBeNull()
    expect(screen.getAllByTestId('trend-bar')).toHaveLength(30)
  })

  it('切换时间窗写进 URL query 与 localStorage，并按新窗口重新取数', async () => {
    render(<Workspace onNavigate={noop} />)
    await screen.findByTestId('kpi-success_rate')

    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))

    await waitFor(() => expect(api.getDashboardSummary).toHaveBeenLastCalledWith('7d'))
    expect(window.localStorage.getItem('huabu_admin_dashboard_window')).toBe('7d')
    expect(window.location.hash).toContain('window=7d')
  })

  it('URL 里带 ?window=7d 时按它初始化（分享链接能复现视图）', async () => {
    window.history.replaceState(null, '', '#/?window=7d')
    render(<Workspace onNavigate={noop} />)
    await waitFor(() => expect(api.getDashboardSummary).toHaveBeenCalledWith('7d'))
  })

  it('两个接口都失败时给错误态和「重试」', async () => {
    api.getDashboardSummary.mockRejectedValue(new ApiError('not_found', '404', 404))
    api.getOverviewData.mockRejectedValue(new ApiError('network', '无法连接服务器', 0))
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText('加载失败')).toBeInTheDocument()
    expect(screen.getByText('无法连接服务器')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument()
  })
})

/* ------------------------------------------------------------------ 轮询 */

describe('自动刷新', () => {
  it('30 秒后自动重新取一次汇总', async () => {
    // 只假 setInterval：waitFor 依赖真实 setTimeout，一起假会让断言挂死
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    render(<Workspace onNavigate={noop} />)

    await waitFor(() => expect(api.getDashboardSummary).toHaveBeenCalledTimes(1))
    expect(screen.getByText(/数据更新于/)).toBeInTheDocument()

    await act(async () => {
      vi.advanceTimersByTime(30_000)
    })
    await waitFor(() => expect(api.getDashboardSummary).toHaveBeenCalledTimes(2))
  })
})

/* --------------------------------------------------- 大数据量截断（truncated） */

describe('聚合截断提示', () => {
  it('series.truncated 为 true 时说明只聚合了前 20 万条，不假装是精确值', async () => {
    const truncated = clone(SUMMARY)
    truncated.series = { ...truncated.series!, truncated: true }
    api.getDashboardSummary.mockImplementation(async () => truncated)
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByText(/趋势按前 20 万条任务聚合/)).toBeInTheDocument()
  })

  it('金额序列截断时也提示，未截断则没有这句', async () => {
    const truncated = clone(SUMMARY)
    truncated.kpis!.spend = { ...truncated.kpis!.spend, truncated: true }
    api.getDashboardSummary.mockImplementation(async () => truncated)
    const { unmount } = render(<Workspace onNavigate={noop} />)
    expect(await screen.findByText(/金额按前 20 万条流水聚合/)).toBeInTheDocument()
    unmount()

    api.getDashboardSummary.mockImplementation(async () => clone(SUMMARY))
    render(<Workspace onNavigate={noop} />)
    await waitFor(() => expect(screen.getByText(/数据更新于/)).toBeInTheDocument())
    expect(screen.queryByText(/前 20 万条/)).not.toBeInTheDocument()
  })
})

/* ------------------------------------------------------- 环比与排行口径 */

describe('环比失控与排行字段', () => {
  it('|delta_pct| 超过 200% 时改用绝对差，不显示 -328.3% / +502.0%', async () => {
    const s = clone(SUMMARY)
    s.kpis!.spend = { ...s.kpis!.spend, value_credits: -105, prev: 46, delta_pct: -328.26 }
    s.kpis!.recharge = { ...s.kpis!.recharge, value_cny: 301, prev: 50, delta_pct: 502.0 }
    api.getDashboardSummary.mockImplementation(async () => s)
    render(<Workspace onNavigate={noop} />)

    expect(await screen.findByTestId('kpi-spend')).toHaveTextContent('比昨日 -151 积分')
    expect(screen.getByTestId('kpi-recharge')).toHaveTextContent('比昨日 +¥251.00')
    expect(screen.queryByText(/-328\.3%/)).not.toBeInTheDocument()
    expect(screen.queryByText(/\+502\.0%/)).not.toBeInTheDocument()
  })

  it('供应商排行优先渲染 provider_name，没有才回退 UUID 前 8 位并给 title', async () => {
    const s = clone(SUMMARY)
    s.top_providers = [
      {
        provider: '336ad87d-97c7-4f2e-9a1e-2f5d1f0c9b31',
        provider_name: '火山方舟',
        tasks: 12,
        succeeded: 12,
        failed: 0,
        fail_rate: 0,
        p95_ms: 1200,
        spend_credits: 30,
      },
      {
        provider: '615349aa-3fc4-4602-9c4d-35553a89177d',
        tasks: 3,
        succeeded: 3,
        failed: 0,
        fail_rate: 0,
        p95_ms: null,
        spend_credits: 5,
      },
    ]
    api.getDashboardSummary.mockImplementation(async () => s)
    render(<Workspace onNavigate={noop} />)

    const table = await screen.findByTestId('rank-providers')
    expect(table).toHaveTextContent('火山方舟')
    expect(table).toHaveTextContent('615349aa') // 没有 provider_name 才回退短 ID
    expect(screen.getByText('火山方舟').closest('.dash-rank__cell')).toHaveAttribute(
      'title',
      '火山方舟 · 336ad87d-97c7-4f2e-9a1e-2f5d1f0c9b31',
    )
  })

  it('provider_name 的兜底文案原样显示，不做二次截断', async () => {
    const s = clone(SUMMARY)
    s.top_providers = [
      {
        provider: '12509ab4-0000-4000-8000-000000000000',
        provider_id: '12509ab4-0000-4000-8000-000000000000',
        provider_name: '未命名供应商(12509ab4)',
        adapter: null,
        enabled: null,
        tasks: 7,
        succeeded: 7,
        failed: 0,
        fail_rate: 0,
        p95_ms: 900,
        spend_credits: 12,
      },
      {
        provider: 'dashscope',
        provider_id: null,
        provider_name: 'dashscope',
        adapter: 'dashscope',
        enabled: null,
        tasks: 5,
        succeeded: 4,
        failed: 1,
        fail_rate: 0.2,
        p95_ms: 2100,
        spend_credits: 8,
      },
      {
        provider: '',
        provider_id: null,
        provider_name: '未知供应商',
        adapter: null,
        enabled: null,
        tasks: 2,
        succeeded: 2,
        failed: 0,
        fail_rate: 0,
        p95_ms: null,
        spend_credits: 3,
      },
    ]
    api.getDashboardSummary.mockImplementation(async () => s)
    render(<Workspace onNavigate={noop} />)

    const table = await screen.findByTestId('rank-providers')
    // 后端生成的兜底文案整句上屏，不再被 UUID 截断逻辑切掉
    expect(table).toHaveTextContent('未命名供应商(12509ab4)')
    expect(table).toHaveTextContent('dashscope')
    expect(table).toHaveTextContent('未知供应商')
    expect(table).not.toHaveTextContent('12509ab4-0000')
    // enabled 为 null 一律不渲染「已停用」
    expect(table).not.toHaveTextContent('已停用')
    // adapter 只进 title
    expect(screen.getByText('dashscope').closest('.dash-rank__cell')).toHaveAttribute(
      'title',
      'dashscope · dashscope',
    )
  })

  it('只有 enabled === false 才加「已停用」标', async () => {
    const s = clone(SUMMARY)
    s.top_providers = [
      {
        provider: 'aaaa1111-0000-4000-8000-000000000000',
        provider_id: 'aaaa1111-0000-4000-8000-000000000000',
        provider_name: '上海 InternAI',
        adapter: 'chat_completions',
        enabled: false,
        tasks: 4,
        succeeded: 2,
        failed: 2,
        fail_rate: 0.5,
        p95_ms: 18144,
        spend_credits: 1,
      },
      {
        provider: 'bbbb2222-0000-4000-8000-000000000000',
        provider_id: 'bbbb2222-0000-4000-8000-000000000000',
        provider_name: '商汤 SenseNova',
        adapter: 'sapiens',
        enabled: true,
        tasks: 3,
        succeeded: 3,
        failed: 0,
        fail_rate: 0,
        p95_ms: 5000,
        spend_credits: 2,
      },
    ]
    api.getDashboardSummary.mockImplementation(async () => s)
    render(<Workspace onNavigate={noop} />)

    const table = await screen.findByTestId('rank-providers')
    expect(table).toHaveTextContent('上海 InternAI')
    expect(table).toHaveTextContent('商汤 SenseNova')
    // 只有停用的那一行带标
    expect(screen.getAllByText('已停用')).toHaveLength(1)
    expect(screen.getByText('上海 InternAI').closest('tr')).toHaveTextContent('已停用')
    expect(screen.getByText('商汤 SenseNova').closest('tr')).not.toHaveTextContent('已停用')
    // 停用信息同时进 title（含 adapter）
    expect(screen.getByText('上海 InternAI').closest('.dash-rank__cell')).toHaveAttribute(
      'title',
      '上海 InternAI · aaaa1111-0000-4000-8000-000000000000 · chat_completions · 已停用',
    )
  })
})
