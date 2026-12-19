import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, refreshBalances } from '@/api/client'
import { reconcileLoadedTasks, resetReconcileState } from '@/canvas/reconcileTasks'
import { resetNodeFailures } from '@/canvas/nodeFailure'
import { resetTaskPollLeases } from '@/task/taskPollLease'
import { useCanvasStore } from '@/store/canvas'

import { ErrorDrawer } from './ErrorDrawer'
import { useTaskStore } from './store'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
}))

beforeEach(() => {
  vi.useFakeTimers()
  resetTaskPollLeases()
  resetReconcileState()
  resetNodeFailures()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 1, freeCredits: 0, freeWallet: null })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('原始错误从真实写回到详情抽屉', () => {
  it('未知错误超过 120 字时通知与 Drawer 都保留全文', async () => {
    const raw = `vendor unexpected ${'x'.repeat(140)} END_MARKER`
    useCanvasStore.setState({
      nodes: [{
        id: 'node-long', type: 'image', position: { x: 0, y: 0 },
        data: { kind: 'image', title: '长错误', status: 'queued', taskId: 'task-long' },
      }],
      edges: [], groups: [], canvasId: 'canvas-long', models: [], credits: 0, freeCredits: 0,
    })
    vi.mocked(getTask).mockResolvedValue({
      id: 'task-long', status: 'failed', asset_id: null, credit_cost: 0,
      error_code: 'vendor_unexpected', error_message: raw,
    })

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.advanceTimersByTimeAsync(5)
    useTaskStore.getState().openDrawer('task-long')
    const { container } = render(<ErrorDrawer />)

    // 通知里保存的仍是服务端原文（写回不加工）
    expect(useTaskStore.getState().notices[0]?.errorMessage).toBe(raw)
    // 详情层（抽屉「原始信息」）保留全文，并标清它是哪个码的原文：
    // 第一行是中文原因，原文只在展开层，且不截断到 120 字
    const pre = container.querySelector('pre')?.textContent ?? ''
    expect(pre).toContain(raw)
    expect(pre).toContain('错误码：vendor_unexpected')
    expect(raw.length).toBeGreaterThan(120)
  })
})
