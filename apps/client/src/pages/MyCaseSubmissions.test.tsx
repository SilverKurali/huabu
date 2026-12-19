import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, deleteCaseSubmission, listMyCaseSubmissions, type CaseSubmission } from '@/api/client'

import { EMPTY_HINT, MyCaseSubmissions } from './MyCaseSubmissions'

/**
 * 「我发布的案例」用例。
 *
 * 接口全部 mock：服务端 `/api/cases/submissions/*` 与客户端并行开发。
 * 断言重点：三种状态的中文徽标、驳回理由必须可见、撤回要二次确认且成功后行当场消失。
 */
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  listMyCaseSubmissions: vi.fn(),
  deleteCaseSubmission: vi.fn(),
}))

const list = vi.mocked(listMyCaseSubmissions)
const remove = vi.mocked(deleteCaseSubmission)

const itemOf = (patch: Partial<CaseSubmission> = {}): CaseSubmission => ({
  id: 'sub-1',
  title: '我的短剧流程',
  description: '',
  tags: ['短片剧集'],
  status: 'pending',
  workflow: null,
  node_count: 4,
  created_at: '2026-12-02T10:00:00',
  reject_reason: '',
  ...patch,
})

beforeEach(() => {
  list.mockResolvedValue([])
  remove.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('MyCaseSubmissions', () => {
  it('三种状态各自渲染成中文徽标：审核中 / 已上架 / 未通过', async () => {
    list.mockResolvedValue([
      itemOf({ id: 'a', title: '审核中的', status: 'pending' }),
      itemOf({ id: 'b', title: '已上架的', status: 'approved' }),
      itemOf({ id: 'c', title: '被驳回的', status: 'rejected', reject_reason: '流程太单薄' }),
    ])

    render(<MyCaseSubmissions />)

    expect(await screen.findByTestId('mc-status-a')).toHaveTextContent('审核中')
    expect(screen.getByTestId('mc-status-b')).toHaveTextContent('已上架')
    expect(screen.getByTestId('mc-status-c')).toHaveTextContent('未通过')
  })

  it('驳回理由必须看得见，否则作者不知道该改哪儿', async () => {
    list.mockResolvedValue([
      itemOf({ id: 'c', status: 'rejected', reject_reason: '两个节点之间没有连线' }),
    ])

    render(<MyCaseSubmissions />)

    const reason = await screen.findByTestId('mc-reason-c')
    expect(reason).toHaveTextContent('未通过原因：两个节点之间没有连线')
  })

  it('撤回要二次确认：先弹确认框，确认后调接口并把整行移除', async () => {
    list.mockResolvedValue([itemOf({ id: 'sub-1', title: '待撤回的' })])

    render(<MyCaseSubmissions />)
    fireEvent.click(await screen.findByRole('button', { name: '撤回「待撤回的」' }))

    // 只是点了撤回：还没发请求
    expect(remove).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('撤回「待撤回的」？')

    fireEvent.click(screen.getByRole('button', { name: '撤回' }))

    await waitFor(() => expect(remove).toHaveBeenCalledWith('sub-1'))
    await waitFor(() => expect(screen.queryByTestId('mc-row-sub-1')).toBeNull())
    expect(screen.getByText(EMPTY_HINT)).toBeInTheDocument()
  })

  it('撤回失败：留在列表里，并把中文原因显示在弹窗错误行', async () => {
    list.mockResolvedValue([itemOf({ id: 'sub-1', title: '撤不掉的' })])
    remove.mockRejectedValueOnce(new ApiError('not_found', 'gone', 404))

    render(<MyCaseSubmissions />)
    fireEvent.click(await screen.findByRole('button', { name: '撤回「撤不掉的」' }))
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))

    expect(await screen.findByText('这条发布已经不在了，刷新一下列表。')).toBeInTheDocument()
    expect(screen.getByTestId('mc-row-sub-1')).toBeInTheDocument()
  })

  it('一条都没有时只给一行安静的空态说明', async () => {
    list.mockResolvedValue([])

    render(<MyCaseSubmissions />)

    expect(await screen.findByText(EMPTY_HINT)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /撤回/ })).toBeNull()
  })

  it('加载失败不伪装成空列表：给错误行和重试', async () => {
    list.mockRejectedValueOnce(new Error('500'))

    render(<MyCaseSubmissions />)

    expect(await screen.findByRole('alert')).toHaveTextContent('500')
    expect(screen.queryByText(EMPTY_HINT)).toBeNull()

    list.mockResolvedValueOnce([itemOf({ id: 'sub-9' })])
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('mc-row-sub-9')).toBeInTheDocument()
  })
})
