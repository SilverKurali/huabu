import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchAssetBlob,
  generate,
  listLibrary,
  listModels,
  refreshBalances,
  splitStoryboard,
  validateAssets,
  type LibraryItem,
  type ModelDto,
} from '@/api/client'
import { useCanvasShortcuts } from '@/canvas/useCanvasShortcuts'
import { useCanvasStore } from '@/store/canvas'

import { StoryboardDialog } from './StoryboardDialog'
import { optionLabels, optionValues, pickOption, selectOption, selectValue } from '@/test/selectHelpers'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  generate: vi.fn(),
  splitStoryboard: vi.fn(),
  refreshBalances: vi.fn(),
  validateAssets: vi.fn(),
  listLibrary: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

let identity = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => identity),
}))

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'img-1', provider: 'p1', provider_name: '供应商甲', display_name: '图片模型',
  kind: 'image', credit_rate: 120, supports_reference: false, is_free: false, ...patch,
})
const textModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'txt-1', uid: 'uid-txt', provider: 'p1', provider_name: '供应商甲', display_name: '文本模型',
  kind: 'text', credit_rate: 8, cost_unit: 'per_1m_token', supports_reference: false, is_free: false, ...patch,
})
const videoModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'vid-1', provider: 'p1', provider_name: '供应商甲', display_name: '视频模型',
  kind: 'video', credit_rate: 300, supports_reference: true, is_free: false, ...patch,
})

const node = (id: string) => ({
  id, type: 'text' as const, position: { x: 0, y: 0 },
  data: { kind: 'text' as const, title: id, status: 'idle' as const },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let onClose: ReturnType<typeof vi.fn>

function mount() {
  return render(<StoryboardDialog origin={{ x: 0, y: 0 }} onClose={onClose} />)
}

/** R4：素材库里的真实 assets.id 是 UUID */
const REF_UUID = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'
const referenceItem: LibraryItem = {
  id: REF_UUID, kind: 'image', mime: 'image/png', bytes: 1024,
  created_at: '2026-11-01T00:00:00Z', label: '角色小满', tags: [], rating: 0, rating_count: 0,
}

const script = () => screen.getByTestId('storyboard-script') as HTMLTextAreaElement
const insertButton = () => screen.getByTestId('storyboard-insert')
const shotCards = () => screen.queryAllByTestId(/^storyboard-shot-\d+$/)

async function waitForCatalog() {
  await waitFor(() => expect(screen.getByTestId('storyboard-image-model')).not.toBeDisabled())
}

async function pickImageModel(value: string) {
  await waitForCatalog()
  pickOption(screen.getByTestId('storyboard-image-model'), value)
}

async function pickVideoModel(value: string) {
  await waitForCatalog()
  pickOption(screen.getByTestId('storyboard-video-model'), value)
}

function pasteAndParse(text: string) {
  fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: text } })
  fireEvent.click(screen.getByTestId('storyboard-parse'))
}

beforeEach(() => {
  identity = { server: 'http://test:8000', userId: 'user-a' }
  onClose = vi.fn()
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-1', dirty: false,
    models: [], modelsLoaded: true, canUndo: false, canRedo: false,
    // 双钱包也复位：AI 拆镜会写余额，用例之间不能互相污染
    credits: 0, freeCredits: 0,
  })
  vi.mocked(listModels).mockReset().mockResolvedValue([imageModel(), videoModel(), textModel()])
  vi.mocked(generate).mockReset()
  vi.mocked(splitStoryboard).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: REF_UUID, kind: 'image' }])
  vi.mocked(listLibrary).mockReset().mockResolvedValue([referenceItem])
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:ref-image')
  // jsdom 没有 object URL 实现；参考图组件换图/移除/卸载都会释放 blob
  URL.createObjectURL = vi.fn(() => 'blob:local')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('脚本整理（本地规则，不冒充 AI）', () => {
  it('初始一个空镜头；粘贴两段后按空行整理成两张卡', async () => {
    mount()
    expect(shotCards()).toHaveLength(1)
    pasteAndParse('雨夜的巷口，她停下脚步\n把伞收了起来\n\n他抬头看她')
    expect(shotCards()).toHaveLength(2)
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('镜头 01')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('镜头 02')
    expect((screen.getByTestId('storyboard-prompt-0') as HTMLTextAreaElement).value)
      .toBe('雨夜的巷口，她停下脚步\n把伞收了起来')
    expect((screen.getByTestId('storyboard-prompt-1') as HTMLTextAreaElement).value).toBe('他抬头看她')
    // 整理只是整理：没有生成、没有扣费、没有碰画布
    expect(generate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    // 不出现"AI 智能拆解"这类误导文案
    expect(screen.queryByText(/AI\s*智能/)).not.toBeInTheDocument()
    expect(screen.getByTestId('storyboard-dialog')).toHaveTextContent('每个空行分隔一个镜头')
  })

  it('超过 12 段 / 超长脚本都报错且不截断，原脚本与已有镜头一字不动', async () => {
    mount()
    pasteAndParse('第一段\n\n第二段')
    expect(shotCards()).toHaveLength(2)

    const thirteen = Array.from({ length: 13 }, (_, i) => `片段 ${i + 1}`).join('\n\n')
    pasteAndParse(thirteen)
    expect(screen.getByTestId('storyboard-script-error')).toHaveTextContent('13')
    expect(script().value).toBe(thirteen)
    expect(shotCards()).toHaveLength(2)

    const tooLong = '甲'.repeat(6001)
    pasteAndParse(tooLong)
    expect(screen.getByTestId('storyboard-script-error')).toHaveTextContent('6000')
    expect(script().value).toBe(tooLong)
    expect(shotCards()).toHaveLength(2)
  })

  it('已有编辑时先窗口内确认：取消保留全部编辑，确认一次性替换（不追加）', async () => {
    mount()
    pasteAndParse('第一段\n\n第二段')
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '开场镜头' } })
    fireEvent.change(screen.getByTestId('storyboard-prompt-1'), { target: { value: '我手改的画面' } })

    const next = '新一\n\n新二\n\n新三'
    pasteAndParse(next)
    // 窗口内确认，而不是浏览器原生弹窗
    const confirm = screen.getByTestId('storyboard-replace-confirm')
    expect(confirm).toHaveTextContent('3')
    expect(screen.getByTestId('storyboard-replace-summary')).toHaveTextContent('2')
    expect(script().value).toBe(next)

    fireEvent.click(screen.getByTestId('storyboard-replace-cancel'))
    expect(shotCards()).toHaveLength(2)
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('开场镜头')
    expect((screen.getByTestId('storyboard-prompt-1') as HTMLTextAreaElement).value).toBe('我手改的画面')
    expect(script().value).toBe(next)

    fireEvent.click(screen.getByTestId('storyboard-parse'))
    fireEvent.click(screen.getByTestId('storyboard-replace-apply'))
    expect(shotCards()).toHaveLength(3)
    waitFor(() => expect(screen.queryByTestId('storyboard-replace-confirm')).not.toBeInTheDocument())
    expect((screen.getByTestId('storyboard-prompt-0') as HTMLTextAreaElement).value).toBe('新一')
  })

  it('确认期间冻结编辑与提交，但关闭仍然可用', async () => {
    mount()
    pasteAndParse('第一段')
    fireEvent.change(screen.getByTestId('storyboard-prompt-0'), { target: { value: '手改' } })
    pasteAndParse('甲\n\n乙')
    expect(screen.getByTestId('storyboard-replace-confirm')).toBeInTheDocument()
    expect(screen.getByTestId('storyboard-prompt-0')).toBeDisabled()
    expect(screen.getByTestId('storyboard-add-shot')).toBeDisabled()
    expect(insertButton()).toBeDisabled()
    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('镜头卡的增删与重排', () => {
  it('新增、删除、上下移动后编号随顺序更新，超过 12 个不能再加', async () => {
    mount()
    for (let i = 0; i < 11; i += 1) fireEvent.click(screen.getByTestId('storyboard-add-shot'))
    expect(shotCards()).toHaveLength(12)
    expect(screen.getByTestId('storyboard-add-shot')).toBeDisabled()

    fireEvent.change(screen.getByTestId('storyboard-prompt-11'), { target: { value: '末尾镜头' } })
    fireEvent.click(screen.getByTestId('storyboard-up-11'))
    expect((screen.getByTestId('storyboard-prompt-10') as HTMLTextAreaElement).value).toBe('末尾镜头')
    // 自动编号跟随重排
    expect((screen.getByTestId('storyboard-title-10') as HTMLInputElement).value).toBe('镜头 11')

    fireEvent.click(screen.getByTestId('storyboard-delete-10'))
    expect(shotCards()).toHaveLength(11)
    expect(screen.getByTestId('storyboard-add-shot')).not.toBeDisabled()
  })

  it('可以删到 0 个镜头，此后插入被禁用，新增可恢复', async () => {
    mount()
    fireEvent.click(screen.getByTestId('storyboard-delete-0'))
    expect(shotCards()).toHaveLength(0)
    await pickImageModel('img-1')
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-summary')).toHaveTextContent('没有可插入的镜头')
    fireEvent.click(screen.getByTestId('storyboard-add-shot'))
    expect(shotCards()).toHaveLength(1)
  })
})

describe('模型必须显式选择，费用按 UID 分开说明', () => {
  it('没选图片模型时不能插入，也不默认选中任何一条', async () => {
    mount()
    pasteAndParse('她推门进来')
    await waitForCatalog()
    expect(selectValue('storyboard-image-model')).toBe('')
    expect(insertButton()).toBeDisabled()
    await pickImageModel('img-1')
    expect(screen.getByTestId('storyboard-price-image')).toHaveTextContent('120 付费积分/次')
    expect(insertButton()).not.toBeDisabled()
  })

  it('同 id 不同供应商只按 uid 绑定，价格用所选那条', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ uid: 'uid-a', provider_name: '供应商甲', credit_rate: 100 }),
      imageModel({ uid: 'uid-b', provider_name: '供应商乙', credit_rate: 900 }),
    ])
    mount()
    pasteAndParse('她推门进来')
    await waitForCatalog()
    const labels = optionLabels('storyboard-image-model')
    expect(labels.join('|')).toContain('供应商乙')
    await pickImageModel('uid-b')
    expect(screen.getByTestId('storyboard-price-image')).toHaveTextContent('900 付费积分/次')

    fireEvent.click(insertButton())
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(1))
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('uid-b')
  })

  it('图片+视频模式必须显式选支持参考图的视频模型，并给出逐类价格', async () => {
    mount()
    pasteAndParse('唯一镜头')
    await waitForCatalog()
    selectOption('storyboard-mode', 'image-video')
    await pickImageModel('img-1')
    expect(insertButton()).toBeDisabled()
    expect(screen.queryByTestId('storyboard-price-video')).not.toBeInTheDocument()

    expect(optionValues('storyboard-video-model')).toEqual(['', 'vid-1'])
    await pickVideoModel('vid-1')
    expect(screen.getByTestId('storyboard-price-image')).toHaveTextContent('120 付费积分/次')
    expect(screen.getByTestId('storyboard-price-video')).toHaveTextContent('300 付费积分/次')
    expect(screen.getByTestId('storyboard-summary')).toHaveTextContent('2')
    expect(screen.getByTestId('storyboard-summary')).toHaveTextContent('1')
    expect(insertButton()).not.toBeDisabled()
  })

  it('不支持参考图的视频模型不出现在下拉里', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel(),
      videoModel({ uid: 'vid-ref', id: 'vid-ref' }),
      videoModel({ uid: 'vid-plain', id: 'vid-plain', supports_reference: false }),
    ])
    mount()
    await waitForCatalog()
    selectOption('storyboard-mode', 'image-video')
    const options = optionValues('storyboard-video-model')
    expect(options).toEqual(['', 'vid-ref'])
  })

  it('目录读取失败给出原因，可重试成功', async () => {
    vi.mocked(listModels).mockReset().mockRejectedValueOnce(new Error('boom'))
    mount()
    await waitFor(() => expect(screen.getByTestId('storyboard-catalog-error')).toBeInTheDocument())
    expect(insertButton()).toBeDisabled()

    vi.mocked(listModels).mockResolvedValue([imageModel()])
    fireEvent.click(screen.getByTestId('storyboard-catalog-retry'))
    await waitForCatalog()
    expect(screen.queryByTestId('storyboard-catalog-error')).not.toBeInTheDocument()
  })
})

describe('提交：重读目录、复核绑定、只插一次', () => {
  async function readyToInsert() {
    mount()
    await pickImageModel('img-1')
    pasteAndParse('第一段\n\n第二段')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
  }

  it('图片模式插入 2 节点 0 连线 2 分组，关闭窗口并提示未生成未扣费', async () => {
    await readyToInsert()
    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(2)
    expect(state.edges).toHaveLength(0)
    expect(state.groups).toHaveLength(2)
    expect(state.connectionNotice).toContain('未生成、未扣费')
    expect(generate).not.toHaveBeenCalled()
  })

  it('图片+视频插入 4 节点 2 连线 2 分组，组内连线', async () => {
    mount()
    await pickImageModel('img-1')
    selectOption('storyboard-mode', 'image-video')
    await pickVideoModel('vid-1')
    pasteAndParse('第一段\n\n第二段')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(4)
    expect(state.edges).toHaveLength(2)
    expect(state.groups).toHaveLength(2)
    const [img1, vid1] = state.nodes
    expect(state.edges[0].source).toBe(img1.id)
    expect(state.edges[0].target).toBe(vid1.id)
    expect(state.groups[0].memberIds).toEqual([img1.id, vid1.id])
  })

  it('双击只插一次', async () => {
    mount()
    await pickImageModel('img-1')
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(insertButton())
    fireEvent.click(insertButton())
    pending.resolve([imageModel()])
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('提交期间禁用编辑，关闭仍可用并作废在飞回调', async () => {
    mount()
    await pickImageModel('img-1')
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-prompt-0')).toBeDisabled())
    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    pending.resolve([imageModel()])
    await act(async () => { await Promise.resolve() })
    // 迟到的响应不能把节点插进画布
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('提交时模型下架：零插入并提示重新选择', async () => {
    await readyToInsert()
    vi.mocked(listModels).mockResolvedValue([imageModel({ uid: 'uid-other', id: 'other' })])
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('已下架'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('提交时视频模型失去参考图能力：零插入', async () => {
    mount()
    await pickImageModel('img-1')
    selectOption('storyboard-mode', 'image-video')
    await pickVideoModel('vid-1')
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    vi.mocked(listModels).mockResolvedValue([
      imageModel(),
      videoModel({ supports_reference: false }),
    ])
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('不支持参考图'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('切到别的画布再切回来（A→B→A）后提交：零插入', async () => {
    await readyToInsert()
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-B', name: 'B', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: 'A', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('画布或账号已变化'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('换账号后提交：零插入', async () => {
    await readyToInsert()
    identity = { server: 'http://test:8000', userId: 'user-b' }
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('画布或账号已变化'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('卸载后迟到的目录响应不写状态、不插入', async () => {
    mount()
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    cleanup()
    pending.resolve([imageModel(), videoModel()])
    await act(async () => { await Promise.resolve() })
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().models).toEqual([])
  })

  it('超出容量时展示 store 的拒绝原因，画布零修改', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({
      id: `n-${i}`, type: 'text' as const, position: { x: 0, y: 0 },
      data: { kind: 'text' as const, title: `n-${i}`, status: 'idle' as const },
    }))
    useCanvasStore.setState({ nodes: many })
    mount()
    await pickImageModel('img-1')
    pasteAndParse('两个\n\n镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('超过单画布上限'))
    expect(useCanvasStore.getState().nodes).toHaveLength(500)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
  })
})

describe('窗口本身', () => {
  it('Esc 关闭窗口；遮罩点击也关闭', async () => {
    mount()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    cleanup()
    onClose = vi.fn()
    mount()
    const dialog = screen.getByTestId('storyboard-dialog')
    fireEvent.mouseDown(dialog.parentElement as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('统一画面设定与运动描述会进入对应节点的 prompt', async () => {
    mount()
    await pickImageModel('img-1')
    selectOption('storyboard-mode', 'image-video')
    await pickVideoModel('vid-1')
    fireEvent.change(screen.getByTestId('storyboard-context'), { target: { value: '民国巷口，胶片颗粒' } })
    pasteAndParse('她推门进来')
    fireEvent.change(screen.getByTestId('storyboard-motion-0'), { target: { value: '镜头下摇' } })
    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    const [image, video] = useCanvasStore.getState().nodes
    expect(image.data.prompt).toContain('民国巷口，胶片颗粒')
    expect(image.data.prompt).toContain('她推门进来')
    expect(video.data.prompt).toBe('镜头下摇')
    expect(within(screen.queryByTestId('storyboard-dialog') ?? document.body).queryByText(/锁定/)).toBeNull()
  })
})

describe('AI 自动拆镜：显式调用、冻结、整批替换与标题记账', () => {
  const ai = {
    button: () => screen.getByTestId('storyboard-ai-run'),
    model: () => screen.getByTestId('storyboard-ai-model'),
    confirm: () => screen.queryByTestId('storyboard-ai-confirm'),
  }
  const splitOk = (titles: [string, string] = ['雨夜巷口', '伞下的对视']) => ({
    shots: [
      { title: titles[0], prompt: '她停下脚步把伞收起来', motion: '镜头推进' },
      { title: titles[1], prompt: '他抬头看她', motion: '' },
    ],
    wallet: 'paid',
    paid_credits_left: 992,
    free_credits_left: 40,
    credit_cost: 8,
    billing: null,
  })

  async function pickAiModel(value = 'uid-txt') {
    await waitFor(() => expect(ai.model()).not.toBeDisabled())
    pickOption(ai.model(), value)
  }

  it('与本地整理是两件事：AI 区域写明收费、不生成、服务端不可取消', async () => {
    mount()
    await pickAiModel()
    const section = screen.getByTestId('storyboard-ai')
    expect(section).toHaveTextContent('收费')
    expect(section).toHaveTextContent('无法在服务端取消')
    expect(section).toHaveTextContent('不会生成图片或视频')
    // 本地按钮的文案与承诺不变
    expect(screen.getByTestId('storyboard-parse')).toHaveTextContent('按空行整理')
    expect(screen.getByTestId('storyboard-summary')).toBeInTheDocument()
    expect(screen.getByTestId('storyboard-dialog')).toHaveTextContent('不生成、不扣费')
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('有编辑时先确认：确认期间冻结脚本/镜头/整理/插入，关闭仍可用；取消不请求', async () => {
    mount()
    await pickImageModel('img-1')
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '我的开场' } })
    await pickAiModel()

    fireEvent.click(ai.button())
    expect(ai.confirm()).toBeInTheDocument()
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(screen.getByTestId('storyboard-script')).toBeDisabled()
    expect(screen.getByTestId('storyboard-context')).toBeDisabled()
    expect(screen.getByTestId('storyboard-title-0')).toBeDisabled()
    expect(screen.getByTestId('storyboard-prompt-0')).toBeDisabled()
    expect(screen.getByTestId('storyboard-parse')).toBeDisabled()
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-close')).not.toBeDisabled()

    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-cancel'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(screen.getByTestId('storyboard-script')).not.toBeDisabled()
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('我的开场')

    fireEvent.click(ai.button())
    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-apply'))
    await waitFor(() => expect(splitStoryboard).toHaveBeenCalledTimes(1))
    expect(vi.mocked(splitStoryboard).mock.calls[0][0]).toMatchObject({ model_id: 'uid-txt' })
  })

  it('成功后整批替换镜头、旧标题记账作废，AI 标题在重排/新增时不被覆写', async () => {
    vi.mocked(splitStoryboard).mockResolvedValue(splitOk())
    mount()
    await pickImageModel('img-1')
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '旧的手写标题' } })
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '雨夜的巷口停留\n她收起伞' } })
    await pickAiModel()

    fireEvent.click(ai.button())
    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-apply'))
    await waitFor(() => expect(shotCards()).toHaveLength(2))

    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('雨夜巷口')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('伞下的对视')
    // 旧的"镜头 01 + 手写标题"没有残留
    expect(screen.queryByDisplayValue('旧的手写标题')).not.toBeInTheDocument()
    // 脚本与设定不被 AI 改写
    expect(script().value).toBe('雨夜的巷口停留\n她收起伞')
    // 只回卡片：画布没有新节点
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(screen.getByTestId('storyboard-ai-notice')).toHaveTextContent('请检查再插入')

    // 重排：AI 标题跟着自己的镜头走，不被自动编号覆写
    fireEvent.click(screen.getByTestId('storyboard-down-0'))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('伞下的对视')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('雨夜巷口')

    // 新增镜头只影响新镜头（自动编号），AI 标题保持原样
    fireEvent.click(screen.getByTestId('storyboard-add-shot'))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('伞下的对视')
    expect((screen.getByTestId('storyboard-title-2') as HTMLInputElement).value).toBe('镜头 03')
  })

  it('失败时镜头与脚本原样保留、错误可读、不自动重试', async () => {
    const { ApiError } = await import('@/api/client')
    vi.mocked(splitStoryboard).mockRejectedValue(
      new ApiError('invalid_json', '模型没有按约定返回镜头 JSON，本次调用未计费（预扣已退回）', 502),
    )
    mount()
    await pickAiModel()
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })

    fireEvent.click(ai.button())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('未计费'))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
    expect(shotCards()).toHaveLength(1)
    expect((screen.getByTestId('storyboard-prompt-0') as HTMLTextAreaElement).value).toBe('')
    expect(script().value).toBe('她推门进来')
  })

  it('标题区域说明可按空行整理或 AI 拆镜', async () => {
    mount()
    const dialog = screen.getByTestId('storyboard-dialog')
    expect(dialog).toHaveTextContent('可按空行整理')
    expect(dialog).toHaveTextContent('AI 拆镜')
  })

  it('收费前发现免费变付费：零请求，窗口里立刻显示新价格再等用户点击', async () => {
    useCanvasStore.setState({ freeCredits: 5 })
    vi.mocked(listModels).mockResolvedValue([
      imageModel(),
      textModel({ is_free: true, free_credit_rate: 1, credit_rate: 0 }),
    ])
    mount()
    await pickAiModel()
    expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('免费积分/次')
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })

    vi.mocked(listModels).mockResolvedValue([imageModel(), textModel()])
    fireEvent.click(ai.button())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('再次点击'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    // 父窗口的目录被更新：价格说明当场变成付费口径，用户能核对后再点
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('预扣 8 付费积分'))
  })

  it('AI 回填 40 个 emoji 的标题也能正常插入（长度按码点算）', async () => {
    const emojiTitle = '🎬'.repeat(40)
    vi.mocked(splitStoryboard).mockResolvedValue({
      shots: [{ title: emojiTitle, prompt: '🎥 雨夜的巷口', motion: '' }],
      wallet: 'paid',
      paid_credits_left: 992,
      free_credits_left: 40,
      credit_cost: 8,
      billing: null,
    })
    mount()
    await pickImageModel('img-1')
    await pickAiModel()
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '雨夜的巷口' } })

    fireEvent.click(ai.button())
    await waitFor(() => expect(shotCards()).toHaveLength(1))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe(emojiTitle)
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().nodes[0].data.title).toContain(emojiTitle)
  })

  it('关闭后迟到的成功结果：镜头作废，但同会话仍刷新顶栏余额', async () => {
    const pending = deferred<ReturnType<typeof splitOk>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 321, freeCredits: 9, freeWallet: null })
    mount()
    await pickAiModel()
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })
    fireEvent.click(ai.button())
    await waitFor(() => expect(splitStoryboard).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    pending.resolve(splitOk())
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    // 镜头绝不能被迟到的结果改写
    expect(shotCards()).toHaveLength(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    // 但钱确实可能在服务端动了：顶栏按最新快照刷新
    expect(refreshBalances).toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(321)
    expect(useCanvasStore.getState().freeCredits).toBe(9)
  })

  it('调用中冻结父窗口编辑/整理/插入，关闭仍可用且迟到结果不写镜头', async () => {
    const pending = deferred<ReturnType<typeof splitOk>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickAiModel()
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })
    fireEvent.click(ai.button())
    await waitFor(() => expect(screen.getByTestId('storyboard-script')).toBeDisabled())
    expect(screen.getByTestId('storyboard-parse')).toBeDisabled()
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-add-shot')).toBeDisabled()

    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    pending.resolve(splitOk())
    await act(async () => { await Promise.resolve() })
    expect(shotCards()).toHaveLength(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('卸载后迟到的 AI 结果不写镜头与余额', async () => {
    const pending = deferred<ReturnType<typeof splitOk>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickAiModel()
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })
    fireEvent.click(ai.button())
    cleanup()
    pending.resolve(splitOk())
    await act(async () => { await Promise.resolve() })
    expect(useCanvasStore.getState().credits).toBe(0)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })
})

/** 直接复用画布的快捷键监听，验证弹窗打开时键盘不会穿透到它 */
function CanvasShortcuts() {
  useCanvasShortcuts()
  return null
}

describe('手动标题的状态跟踪（形如“镜头 NN”的文本也属于用户内容）', () => {
  it('手动输入“镜头 99”后新增/重排都不会被覆写', () => {
    mount()
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '镜头 99' } })
    fireEvent.click(screen.getByTestId('storyboard-add-shot'))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('镜头 99')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('镜头 02')

    fireEvent.click(screen.getByTestId('storyboard-up-1'))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('镜头 01')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('镜头 99')
  })

  it('初始空卡只改了标题时，整理也必须先确认；取消后标题保留', () => {
    mount()
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '镜头 99' } })
    pasteAndParse('新的一段')
    expect(screen.getByTestId('storyboard-replace-confirm')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('storyboard-replace-cancel'))
    expect(shotCards()).toHaveLength(1)
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('镜头 99')
  })

  it('标题清空后仍遵循按编号约定跟随顺序', () => {
    mount()
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '镜头 99' } })
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '   ' } })
    fireEvent.click(screen.getByTestId('storyboard-add-shot'))
    expect((screen.getByTestId('storyboard-title-0') as HTMLInputElement).value).toBe('镜头 01')
    expect((screen.getByTestId('storyboard-title-1') as HTMLInputElement).value).toBe('镜头 02')
  })

  it('插入时节点与分组名保留用户的标题文本', async () => {
    mount()
    pasteAndParse('她推门进来')
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '镜头 99' } })
    await pickImageModel('img-1')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('镜头 01 · 镜头 99')
    expect(useCanvasStore.getState().groups[0].name).toBe('镜头 01 · 镜头 99')
  })
})

describe('焦点管理：初始焦点、Tab 圈定、关闭还原、键盘不穿透', () => {
  it('打开即把焦点送进窗口；卸载后还原到打开前的元素', async () => {
    const opener = document.createElement('button')
    opener.textContent = '打开分镜'
    document.body.appendChild(opener)
    opener.focus()
    expect(opener).toHaveFocus()

    const view = render(<StoryboardDialog origin={{ x: 0, y: 0 }} onClose={onClose} />)
    const panel = screen.getByTestId('storyboard-dialog')
    await waitFor(() => expect(panel).toHaveFocus())

    view.unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })

  it('Tab / Shift+Tab 在窗口内圈定，焦点漏不到背景', async () => {
    mount()
    await pickImageModel('img-1')
    pasteAndParse('她推门进来')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    const close = screen.getByTestId('storyboard-close')
    const insert = insertButton()
    insert.focus()
    fireEvent.keyDown(insert, { key: 'Tab' })
    expect(close).toHaveFocus()

    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(insert).toHaveFocus()
  })

  it('确认/取消替换后按钮消失，焦点仍留在窗口内（不漏回画布）', () => {
    mount()
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '镜头 99' } })
    pasteAndParse('新一段')
    const confirm = screen.getByTestId('storyboard-replace-confirm')

    const apply = screen.getByTestId('storyboard-replace-apply')
    apply.focus()
    fireEvent.click(apply)
    expect(screen.getByTestId('storyboard-dialog')).toHaveFocus()

    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '又改一次' } })
    pasteAndParse('再一段')
    const cancel = screen.getByTestId('storyboard-replace-cancel')
    cancel.focus()
    fireEvent.click(cancel)
    expect(screen.getByTestId('storyboard-dialog')).toHaveFocus()
    expect(confirm).toBeTruthy()
  })

  it('对照组：焦点在画布上时 Ctrl+Z 能撤销（证明快捷键监听真的在跑）', () => {
    useCanvasStore.setState({ nodes: [node('a')], edges: [], groups: [] })
    act(() => { useCanvasStore.getState().addNode('text', { x: 0, y: 0 }) })
    expect(useCanvasStore.getState().canUndo).toBe(true)

    render(<CanvasShortcuts />)
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('打开后键盘快捷键不改底层图；Esc 与关闭按钮仍可用', async () => {
    useCanvasStore.setState({ nodes: [node('a')], edges: [], groups: [] })
    act(() => { useCanvasStore.getState().addNode('text', { x: 0, y: 0 }) })
    const before = useCanvasStore.getState().nodes.length
    expect(before).toBe(2)

    render(
      <>
        <CanvasShortcuts />
        <StoryboardDialog origin={{ x: 0, y: 0 }} onClose={onClose} />
      </>,
    )
    const panel = screen.getByTestId('storyboard-dialog')
    await waitFor(() => expect(panel).toHaveFocus())

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'z', ctrlKey: true })
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
    // Shift+Ctrl+Z（重做）同样不能穿透
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(useCanvasStore.getState().nodes).toHaveLength(before)

    // Esc 只关本窗口
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    // 关闭按钮仍可用（再点不会重复关闭）
    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('角色参考图（可选）：一张共用图绑定所有图片镜头', () => {
  const refArea = () => screen.getByTestId('storyboard-reference')
  const refStatus = () => screen.getByTestId('storyboard-reference-status')
  const refOpen = () => screen.getByTestId('storyboard-reference-open')

  /** 走真实 LibraryPicker：打开 → 点素材库里的那张图 → 关闭并等权威校验通过 */
  async function pickReference(label = '角色小满') {
    fireEvent.click(refOpen())
    fireEvent.click(await screen.findByLabelText(`使用素材 ${label}`))
    await waitFor(() => expect(refStatus()).toHaveTextContent('已选择'))
  }

  it('区域是可选的：没选图时图片模型仍是原全集，插入照旧、不校验素材', async () => {
    mount()
    expect(refArea()).toHaveTextContent('角色参考图（可选）')
    expect(refArea()).toHaveTextContent('实际效果取决于模型')
    expect(refStatus()).toHaveTextContent('还没有选择')
    expect(screen.queryByTestId('storyboard-reference-remove')).toBeNull()

    await pickImageModel('img-1')
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('storyboard-image-model')).not.toBeDisabled()
  })

  it('有图时图片模型只列支持参考图的；已选的不兼容模型明确要求手动重选，不自动换', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-plain', supports_reference: false }),
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    mount()
    pasteAndParse('唯一镜头')
    await pickImageModel('img-plain')

    await pickReference()
    expect(validateAssets).toHaveBeenCalledWith([REF_UUID])

    expect(optionValues('storyboard-image-model')).toEqual(['', 'uid-ref'])
    // 不自动换模型：原选择还在表单里，plan 明确拦下并说清要手动重选
    expect(screen.getByTestId('storyboard-reference-model-warn')).toHaveTextContent('手动重新选择')
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-summary')).toHaveTextContent('不支持参考图')

    await pickImageModel('uid-ref')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
  })

  it('校验中与选择器打开时禁止插入和 AI 调用；选择器里 Esc 只关闭它自己', async () => {
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    mount()
    await pickImageModel('uid-ref')
    pasteAndParse('唯一镜头')

    fireEvent.click(refOpen())
    fireEvent.click(await screen.findByLabelText('使用素材 角色小满'))
    // 校验中：状态可见，插入与 AI 都禁用
    expect(refStatus()).toHaveTextContent('正在校验')
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-ai-run')).toBeDisabled()

    await act(async () => { pending.resolve([{ id: REF_UUID, kind: 'image' }]) })
    await waitFor(() => expect(refStatus()).toHaveTextContent('已选择'))
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    // 选择器打开期间同样禁止插入与 AI；焦点在 portal 里，Esc 只关选择器
    const opener = refOpen()
    opener.focus()
    fireEvent.click(opener)
    const picker = await screen.findByRole('dialog', { name: '选择图片' })
    expect(picker).toHaveFocus()
    expect(insertButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-ai-run')).toBeDisabled()

    fireEvent.keyDown(picker, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择图片' })).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(opener).toHaveFocus())
    expect(refStatus()).toHaveTextContent('已选择')
  })

  it('提交时重新校验同一张图：被删/类型错/网络失败都零插入，脚本与镜头原样保留', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    mount()
    await pickImageModel('uid-ref')
    await pickReference()
    pasteAndParse('第一段\n\n第二段')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())
    const before = script().value

    vi.mocked(validateAssets).mockResolvedValueOnce([])
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('已不存在'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)

    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: REF_UUID, kind: 'video' }])
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('图片素材'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)

    vi.mocked(validateAssets).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('无法确认角色参考图'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    // 输入一个都没丢：脚本、镜头、已选参考图都还在
    expect(script().value).toBe(before)
    expect(shotCards()).toHaveLength(2)
    expect(refStatus()).toHaveTextContent('已选择')
  })

  it('提交成功：两个 image 都是同一个角色 id，video 不写手动参考，仍是 4 节点 2 边 2 组', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    mount()
    await pickImageModel('uid-ref')
    selectOption('storyboard-mode', 'image-video')
    await pickVideoModel('vid-1')
    await pickReference()
    pasteAndParse('第一段\n\n第二段')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    fireEvent.click(insertButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

    // 插入前对同一张图又做了一次权威校验
    expect(vi.mocked(validateAssets).mock.calls).toContainEqual([[REF_UUID]])
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(4)
    expect(state.edges).toHaveLength(2)
    expect(state.groups).toHaveLength(2)
    const [img1, vid1, img2, vid2] = state.nodes
    expect(img1.data.refAssetIds).toEqual([REF_UUID])
    expect(img2.data.refAssetIds).toEqual([REF_UUID])
    expect(vid1.data.refAssetIds).toBeUndefined()
    expect(vid2.data.refAssetIds).toBeUndefined()
    expect(state.connectionNotice).toContain('未生成、未扣费')
    // 选图、校验、插入都不碰模型：不生成、不扣费
    expect(generate).not.toHaveBeenCalled()
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('提交时 fresh 目录里图片模型失去参考能力：零插入、要求手动重选、不自动换', async () => {
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    mount()
    await pickImageModel('uid-ref')
    await pickReference()
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: false }),
      videoModel(),
    ])
    fireEvent.click(insertButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('不支持参考图'))
    expect(screen.getByTestId('storyboard-error')).toHaveTextContent('重新选择')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('AI 调用与本地替换确认期间不能更换或移除参考图', async () => {
    const pending = deferred<{ shots: { title: string; prompt: string; motion: string }[]; wallet: string; paid_credits_left: number; free_credits_left: number; credit_cost: number; billing: null }>()
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      textModel(),
    ])
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickImageModel('uid-ref')
    await pickReference()

    // 本地替换确认中
    fireEvent.change(screen.getByTestId('storyboard-title-0'), { target: { value: '手写标题' } })
    pasteAndParse('新的一段')
    expect(screen.getByTestId('storyboard-replace-confirm')).toBeInTheDocument()
    expect(refOpen()).toBeDisabled()
    expect(screen.getByTestId('storyboard-reference-remove')).toBeDisabled()
    fireEvent.click(screen.getByTestId('storyboard-replace-cancel'))

    // AI 调用中
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-model')).not.toBeDisabled())
    selectOption('storyboard-ai-model', 'uid-txt')
    fireEvent.click(screen.getByTestId('storyboard-ai-run'))
    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-apply'))
    await waitFor(() => expect(splitStoryboard).toHaveBeenCalledTimes(1))
    expect(refOpen()).toBeDisabled()
    expect(screen.getByTestId('storyboard-reference-remove')).toBeDisabled()

    await act(async () => {
      pending.resolve({
        shots: [{ title: '雨夜巷口', prompt: '她停下脚步', motion: '' }],
        wallet: 'paid', paid_credits_left: 992, free_credits_left: 40, credit_cost: 8, billing: null,
      })
    })
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-remove')).not.toBeDisabled())
  })

  it('关闭父窗口立刻卸载参考图区域与选择器', async () => {
    mount()
    fireEvent.click(refOpen())
    await screen.findByRole('dialog', { name: '选择图片' })
    fireEvent.click(screen.getByTestId('storyboard-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('storyboard-reference')).toBeNull()
    expect(screen.queryByRole('dialog', { name: '选择图片' })).toBeNull()
  })
})

describe('角色参考图的 token 复核（同 sub 换 token 不触发 epoch 变化）', () => {
  const refStatus = () => screen.getByTestId('storyboard-reference-status')

  async function pickReference(label = '角色小满') {
    fireEvent.click(screen.getByTestId('storyboard-reference-open'))
    fireEvent.click(await screen.findByLabelText(`使用素材 ${label}`))
    await waitFor(() => expect(refStatus()).toHaveTextContent('已选择'))
  }

  it('有图：提交期间 token 原文被替换，校验结果迟到也零插入', async () => {
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(listModels).mockResolvedValue([
      imageModel({ id: 'img-ref', uid: 'uid-ref', supports_reference: true }),
      videoModel(),
    ])
    localStorage.setItem('huabu_token', 'token-a')
    mount()
    await pickImageModel('uid-ref')
    await pickReference()
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    fireEvent.click(insertButton())
    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => { pending.resolve([{ id: REF_UUID, kind: 'image' }]) })

    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('画布或账号已变化'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    localStorage.removeItem('huabu_token')
  })

  it('无图：提交期间 token 原文被替换，目录结果迟到也零插入', async () => {
    const pending = deferred<ModelDto[]>()
    localStorage.setItem('huabu_token', 'token-a')
    mount()
    await pickImageModel('img-1')
    pasteAndParse('唯一镜头')
    await waitFor(() => expect(insertButton()).not.toBeDisabled())

    vi.mocked(listModels).mockReturnValueOnce(pending.promise as never)
    fireEvent.click(insertButton())
    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => { pending.resolve([imageModel({ supports_reference: false })]) })

    await waitFor(() => expect(screen.getByTestId('storyboard-error')).toHaveTextContent('画布或账号已变化'))
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    localStorage.removeItem('huabu_token')
  })

  it('参考图失败（缺失）时禁 AI 调用；移除后恢复', async () => {
    vi.mocked(validateAssets).mockResolvedValueOnce([])
    mount()
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-model')).not.toBeDisabled())
    selectOption('storyboard-ai-model', 'uid-txt')
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '她推门进来' } })

    fireEvent.click(screen.getByTestId('storyboard-reference-open'))
    fireEvent.click(await screen.findByLabelText('使用素材 角色小满'))
    await waitFor(() => expect(refStatus()).toHaveTextContent('素材不可用'))
    expect(screen.getByTestId('storyboard-ai-run')).toBeDisabled()
    expect(insertButton()).toBeDisabled()

    fireEvent.click(screen.getByTestId('storyboard-reference-remove'))
    expect(screen.queryByTestId('storyboard-reference-remove')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-run')).not.toBeDisabled())
  })
})
