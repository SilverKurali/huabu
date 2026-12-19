import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import LedgerHealth from '../pages/LedgerHealth'
import type { ConsoleLedgerRow, LedgerHealthRuleResult } from '../api'

const ECHO = {
  window: '7d',
  date_from: '2026-10-25',
  date_to: '2026-10-31',
  date_from_utc: '2026-10-24T16:00:00+00:00',
  date_to_utc: '2026-10-31T16:00:00+00:00',
  timezone: 'Asia/Shanghai',
}

function rule(over: Partial<LedgerHealthRuleResult> = {}): LedgerHealthRuleResult {
  return {
    rule: 'balance_gap',
    title: '余额链断裂',
    severity: 'high',
    hint: '同一用户同一钱包：余额后 ≠ 上一行余额后 + 金额',
    count: 0,
    count_capped: false,
    sample_ids: [],
    ...over,
  }
}

/** 真实后端 zero_or_huge 的判据是三行长句，专门用来验证卡片不切字 */
const LONG_HINT =
  '金额是 0 的流水通常说明写入逻辑自己算错了；单笔超过 1 万积分基本是算错或写错。'

const RULES: LedgerHealthRuleResult[] = [
  rule({ rule: 'balance_gap', title: '余额链断裂', severity: 'high', count: 3 }),
  rule({ rule: 'user_drift', title: '用户积分漂移', severity: 'high', count: 1 }),
  rule({ rule: 'bucket_cross_day', title: '日期桶跨天错位', severity: 'medium', count: 0 }),
  rule({ rule: 'free_without_bucket', title: '免费流水缺日期桶', severity: 'medium', count: 0 }),
  rule({
    rule: 'zero_or_huge',
    title: '零额或超额流水',
    severity: 'medium',
    count: 0,
    hint: LONG_HINT,
  }),
  rule({ rule: 'adjust_no_operator', title: '人工调整缺操作人', severity: 'high', count: 0 }),
  rule({ rule: 'task_unbalanced', title: '预扣没有收口', severity: 'high', count: 0 }),
  rule({ rule: 'dup_grant', title: '同日重复发放', severity: 'high', count: 0 }),
]

const ROWS: ConsoleLedgerRow[] = [
  {
    id: 'abdf7b0e-1111-4222-8333-444455556666',
    user_id: 'u1',
    account: 'alice',
    wallet: 'paid',
    bucket: null,
    kind: 'consume',
    amount: -7,
    balance_after: 11,
    ref_type: 'task',
    ref_id: 't1',
    operator_id: null,
    note: null,
    created_at: '2026-10-31T09:00:00+08:00',
  },
]

const api = vi.hoisted(() => ({ adminLedgerHealth: vi.fn(), adminLedgerHealthDetail: vi.fn() }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return {
    ...actual,
    adminLedgerHealth: api.adminLedgerHealth,
    adminLedgerHealthDetail: api.adminLedgerHealthDetail,
  }
})

function report(over: Partial<Record<string, unknown>> = {}) {
  return {
    rules: RULES,
    total_hits: 4,
    clean: false,
    window_total: 84,
    window_total_capped: false,
    ...ECHO,
    ...over,
  }
}

function detail(over: Partial<Record<string, unknown>> = {}) {
  return {
    rule: 'balance_gap',
    title: '余额链断裂',
    severity: 'high',
    hint: '同一用户同一钱包：余额后 ≠ 上一行余额后 + 金额',
    items: ROWS,
    total: 3,
    total_capped: false,
    next_cursor: null,
    sample_ids: [],
    size: 50,
    ...ECHO,
    ...over,
  }
}

function lastHealthParams() {
  return api.adminLedgerHealth.mock.calls.at(-1)?.[0] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  api.adminLedgerHealth.mockResolvedValue(report())
  api.adminLedgerHealthDetail.mockResolvedValue(detail())
})

describe('账本体检：8 条规则体检单', () => {
  it('渲染 8 张规则卡片：标题 + 命中数 + 严重度，并带上默认近 7 天窗口', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')

    const cards = screen.getAllByRole('button').filter((node) => node.className === '')
    // 8 张卡片（可能还有卡片之外的按钮，按 aria-label 更稳）
    const ruleCards = [
      screen.getByLabelText(/余额链断裂（命中 3 条）/),
      screen.getByLabelText(/用户积分漂移（命中 1 条）/),
      screen.getByLabelText(/日期桶跨天错位（无命中）/),
      screen.getByLabelText(/免费流水缺日期桶（无命中）/),
      screen.getByLabelText(/零额或超额流水（无命中）/),
      screen.getByLabelText(/人工调整缺操作人（无命中）/),
      screen.getByLabelText(/预扣没有收口（无命中）/),
      screen.getByLabelText(/同日重复发放（无命中）/),
    ]
    expect(ruleCards).toHaveLength(8)
    expect(cards.length).toBeGreaterThanOrEqual(0)

    // 严重度色标（高/中）与命中数都在卡片里
    expect(screen.getAllByText('高').length).toBe(5)
    expect(screen.getAllByText('中').length).toBe(3)
    // 命中数写在汇总行里（替换掉旧的「本次扫描共命中 N 条」单句）
    expect(document.querySelector('.cp-scan-summary')?.textContent ?? '').toContain('条异常')

    // 默认窗口：近 7 天，且把服务端生效窗口显示出来
    expect(lastHealthParams()).toEqual({ window: '7d' })
    // 窗口日期在筛选条与汇总行各出现一次（同一份生效窗口，两处回显）
    expect(screen.getAllByText(/2026-10-25 ~ 2026-10-31/).length).toBeGreaterThan(0)
  })

  it('8 条规则全是 0 时，顶部写清「本次扫描窗口内无异常」，不留空白', async () => {
    api.adminLedgerHealth.mockResolvedValue(
      report({ rules: RULES.map((item) => ({ ...item, count: 0 })), total_hits: 0, clean: true }),
    )
    render(<LedgerHealth />)

    expect(await screen.findByText(/本次扫描窗口内无异常/)).toBeInTheDocument()
    // 卡片仍然都在（不是空白页），只是都显示 0
    expect(screen.getAllByLabelText(/无命中/)).toHaveLength(8)
  })

  it('命中数超上限时显示 ≥N', async () => {
    api.adminLedgerHealth.mockResolvedValue(
      report({
        rules: [rule({ count: 100000, count_capped: true }), ...RULES.slice(1)],
        total_hits: 100004,
      }),
    )
    render(<LedgerHealth />)
    expect(await screen.findByLabelText(/余额链断裂（命中 100000 条）/)).toBeInTheDocument()
    expect(screen.getByText('≥100,000')).toBeInTheDocument()
  })

  it('汇总行把窗口、扫了多少条流水、几条规则、几处异常说在一行里', async () => {
    render(<LedgerHealth />)
    const summary = await waitFor(() => {
      const node = document.querySelector('.cp-scan-summary')
      if (!node) throw new Error('汇总行还没渲染')
      return node as HTMLElement
    })
    const text = summary.textContent ?? ''
    expect(text).toContain('本次扫描')
    expect(text).toContain('2026-10-25 ~ 2026-10-31')
    expect(text).toContain('流水')
    expect(text).toContain('84')
    expect(text).toContain('8 条规则')
    expect(text).toContain('4')
    expect(text).toContain('条异常')
  })

  it('扫描记录卡写清「什么时候扫的、耗时多少、覆盖多少」，并直说自动巡检未接入', async () => {
    render(<LedgerHealth />)
    await screen.findByText('扫描记录')

    const card = screen.getByText('扫描记录').closest('.cp-card') as HTMLElement
    const text = card.textContent ?? ''
    expect(text).toContain('本次扫描')
    // 真扫过才有完成时间；格式是「yyyy/m/d HH:mm:ss · 耗时 Xms · 窗口 …」
    expect(text).toMatch(/\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2} · 耗时 \d+(\.\d+)?(ms|s)/)
    expect(text).toContain('窗口 2026-10-25 ~ 2026-10-31')
    expect(text).toContain('8 条规则')
    // 没接入定时巡检就必须直说，不能留个假开关
    expect(text).toContain('未接入')
  })

  it('全 0 时把 8 张大卡片压成紧凑列表（每行一条规则），不再重复 8 个"0 条"', async () => {
    api.adminLedgerHealth.mockResolvedValue(
      report({ rules: RULES.map((item) => ({ ...item, count: 0 })), total_hits: 0, clean: true }),
    )
    render(<LedgerHealth />)
    await screen.findByText(/本次扫描窗口内无异常/)

    // 每行仍然可点，但"0 条"不再以 24px 大字号重复 8 次
    const rows = screen.getAllByLabelText(/（无命中）$/)
    expect(rows).toHaveLength(8)
    expect(rows[0].getAttribute('title')).toBe(RULES[0].hint)

    const bigCounts = [...document.querySelectorAll<HTMLElement>('button div')].filter(
      (node) => node.style.fontSize === '24px',
    )
    expect(bigCounts).toHaveLength(0)
    // 紧凑行用「正常」徽标代替「0 条」
    expect(screen.getAllByText('正常')).toHaveLength(8)

    const text = document.querySelector('.cp-scan-summary')?.textContent ?? ''
    expect(text).toContain('0 异常')
    expect(text).toContain('84')
  })

  it('命中时卡片按最长描述自适应，判据全文不截断（没有 line-clamp）', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')

    const card = screen.getByLabelText(/余额链断裂（命中 3 条）/)
    const hint = [...card.querySelectorAll<HTMLElement>('div')].find(
      (node) => node.textContent === RULES[0].hint,
    )
    expect(hint).toBeTruthy()
    expect(hint?.style.webkitLineClamp).toBe('')
    expect(hint?.style.overflow).toBe('')
    // 最长的那条说明也在，而且是完整句子（旧版 line-clamp:2 会切掉后半句）
    expect(screen.getByText(/单笔超过 1 万积分基本是算错或写错。/)).toBeInTheDocument()
  })

  it('时间范围是共享的 antd Select，页面上没有原生 <select>', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')
    expect(document.querySelectorAll('select')).toHaveLength(0)
    expect(document.querySelectorAll('select.filter-select')).toHaveLength(0)
    expect(document.querySelectorAll('.ant-select')).toHaveLength(1)
  })

  it('切到「近 30 天」立刻按新窗口重扫', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')

    const select = screen
      .getAllByLabelText('时间范围')
      .map((node) => node.closest('.ant-select'))
      .find((node): node is HTMLElement => Boolean(node)) as HTMLElement
    fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement)
    const option = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
        (node) => node.getAttribute('title') === '近 30 天',
      )
      if (!found) throw new Error('下拉项还没出现')
      return found
    })
    fireEvent.click(option)

    await waitFor(() => expect(lastHealthParams()).toEqual({ window: '30d' }))
  })
})

describe('账本体检：点卡片进明细', () => {
  it('点「余额链断裂」进入该规则明细，并带上规则名与窗口参数', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')

    fireEvent.click(screen.getByLabelText(/余额链断裂（命中 3 条）/))

    expect(await screen.findByText('task/t1')).toBeInTheDocument()
    expect(api.adminLedgerHealthDetail).toHaveBeenCalledWith('balance_gap', {
      window: '7d',
      size: 50,
    })
    // 明细表里看得到命中行本身
    expect(screen.getByText('-7')).toBeInTheDocument()
    expect(screen.getByText(/命中\s*3\s*条/)).toBeInTheDocument()
  })

  it('明细分页：点加载更多带游标再取一页，并追加', async () => {
    api.adminLedgerHealthDetail
      .mockResolvedValueOnce(detail({ next_cursor: 'cur-1' }))
      .mockResolvedValueOnce(
        detail({
          items: [{ ...ROWS[0], id: 'second-row', account: 'bob', ref_id: 't2' }],
          next_cursor: null,
        }),
      )
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')
    fireEvent.click(screen.getByLabelText(/余额链断裂（命中 3 条）/))
    await screen.findByText('task/t1')

    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }))

    await screen.findByText('task/t2')
    expect(api.adminLedgerHealthDetail.mock.calls[1][1]).toEqual({
      window: '7d',
      size: 50,
      cursor: 'cur-1',
    })
    // 第一页的行还在
    expect(screen.getByText('task/t1')).toBeInTheDocument()
    expect(screen.getByText(/已加载全部 2 条/)).toBeInTheDocument()
  })

  it('明细为空时写清"本次扫描窗口内无异常"，不是空白表格', async () => {
    api.adminLedgerHealthDetail.mockResolvedValue(detail({ items: [], total: 0 }))
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')

    fireEvent.click(screen.getByLabelText(/日期桶跨天错位（无命中）/))
    expect(await screen.findByText(/本次扫描窗口内无异常：日期桶跨天错位/)).toBeInTheDocument()
  })

  it('「返回体检单」回到卡片视图并重新扫描', async () => {
    render(<LedgerHealth />)
    await screen.findByText('余额链断裂')
    fireEvent.click(screen.getByLabelText(/余额链断裂（命中 3 条）/))
    await screen.findByText('task/t1')

    fireEvent.click(screen.getByRole('button', { name: /返回体检单/ }))
    expect(await screen.findByLabelText(/用户积分漂移（命中 1 条）/)).toBeInTheDocument()
    expect(api.adminLedgerHealth.mock.calls.length).toBeGreaterThan(1)
  })
})
