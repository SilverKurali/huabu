import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generate, getTask, refreshBalances, saveCanvas, type ModelDto, type TaskDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  buildAudioBatchPlan, planAudioBatch, type AudioBatchPlan,
} from './storyboard-table/audioBatch'
import { buildImageBatchPlan, planImageBatch, type ImageBatchPlan } from './storyboard-table/imageBatch'
import { buildVideoBatchPlan, planVideoBatch, type VideoBatchPlan } from './storyboard-table/videoBatch'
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
 * 运行锁 / 运行世代（R14 配音批次）。
 *
 * 配音批次必须与整图运行、图片批次、视频批次**共用同一把** running 锁、同一个 runSeq，
 * 否则会出现"视频批次在跑时配音批次又开一批"这种重复扣费。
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
const audioModel: ModelDto = {
  uid: 'uid-audio-a', id: 'audio-a', provider: 'prov', display_name: '配音模型 A',
  kind: 'audio', credit_rate: 2, supports_reference: false,
  voices: [{ id: 'v-male', label: '男声·沉稳' }, { id: 'v-female', label: '女声·清亮' }],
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
      node('aud-1', 'audio', { prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 800, y: 0 }),
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('aud-2', 'audio', { prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female' }, { x: 800, y: 200 }),
    ],
    edges: [
      { id: 'e-1', source: 'img-1', target: 'vid-1' },
    ],
    groups: [
      group('g-1', ['img-1', 'vid-1', 'aud-1']),
      group('g-2', ['img-2', 'aud-2']),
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
    models: [imageModel, videoModel, audioModel],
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

function makeAudioPlan(selected = ['g-1', 'g-2']): AudioBatchPlan {
  const context = contextOf()
  const table = planAudioBatch(context)
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  const result = buildAudioBatchPlan({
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

function makeVideoPlan(selected = ['g-1']): VideoBatchPlan {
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
    ownedAssets: [{ id: 'asset-img-1', kind: 'image' }],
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
  id, status: 'succeeded', asset_id: assetId, error_code: null, error_message: null, credit_cost: 2,
})

const assetOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)?.data.assetId
const generateCalls = () => vi.mocked(generate).mock.calls.map(([id]) => id)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 2,
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => succeeded(id, `asset-${id}`))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  useRunner.getState().reset()
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('配音批次的运行条进度', () => {
  it('mode 是 audios，总数/完成数与选中镜头一致，只写音频节点', async () => {
    const outcome = useRunner.getState().runStoryboardAudios(makeAudioPlan())
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('audios')
    expect(state.total).toBe(2)
    expect(state.done).toBe(2)
    expect(state.failed).toEqual([])
    expect(state.pending).toEqual([])
    expect(generateCalls()).toEqual(['aud-1', 'aud-2'])
    expect(assetOf('aud-1')).toBe('asset-task-aud-1')
    expect(assetOf('aud-2')).toBe('asset-task-aud-2')
    // 图片/视频一个都没被提交
    expect(assetOf('img-1')).toBe('asset-img-1')
    expect(assetOf('vid-1')).toBeUndefined()
  })
})

describe('四种运行共用一把 running 锁', () => {
  it('整图运行在跑时，配音批次直接返回，一个任务都不提交', async () => {
    const plan = makeAudioPlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const running = useRunner.getState().run()
    await vi.runAllTimersAsync()

    await useRunner.getState().runStoryboardAudios(plan)
    expect(useRunner.getState().mode).toBe('canvas')
    expect(generateCalls()).toEqual(['img-1'])

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-img-1', 'asset-i'))
    await vi.runAllTimersAsync()
    await running
  })

  it('配音批次在跑时，运行全部与图片/视频批次都直接返回', async () => {
    const audioPlan = makeAudioPlan()
    // 计划在批次开始**之前**造好：批次一开始跑，同组的配音节点就是忙态，
    // 视频候选会被正确地挡住（那是另一条边界，不是这条锁的考点）
    const imagePlan = makeImagePlan()
    const videoPlan = makeVideoPlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardAudios(audioPlan)
    await vi.runAllTimersAsync()
    expect(useRunner.getState().mode).toBe('audios')

    const callsBefore = vi.mocked(generate).mock.calls.length
    await useRunner.getState().run()
    await useRunner.getState().runStoryboardImages(imagePlan)
    await useRunner.getState().runStoryboardVideos(videoPlan)
    expect(vi.mocked(generate).mock.calls.length).toBe(callsBefore)

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-aud-1', 'asset-a'))
    await vi.runAllTimersAsync()
    await batch
  })

  it('视频批次在跑时，配音批次直接返回（不并发扣费）', async () => {
    const videoPlan = makeVideoPlan()
    const audioPlan = makeAudioPlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardVideos(videoPlan)
    await vi.runAllTimersAsync()
    expect(useRunner.getState().mode).toBe('videos')

    const callsBefore = vi.mocked(generate).mock.calls.length
    await useRunner.getState().runStoryboardAudios(audioPlan)
    expect(vi.mocked(generate).mock.calls.length).toBe(callsBefore)

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-vid-1', 'asset-v'))
    await vi.runAllTimersAsync()
    await batch
  })
})

describe('配音批次的上下文护栏与世代', () => {
  it('普通导航切图：运行条被清空，不写旧镜头标题/未确认记录', async () => {
    const plan = makeAudioPlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-aud-1') {
        useCanvasStore.setState({ canvasId: 'canvas-2' })
        useProjectStore.setState({ canvasId: 'canvas-2' })
      }
      return succeeded(id, `asset-${id}`)
    })
    const outcome = useRunner.getState().runStoryboardAudios(plan)
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('canvas')
    expect(state.current).toBe('')
    expect(state.total).toBe(0)
    expect(state.pending).toEqual([])
    expect(assetOf('aud-1')).toBeUndefined()
  })

  it('reset 之后旧配音批次的终态不落地，也不改新批次进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardAudios(makeAudioPlan(['g-1']))
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    gate.resolve(succeeded('task-aud-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await batch

    expect(assetOf('aud-1')).toBeUndefined()
    const state = useRunner.getState()
    expect(state.mode).toBe('canvas')
    expect(state.done).toBe(0)
    expect(state.failed).toEqual([])
  })

  it('旧批次失效后新配音批次照常开始并独占进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValueOnce(gate.promise as never)
    const oldRun = useRunner.getState().run()
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    vi.mocked(getTask).mockImplementation(async (id) => succeeded(id, `asset-${id}`))
    const batch = useRunner.getState().runStoryboardAudios(makeAudioPlan(['g-2']))
    await vi.runAllTimersAsync()
    await batch

    gate.resolve(succeeded('task-img-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await oldRun

    const state = useRunner.getState()
    expect(state.mode).toBe('audios')
    expect(state.done).toBe(1)
    expect(assetOf('aud-2')).toBe('asset-task-aud-2')
    expect(assetOf('img-1')).toBe('asset-img-1')
  })
})
