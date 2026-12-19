/**
 * 任务看门狗（`task/canvasTaskWatch.ts`）的行为测试。
 *
 * 这些用例守的是 §1.2 的那条原则：**轮询不许依赖某个弹窗还挂不挂着**。
 * 用户在任何弹窗里点了生成、然后把弹窗关掉，画布必须自己把节点收回来。
 *
 * 断言里出现的 5000 / 60000 都是字面量，而不是 `TASK_WATCH_INTERVAL_MS`：
 * 拿被测常量当期望值的话，把常量改坏测试也照样绿。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startCanvasTaskWatch } from './canvasTaskWatch'

/** 造一个能手动触发的 document（只用到可见性监听这两个方法） */
function fakeDocumentTarget() {
  const listeners = new Map<string, () => void>()
  return {
    listeners,
    target: {
      addEventListener: (type: string, handler: () => void) => {
        listeners.set(type, handler)
      },
      removeEventListener: (type: string) => {
        listeners.delete(type)
      },
    } as unknown as Pick<Document, 'addEventListener' | 'removeEventListener'>,
    fire: (type: string) => listeners.get(type)?.(),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('startCanvasTaskWatch', () => {
  it('没有待回收任务时不挂心跳：一秒都不扫', () => {
    const reconcile = vi.fn()
    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => false,
      reconcile,
      visibilityTarget: null,
    })

    expect(reconcile).toHaveBeenCalledTimes(0)
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(60_000)
    expect(reconcile).toHaveBeenCalledTimes(0)
    stop()
  })

  it('挂载时已经有排队节点：先立刻扫一次，之后每 5 秒一拍', () => {
    let pending = true
    const reconcile = vi.fn()
    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => pending,
      reconcile,
      visibilityTarget: null,
    })

    // 挂载瞬间就扫：不能等第一个 5s 心跳
    expect(reconcile).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(4_999)
    expect(reconcile).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(reconcile).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(5_000)
    expect(reconcile).toHaveBeenCalledTimes(3)

    pending = false
    stop()
  })

  it('任务回收完之后心跳自己停掉，不再空转', () => {
    let pending = true
    const reconcile = vi.fn()
    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => pending,
      reconcile,
      visibilityTarget: null,
    })
    expect(reconcile).toHaveBeenCalledTimes(1)

    pending = false
    // 这一拍发现没活了：清掉定时器，不再 reconcile
    vi.advanceTimersByTime(5_000)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(60_000)
    expect(reconcile).toHaveBeenCalledTimes(1)
    stop()
  })

  it('「点了生成再把弹窗关掉」：store 一出现排队节点就立刻接管，不等 5 秒', () => {
    let pending = false
    let notify: (() => void) | null = null
    const reconcile = vi.fn()
    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => pending,
      reconcile,
      subscribe: (onChange) => {
        notify = onChange
        return () => {
          notify = null
        }
      },
      visibilityTarget: null,
    })

    // 开头没有活：不扫、不挂定时器
    expect(reconcile).toHaveBeenCalledTimes(0)
    expect(vi.getTimerCount()).toBe(0)

    // 弹窗里点了生成 → 节点被写成 queued + taskId → store 变化
    pending = true
    expect(notify).not.toBeNull()
    notify!()
    expect(reconcile).toHaveBeenCalledTimes(1)

    // 之后由心跳接着盯
    vi.advanceTimersByTime(5_000)
    expect(reconcile).toHaveBeenCalledTimes(2)

    stop()
  })

  it('页面在后台时跳过，回到前台立刻补扫一次', () => {
    let hidden = false
    let pending = true
    const reconcile = vi.fn()
    const { target, fire, listeners } = fakeDocumentTarget()

    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => pending,
      reconcile,
      isHidden: () => hidden,
      visibilityTarget: target,
    })

    expect(reconcile).toHaveBeenCalledTimes(1)

    hidden = true
    vi.advanceTimersByTime(15_000)
    // 后台三拍都不扫（后台 setTimeout 本来就会被浏览器压到分钟级，靠它保活不可靠）
    expect(reconcile).toHaveBeenCalledTimes(1)

    hidden = false
    expect(listeners.has('visibilitychange')).toBe(true)
    fire('visibilitychange')
    // 欠下的那一拍回前台立刻补，不干等下一个 5s
    expect(reconcile).toHaveBeenCalledTimes(2)

    pending = false
    stop()
  })

  it('stop() 之后彻底安静：定时器清空、退订、摘掉可见性监听', () => {
    let pending = true
    const reconcile = vi.fn()
    let unsubscribed = 0
    const { target, listeners } = fakeDocumentTarget()

    const stop = startCanvasTaskWatch({
      hasPendingTasks: () => pending,
      reconcile,
      subscribe: () => () => {
        unsubscribed += 1
      },
      visibilityTarget: target,
    })

    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(unsubscribed).toBe(1)
    expect(listeners.has('visibilitychange')).toBe(false)

    vi.advanceTimersByTime(60_000)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(pending).toBe(true)
  })
})
