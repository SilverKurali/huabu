import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { generate, getTask, refreshBalances, saveCanvas, type ModelDto, type TaskDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  buildImageBatchPlan, planImageBatch, type ImageBatchPlan,
} from './storyboard-table/imageBatch'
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
 * 运行锁 / 运行世代（R9）。
 *
 * 真实缺陷：登出或 reset 会清掉 `running` 锁，但旧实例的 await 还在飞；
 * 旧回执与旧最终 `set` 会把**新批次**的进度、余额、节点状态写回去。
 * 这里用 deferred 的 getTask 精确复现"旧实例迟到落地"。
 */

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig',
].join('.')

const imageModel: ModelDto = {
  uid: 'uid-image-a',
  id: 'image-a',
  provider: 'prov',
  display_name: '图片模型 A',
  kind: 'image',
  credit_rate: 3,
  supports_reference: true,
}

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id, type: kind, position,
  data: { kind, title: id, status: 'idle', modelId: 'uid-image-a', prompt: '内容', ...patch },
})

const group = (id: string, memberIds: string[]): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: 0, y: 0, w: 420, h: 440, memberIds,
})

function seed() {
  useCanvasStore.setState({
    nodes: [
      node('img-1', 'image', { prompt: '第一镜' }, { x: 0, y: 0 }),
      node('img-2', 'image', { prompt: '第二镜' }, { x: 0, y: 200 }),
    ],
    edges: [],
    groups: [group('g-1', ['img-1']), group('g-2', ['img-2'])],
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
    models: [imageModel],
    modelsLoaded: true,
    credits: 100,
    freeCredits: 0,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p' })
}

function makePlan(selected = ['g-1', 'g-2']): ImageBatchPlan {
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
  id, status: 'succeeded', asset_id: assetId, error_code: null, error_message: null, credit_cost: 3,
})

const assetOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)?.data.assetId

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 97, credit_cost: 3,
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => succeeded(id, `asset-${id}`))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  useRunner.getState().reset()
  seed()
})

afterEach(() => { vi.useRealTimers() })

describe('两种运行方式共用一把 running 锁', () => {
  it('整图运行在跑时，批量出图直接返回，一个任务都不提交', async () => {
    // 计划要在另一个运行开始之前确认（确认时节点还没忙）
    const plan = makePlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const running = useRunner.getState().run()
    await vi.runAllTimersAsync()
    await useRunner.getState().runStoryboardImages(plan)
    expect(useRunner.getState().mode).toBe('canvas')
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1'])

    // 收拾现场：停止后续并让挂着的任务返回
    useRunner.getState().cancel()
    gate.resolve(succeeded('task-img-1', 'asset-1'))
    await vi.runAllTimersAsync()
    await running
  })

  it('批量出图在跑时，运行全部直接返回', async () => {
    const plan = makePlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardImages(plan)
    await vi.runAllTimersAsync()
    expect(useRunner.getState().mode).toBe('images')

    const callsBefore = vi.mocked(generate).mock.calls.length
    await useRunner.getState().run()
    expect(vi.mocked(generate).mock.calls.length).toBe(callsBefore)

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-img-1', 'asset-1'))
    await vi.runAllTimersAsync()
    await batch
  })
})

describe('批次进度写进原运行条', () => {
  it('模式/总数/完成数与选中镜头一致，失败与待确认分开', async () => {
    const outcome = useRunner.getState().runStoryboardImages(makePlan())
    await vi.runAllTimersAsync()
    await outcome
    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('images')
    expect(state.total).toBe(2)
    expect(state.done).toBe(2)
    expect(state.failed).toEqual([])
    expect(state.pending).toEqual([])
    expect(assetOf('img-1')).toBe('asset-task-img-1')
    expect(assetOf('img-2')).toBe('asset-task-img-2')
  })

  it('停止后续后把「提前结束」原因写进运行条，而不是悄悄当成正常跑完', async () => {
    const plan = makePlan()
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardImages(plan)
    await vi.runAllTimersAsync()

    useRunner.getState().cancel()
    gate.resolve(succeeded('task-img-1', 'asset-1'))
    await vi.runAllTimersAsync()
    await batch

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.done).toBe(1)
    // C1：stop 原因必须活着走出 startBatch，否则「本轮 1/2」看起来像正常结束
    expect(state.stopped).toContain('停止')
    // 停止后不再提交后面的镜头
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1'])
  })
})

describe('批次进度也受完整上下文约束', () => {
  it('普通导航切图（没有 reset）：运行条被清空，不写旧镜头标题/未确认记录', async () => {
    const plan = makePlan(['g-1', 'g-2'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 'task-img-1') {
        useCanvasStore.setState({ canvasId: 'canvas-2' })
        useProjectStore.setState({ canvasId: 'canvas-2' })
        return succeeded(id, `asset-${id}`)
      }
      return succeeded(id, `asset-${id}`)
    })
    const outcome = useRunner.getState().runStoryboardImages(plan)
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.mode).toBe('canvas')
    expect(state.current).toBe('')
    expect(state.total).toBe(0)
    expect(state.pending).toEqual([])
    expect(state.failed).toEqual([])
    expect(assetOf('img-1')).toBeUndefined()
  })

  it('同一张图重新装载时旧批次迟到：运行条同样不写旧标题', async () => {
    const plan = makePlan(['g-1'])
    vi.mocked(getTask).mockImplementation(async (id) => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: '同一张图', version: 9,
        viewport: {}, nodes: [], edges: [],
      } as never)
      return succeeded(id, `asset-${id}`)
    })
    const outcome = useRunner.getState().runStoryboardImages(plan)
    await vi.runAllTimersAsync()
    await outcome

    const state = useRunner.getState()
    expect(state.current).toBe('')
    expect(state.pending).toEqual([])
    expect(state.done).toBe(0)
  })
})

describe('运行世代：旧实例迟到不再写', () => {
  it('reset 之后旧整图运行的回执/终态/余额都不落地', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const running = useRunner.getState().run()
    await vi.runAllTimersAsync()

    // 用户登出/重置：锁被清掉，旧运行还在等任务
    useRunner.getState().reset()
    useCanvasStore.setState({ credits: 7, freeCredits: 3 })

    gate.resolve(succeeded('task-img-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await running

    // 旧实例既没有写节点，也没有写进度或余额
    expect(assetOf('img-1')).toBeUndefined()
    expect(useCanvasStore.getState().credits).toBe(7)
    const state = useRunner.getState()
    expect(state.running).toBe(false)
    expect(state.failed).toEqual([])
    expect(state.warnings).toEqual([])
    expect(state.done).toBe(0)
  })

  it('reset 之后旧批次的终态不落地，也不改新批次进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(gate.promise as never)
    const batch = useRunner.getState().runStoryboardImages(makePlan(['g-1']))
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    gate.resolve(succeeded('task-img-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await batch

    expect(assetOf('img-1')).toBeUndefined()
    const state = useRunner.getState()
    expect(state.mode).toBe('canvas')
    expect(state.done).toBe(0)
    expect(state.failed).toEqual([])
  })

  it('旧实例失效后新批次照常开始并独占进度', async () => {
    const gate = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValueOnce(gate.promise as never)
    const oldRun = useRunner.getState().run()
    await vi.runAllTimersAsync()

    useRunner.getState().reset()
    vi.mocked(getTask).mockImplementation(async (id) => succeeded(id, `asset-${id}`))
    const batch = useRunner.getState().runStoryboardImages(makePlan(['g-2']))
    await vi.runAllTimersAsync()
    await batch

    // 旧运行迟到落地不影响新批次的结果
    gate.resolve(succeeded('task-img-1', 'late-asset'))
    await vi.runAllTimersAsync()
    await oldRun

    const state = useRunner.getState()
    expect(state.mode).toBe('images')
    expect(state.done).toBe(1)
    expect(assetOf('img-2')).toBe('asset-task-img-2')
    expect(assetOf('img-1')).toBeUndefined()
  })
})
