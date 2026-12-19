/**
 * 画布任务看门狗：**轮询不许依赖某个弹窗还挂不挂着**。
 *
 * 病因（`docs/verification/ux-walkthrough-2026-11-15.md` §1.2）：节点上写着
 * `status: 'queued'` + `taskId`，而唯一会去问服务端的自动回收器 `reconcileLoadedTasks()`
 * 只在 `loadFromServer()` 末尾被调一次。于是用户在「拍摄参数」/「局部重绘」里点了生成、
 * 又把弹窗关掉（取消按钮在 saving 期间可点），那个节点就再没人管——任务在服务端早跑完了，
 * 画布上永远转圈，直到用户刷新页面。
 *
 * 修法：把"扫一遍挂着 taskId 的节点 → 逐个对账"这件事从"加载时做一次"改成
 * "画布开着就一直盯着"。**漏斗只有一个**：本模块只负责决定「什么时候扫」，
 * 扫的动作永远是 `reconcileLoadedTasks()`（含 per-taskId 去重与退避轮询），
 * 不给任何弹窗各写一份。
 *
 * 刻意做成依赖注入（`hasPendingTasks` / `reconcile` / `subscribe` 都由调用方传）：
 * - 本模块不 import store，避免 `store/canvas.ts → task/ → canvas/reconcileTasks →
 *   store/canvas.ts` 的循环依赖；
 * - 定时器、可见性都能在测试里替换，不需要真等 5 秒。
 *
 * 语义：
 * - 有待回收任务时：**先立刻扫一次**（用户关弹窗后毫秒级就有人接管），之后按
 *   `intervalMs` 重复扫；
 * - 没有待回收任务时：**不挂定时器**（空闲页面不产生任何心跳）；
 * - 页面不可见时跳过这一拍 —— 后台标签页的 `setTimeout` 会被浏览器压到分钟级，
 *   靠它保活不可靠，恢复可见时补一次立即扫；
 * - `stop()` 之后彻底安静（清定时器 + 退订 + 摘监听）。
 */

/** 扫描间隔：节点状态回写本来就是"秒级可见"的体验，5s 一拍够了 */
export const TASK_WATCH_INTERVAL_MS = 5000

export interface CanvasTaskWatchDeps {
  /** 当前画布还有没有"挂着 taskId 且状态仍是 queued/running"的节点 */
  hasPendingTasks: () => boolean
  /** 扫一遍并对账（生产实现恒为 `reconcileLoadedTasks()`） */
  reconcile: () => void
  /** 订阅 store 变化；返回退订函数 */
  subscribe?: (onChange: () => void) => () => void
  /** 页面是否在后台（默认读 `document.visibilityState`） */
  isHidden?: () => boolean
  /** 放在 document 上监听可见性恢复（测试里可传 null 关掉） */
  visibilityTarget?: Pick<Document, 'addEventListener' | 'removeEventListener'> | null
  intervalMs?: number
}

function defaultIsHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function defaultVisibilityTarget(): Pick<Document, 'addEventListener' | 'removeEventListener'> | null {
  return typeof document === 'undefined' ? null : document
}

/**
 * 挂上看门狗。返回 `stop()`；重复调用 `startCanvasTaskWatch` 由调用方保证只有一处
 * （生产代码里是 `loadFromServer`），本模块不做单例——单例会把"谁都没停它"这类
 * 泄漏藏起来，测试里也不好隔离。
 */
export function startCanvasTaskWatch(deps: CanvasTaskWatchDeps): () => void {
  const intervalMs = deps.intervalMs ?? TASK_WATCH_INTERVAL_MS
  const isHidden = deps.isHidden ?? defaultIsHidden
  const visibilityTarget = deps.visibilityTarget === undefined
    ? defaultVisibilityTarget()
    : deps.visibilityTarget

  let timer: ReturnType<typeof setInterval> | null = null
  let stopped = false

  const clearTimer = () => {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  /** 立刻扫一次（用户刚关掉弹窗时，接管要快，不能等下一个 5s）；返回是否真的扫了 */
  const scanNow = (): boolean => {
    if (stopped || isHidden()) return false
    if (!deps.hasPendingTasks()) {
      clearTimer()
      return false
    }
    deps.reconcile()
    return true
  }

  const tick = () => {
    if (stopped) return
    if (isHidden()) return
    if (!deps.hasPendingTasks()) {
      // 任务都回收完了：停掉心跳，空闲页面不留定时器
      clearTimer()
      return
    }
    deps.reconcile()
  }

  const ensureTimer = () => {
    if (stopped || timer !== null) return
    timer = setInterval(tick, intervalMs)
  }

  /** store 每变一次就判一次：有待回收任务就把心跳拉起来，没有就收掉 */
  const onChange = () => {
    if (stopped) return
    if (!deps.hasPendingTasks()) {
      clearTimer()
      return
    }
    const firstPending = timer === null
    ensureTimer()
    // 从"没有"变成"有"的这一拍要立刻扫：这正是「点了生成 → 关掉弹窗」那一刻
    if (firstPending) scanNow()
  }

  const onVisibility = () => {
    if (stopped || isHidden()) return
    if (!deps.hasPendingTasks()) {
      clearTimer()
      return
    }
    // 后台标签页的 setTimeout 被浏览器压到分钟级，"欠"下的那几拍回前台立刻补一次，
    // 不能干等下一个 5s（用户切回来就是盯着那个转圈的节点）
    ensureTimer()
    scanNow()
  }

  const unsubscribe = deps.subscribe?.(onChange) ?? (() => {})
  visibilityTarget?.addEventListener('visibilitychange', onVisibility)
  // 挂载瞬间也判一次：画布是带 pending 节点加载进来的话，心跳要立刻起来
  onChange()

  return () => {
    stopped = true
    clearTimer()
    unsubscribe()
    visibilityTarget?.removeEventListener('visibilitychange', onVisibility)
  }
}
