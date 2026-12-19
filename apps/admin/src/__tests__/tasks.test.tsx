import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Tasks from '../pages/Tasks'
import type { ConsoleTaskRow, TaskSummary } from '../api'

const TASKS: ConsoleTaskRow[] = [
  {
    id: 't1',
    user_id: 'u1',
    account: 'alice',
    model_id: 'gpt-4o-mini',
    model_uid: 'm2',
    provider: 'laozhang',
    phase: 'finalizing',
    wallet: 'paid',
    status: 'failed',
    credit_cost: 5,
    error_code: 'upstream_timeout',
    error_message: '上游 30s 超时，已自动换 Key 重试 1 次仍失败',
    created_at: '2026-10-31T09:00:00+08:00',
    finished_at: '2026-10-31T09:00:31+08:00',
    latency_ms: 31000,
    asset_id: null,
  },
  {
    id: 't2',
    user_id: 'u2',
    account: 'bob',
    model_id: 'agnes-free-image',
    model_uid: 'm3',
    provider: 'agnes',
    phase: 'finalizing',
    wallet: 'free',
    status: 'succeeded',
    credit_cost: 1,
    error_code: null,
    error_message: null,
    created_at: '2026-10-31T09:10:00+08:00',
    finished_at: '2026-10-31T09:10:04+08:00',
    latency_ms: 4200,
    asset_id: 'a1',
  },
]

const SUMMARY: TaskSummary = {
  status_counts: { succeeded: 1, failed: 1 },
  model_counts: [
    { model_id: 'gpt-4o-mini', count: 1 },
    { model_id: 'agnes-free-image', count: 1 },
  ],
  error_top: [{ error_code: 'upstream_timeout', count: 1 }],
  latency: { p50_ms: 4200, p95_ms: 31000, sample: 2 },
}

const api = vi.hoisted(() => ({
  adminTasks: vi.fn(),
  adminTaskSummary: vi.fn(),
  adminCancelTask: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  api.adminTasks.mockResolvedValue({ items: TASKS, total: 2, next_cursor: null })
  api.adminTaskSummary.mockResolvedValue(SUMMARY)
})

describe('任务日志：真接口 + 筛选 + 失败原因可复制', () => {
  it('首屏按默认时间窗（近 7 天）拉第一页，不带空筛选', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    const params = api.adminTasks.mock.calls[0][0] as Record<string, unknown>
    expect(params.size).toBe(20)
    // 默认时间窗 = 近 7 天：带日期区间，其余条件一律不出现在参数里
    // 预设窗口交给服务端算边界（列表与汇总共用同一个 window），客户端不再自己拼日期
    expect(params.window).toBe('7d')
    expect(params.date_from).toBeUndefined()
    expect(params.date_to).toBeUndefined()
    expect(params.q).toBeUndefined()
    expect(params.status).toBeUndefined()
    expect(params.wallet).toBeUndefined()
    expect(params.only_problem).toBeUndefined()
  })

  it('点钱包 chip 只带 wallet 参数', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.click(screen.getByRole('button', { name: '免费' }))
    await waitFor(() => {
      const last = api.adminTasks.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last.wallet).toBe('free')
    })
  })

  it('关键词搜索带上 q', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: 'bob' } })
    fireEvent.keyDown(screen.getByLabelText('搜索任务'), { key: 'Enter', code: 'Enter' })
    await waitFor(() => {
      const last = api.adminTasks.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last.q).toBe('bob')
    })
  })

  it('点「查询」按钮走同一个 apply：只发一次请求，参数与 Enter 相同', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    const before = api.adminTasks.mock.calls.length

    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }))

    await waitFor(() => {
      const last = api.adminTasks.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last.q).toBe('bob')
    })
    expect(api.adminTasks.mock.calls.length).toBe(before + 1)
  })

  it('一键复制失败原因', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.click(screen.getByLabelText('复制任务 t1 的失败原因'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TASKS[0].error_message))
  })

  it('详情里显示钱包、扣费与耗时', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])
    await screen.findByText('任务详情')
    expect(screen.getByText('免费通道')).toBeInTheDocument()
    expect(screen.getByText('31000 ms')).toBeInTheDocument()
  })

  it('抽屉内容自带 console-page 根边界，字段走本地标签/正文结构', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])
    await screen.findByText('任务详情')

    // Drawer portal 到 body：必须自带根类，局部 .console-page 规则才能命中
    const root = document.querySelector('.ant-drawer-body .console-page')
    expect(root).not.toBeNull()
    expect(root).toHaveClass('cp-detail-root')

    // 字段用本地的 label/value 结构（公共 KeyValue 的 12px inline 会盖掉 14px 正文）
    const labels = Array.from(document.querySelectorAll('.cp-field-label')).map((el) => el.textContent)
    expect(labels).toEqual(expect.arrayContaining(['任务号', '状态', '扣费', '耗时', '产物']))
    const value = Array.from(document.querySelectorAll('.cp-field-value')).find((el) => el.textContent?.includes('31000 ms'))
    expect(value).toBeTruthy()
  })

  it('耗时没有值时写 —，不出现裸 " ms"', async () => {
    api.adminTasks.mockResolvedValueOnce({
      items: [{ ...TASKS[0], latency_ms: null }],
      total: 1,
      next_cursor: null,
    })
    render(<Tasks />)
    await screen.findByText('alice')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0])
    await screen.findByText('任务详情')

    const values = Array.from(document.querySelectorAll('.cp-field-value')).map((el) => el.textContent ?? '')
    expect(values).toContain('—')
    expect(values.some((v) => v.trim() === 'ms' || v.trim() === 'null ms')).toBe(false)
  })

  it('空态与错误态都要有', async () => {
    api.adminTasks.mockResolvedValueOnce({ items: [], total: 0, next_cursor: null })
    const { unmount } = render(<Tasks />)
    // 空窗口不再给一张空白表格，而是给一句能看懂的话 + 一键放宽时间窗
    expect(await screen.findByTestId('tasks-empty-guide')).toHaveTextContent('近 7 天没有任务')
    unmount()

    api.adminTasks.mockRejectedValueOnce(new Error('接口未就绪'))
    render(<Tasks />)
    expect(await screen.findByText('接口未就绪')).toBeInTheDocument()
  })

  it('筛选条与状态分类统一收纳在 cp-filter-box 容器内', async () => {
    render(<Tasks />)
    await screen.findByText('alice')
    const box = document.querySelector('.cp-filter-box')
    expect(box).not.toBeNull()
    expect(box?.querySelector('.cp-kinds')).not.toBeNull()
    expect(box?.querySelector('.cp-filterbar')).not.toBeNull()
    expect(box?.querySelector('.cp-filters')).not.toBeNull()
  })
})

const RUNNING: ConsoleTaskRow = {
  ...TASKS[0],
  id: 't-run',
  status: 'pending',
  phase: 'queued',
  error_code: null,
  error_message: null,
  finished_at: null,
}

describe('任务日志：运营取消（审计 4-5）', () => {
  it('只有还在排队/运行的任务才给「取消」，已结束的没有', async () => {
    api.adminTasks.mockResolvedValue({ items: [RUNNING, ...TASKS], total: 3, next_cursor: null })
    render(<Tasks />)
    await screen.findAllByText('alice')

    expect(screen.getByTestId('task-cancel-t-run')).toBeInTheDocument()
    // 两条已结束的（failed / succeeded）都不该出现取消按钮
    expect(screen.queryByTestId('task-cancel-t1')).toBeNull()
    expect(screen.queryByTestId('task-cancel-t2')).toBeNull()
  })

  it('确认后真的调后端，并重拉列表与汇总', async () => {
    api.adminTasks.mockResolvedValue({ items: [RUNNING], total: 1, next_cursor: null })
    api.adminCancelTask.mockResolvedValue({
      ok: true, task_id: 't-run', user_id: 'u1', account: 'alice',
      status: 'failed', error_code: 'cancelled_by_user', refunded: 15,
    })
    render(<Tasks />)
    await screen.findByText('alice')
    const listCalls = api.adminTasks.mock.calls.length

    fireEvent.click(screen.getByTestId('task-cancel-t-run'))
    fireEvent.click(await screen.findByRole('button', { name: '取消任务' }))

    await waitFor(() => expect(api.adminCancelTask).toHaveBeenCalledWith('t-run'))
    // 取消成功后列表与汇总都重拉（状态、失败率、错误码 Top 会变）
    await waitFor(() => expect(api.adminTasks.mock.calls.length).toBeGreaterThan(listCalls))
    expect(await screen.findByText(/退回 15 积分/)).toBeInTheDocument()
  })

  it('已交给上游的 409 不冒充成功', async () => {
    api.adminTasks.mockResolvedValue({ items: [RUNNING], total: 1, next_cursor: null })
    const { ApiError } = await import('../api')
    api.adminCancelTask.mockRejectedValue(
      new ApiError('task_already_submitted', '已经交给上游', 409),
    )
    render(<Tasks />)
    await screen.findByText('alice')
    const listCalls = api.adminTasks.mock.calls.length

    fireEvent.click(screen.getByTestId('task-cancel-t-run'))
    fireEvent.click(await screen.findByRole('button', { name: '取消任务' }))

    expect(await screen.findByText(/已经交给上游/)).toBeInTheDocument()
    // 失败时不重拉列表：什么也没变，别制造"好像处理好了"的错觉
    expect(api.adminTasks.mock.calls.length).toBe(listCalls)
  })
})
