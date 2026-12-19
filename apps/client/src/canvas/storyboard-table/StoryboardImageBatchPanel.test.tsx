import { StrictMode } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  generate, getTask, listModels, refreshBalances, saveCanvas, validateAssets,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'
import { useRunner } from '@/canvas/runnerStore'

import { StoryboardImageBatchPanel } from './StoryboardImageBatchPanel'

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
 * 「批量生成图片」面板（R9）。
 *
 * 这里只测面板自己的承诺：默认勾选、上限、每镜真实价格/原因、确认前不生成、
 * 确认只发一次且只发选中项、确认期间参数漂移整批 0 提交、关闭不取消批次。
 * 执行器本身的可靠性在 `runImageBatch.test.ts` 里用 deferred 精确测。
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
  useCanvasStore.setState({
    nodes: patch.nodes ?? [
      node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
      node('img-2', 'image', { prompt: '第二镜', modelId: 'uid-image-a', assetId: 'old-2', status: 'succeeded' }, { x: 0, y: 200 }),
      node('img-3', 'image', { prompt: '第三镜', modelId: 'uid-image-a' }, { x: 0, y: 400 }),
    ],
    edges: patch.edges ?? [],
    groups: patch.groups ?? [
      group('g-1', ['img-1'], { x: 0, y: 0 }),
      group('g-2', ['img-2'], { x: 0, y: 200 }),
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
    models: patch.models ?? [imageModel()],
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
  return render(<StoryboardImageBatchPanel onBack={onBack} onRevealNode={onReveal} />)
}

const nodeOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)

const checked = (groupId: string) => (screen.getByTestId(`sbb-check-${groupId}`) as HTMLInputElement).checked
const confirmButton = () => screen.getByTestId('sbb-confirm') as HTMLButtonElement

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
  vi.mocked(validateAssets).mockReset().mockResolvedValue([])
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 97, credit_cost: 3,
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({
    id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 3,
  }))
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 97, freeCredits: 0, freeWallet: null })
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
  it('默认只勾没有图片产物且可执行的镜头；有旧图的不勾并提示重生成扣费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(false)
    expect(checked('g-3')).toBe(true)
    expect(screen.getByTestId('sbb-regen-g-2').textContent).toContain('再次扣费')
    expect(screen.getByTestId('sbb-summary').textContent).toContain('已选 2/12')
  })

  it('点确认之前一个任务都不发', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(vi.mocked(listModels)).not.toHaveBeenCalled()
  })

  it('超过 12 个时阻止并说明，不会自动截断', async () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', { prompt: '画面', modelId: 'uid-image-a' }, { x: 0, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`], { x: 0, y: index * 100 }))
    }
    seed({ nodes, groups })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-13')).toBe(false)

    fireEvent.click(screen.getByTestId('sbb-check-g-13'))
    expect(checked('g-13')).toBe(false)
    expect(screen.getByTestId('sbb-error').textContent).toContain('12')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('每镜显示真实模型名/价格；不可执行的镜头给出原因', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-busy', 'image', { prompt: '忙', modelId: 'uid-image-a', status: 'running' }, { x: 0, y: 200 }),
        node('img-nomodel', 'image', { prompt: '无模型' }, { x: 0, y: 400 }),
      ],
      groups: [
        group('g-1', ['img-1'], { x: 0, y: 0 }),
        group('g-busy', ['img-busy'], { x: 0, y: 200 }),
        group('g-nomodel', ['img-nomodel'], { x: 0, y: 400 }),
      ],
    })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbb-status-g-1').textContent).toContain('图片模型 A')
    expect(screen.getByTestId('sbb-status-g-1').textContent).toContain('3 付费积分/次')
    expect(screen.getByTestId('sbb-blocked-g-busy').textContent).toContain('正在生成中')
    expect(screen.getByTestId('sbb-blocked-g-nomodel').textContent).toContain('没有选')
    expect((screen.getByTestId('sbb-check-g-busy') as HTMLInputElement).disabled).toBe(true)
  })

  it('定位按钮把镜头交回画布，不改变勾选', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbb-reveal-g-3'))
    expect(onReveal).toHaveBeenCalledWith('img-3')
    expect(checked('g-3')).toBe(true)
  })
})

describe('确认：只提交选中项、只提交一次', () => {
  it('选 2 镜确认后恰好发 2 个 image 任务，其它节点不动', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbb-check-g-3')) // 取消第三镜

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })

    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1'])
    const state = useCanvasStore.getState()
    expect(state.nodes.find((one) => one.id === 'img-1')?.data.assetId).toBe('asset-task-img-1')
    expect(state.nodes.find((one) => one.id === 'img-3')?.data.assetId).toBeUndefined()
    expect(state.nodes.find((one) => one.id === 'img-2')?.data.assetId).toBe('old-2')
    expect(confirmButton().disabled).toBe(true)
    expect(screen.getByTestId('sbb-progress').textContent).toContain('关闭窗口不会取消')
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

  it('fresh 目录里模型消失：整批 0 生成并给出原因', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockResolvedValue([imageModel({ uid: 'uid-other', id: 'other' })])
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbb-error').textContent).toContain('未生成任何图片')
  })

  it('引用素材核对不到归属：候选直接标成不可生成，确认也不提交', async () => {
    seed({
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }, { x: 0, y: -120 }),
        node('img-1', 'image', { prompt: '', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [{ id: 'e', source: 'txt', target: 'img-1' }],
    })
    vi.mocked(validateAssets).mockResolvedValue([])
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sbb-blocked-g-1').textContent).toContain('不属于当前账号')
    expect(confirmButton().disabled).toBe(true)
    fireEvent.click(confirmButton())
    await act(async () => { await vi.runAllTimersAsync() })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })

  it('引用素材类型权威为 text：不算图片输入，模型不支持参考图也能提交', async () => {
    seed({
      nodes: [
        node('txt', 'text', { status: 'succeeded', assetId: 'asset-text' }, { x: 0, y: -120 }),
        node('img-1', 'image', { prompt: '', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
      ],
      groups: [group('g-1', ['img-1'])],
      edges: [{ id: 'e', source: 'txt', target: 'img-1' }],
      models: [imageModel({ supports_reference: false })],
    })
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'asset-text', kind: 'text' }])
    vi.mocked(listModels).mockResolvedValue([imageModel({ supports_reference: false })])
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.queryByTestId('sbb-blocked-g-1')).toBeNull()
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1'])
    expect(vi.mocked(generate).mock.calls[0]?.[3]).toEqual(['asset-text'])
  })

  it('确认期间提示词被改：整批 0 提交，不拿旧快照付费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    // 目录请求一变慢就改提示词（模拟 await 期间用户/别的面板改了参数）
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.getState().updateNodeData('img-3', { prompt: '临时改的' })
      return [imageModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbb-error').textContent).toContain('提示词已改变')
  })

  it('确认等待期间另一个运行真的开始了：本批不提交，也不谎称已确认', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-3', 'image', { prompt: '第三镜', modelId: 'uid-image-a' }, { x: 0, y: 400 }),
        node('txt-1', 'text', { prompt: '文案', modelId: 'uid-text' }, { x: 400, y: 0 }),
      ],
      groups: [group('g-1', ['img-1']), group('g-3', ['img-3'])],
      models: [imageModel(), {
        uid: 'uid-text', id: 'text-a', provider: 'prov', display_name: '文本模型',
        kind: 'text', credit_rate: 1, supports_reference: false,
      }],
    })
    // 目录请求挂住，等我们在这期间真的启动一次整图运行
    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    // 整图运行要一直跑到我们收尾为止
    vi.mocked(getTask).mockImplementation((() => new Promise(() => {})) as never)

    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(confirmButton())
    await act(async () => { await Promise.resolve() })

    // 真实的另一个运行：顶栏「运行全部」跑的是未选中的文本节点
    await act(async () => {
      void useRunner.getState().run(['txt-1'])
      await vi.runAllTimersAsync()
    })
    expect(useRunner.getState().running).toBe(true)

    await act(async () => {
      resolveModels([imageModel()])
      await vi.runAllTimersAsync()
    })

    // 批次没被提交，按钮也没被"永久锁死"
    expect(screen.getByTestId('sbb-error').textContent).toContain('本批没有提交')
    expect(screen.queryByTestId('sbb-progress')).toBeNull()
    expect((screen.getByTestId('sbb-check-g-1') as HTMLInputElement).checked).toBe(true)
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['txt-1'])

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

describe('确认后的重新核对', () => {
  it('价格变了：第一次 0 提交并显示新价，第二次显式确认按新价提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    // 后台把价格从 3 调到 9：确认时的权威目录是 9
    vi.mocked(listModels).mockResolvedValue([imageModel({ credit_rate: 9 })])

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sbb-error').textContent).toContain('价格')
    // 界面必须显示新价（本地目录），否则用户永远没法"重新核对"
    expect(screen.getByTestId('sbb-status-g-1').textContent).toContain('9 付费积分')
    // 只更新本面板，不发布到全局目录
    expect(useCanvasStore.getState().models[0].credit_rate).toBe(3)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1', 'img-3'])
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-task-img-1')
  })

  it('用户选过的镜头后来失效：仍可取消它，只生成剩下合法的那个', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    // 用户动过选择（默认值不再自动跟随），此时 g-3 是用户明确勾上的
    fireEvent.click(screen.getByTestId('sbb-check-g-3'))
    fireEvent.click(screen.getByTestId('sbb-check-g-3'))
    expect(checked('g-1')).toBe(true)
    expect(checked('g-3')).toBe(true)

    // g-3 被别处占用（开始生成中）：已选中的它必须仍然能取消
    act(() => {
      useCanvasStore.getState().updateNodeData('img-3', { status: 'running', taskId: 'other' })
    })
    const box = screen.getByTestId('sbb-check-g-3') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(box.disabled).toBe(false)
    expect(screen.getByTestId('sbb-blocked-g-3').textContent).toContain('正在生成中')

    await act(async () => {
      fireEvent.click(box)
      await vi.runAllTimersAsync()
    })
    expect(checked('g-3')).toBe(false)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1'])
    expect(nodeOf('img-3')?.data.assetId).toBeUndefined()
  })

  it('不可执行且未选中的镜头仍然不能被新选', async () => {
    seed({
      nodes: [
        node('img-1', 'image', { prompt: '第一镜', modelId: 'uid-image-a' }, { x: 0, y: 0 }),
        node('img-busy', 'image', { prompt: '忙', modelId: 'uid-image-a', status: 'running' }, { x: 0, y: 200 }),
      ],
      groups: [group('g-1', ['img-1']), group('g-busy', ['img-busy'], { x: 0, y: 200 })],
    })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect((screen.getByTestId('sbb-check-g-busy') as HTMLInputElement).disabled).toBe(true)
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
    expect(useRunner.getState().mode).toBe('images')

    // 关掉面板：批次不取消
    act(() => { view.unmount() })
    expect(useRunner.getState().mode).toBe('images')
    expect(useRunner.getState().total).toBe(2)

    // 重新打开同一张图：能看到这次的进度
    const again = mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(within(again.container).getByTestId('sbb')).toBeTruthy()
    expect(useRunner.getState().total).toBe(2)
  })

  it('返回按钮把控制权交回分镜表', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sbb-back'))
    expect(onBack).toHaveBeenCalled()
  })

  it('StrictMode 双挂载之后仍能正常确认提交', async () => {
    render(
      <StrictMode>
        <StoryboardImageBatchPanel onBack={onBack} onRevealNode={onReveal} />
      </StrictMode>,
    )
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['img-1', 'img-3'])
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
      resolveModels?.([])
      await Promise.resolve()
    })
    spy.mockRestore()
    expect(errors).toEqual([])
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })
})
