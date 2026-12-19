import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, cancelTask, refreshBalances } from '@/api/client'
import { useTaskStore } from '@/task/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useRunner } from './runnerStore'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => ({ server: 'http://test:8000', userId: 'user-a' })),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  cancelTask: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
  saveCanvas: vi.fn(),
}))

/** 一个「已经有任务在跑」的节点：有 taskId、状态 running/queued */
function busyNode(id: string, patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      kind: 'image', title: id, status: 'running', modelId: 'mock-image', prompt: '制作内容',
      taskId: `task-${id}`, ...patch,
    },
  }
}

function setup(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes, edges: [], canvasId: null, groups: [], dirty: false, models: [], credits: 100,
  })
}

function nodeById(id: string) {
  return useCanvasStore.getState().nodes.find((item) => item.id === id)
}

beforeEach(() => {
  vi.mocked(cancelTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  useRunner.getState().reset()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
})

describe('批量「停止后续」要真的取消服务端任务', () => {
  it('逐条取消未提交的任务、退回积分，并把节点放回可再生成', async () => {
    setup([busyNode('a'), busyNode('b', { status: 'queued' })])
    vi.mocked(cancelTask).mockImplementation(async (taskId: string) => ({
      ok: true, task_id: taskId, status: 'failed', error_code: 'cancelled_by_user', refunded: 10,
    }))

    useRunner.getState().cancel()
    await vi.waitFor(() => expect(vi.mocked(cancelTask)).toHaveBeenCalledTimes(2))

    expect(vi.mocked(cancelTask).mock.calls.map(([id]) => id)).toEqual(['task-a', 'task-b'])
    // 没有产物 → 回「待生成」，taskId 清空（否则节点会以为还有任务在跑）
    expect(nodeById('a')?.data).toMatchObject({ status: 'idle', taskId: undefined })
    expect(nodeById('b')?.data).toMatchObject({ status: 'idle', taskId: undefined })
    // 退款动的是钱包：必须刷余额，否则顶栏胶囊停在旧数字
    await vi.waitFor(() => expect(vi.mocked(refreshBalances)).toHaveBeenCalled())
    await vi.waitFor(() => {
      expect(useRunner.getState().stopped).toBe('已取消 2 个还没提交上游的任务，退回 20 积分')
    })
    expect(useRunner.getState().cancelFlag).toBe(true)
  })

  it('有产物的节点取消后回「已生成」，不编中间态', async () => {
    setup([busyNode('a', { assetId: 'asset-1' })])
    vi.mocked(cancelTask).mockResolvedValue({
      ok: true, task_id: 'task-a', status: 'failed', error_code: 'cancelled_by_user', refunded: 0,
    })

    useRunner.getState().cancel()
    await vi.waitFor(() => expect(nodeById('a')?.data.taskId).toBeUndefined())

    expect(nodeById('a')?.data.status).toBe('succeeded')
    expect(useRunner.getState().stopped).toBe('已取消 1 个还没提交上游的任务')
  })

  it('已交给上游的 409 不能当成取消成功：taskId 保留、并如实写进运行条', async () => {
    setup([busyNode('a'), busyNode('b', { status: 'queued' })])
    vi.mocked(cancelTask).mockImplementation(async (taskId: string) => {
      if (taskId === 'task-a') throw new ApiError('task_already_submitted', '任务已提交给上游，无法取消；它会正常结算', 409)
      return { ok: true, task_id: taskId, status: 'failed', error_code: 'cancelled_by_user', refunded: 5 }
    })

    useRunner.getState().cancel()
    await vi.waitFor(() => {
      expect(useRunner.getState().stopped).toContain('另有 1 个已交给上游')
    })

    // 上游还在跑：taskId 必须留着，节点状态不动（不伪造终态）
    expect(nodeById('a')?.data).toMatchObject({ taskId: 'task-a', status: 'running' })
    expect(nodeById('b')?.data.taskId).toBeUndefined()
    expect(useRunner.getState().stopped).toContain('退回 5 积分')
  })

  it('没有在跑的任务时不动运行条，也不刷余额', async () => {
    setup([busyNode('a', { status: 'idle', taskId: undefined })])

    useRunner.getState().cancel()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(vi.mocked(cancelTask)).not.toHaveBeenCalled()
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
    expect(useRunner.getState().stopped).toBe('')
  })
})
