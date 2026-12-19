import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Providers from '../pages/Providers'
import Recharges from '../pages/Recharges'
import { fmtTime } from '../format'

/**
 * 「供应商时间 / 充值时间不能绕过共享 formatter」的回归。
 *
 * 这两个页面原先各自写 `new Date(v).toLocaleString('zh-CN')`：后端返回的无偏移 ISO
 * 会被当成本地时间，东八区整体早 8 小时。这里断言页面渲染出来的就是 `fmtTime` 的结果，
 * 一旦有人改回就地 `new Date(...)`，这些用例立刻红。
 */

/** 后端真实形状：SQLite 读回丢 tz → 无偏移 ISO（UTC 语义） */
const NAIVE = '2026-10-30T17:14:10'

const api = vi.hoisted(() => ({
  getRecharges: vi.fn(),
  approveRecharge: vi.fn(),
  rejectRecharge: vi.fn(),
  getReceiptBlob: vi.fn(),
  getProviders: vi.fn(),
  getProviderKeys: vi.fn(),
  createProvider: vi.fn(),
  patchProvider: vi.fn(),
  deleteProvider: vi.fn(),
  probeProvider: vi.fn(),
  addProviderKey: vi.fn(),
  patchProviderKey: vi.fn(),
  deleteProviderKey: vi.fn(),
  getPlatformTemplates: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

beforeEach(() => {
  vi.clearAllMocks()
  api.getPlatformTemplates.mockResolvedValue([])
  api.getProviders.mockResolvedValue([])
  api.getProviderKeys.mockResolvedValue([])
})

describe('后端无偏移时间在页面上按 UTC 解释', () => {
  it('充值工单的提交时间用共享 formatter（不是就地 new Date）', async () => {
    api.getRecharges.mockResolvedValue([
      {
        id: 'r1',
        user_id: 'u1',
        account: 'alice',
        amount_cny: 50,
        credits: 5000,
        screenshot_key: null,
        note: null,
        status: 'pending',
        reject_reason: null,
        created_at: NAIVE,
        handled_at: null,
      },
    ])

    render(<Recharges />)
    await screen.findByText('alice')

    expect(screen.getByText(fmtTime(NAIVE))).toBeInTheDocument()
    // 旧的错误结果：把 17:14 当本地时间
    const naiveAsLocal = new Date(NAIVE).toLocaleString('zh-CN', { hour12: false })
    if (naiveAsLocal !== fmtTime(NAIVE)) {
      expect(screen.queryByText(naiveAsLocal)).not.toBeInTheDocument()
    }
  })

  it('供应商 Key 的最近使用时间用共享 formatter', async () => {
    api.getProviders.mockResolvedValue([
      {
        id: 'p1',
        name: '老张',
        adapter: 'chat_completions',
        base_url: 'https://api.example/v1',
        api_key_masked: 'sk-…abcd',
        has_key: true,
        enabled: true,
        rpm_limit: 10,
        notes: null,
        created_at: NAIVE,
      },
    ])
    api.getProviderKeys.mockResolvedValue([
      {
        id: 'k1',
        name: '默认',
        api_key_masked: 'sk-…abcd',
        enabled: true,
        fail_count: 0,
        cooldown_until: null,
        last_used_at: NAIVE,
        in_cooldown: false,
      },
    ])

    render(<Providers />)
    await screen.findByText('老张')

    // 展开 Key 面板才会渲染 last_used_at
    const { fireEvent } = await import('@testing-library/react')
    fireEvent.click(screen.getByText('Key（多账号）'))
    expect(await screen.findByText(fmtTime(NAIVE))).toBeInTheDocument()
  })
})
