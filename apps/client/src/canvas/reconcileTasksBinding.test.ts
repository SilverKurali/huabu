/**
 * `stillOwns` 的"绑定"那半句：**任务其实属于另一张画布时，回执不许写进当前画布**。
 *
 * 单独一个文件，不跟 `reconcileTasksLedger.test.ts` 同居 —— 那边有一条用例会在
 * `getTask` 的实现里调 `loadFromServer()`（世代 +1、整棵节点被替换），而
 * `loadFromServer` 会顺手把任务看门狗挂起来。看门狗订阅 store，于是**后面用例的
 * `setState` 会同步触发一次自动扫描**：它抢在本用例的对账之前对同一个 taskId 发了
 * 一次 `getTask`（mock 还没装好，拿到 `undefined`）、占住接管权，本用例真正的对账
 * 被 `inFlight` 挡掉 ⇒ 探针一次都没被打到，红的却是租约断言。
 *
 * 拆成独立文件后这里**没有任何 `loadFromServer` 调用**，看门狗不会被唤醒，用例之间
 * 也就没有可以互相偷跑的通道。独立 describe 不够（模块状态照样共享），必须是独立文件。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, refreshBalances, type TaskDto } from '@/api/client'
import { reconcileLoadedTasks, resetReconcileState } from '@/canvas/reconcileTasks'
import { resetTaskPollLeases, taskPollLeaseCount } from '@/task/taskPollLease'
import { useTaskStore } from '@/task/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  // 没有身份时 `canvasBinding()` 返回 null，`stillOwns` 会走"仍然无绑定"那条分支，
  // 绑定比较根本进不去 —— 那样这条用例就等于什么都没测。
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
}))

function node(id: string, patch: Partial<CanvasNode['data']>): CanvasNode {
  return {
    id, type: 'image', position: { x: 0, y: 0 },
    data: { kind: 'image', title: id, status: 'idle', ...patch },
  }
}

const data = (id: string) => useCanvasStore.getState().nodes.find((n) => n.id === id)!.data

function setup(nodes: CanvasNode[]): void {
  useCanvasStore.setState({
    nodes, edges: [], canvasId: 'c1', groups: [], dirty: false, models: [], credits: 0, freeCredits: 0,
  })
}

function task(status: TaskDto['status'], extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: 't', status, error_code: null, error_message: null, asset_id: null, credit_cost: 0, ...extra,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  // 顺序固定：清接管权 → 清对账内部状态 → 清探针 → 装 mock。装 mock 之前不许有
  // 任何扫描跑过（本文件不调用 `loadFromServer`，所以本来也没有看门狗可被唤醒）。
  resetTaskPollLeases()
  resetReconcileState()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(getTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 1, freeCredits: 0, freeWallet: null })
})

describe('归属判定的另一半：任务属于另一张画布就零写入', () => {
  it('B：回执在飞期间用户切到另一张图（canvasId 变了）→ 零写入', async () => {
    setup([node('n-other', { status: 'queued', taskId: 't-other' })])
    const before = JSON.stringify(data('n-other'))

    // 探针：`updateNodeData` 与任务通知的 add/update。用 spy 而不是只看最终数据 ——
    // 数据相同也可能是"写了一模一样的值"，这里要证明的是**一次都没写**。
    const canvasState = useCanvasStore.getState()
    const taskState = useTaskStore.getState()
    const updateNodeData = vi.spyOn(canvasState, 'updateNodeData')
    const addNotice = vi.spyOn(taskState, 'add')
    const updateNotice = vi.spyOn(taskState, 'update')

    try {
      vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'wrong-canvas-asset' }))

      // 切图放在 `reconcileLoadedTasks()` **之后、循环恢复之前**：扫描同步捕获了 c1 的
      // 绑定，而 `await getTask` 的恢复要等到下一个微任务 —— 这两行之间同步执行就是
      // "回执在飞期间切图"。节点数组**不动**：①（节点还在、taskId 相等）必须仍成立，
      // 只有 ②（绑定没变）不成立，否则测的就不是绑定这一半。
      reconcileLoadedTasks({ pollMs: 5 })
      useCanvasStore.setState({ canvasId: 'c2' })

      // ① 先证明写者已经结束 —— 租约由 `finally` 无条件归还，与"写没写"无关，
      //    所以它是"写者已结束"的独立证据；**反过来它不能证明没写**（两侧都归零）。
      //    这一句在这里、不在末尾：顺序反了就会把"还没轮到写"当成"没有写"。
      await waitWriterDone()

      // ② 断言调用入参序列，而不是调用次数：别人抢先调过一次时计数断言会骗人
      //    （本用例的前身就是这么假绿的 —— 那唯一一次调用根本不是它发起的）。
      expect(vi.mocked(getTask).mock.calls.map((c) => c[0])).toEqual(['t-other'])

      // ③ 真正的断言：一次写都没有
      expect(updateNodeData).not.toHaveBeenCalled()
      expect(addNotice).not.toHaveBeenCalled()
      expect(updateNotice).not.toHaveBeenCalled()
      expect(JSON.stringify(data('n-other'))).toBe(before)
      expect(data('n-other').taskId).toBe('t-other') // ① 仍然成立
      expect(data('n-other').assetId).toBeUndefined()
      expect(useCanvasStore.getState().dirty).toBe(false)
      expect(useTaskStore.getState().notices).toHaveLength(0)
    } finally {
      updateNodeData.mockRestore()
      addNotice.mockRestore()
      updateNotice.mockRestore()
    }
  })
})

/**
 * 等写者**真的结束**再让调用方断言"没写"（gate3 §7.6）。
 *
 * 有界推进（画布上可能挂着看门狗心跳，绝不能用 `runAllTimersAsync()`）。
 * 末尾那句租约断言是这条用例的**前置条件**，不是结论：它红了说明"写者还没结束"，
 * 此时任何"没写"的断言都不成立 —— 所以它必须留下，只是不能当证据用。
 */
async function waitWriterDone(): Promise<void> {
  for (let i = 0; i < 40 && taskPollLeaseCount() > 0; i++) {
    await vi.advanceTimersByTimeAsync(5)
  }
  expect(taskPollLeaseCount()).toBe(0)
}
