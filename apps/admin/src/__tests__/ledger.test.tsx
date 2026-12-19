import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Ledger from '../pages/Ledger'
import type { ConsoleLedgerRow } from '../api'

const ROWS: ConsoleLedgerRow[] = [
  {
    id: 'l1',
    user_id: 'u1',
    account: 'alice',
    wallet: 'free',
    bucket: '2026-10-31',
    kind: 'free_grant',
    amount: 40,
    balance_after: 40,
    ref_type: 'free_grant',
    ref_id: 'u1:2026-10-31',
    operator_id: null,
    note: '每日免费额度',
    created_at: '2026-10-31T07:00:00+08:00',
  },
  {
    id: 'l2',
    user_id: 'u1',
    account: 'alice',
    wallet: 'paid',
    bucket: null,
    kind: 'consume',
    amount: -5,
    balance_after: -5,
    ref_type: 'task',
    ref_id: 't1',
    operator_id: null,
    note: '文本生成',
    created_at: '2026-10-31T09:00:00+08:00',
  },
]

const MORE: ConsoleLedgerRow[] = [
  {
    id: 'l3',
    user_id: 'u2',
    account: 'bob',
    wallet: 'paid',
    bucket: null,
    kind: 'refund',
    amount: 3,
    balance_after: 8,
    ref_type: 'task',
    ref_id: 't2',
    operator_id: null,
    note: '生成失败退回',
    created_at: '2026-10-30T09:00:00+08:00',
  },
]

/** 默认窗口回显：服务端解析出来的实际窗口（近 7 天） */
const ECHO = {
  window: '7d',
  date_from: '2026-10-25',
  date_to: '2026-10-31',
  date_from_utc: '2026-10-24T16:00:00+00:00',
  date_to_utc: '2026-10-31T16:00:00+00:00',
  timezone: 'Asia/Shanghai',
}

const api = vi.hoisted(() => ({ consoleLedger: vi.fn(), downloadCsv: vi.fn() }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, consoleLedger: api.consoleLedger }
})

// 只替换下载副作用：其余 format 函数保持真实实现
vi.mock('../format', async () => {
  const actual = await vi.importActual<typeof import('../format')>('../format')
  return { ...actual, downloadCsv: api.downloadCsv }
})

const downloadCsv = api.downloadCsv

function page(over: Partial<Record<string, unknown>> = {}) {
  return {
    items: ROWS,
    total: 2,
    next_cursor: null,
    total_capped: false,
    page: 1,
    size: 50,
    ...ECHO,
    ...over,
  }
}

/**
 * antd Select 在 jsdom 里要"按下 + 点下拉项"，原生 select 那套 fireEvent.change 用不了。
 * 页面上同一个筛选项既有一层 <label for>、Select 自己也带 aria-label，
 * 所以按名字取会拿到多个节点，这里统一找最近的那个 .ant-select 容器。
 */
async function pickOption(labelText: string, optionText: string) {
  const select = screen
    .getAllByLabelText(labelText)
    .map((node) => node.closest('.ant-select'))
    .find((node): node is HTMLElement => Boolean(node))
  if (!select) throw new Error(`找不到下拉：${labelText}`)
  fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement)
  // 下拉项挂在 body 上的 .ant-select-dropdown 里（不在 select 容器内），按 title 精确定位
  const option = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
      (node) => node.getAttribute('title') === optionText,
    )
    if (!found) throw new Error(`下拉项还没出现：${optionText}`)
    return found
  })
  fireEvent.click(option)
}

function lastParams() {
  return api.consoleLedger.mock.calls.at(-1)?.[0] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  api.consoleLedger.mockResolvedValue(page())
})

describe('积分账本：默认时间窗（账本每天涨上万行，不能一进来就全表翻）', () => {
  it('首屏默认只查近 7 天，并把服务端生效窗口显示出来', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    expect(lastParams()).toEqual({ size: 50, window: '7d' })
    // 页面上要说清"实际生效的是哪个窗口"，否则用户以为看到的是全部
    expect(screen.getByText(/2026-10-25 ~ 2026-10-31/)).toBeInTheDocument()
    expect(screen.getByText(/Asia\/Shanghai/)).toBeInTheDocument()
  })

  it('切到「近 30 天」和「全部时间」都会立刻重查，窗口关键字跟着变', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    await pickOption('时间范围', '近 30 天')
    await waitFor(() => expect(lastParams().window).toBe('30d'))

    await pickOption('时间范围', '全部时间')
    await waitFor(() => expect(lastParams().window).toBe('all'))
  })

  it('「全部时间」配关键词会被拦住（服务端会 400），不发请求', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')
    await pickOption('时间范围', '全部时间')
    await waitFor(() => expect(lastParams().window).toBe('all'))

    const calls = api.consoleLedger.mock.calls.length
    fireEvent.change(screen.getByLabelText('搜索账本'), { target: { value: '每日' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))

    expect(await screen.findByText(/全部时间」下不能用关键词检索/)).toBeInTheDocument()
    expect(api.consoleLedger.mock.calls.length).toBe(calls)
  })
})

describe('积分账本：游标「加载更多」', () => {
  it('点加载更多把游标带上，并把新一页追加在已有行后面（不覆盖）', async () => {
    api.consoleLedger
      .mockResolvedValueOnce(page({ next_cursor: 'cursor-1' }))
      .mockResolvedValueOnce(
        page({ items: MORE, total: 2, next_cursor: null, size: 50 }),
      )

    render(<Ledger />)
    await screen.findAllByText('alice')

    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }))

    await screen.findByText('bob')
    // 第二页请求带着游标，且没有 page/OFFSET
    expect(api.consoleLedger.mock.calls[1][0]).toEqual({ size: 50, window: '7d', cursor: 'cursor-1' })
    // 第一页的行还在（追加而不是替换）
    expect(screen.getAllByText('alice').length).toBeGreaterThan(0)
    expect(screen.getByText(/已加载全部 3 条/)).toBeInTheDocument()
  })
})

describe('积分账本：total 是有上限的估算', () => {
  it('total_capped 时显示 ≥N，并挂一条脚注说明为什么不是精确值', async () => {
    api.consoleLedger.mockResolvedValue(page({ total: 100000, total_capped: true }))
    render(<Ledger />)
    await screen.findAllByText('alice')

    const scope = screen.getByText(/实际生效窗口/).closest('div') as HTMLElement
    expect(within(scope).getByText('≥100,000')).toBeInTheDocument()
    expect(screen.getByText(/精确计数本身就要扫全表/)).toBeInTheDocument()
  })

  it('没有超上限时显示精确数字，不出现 ≥ 与脚注', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    expect(screen.queryByText(/≥/)).toBeNull()
    expect(screen.queryByText(/精确计数本身就要扫全表/)).toBeNull()
  })
})

describe('积分账本：筛选下拉统一走共享 FilterSelect（antd）', () => {
  it('页面上没有原生 <select>，钱包/类型/时间范围都是 .ant-select', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    expect(document.querySelectorAll('select')).toHaveLength(0)
    expect(document.querySelectorAll('select.filter-select')).toHaveLength(0)
    expect(document.querySelectorAll('.ant-select')).toHaveLength(3) // 时间范围 + 钱包 + 类型
  })

  it('按钱包筛选带上 wallet 参数（下拉文案为纯中文，不带英文枚举后缀）', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    await pickOption('钱包', '免费额度')
    await waitFor(() => expect(lastParams()).toEqual({ size: 50, window: '7d', wallet: 'free' }))
  })

  it('按类型筛选带上 kind，且免费发放提交的是服务端真实 kind=free_grant', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    await pickOption('类型', '免费发放')
    await waitFor(() => expect(lastParams()).toEqual({ size: 50, window: '7d', kind: 'free_grant' }))

    const kinds = api.consoleLedger.mock.calls.map((call) => (call[0] as { kind?: string }).kind)
    expect(kinds).not.toContain('grant')
  })

  it('筛选后出现「重置筛选」，点击恢复默认近 7 天查询', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')
    expect(screen.queryByRole('button', { name: '重置筛选' })).toBeNull()

    await pickOption('钱包', '免费额度')
    await waitFor(() => expect(lastParams()).toEqual({ size: 50, window: '7d', wallet: 'free' }))

    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }))
    await waitFor(() => expect(lastParams()).toEqual({ size: 50, window: '7d' }))
    expect(screen.queryByRole('button', { name: '重置筛选' })).toBeNull()
  })
})

describe('积分账本：对账细节不退化', () => {
  it('免费额度显示日期桶，付费显示付费钱包', async () => {
    render(<Ledger />)
    expect(await screen.findByText('免费额度 · 2026-10-31')).toBeInTheDocument()
    expect(screen.getByText('付费钱包')).toBeInTheDocument()
  })

  it('金额正负用不同样式区分', async () => {
    render(<Ledger />)
    await screen.findByText('+40')
    const inflow = document.querySelector('.ledger-amount--in')
    const outflow = document.querySelector('.ledger-amount--out')
    expect(inflow).toHaveTextContent('+40')
    expect(outflow).toHaveTextContent('-5')
  })

  it('引用可见，便于对账', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')
    expect(screen.getByText('task/t1')).toBeInTheDocument()
    expect(screen.getByText('free_grant/u1:2026-10-31')).toBeInTheDocument()
  })

  it('点「查询」只发一次请求，关键词照常带上', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')
    const before = api.consoleLedger.mock.calls.length

    fireEvent.change(screen.getByLabelText('搜索账本'), { target: { value: '每日' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))

    await waitFor(() => expect(lastParams()).toEqual({ size: 50, window: '7d', q: '每日' }))
    expect(api.consoleLedger.mock.calls.length).toBe(before + 1)
  })

  it('导出已加载的行，类型列用中文标签', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')

    fireEvent.click(screen.getByRole('button', { name: /导出已加载 CSV/ }))
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(1))

    const [, rows] = vi.mocked(downloadCsv).mock.calls[0]
    expect(rows).toHaveLength(3) // 表头 + 2 行
    expect(rows[0]).toContain('类型')
    expect(rows[1]).toContain('免费发放')
    expect(rows[2]).toContain('消费')
  })

  it('用户 ID 不是 UUID 时不发请求，直接提示（后端会 400）', async () => {
    render(<Ledger />)
    await screen.findAllByText('alice')
    const calls = api.consoleLedger.mock.calls.length

    fireEvent.change(screen.getByLabelText('用户 ID'), { target: { value: 'alice' } })
    fireEvent.keyDown(screen.getByLabelText('用户 ID'), { key: 'Enter', code: 'Enter' })

    expect(await screen.findByText(/需要是完整 UUID/)).toBeInTheDocument()
    expect(api.consoleLedger.mock.calls.length).toBe(calls)
  })

  it('列表为空时给的是"这个时间范围内没有流水"，不是空白表格', async () => {
    api.consoleLedger.mockResolvedValue(page({ items: [], total: 0 }))
    render(<Ledger />)
    expect(await screen.findByText('这个时间范围内没有符合条件的流水')).toBeInTheDocument()
  })
})
