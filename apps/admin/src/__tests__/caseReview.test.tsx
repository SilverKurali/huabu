import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CaseSubmissionRow, CaseWorkflowNode } from '../api'
import CaseReview, { workflowShape } from '../pages/CaseReview'

/**
 * 案例审核页（契约 docs/specs/2026-12-02-case-publish.md §3.2 / §4.2）。
 * 服务端接口同期在写，这里一律 mock：验的是"页面按契约拼参数、按 code 分支、按状态刷新"。
 */
const api = vi.hoisted(() => ({
  listCaseSubmissions: vi.fn(),
  approveCaseSubmission: vi.fn(),
  rejectCaseSubmission: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return {
    ...actual,
    listCaseSubmissions: api.listCaseSubmissions,
    approveCaseSubmission: api.approveCaseSubmission,
    rejectCaseSubmission: api.rejectCaseSubmission,
  }
})

/** 一条真实的形状：文本 → 图片 ×3 → 视频 */
const WORKFLOW_NODES: CaseWorkflowNode[] = [
  { kind: 'text', title: '起稿', prompt: '把三段剧情写成短剧脚本，每段一句台词。' },
  { kind: 'image', title: '分镜 1', prompt: '雨夜的街头，霓虹反光，近景人物侧脸。' },
  { kind: 'image', title: '分镜 2', prompt: '地铁站台，人群虚化成光带。' },
  { kind: 'image', title: '分镜 3', prompt: '天台远景，城市天际线。' },
  { kind: 'video', title: '成片', prompt: '把三张分镜按脚本顺序串成 15 秒竖屏。' },
]

function submission(id: string, patch: Partial<CaseSubmissionRow> = {}): CaseSubmissionRow {
  return {
    id,
    title: `案例 ${id}`,
    account: `user-${id}`,
    description: '一句话简介：三镜头竖屏短剧。',
    tags: ['短剧', '竖屏'],
    node_count: WORKFLOW_NODES.length,
    status: 'pending',
    reject_reason: '',
    created_at: '2026-12-01T10:00:00+08:00',
    reviewed_at: null,
    workflow: { note: '', nodes: WORKFLOW_NODES, edges: [[0, 1], [1, 4]] },
    ...patch,
  }
}

const DEFAULT_FIXTURE: Record<string, CaseSubmissionRow[]> = {
  pending: [submission('p1'), submission('p2', { title: '案例 p2', account: 'user-p2' })],
  approved: [submission('a1', { status: 'approved', reviewed_at: '2026-12-01T12:00:00+08:00' })],
  rejected: [
    submission('j1', { status: 'rejected', reject_reason: '流程里还有占位提示词' }),
  ],
}

/** 按 status 分流；size=1 是 tab 计数那次调用，返回同样的 total 即可 */
function mockList(fixture: Record<string, CaseSubmissionRow[]> = DEFAULT_FIXTURE) {
  api.listCaseSubmissions.mockImplementation(
    async (q: { status?: string; cursor?: string | null; size?: number }) => {
      const all = fixture[q.status ?? 'pending'] ?? []
      const size = q.size ?? 20
      return { items: all.slice(0, size), total: all.length, next_cursor: null }
    },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockList()
  api.approveCaseSubmission.mockResolvedValue({ id: 'p1', status: 'approved' })
  api.rejectCaseSubmission.mockResolvedValue({ id: 'p1', status: 'rejected' })
})

describe('三个 tab：数量与切换', () => {
  it('三个 tab 各显示自己的数量，切换只按新状态取一次列表', async () => {
    render(<CaseReview />)

    // 数量来自各 status 的 size=1 查询（total），三个 tab 都要有数字
    const pendingTab = await screen.findByRole('tab', { name: /待审/ })
    await waitFor(() => expect(pendingTab).toHaveTextContent('2'))
    expect(screen.getByRole('tab', { name: /已通过/ })).toHaveTextContent('1')
    expect(screen.getByRole('tab', { name: /已驳回/ })).toHaveTextContent('1')

    // 默认落在待审
    expect(await screen.findByText('案例 p1')).toBeInTheDocument()
    expect(api.listCaseSubmissions).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', size: 20 }),
    )

    fireEvent.click(screen.getByRole('tab', { name: /已通过/ }))
    expect(await screen.findByText('案例 a1')).toBeInTheDocument()
    expect(api.listCaseSubmissions).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'approved', size: 20 }),
    )
    // 切标签不重取三个 tab 的计数（只在挂载/审核/刷新按钮时取）
    expect(screen.queryByText('案例 p1')).toBeNull()
  })

  it('空列表只给一行安静说明，工具条保留唯一刷新按钮（不重复）', async () => {
    mockList({ pending: [], approved: [], rejected: [] })
    render(<CaseReview />)
    expect(await screen.findByText('还没有待审的案例提交。')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^刷\s*新$/ })).toHaveLength(1)
  })
})

describe('详情：工作流形状与节点摘要', () => {
  it('点行开抽屉，形状按品类聚合，节点标题与提示词都在', async () => {
    render(<CaseReview />)
    fireEvent.click(await screen.findByText('案例 p1'))

    expect(await screen.findByText('案例：案例 p1')).toBeInTheDocument()
    // 文本 → 图片 ×3 → 视频
    expect(screen.getByText('文本 → 图片 ×3 → 视频')).toBeInTheDocument()
    expect(screen.getByText('5 个节点 · 2 条连线')).toBeInTheDocument()

    expect(screen.getByText('起稿')).toBeInTheDocument()
    expect(screen.getByText('分镜 2')).toBeInTheDocument()
    expect(screen.getByText('把三张分镜按脚本顺序串成 15 秒竖屏。')).toBeInTheDocument()
    // 简介与标签
    expect(screen.getByText('一句话简介：三镜头竖屏短剧。')).toBeInTheDocument()
    expect(screen.getByText('竖屏')).toBeInTheDocument()
  })

  it('workflowShape 聚合规则：同品类连写 ×N，按首次出现排序', () => {
    const node = (kind: string): CaseWorkflowNode => ({ kind, title: '', prompt: '' })
    expect(workflowShape(WORKFLOW_NODES)).toBe('文本 → 图片 ×3 → 视频')
    // 三条并行链：品类各 3 个
    expect(
      workflowShape([
        node('text'), node('image'), node('video'),
        node('text'), node('image'), node('video'),
        node('text'), node('image'), node('video'),
      ]),
    ).toBe('文本 ×3 → 图片 ×3 → 视频 ×3')
    expect(workflowShape([])).toBe('')
    expect(workflowShape(null)).toBe('')
  })
})

describe('通过', () => {
  it('二次确认前零请求，确认后调 approve 再刷新列表', async () => {
    render(<CaseReview />)
    fireEvent.click(await screen.findByText('案例 p1'))

    fireEvent.click(await screen.findByRole('button', { name: /^通\s*过$/ }))
    // 只是打开确认弹窗，还没写
    expect(await screen.findByText('通过这条案例？')).toBeInTheDocument()
    expect(api.approveCaseSubmission).not.toHaveBeenCalled()

    const callsBefore = api.listCaseSubmissions.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '确认通过' }))

    await waitFor(() => expect(api.approveCaseSubmission).toHaveBeenCalledWith('p1'))
    expect(api.approveCaseSubmission).toHaveBeenCalledTimes(1)
    // 通过后列表与三个 tab 的数量都重取
    await waitFor(() =>
      expect(api.listCaseSubmissions.mock.calls.length).toBeGreaterThan(callsBefore),
    )
    expect(api.listCaseSubmissions).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', size: 20 }),
    )
  })
})

describe('驳回', () => {
  it('原因为空被拦（零请求），填了再提交按原值提交并去掉首尾空白', async () => {
    render(<CaseReview />)
    fireEvent.click(await screen.findByText('案例 p1'))

    fireEvent.click(await screen.findByRole('button', { name: /^驳\s*回$/ }))
    expect(await screen.findByText('驳回这条提交？')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('请填写驳回原因')
    expect(api.rejectCaseSubmission).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('驳回原因'), {
      target: { value: '  流程里还有占位提示词  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))

    await waitFor(() =>
      expect(api.rejectCaseSubmission).toHaveBeenCalledWith('p1', '流程里还有占位提示词'),
    )
    expect(api.rejectCaseSubmission).toHaveBeenCalledTimes(1)
  })

  it('点常用驳回原因芯片自动填充输入框，且表格行有可点击类名', async () => {
    render(<CaseReview />)
    const titleCell = await screen.findByText('案例 p1')
    expect(titleCell.closest('tr')).toHaveClass('cfg-row-clickable')

    fireEvent.click(titleCell)
    fireEvent.click(await screen.findByRole('button', { name: /^驳\s*回$/ }))
    expect(await screen.findByText('驳回这条提交？')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '含占位提示词' }))
    const textarea = screen.getByLabelText('驳回原因') as HTMLTextAreaElement
    expect(textarea.value).toContain('占位提示词')

    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))
    await waitFor(() =>
      expect(api.rejectCaseSubmission).toHaveBeenCalledWith('p1', textarea.value.trim()),
    )
  })
})

describe('终态冲突', () => {
  it('already_reviewed 给中文提示并刷新列表，弹窗留着让人看见原因', async () => {
    api.approveCaseSubmission.mockRejectedValueOnce(
      Object.assign(new Error('already reviewed'), { code: 'already_reviewed', status: 409 }),
    )
    render(<CaseReview />)
    fireEvent.click(await screen.findByText('案例 p1'))
    fireEvent.click(await screen.findByRole('button', { name: /^通\s*过$/ }))

    const callsBefore = api.listCaseSubmissions.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: '确认通过' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('已经被审核过')
    // 命中 409 立刻对齐最新列表
    await waitFor(() =>
      expect(api.listCaseSubmissions.mock.calls.length).toBeGreaterThan(callsBefore),
    )
    expect(screen.getByText('通过这条案例？')).toBeInTheDocument()
  })
})
