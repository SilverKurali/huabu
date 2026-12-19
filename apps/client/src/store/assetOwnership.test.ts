import { beforeEach, describe, expect, it, vi } from 'vitest'

import { validateAssets } from '@/api/client'

import { ASSET_VALIDATE_BATCH, ASSET_VALIDATE_LIMIT, confirmOwnedAssetIds } from './assetOwnership'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  validateAssets: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(validateAssets).mockReset()
})

describe('批量素材归属确认', () => {
  it('按 500 一批校验，返回确认拥有的 id 并去重', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids) => ids.map((id) => ({ id, kind: 'image' })))
    const ids = Array.from({ length: ASSET_VALIDATE_BATCH + 3 }, (_, i) => `asset-${i}`)
    const owned = await confirmOwnedAssetIds([...ids, 'asset-0'])

    expect(vi.mocked(validateAssets).mock.calls.map((call) => (call[0] as string[]).length))
      .toEqual([ASSET_VALIDATE_BATCH, 3])
    expect(owned).toHaveLength(ASSET_VALIDATE_BATCH + 3)
  })

  it('后端省略的 id 不算拥有（越权/文件丢失）', async () => {
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'mine', kind: 'image' }])
    const owned = await confirmOwnedAssetIds(['mine', 'someone-else'])
    expect(owned).toEqual(['mine'])
  })

  it('空输入不发请求', async () => {
    expect(await confirmOwnedAssetIds([])).toEqual([])
    expect(validateAssets).not.toHaveBeenCalled()
  })

  it('接口失败/无权限时返回 null（无法确认），由上层清空并提示', async () => {
    vi.mocked(validateAssets).mockRejectedValue(new Error('403 无权限'))
    expect(await confirmOwnedAssetIds(['a'])).toBeNull()
  })
})

describe('引用数量上限', () => {
  it('超过上限时按"无法确认"处理，不对畸形文件发起几十次请求', async () => {
    const ids = Array.from({ length: ASSET_VALIDATE_LIMIT + 1 }, (_, i) => `asset-${i}`)
    expect(await confirmOwnedAssetIds(ids)).toBeNull()
    expect(validateAssets).not.toHaveBeenCalled()
  })

  it('恰好在上限内仍然分批校验', async () => {
    vi.mocked(validateAssets).mockImplementation(async (batch) => batch.map((id) => ({ id, kind: 'image' })))
    const ids = Array.from({ length: ASSET_VALIDATE_LIMIT }, (_, i) => `asset-${i}`)
    const owned = await confirmOwnedAssetIds(ids)
    expect(owned).toHaveLength(ASSET_VALIDATE_LIMIT)
    expect(vi.mocked(validateAssets).mock.calls).toHaveLength(ASSET_VALIDATE_LIMIT / ASSET_VALIDATE_BATCH)
  })
})
