import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import MarketView from './MarketView'

/**
 * 模板下架（审计 3-3）：作者本人能在详情里下架自己的模板，别人看不到这个按钮。
 *
 * 服务端 DELETE /api/templates/{id} 与客户端的 unpublishTemplate 早就在，
 * 但界面上没有任何入口——发出去的模板收不回来。
 */
const api = vi.hoisted(() => ({
  fetchTemplateCatalog: vi.fn(),
  fetchTemplateDetail: vi.fn(),
  copyTemplate: vi.fn(),
  likeTemplate: vi.fn(),
  unpublishTemplate: vi.fn(),
  me: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  ...api,
}))

const summary = (over: Record<string, unknown> = {}) => ({
  id: 'tpl-1',
  name: '我的短剧模板',
  description: '一套两集短剧',
  cover_asset_id: null,
  author: 'alice',
  like_count: 3,
  copy_count: 5,
  published_at: '2026-11-20T10:00:00+08:00',
  canvas_count: 2,
  ...over,
})

const detail = (over: Record<string, unknown> = {}) => ({
  ...summary(over),
  liked: false,
  snapshot: {},
})

beforeEach(() => {
  vi.clearAllMocks()
  api.me.mockResolvedValue({ id: 'u-alice', account: 'alice', role: 'user', credits: 0 })
  api.fetchAssetBlob.mockResolvedValue('blob:x')
  api.unpublishTemplate.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function openDetailOf(name = '我的短剧模板') {
  api.fetchTemplateCatalog.mockResolvedValue({ items: [summary()], total: 1 })
  api.fetchTemplateDetail.mockResolvedValue(detail())
  render(<MarketView />)
  fireEvent.click(await screen.findByText(name))
  return screen.findByRole('dialog', { name })
}

describe('模板下架', () => {
  it('作者本人能看到「下架」，且必须二次确认才真的调后端', async () => {
    await openDetailOf()

    fireEvent.click(await screen.findByTestId('unpublish-start'))
    expect(api.unpublishTemplate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('unpublish-confirm'))
    await waitFor(() => expect(api.unpublishTemplate).toHaveBeenCalledWith('tpl-1'))
    // 下架成功后对话框关闭，并给出结果说明
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '我的短剧模板' })).toBeNull())
    expect(await screen.findByText('已下架')).toBeInTheDocument()
  })

  it('取消确认不会误下架', async () => {
    await openDetailOf()
    fireEvent.click(await screen.findByTestId('unpublish-start'))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(api.unpublishTemplate).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '我的短剧模板' })).toBeInTheDocument()
  })

  it('别人的模板没有「下架」入口', async () => {
    api.fetchTemplateCatalog.mockResolvedValue({
      items: [summary({ author: 'bob' })],
      total: 1,
    })
    api.fetchTemplateDetail.mockResolvedValue(detail({ author: 'bob' }))
    render(<MarketView />)
    fireEvent.click(await screen.findByText('我的短剧模板'))
    await screen.findByRole('dialog', { name: '我的短剧模板' })

    expect(screen.queryByTestId('unpublish-start')).toBeNull()
  })
})
