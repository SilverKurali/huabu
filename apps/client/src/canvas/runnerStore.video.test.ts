import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { generate, getTask, refreshBalances, saveCanvas, type ModelDto, type TaskDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import { buildVideoBatchPlan, planVideoBatch, type VideoBatchPlan } from './storyboard-table/videoBatch'
import { buildImageBatchPlan, planImageBatch, type ImageBatchPlan } from './storyboard-table/imageBatch'
import { useRunner } from './runnerStore'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

/**
 * 运行锁 / 运行世代（R10 视频批次）。
 *
 * 视频批次必须与整图运行、图片批次**共用同一把** running 锁、同一个 runSeq，
 * 否则会出现"图片批次在跑时视频批次又开一批"这种重复扣费。
 */

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig',
].join('.')

const imageModel: ModelDto = {
  uid: 'uid-image-a', id: 'image-a', provider: 'prov', display_name: '图片模型 A',
  kind: 'image', credit_rate: 3, supports_reference: true,
}
const videoModel: ModelDto = {
  uid: 'uid-video-a', id: 'video-a', provider: 'prov', display_name: '视频模型 A',
  kind: 'video', credit_rate: 20, supports_reference: true,
}

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id, type: kind, position,
  data: { kind, title: id, status: 'idle', ...patch },
})

const group = (id: string, memberIds: string[]): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: 0, y: 0, w: 420, h: 440, memberIds,
})

function seed() {
  useCanvasStore.setState({
    nodes: [
      node('img-1', 'image', {
        prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
      }, { x: 0, y: 0 }),
      node('vid-1', 'video', { prompt: '第一镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('vid-2', 'video', { prompt: '第二镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 200 }),
    ],
    edges: [
      { id: 'e-1', source: 'img-1', target: 'vid-1' },
      { id: 'e-2', source: 'img-2', target: 'vid-2' },
    ],
    groups: [group('g-1', ['img-1', 'vid-1']), group('g-2', ['img-2', 'vid-2'])],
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
    models: [imageModel, videoModel],
    modelsLoaded: true,
    credits: 100,
    freeCredits: 0,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p' })
}

function contextOf() {
  const state = useCanvasStore.getState()
  return {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    models: state.models,
    credits: state.credits,
    freeCredits: state.freeCredits,
  }
}

function makeVideoPlan(selected = ['g-1', 'g-2']): VideoBatchPlan {
  const context = contextOf()
  const table = planVideoBatch(context)
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const result = buildVideoBatchPlan({
    context,
    items: table.items.filter((item) => selected.includes(item.groupId)),
    binding,
    token: currentToken(),
    navigation: useProjectStore.getState().canvasId,
    freshModels: context.models,
    ownedAssets: table.items
      .map((item) => item.sourceAssetId)
      .filter((id): id is string => Boolean(id))
      .map((id) => ({ id, kind: 'image' })),
    balances: { credits: context.credits, freeCredits: context.freeCredits },
  })
  if (!result.ok) throw new Error(result.message)
  return result.plan
}

function makeImagePlan(selected = ['g-1']): ImageBatchPlan {
  const context = contextOf()
  const table = planImageBatch(context)
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const result = buildImageBatchPlan({
    context,
    items: table.items.filter((item) => selected.includes(item.groupId)),
    binding,
    token: currentToken(),
    navigation: useProjectStore.getState().canvasId,
    freshModels: context.models,
    ownedAssets: [],
    balances: { credits: context.credits, freeCredits: context.freeCredits },
  })
  if (!result.ok) throw new Error(result.message)
  return result.plan
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const succeeded = (id: string, assetId: string): TaskDto => ({
  id, status: 'succeeded', asset_id: assetId, error_code: null, error_message: null, credit_cost: 20,
})

const assetOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)?.data.assetId
const generateCalls = () => vi.mocked(generate).mock.calls.map(([id]) => id)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 20,
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => succeeded(id, `asset-${id}`))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  useRunner.getState().reset()
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('视频批次的运行条进度', () => {
  it('mode 是 videos，总数/完成数与选中镜头一致，只写视频节点', async () => {
    const outcome = useRunner.getState().runStoryboardVideos(makeVideoPlan())
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('videos')
    expect(state.total).toBe(2)
    expect(state.done).toBe(2)
    expect(state.failed).toEqual([])
    expect(state.pending).toEqual([])
    expect(generateCalls()).toEqual(['vid-1', 'vid-2'])
    expect(assetOf('vid-1')).toBe('asset-task-vid-1')
    expect(assetOf('vid-2')).toBe('asset-task-vid-2')
    expect(assetOf('img-1')).toBe('asset-img-1')
  })
})

describe('三种运行共用一把 running 锁', () => {
  it('整图运行在跑时，视频批次直接返回，一个任务都不提交', async () => {
    const plan = makeVideoPlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const running = useRunner.getState().run()
    await vi.runAllTimersAsync()

    await useRunner.getState().runStoryboardVideos(plan)
    expect(useRunner.getState().mode).toBe('canvas')
    // 只有整图运行提交了自己的第一个节点，视频批次一个任务都没发
    expect(generateCalls()).toEqual(['img-1'])

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-vid-1', 'asset-v'))
    await vi.runAllTimersAsync()
    await running
  })

  it('视频批次在跑时，运行全部与图片批次都直接返回', async () => {
    const videoPlan = makeVideoPlan()
    const imagePlan = makeImagePlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardVideos(videoPlan)
    await vi.runAllTimersAsync()
    expect(useRunner.getState().mode).toBe('videos')

    const callsBefore = vi.mocked(generate).mock.calls.length
    await useRunner.getState().run()
    await useRunner.getState().runStoryboardImages(imagePlan)
    expect(vi.mocked(generate).mock.calls.length).toBe(callsBefore)

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-vid-1', 'asset-v'))
    await vi.runAllTimersAsync()
    await batch
  })

  it('图片批次在跑时，视频批次直接返回（不并发扣费）', async () => {
    const imagePlan = makeImagePlan()
    const videoPlan = makeVideoPlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardImages(imagePlan)
    await vi.runAllTimersAsync()
    expect(useRunner.getState().mode).toBe('images')

    const callsBefore = vi.mocked(generate).mock.calls.length
    await useRunner.getState().runStoryboardVideos(videoPlan)
    expect(vi.mocked(generate).mock.calls.length).toBe(callsBefore)

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-img-1', 'asset-i'))
    await vi.runAllTimersAsync()
    await batch
  })
})

describe('视频批次的上下文护栏与世代', () => {
  it('普通导航切图：运行条被清空，不写旧镜头标题/未确认记录', async () => {
    const plan = makeVideoPlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-vid-1') {
        useCanvasStore.setState({ canvasId: 'canvas-2' })
        useProjectStore.setState({ canvasId: 'canvas-2' })
      }
      return succeeded(id, `asset-${id}`)
    })
    const outcome = useRunner.getState().runStoryboardVideos(plan)
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('canvas')
    expect(state.current).toBe('')
    expect(state.total).toBe(0)
    expect(state.pending).toEqual([])
    expect(assetOf('vid-1')).toBeUndefined()
  })

  it('reset 之后旧视频批次的终态不落地，也不改新批次进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardVideos(makeVideoPlan(['g-1']))
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    gate.resolve(succeeded('task-vid-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await batch

    expect(assetOf('vid-1')).toBeUndefined()
    const state = useRunner.getState()
    expect(state.mode).toBe('canvas')
    expect(state.done).toBe(0)
    expect(state.failed).toEqual([])
  })

  it('旧批次失效后新视频批次照常开始并独占进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValueOnce(gate.promise as never)
    const oldRun = useRunner.getState().run()
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    vi.mocked(getTask).mockImplementation(async (id) => succeeded(id, `asset-${id}`))
    const batch = useRunner.getState().runStoryboardVideos(makeVideoPlan(['g-2']))
    await vi.runAllTimersAsync()
    await batch

    gate.resolve(succeeded('task-vid-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await oldRun

    const state = useRunner.getState()
    expect(state.mode).toBe('videos')
    expect(state.done).toBe(1)
    expect(assetOf('vid-2')).toBe('asset-task-vid-2')
    expect(assetOf('vid-1')).toBeUndefined()
  })
})
