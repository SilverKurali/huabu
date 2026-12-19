import { StrictMode } from 'react'

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  generate, getTask, listModels, refreshBalances, saveCanvas, validateAssets,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { useRunner } from '@/canvas/runnerStore'

import { StoryboardVideoBatchPanel } from './StoryboardVideoBatchPanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  listModels: vi.fn(),
  validateAssets: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

/**
 * 「批量生成视频」面板（R10）。
 *
 * 这里只测面板自己的承诺：默认勾选、上限、每镜真实价格/原因、确认前不生成、
 * 确认只发一次且只发选中的**视频**节点、确认期间参数漂移整批 0 提交、
 * 关窗不取消批次。执行器可靠性在 `runVideoBatch.test.ts` 里用 deferred 精确测。
 */

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig',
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
      // g-1：图片就绪、没有视频产物 → 默认勾选
      node('img-1', 'image', {
        prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
      }, { x: 0, y: 0 }),
      node('vid-1', 'video', { prompt: '第一镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
      // g-2：已有视频 → 不默认勾选
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('vid-2', 'video', {
        prompt: '第二镜运镜', modelId: 'uid-video-a', assetId: 'old-video-2', status: 'succeeded',
      }, { x: 400, y: 200 }),
      // g-3：图片就绪、没有视频产物 → 默认勾选
      node('img-3', 'image', {
        prompt: '第三镜画面', modelId: 'uid-image-a', assetId: 'asset-img-3', status: 'succeeded',
      }, { x: 0, y: 400 }),
      node('vid-3', 'video', { prompt: '第三镜运镜', modelId: 'uid-video-a' }, { x: 400, y: 400 }),
      // g-only：只有图片节点（列表里可见，但不可生成视频）
      node('img-only', 'image', {
        prompt: '只有图片', modelId: 'uid-image-a', assetId: 'asset-img-only', status: 'succeeded',
      }, { x: 0, y: 600 }),
      // g-no-source：源图片还没产物
      node('img-nosrc', 'image', { prompt: '没出图', modelId: 'uid-image-a' }, { x: 0, y: 800 }),
      node('vid-nosrc', 'video', { prompt: '等图', modelId: 'uid-video-a' }, { x: 400, y: 800 }),
    ],
    edges: patch.edges ?? [
      { id: 'e-1', source: 'img-1', target: 'vid-1' },
      { id: 'e-2', source: 'img-2', target: 'vid-2' },
      { id: 'e-3', source: 'img-3', target: 'vid-3' },
      { id: 'e-nosrc', source: 'img-nosrc', target: 'vid-nosrc' },
    ],
    groups: patch.groups ?? [
      group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 }),
      group('g-2', ['img-2', 'vid-2'], { x: 0, y: 200 }),
      group('g-3', ['img-3', 'vid-3'], { x: 0, y: 400 }),
      group('g-only', ['img-only'], { x: 0, y: 600 }),
      group('g-no-source', ['img-nosrc', 'vid-nosrc'], { x: 0, y: 800 }),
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

const onBack = vi.fn()
const onReveal = vi.fn()

function mount() {
  return render(<StoryboardVideoBatchPanel onBack={onBack} onRevealNode={onReveal} />)
}

const nodeOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)
const checked = (groupId: string) => (screen.getByTestId(`sbv-check-${groupId}`) as HTMLInputElement).checked
const confirmButton = () => screen.getByTestId('sbv-confirm') as HTMLButtonElement
const generateIds = () => vi.mocked(generate).mock.calls.map(([id]) => id)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(listModels).mockReset().mockResolvedValue([imageModel(), videoModel()])
  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => (
    ids.map((id) => ({ id, kind: 'image' }))
  ))
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 20, wallet: 'paid',
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({
    id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 20,
  }))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 80, freeCredits: 0, freeWallet: null })
  onBack.mockReset()
  onReveal.mockReset()
  useRunner.getState().reset()
  seed()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('选择：默认值、上限与每镜真实信息', () => {
  it('默认只勾没有视频产物且可执行的镜头；已有视频的不勾并提示重生成扣费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(false)
    expect(checked('g-3')).toBe(true)
    expect(screen.getByTestId('sbv-regen-g-2').textContent).toContain('再次扣费')
    expect(screen.getByTestId('sbv-regen-g-2').textContent).toContain('素材库')
    expect(screen.getByTestId('sbv-summary').textContent).toContain('已选 2/12')
  })

  it('只有图片节点的镜头也列出来，但不可选并说明不会自动建视频节点', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbv-item-g-only')).toBeTruthy()
    expect(screen.getByTestId('sbv-blocked-g-only').textContent).toContain('没有视频节点')
    expect(screen.getByTestId('sbv-blocked-g-only').textContent).toContain('不会自动')
    expect((screen.getByTestId('sbv-check-g-only') as HTMLInputElement).disabled).toBe(true)
  })

  it('源图片没就绪的镜头不可选，原因指向图片', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbv-blocked-g-no-source').textContent).toContain('本镜图片')
    expect((screen.getByTestId('sbv-check-g-no-source') as HTMLInputElement).disabled).toBe(true)
  })

  it('每镜显示真实视频模型名/价格，点确认之前一个任务都不发', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbv-status-g-1').textContent).toContain('视频模型 A')
    expect(screen.getByTestId('sbv-status-g-1').textContent).toContain('20 付费积分/次')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(vi.mocked(listModels)).not.toHaveBeenCalled()
  })

  it('超过 12 个时阻止并说明，不会自动截断', async () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    const edges: { id: string; source: string; target: string }[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', {
        prompt: '画面', modelId: 'uid-image-a', assetId: `asset-img-${index}`, status: 'succeeded',
      }, { x: 0, y: index * 100 }))
      nodes.push(node(`vid-${index}`, 'video', { prompt: '运镜', modelId: 'uid-video-a' }, { x: 400, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`, `vid-${index}`], { x: 0, y: index * 100 }))
      edges.push({ id: `e-${index}`, source: `img-${index}`, target: `vid-${index}` })
    }
    seed({ nodes, groups, edges })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-13')).toBe(false)

    fireEvent.click(screen.getByTestId('sbv-check-g-13'))
    expect(checked('g-13')).toBe(false)
    expect(screen.getByTestId('sbv-error').textContent).toContain('12')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('定位按钮把镜头交回画布上的视频节点', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbv-reveal-g-2'))
    expect(onReveal).toHaveBeenCalledWith('vid-2')
  })
})

describe('确认：只提交选中的视频节点、只提交一次', () => {
  it('确认后恰好只发选中的视频任务，图片节点一个都没被提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbv-check-g-3')) // 取消第三镜

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })

    expect(generateIds()).toEqual(['vid-1'])
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-task-vid-1')
    expect(nodeOf('vid-3')?.data.assetId).toBeUndefined()
    expect(nodeOf('vid-2')?.data.assetId).toBe('old-video-2')
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-img-1')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(confirmButton().disabled).toBe(true)
    expect(screen.getByTestId('sbv-progress').textContent).toContain('关闭窗口不会取消')
    expect(screen.getByTestId('sbv-progress-detail').textContent).toContain('/')
  })

  it('确认只发生一次：按钮已禁用，再点也不会重复提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    const times = vi.mocked(generate).mock.calls.length
    fireEvent.click(confirmButton())
    await act(async () => { await vi.runAllTimersAsync() })
    expect(vi.mocked(generate).mock.calls.length).toBe(times)
  })

  it('确认期间视频提示词被改：整批 0 提交，不拿旧快照付费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.getState().updateNodeData('vid-1', { prompt: '临时改的运镜' })
      return [imageModel(), videoModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbv-error').textContent).toContain('未生成任何视频')
    expect(screen.getByTestId('sbv-error').textContent).toContain('提示词已改变')
  })

  it('确认期间源图片被重新生成：整批 0 提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.getState().updateNodeData('img-1', { assetId: 'asset-img-1-new' })
      return [imageModel(), videoModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbv-error').textContent).toContain('本镜图片')
  })

  it('权威素材类型说源素材不是图片：候选就阻塞，不默认勾选也不会提交', async () => {
    // 服务端权威说这些"图片节点"的产物其实是文本：候选阶段必须挡住，
    // 与确认阶段同一口径（否则会默认勾上一批确认时必然被整批拦掉的镜头）
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => (
      ids.map((id) => ({ id, kind: 'text' }))
    ))
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbv-blocked-g-1').textContent).toContain('本镜图片')
    expect((screen.getByTestId('sbv-check-g-1') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByTestId('sbv-check-g-3') as HTMLInputElement).checked).toBe(false)
    expect(confirmButton().disabled).toBe(true)
    fireEvent.click(confirmButton())
    await act(async () => { await vi.runAllTimersAsync() })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('确认等待期间另一个运行真的开始了：本批不提交，也不谎称已确认', async () => {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: '画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
        }, { x: 0, y: 0 }),
        node('vid-1', 'video', { prompt: '运镜', modelId: 'uid-video-a' }, { x: 400, y: 0 }),
        node('txt-1', 'text', { prompt: '文案', modelId: 'uid-text' }, { x: 0, y: 400 }),
      ],
      edges: [{ id: 'e-1', source: 'img-1', target: 'vid-1' }],
      groups: [group('g-1', ['img-1', 'vid-1'], { x: 0, y: 0 })],
      models: [imageModel(), videoModel(), {
        uid: 'uid-text', id: 'text-a', provider: 'prov', display_name: '文本模型',
        kind: 'text', credit_rate: 1, supports_reference: false,
      }],
    })
    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    vi.mocked(getTask).mockImplementation((() => new Promise(() => {})) as never)

    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(confirmButton())
    await act(async () => { await Promise.resolve() })

    await act(async () => {
      void useRunner.getState().run(['txt-1'])
      await vi.runAllTimersAsync()
    })
    expect(useRunner.getState().running).toBe(true)

    await act(async () => {
      resolveModels([imageModel(), videoModel()])
      await vi.runAllTimersAsync()
    })

    expect(screen.getByTestId('sbv-error').textContent).toContain('本批没有提交')
    expect(screen.queryByTestId('sbv-progress')).toBeNull()
    expect((screen.getByTestId('sbv-check-g-1') as HTMLInputElement).checked).toBe(true)
    expect(generateIds()).toEqual(['txt-1'])

    useRunner.getState().cancel()
    useRunner.getState().reset()
    await act(async () => { await vi.runAllTimersAsync() })
  })

  it('已有运行在进行时确认按钮不可用，且不会提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    act(() => { useRunner.setState({ running: true, mode: 'canvas' }) })
    expect(confirmButton().disabled).toBe(true)
    fireEvent.click(confirmButton())
    await act(async () => { await vi.runAllTimersAsync() })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    act(() => { useRunner.getState().reset() })
  })
})

describe('确认是一次真正的异步流程（fresh 等待期间画布会变）', () => {
  /** 两镜都图就绪、都没有视频产物；第二镜额外挂一个配音节点 */
  function seedTwoShots() {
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

  it('确认的 fresh 目录还挂着时第二镜配音开始生成：整批 0 提交，不假 submitted，选择保留', async () => {
    seedTwoShots()
    // 挂住"确认时那一次" listModels（面板初始目录来自 store，不走这个接口）
    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)

    mount()
    // 先让 open 时的目录/素材元数据批查走完，两镜都按默认勾好
    await act(async () => { await vi.runAllTimersAsync() })
    // 用户明确把两镜都勾上（先取消再勾：之后的选择就不再跟默认值重算，
    // 这样"选择是否被保留"才是可观察的承诺，而不是被默认值静默改写）
    fireEvent.click(screen.getByTestId('sbv-check-g-2'))
    fireEvent.click(screen.getByTestId('sbv-check-g-2'))
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(screen.getByTestId('sbv-summary').textContent).toContain('已选 2/12')

    // 点确认：第一个 await（fresh 目录）还没回来
    await act(async () => {
      fireEvent.click(confirmButton())
      await Promise.resolve()
    })
    expect(vi.mocked(listModels)).toHaveBeenCalledTimes(1)

    // 这段 await 里，第二镜的配音真的开始生成（running + taskId）
    act(() => {
      useCanvasStore.getState().updateNodeData('aud-2', { status: 'running', taskId: 'task-aud-2' })
    })

    await act(async () => {
      resolveModels([imageModel(), videoModel()])
      await vi.runAllTimersAsync()
    })

    // 整批 0 提交：没有 generate、没有"已确认"、runner 也没被占住
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sbv-progress')).toBeNull()
    expect(useRunner.getState().running).toBe(false)
    // 原因清楚、并且明确是"这一镜的配音在生成中"
    const error = screen.getByTestId('sbv-error').textContent ?? ''
    expect(error).toContain('未生成任何视频')
    expect(error).toContain('配音')
    expect(error).toContain('g-2')
    // 选择保留，按钮没被锁死（可以处理完再确认一次）
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(confirmButton().disabled).toBe(false)
  })
})

describe('确认后的重新核对', () => {
  it('视频价格变了：第一次 0 提交并显示新价，第二次显式确认按新价提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockResolvedValue([imageModel(), videoModel({ credit_rate: 30 })])

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbv-error').textContent).toContain('价格')
    expect(screen.getByTestId('sbv-status-g-1').textContent).toContain('30 付费积分')
    // 只更新本面板本地目录，不发布到全局目录
    expect(useCanvasStore.getState().models[1].credit_rate).toBe(20)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['vid-1', 'vid-3'])
    expect(nodeOf('vid-1')?.data.assetId).toBe('asset-task-vid-1')
  })

  it('用户选过的镜头后来失效：仍可取消它，只生成剩下合法的那个', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbv-check-g-3'))
    fireEvent.click(screen.getByTestId('sbv-check-g-3'))
    expect(checked('g-1')).toBe(true)
    expect(checked('g-3')).toBe(true)

    act(() => {
      useCanvasStore.getState().updateNodeData('vid-3', { status: 'running', taskId: 'other' })
    })
    const box = screen.getByTestId('sbv-check-g-3') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(box.disabled).toBe(false)
    expect(screen.getByTestId('sbv-blocked-g-3').textContent).toContain('正在生成中')

    await act(async () => {
      fireEvent.click(box)
      await vi.runAllTimersAsync()
    })
    expect(checked('g-3')).toBe(false)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['vid-1'])
    expect(nodeOf('vid-3')?.data.assetId).toBeUndefined()
  })

  it('不可执行且未选中的镜头仍然不能被新选', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    const box = screen.getByTestId('sbv-check-g-only') as HTMLInputElement
    expect(box.disabled).toBe(true)
    fireEvent.click(box)
    expect(checked('g-only')).toBe(false)
    expect(screen.getByTestId('sbv-blocked-g-only').textContent).toContain('没有视频节点')
  })
})

describe('生命周期：面板与批次分开', () => {
  it('返回分镜表不影响已提交批次，重开面板能看到进度', async () => {
    const view = mount()
    await act(async () => { await vi.runAllTimersAsync() })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(useRunner.getState().mode).toBe('videos')

    act(() => { view.unmount() })
    expect(useRunner.getState().mode).toBe('videos')
    expect(useRunner.getState().total).toBe(2)

    const again = mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(within(again.container).getByTestId('sbv')).toBeTruthy()
    expect(useRunner.getState().total).toBe(2)
  })

  it('返回按钮把控制权交回分镜表', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbv-back'))
    expect(onBack).toHaveBeenCalled()
  })

  it('StrictMode 双挂载之后仍能正常确认提交', async () => {
    render(
      <StrictMode>
        <StoryboardVideoBatchPanel onBack={onBack} onRevealNode={onReveal} />
      </StrictMode>,
    )
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['vid-1', 'vid-3'])
  })

  it('卸载之后迟到的目录/归属响应不再更新界面', async () => {
    let resolveModels: ((value: ModelDto[]) => void) | null = null
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => { resolveModels = res })) as never)
    const view = mount()
    await act(async () => { await vi.runAllTimersAsync() })

    fireEvent.click(confirmButton())
    act(() => { view.unmount() })
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args) })
    await act(async () => {
      resolveModels?.([imageModel(), videoModel()])
      await Promise.resolve()
    })
    spy.mockRestore()
    expect(errors).toEqual([])
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })
})
