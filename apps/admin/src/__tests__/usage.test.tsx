import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useSearchParams } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { UsageData } from '../api'
import Usage from '../pages/Usage'

const api = vi.hoisted(() => ({ getUsage: vi.fn(), setUsageBudget: vi.fn() }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, getUsage: api.getUsage, setUsageBudget: api.setUsageBudget }
})

/** 把当前 URL query 渲染出来：用来断言窗口确实写进了 URL（可分享） */
function UrlProbe() {
  const [params] = useSearchParams()
  return <span data-testid="url-probe">{params.toString()}</span>
}

function renderPage(initial = '/usage') {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Usage />
      <UrlProbe />
    </MemoryRouter>
  )
}

const prevTotals = {
  tasks: 47,
  failed: 19,
  credits: 211,
  free_tasks: 0,
  free_credits: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 6247,
  tokens: 6247,
  cny: 2.11,
  fail_rate: 0.4043,
  success_rate: 0.5957,
  has_data: true
}

/** 一份 90 天口径的真实形状响应（数值取自演示库 2026-11-29 实测） */
function data(over: Partial<UsageData> = {}): UsageData {
  return {
    meta: {
      window: '90d',
      actual_window: '90d',
      grain: 'day',
      date_from: '2026-09-01',
      date_to: '2026-11-29',
      timezone: 'Asia/Shanghai',
      updated_at: '2026-11-29T22:55:59+08:00',
      fallback_from: null,
      latest_task_date: '2026-11-06',
      range_days: 90
    },
    range_days: 90,
    totals: {
      tasks: 53,
      failed: 22,
      credits: 211,
      free_tasks: 6,
      free_credits: 3,
      prompt_tokens: 2612,
      completion_tokens: 3635,
      total_tokens: 6247,
      tokens: 6247,
      cny: 2.11,
      fail_rate: 0.4151,
      success_rate: 0.5849,
      has_data: true,
      prev: prevTotals
    },
    series: [
      {
        date: '2026-10-29',
        requests: 13,
        tasks: 13,
        succeeded: 6,
        failed: 7,
        credits: 190,
        cny: 1.9,
        free_tasks: 0,
        free_credits: 0,
        tokens: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0
      },
      {
        date: '2026-11-06',
        requests: 5,
        tasks: 5,
        succeeded: 1,
        failed: 4,
        credits: 21,
        cny: 0.21,
        free_tasks: 2,
        free_credits: 0,
        tokens: 6247,
        prompt_tokens: 2612,
        completion_tokens: 3635,
        total_tokens: 6247
      }
    ],
    daily: [],
    by_model: [
      {
        model: 'claude-sonnet',
        model_uid: 'uid-claude',
        display_name: 'Claude Sonnet',
        kind: 'text',
        provider: 'Anthropic',
        tasks: 2,
        failed: 1,
        fail_rate: 0.5,
        credits: 120,
        cny: 1.2,
        share_pct: 56.87,
        free_tasks: 0,
        free_credits: 0,
        prompt_tokens: 10,
        completion_tokens: 10,
        total_tokens: 20,
        tokens: 20,
        avg_latency_ms: 1200,
        p95_ms: 2100,
        rank: 1
      },
      {
        model: 'qwen-image',
        model_uid: 'uid-qwen',
        display_name: 'Qwen Image',
        kind: 'image',
        provider: 'DashScope',
        tasks: 9,
        failed: 0,
        fail_rate: 0,
        credits: 5,
        cny: 0.05,
        share_pct: 2.37,
        free_tasks: 1,
        free_credits: 0,
        prompt_tokens: 4000,
        completion_tokens: 1000,
        total_tokens: 5000,
        tokens: 5000,
        avg_latency_ms: 800,
        p95_ms: 1500,
        rank: 2
      }
    ],
    by_provider: [
      {
        provider: 'Anthropic',
        models: 1,
        tasks: 2,
        failed: 1,
        fail_rate: 0.5,
        credits: 120,
        cny: 1.2,
        share_pct: 56.87,
        free_tasks: 0,
        free_credits: 0,
        prompt_tokens: 10,
        completion_tokens: 10,
        total_tokens: 20,
        tokens: 20,
        avg_latency_ms: 1200,
        p95_ms: 2100
      }
    ],
    top_users: [
      {
        user_id: 'u8',
        account: 'demo',
        requests: 47,
        tasks: 47,
        failed: 19,
        credits: 211,
        cny: 2.11,
        share_pct: 100
      }
    ],
    errors: [
      { error_code: 'provider_error', count: 9, share_pct: 40.91 },
      { error_code: 'video_queue_full', count: 2, share_pct: 9.09 }
    ],
    share_basis: 'credits',
    budget: {
      monthly_cny: null,
      used_cny: null,
      pct: null,
      projected_cny: null,
      month: '2026-11',
      has_data: false
    },
    credits_label: '记账积分（仅付费任务，含用户欠款，不等于已到账现金）',
    cny_label: '按付费任务记账积分折算，非已到账现金（不含免费额度消耗）',
    credits_include_debt: true,
    ...over
  }
}

/** 整页无数据：后端不会回落（自定义区间）时的形状 */
function emptyData(over: Partial<UsageData> = {}): UsageData {
  const zero = {
    tasks: 0,
    failed: 0,
    credits: 0,
    free_tasks: 0,
    free_credits: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    tokens: 0,
    cny: 0,
    fail_rate: null,
    success_rate: null,
    has_data: false
  }
  return data({
    meta: {
      window: '7d',
      actual_window: '7d',
      grain: 'day',
      date_from: '2026-11-23',
      date_to: '2026-11-29',
      timezone: 'Asia/Shanghai',
      updated_at: '2026-11-29T22:55:59+08:00',
      fallback_from: null,
      latest_task_date: '2026-11-06',
      range_days: 7
    },
    range_days: 7,
    totals: { ...zero, prev: { ...zero } },
    series: [],
    daily: [],
    by_model: [],
    by_provider: [],
    top_users: [],
    errors: [],
    ...over
  })
}

const click = (el: HTMLElement) => fireEvent.click(el)

/** antd Segmented 的每一项是一个 label + 隐藏 radio，点 radio 才会触发 onChange */
const radio = (name: string) => screen.getByRole('radio', { name })

beforeEach(() => {
  localStorage.clear()
  api.getUsage.mockReset()
  api.setUsageBudget.mockReset()
  api.getUsage.mockResolvedValue(data())
})

describe('用量统计页', () => {
  it('默认按 7 天窗口请求，并把窗口写进 URL 与 localStorage', async () => {
    renderPage()
    expect(api.getUsage).toHaveBeenCalledWith({ window: '7d' })
    expect(api.getUsage).toHaveBeenCalledTimes(1)
    await screen.findByText('调用次数')
    expect(screen.getByTestId('url-probe').textContent).toContain('window=7d')
    expect(localStorage.getItem('huabu_admin_usage_window')).toBe('7d')
  })

  it('四个 KPI 给出绝对值、环比与口径说明', async () => {
    renderPage()
    await screen.findByText('调用次数')
    // 调用次数 53，环比 (53-47)/47 = +13%
    expect(screen.getByText('53')).toBeTruthy()
    expect(screen.getByText(/较上期 \+13%/)).toBeTruthy()
    // token 输入 / 输出
    expect(screen.getByText('Token（输入 + 输出）')).toBeTruthy()
    expect(screen.getByText(/输入 2,612 · 输出 3,635/)).toBeTruthy()
    // 花费：¥ 与记账积分两个口径都在
    expect(screen.getAllByText('¥2.11').length).toBeGreaterThan(0)
    expect(screen.getByText(/记账积分 211/)).toBeTruthy()
    // 成功率：只说失败次数与同环比，不再把失败率重复一遍
    expect(screen.getByText('58.5%')).toBeTruthy()
    expect(screen.getByText('失败 22 次（较上期 +3 次）')).toBeTruthy()
    const rateKpi = screen.getByText('成功率').closest('.usage-kpi') as HTMLElement
    expect(within(rateKpi).queryByText(/失败率/)).toBeNull()
    // 数据更新时间戳来自 meta.updated_at
    expect(screen.getByText('数据更新于 22:55:59')).toBeTruthy()
  })

  it('上期没有数据时环比显示「—」而不是 +100%', async () => {
    const base = data()
    api.getUsage.mockResolvedValue(
      data({
        totals: {
          ...base.totals,
          prev: { ...prevTotals, tasks: 0, cny: 0, tokens: 0, success_rate: null, fail_rate: null, has_data: false }
        }
      })
    )
    renderPage()
    await screen.findByText('调用次数')
    expect(screen.getAllByText('较上期 —').length).toBeGreaterThanOrEqual(3)
    expect(screen.queryByText(/\+100%/)).toBeNull()
  })

  it('0 次调用时成功率显示「—」，不显示 100%', async () => {
    const base = data()
    api.getUsage.mockResolvedValue(
      data({
        totals: {
          ...base.totals,
          failed: 0,
          fail_rate: null,
          success_rate: null,
          prev: { ...prevTotals, success_rate: null, fail_rate: null }
        }
      })
    )
    renderPage()
    await screen.findByText('成功率')
    expect(screen.getByText('这段时间没有调用，无法计算成功率')).toBeTruthy()
    // 只在成功率这张 KPI 里断言：别处（Top 用户的占比条）出现 100.0% 是正常的
    const kpi = screen.getByText('成功率').closest('.usage-kpi') as HTMLElement
    expect(kpi).toBeTruthy()
    expect(within(kpi).getByText('—')).toBeTruthy()
    expect(within(kpi).queryByText('100.0%')).toBeNull()
  })

  it('换算区间为空时只显示一个居中空态，不给三个大插画块', async () => {
    api.getUsage.mockResolvedValue(emptyData())
    renderPage('/usage?window=7d')
    const empty = await screen.findByText('近 7 天没有调用')
    const block = empty.closest('.usage-empty-page') as HTMLElement
    expect(block).toBeTruthy()
    expect(within(block).getByText('数据最新到 2026-11-06')).toBeTruthy()
    // 整页无数据时不再渲染图表 / 拆分表 / 侧栏三个大块
    expect(document.querySelectorAll('.usage-panel').length).toBe(0)
    expect(document.querySelectorAll('.usage-chart-svg').length).toBe(0)
  })

  it('空页可以一键跳到近 30 天 / 近 90 天', async () => {
    api.getUsage.mockResolvedValue(emptyData())
    renderPage('/usage?window=7d')
    await screen.findByText('近 7 天没有调用')
    click(screen.getByRole('button', { name: '查看近 30 天' }))
    await waitFor(() => expect(api.getUsage).toHaveBeenLastCalledWith({ window: '30d' }))
    expect(screen.getByTestId('url-probe').textContent).toContain('window=30d')
  })

  it('窗口内没有调用、后端回落时给出提示与「回到」按钮', async () => {
    const base = data()
    api.getUsage.mockResolvedValue(
      data({
        meta: { ...base.meta, window: '7d', actual_window: '30d', fallback_from: '7d', range_days: 30 }
      })
    )
    renderPage('/usage?window=7d')
    expect(await screen.findByText(/近 7 天没有调用，已显示近 30 天/)).toBeTruthy()
    // 「回到近 7 天」= 收起回落数据，回到请求窗口的空态（不重复请求）
    click(screen.getByRole('button', { name: /回到近 7 天/ }))
    expect(await screen.findByText('近 7 天没有调用')).toBeTruthy()
    expect(document.querySelectorAll('.usage-panel').length).toBe(0)
    expect(api.getUsage).toHaveBeenCalledTimes(1)
    // 再点「仍显示近 30 天」把回落数据放回来
    click(screen.getByRole('button', { name: /仍显示近 30 天/ }))
    await screen.findByText('调用次数')
    expect(screen.getByTestId('url-probe').textContent).toContain('window=7d')
  })

  it('切换时间窗会重新请求并记住窗口', async () => {
    renderPage()
    await screen.findByText('调用次数')
    click(radio('近 30 天'))
    await waitFor(() => expect(api.getUsage).toHaveBeenLastCalledWith({ window: '30d' }))
    expect(localStorage.getItem('huabu_admin_usage_window')).toBe('30d')
    expect(screen.getByTestId('url-probe').textContent).toContain('window=30d')
  })

  it('按供应商与按模型两张表都带占比、失败率与 P95', async () => {
    renderPage()
    await screen.findByText('按供应商')
    expect(screen.getByText('按「模型 × 供应商」')).toBeTruthy()
    // 占比条读屏文案
    expect(screen.getByLabelText('Anthropic 占比 56.9%')).toBeTruthy()
    expect(screen.getByLabelText('Claude Sonnet 占比 56.9%')).toBeTruthy()
    expect(screen.getAllByText('2.1s').length).toBeGreaterThan(0)
    expect(screen.getByText('只列花费最高的 2 行')).toBeTruthy()
  })

  it('卡片视图按切换的排序口径重排，且不重复请求', async () => {
    renderPage()
    await screen.findByText('按「模型 × 供应商」')
    click(radio('卡片'))
    const names = () => Array.from(document.querySelectorAll('.cp-card-name')).map((el) => el.textContent)
    expect(names()).toEqual(['Claude Sonnet', 'Qwen Image'])
    click(radio('按 token'))
    expect(names()).toEqual(['Qwen Image', 'Claude Sonnet'])
    expect(api.getUsage).toHaveBeenCalledTimes(1)
  })

  it('侧栏给出 Top 用户与错误码', async () => {
    renderPage()
    await screen.findByText('Top 用户')
    expect(screen.getByText('错误码 Top 10')).toBeTruthy()
    expect(screen.getByText('provider_error')).toBeTruthy()
    expect(screen.getByLabelText('demo 占比 100.0%')).toBeTruthy()
  })

  it('未设置预算时给「设置月度预算」入口，保存后显示已用与月底预计', async () => {
    api.setUsageBudget.mockResolvedValue({
      monthly_cny: 500,
      used_cny: 211,
      pct: 42.2,
      projected_cny: 523.1,
      month: '2026-11',
      has_data: true
    })
    renderPage()
    click(await screen.findByRole('button', { name: '设置月度预算' }))
    const input = await screen.findByLabelText('月度预算金额')
    fireEvent.change(input, { target: { value: '500' } })
    click(screen.getByRole('button', { name: /保\s*存/ }))
    await waitFor(() => expect(api.setUsageBudget).toHaveBeenCalledWith(500))
    expect(await screen.findByText(/已用 42.2%/)).toBeTruthy()
    expect(screen.getByText(/月底预计 ¥523.10/)).toBeTruthy()
    expect(api.getUsage).toHaveBeenCalledTimes(1)
  })

  it('加载失败给出错误与重试', async () => {
    api.getUsage.mockRejectedValueOnce(new Error('统计服务不可用'))
    api.getUsage.mockResolvedValue(data())
    renderPage()
    expect(await screen.findByText('统计服务不可用')).toBeTruthy()
    click(screen.getByRole('button', { name: /重\s*试/ }))
    await screen.findByText('调用次数')
  })

  it('本期没有付费花费时，花费卡不做 -100% 的环比，主图隐藏右轴与折线', async () => {
    const base = data()
    api.getUsage.mockResolvedValue(
      data({
        totals: { ...base.totals, credits: 0, cny: 0, free_tasks: 6, prev: prevTotals },
        series: base.series.map((p) => ({ ...p, credits: 0, cny: 0 })),
        share_basis: 'tasks'
      })
    )
    renderPage()
    await screen.findByText('调用次数')
    const cnyKpi = screen.getByText('花费', { selector: '.cp-stat-label' }).closest('.usage-kpi') as HTMLElement
    expect(within(cnyKpi).getByText('本期无付费花费')).toBeTruthy()
    expect(within(cnyKpi).queryByText(/较上期 -100%/)).toBeNull()
    // 无花费：图例退化成一句说明，右轴刻度不再画（否则会出现 ¥0.0075 这种假精度）
    expect(screen.getAllByText('本期没有付费花费').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('.usage-chart-spend').length).toBe(0)
    expect(document.querySelectorAll('.usage-chart-spend-dot').length).toBe(0)
    expect(screen.queryByText('¥0.0075')).toBeNull()
  })

  it('主图按 meta 区间补轴：近 90 天画 90 根柱，缺口是 0 而不是挤在一起', async () => {
    renderPage('/usage?window=90d')
    await screen.findByText('调用次数')
    expect(document.querySelectorAll('.usage-chart-col').length).toBe(90)
    const titles = Array.from(document.querySelectorAll('.usage-chart-col title')).map((el) => el.textContent ?? '')
    expect(titles.some((t) => t.startsWith('2026-10-29：调用 13 次'))).toBe(true)
    // 没有数据的日期也在轴上，读数为 0
    expect(titles.some((t) => t.startsWith('2026-10-20：调用 0 次'))).toBe(true)
  })

  it('今天窗口按小时出图：24 个桶，读数为 HH:00', async () => {
    const base = data()
    api.getUsage.mockResolvedValue(
      data({
        meta: {
          ...base.meta,
          window: 'today',
          actual_window: 'today',
          grain: 'hour',
          date_from: '2026-11-29',
          date_to: '2026-11-29',
          range_days: 1,
          fallback_from: null
        },
        range_days: 1,
        series: [
          { ...base.series[0], date: '2026-11-29 14:00', requests: 2, tasks: 2, succeeded: 2, failed: 0 },
          { ...base.series[1], date: '2026-11-29 15:00', requests: 1, tasks: 1, succeeded: 0, failed: 1 }
        ]
      })
    )
    renderPage('/usage?window=today')
    await screen.findByText('调用次数')
    expect(document.querySelectorAll('.usage-chart-col').length).toBe(24)
    const titles = Array.from(document.querySelectorAll('.usage-chart-col title')).map((el) => el.textContent ?? '')
    expect(titles.some((t) => t.startsWith('2026-11-29 14:00：调用 2 次'))).toBe(true)
    expect(screen.getAllByText('12:00').length).toBeGreaterThan(0)
  })

  it('刷新失败时保留旧数字并提示', async () => {
    renderPage()
    await screen.findByText('调用次数')
    api.getUsage.mockRejectedValueOnce(new Error('统计服务超时'))
    click(screen.getByRole('button', { name: /刷\s*新/ }))
    expect(await screen.findByText('刷新新范围失败，数字仍是旧的。')).toBeTruthy()
    expect(screen.getByText('53')).toBeTruthy()
  })
})
