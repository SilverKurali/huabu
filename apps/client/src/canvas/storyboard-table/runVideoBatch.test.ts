import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError, generate, getTask, refreshBalances, saveCanvas,
  type ModelDto, type TaskDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  buildVideoBatchPlan, planVideoBatch, type VideoBatchPlan, type VideoBatchPlanInput,
} from './videoBatch'
import { runVideoBatch, type VideoBatchRunnerDeps } from './runVideoBatch'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

/**
 * 批量生成视频执行器（R10）：只提交选中的**视频节点**、串行、每一镜独立结果。
 *
 * 走真实执行路径：generate/getTask 用真实签名打桩，flushSave 用 store 的真实实现
 * （只把 saveCanvas 打桩），因此"未保存就不生成""轮到该镜前参数变了就跳过"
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

const videoModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-video-a',
  id: 'video-a',
  provider: 'prov',
  display_name: '视频模型 A',
  kind: 'video',
  credit_rate: 20,
  supports_reference: true,
  ...patch,
})

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (id: string, memberIds: string[], position = { x: 0, y: 0 }): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: position.x, y: position.y, w: 420, h: 440, memberIds,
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
  useCanvasStore.setState({
    nodes: patch.nodes ?? [
      node('img-1', 'image', {
        prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
      }, { x: 0, y: 0 }),
      node('vid-1', 'video', { prompt: '第一镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('vid-2', 'video', { prompt: '第二镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 200 }),
      // 只有图片节点：不进视频批次的可选集合
      node('img-3', 'image', {
        prompt: '第三镜画面', modelId: 'uid-image-a', assetId: 'asset-img-3', status: 'succeeded',
      }, { x: 0, y: 400 }),
      node('aud-1', 'audio', { prompt: '台词', modelId: 'uid-audio-a' }, { x: 400, y: 400 }),
    ],
    edges: patch.edges ?? [
      { id: 'e-1', source: 'img-1', target: 'vid-1' },
      { id: 'e-2', source: 'img-2', target: 'vid-2' },
    ],
    groups: patch.groups ?? [
      group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 }),
      group('g-2', ['img-2', 'vid-2'], { x: 0, y: 200 }),
      group('g-3', ['img-3'], { x: 0, y: 400 }),
      group('g-4', ['aud-1'], { x: 400, y: 400 }),
    ],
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
    models: patch.models ?? [imageModel(), videoModel()],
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

/** 用真实 planner 造一份确认后的批次；源图按"当前所有图片产物都归本人"传权威 kind */
function makePlan(selected: string[], patch: Partial<VideoBatchPlanInput> = {}): VideoBatchPlan {
  const state = useCanvasStore.getState()
  const context = {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    models: state.models,
    credits: state.credits,
    freeCredits: state.freeCredits,
  }
  const table = planVideoBatch(context)
  const chosen = table.items.filter((item) => selected.includes(item.groupId))
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const ownedAssets = state.nodes
    .filter((item) => item.data.kind === 'image' && item.data.assetId)
    .map((item) => ({ id: item.data.assetId as string, kind: 'image' }))
  const result = buildVideoBatchPlan({
    context,
    items: chosen,
    binding,
    token: currentToken(),
    navigation: useProjectStore.getState().canvasId,
    freshModels: context.models,
    ownedAssets,
    balances: { credits: context.credits, freeCredits: context.freeCredits },
    ...patch,
  })
  if (!result.ok) throw new Error(result.message)
  return result.plan
}

function deps(
  patch: Partial<VideoBatchRunnerDeps> = {},
): VideoBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> } {
  return {
    progress: vi.fn(),
    cancelled: () => false,
    owns: () => true,
    ...patch,
  } as VideoBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> }
}

async function runPlan(plan: VideoBatchPlan, d: VideoBatchRunnerDeps) {
  const pending = runVideoBatch(plan, d)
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

const succeeded = (id: string, assetId: string): TaskDto => ({
  id, status: 'succeeded', asset_id: assetId, error_code: null, error_message: null, credit_cost: 20,
})

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 20, wallet: 'paid',
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => succeeded(id, `asset-${id}`))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('只提交选中的视频节点', () => {
  it('两镜视频只发两次 generate，且都打在本镜视频节点上', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps())

    expect(generateCalls()).toEqual(['vid-1', 'vid-2'])
    const first = vi.mocked(generate).mock.calls[0]
    expect(first[1]).toBe('uid-video-a')
    expect(first[2]).toBe('第一镜运镜')
    expect(first[3]).toEqual(['asset-img-1'])
    // R14：共享执行器新增了可选 voice，视频批次的调用合同必须一字不变（不传音色）
    expect(first[5]).toBeUndefined()
    expect(outcome.done).toBe(2)
    expect(outcome.failed).toEqual([])
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-task-vid-1')
    expect(nodeOf('vid-2')?.data.assetId).toBe('asset-task-vid-2')
    // 图片/配音/文本节点一个都没被碰
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-img-1')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(nodeOf('aud-1')?.data.taskId).toBeUndefined()
    expect(nodeOf('img-3')?.data.assetId).toBe('asset-img-3')
    expect(nodeOf('img-3')?.data.taskId).toBeUndefined()
  })

  it('没选中的视频节点不提交，且不改画布拓扑', async () => {
    const before = snapshotGraph()
    const plan = makePlan(['g-2'])
    await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-2'])
    const after = JSON.parse(snapshotGraph()) as { edges: unknown[]; groups: unknown[] }
    const beforeGraph = JSON.parse(before) as { edges: unknown[]; groups: unknown[] }
    expect(after.edges).toEqual(beforeGraph.edges)
    expect(after.groups).toEqual(beforeGraph.groups)
  })

  it('画布没保存成功就一个任务都不发', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('网络断了'))
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('未保存')
    expect(outcome.failed.join()).toContain('视频')
  })
})

describe('轮到该镜之前重新核对，不用旧快照付费', () => {
  it('视频提示词被改：这一镜跳过，后面的镜头照跑', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    useCanvasStore.getState().updateNodeData('vid-1', { prompt: '悄悄改过的运镜' })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-2'])
    expect(outcome.failed.join()).toContain('提示词已改变')
  })

  it('源图片重新生成 / 变成忙：这一镜跳过（不拿旧图付费）', async () => {
    const regenerated = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('img-1', { assetId: 'asset-img-1-new' })
    const first = await runPlan(regenerated, deps())
    expect(generateCalls()).toEqual([])
    expect(first.failed.join()).toContain('本镜图片')

    vi.mocked(generate).mockClear()
    seed()
    const busy = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('img-1', { status: 'running', taskId: 'task-img-1' })
    const second = await runPlan(busy, deps())
    expect(generateCalls()).toEqual([])
    expect(second.failed.join()).toContain('本镜图片')
  })

  it('图片→视频连线被删掉：整镜已不是合法镜头，跳过', async () => {
    const plan = makePlan(['g-1'])
    useCanvasStore.setState({
      edges: useCanvasStore.getState().edges.filter((edge) => edge.id !== 'e-1'),
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('合法镜头')
  })

  it('视频节点已经在跑：跳过，避免重复提交与重复扣费', async () => {
    const plan = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('vid-1', { status: 'running', taskId: 'task-x' })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('正在生成中')
  })

  it('余额不足（欠款通道）就不提交这一镜', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    useCanvasStore.getState().setBalances(-5, 0)
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('欠')
  })
})

describe('轮到该镜之前与候选同一口径地重判忙态', () => {
  /** 第二镜额外挂一个配音节点：音频 busy 也要保守阻塞这一镜 */
  function seedWithAudio() {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
        }, { x: 0, y: 0 }),
        node('vid-1', 'video', { prompt: '第一镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
        node('img-2', 'image', {
          prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
        }, { x: 0, y: 200 }),
        node('vid-2', 'video', { prompt: '第二镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 200 }),
        node('aud-2', 'audio', { prompt: '第二镜台词', modelId: 'uid-audio-a' }, { x: 800, y: 200 }),
      ],
      edges: [
        { id: 'e-1', source: 'img-1', target: 'vid-1' },
        { id: 'e-2', source: 'img-2', target: 'vid-2' },
      ],
      groups: [
        group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 }),
        group('g-2', ['img-2', 'vid-2', 'aud-2'], { x: 0, y: 200 }),
      ],
    })
  }

  it('第一镜还在跑时第二镜的配音开始生成：只跳过第二镜', async () => {
    seedWithAudio()
    const plan = makePlan(['g-1', 'g-2'])
    // 第一镜任务返回时把第二镜的配音改成"生成中"
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-vid-1') {
        useCanvasStore.getState().updateNodeData('aud-2', { status: 'running', taskId: 'task-aud-2' })
      }
      return succeeded(id, `asset-${id}`)
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-1'])
    expect(outcome.failed.join()).toContain('配音')
    expect(outcome.done).toBe(2)
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-task-vid-1')
    expect(nodeOf('vid-2')?.data.assetId).toBeUndefined()
  })

  it('轮到该镜前配音仍空闲时照常提交（不误拒）', async () => {
    seedWithAudio()
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-1', 'vid-2'])
    expect(outcome.failed).toEqual([])
  })
})

describe('停止与未知结果：不伪造终态', () => {
  it('停止后续：当前任务等真实终态，后面的不再提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    let cancelled = false
    const d = deps({ cancelled: () => cancelled })
    vi.mocked(generate).mockImplementationOnce(async (id) => {
      cancelled = true
      return { task_id: `task-${id}`, credits_left: 80, credit_cost: 20 }
    })
    const outcome = await runPlan(plan, d)
    expect(generateCalls()).toEqual(['vid-1'])
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-task-vid-1')
    expect(outcome.stopped).toContain('停止')
  })

  it('5xx / 网络异常：结果未确认，不自动重试，后续不再提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockRejectedValueOnce(new ApiError('server_error', 'bad gateway', 502))
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-1'])
    expect(outcome.pending.join()).toContain('未确认')
    expect(outcome.stopped).toContain('未确认')
    expect(nodeOf('vid-1')?.data.status).toBe('running')
  })

  it('409 task_in_progress：只说去刷新，不重复提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockRejectedValueOnce(new ApiError('task_in_progress', '任务进行中', 409))
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-1'])
    expect(outcome.pending.join()).toContain('409')
    expect(outcome.pending.join()).toContain('任务中心')
    expect(outcome.stopped).toContain('未确认')
  })

  it('受理了但没有任务号：结果未确认，保留运行态', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockResolvedValueOnce({ task_id: '', credits_left: 70, credit_cost: 20 })
    const outcome = await runPlan(plan, deps())
    expect(outcome.pending.join()).toContain('没有返回可跟踪的任务号')
    expect(nodeOf('vid-1')?.data.status).toBe('running')
  })

  it('轮询超时：保留 taskId，绝不把可能在跑的任务说成已结束', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockResolvedValue({
      id: 'task-vid-1', status: 'running', asset_id: null,
      error_code: null, error_message: null, credit_cost: 20,
    })
    const outcome = await runPlan(plan, deps())
    expect(outcome.pending.join()).toContain('task-vid-1')
    expect(nodeOf('vid-1')?.data.taskId).toBe('task-vid-1')
    expect(outcome.stopped).toContain('未确认')
  })

  it('明确失败：保留旧视频产物，只把状态标成失败', async () => {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
        }, { x: 0, y: 0 }),
        node('vid-1', 'video', {
          prompt: '第一镜运镜', modelId: 'uid-video-a', assetId: 'asset-old-video', status: 'succeeded',
        }, { x: 400, y: 0 }),
      ],
      edges: [{ id: 'e-1', source: 'img-1', target: 'vid-1' }],
      groups: [group('g-1', ['img-1', 'vid-1'])],
    })
    const plan = makePlan(['g-1'])
    vi.mocked(getTask).mockResolvedValueOnce({
      id: 'task-vid-1', status: 'failed', asset_id: null,
      error_code: 'provider_error', error_message: '供应商拒绝了这次生成', credit_cost: 0,
    })
    const outcome = await runPlan(plan, deps())
    expect(outcome.failed.join()).toContain('供应商拒绝了')
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-old-video')
    expect(nodeOf('vid-1')?.data.status).toBe('failed')
  })
})

describe('上下文护栏：切图/换账号/批次作废之后绝不再写', () => {
  it('提交前切走画布：后续镜头不再提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    let calls = 0
    vi.mocked(generate).mockImplementation(async (id) => {
      calls++
      if (calls === 1) {
        useProjectStore.setState({ canvasId: 'canvas-2' })
        useCanvasStore.setState({ canvasId: 'canvas-2' })
      }
      return { task_id: `task-${id}`, credits_left: 80, credit_cost: 20 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['vid-1'])
    expect(outcome.stopped).toContain('画布或账号已变化')
    expect(nodeOf('vid-1')?.data.assetId).toBeUndefined()
  })

  it('换 token：旧批次不再提交，也不往新账号写结果', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    localStorage.setItem('huabu_token', tokenFor('user-b', 'n2'))
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.stopped).toContain('画布或账号已变化')
  })

  it('批次实例作废（reset）：一个任务都不提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps({ owns: () => false }))
    expect(generateCalls()).toEqual([])
    expect(outcome.stopped).toContain('作废')
  })

  it('迟到的余额响应不覆盖更晚的写入（revision 护栏仍在）', async () => {
    const plan = makePlan(['g-1'])
    const late = deferredTest<{ credits: number; freeCredits: number; freeWallet: null }>()
    vi.mocked(refreshBalances).mockReturnValueOnce(late.promise)
    const running = runVideoBatch(plan, deps())
    await vi.runAllTimersAsync()
    // 批次已结束后才回来的余额：不再写
    useCanvasStore.getState().setBalances(12, 0)
    late.resolve({ credits: 999, freeCredits: 0, freeWallet: null })
    await running
    expect(useCanvasStore.getState().credits).toBe(12)
  })
})
