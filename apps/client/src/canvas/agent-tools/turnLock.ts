/**
 * 「这一轮对话正在跑」的锁 —— 必须活在组件外面。
 *
 * 为什么不能是组件本地 state：`SidePanel` 切到「大纲」标签时会把 `AgentPanel`
 * 整个卸载（`SidePanel.tsx:169` 的条件渲染），本地 state 跟着消失；切回「对话」
 * 时 `busy` 又是初始的 false，按钮重新可点 —— 于是第二轮和还在跑的第一轮并行，
 * **双扣积分**。实测记录见 `docs/verification/ux-walkthrough-2026-11-15.md`。
 *
 * 为什么不是 store：`store/canvas.ts` 本轮不归本摊改（导演台独占），
 * 所以用「按画布 id 键的模块级表」—— 生命周期与模块相同，跨卸载/重挂稳定。
 *
 * 三道保险，缺一个都会出事：
 * 1. `beginTurn` 返回 token，`endTurn` 必须带同一个 token 才生效 ——
 *    防止「上一轮的 finally 把下一轮的锁给解了」（僵尸超时后重开新轮的场景）。
 * 2. 僵尸兜底：锁活过 `STALE_TURN_MS` 自动释放。崩掉 / 页面挂起 / 某个
 *    `finally` 因异常路径没跑到时，按钮不能永远按不动 —— 用户得有出路。
 * 3. `isTurnRunning` 自己也算一遍时间，读到僵尸就地清掉。这样即便兜底定时器
 *    在后台标签页被节流（浏览器会这么做），重新渲染时也不会误判成"还在跑"。
 */

/** 一轮对话最多占用多久。10 分钟：超过这个时长按钮必须还回来，哪怕真在跑。 */
export const STALE_TURN_MS = 10 * 60 * 1000

/** 一轮对话的持有凭证。只有拿到它的人能解锁。 */
export type TurnToken = symbol

/** key 归一化：画布 id 为空（新画布还没落库）时统一落在一个默认槽位 */
export function turnKeyOf(canvasId: string | null | undefined): string {
  return canvasId || 'default'
}

/** key → 本轮开始时间 */
const startedAt = new Map<string, number>()
/** key → 当前持有者的 token */
const holders = new Map<string, TurnToken>()
/** key → 僵尸兜底定时器 */
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()

function notify() {
  for (const listener of [...listeners]) listener()
}

function clearTimer(key: string) {
  const timer = timers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(key)
  }
}

/** 就地清掉僵尸锁（不通知：调用点可能在 render 期间的 getSnapshot 里） */
function dropIfStale(key: string): boolean {
  const since = startedAt.get(key)
  if (since === undefined) return true
  if (Date.now() - since < STALE_TURN_MS) return false
  startedAt.delete(key)
  holders.delete(key)
  clearTimer(key)
  return true
}

/** 这个画布上有没有一轮对话在跑。**只读**，可在 render 里调用。 */
export function isTurnRunning(key: string): boolean {
  dropIfStale(key)
  return startedAt.has(key)
}

/**
 * 抢占这个画布上的一轮对话。
 *
 * @returns 拿到锁时返回凭证；已经有一轮在跑（或被僵尸占着未超时）时返回 `null`。
 */
export function beginTurn(key: string): TurnToken | null {
  if (!dropIfStale(key) && startedAt.has(key)) return null
  const token: TurnToken = Symbol(key)
  startedAt.set(key, Date.now())
  holders.set(key, token)
  clearTimer(key)
  timers.set(
    key,
    setTimeout(() => {
      // 僵尸兜底：真到这一步说明有人没解锁（崩溃 / 挂起 / 漏了 finally），
      // 宁可放开让用户重试，也不要让按钮永久禁用。
      timers.delete(key)
      if (holders.get(key) !== token) return
      startedAt.delete(key)
      holders.delete(key)
      notify()
    }, STALE_TURN_MS),
  )
  notify()
  return token
}

/**
 * 解锁。**必须带 beginTurn 给的 token**：上一轮的 `finally` 不能解掉下一轮的锁。
 *
 * @returns 这次调用是否真的释放了锁（不是持有者 / 已经释放 → false）
 */
export function endTurn(key: string, token: TurnToken | null | undefined): boolean {
  if (!token || holders.get(key) !== token) return false
  startedAt.delete(key)
  holders.delete(key)
  clearTimer(key)
  notify()
  return true
}

/** 强制释放（「新对话」按钮、测试清理）。不做 token 校验，只给明确意图的调用方用。 */
export function releaseTurn(key: string): void {
  const had = startedAt.delete(key)
  holders.delete(key)
  clearTimer(key)
  if (had) notify()
}

/**
 * 清空全部锁（测试用；不通知，避免跨用例串扰）。
 *
 * 故意**不动 `listeners`**：卸载由各组件的 unsubscribe 负责，
 * 在这里清掉会让还挂着的组件从此收不到通知（测试里就变成"静默不更新"的假绿）。
 */
export function resetTurnLocks(): void {
  for (const key of [...timers.keys()]) clearTimer(key)
  startedAt.clear()
  holders.clear()
}

/** 订阅锁变化（`useSyncExternalStore` 用） */
export function subscribeTurnLock(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
