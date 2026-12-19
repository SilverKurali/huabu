import { useEffect } from 'react'

import { refreshBalances, type BalanceSnapshot, type FreeWalletDto } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

/**
 * 双钱包（付费 + 每日免费）的**唯一定时刷新控制器**。
 *
 * 为什么需要它：画布页原先只在 mount 时拉一次余额。页面从 06:59 一直开到 07:00，
 * `free_wallet.window_open` 还是 false、免费余额还是 0，`walletGate` 一直禁用，
 * 用户必须手动刷新才能拿到当天额度；反过来跨午夜时还会继续显示已经过期的 39 分。
 *
 * 规则：
 * - 按服务端快照里的 `grant_at` / `expires_at` 排下一次刷新，边界后 1s 再拉
 *   （避开服务端"到点才发放"的毫秒误差）；
 * - 窗口 focus / visibilitychange 恢复可见时立刻补一次（锁屏、切标签回来）；
 * - 低频兜底（{@link WALLET_FALLBACK_MS}）：休眠、断网、系统时钟跳变错过边界，
 *   最多这么久补一次；刷新失败也用这个间隔重试；
 * - 复用 `refreshBalances` 的 token/服务器/乱序保护：它返回 null（失败、换号、
 *   换服务器、过期响应）时**保留现有余额**，绝不抹成 0；
 * - 任何情况下相邻两次自动刷新至少隔 {@link WALLET_RETRY_MS}，失败则退到兜底间隔，
 *   不存在 0ms 连打；卸载时清 timer + 摘监听器。
 *
 * 只在一处注册：TopBar 在整个画布页只有一个实例，别放进每个节点。
 */

/** 低频兜底间隔，也是刷新失败后的重试间隔 */
export const WALLET_FALLBACK_MS = 5 * 60_000
/** 边界之后再拉，避开服务端发放的毫秒级误差 */
export const WALLET_BOUNDARY_GRACE_MS = 1_000
/** 相邻两次自动刷新的最小间隔（防 0ms 连打） */
export const WALLET_RETRY_MS = 2_000
/** 连续这么多次"该换快照却还是旧快照"后转低频兜底（服务端时钟慢时不打机关枪） */
export const WALLET_STALE_LIMIT = 5

/** setTimeout 的 32 位上限，超过会立刻触发 */
const MAX_TIMER_MS = 2 ** 31 - 1

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 快照是否"已经过时、现在就该刷新"，返回它变成过时的时刻。
 *
 * - 快照说窗口开着，但 `expires_at` 已过 → 界面还在展示过期额度（跨午夜）；
 * - 快照说窗口关着，但 `grant_at` 已过 → 今天的额度已经发了，本地还是 0（06:59→07:00）。
 *
 * 这两个就是"页面一直开着错过边界"的全部入口。
 */
export function walletDueAt(
  wallet: FreeWalletDto | null | undefined,
  now: number,
): number | null {
  if (!wallet) return null
  const grant = timestamp(wallet.grant_at)
  const expires = timestamp(wallet.expires_at)
  if (wallet.window_open && expires !== null && expires <= now) return expires
  if (!wallet.window_open && grant !== null && grant <= now) return grant
  return null
}

/**
 * 下一次自动刷新的延迟（毫秒）。纯函数，测试与排障直接调它。
 *
 * 取「下一边界（grant/expires 中最近的未来时刻）」与「低频兜底」的较小值：
 * 边界很远时也会每 {@link WALLET_FALLBACK_MS} 校一次，兜住休眠/断网/时钟跳变。
 */
export function nextWalletRefreshDelay(
  wallet: FreeWalletDto | null | undefined,
  now: number,
): number {
  const due = walletDueAt(wallet, now)
  if (due !== null) return Math.max(0, due + WALLET_BOUNDARY_GRACE_MS - now)

  const grant = timestamp(wallet?.grant_at)
  const expires = timestamp(wallet?.expires_at)
  const future = [grant, expires].filter((t): t is number => t !== null && t > now)
  if (future.length === 0) return WALLET_FALLBACK_MS

  const boundary = Math.min(...future) + WALLET_BOUNDARY_GRACE_MS - now
  return Math.min(Math.max(boundary, WALLET_BOUNDARY_GRACE_MS), WALLET_FALLBACK_MS)
}

/** 过时快照的指纹：刷新前后一样，说明"该换快照却还是旧的" */
function staleKey(wallet: FreeWalletDto | null | undefined, now: number): string | null {
  if (walletDueAt(wallet, now) === null) return null
  return `${wallet?.window_open}|${wallet?.grant_at}|${wallet?.expires_at}|${wallet?.balance}`
}

/**
 * 只有边界字段变化才值得重排：窗口状态 / 日期桶 / 发放与失效时刻。
 * 余额数字变化（消费、充值）不改变边界，重排只会白闪一次定时器。
 */
function boundaryKey(wallet: FreeWalletDto | null | undefined): string {
  if (!wallet) return 'none'
  return `${wallet.window_open}|${wallet.day}|${wallet.grant_at}|${wallet.expires_at}`
}

/** 在画布页的顶层（TopBar）挂一次即可。 */
export function useWalletRefresh(): void {
  const setBalances = useCanvasStore((s) => s.setBalances)

  useEffect(() => {
    let timer: number | null = null
    let alive = true
    let inFlight = false
    let lastAutoAt = 0
    let staleAttempts = 0

    function clearTimer() {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    function arm(delay: number) {
      clearTimer()
      if (!alive) return
      timer = window.setTimeout(() => {
        void run()
      }, Math.min(Math.max(0, delay), MAX_TIMER_MS))
    }

    function schedule() {
      if (!alive) return
      const now = Date.now()
      const wallet = useCanvasStore.getState().freeWallet
      const due = walletDueAt(wallet, now) !== null
      // 服务端还没跟上（时钟慢/请求失败）时不要每 2s 打一次，直接转低频兜底
      if (due && staleAttempts >= WALLET_STALE_LIMIT) {
        arm(WALLET_FALLBACK_MS)
        return
      }
      const delay = nextWalletRefreshDelay(wallet, now)
      // 到点该拉时也至少隔 WALLET_RETRY_MS，杜绝 0ms 连打
      const floor = due ? Math.max(0, lastAutoAt + WALLET_RETRY_MS - now) : 0
      arm(Math.max(delay, floor))
    }

    async function run() {
      timer = null
      if (!alive) return
      if (inFlight) {
        schedule()
        return
      }
      inFlight = true
      const before = staleKey(useCanvasStore.getState().freeWallet, Date.now())
      lastAutoAt = Date.now()
      let snap: BalanceSnapshot | null = null
      try {
        snap = await refreshBalances()
      } finally {
        inFlight = false
      }
      if (!alive) return
      if (snap) {
        setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
        const after = staleKey(useCanvasStore.getState().freeWallet, Date.now())
        staleAttempts = before !== null && before === after ? staleAttempts + 1 : 0
        schedule()
        return
      }
      // 失败 / 换号 / 换服务器 / 过期响应：保留现有余额，转低频兜底重试
      staleAttempts = 0
      arm(WALLET_FALLBACK_MS)
    }

    /** 用户回到页面：立刻补一次（不额外加节流，已有 inFlight 去重） */
    function nudge() {
      if (!alive || inFlight) return
      clearTimer()
      void run()
    }

    function onVisibility() {
      if (document.visibilityState === 'visible') nudge()
    }

    schedule()
    window.addEventListener('focus', nudge)
    document.addEventListener('visibilitychange', onVisibility)
    // 首帧常常还没有钱包快照（CanvasPage 的 /api/me 是异步的），那时只能先排兜底；
    // 快照一到、或手动刷新/充值把钱包换成新日期，必须立刻按新边界重排，否则会错过
    // 07:00 / 午夜（例如 mount 时无快照 → 排了 5 分钟 → 变成 07:04 才刷新）。
    // 这里只重排，**不碰 staleAttempts**：否则每次对象更新都会重置连击计数，
    // 服务端时钟滞后时又会退回 0ms 连打。
    const unsubscribe = useCanvasStore.subscribe((state, prev) => {
      if (!alive) return
      if (boundaryKey(state.freeWallet) === boundaryKey(prev.freeWallet)) return
      schedule()
    })
    return () => {
      alive = false
      clearTimer()
      unsubscribe()
      window.removeEventListener('focus', nudge)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [setBalances])
}
