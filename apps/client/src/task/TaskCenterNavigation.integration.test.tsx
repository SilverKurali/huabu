import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getCanvas, listCanvases, listTaskHistory, saveCanvas, type TaskHistoryItem,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import { TaskCenterDialog } from './TaskCenterDialog'

/**
 * 真实 dialog + 真实 project/canvas store 的集成回归。
 *
 * 只 mock 网络（`listTaskHistory` / `listCanvases` / `getCanvas`），不 mock `openTaskTarget`：
 * 关闭弹窗时必须让**已经发出的定位请求**失效，而不是让 store 在用户关掉弹窗之后
 * 仍然把 project/canvas/prepared 提交上去。成功路径则相反：`onClose()` 触发的卸载
 * 绝不能把已经提交、但 CanvasPage 还没消费的 handoff 清掉。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listTaskHistory: vi.fn(),
  listCanvases: vi.fn(),
  getCanvas: vi.fn(),
  saveCanvas: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const targetItem = (patch: Partial<TaskHistoryItem> = {}): TaskHistoryItem => ({
  id: 'task-1',
  model_id: 'flux-dev',
  wallet: 'paid',
  status: 'succeeded',
  phase: 'finalizing',
  created_at: '2026-10-30T04:00:00+00:00',
  started_at: null,
  finished_at: '2026-10-30T04:01:00+00:00',
  canvas_id: 'canvas-target',
  node_id: 'image-1',
  error_code: null,
  error_message: null,
  target: {
    project_id: 'p-target',
    project_name: '目标项目',
    canvas_name: '目标画布',
    canvas_available: true,
    node_available: true,
  },
  result: null,
  charges: { has_records: false, entries: [] },
  ...patch,
})

const canvasState = (id: string) => ({
  canvas_id: id, name: `画布 ${id}`, version: 2, viewport: {}, nodes: [], edges: [], groups: [],
})

async function openAndExpand() {
  const onClose = vi.fn()
  const view = render(<TaskCenterDialog onClose={onClose} />)
  await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 task-1/ })).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: /展开任务 task-1/ }))
  return { ...view, onClose }
}


beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  vi.mocked(listTaskHistory).mockReset().mockResolvedValue({ items: [targetItem()], next_cursor: null })
  vi.mocked(listCanvases).mockReset().mockResolvedValue([{ id: 'canvas-target', name: '目标画布' }])
  vi.mocked(getCanvas).mockReset()
  vi.mocked(saveCanvas).mockReset()
  useProjectStore.setState({
    view: 'canvas', projectId: 'p-current', canvasId: 'canvas-current',
    canvases: [{ id: 'canvas-current', name: '当前画布' }],
    loading: false, error: '', preparedCanvas: null, pendingTaskFocus: null,
  })
  useCanvasStore.setState({
    canvasId: 'canvas-current', nodes: [], edges: [], groups: [], dirty: false,
    version: 1, saveStatus: 'saved', saveError: '', saveAttempts: 0,
    conflict: null, conflictBackup: null, draftStatus: 'idle', draftError: '', draftOffer: null,
  })
})
afterEach(cleanup)

describe('关闭弹窗必须让在飞定位失效', () => {
  it('关闭后 GET 才返回：不得提交 project/canvas/预取', async () => {
    const slow = deferred<never>()
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)

    const { unmount } = await openAndExpand()
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))
    await waitFor(() => expect(listCanvases).toHaveBeenCalled())

    unmount()
    await act(async () => {
      slow.resolve(canvasState('canvas-target') as never)
      await Promise.resolve()
    })

    const state = useProjectStore.getState()
    expect(state.projectId).toBe('p-current')
    expect(state.canvasId).toBe('canvas-current')
    expect(state.preparedCanvas).toBeNull()
    expect(state.pendingTaskFocus).toBeNull()
    expect(state.loading).toBe(false)
  })

  it('关闭重开后再返回旧响应，旧请求同样不能落地', async () => {
    const slow = deferred<never>()
    vi.mocked(getCanvas).mockReturnValueOnce(slow.promise as never)

    const first = await openAndExpand()
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))
    await waitFor(() => expect(listCanvases).toHaveBeenCalled())
    first.unmount()

    // 重新打开：新的弹窗、新的列表请求
    render(<TaskCenterDialog onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /展开任务 task-1/ })).toBeInTheDocument())

    await act(async () => {
      slow.resolve(canvasState('canvas-target') as never)
      await Promise.resolve()
    })

    expect(useProjectStore.getState().canvasId).toBe('canvas-current')
    expect(useProjectStore.getState().preparedCanvas).toBeNull()
  })

  it('成功定位：onClose 触发的卸载不得清掉已提交的 handoff', async () => {
    vi.mocked(getCanvas).mockResolvedValue(canvasState('canvas-target') as never)

    const { onClose } = await openAndExpand()
    fireEvent.click(screen.getByRole('button', { name: '定位节点' }))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    // 模拟 App 的 onClose → 卸载弹窗
    cleanup()

    const state = useProjectStore.getState()
    expect(state.projectId).toBe('p-target')
    expect(state.canvasId).toBe('canvas-target')
    expect(state.preparedCanvas?.canvasId).toBe('canvas-target')
    expect(state.pendingTaskFocus?.nodeId).toBe('image-1')
  })
})
