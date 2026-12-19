/**
 * §1.2 的**接线**测试：看门狗真的挂在画布上，不是只有模块单测漂亮。
 *
 * 模块测试只能证明"给了它任务它会扫"，证明不了"画布加载后它被装上去了"。
 * 而 §1.2 的原始病根恰恰在接线：`reconcileLoadedTasks()` 只在 `loadFromServer()`
 * 末尾被调一次，之后没有任何人再问服务端。所以这里从 `loadFromServer()` 进，
 * 用一个**没有挂任何弹窗**的过程断言：5 秒后又会自己去对账一次。
 *
 * 变异验证：把 `loadFromServer` 里那段 `startCanvasTaskWatch(...)` 删掉，本文件必红。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/canvas/reconcileTasks', () => ({ reconcileLoadedTasks: vi.fn() }))
vi.mock('@/api/client', async (original) => {
  const actual = await original<typeof import('@/api/client')>()
  return { ...actual, listModels: vi.fn(async () => []) }
})

import type { CanvasState } from '@/api/client'

const { reconcileLoadedTasks } = await import('@/canvas/reconcileTasks')
const { useCanvasStore } = await import('@/store/canvas')

/** 一个"服务端说这个节点还在排队"的画布 */
function queuedCanvasState(taskId: string | null) {
  return {
    canvas_id: 'canvas-1',
    name: '测试画布',
    version: 3,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: 'img-1',
        kind: 'image',
        title: '封面',
        x: 0,
        y: 0,
        status: 'queued',
        params: {},
        task_id: taskId,
      },
    ],
    edges: [],
    groups: [],
  }
}

const EMPTY_CANVAS: CanvasState = {
  canvas_id: 'canvas-empty',
  name: '空画布',
  version: 1,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [],
  edges: [],
  groups: [],
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  // 先把上一个用例留下的看门狗换成"空画布上的一个"，再看表清零：
  // 这样用例体里那次 loadFromServer 发生时，没有旧看门狗会被 store 变化唤醒
  useCanvasStore.getState().loadFromServer({ ...EMPTY_CANVAS })
  vi.mocked(reconcileLoadedTasks).mockClear()
})

afterEach(() => {
  useCanvasStore.getState().loadFromServer({ ...EMPTY_CANVAS })
  vi.useRealTimers()
})

describe('画布加载后看门狗接管排队节点（不依赖任何弹窗）', () => {
  it('加载时扫一次；之后即使没有任何弹窗，5 秒后也会自己再问一次服务端', () => {
    useCanvasStore.getState().loadFromServer(queuedCanvasState('task-1'))

    // 加载过程同步做了两次：①加载时的显式对账（原来写在 return 后面，是死代码）
    // ②看门狗挂载时的立即扫。两次都走同一个漏斗，里面按 taskId 去重，
    // 所以真正打出去的只有一次轮询（`reconcileNode` 的 inFlight）。
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(5_000)
    // 没有弹窗、没有任何交互，仍然有人去问服务端
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(3)

    vi.advanceTimersByTime(5_000)
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(4)
  })

  it('画布上没有排队节点时不挂心跳：不该无谓地打服务端', () => {
    useCanvasStore.getState().loadFromServer(queuedCanvasState(null))

    // 加载时的那一次
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(60_000)
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(1)
  })

  it('重置会话（换账号/重新登录）会收掉旧看门狗：旧图的任务不再被扫', () => {
    useCanvasStore.getState().loadFromServer(queuedCanvasState('task-9'))
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(2)

    useCanvasStore.getState().beginSession()
    vi.mocked(reconcileLoadedTasks).mockClear()

    // 节点还挂在画布上、状态仍是排队：留着旧看门狗的话，这一分钟内它会一直扫
    vi.advanceTimersByTime(60_000)
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(0)
  })

  it('换画布会把旧看门狗收掉：只留一个心跳，不叠加', () => {
    useCanvasStore.getState().loadFromServer(queuedCanvasState('task-1'))
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(2)

    // 再加载一次同一份画布内容（切画布/重新拉取）
    useCanvasStore.getState().loadFromServer(queuedCanvasState('task-1'))
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(4)

    // 若是两个看门狗叠着，这一拍会多出 2 次而不是 1 次
    vi.advanceTimersByTime(5_000)
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(5)
    // 心跳只有一个：再往后推一拍仍然只 +1
    vi.advanceTimersByTime(5_000)
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalledTimes(6)
  })
})
