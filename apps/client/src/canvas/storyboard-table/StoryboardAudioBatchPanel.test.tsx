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

import { StoryboardAudioBatchPanel } from './StoryboardAudioBatchPanel'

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
 * 「批量生成配音」面板（R14）。
 *
 * 这里测面板自己的承诺：默认只勾无音频产物的镜头、每镜真实台词/模型/音色/价格、
 * 无 audio 与含正文引用的镜头禁选并给出口、确认前不生成、确认只发一次且只发选中的
 * **音频**节点、fresh 等待期间任何漂移整批 0 提交（含换 token / 换导航 / 同 ID 重载），
 * 关窗不取消批次。执行器可靠性在 `runAudioBatch.test.ts` 里精确测。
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

/** 目录里没有音色列表的配音模型：面板不许编造音色 */
const plainAudioModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-audio-plain',
  id: 'audio-plain',
  provider: 'prov',
  display_name: '配音模型 无音色',
  kind: 'audio',
  credit_rate: 1,
  supports_reference: false,
  voices: [],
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
      // g-1：没有音频产物 → 默认勾选
      node('img-1', 'image', {
        prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
      }, { x: 0, y: 0 }),
      node('aud-1', 'audio', { prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 0 }),
      // g-2：已有音频 → 不默认勾选
      node('img-2', 'image', {
        prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
      }, { x: 0, y: 200 }),
      node('aud-2', 'audio', {
        prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female',
        assetId: 'old-audio-2', status: 'succeeded',
      }, { x: 400, y: 200 }),
      // g-3：没有配音节点
      node('img-3', 'image', {
        prompt: '第三镜画面', modelId: 'uid-image-a', assetId: 'asset-img-3', status: 'succeeded',
      }, { x: 0, y: 400 }),
      // g-4：配音节点带手动引用（服务端会用引用正文朗读）
      node('img-4', 'image', {
        prompt: '第四镜画面', modelId: 'uid-image-a', assetId: 'asset-img-4', status: 'succeeded',
      }, { x: 0, y: 600 }),
      node('aud-4', 'audio', {
        prompt: '第四镜台词', modelId: 'uid-audio-a', voice: 'v-male', refAssetIds: ['asset-txt-4'],
      }, { x: 400, y: 600 }),
      // g-5：模型没有音色目录，节点也就没有音色 → 不编造，正常可选
      node('img-5', 'image', {
        prompt: '第五镜画面', modelId: 'uid-image-a', assetId: 'asset-img-5', status: 'succeeded',
      }, { x: 0, y: 800 }),
      node('aud-5', 'audio', { prompt: '第五镜台词', modelId: 'uid-audio-plain' }, { x: 400, y: 800 }),
    ],
    edges: patch.edges ?? [],
    groups: patch.groups ?? [
      group('g-1', ['img-1', 'aud-1'], { x: 0, y: 0 }),
      group('g-2', ['img-2', 'aud-2'], { x: 0, y: 200 }),
      group('g-3', ['img-3'], { x: 0, y: 400 }),
      group('g-4', ['img-4', 'aud-4'], { x: 0, y: 600 }),
      group('g-5', ['img-5', 'aud-5'], { x: 0, y: 800 }),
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
    models: patch.models ?? [imageModel(), audioModel(), plainAudioModel()],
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
  return render(<StoryboardAudioBatchPanel onBack={onBack} onRevealNode={onReveal} />)
}

const nodeOf = (id: string) => useCanvasStore.getState().nodes.find((one) => one.id === id)
const checked = (groupId: string) => (screen.getByTestId(`sba-check-${groupId}`) as HTMLInputElement).checked
const confirmButton = () => screen.getByTestId('sba-confirm') as HTMLButtonElement
const generateIds = () => vi.mocked(generate).mock.calls.map(([id]) => id)
const callAt = (index: number) => vi.mocked(generate).mock.calls[index]

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(listModels).mockReset().mockResolvedValue([imageModel(), audioModel(), plainAudioModel()])
  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => (
    ids.map((id) => ({ id, kind: 'text' }))
  ))
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({
    task_id: `task-${id}`, credits_left: 80, credit_cost: 2, wallet: 'paid',
  }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({
    id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 2,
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

describe('选择：默认值、真实台词与音色', () => {
  it('默认只勾没有音频产物且可执行的镜头；已有音频的不勾并提示再次扣费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(false)
    expect(checked('g-5')).toBe(true)
    const regen = screen.getByTestId('sba-regen-g-2').textContent ?? ''
    expect(regen).toContain('再次扣费')
    expect(regen).toContain('素材中心')
    expect(regen).toContain('不保证对应当前台词')
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 2/12')
  })

  it('每镜显示真实台词/模型/音色/价格，确认前一个任务都不发', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sba-prompt-g-1').textContent).toContain('第一镜台词')
    const status = screen.getByTestId('sba-status-g-1').textContent ?? ''
    expect(status).toContain('配音模型 A')
    expect(status).toContain('男声·沉稳')
    expect(status).toContain('2 付费积分')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(vi.mocked(listModels)).not.toHaveBeenCalled()
  })

  it('模型没有音色目录时显示「无音色」，不编造任何音色名', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    const status = screen.getByTestId('sba-status-g-5').textContent ?? ''
    expect(status).toContain('无音色')
    expect(status).not.toContain('男声')
    expect(screen.queryByTestId('sba-blocked-g-5')).toBeNull()
  })

  it('没有配音节点的镜头也列出来，但不可选并说明不会自动建节点', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sba-item-g-3')).toBeTruthy()
    const blocked = screen.getByTestId('sba-blocked-g-3').textContent ?? ''
    expect(blocked).toContain('没有配音节点')
    expect(blocked).toContain('不会自动创建')
    expect((screen.getByTestId('sba-check-g-3') as HTMLInputElement).disabled).toBe(true)
  })

  it('配音节点含正文引用：禁选、说明原因、提供定位到原节点的出口', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    const blocked = screen.getByTestId('sba-blocked-g-4').textContent ?? ''
    expect(blocked).toContain('引用素材')
    expect(blocked).toContain('上游文字')
    expect(blocked).toContain('移除引用')
    expect((screen.getByTestId('sba-check-g-4') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('sba-reveal-g-4'))
    expect(onReveal).toHaveBeenCalledWith('aud-4')
  })

  it('定位按钮把没有配音节点的镜头交回它的图片节点', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sba-reveal-g-3'))
    expect(onReveal).toHaveBeenCalledWith('img-3')
  })

  it('超过 12 个时阻止并说明，不会自动截断', async () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', {
        prompt: '画面', modelId: 'uid-image-a', assetId: `asset-img-${index}`, status: 'succeeded',
      }, { x: 0, y: index * 100 }))
      nodes.push(node(`aud-${index}`, 'audio', {
        prompt: `第 ${index} 镜台词`, modelId: 'uid-audio-a', voice: 'v-male',
      }, { x: 400, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`, `aud-${index}`], { x: 0, y: index * 100 }))
    }
    seed({ nodes, groups })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-13')).toBe(false)
    fireEvent.click(screen.getByTestId('sba-check-g-13'))
    expect(checked('g-13')).toBe(false)
    expect(screen.getByTestId('sba-error').textContent).toContain('12')
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })
})

describe('确认：只提交选中的配音、只提交一次', () => {
  it('确认后恰好只发选中的音频任务，台词与音色精确，其它节点一个都没被提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sba-check-g-5')) // 取消第五镜

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })

    expect(generateIds()).toEqual(['aud-1'])
    expect(callAt(0)?.[2]).toBe('第一镜台词')
    expect(callAt(0)?.[5]).toBe('v-male')
    expect(nodeOf('aud-1')?.data.assetId).toBe('asset-task-aud-1')
    expect(nodeOf('aud-5')?.data.assetId).toBeUndefined()
    expect(nodeOf('aud-2')?.data.assetId).toBe('old-audio-2')
    expect(nodeOf('img-1')?.data.assetId).toBe('asset-img-1')
    expect(nodeOf('img-1')?.data.taskId).toBeUndefined()
    expect(confirmButton().disabled).toBe(true)
    expect(screen.getByTestId('sba-progress').textContent).toContain('关闭窗口不会取消')
  })

  it('模型没有音色时提交不带音色（第 6 个参数为 undefined）', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sba-check-g-1')) // 只留 g-5
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['aud-5'])
    expect(callAt(0)?.[5]).toBeUndefined()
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

  it('确认期间台词被改：整批 0 提交，不拿旧快照付费', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.getState().updateNodeData('aud-1', { prompt: '临时改的台词' })
      return [imageModel(), audioModel(), plainAudioModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('未生成任何配音')
    expect(screen.getByTestId('sba-error').textContent).toContain('台词已改变')
  })

  it('确认期间音色被改：整批 0 提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.getState().updateNodeData('aud-1', { voice: 'v-female' })
      return [imageModel(), audioModel(), plainAudioModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('音色已改变')
  })

  it('确认期间给配音节点加了上游正文入边：整批 0 提交并引导定位原节点', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockImplementation(async () => {
      useCanvasStore.setState({
        nodes: [...useCanvasStore.getState().nodes, node('txt-1', 'text', {
          prompt: '旁白', modelId: 'uid-text', assetId: 'asset-txt-1', status: 'succeeded',
        }, { x: 800, y: 0 })],
        edges: [...useCanvasStore.getState().edges, { id: 'e-new', source: 'txt-1', target: 'aud-1' }],
      })
      return [imageModel(), audioModel(), plainAudioModel()]
    })
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    const error = screen.getByTestId('sba-error').textContent ?? ''
    expect(error).toContain('上游文字')
    expect(error).toContain('原配音节点')
    // 引用没有被面板自动删掉
    expect(useCanvasStore.getState().edges.some((edge) => edge.id === 'e-new')).toBe(true)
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

describe('确认是一次真正的异步流程（fresh 等待期间上下文会变）', () => {
  /** 两镜都没有音频产物（第二镜显式勾选），都带真实音色 */
  function seedTwoShots() {
    seed({
      nodes: [
        node('img-1', 'image', {
          prompt: '第一镜画面', modelId: 'uid-image-a', assetId: 'asset-img-1', status: 'succeeded',
        }, { x: 0, y: 0 }),
        node('aud-1', 'audio', { prompt: '第一镜台词', modelId: 'uid-audio-a', voice: 'v-male' }, { x: 400, y: 0 }),
        node('img-2', 'image', {
          prompt: '第二镜画面', modelId: 'uid-image-a', assetId: 'asset-img-2', status: 'succeeded',
        }, { x: 0, y: 200 }),
        node('aud-2', 'audio', { prompt: '第二镜台词', modelId: 'uid-audio-a', voice: 'v-female' }, { x: 400, y: 200 }),
      ],
      groups: [
        group('g-1', ['img-1', 'aud-1'], { x: 0, y: 0 }),
        group('g-2', ['img-2', 'aud-2'], { x: 0, y: 200 }),
      ],
    })
  }

  /** 点确认并让 `listModels` 挂住：把 resolve 交回测试 */
  async function holdCatalog() {
    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    // 用户明确勾上两镜（先取消再勾：之后的选择不再跟默认值重算）
    fireEvent.click(screen.getByTestId('sba-check-g-2'))
    fireEvent.click(screen.getByTestId('sba-check-g-2'))
    fireEvent.click(screen.getByTestId('sba-check-g-1'))
    fireEvent.click(screen.getByTestId('sba-check-g-1'))
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    await act(async () => {
      fireEvent.click(confirmButton())
      await Promise.resolve()
    })
    expect(vi.mocked(listModels)).toHaveBeenCalledTimes(1)
    return () => resolveModels([imageModel(), audioModel(), plainAudioModel()])
  }

  it('fresh 目录还挂着时第二镜音色被改：整批 0 提交，不假 submitted，选择保留', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      useCanvasStore.getState().updateNodeData('aud-2', { voice: 'v-male' })
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sba-progress')).toBeNull()
    expect(useRunner.getState().running).toBe(false)
    const error = screen.getByTestId('sba-error').textContent ?? ''
    expect(error).toContain('未生成任何配音')
    expect(error).toContain('音色已改变')
    expect(error).toContain('g-2')
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(confirmButton().disabled).toBe(false)
  })

  it('只点了确认、从未手动勾选：fresh 等待中第二镜变忙 → 0 提交且仍选 2 镜', async () => {
    seedTwoShots()
    // 默认就会勾上两镜，用户**没有**动过任何勾选框（touched=false 的真实路径）
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 2/12')

    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    await act(async () => {
      fireEvent.click(confirmButton())
      await Promise.resolve()
    })
    act(() => {
      useCanvasStore.getState().updateNodeData('aud-2', { status: 'running', taskId: 'task-aud-2' })
    })
    await act(async () => {
      resolveModels([imageModel(), audioModel(), plainAudioModel()])
      await vi.runAllTimersAsync()
    })

    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('配音正在生成中')
    // 确认失败不改变用户的选择：默认勾上的两镜仍然都在
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 2/12')

    // 失效项必须还能被取消，否则整批被它卡死
    const box = screen.getByTestId('sba-check-g-2') as HTMLInputElement
    expect(box.disabled).toBe(false)
    fireEvent.click(box)
    expect(checked('g-2')).toBe(false)
  })

  it('只点了确认：fresh 目录删掉所选音色 → 0 提交、选择保留、失效项可取消', async () => {
    seedTwoShots()
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)

    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    await act(async () => {
      fireEvent.click(confirmButton())
      await Promise.resolve()
    })
    await act(async () => {
      // fresh 目录里第一镜用的音色（v-male）没了：不许静默换音色，也不许偷偷取消这一镜
      resolveModels([
        imageModel(),
        audioModel({ voices: [{ id: 'v-female', label: '女声·清亮' }] }),
        plainAudioModel(),
      ])
      await vi.runAllTimersAsync()
    })

    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('音色列表已变化')
    // 选择保留（含已经失效的第一镜），并且它现在可以取消
    expect(checked('g-1')).toBe(true)
    expect(checked('g-2')).toBe(true)
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 2/12')
    expect(screen.getByTestId('sba-blocked-g-1').textContent).toContain('音色')
    const box = screen.getByTestId('sba-check-g-1') as HTMLInputElement
    expect(box.disabled).toBe(false)
    fireEvent.click(box)
    expect(checked('g-1')).toBe(false)
  })

  it('13 镜只默认勾 12：确认失败后不会偷偷补上第 13 镜', async () => {
    const nodes: CanvasNode[] = []
    const groups: CanvasGroup[] = []
    for (let index = 1; index <= 13; index++) {
      nodes.push(node(`img-${index}`, 'image', {
        prompt: '画面', modelId: 'uid-image-a', assetId: `asset-img-${index}`, status: 'succeeded',
      }, { x: 0, y: index * 100 }))
      nodes.push(node(`aud-${index}`, 'audio', {
        prompt: `第 ${index} 镜台词`, modelId: 'uid-audio-a', voice: 'v-male',
      }, { x: 400, y: index * 100 }))
      groups.push(group(`g-${index}`, [`img-${index}`, `aud-${index}`], { x: 0, y: index * 100 }))
    }
    seed({ nodes, groups })
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 12/12')
    expect(checked('g-13')).toBe(false)

    let resolveModels!: (value: ModelDto[]) => void
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => {
      resolveModels = res
    })) as never)
    await act(async () => {
      fireEvent.click(confirmButton())
      await Promise.resolve()
    })
    act(() => {
      // 第一镜变忙：如果默认值在确认期间被重算，就会把它换掉并补进第 13 镜
      useCanvasStore.getState().updateNodeData('aud-1', { status: 'running', taskId: 'task-aud-1' })
    })
    await act(async () => {
      resolveModels([imageModel(), audioModel(), plainAudioModel()])
      await vi.runAllTimersAsync()
    })

    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(checked('g-1')).toBe(true)
    expect(checked('g-12')).toBe(true)
    expect(checked('g-13')).toBe(false)
    expect(screen.getByTestId('sba-summary').textContent).toContain('已选 12/12')
  })

  it('fresh 目录还挂着时第二镜台词被改：整批 0 提交', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      useCanvasStore.getState().updateNodeData('aud-2', { prompt: '改过的台词' })
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('台词已改变')
    expect(checkButtonLabel()).not.toContain('已确认')
  })

  it('fresh 目录还挂着时第二镜同组图片开始生成：整批 0 提交', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      useCanvasStore.getState().updateNodeData('img-2', { status: 'running', taskId: 'task-img-2' })
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    const error = screen.getByTestId('sba-error').textContent ?? ''
    expect(error).toContain('图片')
    expect(error).toContain('生成中')
    expect(screen.queryByTestId('sba-progress')).toBeNull()
  })

  it('fresh 目录还挂着时换账号（token 原文变了）：0 dispatch，0 已确认提示', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      localStorage.setItem('huabu_token', tokenFor('user-b'))
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sba-progress')).toBeNull()
    expect(checkButtonLabel()).not.toContain('已确认')
    expect(screen.getByTestId('sba-error').textContent).toContain('画布或账号已变化')
    expect(useRunner.getState().running).toBe(false)
  })

  it('fresh 目录还挂着时导航切到别的画布：0 dispatch，0 已确认提示', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sba-progress')).toBeNull()
    expect(checkButtonLabel()).not.toContain('已确认')
    expect(screen.getByTestId('sba-error').textContent).toContain('画布或账号已变化')
    expect(useRunner.getState().running).toBe(false)
  })

  it('fresh 目录还挂着时同一张图被重新装载：0 dispatch，0 已确认提示', async () => {
    seedTwoShots()
    const resolve = await holdCatalog()
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: 'A', version: 9, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    await act(async () => {
      resolve()
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sba-progress')).toBeNull()
    expect(checkButtonLabel()).not.toContain('已确认')
    expect(screen.getByTestId('sba-error').textContent).toContain('画布或账号已变化')
    expect(useRunner.getState().running).toBe(false)
  })
})

function checkButtonLabel(): string {
  return confirmButton().textContent ?? ''
}

describe('确认后的重新核对', () => {
  it('配音价格变了：第一次 0 提交并显示新价，第二次显式确认按新价提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockResolvedValue([imageModel(), audioModel({ credit_rate: 7 }), plainAudioModel()])

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('价格')
    expect(screen.getByTestId('sba-status-g-1').textContent).toContain('7 付费积分')
    // 只更新本面板本地目录，不发布到全局目录
    expect(useCanvasStore.getState().models[1].credit_rate).toBe(2)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['aud-1', 'aud-5'])
    expect(nodeOf('aud-1')?.data.assetId).toBe('asset-task-aud-1')
  })

  it('音色列表变了（同一个音色改名）：第一次 0 提交并显示新名，第二次按新目录提交', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    vi.mocked(listModels).mockResolvedValue([
      imageModel(),
      audioModel({
        voices: [
          { id: 'v-male', label: '男声·磁性' },
          { id: 'v-female', label: '女声·清亮' },
        ],
      }),
      plainAudioModel(),
    ])

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(screen.getByTestId('sba-error').textContent).toContain('音色列表已变化')
    // 面板必须显示 fresh 的真实音色名，用户才能"重新核对"之后再确认一次
    expect(screen.getByTestId('sba-status-g-1').textContent).toContain('男声·磁性')
    expect(useCanvasStore.getState().models[1].voices?.[0].label).toBe('男声·沉稳')

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['aud-1', 'aud-5'])
    expect(callAt(0)?.[5]).toBe('v-male')
  })

  it('用户选过的镜头后来失效：仍可取消它，只生成剩下合法的那个', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sba-check-g-5'))
    fireEvent.click(screen.getByTestId('sba-check-g-5'))
    expect(checked('g-1')).toBe(true)
    expect(checked('g-5')).toBe(true)

    act(() => {
      useCanvasStore.getState().updateNodeData('aud-5', { status: 'running', taskId: 'other' })
    })
    const box = screen.getByTestId('sba-check-g-5') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(box.disabled).toBe(false)
    expect(screen.getByTestId('sba-blocked-g-5').textContent).toContain('生成中')

    await act(async () => {
      fireEvent.click(box)
      await vi.runAllTimersAsync()
    })
    expect(checked('g-5')).toBe(false)

    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['aud-1'])
    expect(nodeOf('aud-5')?.data.assetId).toBeUndefined()
  })

  it('不可执行且未选中的镜头仍然不能被新选', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    const box = screen.getByTestId('sba-check-g-3') as HTMLInputElement
    expect(box.disabled).toBe(true)
    fireEvent.click(box)
    expect(checked('g-3')).toBe(false)
    expect(screen.getByTestId('sba-blocked-g-3').textContent).toContain('没有配音节点')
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
    expect(useRunner.getState().mode).toBe('audios')

    act(() => { view.unmount() })
    expect(useRunner.getState().mode).toBe('audios')
    expect(useRunner.getState().total).toBe(2)

    const again = mount()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(within(again.container).getByTestId('sba')).toBeTruthy()
    expect(useRunner.getState().total).toBe(2)
  })

  it('返回按钮把控制权交回分镜表', async () => {
    mount()
    await act(async () => { await vi.runAllTimersAsync() })
    fireEvent.click(screen.getByTestId('sba-back'))
    expect(onBack).toHaveBeenCalled()
  })

  it('StrictMode 双挂载之后仍能正常确认提交', async () => {
    render(
      <StrictMode>
        <StoryboardAudioBatchPanel onBack={onBack} onRevealNode={onReveal} />
      </StrictMode>,
    )
    await act(async () => { await vi.runAllTimersAsync() })
    expect(checked('g-1')).toBe(true)
    await act(async () => {
      fireEvent.click(confirmButton())
      await vi.runAllTimersAsync()
    })
    expect(generateIds()).toEqual(['aud-1', 'aud-5'])
  })

  it('卸载之后迟到的目录响应不再更新界面，也不提交', async () => {
    let resolveModels: ((value: ModelDto[]) => void) | null = null
    vi.mocked(listModels).mockImplementation((() => new Promise<ModelDto[]>((res) => { resolveModels = res })) as never)
    const view = mount()
    await act(async () => { await vi.runAllTimersAsync() })

    fireEvent.click(confirmButton())
    act(() => { view.unmount() })
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args) })
    await act(async () => {
      resolveModels?.([imageModel(), audioModel(), plainAudioModel()])
      await Promise.resolve()
    })
    spy.mockRestore()
    expect(errors).toEqual([])
    expect(vi.mocked(generate)).not.toHaveBeenCalled()
  })
})
