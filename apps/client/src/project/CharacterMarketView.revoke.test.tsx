import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CharacterMarketView from './CharacterMarketView'

/**
 * 收回自己分享的角色（审计 3-3 之三）。
 *
 * 服务端 DELETE /api/community/characters/{id} 一直在（只认本人），但界面上没有入口：
 * 分享出去的角色只能一直挂在角色库里。
 */
const api = vi.hoisted(() => ({
  fetchCharacterCatalog: vi.fn(),
  fetchCharacterDetail: vi.fn(),
  redeemCharacter: vi.fn(),
  deleteCharacterAsset: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  ...api,
}))

const item = (over: Record<string, unknown> = {}) => ({
  id: 'char-1',
  name: '女主角·林小满',
  description: '都市短剧女主',
  owner_id: 'u-alice',
  author: 'alice',
  price: 0,
  currency: 'free' as const,
  donation_percent: 0,
  status: 'available' as const,
  copy_count: 2,
  published_at: '2026-11-20T10:00:00+08:00',
  ...over,
})

const detail = (over: Record<string, unknown> = {}) => ({
  ...item(over),
  setting: '28 岁，都市白领',
  ref_asset_ids: [],
  voice: '',
  remaining: null,
  total_quantity: null,
  expires_at: null,
  owned: true,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchCharacterCatalog.mockResolvedValue({ items: [item()], total: 1, page: 1, page_size: 24 })
  api.fetchCharacterDetail.mockResolvedValue(detail())
  api.deleteCharacterAsset.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function openDetail() {
  render(<CharacterMarketView />)
  fireEvent.click(await screen.findByText('女主角·林小满'))
  return screen.findByRole('dialog', { name: '女主角·林小满' })
}

describe('收回分享的角色', () => {
  it('自己的角色有「收回」，必须二次确认才真删', async () => {
    await openDetail()

    fireEvent.click(await screen.findByTestId('revoke-start'))
    expect(api.deleteCharacterAsset).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('revoke-confirm'))
    await waitFor(() => expect(api.deleteCharacterAsset).toHaveBeenCalledWith('char-1'))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '女主角·林小满' })).toBeNull(),
    )
    expect(await screen.findByText('已收回')).toBeInTheDocument()
  })

  it('取消确认不会误收回', async () => {
    await openDetail()
    fireEvent.click(await screen.findByTestId('revoke-start'))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(api.deleteCharacterAsset).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '女主角·林小满' })).toBeInTheDocument()
  })

  it('别人的角色没有「收回」入口', async () => {
    api.fetchCharacterDetail.mockResolvedValue(detail({ owned: false, author: 'bob' }))
    await openDetail()
    expect(screen.queryByTestId('revoke-start')).toBeNull()
  })
})
