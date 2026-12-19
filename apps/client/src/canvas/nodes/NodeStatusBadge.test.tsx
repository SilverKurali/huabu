import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, NetworkError, cancelTask, refreshBalances } from '@/api/client'
import { reconcileLoadedTasks } from '@/canvas/reconcileTasks'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

import { NodeStatusBadge } from './NodeStatusBadge'

/**
 * 全离线：取消接口一律 mock，绝不打网络。
 * 断言的重心是「哪种响应下 taskId 能不能清」——清错一次用户就会以为任务丢了。
 */
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  cancelTask: vi.fn(),
  refreshBalances: vi.fn(),
}))
vi.mock('@/canvas/reconcileTasks', async (original) => ({
  ...(await original<typeof import('@/canvas/reconcileTasks')>()),
  reconcileLoadedTasks: vi.fn(),
}))

/**
 * 状态徽标层：区分「排队中」与「生成中」，生成中给出已用时（秒），
 * 并给一个**节点级**的取消入口（走服务端 cancel 接口，排队阶段可取消）。
 */
function node(patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: '开场图', status: 'idle', ...patch },
  }
}

/** 点「取消」→ 等弹窗 → 确认 → 返回这一次取消请求的 Promise 结果 */
async function confirmCancel() {
  fireEvent.click(screen.getByTestId('node-stop'))
  await screen.findByRole('dialog')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '取消任务' }))
  })
}

beforeEach(() => {
  vi.mocked(cancelTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 42, freeCredits: 0, freeWallet: null })
  vi.mocked(reconcileLoadedTasks).mockReset()
  useCanvasStore.setState({ nodes: [node()], edges: [] })
  useTaskStore.setState({ notices: [] })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('坐标：标题之下的状态徽标', () => {
  it('待生成 / 已生成 / 生成失败都是静止文案，没有秒数，也没有取消入口', () => {
    for (const [status, text] of [
      ['idle', '待生成'],
      ['succeeded', '已生成'],
      ['failed', '生成失败'],
    ] as const) {
      useCanvasStore.setState({ nodes: [node({ status })] })
      const view = render(<NodeStatusBadge nodeId="n1" status={status} />)
      expect(screen.getByTestId('node-status-badge')).toHaveTextContent(text)
      expect(screen.queryByTestId('node-stop')).toBeNull()
      view.unmount()
    }
  })

  it('排队中只说排队中：此时上游还没开跑，不谈已用时', () => {
    useCanvasStore.setState({ nodes: [node({ status: 'queued', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="queued" />)
    const badge = screen.getByTestId('node-status-badge')
    expect(badge).toHaveTextContent('排队中')
    expect(badge).not.toHaveTextContent('生成中')
    expect(badge).not.toHaveTextContent('秒')
  })

  it('生成中显示已用时并逐秒推进', () => {
    vi.useFakeTimers()
    useCanvasStore.setState({ nodes: [node({ status: 'running', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="running" />)
    expect(screen.getByTestId('node-status-badge')).toHaveTextContent('生成中 · 0 秒')

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(screen.getByTestId('node-status-badge')).toHaveTextContent('生成中 · 3 秒')
  })
})

describe('节点级取消：四种服务端应答各自的处置', () => {
  it('200：真取消——清掉 taskId、回落状态、收掉通知、报出退款', async () => {
    vi.mocked(cancelTask).mockResolvedValue({
      ok: true,
      task_id: 'task-1',
      status: 'failed',
      error_code: 'cancelled_by_user',
      refunded: 10,
    })
    useCanvasStore.setState({ nodes: [node({ status: 'running', taskId: 'task-1', assetId: 'asset-old' })] })
    useTaskStore.getState().add({ id: 'task-1', nodeId: 'n1', nodeTitle: '开场图', modelId: 'm1' })
    render(<NodeStatusBadge nodeId="n1" status="running" />)

    await confirmCancel()

    expect(vi.mocked(cancelTask)).toHaveBeenCalledWith('task-1')
    const data = useCanvasStore.getState().nodes[0].data
    expect(data.taskId).toBeUndefined()
    // 有旧产物：退回「已生成」而不是凭空造一个中间态
    expect(data.status).toBe('succeeded')
    // 任务通知一起收掉，不留一条永远停在「排队中」的通知
    expect(useTaskStore.getState().notices).toHaveLength(0)
    expect(screen.getByTestId('node-stop-note')).toHaveTextContent('已取消，退回 10 积分')
    // 退款动了钱包，余额必须跟着刷，否则顶栏胶囊停在旧数字
    expect(vi.mocked(refreshBalances)).toHaveBeenCalled()
  })

  it('200 但退款为 0：只说已取消，不编造退款数', async () => {
    vi.mocked(cancelTask).mockResolvedValue({
      ok: true,
      task_id: 'task-1',
      status: 'failed',
      error_code: 'cancelled_by_user',
      refunded: 0,
    })
    useCanvasStore.setState({ nodes: [node({ status: 'queued', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="queued" />)

    await confirmCancel()

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.taskId).toBeUndefined()
    // 没有产物：回落「待生成」，不是「已生成」
    expect(data.status).toBe('idle')
    const note = screen.getByTestId('node-stop-note')
    expect(note).toHaveTextContent('已取消')
    expect(note).not.toHaveTextContent('退回')
  })

  it('409 task_already_submitted：taskId 留着，状态继续跟随，并说清会正常结算', async () => {
    vi.mocked(cancelTask).mockRejectedValue(
      new ApiError('task_already_submitted', '任务已提交给上游，无法取消；它会正常结算', 409),
    )
    useCanvasStore.setState({ nodes: [node({ status: 'running', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="running" />)

    await confirmCancel()

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.taskId).toBe('task-1')
    expect(data.status).toBe('running')
    expect(screen.getByTestId('node-stop-note')).toHaveTextContent('已提交给上游，取消不了，会正常结算')
    // 任务还在跑，不该顺手触发对账或刷余额
    expect(vi.mocked(reconcileLoadedTasks)).not.toHaveBeenCalled()
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('409 task_not_cancellable：说任务已结束，并交给对账补真实终态', async () => {
    vi.mocked(cancelTask).mockRejectedValue(
      new ApiError('task_not_cancellable', '任务已结束，无法取消', 409),
    )
    useCanvasStore.setState({ nodes: [node({ status: 'queued', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="queued" />)

    await confirmCancel()

    expect(screen.getByTestId('node-stop-note')).toHaveTextContent('任务已结束')
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalled()
  })

  it('404：任务不存在或不属于我，同样按「已结束」处理并触发对账', async () => {
    vi.mocked(cancelTask).mockRejectedValue(new ApiError('not_found', '任务不存在', 404))
    useCanvasStore.setState({ nodes: [node({ status: 'queued', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="queued" />)

    await confirmCancel()

    expect(screen.getByTestId('node-stop-note')).toHaveTextContent('任务已结束')
    expect(vi.mocked(reconcileLoadedTasks)).toHaveBeenCalled()
  })

  it('网络错误：什么都没发生，taskId 留着，提示重试', async () => {
    vi.mocked(cancelTask).mockRejectedValue(new NetworkError())
    useCanvasStore.setState({ nodes: [node({ status: 'running', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="running" />)

    await confirmCancel()

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.taskId).toBe('task-1')
    expect(data.status).toBe('running')
    expect(screen.getByTestId('node-stop-note')).toHaveTextContent('取消失败，请重试')
  })

  it('弹窗里点「继续等待」：一个请求都不发', async () => {
    useCanvasStore.setState({ nodes: [node({ status: 'queued', taskId: 'task-1' })] })
    render(<NodeStatusBadge nodeId="n1" status="queued" />)

    fireEvent.click(screen.getByTestId('node-stop'))
    const dialog = await screen.findByRole('dialog')
    // 文案必须是真取消口径：排队阶段预扣全额退回，不再说「服务端仍在跑」
    expect(dialog).toHaveTextContent('取消成功后本次预扣的积分会全额退回')
    expect(dialog).not.toHaveTextContent('任务仍会在服务端跑完')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '继续等待' }))
    })

    expect(vi.mocked(cancelTask)).not.toHaveBeenCalled()
    const data = useCanvasStore.getState().nodes[0].data
    expect(data.taskId).toBe('task-1')
    expect(data.status).toBe('queued')
  })
})
