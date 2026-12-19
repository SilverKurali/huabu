import { act } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { refreshBalances, type FreeWalletDto } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import {
  WALLET_BOUNDARY_GRACE_MS,
  WALLET_FALLBACK_MS,
  nextWalletRefreshDelay,
  useWalletRefresh,
  walletDueAt,
} from './useWalletRefresh'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  refreshBalances: vi.fn(),
}))

function wallet(patch: Partial<FreeWalletDto> = {}): FreeWalletDto {
  return {
    balance: 40,
    daily_grant: 40,
    day: '2026-10-31',
    timezone: 'Asia/Shanghai',
    window_open: true,
    grant_at: '2026-10-31T07:00:00+08:00',
    expires_at: '2026-11-01T00:00:00+08:00',
    ...patch,
  }
}

function at(iso: string): number {
  return Date.parse(iso)
}

function Harness() {
  useWalletRefresh()
  return null
}

function mount() {
  return render(<Harness />)
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(refreshBalances).mockReset()
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    dirty: false,
    credits: 0,
    freeCredits: 39,
    freeWallet: wallet({ balance: 39 }),
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('跨边界自动刷新', () => {
  it('页面从 23:59 开到午夜：过期额度刷成 0 并关闭窗口', async () => {
    vi.setSystemTime(at('2026-10-31T23:59:00+08:00'))
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 12,
      freeCredits: 0,
      freeWallet: wallet({
        balance: 0,
        window_open: false,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      }),
    })
    mount()
    // 不 mount 即刷（mount 刷新仍由 CanvasPage 负责，这里只管边界）
    expect(refreshBalances).not.toHaveBeenCalled()

    await advance(60_000 + WALLET_BOUNDARY_GRACE_MS + 1)

    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    const state = useCanvasStore.getState()
    expect(state.freeCredits).toBe(0)
    expect(state.freeWallet?.window_open).toBe(false)
    expect(state.credits).toBe(12)
  })

  it('页面从 06:59 开到 07:00：免费额度自动 0 → 40，闸门恢复', async () => {
    vi.setSystemTime(at('2026-11-01T06:59:00+08:00'))
    useCanvasStore.setState({
      freeCredits: 0,
      freeWallet: wallet({
        balance: 0,
        window_open: false,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      }),
    })
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 12,
      freeCredits: 40,
      freeWallet: wallet({
        balance: 40,
        window_open: true,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      }),
    })
    mount()
    expect(refreshBalances).not.toHaveBeenCalled()

    await advance(60_000 + WALLET_BOUNDARY_GRACE_MS + 1)

    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    const state = useCanvasStore.getState()
    expect(state.freeCredits).toBe(40)
    expect(state.freeWallet?.window_open).toBe(true)
    expect(state.freeWallet?.day).toBe('2026-11-01')
  })
})

describe('回到前台补一次', () => {
  it('visibilitychange 恢复可见与 window focus 都会刷新', async () => {
    vi.setSystemTime(at('2026-10-31T12:00:00+08:00'))
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 20,
      freeCredits: 40,
      freeWallet: wallet(),
    })
    mount()
    expect(refreshBalances).not.toHaveBeenCalled()

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().credits).toBe(20)

    vi.mocked(refreshBalances).mockClear()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
  })

  it('后台标签（不可见）的 visibilitychange 不刷新', async () => {
    vi.setSystemTime(at('2026-10-31T12:00:00+08:00'))
    mount()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(refreshBalances).not.toHaveBeenCalled()
  })
})

describe('失败与卸载', () => {
  it('刷新返回 null 时保留现有余额，且不会 0ms 连打', async () => {
    // 快照说窗口开着但已过午夜：属于"该刷新"状态
    vi.setSystemTime(at('2026-11-01T00:00:30+08:00'))
    useCanvasStore.setState({
      freeCredits: 39,
      freeWallet: wallet({
        balance: 39,
        window_open: true,
        grant_at: '2026-10-31T07:00:00+08:00',
        expires_at: '2026-11-01T00:00:00+08:00',
      }),
    })
    vi.mocked(refreshBalances).mockResolvedValue(null)

    mount()
    await advance(1)
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    // 余额与窗口状态原样保留，绝不抹成 0
    expect(useCanvasStore.getState().freeCredits).toBe(39)
    expect(useCanvasStore.getState().freeWallet?.window_open).toBe(true)

    // 1 秒内不重试
    await advance(1_000)
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)

    // 退到低频兜底才再试
    await advance(WALLET_FALLBACK_MS)
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(2)
  })

  it('卸载后清掉 timer 与监听器，不再刷新', async () => {
    vi.setSystemTime(at('2026-10-31T12:00:00+08:00'))
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 1,
      freeCredits: 40,
      freeWallet: wallet(),
    })
    const { unmount } = mount()
    unmount()

    await advance(WALLET_FALLBACK_MS * 2)
    expect(refreshBalances).not.toHaveBeenCalled()

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    })
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(refreshBalances).not.toHaveBeenCalled()
  })
})

describe('挂载后异步才拿到钱包', () => {
  it('挂载时 freeWallet 为 null，异步 setBalances 带来临近 grant_at 也要按边界刷新', async () => {
    // 06:59:29 进页面：首帧还没有钱包快照（CanvasPage 的 /api/me 还没回来）
    vi.setSystemTime(at('2026-11-01T06:59:29+08:00'))
    useCanvasStore.setState({ freeCredits: 0, freeWallet: null })
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 0,
      freeCredits: 40,
      freeWallet: wallet({
        balance: 40,
        window_open: true,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      }),
    })
    mount()
    expect(refreshBalances).not.toHaveBeenCalled()

    // 异步快照回来了：窗口还关着，grant_at 只剩 31 秒 —— 必须按它会重排
    await act(async () => {
      useCanvasStore.getState().setBalances(
        0,
        0,
        wallet({
          balance: 0,
          window_open: false,
          day: '2026-11-01',
          grant_at: '2026-11-01T07:00:00+08:00',
          expires_at: '2026-11-02T00:00:00+08:00',
        }),
      )
    })

    // 若只在挂载时排了 5 分钟兜底，这里一句都不会调；正确实现应正好在 07:00 后到点
    await advance(31_000 + WALLET_BOUNDARY_GRACE_MS + 1)
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().freeCredits).toBe(40)
    expect(useCanvasStore.getState().freeWallet?.window_open).toBe(true)
  })

  it('手动刷新/充值把钱包写回 store（日期变化）后也重排边界', async () => {
    // 首帧没有快照：先排的是 5 分钟兜底
    vi.setSystemTime(at('2026-11-01T06:55:00+08:00'))
    useCanvasStore.setState({ freeCredits: 0, freeWallet: null })
    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 3,
      freeCredits: 40,
      freeWallet: wallet({
        balance: 40,
        window_open: true,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      }),
    })
    mount()

    // 4 分钟内什么都不该发生（还是兜底窗口里）
    await advance(4 * 60_000)
    expect(refreshBalances).not.toHaveBeenCalled()

    // 用户在 06:59:10 手动刷新/充值回补：store 换成了带临近边界的快照
    vi.setSystemTime(at('2026-11-01T06:59:10+08:00'))
    await act(async () => {
      useCanvasStore.getState().setBalances(
        3,
        0,
        wallet({
          balance: 0,
          window_open: false,
          day: '2026-11-01',
          grant_at: '2026-11-01T07:00:00+08:00',
          expires_at: '2026-11-02T00:00:00+08:00',
        }),
      )
    })

    // 50 秒后到 07:00，必须按新快照的边界刷新，而不是等原来的 5 分钟兜底
    await advance(50_000 + WALLET_BOUNDARY_GRACE_MS + 1)
    expect(vi.mocked(refreshBalances)).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().freeCredits).toBe(40)
  })

  it('服务端时钟滞后时连续旧快照不会 0ms 连打（对象更新不重置 staleAttempts）', async () => {
    // 本地已 07:00:00，服务端还在 06:59:59：每次刷新都回同一个"窗口关着"的旧快照对象
    vi.setSystemTime(at('2026-11-01T07:00:00+08:00'))
    const staleWallet = () =>
      wallet({
        balance: 0,
        window_open: false,
        day: '2026-11-01',
        grant_at: '2026-11-01T07:00:00+08:00',
        expires_at: '2026-11-02T00:00:00+08:00',
      })
    useCanvasStore.setState({ freeCredits: 0, freeWallet: null })
    vi.mocked(refreshBalances).mockImplementation(async () => ({
      credits: 0,
      freeCredits: 0,
      freeWallet: staleWallet(),
    }))
    mount()
    await act(async () => {
      useCanvasStore.getState().setBalances(0, 0, staleWallet())
    })

    // 头 10 秒内最多 6 次（首次 + 5 次按 2s 节流的重试），绝不是每 tick 一次
    await advance(10_500)
    const burst = vi.mocked(refreshBalances).mock.calls.length
    expect(burst).toBeGreaterThanOrEqual(4)
    expect(burst).toBeLessThanOrEqual(6)

    // 达到上限后退到低频兜底：接下来 30 秒一次都不打
    await advance(30_000)
    expect(vi.mocked(refreshBalances).mock.calls.length).toBe(burst)

    // 兜底间隔到了才再试一次
    await advance(WALLET_FALLBACK_MS)
    expect(vi.mocked(refreshBalances).mock.calls.length).toBe(burst + 1)
  })
})

describe('边界计算（纯函数）', () => {
  it('午夜后快照仍是开着的旧额度 → 立即该刷新', () => {
    const now = at('2026-11-01T00:00:05+08:00')
    const stale = wallet({
      window_open: true,
      expires_at: '2026-11-01T00:00:00+08:00',
    })
    expect(walletDueAt(stale, now)).toBe(at('2026-11-01T00:00:00+08:00'))
    expect(nextWalletRefreshDelay(stale, now)).toBe(0)
  })

  it('07:00 之前窗口关着、发放时刻在未来 → 排到 07:00 后 1s', () => {
    const now = at('2026-11-01T06:59:00+08:00')
    const closed = wallet({
      balance: 0,
      window_open: false,
      day: '2026-11-01',
      grant_at: '2026-11-01T07:00:00+08:00',
      expires_at: '2026-11-02T00:00:00+08:00',
    })
    expect(walletDueAt(closed, now)).toBeNull()
    expect(nextWalletRefreshDelay(closed, now)).toBe(60_000 + WALLET_BOUNDARY_GRACE_MS)
  })

  it('休眠醒来已是白天（发放时刻已过但仍显示关闭）→ 立即该刷新', () => {
    const now = at('2026-11-01T09:00:00+08:00')
    const closed = wallet({
      balance: 0,
      window_open: false,
      day: '2026-11-01',
      grant_at: '2026-11-01T07:00:00+08:00',
      expires_at: '2026-11-02T00:00:00+08:00',
    })
    expect(walletDueAt(closed, now)).not.toBeNull()
  })

  it('边界很远或没有快照时被低频兜底封顶', () => {
    const now = at('2026-10-31T08:00:00+08:00')
    expect(nextWalletRefreshDelay(wallet(), now)).toBe(WALLET_FALLBACK_MS)
    expect(nextWalletRefreshDelay(null, now)).toBe(WALLET_FALLBACK_MS)
    expect(nextWalletRefreshDelay(undefined, now)).toBe(WALLET_FALLBACK_MS)
  })
})
