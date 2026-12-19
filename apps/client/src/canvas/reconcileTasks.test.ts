import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, refreshBalances, type TaskDto } from '@/api/client'
import { reconcileLoadedTasks } from './reconcileTasks'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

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
  return { id: 't', status, error_code: null, error_message: null, asset_id: null, credit_cost: 0, ...extra }
}

function setup(nodes: CanvasNode[]) {
  useCanvasStore.setState({ nodes, edges: [], canvasId: 'c1', groups: [], dirty: false, models: [] })
}

function data(id: string) {
  return useCanvasStore.getState().nodes.find((n) => n.id === id)!.data
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(getTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 1, freeCredits: 0, freeWallet: null })
})

describe('reconcileTasks：加载后对账旧任务', () => {
  it('服务端已失败的任务：节点翻到 failed 并清掉 taskId（解锁重跑）', async () => {
    setup([node('n1', { status: 'queued', taskId: 't1' })])
    vi.mocked(getTask).mockResolvedValue(task('failed', { error_message: '任务超过总截止时间' }))
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(data('n1').status).toBe('failed')
    expect(data('n1').taskId).toBeUndefined()
    expect(refreshBalances).toHaveBeenCalled()
  })

  it('服务端已成功的任务：回写产物与结算警告', async () => {
    setup([node('n2', { status: 'running', taskId: 't2' })])
    vi.mocked(getTask).mockResolvedValue(
      task('succeeded', { asset_id: 'asset-9', billing: { warning: '结算后余额为负' } as TaskDto['billing'] }),
    )
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(data('n2').status).toBe('succeeded')
    expect(data('n2').assetId).toBe('asset-9')
    expect(data('n2').billingWarning).toBe('结算后余额为负')
  })

  it('仍在跑的任务：接管轮询直到终态', async () => {
    setup([node('n3', { status: 'queued', taskId: 't3' })])
    const seq = vi.fn()
      .mockResolvedValueOnce(task('pending'))
      .mockResolvedValueOnce(task('running'))
      .mockResolvedValueOnce(task('succeeded', { asset_id: 'a3' }))
    vi.mocked(getTask).mockImplementation(seq)
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(getTask).toHaveBeenCalledTimes(3)
    expect(data('n3').status).toBe('succeeded')
    expect(data('n3').assetId).toBe('a3')
  })

  it('轮询期间任务被别处解决（taskId 被清）：静默退出，不再写节点', async () => {
    setup([node('n4', { status: 'queued', taskId: 't4' })])
    vi.mocked(getTask).mockImplementation(async () => {
      // 第一次查询回来前，别的路径（面板轮询）已经把它标成成功
      useCanvasStore.getState().updateNodeData('n4', { status: 'succeeded', taskId: undefined, assetId: 'early' })
      return task('failed')
    })
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(data('n4').status).toBe('succeeded')
    expect(data('n4').assetId).toBe('early')
  })

  it('404（任务不存在）：判失败解锁重跑', async () => {
    setup([node('n5', { status: 'queued', taskId: 't5' })])
    const { ApiError } = await import('@/api/client')
    vi.mocked(getTask).mockRejectedValue(new ApiError('not_found', '任务不存在', 404))
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(data('n5').status).toBe('failed')
    expect(data('n5').taskId).toBeUndefined()
  })

  it('连续网络失败 15 次：放弃本轮，节点保持排队（下次加载再对账）', async () => {
    setup([node('n6', { status: 'queued', taskId: 't6' })])
    vi.mocked(getTask).mockRejectedValue(new Error('网络抖动'))
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(getTask).toHaveBeenCalledTimes(15)
    expect(data('n6').status).toBe('queued')
    expect(data('n6').taskId).toBe('t6')
  })

  it('同一 taskId 并发触发只起一个循环；无关节点不碰', async () => {
    setup([
      node('n7', { status: 'queued', taskId: 't7' }),
      node('idle', { status: 'idle' }),
      node('done', { status: 'succeeded', assetId: 'a' }),
    ])
    let calls = 0
    vi.mocked(getTask).mockImplementation(async () => {
      calls += 1
      return calls < 3 ? task('pending') : task('succeeded', { asset_id: 'a7' })
    })
    reconcileLoadedTasks({ pollMs: 5 })
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(getTask).toHaveBeenCalledTimes(3)
    expect(data('n7').assetId).toBe('a7')
    expect(getTask).not.toHaveBeenCalledWith('idle')
  })
})
