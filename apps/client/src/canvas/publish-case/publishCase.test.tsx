import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  fetchCaseCatalog,
  publishCaseSubmission,
  type CaseCatalogPage,
  type CaseSubmission,
} from '@/api/client'

import { PublishCaseDialog } from './PublishCaseDialog'
import {
  PUBLISH_SUBMITTED_HINT,
  TAGS_TOO_MANY_HINT,
  TITLE_EMPTY_HINT,
  TITLE_MAX,
} from './publishCase'

/**
 * 「把这张画布发布为案例」的用例。
 *
 * 全部 mock `@/api/client`：服务端契约已冻结但实现还在并行开发，单测只钉客户端这一侧——
 * 校验先挡、错误码转中文、以及**提交成功不等于已上架**这句文案。
 */
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  fetchCaseCatalog: vi.fn(),
  publishCaseSubmission: vi.fn(),
}))

const TAGS = [
  { key: '短片剧集', label: '短片剧集', total: 119 },
  { key: '仿真人', label: '仿真人', total: 88 },
  { key: '漫剧', label: '漫剧', total: 40 },
  { key: '悬疑', label: '悬疑', total: 31 },
  { key: '都市', label: '都市', total: 27 },
  { key: '古风', label: '古风', total: 22 },
]

const pageOf = (): CaseCatalogPage => ({
  items: [],
  total: 0,
  page: 1,
  page_size: 1,
  tags: TAGS,
})

const submissionOf = (patch: Partial<CaseSubmission> = {}): CaseSubmission => ({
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

const fetchCatalog = vi.mocked(fetchCaseCatalog)
const publish = vi.mocked(publishCaseSubmission)

function renderDialog(canvasName = '我的短剧流程') {
  return render(
    <PublishCaseDialog
      projectId="proj-1"
      canvasId="canvas-1"
      canvasName={canvasName}
      onClose={() => {}}
    />,
  )
}

/** 等标签候选取回来（候选 chip 出现才算 ready） */
async function waitTags() {
  await screen.findByRole('button', { name: '短片剧集' })
}

beforeEach(() => {
  fetchCatalog.mockResolvedValue(pageOf())
  publish.mockResolvedValue(submissionOf())
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('PublishCaseDialog', () => {
  it('标题预填画布名，标签候选取自 GET /api/cases 的 tags，封面只说「用画布上第一张图」', async () => {
    renderDialog('我的短剧流程')

    expect(screen.getByLabelText('标题')).toHaveValue('我的短剧流程')
    await waitTags()
    expect(fetchCatalog).toHaveBeenCalledWith({ page: 1, page_size: 1 })
    expect(screen.getByRole('button', { name: '仿真人' })).toBeInTheDocument()
    expect(screen.getByText(/封面默认用画布上第一张图/)).toBeInTheDocument()
  })

  it('提交成功后只说「等待审核通过后才会出现在案例库」，不说已上架', async () => {
    renderDialog()
    await waitTags()

    fireEvent.click(screen.getByRole('button', { name: '短片剧集' }))
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }))

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1))
    // 请求体按契约写死：封面交给服务端挑
    expect(publish).toHaveBeenCalledWith({
      project_id: 'proj-1',
      canvas_id: 'canvas-1',
      title: '我的短剧流程',
      description: '',
      tags: ['短片剧集'],
      cover_asset_id: null,
    })

    expect(await screen.findByText(new RegExp(PUBLISH_SUBMITTED_HINT), { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText(/已上架/)).toBeNull()
    expect(screen.queryByText(/已发布/)).toBeNull()
  })

  it('标题太短：本地先挡，不发请求', async () => {
    renderDialog('一')
    await waitTags()

    fireEvent.click(screen.getByRole('button', { name: '短片剧集' }))
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(TITLE_EMPTY_HINT)
    expect(publish).not.toHaveBeenCalled()
  })

  it('标签最多 5 个：第 6 个点不上，并给出中文提示', async () => {
    renderDialog()
    await waitTags()

    for (const tag of TAGS.slice(0, 5)) {
      fireEvent.click(screen.getByRole('button', { name: tag.label }))
    }
    fireEvent.click(screen.getByRole('button', { name: '古风' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(TAGS_TOO_MANY_HINT)
    expect(screen.getByRole('button', { name: '古风' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(5)
  })

  it('workflow_too_small：翻成「至少 2 个节点 + 要有连线」的中文话术', async () => {
    publish.mockRejectedValueOnce(new ApiError('workflow_too_small', 'workflow too small', 422))
    renderDialog()
    await waitTags()

    fireEvent.click(screen.getByRole('button', { name: '短片剧集' }))
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('至少要 2 个节点')
    expect(alert).toHaveTextContent('连线')
    // 失败不能伪装成提交成功
    expect(screen.queryByText(new RegExp(PUBLISH_SUBMITTED_HINT))).toBeNull()
  })

  it('未知错误码：给中文兜底，并把原始码留在文案里', async () => {
    publish.mockRejectedValueOnce(new ApiError('quota_blocked', 'blocked', 403))
    renderDialog()
    await waitTags()

    fireEvent.click(screen.getByRole('button', { name: '短片剧集' }))
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('提交没成功')
    expect(alert).toHaveTextContent('quota_blocked')
  })

  it('标题输入框按契约限长 64 字以内', async () => {
    renderDialog()
    // 等标签请求落地再断言，避免测试结束后才 setState（act 警告）
    await waitTags()
    expect(screen.getByLabelText('标题')).toHaveAttribute('maxlength', String(TITLE_MAX))
  })
})
