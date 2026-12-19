import { act } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError, generate, getTask, refreshBalances, saveCanvas,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  buildImageBatchPlan, planImageBatch, type ImageBatchPlan, type ImageBatchPlanInput,
} from './imageBatch'
import { runImageBatch, type ImageBatchRunnerDeps } from './runImageBatch'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

/**
 * 批量出图执行器（R9）：只提交选中的图片节点、串行、每一镜独立结果。
 *
 * 这里测的是**真实执行路径**：generate/getTask 用真实签名打桩，flushSave 走
 * store 的真实实现（只把 saveCanvas 打桩），所以"未保存就不生成""确认后被改就跳过"
 * 都是真实分支，不是对 mock 的断言。
 */

const tokenFor = (sub: string, nonce = 'n1') => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  `sig-${nonce}`,
].join('.')

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-image-a',
  id: 'image-a',
  provider: 'prov',
  display_name: '图片模型 A',
  kind: 'image',
  credit_rate: 3,
  supports_reference: true,
  ...patch,
})

const freeImageModel = (patch: Partial<ModelDto> = {}): ModelDto => imageModel({
  uid: 'uid-free',
  id: 'image-free',
  display_name: '免费图片模型',
  credit_rate: 0,
  is_free: true,
  free_credit_rate: 1,
  ...patch,
})

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (id: string, memberIds: string[], position = { x: 0, y: 0 }): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: position.x, y: position.y, w: 420, h: 440,
  memberIds,
})

type Seed = {
  nodes?: CanvasNode[]
  edges?: { id: string; source: string; target: string }[]
  groups?: CanvasGroup[]
  models?: ModelDto[]
  credits?: number
  freeCredits?: number
}

function seed(patch: Seed = {}) {
  const nodes = patch.nodes ?? [
    node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
    node('img-2', 'image', { prompt: '第二镜', modelId: 'uid-image-a' }, { x: 0, y: 200 }),
    node('img-3', 'image', { prompt: '第三镜', modelId: 'uid-image-a' }, { x: 0, y: 400 }),
    node('vid-1', 'video', { prompt: '视频' }, { x: 400, y: 0 }),
    node('aud-1', 'audio', { prompt: '台词' }, { x: 400, y: 200 }),
  ]
  const groups = patch.groups ?? [
    group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 }),
    group('g-2', ['img-2'], { x: 0, y: 200 }),
    group('g-3', ['img-3', 'aud-1'], { x: 0, y: 400 }),
  ]
  useCanvasStore.setState({
    nodes,
    edges: patch.edges ?? [{ id: 'e-1', source: 'img-1', target: 'vid-1' }],
    groups,
    canvasId: 'canvas-1',
    version: 3,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: patch.models ?? [imageModel()],
    modelsLoaded: true,
    credits: patch.credits ?? 100,
    freeCredits: patch.freeCredits ?? 0,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p' })
}

const snapshotGraph = () => JSON.stringify({
  nodes: useCanvasStore.getState().nodes,
  edges: useCanvasStore.getState().edges,
  groups: useCanvasStore.getState().groups,
})

/** 用真实 planner 造一份确认后的批次 */
function makePlan(selected: string[], patch: Partial<ImageBatchPlanInput> = {}): ImageBatchPlan {
  const state = useCanvasStore.getState()
  const context = {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    models: state.models,
    credits: state.credits,
    freeCredits: state.freeCredits,
  }
  const table = planImageBatch(context)
  const chosen = table.items.filter((item) => selected.includes(item.groupId))
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const result = buildImageBatchPlan({
    context,
    items: chosen,
    binding,
    token: currentToken(),
    navigation: useProjectStore.getState().canvasId,
    freshModels: context.models,
    ownedAssets: [],
    balances: { credits: context.credits, freeCredits: context.freeCredits },
    ...patch,
  })
  if (!result.ok) throw new Error(result.message)
  return result.plan
}

function deps(patch: Partial<ImageBatchRunnerDeps> = {}): ImageBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> } {
  return {
    progress: vi.fn(),
    cancelled: () => false,
    owns: () => true,
    ...patch,
  } as ImageBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> }
}

async function runPlan(plan: ImageBatchPlan, d: ImageBatchRunnerDeps) {
  const pending = runImageBatch(plan, d)
  await vi.runAllTimersAsync()
  return pending
}

function deferredTest<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const nodeOf = (id: string) => useCanvasStore.getState().nodes.find((item) => item.id === id)
const generateCalls = () => vi.mocked(generate).mock.calls.map(([id]) => id)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 97, credit_cost: 3, wallet: 'paid',
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({
    id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3,
  }))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('只提交选中的图片节点，串行、每镜独立结果', () => {
  it('选 2 镜只发 2 个 image 任务，其他节点/边/分组逐字段不变', async () => {
    const before = JSON.stringify({
      edges: useCanvasStore.getState().edges,
      groups: useCanvasStore.getState().groups,
    })
    const videoBefore = JSON.stringify(nodeOf('vid-1'))
    const audioBefore = JSON.stringify(nodeOf('aud-1'))
    const plan = makePlan(['g-1', 'g-2'])
    const d = deps()
    const outcome = await runPlan(plan, d)

    expect(generateCalls()).toEqual(['img-1', 'img-2'])
    // R14：共享执行器新增了可选 voice，图片批次的调用合同必须一字不变（不传音色）
    expect(vi.mocked(generate).mock.calls.map((call) => call[5])).toEqual([undefined, undefined])
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-task-img-1')
    expect(nodeOf('img-2')?.data.assetId).toBe('asset-task-img-2')
    // 未选中的第三镜、视频、音频一个字段都不动
    expect(nodeOf('img-3')?.data.assetId).toBeUndefined()
    expect(nodeOf('img-3')?.data.status).toBe('idle')
    expect(JSON.stringify(nodeOf('vid-1'))).toBe(videoBefore)
    expect(JSON.stringify(nodeOf('aud-1'))).toBe(audioBefore)
    expect(JSON.stringify({
      edges: useCanvasStore.getState().edges,
      groups: useCanvasStore.getState().groups,
    })).toBe(before)
    expect(outcome.failed).toEqual([])
    expect(outcome.done).toBe(2)
  })

  it('严格串行：上一镜到终态后才提交下一镜', async () => {
    const order: string[] = []
    vi.mocked(generate).mockImplementation(async (id) => {
      // 提交时上一镜必须已经有产物了
      if (id === 'img-2') order.push(`first-asset:${nodeOf('img-1')?.data.assetId ?? 'none'}`)
      return { task_id: `task-${id}`, credits_left: 97, credit_cost: 3 }
    })
    vi.mocked(getTask).mockImplementation(async (id) => {
      order.push(`poll:${id}`)
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(order[0]).toBe('poll:task-img-1')
    expect(order).toContain('first-asset:asset-task-img-1')
  })

  it('生成前先 flushSave；保存失败时 0 提交', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('磁盘满了'))
    const outcome = await runPlan(makePlan(['g-1']), deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('未保存')
  })

  it('确认后、轮到该镜前参数被改：跳过这一镜，不拿旧快照付费，其他镜照常', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    // 轮询第一个任务时改掉第二镜的提示词
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        useCanvasStore.getState().updateNodeData('img-2', { prompt: '临时改的' })
      }
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(outcome.failed.join()).toContain('提示词已改变')
    expect(nodeOf('img-2')?.data.assetId).toBeUndefined()
  })

  it('轮到 B 之前 image→video 连线被删：B 不再是合法镜头，跳过不提交', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-2', 'image', { prompt: '第二镜', modelId: 'uid-image-a' }, { x: 0, y: 200 }),
        node('vid-2', 'video', { prompt: '第二镜视频' }, { x: 400, y: 200 }),
      ],
      groups: [
        group('g-1', ['img-1'], { x: 0, y: 0 }),
        group('g-2', ['img-2', 'vid-2'], { x: 0, y: 200 }),
      ],
      edges: [{ id: 'e-2', source: 'img-2', target: 'vid-2' }],
    })
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        // 分镜表里把第二镜的图生视频连线删掉：它已经不是合法镜头
        useCanvasStore.setState({ edges: [] })
      }
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(outcome.failed.join()).toContain('合法镜头')
    expect(nodeOf('img-2')?.data.assetId).toBeUndefined()
  })

  it('轮到前该镜已有别的任务在跑：跳过，不重复提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        useCanvasStore.getState().updateNodeData('img-2', { status: 'queued', taskId: 'other' })
      }
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(outcome.failed.join()).toContain('正在生成中')
  })
})

describe('停止、切图与新实例', () => {
  it('停止只停后续：已提交的那一镜仍等终态并落地', async () => {
    let stopNow = false
    const d = deps({ cancelled: () => stopNow })
    vi.mocked(getTask).mockImplementation(async (id) => {
      stopNow = true
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(makePlan(['g-1', 'g-2']), d)
    expect(generateCalls()).toEqual(['img-1'])
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-task-img-1')
    expect(outcome.stopped).toContain('停止')
  })

  it('切到别的画布：后续镜头不提交，也不往新图写状态', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        useCanvasStore.setState({ canvasId: 'canvas-2' })
        useProjectStore.setState({ canvasId: 'canvas-2' })
      }
      return { id, status: 'succeeded', asset_id: 'late', error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-1'])
    // 迟到的成功结果没有写到（现在已经是另一张图的 store）
    expect(nodeOf('img-1')?.data.assetId).not.toBe('late')
    expect(outcome.stopped).toContain('画布或账号已变化')
  })

  it('批次被 reset 作废后，旧结果不落地、不再报进度', async () => {
    const plan = makePlan(['g-1'])
    const d = deps({ owns: () => false })
    const outcome = await runPlan(plan, d)
    expect(generateCalls()).toEqual([])
    expect(outcome.stopped).toContain('停止')
  })
})

describe('失败与不确定结果', () => {
  it('明确拒绝（402）：保留旧产物、记真实原因、继续下一镜', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a', assetId: 'old-1', status: 'succeeded' }, { x: 0, y: 0 }),
        node('img-2', 'image', { prompt: '第二镜', modelId: 'uid-image-a' }, { x: 0, y: 200 }),
      ],
      groups: [group('g-1', ['img-1']), group('g-2', ['img-2'])],
    })
    vi.mocked(generate).mockImplementation(async (id) => {
      if (id === 'img-1') throw new ApiError('insufficient_credits', '积分不足，需要 3', 402)
      return { task_id: `task-${id}`, credits_left: 97, credit_cost: 3 }
    })
    const outcome = await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(generateCalls()).toEqual(['img-1', 'img-2'])
    expect(outcome.failed.join()).toContain('积分不足')
    expect(nodeOf('img-1')?.data.assetId).toBe('old-1')
    expect(nodeOf('img-1')?.data.status).toBe('failed')
    expect(nodeOf('img-2')?.data.assetId).toBe('asset-task-img-2')
  })

  it('网络异常：不重试、保留可能执行状态、停止余项', async () => {
    vi.mocked(generate).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(nodeOf('img-1')?.data.status).toBe('running')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(nodeOf('img-2')?.data.assetId).toBeUndefined()
    expect(outcome.pending.join()).toContain('未确认')
    expect(outcome.stopped).toContain('未确认')
  })

  it('回执缺 taskId（2xx 但畸形）：按结果未确认处理，不伪造终态', async () => {
    vi.mocked(generate).mockResolvedValueOnce({ task_id: '', credits_left: 97, credit_cost: 3 } as never)
    const outcome = await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(outcome.pending.join()).toContain('未确认')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(nodeOf('img-1')?.data.status).toBe('running')
  })

  it('409 已有服务端任务：不标真实失败、不清 busy，指引刷新恢复', async () => {
    vi.mocked(generate).mockRejectedValueOnce(new ApiError('task_in_progress', '该节点已有生成任务在运行', 409))
    const outcome = await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(nodeOf('img-1')?.data.status).not.toBe('failed')
    expect(outcome.failed.join()).not.toContain('积分')
    expect(outcome.pending.join()).toContain('任务中心')
    expect(outcome.stopped).toContain('未确认')
  })

  it('切图后停止跟踪：不再用新凭据继续轮询旧任务', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        useCanvasStore.setState({ canvasId: 'canvas-2' })
        useProjectStore.setState({ canvasId: 'canvas-2' })
        return { id, status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 3 }
      }
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3 }
    })
    const outcome = await runPlan(plan, deps())
    const polls = vi.mocked(getTask).mock.calls.length
    // 再推进两分钟：仍不该有新请求（不能拿新图/新账号的凭据继续轮询旧任务）
    await vi.advanceTimersByTimeAsync(120000)
    expect(vi.mocked(getTask).mock.calls.length).toBe(polls)
    expect(outcome.pending.join()).toContain('已停止跟踪')
    expect(outcome.stopped).toContain('画布或账号已变化')
  })

  it('轮询超时：保留 taskId、不伪造终态、余项不提交', async () => {
    vi.mocked(getTask).mockResolvedValue({
      id: 'x', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 3,
    })
    const outcome = await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(generateCalls()).toEqual(['img-1'])
    expect(nodeOf('img-1')?.data.taskId).toBe('task-img-1')
    expect(outcome.pending.join()).toContain('task-img-1')
    expect(outcome.stopped).toContain('未确认')
  })

  it('免费额度不足的镜头跳过，付费镜照常提交', async () => {
    seed({
      nodes: [
        node('img-free', 'image', { prompt: '免费镜', modelId: 'uid-free' }, { x: 0, y: 0 }),
        node('img-paid', 'image', { prompt: '付费镜', modelId: 'uid-image-a' }, { x: 0, y: 200 }),
      ],
      groups: [group('g-free', ['img-free']), group('g-paid', ['img-paid'])],
      models: [freeImageModel(), imageModel()],
      credits: 100,
      freeCredits: 0,
    })
    // 确认时免费额度还够（1 个），提交前被别处用掉
    const plan = makePlan(['g-free', 'g-paid'], {
      balances: { credits: 100, freeCredits: 5 },
    })
    // 付费余额够兜底：免费镜按服务端规则半价转付费，两镜都提交
    useCanvasStore.setState({ freeCredits: 0, credits: 100 })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['img-free', 'img-paid'])
    expect(outcome.failed.join()).not.toContain('免费')

    // 付费余额连兜底都不够：免费镜跳过，付费镜照常
    vi.mocked(generate).mockClear()
    const plan2 = makePlan(['g-free', 'g-paid'], {
      balances: { credits: 100, freeCredits: 5 },
    })
    useCanvasStore.setState({ freeCredits: 0, credits: 0 })
    const outcome2 = await runPlan(plan2, deps())
    expect(generateCalls()).toEqual(['img-paid'])
    expect(outcome2.failed.join()).toContain('不够兜底')
  })
})

describe('余额与历史', () => {
  it('回执余额写到真实钱包，且不新增撤销记录', async () => {
    const undoBefore = useCanvasStore.getState().canUndo
    // 这个用例只看提交回执：终态后的余额刷新改成拿不到值，免得覆盖成权威余额
    vi.mocked(refreshBalances).mockResolvedValue(null as never)
    const plan = makePlan(['g-1'])
    vi.mocked(generate).mockResolvedValueOnce({
      task_id: 'task-img-1', credits_left: 61, free_credits_left: 9, credit_cost: 3, wallet: 'paid',
    })
    await runPlan(plan, deps())
    expect(useCanvasStore.getState().credits).toBe(61)
    expect(useCanvasStore.getState().freeCredits).toBe(9)
    expect(useCanvasStore.getState().canUndo).toBe(undoBefore)
  })

  it('第一镜的余额刷新迟到：不覆盖第二镜回执写下的余额', async () => {
    const balance = deferredTest<{ credits: number; freeCredits: number; freeWallet: null }>()
    // 只有第一镜的余额刷新会回来（第二镜那次一直挂着，模拟"更晚的刷新还没到"）
    let refreshCalls = 0
    vi.mocked(refreshBalances).mockImplementation((() => {
      refreshCalls++
      return refreshCalls === 1 ? balance.promise : new Promise(() => {})
    }) as never)
    // 每镜回执带不同余额：第二镜是更晚的真实值
    vi.mocked(generate).mockImplementation(async (id) => ({
      task_id: `task-${id}`,
      credits_left: id === 'img-1' ? 97 : 94,
      credit_cost: 3,
    }))
    await runPlan(makePlan(['g-1', 'g-2']), deps())
    expect(useCanvasStore.getState().credits).toBe(94)

    await act(async () => {
      balance.resolve({ credits: 97, freeCredits: 0, freeWallet: null })
      await balance.promise
      await Promise.resolve()
    })
    expect(useCanvasStore.getState().credits).toBe(94)
  })

  it('终态后刷新真实余额', async () => {
    await runPlan(makePlan(['g-1']), deps())
    expect(vi.mocked(refreshBalances)).toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(55)
  })
})
