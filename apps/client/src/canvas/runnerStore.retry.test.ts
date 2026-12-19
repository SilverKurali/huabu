import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  generate, getTask, refreshBalances, saveCanvas,
  type GenerateResult, type ModelDto, type TaskDto,
} from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useTaskStore, type TaskNotice } from '@/task/store'

import { getNodeFailure, resetNodeFailures, setNodeFailure } from './nodeFailure'
import { useRunner } from './runnerStore'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(), getTask: vi.fn(), saveCanvas: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function model(kind: 'image' | 'video'): ModelDto {
  return {
    id: `model-${kind}`, provider: 'mock', display_name: `模型 ${kind}`, kind,
    credit_rate: 0, supports_reference: true,
    supported_params: kind === 'image'
      ? { ratios: ['4:3'], resolutions: [1536], durations: [] }
      : { ratios: ['9:16'], resolutions: [720], durations: [10] },
  }
}

function node(kind: 'image' | 'video'): CanvasNode {
  return {
    id: kind, type: kind, position: { x: 0, y: 0 },
    data: {
      kind, title: `原 ${kind} 节点`, status: 'failed', prompt: `原始 ${kind} 提示词`,
      modelId: `model-${kind}`, refAssetIds: [`ref-${kind}`], voice: `voice-${kind}`,
      ratio: kind === 'image' ? '4:3' : '9:16', resolution: kind === 'image' ? '1536' : '720',
      duration: kind === 'video' ? '10' : undefined, billingWarning: '旧结算警告',
    },
  }
}

function seed(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes, edges: [], groups: [], canvasId: null, dirty: false,
    models: [model('image'), model('video')], credits: 100, freeCredits: 0, freeWallet: null,
  })
}

function oldNotice(): TaskNotice {
  return {
    id: 'task-old', nodeId: 'image', nodeTitle: '原 image 节点', modelId: 'model-image',
    status: 'failed', errorMessage: '第一次失败', createdAt: 1, finishedAt: 2,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  useRunner.getState().reset()
  resetNodeFailures()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-new-${id}`, credits_left: 100, credit_cost: 0,
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({
    id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0,
  }))
  vi.mocked(saveCanvas).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 100, freeCredits: 0, freeWallet: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('失败节点通过 runner 安全重试', () => {
  it('保留图片/视频的全部原参数，不新建节点，也不复用旧 taskId', async () => {
    seed([node('image'), node('video')])

    const pending = useRunner.getState().run()
    await vi.runAllTimersAsync()
    await pending

    expect(vi.mocked(generate).mock.calls).toEqual([
      ['image', 'model-image', '原始 image 提示词', ['ref-image'], '1536x1152', 'voice-image', 0],
      ['video', 'model-video', '原始 video 提示词', ['ref-video'], '406x720', 'voice-video', 10],
    ])
    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(2)
    expect(nodes.map((item) => item.id)).toEqual(['image', 'video'])
    expect(nodes[0].data).toMatchObject({
      prompt: '原始 image 提示词', modelId: 'model-image', refAssetIds: ['ref-image'],
      voice: 'voice-image', ratio: '4:3', resolution: '1536', taskId: undefined,
    })
    expect(nodes[1].data).toMatchObject({
      prompt: '原始 video 提示词', modelId: 'model-video', refAssetIds: ['ref-video'],
      voice: 'voice-video', ratio: '9:16', resolution: '720', duration: '10', taskId: undefined,
    })
  })

  it('提交前保留旧原因；接受 queued+新 taskId 后清理；再次失败显示新原因并保留旧通知', async () => {
    const original = node('image')
    seed([original])
    setNodeFailure('image', { message: '第一次失败' })
    useTaskStore.setState({ notices: [oldNotice()] })
    const submit = deferred<GenerateResult>()
    const result = deferred<TaskDto>()
    vi.mocked(generate).mockReturnValue(submit.promise)
    vi.mocked(getTask).mockReturnValue(result.promise)

    const pending = useRunner.getState().run(['image'])
    await vi.advanceTimersByTimeAsync(0)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes[0].data.status).toBe('running')
    expect(getNodeFailure('image')?.reason).toBe('第一次失败')
    expect(useCanvasStore.getState().nodes[0].data.billingWarning).toBe('旧结算警告')

    submit.resolve({ task_id: 'task-retry', credits_left: 100, credit_cost: 0 })
    await vi.advanceTimersByTimeAsync(0)
    const accepted = useCanvasStore.getState().nodes[0]
    expect(accepted.id).toBe(original.id)
    expect(accepted.data.status).toBe('queued')
    expect(accepted.data.taskId).toBe('task-retry')
    expect(accepted.data.taskId).not.toBe('task-old')
    expect(accepted.data.billingWarning).toBeUndefined()
    expect(getNodeFailure('image')).toBeUndefined()
    expect(useTaskStore.getState().notices.map((notice) => notice.id)).toEqual(['task-old', 'task-retry'])

    const ticking = vi.advanceTimersByTimeAsync(2000)
    result.resolve({
      id: 'task-retry', status: 'failed', asset_id: null,
      error_code: 'retry_failed', error_message: '第二次失败', credit_cost: 0,
    })
    await ticking
    await pending

    expect(getNodeFailure('image')?.reason).toBe('第二次失败')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().nodes[0].data).toMatchObject({
      status: 'failed', taskId: undefined, prompt: original.data.prompt,
      modelId: original.data.modelId, refAssetIds: original.data.refAssetIds,
    })
    expect(useTaskStore.getState().notices).toMatchObject([
      { id: 'task-old', status: 'failed', errorMessage: '第一次失败' },
      { id: 'task-retry', status: 'failed', errorMessage: '第二次失败' },
    ])
  })

  it('双击重入只提交一次，全局锁直接挡住第二次 run', async () => {
    seed([node('image')])
    const submit = deferred<GenerateResult>()
    vi.mocked(generate).mockReturnValue(submit.promise)

    const first = useRunner.getState().run(['image'])
    await vi.advanceTimersByTimeAsync(0)
    await useRunner.getState().run(['image'])
    expect(generate).toHaveBeenCalledTimes(1)

    submit.resolve({ task_id: 'task-only-once', credits_left: 100, credit_cost: 0 })
    await vi.runAllTimersAsync()
    await first
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('已有全局运行时保持原节点与旧失败原因不变，不提交', async () => {
    const original = node('image')
    seed([original])
    setNodeFailure('image', { message: '第一次失败' })
    useRunner.setState({ running: true })

    await useRunner.getState().run(['image'])

    expect(generate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes[0]).toEqual(original)
    expect(getNodeFailure('image')?.reason).toBe('第一次失败')
  })

  it('节点仍带活跃 taskId 时保留活跃任务检查，不重复提交', async () => {
    const active = node('image')
    active.data.taskId = 'task-still-active'
    active.data.status = 'running'
    seed([active])

    await useRunner.getState().run(['image'])

    expect(generate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes[0]).toEqual(active)
    expect(useRunner.getState().running).toBe(false)
  })

  it('重试成功后保持失败原因清空，旧失败通知不被改写', async () => {
    seed([node('image')])
    setNodeFailure('image', { message: '第一次失败' })
    useTaskStore.setState({ notices: [oldNotice()] })

    const pending = useRunner.getState().run(['image'])
    await vi.runAllTimersAsync()
    await pending

    expect(getNodeFailure('image')).toBeUndefined()
    expect(useCanvasStore.getState().nodes[0].data.status).toBe('succeeded')
    expect(useTaskStore.getState().notices[0]).toMatchObject({
      id: 'task-old', status: 'failed', errorMessage: '第一次失败',
    })
  })
})
