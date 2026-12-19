import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError, generate, getTask, refreshBalances, saveCanvas,
  type ModelDto, type TaskDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  buildAudioBatchPlan, planAudioBatch, type AudioBatchPlan, type AudioBatchPlanInput,
} from './audioBatch'
import { runAudioBatch, type AudioBatchRunnerDeps } from './runAudioBatch'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

/**
 * 批量生成配音执行器（R14）。
 *
 * 走真实执行路径：`generate` / `getTask` 用真实签名打桩，`flushSave` 用 store 的真实
 * 实现（只把 `saveCanvas` 打桩），所以"没保存就不生成""轮到该镜前参数变了就跳过"
 * 都是真实分支，不是对 mock 的断言。
 *
 * 本轮特别要钉住的合同：
 * - 只提交选中的**音频节点**，`prompt` 是节点台词原文（不拼说话人），
 *   `voice` 原样传给 `generate`（第 6 个参数）；
 * - 含入边/手动引用的镜头执行时再判一次就跳过（服务端会用上游正文朗读）；
 * - 同组图片/视频在跑也跳过（不并发扣费）。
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

const audioModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-audio-a',
  id: 'audio-a',
  provider: 'prov',
  display_name: '配音模型 A',
  kind: 'audio',
  credit_rate: 2,
  supports_reference: false,
  voices: [
    { id: 'v-male', label: '男声·沉稳' },
    { id: 'v-female', label: '女声·清亮' },
  ],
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
      node('aud-1', 'audio', { prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 0 }),
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('aud-2', 'audio', {
        prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female',
        assetId: 'old-audio-2', status: 'succeeded',
      }, { x: 400, y: 200 }),
      // 只有图片：不进配音批次的可选集合
      node('img-3', 'image', {
        prompt: '第三镜画面', modelId: 'uid-image-a', assetId: 'asset-img-3', status: 'succeeded',
      }, { x: 0, y: 400 }),
    ],
    edges: patch.edges ?? [],
    groups: patch.groups ?? [
      group('g-1', ['img-1', 'aud-1'], { x: 0, y: 0 }),
      group('g-2', ['img-2', 'aud-2'], { x: 0, y: 200 }),
      group('g-3', ['img-3'], { x: 0, y: 400 }),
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
    models: patch.models ?? [imageModel(), audioModel()],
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
function makePlan(selected: string[], patch: Partial<AudioBatchPlanInput> = {}): AudioBatchPlan {
  const state = useCanvasStore.getState()
  const context = {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    models: state.models,
    credits: state.credits,
    freeCredits: state.freeCredits,
  }
  const table = planAudioBatch(context)
  const chosen = table.items.filter((item) => selected.includes(item.groupId))
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const result = buildAudioBatchPlan({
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

function deps(
  patch: Partial<AudioBatchRunnerDeps> = {},
): AudioBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> } {
  return {
    progress: vi.fn(),
    cancelled: () => false,
    owns: () => true,
    ...patch,
  } as AudioBatchRunnerDeps & { progress: ReturnType<typeof vi.fn> }
}

async function runPlan(plan: AudioBatchPlan, d: AudioBatchRunnerDeps) {
  const pending = runAudioBatch(plan, d)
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
  id, status: 'succeeded', asset_id: assetId, error_code: null, error_message: null, credit_cost: 2,
})

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 2, wallet: 'paid',
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => succeeded(id, `asset-${id}`))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('只提交选中的音频节点', () => {
  it('两镜配音只发两次 generate，台词与音色都是节点原值', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    const outcome = await runPlan(plan, deps())

    expect(generateCalls()).toEqual(['aud-1', 'aud-2'])
    const first = vi.mocked(generate).mock.calls[0]
    expect(first[1]).toBe('uid-audio-a')
    expect(first[2]).toBe('第一镜台词')
    // 本轮不传任何引用：含引用的镜头根本不进批次
    expect(first[3]).toEqual([])
    // 音色原样传给 generate 的第 6 个参数
    expect(first[5]).toBe('v-male')
    expect(vi.mocked(generate).mock.calls[1][5]).toBe('v-female')
    expect(outcome.done).toBe(2)
    expect(outcome.failed).toEqual([])
    expect(nodeOf('aud-1')?.data.assetId).toBe('asset-task-aud-1')
    expect(nodeOf('aud-2')?.data.assetId).toBe('asset-task-aud-2')
    // 图片/视频/文本节点一个都没被碰
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-img-1')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(nodeOf('img-3')?.data.assetId).toBe('asset-img-3')
    expect(nodeOf('img-3')?.data.taskId).toBeUndefined()
  })

  it('说话人标题不进入朗读正文（prompt 原样，不拼标题）', async () => {
    useCanvasStore.getState().updateNodeData('aud-1', { title: '张三 · 配音' })
    const plan = makePlan(['g-1'])
    await runPlan(plan, deps())
    expect(vi.mocked(generate).mock.calls[0][2]).toBe('第一镜台词')
  })

  it('没选中的镜头不提交，且不改画布拓扑/分组', async () => {
    const before = snapshotGraph()
    const plan = makePlan(['g-2'])
    await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['aud-2'])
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
    expect(outcome.failed.join()).toContain('配音')
  })
})

describe('轮到该镜之前重新核对，不用旧快照付费', () => {
  it('台词被改：这一镜跳过，后面的镜头照跑', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    useCanvasStore.getState().updateNodeData('aud-1', { prompt: '悄悄改过的台词' })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['aud-2'])
    expect(outcome.failed.join()).toContain('台词已改变')
  })

  it('音色被改：跳过（不拿确认时的旧音色付费）', async () => {
    const plan = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('aud-1', { voice: 'v-female' })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('音色已改变')
  })

  it('配音节点在跑 / 同组图片在跑：跳过，避免重复提交与重复扣费', async () => {
    const busyAudio = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('aud-1', { status: 'running', taskId: 'task-x' })
    const first = await runPlan(busyAudio, deps())
    expect(generateCalls()).toEqual([])
    expect(first.failed.join()).toContain('配音正在生成中')

    vi.mocked(generate).mockClear()
    seed()
    const busyImage = makePlan(['g-1'])
    useCanvasStore.getState().updateNodeData('img-1', { status: 'running', taskId: 'task-img-1' })
    const second = await runPlan(busyImage, deps())
    expect(generateCalls()).toEqual([])
    expect(second.failed.join()).toContain('图片')
  })

  it('执行前给配音节点加了上游文字入边：跳过并指向原配音节点，不删引用', async () => {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: '画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
        }, { x: 0, y: 0 }),
        node('aud-1', 'audio', { prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 0 }),
        node('txt-1', 'text', { prompt: '旁白', modelId: 'uid-text', assetId: 'asset-txt-1', status: 'succeeded' }, { x: 800, y: 0 }),
      ],
      edges: [],
      groups: [group('g-1', ['img-1', 'aud-1'], { x: 0, y: 0 })],
      models: [imageModel(), audioModel(), {
        uid: 'uid-text', id: 'text-a', provider: 'prov', display_name: '文本模型',
        kind: 'text', credit_rate: 1, supports_reference: false,
      }],
    })
    const plan = makePlan(['g-1'])
    useCanvasStore.setState({
      edges: [{ id: 'e-new', source: 'txt-1', target: 'aud-1' }],
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('上游文字')
    expect(outcome.failed.join()).toContain('原配音节点')
    // 引用没有被自动删掉
    expect(useCanvasStore.getState().edges.map((edge) => edge.id)).toEqual(['e-new'])
  })

  it('配音节点被移出分组：跳过；组里出现第二个音频节点：整镜已不合法，跳过', async () => {
    const plan = makePlan(['g-1'])
    useCanvasStore.setState({ groups: [group('g-1', ['img-1'], { x: 0, y: 0 })] })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('配音节点已变化')

    vi.mocked(generate).mockClear()
    seed()
    const ambiguous = makePlan(['g-1'])
    const nodes = useCanvasStore.getState().nodes
    useCanvasStore.setState({
      nodes: [...nodes, node('aud-1b', 'audio', {
        prompt: '另一条台词', modelId: 'uid-audio-a', voice: 'v-male',
      }, { x: 400, y: 120 })],
      groups: [group('g-1', ['img-1', 'aud-1', 'aud-1b'], { x: 0, y: 0 })],
    })
    const second = await runPlan(ambiguous, deps())
    expect(generateCalls()).toEqual([])
    expect(second.failed.join()).toContain('合法镜头')
  })

  it('余额不足（欠款通道）就不提交这一镜', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    useCanvasStore.getState().setBalances(-5, 0)
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual([])
    expect(outcome.failed.join()).toContain('欠')
  })
})

describe('停止与未知结果：不伪造终态', () => {
  it('停止后续：当前任务等真实终态，后面的不再提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    let cancelled = false
    const d = deps({ cancelled: () => cancelled })
    vi.mocked(generate).mockImplementationOnce(async (id) => {
      cancelled = true
      return { task_id: `task-${id}`, credits_left: 80, credit_cost: 2 }
    })
    const outcome = await runPlan(plan, d)
    expect(generateCalls()).toEqual(['aud-1'])
    expect(nodeOf('aud-1')?.data.assetId).toBe('asset-task-aud-1')
    expect(outcome.stopped).toContain('停止')
  })

  it('5xx / 网络异常：结果未确认，不自动重试，后续不再提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockRejectedValueOnce(new ApiError('server_error', 'bad gateway', 502))
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['aud-1'])
    expect(outcome.pending.join()).toContain('未确认')
    expect(outcome.stopped).toContain('未确认')
    expect(nodeOf('aud-1')?.data.status).toBe('running')
    // 绝不用旧产物假装"已有音频"
    expect(nodeOf('aud-1')?.data.assetId).toBeUndefined()
  })

  it('409 task_in_progress：只说去刷新，不重复提交', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockRejectedValueOnce(new ApiError('task_in_progress', '任务进行中', 409))
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['aud-1'])
    expect(outcome.pending.join()).toContain('409')
    expect(outcome.pending.join()).toContain('任务中心')
    expect(outcome.stopped).toContain('未确认')
  })

  it('受理了但没有任务号：结果未确认，保留运行态', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(generate).mockResolvedValueOnce({ task_id: '', credits_left: 70, credit_cost: 2 })
    const outcome = await runPlan(plan, deps())
    expect(outcome.pending.join()).toContain('没有返回可跟踪的任务号')
    expect(nodeOf('aud-1')?.data.status).toBe('running')
  })

  it('轮询超时：保留 taskId，绝不把可能在跑的任务说成已结束', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockResolvedValue({
      id: 'task-aud-1', status: 'running', asset_id: null,
      error_code: null, error_message: null, credit_cost: 2,
    })
    const outcome = await runPlan(plan, deps())
    expect(outcome.pending.join()).toContain('task-aud-1')
    expect(nodeOf('aud-1')?.data.taskId).toBe('task-aud-1')
    expect(outcome.stopped).toContain('未确认')
  })

  it('明确失败：保留旧音频产物，只把状态标成失败', async () => {
    const plan = makePlan(['g-2'])
    vi.mocked(getTask).mockResolvedValueOnce({
      id: 'task-aud-2', status: 'failed', asset_id: null,
      error_code: 'provider_error', error_message: '供应商拒绝了这次生成', credit_cost: 0,
    })
    const outcome = await runPlan(plan, deps())
    expect(outcome.failed.join()).toContain('供应商拒绝了')
    expect(nodeOf('aud-2')?.data.assetId).toBe('old-audio-2')
    expect(nodeOf('aud-2')?.data.status).toBe('failed')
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
      return { task_id: `task-${id}`, credits_left: 80, credit_cost: 2 }
    })
    const outcome = await runPlan(plan, deps())
    expect(generateCalls()).toEqual(['aud-1'])
    expect(outcome.stopped).toContain('画布或账号已变化')
    expect(nodeOf('aud-1')?.data.assetId).toBeUndefined()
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
    const running = runAudioBatch(plan, deps())
    await vi.runAllTimersAsync()
    useCanvasStore.getState().setBalances(12, 0)
    late.resolve({ credits: 999, freeCredits: 0, freeWallet: null })
    await running
    expect(useCanvasStore.getState().credits).toBe(12)
  })

  it('进度条只报本批次的镜头名（不写别的图）', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    const d = deps()
    await runPlan(plan, d)
    const named = d.progress.mock.calls
      .map(([patch]) => (patch as { current?: string }).current)
      .filter(Boolean)
    expect(named).toContain('镜头 g-1')
    expect(named).toContain('镜头 g-2')
  })
})
