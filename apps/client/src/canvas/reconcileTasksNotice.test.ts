/**
 * 对账写回失败原因：节点上必须留得住。
 *
 * 为什么单独一个文件（不是放进 `reconcileTasksLedger.test.ts`）：那个文件前面的用例
 * 调过 `loadFromServer`，会挂上**看门狗**（`task/canvasTaskWatch`）——它订阅 store，
 * 一旦 `setState` 出现 `queued + taskId` 的节点就立刻抢先 `claimTaskPoll` 并按真实的
 * 2s 间隔轮询。于是本文件想验的"这次显式扫描写回时有没有顺手写节点理由"就会变成
 * "谁先抢到接管权"，用例时好时坏。模块级状态（看门狗、`inFlight`）跨用例共享，
 * 独立 describe 拦不住，只有独立**文件**拦得住（同 `reconcileTasksBinding.test.ts`）。
 *
 * 本文件因此**一次都不调用 `loadFromServer`**：没有任何看门狗存在，写回者只有下面
 * 那一次 `reconcileLoadedTasks({ pollMs })`。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, getTask, refreshBalances, type TaskDto } from '@/api/client'
import { getNodeFailure, resetNodeFailures, setNodeFailure } from '@/canvas/nodeFailure'
import { reconcileLoadedTasks, resetReconcileState } from '@/canvas/reconcileTasks'
import { resetTaskPollLeases } from '@/task/taskPollLease'
import { useTaskStore } from '@/task/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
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

function task(status: TaskDto['status'], extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: 't', status, error_code: null, error_message: null, asset_id: null, credit_cost: 0, ...extra,
  }
}

function setup(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes, edges: [], canvasId: 'c1', groups: [], dirty: false, models: [], credits: 0, freeCredits: 0,
  })
}

const data = (id: string) => useCanvasStore.getState().nodes.find((n) => n.id === id)!.data

beforeEach(() => {
  vi.useFakeTimers()
  resetTaskPollLeases()
  resetReconcileState()
  resetNodeFailures()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(getTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(
    { credits: 1, freeCredits: 0, freeWallet: null } as never,
  )
})

describe('对账写回失败原因：节点上必须留得住', () => {
  it('上游失败 → 节点上写着这次的原因（不是只有通知里那一份）', async () => {
    setup([node('n-fail', { status: 'queued', taskId: 't-fail' })])
    vi.mocked(getTask).mockResolvedValue(task('failed', {
      id: 't-fail', error_code: 'video_queue_full', error_message: null,
    }))

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.advanceTimersByTimeAsync(5)

    expect(data('n-fail').status).toBe('failed')
    // 逐字：这就是真实库里用户撞上的那一行（只有 code、message 为空）
    expect(getNodeFailure('n-fail')?.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
    expect(getNodeFailure('n-fail')?.kind).toBe('retry-later')
  })

  it('任务查不到（404）→ 说清"查不到"并给一条出路，不留死胡同', async () => {
    setup([node('n-404', { status: 'queued', taskId: 't-404' })])
    vi.mocked(getTask).mockRejectedValue(new ApiError('not_found', '任务不存在', 404))

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.advanceTimersByTimeAsync(5)

    expect(data('n-404').status).toBe('failed')
    expect(getNodeFailure('n-404')?.kind).toBe('unknown')
    expect(getNodeFailure('n-404')?.reason).toContain('查不到')
    expect(getNodeFailure('n-404')?.action).toContain('任务中心')
  })

  it('成功 → 上一次的失败原因被抹掉（健康节点上不许挂着旧理由）', async () => {
    setup([node('n-ok', { status: 'queued', taskId: 't-ok' })])
    setNodeFailure('n-ok', { code: 'video_queue_full' })
    expect(getNodeFailure('n-ok')).toBeDefined()
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { id: 't-ok', asset_id: 'a-ok' }))

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.advanceTimersByTimeAsync(5)

    expect(data('n-ok').status).toBe('succeeded')
    expect(getNodeFailure('n-ok')).toBeUndefined()
  })
})
