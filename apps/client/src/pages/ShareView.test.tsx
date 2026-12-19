import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchShareComments,
  fetchShareMe,
  fetchShareProject,
  reportProject,
  type ShareProject,
} from '@/api/client'

import ShareView from './ShareView'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchShareProject: vi.fn(),
  fetchShareComments: vi.fn(),
  fetchShareMe: vi.fn(),
  favoriteSharedProject: vi.fn(),
  likeSharedProject: vi.fn(),
  postShareComment: vi.fn(),
  reportProject: vi.fn(),
}))

const project: ShareProject = {
  project_id: 'project-1',
  project_name: '公开项目',
  canvases: [],
  like_count: 0,
  favorite_count: 0,
  comment_count: 0,
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  vi.stubGlobal('prompt', vi.fn(() => null))
  vi.stubGlobal('alert', vi.fn())
  vi.mocked(fetchShareProject).mockReset().mockResolvedValue(project)
  vi.mocked(fetchShareComments).mockReset().mockResolvedValue([])
  vi.mocked(fetchShareMe).mockReset().mockResolvedValue({ liked: false, favorited: false })
  vi.mocked(reportProject).mockReset().mockResolvedValue({ id: 'report-1', status: 'pending' })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('ShareView 举报表单', () => {
  it('空原因不提交，有效原因 trim 后仍提交到原举报 API', async () => {
    render(<ShareView token="share-token" />)
    expect(await screen.findByRole('heading', { name: '公开项目' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '举报' }))

    const input = screen.getByRole('textbox', { name: '举报原因' })
    expect(screen.getByRole('dialog', { name: '举报项目' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '提交举报' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请填写举报原因')
    expect(reportProject).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '  侵权内容  ' } })
    fireEvent.click(screen.getByRole('button', { name: '提交举报' }))
    await waitFor(() => expect(reportProject).toHaveBeenCalledWith('project-1', '侵权内容'))
    expect(await screen.findByText('已提交举报，我们会尽快处理')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '举报项目' })).toBeNull())
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('举报失败显示服务端原文并保留原因供重试', async () => {
    vi.mocked(reportProject).mockRejectedValue(new Error('举报审核服务暂不可用'))
    render(<ShareView token="share-token" />)
    expect(await screen.findByRole('heading', { name: '公开项目' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '举报' }))
    const input = screen.getByRole('textbox', { name: '举报原因' })
    fireEvent.change(input, { target: { value: '其它：需要人工复核' } })
    fireEvent.click(screen.getByRole('button', { name: '提交举报' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('举报审核服务暂不可用')
    expect(input).toHaveValue('其它：需要人工复核')
    expect(screen.getByRole('dialog', { name: '举报项目' })).toBeInTheDocument()
    expect(screen.queryByText('已提交举报，我们会尽快处理')).toBeNull()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('评论加载失败显示错误提示与重试按钮，不伪装成还没有评论', async () => {
    vi.mocked(fetchShareComments)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce([])
    render(<ShareView token="share-token" />)
    expect(await screen.findByRole('heading', { name: '公开项目' })).toBeInTheDocument()
    expect(await screen.findByText('评论加载失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText('还没有评论')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('还没有评论')).toBeInTheDocument()
  })

  it('分享链接失效时提供返回入口而不是死胡同', async () => {
    vi.mocked(fetchShareProject).mockRejectedValue(new Error('not found'))
    render(<ShareView token="expired-token" />)
    expect(await screen.findByText('分享不存在或已失效')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回工作台' })).toBeInTheDocument()
  })
})
