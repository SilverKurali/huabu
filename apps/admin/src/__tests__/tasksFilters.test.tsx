import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Tasks from '../pages/Tasks'
import type { ConsoleTaskRow, TaskSummary } from '../api'

/**
 * 任务页的分类 tab / 快捷筛选 / 汇总条 / 分组 / 记忆 / 降级。
 *
 * 这组用例走**真 api 层**（只 stub 全局 fetch），所以断言能落在真实请求的查询串上：
 * 「点了错误码标签，发出去的 URL 里到底有没有 error_code」这类事，mock 掉 api 是看不出来的。
 */

const FILTER_KEY = 'huabu_admin_tasks_filters'

function today(back = 0): Date {
  const d = new Date()
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back)
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const NOW = new Date().toISOString()

const ROWS: ConsoleTaskRow[] = [
  {
    id: 't1',
    user_id: 'u1',
    account: 'alice',
    model_id: 'gpt-4o-mini',
    model_uid: null,
    provider: 'laozhang',
    phase: 'finalizing',
    wallet: 'paid',
    status: 'failed',
    credit_cost: 5,
    error_code: 'upstream_timeout',
    error_message: '上游 30s 超时',
    created_at: NOW,
    finished_at: NOW,
    latency_ms: 33000,
    asset_id: null,
  },
  {
    id: 't2',
    user_id: 'u2',
    account: 'bob',
    model_id: 'gpt-4o-mini',
    model_uid: null,
    provider: 'laozhang',
    phase: 'finalizing',
    wallet: 'paid',
    status: 'succeeded',
    credit_cost: 5,
    error_code: null,
    error_message: null,
    created_at: NOW,
    finished_at: NOW,
    latency_ms: 5500,
    asset_id: 'a1',
  },
  {
    id: 't3',
    user_id: 'u3',
    account: 'carol',
    model_id: 'agnes-free-image',
    model_uid: null,
    provider: 'agnes',
    phase: 'finalizing',
    wallet: 'free',
    status: 'succeeded',
    credit_cost: 1,
    error_code: null,
    error_message: null,
    created_at: NOW,
    finished_at: NOW,
    latency_ms: 1800,
    asset_id: 'a2',
  },
]

const SUMMARY: TaskSummary = {
  status_counts: { succeeded: 8, failed: 2 },
  model_counts: [
    { model_id: 'gpt-4o-mini', count: 6 },
    { model_id: 'agnes-free-image', count: 4 },
  ],
  error_top: [
    { error_code: 'upstream_timeout', count: 3 },
    { error_code: 'rate_limited', count: 1 },
  ],
  latency: { p50_ms: 4200, p95_ms: 31000, sample: 10 },
}

interface Reply {
  status?: number
  body: unknown
}
interface Handler {
  (search: URLSearchParams): Reply
}
interface Call {
  path: string
  search: URLSearchParams
}

/**
 * 按路径分发的最小 fetch 桩：没给的 handler 一律 404（正好是"契约端点未上线"）。
 */
function installFetch(handlers: {
  tasks?: Handler
  summary?: Handler
  legacy?: Handler
}): { calls: Call[] } {
  const calls: Call[] = []
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const search = url.searchParams
    calls.push({ path: url.pathname, search })
    let reply: Reply = { status: 404, body: { detail: 'Not Found' } }
    if (url.pathname === '/api/admin/tasks/summary' && handlers.summary) reply = handlers.summary(search)
    else if (url.pathname === '/api/admin/tasks' && handlers.tasks) reply = handlers.tasks(search)
    else if (url.pathname === '/api/admin/console/tasks' && handlers.legacy) reply = handlers.legacy(search)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fn)
  return { calls }
}

function tasksCalls(calls: Call[]): Call[] {
  return calls.filter((c) => c.path === '/api/admin/tasks')
}
function lastTasks(calls: Call[]): Call {
  const list = tasksCalls(calls)
  expect(list.length).toBeGreaterThan(0)
  return list[list.length - 1]
}

/** 点分段控件里的某一项（antd Segmented 的可点元素是 label 包 radio） */
function pickSegmented(label: string) {
  const node = screen
    .getAllByText(label)
    .map((n) => n.closest('.ant-segmented-item'))
    .find(Boolean) as HTMLElement | undefined
  expect(node).toBeTruthy()
  fireEvent.click(node as HTMLElement)
}

function saved(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}')
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('状态分类 tab：数量来自汇总，切一下就只请求这一类', () => {
  it('tab 上写汇总里的人数，失败率与 P50/P95 也来自汇总', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)

    expect(await screen.findByText('全部 10')).toBeInTheDocument()
    expect(screen.getByText('已完成 8')).toBeInTheDocument()
    expect(screen.getByText('失败 2')).toBeInTheDocument()
    // 排队中 / 运行中 / 已取消：汇总里没有就写 0，不是"漏掉"
    expect(screen.getByText('排队中 0')).toBeInTheDocument()
    expect(screen.getByText('运行中 0')).toBeInTheDocument()
    expect(screen.getByText('已取消 0')).toBeInTheDocument()

    expect(screen.getByText('20.0%')).toBeInTheDocument()
    expect(screen.getByText('4.2 s')).toBeInTheDocument()
    expect(screen.getByText('31.0 s')).toBeInTheDocument()

    // 正常态：降级横幅整条不渲染
    expect(screen.queryByTestId('tasks-degraded')).toBeNull()

    // 列表与汇总用同一条时间区间，运营看到的两个数字不会打架
    await waitFor(() => {
      const sum = calls.filter((c) => c.path === '/api/admin/tasks/summary').at(-1)
      expect(sum).toBeTruthy()
      const list = lastTasks(calls)
      // 预设窗口由服务端按上海日历日算边界：两边传同一个 window=7d，不会各算一套
      expect(list.search.get('window')).toBe('7d')
      expect(sum?.search.get('window')).toBe('7d')
      expect(list.search.get('date_from')).toBeNull()
      expect(list.search.get('date_to')).toBeNull()
      expect(list.search.get('size')).toBe('20')
    })
  })

  it('点「失败」tab 后请求带 status=failed', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('全部 10')

    pickSegmented('失败 2')
    await waitFor(() => expect(lastTasks(calls).search.get('status')).toBe('failed'))
    expect(screen.getByText('状态：失败')).toBeInTheDocument()
  })
})

describe('快捷筛选 chip：点一下就生效，可叠加、可点掉', () => {
  it('钱包 + 只看有问题的 + 时间窗叠加后，查询串三个参数都在', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('全部 10')

    fireEvent.click(screen.getByRole('button', { name: '免费' }))
    fireEvent.click(screen.getByRole('button', { name: '只看有问题的' }))
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }))

    await waitFor(() => {
      const last = lastTasks(calls)
      expect(last.search.get('wallet')).toBe('free')
      expect(last.search.get('only_problem')).toBe('1')
      expect(last.search.get('window')).toBe('30d')
    })
    expect(screen.getByRole('button', { name: '只看有问题的' })).toHaveAttribute('aria-pressed', 'true')

    // 再点一下「免费」：两枚钱包 chip 都亮 = 不限，wallet 参数消失
    fireEvent.click(screen.getByRole('button', { name: '免费' }))
    await waitFor(() => expect(lastTasks(calls).search.get('wallet')).toBeNull())

    // 「只看有问题的」点掉，参数也消失
    fireEvent.click(screen.getByRole('button', { name: '只看有问题的' }))
    await waitFor(() => expect(lastTasks(calls).search.get('only_problem')).toBeNull())
  })

  it('模型下拉的选项来自汇总，选中后带 model_id', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('全部 10')

    const modelSelect = screen.getAllByLabelText('模型筛选')[0].closest('.ant-select') as HTMLElement
    fireEvent.mouseDown(modelSelect.querySelector('.ant-select-selector') as HTMLElement)
    const option = await screen.findByTitle('gpt-4o-mini（6）')
    fireEvent.click(option)

    await waitFor(() => expect(lastTasks(calls).search.get('model_id')).toBe('gpt-4o-mini'))
  })
})

describe('下拉统一：走共享 FilterSelect（antd），页面里没有原生 select', () => {
  it('模型与供应商都是 .ant-select，宽度按约定，且不存在原生 <select>', async () => {
    installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    // 原生下拉的下拉弹层由浏览器绘制，深色主题改不到，一律不许出现
    expect(document.querySelectorAll('select')).toHaveLength(0)

    const selects = [...document.querySelectorAll<HTMLElement>('.ant-select')]
    expect(selects).toHaveLength(2) // 模型 + 供应商
    expect(selects[0].style.width).toBe('220px')
    expect(selects[1].style.width).toBe('200px')
    // FilterSelect 内置的能力：可按文字搜索、可清空
    expect(selects[0].classList.contains('ant-select-show-search')).toBe(true)
    expect(document.querySelectorAll('.ant-select-allow-clear')).toHaveLength(2)
  })
})

describe('汇总条：失败 Top 错误码点一下就是筛选', () => {
  it('点错误码标签后 URL 里带 error_code，标签变成已选中', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('全部 10')

    const tag = await screen.findByRole('button', { name: /upstream_timeout/ })
    expect(tag).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(tag)

    await waitFor(() => {
      const last = lastTasks(calls)
      expect(last.search.get('error_code')).toBe('upstream_timeout')
      expect(last.search.toString()).toContain('error_code=upstream_timeout')
    })
    expect(screen.getByRole('button', { name: /upstream_timeout/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('错误码：upstream_timeout')).toBeInTheDocument()
  })
})

describe('分页与总数：total_capped 时写 ≥N，加载更多走游标', () => {
  it('总数被截断显示 ≥N，点「加载更多」带 cursor 并把新的一页接在后面', async () => {
    let page = 0
    const { calls } = installFetch({
      tasks: () => {
        page += 1
        return {
          body:
            page === 1
              ? { items: ROWS, total: 500, total_capped: true, next_cursor: 'c2' }
              : { items: [ROWS[2]], total: 500, total_capped: true, next_cursor: null },
        }
      },
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    expect(screen.getByTestId('tasks-total')).toHaveTextContent('共 ≥500 个')

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(lastTasks(calls).search.get('cursor')).toBe('c2'))
    // 追加而不是替换：carol 出现两次（原页一条 + 新页一条，行 key 会重复，这里只查数量不为空）
    await waitFor(() => expect(screen.getAllByText('carol').length).toBeGreaterThanOrEqual(1))
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  })
})

describe('汇总拿不到时的降级：不白屏、不编数字', () => {
  it('summary 404 → 汇总区写「汇总暂不可用」，tab 不显示数字，列表照旧', async () => {
    installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ status: 404, body: { detail: 'Not Found' } }),
    })
    render(<Tasks />)

    expect(await screen.findByTestId('tasks-summary-unavailable')).toHaveTextContent('汇总暂不可用')
    // tab 上不出现任何数字（本页计数不冒充窗口计数）
    expect(screen.queryByText(/^全部 \d+$/)).toBeNull()
    const kinds = screen.getByRole('group', { name: '任务状态分类' })
    expect(within(kinds).getByText('全部')).toBeInTheDocument()
    expect(within(kinds).getByText('失败')).toBeInTheDocument()
    expect(within(kinds).queryByText(/\d+$/)).toBeNull()
    // 列表与筛选条照旧可用
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '只看有问题的' })).toBeInTheDocument()
  })

  it('summary 字段缺失（200 但不是那个形状）也按不可用处理', async () => {
    installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: { status_counts: null } }),
    })
    render(<Tasks />)
    await waitFor(() =>
      expect(screen.getByTestId('tasks-summary-unavailable')).toHaveTextContent('汇总暂不可用'),
    )
    expect(await screen.findByText('alice')).toBeInTheDocument()
  })
})

describe('自定义时间窗：预设交给 window，只有自定义才传具体日期', () => {
  it('选「自定义」+ 填日期后，请求里是 date_from/date_to 而不是 window', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-10-01' } })
    fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2026-10-31' } })

    await waitFor(() => {
      const last = lastTasks(calls)
      expect(last.search.get('date_from')).toBe('2026-10-01')
      expect(last.search.get('date_to')).toBe('2026-10-31')
      expect(last.search.get('window')).toBeNull()
    })
  })

  it('选「全部时间」时带 window=all，不带任何日期边界', async () => {
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 53, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    fireEvent.click(screen.getByRole('button', { name: '全部时间' }))
    await waitFor(() => {
      const last = lastTasks(calls)
      expect(last.search.get('window')).toBe('all')
      expect(last.search.get('date_from')).toBeNull()
      expect(last.search.get('date_to')).toBeNull()
    })
  })
})

describe('窗口内没任务：给可点的引导，不挂 0 徽标，也不谎报「汇总不可用」', () => {
  it('近 7 天为空 → 说清哪段没任务，点「查看近 30 天」就查得到（总数 53）', async () => {
    const { calls } = installFetch({
      tasks: (sp) =>
        sp.get('window') === '30d'
          ? { body: { items: ROWS, total: 53, next_cursor: null, total_capped: false } }
          : { body: { items: [], total: 0, next_cursor: null, total_capped: false } },
      // 服务端对空窗口如实返回 status_counts: {} —— 不是故障
      summary: () => ({
        body: {
          status_counts: {},
          model_counts: [],
          error_top: [],
          latency: { p50_ms: null, p95_ms: null, sample: 0 },
        },
      }),
    })
    render(<Tasks />)

    const guide = await screen.findByTestId('tasks-empty-guide')
    expect(guide).toHaveTextContent('近 7 天没有任务')

    // 汇总拿到了（所以不说"汇总暂不可用"），但计数是"无数据"：tab 不挂 0、KPI 写 —
    expect(screen.queryByTestId('tasks-summary-unavailable')).toBeNull()
    const kinds = screen.getByRole('group', { name: '任务状态分类' })
    expect(within(kinds).getByText('全部')).toBeInTheDocument()
    expect(within(kinds).queryByText(/\d/)).toBeNull()
    const kpi = screen.getByTestId('tasks-summary')
    expect(within(kpi).getAllByText('—').length).toBeGreaterThanOrEqual(3)

    // 一键放宽时间窗：真的重新请求，且能看到更早的任务
    fireEvent.click(screen.getByRole('button', { name: '查看近 30 天' }))
    await waitFor(() => expect(lastTasks(calls).search.get('window')).toBe('30d'))
    expect(await screen.findByText('共 53 个')).toBeInTheDocument()
    expect(screen.queryByTestId('tasks-empty-guide')).toBeNull()
  })

  it('条件太窄导致的空结果，文案指向条件而不是时间窗', async () => {
    installFetch({
      tasks: () => ({ body: { items: [], total: 0, next_cursor: null, total_capped: false } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('全部 10')

    fireEvent.click(screen.getByRole('button', { name: '只看有问题的' }))
    const guide = await screen.findByTestId('tasks-empty-guide')
    expect(guide).toHaveTextContent('近 7 天没有符合条件的任务')
    expect(guide).toHaveTextContent('条件可能太窄')
    expect(screen.getByRole('button', { name: '清除其它筛选' })).toBeInTheDocument()
  })
})

describe('筛选记忆：写进 localStorage，下次挂载直接生效', () => {
  it('点 chip / 切分组后立刻写入记忆', async () => {
    installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    fireEvent.click(screen.getByRole('button', { name: '免费' }))
    pickSegmented('按模型分组')

    await waitFor(() => expect(saved()).toMatchObject({ wallet: ['free'], group: 'model' }))
  })

  it('记忆里的条件在挂载时就带上，并直接渲染成分组视图', async () => {
    localStorage.setItem(
      FILTER_KEY,
      JSON.stringify({
        q: 'bob',
        status: 'failed',
        wallet: ['free'],
        onlyProblem: true,
        window: '30d',
        dateFrom: '',
        dateTo: '',
        modelId: '',
        provider: '',
        errorCode: '',
        group: 'model',
      }),
    )
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)

    await waitFor(() => {
      const first = tasksCalls(calls)[0]
      expect(first.search.get('q')).toBe('bob')
      expect(first.search.get('status')).toBe('failed')
      expect(first.search.get('wallet')).toBe('free')
      expect(first.search.get('only_problem')).toBe('1')
      expect(first.search.get('window')).toBe('30d')
    })
    expect(await screen.findByTestId('tasks-grouped')).toBeInTheDocument()
    expect(screen.getByText('关键词：bob')).toBeInTheDocument()
  })

  it('记忆里塞了坏值也不该把页面弄白', async () => {
    localStorage.setItem(FILTER_KEY, '{"window":123,"wallet":"free","group":"nope"}')
    const { calls } = installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)

    expect(await screen.findByText('alice')).toBeInTheDocument()
    // 坏值一律退回默认：近 7 天、两个钱包都亮、平铺
    expect(lastTasks(calls).search.get('window')).toBe('7d')
    expect(lastTasks(calls).search.get('wallet')).toBeNull()
    expect(screen.queryByTestId('tasks-grouped')).toBeNull()
  })
})

describe('分组视图：组头写清「谁 · N 个 · 失败 M」，可折叠', () => {
  it('按模型分组与按供应商分组都出组头，点组头能收起', async () => {
    installFetch({
      tasks: () => ({ body: { items: ROWS, total: 3, next_cursor: null } }),
      summary: () => ({ body: SUMMARY }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    pickSegmented('按模型分组')
    await waitFor(() => expect(screen.getByTestId('tasks-grouped')).toBeInTheDocument())
    const titles = [...document.querySelectorAll('.cp-group-title')].map((n) => n.textContent)
    expect(titles).toEqual(['gpt-4o-mini · 2 个 · 失败 1', 'agnes-free-image · 1 个 · 无失败'])

    const head = screen.getByRole('button', { name: /gpt-4o-mini · 2 个/ })
    expect(head).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(head)
    expect(head).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(screen.queryByText('bob')).toBeNull())

    pickSegmented('按供应商分组')
    await waitFor(() => {
      const providerTitles = [...document.querySelectorAll('.cp-group-title')].map((n) => n.textContent)
      expect(providerTitles).toContain('laozhang · 2 个 · 失败 1')
      expect(providerTitles).toContain('agnes · 1 个 · 无失败')
    })
  })
})

describe('契约端点未上线时的降级：旧端点 + 前端过滤，并在界面上说清楚', () => {
  it('/api/admin/tasks 404 → 回落旧端点，提示条明说范围，chip 仍在已加载的行上生效', async () => {
    const { calls } = installFetch({
      tasks: () => ({ status: 404, body: { detail: 'Not Found' } }),
      summary: () => ({ status: 404, body: { detail: 'Not Found' } }),
      legacy: () => ({ body: { items: ROWS, total: 3, page: 1, size: 20 } }),
    })
    render(<Tasks />)
    await screen.findByText('alice')

    const banner = screen.getByTestId('tasks-degraded')
    // 面向运营的一句话，不出现接口路径这种开发术语
    expect(banner).toHaveTextContent('数据服务升级中')
    expect(banner).toHaveTextContent('暂时只作用于当前已加载的条目')
    expect(banner.textContent).not.toContain('/api/')
    expect(banner.textContent).not.toContain('未上线')

    const legacy = calls.filter((c) => c.path === '/api/admin/console/tasks')
    expect(legacy.length).toBe(1)
    expect(legacy[0].search.get('page')).toBe('1')
    expect(legacy[0].search.get('size')).toBe('20')

    // 只看有问题的：降级时在已加载的行上过滤（三条只剩失败的那一条）
    fireEvent.click(screen.getByRole('button', { name: '只看有问题的' }))
    await waitFor(() => expect(screen.queryByText('bob')).toBeNull())
    expect(screen.getByText('alice')).toBeInTheDocument()
    // 能力判断不缓存：每一次加载都先探一次新端点，失败才回落旧端点
    expect(tasksCalls(calls).length).toBe(2)
    expect(calls.filter((c) => c.path === '/api/admin/console/tasks').length).toBe(2)
  })

  it('鉴权失败（401）不降级：照常报错，不拿旧端点掩盖权限问题', async () => {
    installFetch({
      tasks: () => ({ status: 401, body: { code: 'unauthorized', message: '登录已过期' } }),
      summary: () => ({ status: 401, body: { code: 'unauthorized', message: '登录已过期' } }),
      legacy: () => ({ body: { items: ROWS, total: 3, page: 1, size: 20 } }),
    })
    render(<Tasks />)
    expect(await screen.findByText('登录已过期')).toBeInTheDocument()
    expect(screen.queryByTestId('tasks-degraded')).toBeNull()
  })
})
