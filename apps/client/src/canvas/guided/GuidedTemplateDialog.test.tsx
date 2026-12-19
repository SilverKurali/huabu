import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generate, listModels, operate, uploadImage, validateAssets, type ModelDto } from '@/api/client'
import type { GuidedPlan } from './templateSpecs'
import { useCanvasStore } from '@/store/canvas'

import { GuidedTemplateDialog } from './GuidedTemplateDialog'
import { optionEntries, optionLabels, optionValues, selectOption, selectValue } from '@/test/selectHelpers'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  validateAssets: vi.fn(),
  uploadImage: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
  listLibrary: vi.fn(async () => []),
  fetchAssetBlob: vi.fn(async () => 'blob:stub'),
}))

type PickerHandlers = { onPick: (id: string, label?: string) => void; onClose: () => void }
const picker = vi.hoisted(() => ({ instances: [] as PickerHandlers[] }))
vi.mock('@/components/LibraryPicker', () => ({
  LibraryPicker: ({ onPick, onClose }: PickerHandlers) => {
    // 真实组件在 upload 的 await 之后才调旧 props，这里按每次渲染记录一份
    picker.instances.push({ onPick, onClose })
    return createPortal(
      <div
        data-testid="picker-stub"
        role="dialog"
        aria-label="素材选择 stub"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        }}
      >
        <button data-testid="picker-close" onClick={() => onClose()}>关</button>
      </div>,
      document.body,
    )
  },
}))

/** 最近一次渲染出来的选择器回调 = 当前打开的那个实例 */
const latestPicker = () => picker.instances[picker.instances.length - 1]

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => ({ server: 'http://test:8000', userId: 'user-a' })),
}))

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'img-1', provider: 'p1', display_name: '图片模型', kind: 'image',
  credit_rate: 120, supports_reference: true, is_free: false, ...patch,
})
const textModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'txt-1', provider: 'p1', display_name: '文本模型', kind: 'text',
  credit_rate: 5, supports_reference: false, is_free: false, ...patch,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const insertSpy = () => vi.spyOn(useCanvasStore.getState(), 'insertGuided')

let onClose: ReturnType<typeof vi.fn>

function mount() {
  return render(<GuidedTemplateDialog origin={{ x: 10, y: 20 }} onClose={onClose} />)
}

/** 主模型：等目录到达后显式选第一条 */
async function pickMainModel(id = 'img-1') {
  await waitFor(() => expect(screen.getByTestId('guided-model')).not.toBeDisabled())
  selectOption('guided-model', id)
}

async function uploadAsset(id = 'asset-1') {
  vi.mocked(uploadImage).mockResolvedValue({ asset_id: id, kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })
  const input = screen.getByTestId('guided-upload')
  fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
}

beforeEach(() => {
  onClose = vi.fn()
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-1', dirty: false,
    models: [], modelsLoaded: true,
  })
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: 'asset-1', kind: 'image' }])
  vi.mocked(uploadImage).mockReset()
  vi.mocked(generate).mockReset()
  vi.mocked(operate).mockReset()
  picker.instances.length = 0
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('按启动目标预选模板，仍可手动切换', async () => {
  vi.mocked(listModels).mockResolvedValue([])
  render(<GuidedTemplateDialog origin={{ x: 10, y: 20 }} initialTemplateId="copy-to-image" onClose={onClose} />)

  expect(screen.getByTestId('guided-template-copy-to-image')).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByTestId('guided-field-copy')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('guided-template-product-photo'))
  expect(screen.getByTestId('guided-template-product-photo')).toHaveAttribute('aria-pressed', 'true')
})

describe('模型目录的加载与失败态', () => {
  it('目录没回来时提示正在读取并禁用插入', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockReturnValue(pending.promise as never)
    mount()
    expect(screen.getByText('正在读取模型目录…')).toBeInTheDocument()
    expect(screen.getByTestId('guided-insert')).toBeDisabled()
    pending.resolve([imageModel()])
    await waitFor(() => expect(screen.getByTestId('guided-insert')).not.toBeDisabled())
  })

  it('读取失败与"后台没有模型"给出不同文案，且都禁用插入', async () => {
    vi.mocked(listModels).mockReset().mockRejectedValueOnce(new Error('boom'))
    mount()
    await waitFor(() => expect(screen.getByTestId('guided-catalog-error')).toBeInTheDocument())
    expect(screen.getByTestId('guided-catalog-error')).toHaveTextContent('无法读取模型目录，暂时不能插入')
    expect(screen.getByTestId('guided-insert')).toBeDisabled()
    cleanup()

    vi.mocked(listModels).mockReset().mockResolvedValueOnce([])
    mount()
    await waitFor(() => expect(screen.getByTestId('guided-catalog-empty')).toBeInTheDocument())
    expect(screen.getByTestId('guided-catalog-empty')).toHaveTextContent('后台没有启用任何模型')
    expect(screen.queryByTestId('guided-catalog-error')).not.toBeInTheDocument()
    expect(screen.getByTestId('guided-insert')).toBeDisabled()
  })

  it('主模型与润色模型初始都不选中，不自动落第一个可用项', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel(), textModel()])
    mount()
    await waitFor(() => expect(screen.getByTestId('guided-model')).not.toBeDisabled())
    expect(screen.getByTestId('guided-model')).toHaveValue('')

    fireEvent.click(screen.getByTestId('guided-template-copy-to-image'))
    fireEvent.click(screen.getByTestId('guided-polish-toggle'))
    await waitFor(() => expect(screen.getByTestId('guided-polish-model')).not.toBeDisabled())
    expect(screen.getByTestId('guided-polish-model')).toHaveValue('')
  })
})

describe('插入前的重新校验', () => {
  async function readyProduct() {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()
  }

  it('素材在插入前失效时拦截，不插图', async () => {
    const spy = insertSpy()
    await readyProduct()
    // 提交前的第二次校验说它没了
    vi.mocked(validateAssets).mockResolvedValueOnce([])
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('这份素材已不存在或不属于当前账号'))
    expect(spy).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('模型在插入前下架时拦截，不静默换模型', async () => {
    const spy = insertSpy()
    await readyProduct()
    vi.mocked(listModels).mockResolvedValueOnce([imageModel({ uid: 'other-uid' })])
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('已下架或被停用'))
    expect(spy).not.toHaveBeenCalled()
  })

  it('能力在插入前变化时拦截', async () => {
    const spy = insertSpy()
    await readyProduct()
    vi.mocked(listModels).mockResolvedValueOnce([imageModel({ supports_reference: false })])
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('该模型不支持参考图'))
    expect(spy).not.toHaveBeenCalled()
  })

  it('价格与计划都用刷新后的目录，而不是弹窗里那份旧目录', async () => {
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    await readyProduct()
    vi.mocked(listModels).mockResolvedValueOnce([imageModel({ credit_rate: 200 })])
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.prices[0].note.label).toBe('200 付费积分/次')
    expect(plan.nodes[0].modelId).toBe('img-1')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })
})

describe('素材校验', () => {
  it('空结果、错误类型与异常分别提示，且都不接受这份素材', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()

    vi.mocked(validateAssets).mockResolvedValueOnce([])
    await uploadAsset('asset-gone')
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('素材不可用'))
    expect(screen.getByRole('alert')).toHaveTextContent('这份素材已不存在或不属于当前账号')

    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-video', kind: 'video' }])
    await uploadAsset('asset-video')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('只能选图片素材'))

    vi.mocked(validateAssets).mockRejectedValueOnce(new Error('403'))
    await uploadAsset('asset-err')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('无法确认素材归属，请稍后重试'))
  })

  it('成功路径在选择时与插入前各校验一次', async () => {
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset('asset-1')
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()
    expect(validateAssets).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    expect(vi.mocked(validateAssets).mock.calls.map((call) => call[0])).toEqual([['asset-1'], ['asset-1']])
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.nodes[0].refAssetIds).toEqual(['asset-1'])
    expect(plan.nodes[0].prompt).toContain('商品：便携咖啡机')
  })
})

describe('取消与竞争', () => {
  it('关闭按钮只关窗，不改图也不提交', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(generate).not.toHaveBeenCalled()
    expect(operate).not.toHaveBeenCalled()
    // 取消不等于"什么都没发生过"：已上传素材留在素材库，文案要说清楚
    expect(screen.getByText(/上传的素材会保留在素材库/)).toBeInTheDocument()
  })

  it('等待插入期间切换画布（A→B→A）后旧结果零插入', async () => {
    const spy = insertSpy()
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(screen.getByTestId('guided-insert'))

    // 真实地切走再切回：canvasId 回到原值，但画布世代已经变了
    useCanvasStore.getState().loadFromServer({ canvas_id: 'B', name: 'B', version: 1, viewport: {}, nodes: [], edges: [] } as never)
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas-1', name: 'A', version: 1, viewport: {}, nodes: [], edges: [] } as never)
    pending.resolve([imageModel()])

    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('画布或账号已变化'))
    expect(spy).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('插入飞行中重新登录（beginSession）也零插入', async () => {
    const spy = insertSpy()
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(screen.getByTestId('guided-insert'))
    useCanvasStore.getState().beginSession()
    pending.resolve([imageModel()])

    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('画布或账号已变化'))
    expect(spy).not.toHaveBeenCalled()
  })

  it('关窗后晚到的响应什么都不做，重开的新弹窗照常工作', async () => {
    const spy = insertSpy()
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    const view = mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(screen.getByTestId('guided-insert'))
    view.unmount()
    pending.resolve([imageModel()])
    await Promise.resolve()
    expect(spy).not.toHaveBeenCalled()

    cleanup()
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await waitFor(() => expect(screen.getByTestId('guided-model')).not.toBeDisabled())
  })

  it('连点插入只提交一次', async () => {
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    const button = screen.getByTestId('guided-insert')
    fireEvent.click(button)
    fireEvent.click(button)
    fireEvent.click(button)
    pending.resolve([imageModel()])
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
  })

  it('提交期改表单不会改变本次插入内容（按点击时快照）', async () => {
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '咖啡机 A' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReturnValue(pending.promise as never)
    fireEvent.click(screen.getByTestId('guided-insert'))
    // 提交飞行中：输入被禁用（改不动才是第一道闸），快照是第二道闸
    expect(screen.getByTestId('guided-field-productName')).toBeDisabled()
    // 即使绕过禁用直接改，也不参与这一次插入
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '咖啡机 B' } })
    pending.resolve([imageModel()])
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.nodes[0].prompt).toContain('咖啡机 A')
    expect(plan.nodes[0].prompt).not.toContain('咖啡机 B')
  })

  it('素材 A/B 乱序返回时只认最后一次选择', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    const first = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockReturnValueOnce(first.promise as never)
    await uploadAsset('asset-A')
    await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-A']))

    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-B', kind: 'image' }])
    await uploadAsset('asset-B')
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))

    // A 的旧校验现在才回来，而且是坏结果
    first.resolve([{ id: 'asset-A', kind: 'video' }])
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('零生成', () => {
  it('整个插入过程不调用 generate/operate，节点保持 idle', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())

    expect(generate).not.toHaveBeenCalled()
    expect(operate).not.toHaveBeenCalled()
    const node = useCanvasStore.getState().nodes[0]
    expect(node.data.status).toBe('idle')
    expect(node.data.taskId).toBeUndefined()
    expect(node.data.assetId).toBeUndefined()
    expect(node.data.refAssetIds).toEqual(['asset-1'])
  })
})

describe('文案配图的润色链', () => {
  it('开启润色后需要显式选文本模型，插入的是 text→image 两节点', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel(), textModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-template-copy-to-image'))
    fireEvent.change(screen.getByTestId('guided-field-copy'), { target: { value: '秋天的第一杯热可可' } })
    await pickMainModel()
    fireEvent.click(screen.getByTestId('guided-polish-toggle'))
    await waitFor(() => expect(screen.getByTestId('guided-polish-model')).not.toBeDisabled())
    selectOption('guided-polish-model', 'txt-1')

    const spy = insertSpy().mockReturnValue({ ok: true, added: 2 })
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.nodes.map((node) => node.kind)).toEqual(['text', 'image'])
    expect(plan.nodes[0].modelId).toBe('txt-1')
    expect(plan.nodes[1].prompt).toBe('')
    expect(plan.links).toEqual([[0, 1]])
  })
})

describe('每个 await 之后都要过绑定这一关', () => {
  it('首次读目录返回时上下文已变：不写目录，插入保持禁用', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockReturnValue(pending.promise as never)
    mount()
    useCanvasStore.getState().beginSession()
    pending.resolve([imageModel()])

    await waitFor(() => expect(screen.getByTestId('guided-catalog-error')).toBeInTheDocument())
    expect(screen.getByTestId('guided-catalog-error')).toHaveTextContent('画布或账号已变化')
    expect(screen.getByTestId('guided-insert')).toBeDisabled()
  })

  it('素材校验返回时上下文已变：结论不落地，提示重新打开', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    mount()
    await uploadAsset('asset-late')
    useCanvasStore.getState().beginSession()
    pending.resolve([{ id: 'asset-late', kind: 'image' }])

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('画布或账号已变化'))
    expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('还没有选择素材')
  })

  it('上传完成时上下文已变：结果不当成本次选择', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    const pending = deferred<{ asset_id: string; kind: string; mime: string; bytes: number; filename: string }>()
    vi.mocked(uploadImage).mockReturnValueOnce(pending.promise as never)
    mount()
    const input = screen.getByTestId('guided-upload')
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
    useCanvasStore.getState().beginSession()
    pending.resolve({ asset_id: 'asset-uploaded', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })

    await waitFor(() => expect(screen.getByTestId('guided-asset-error')).toHaveTextContent('画布或账号已变化'))
    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('还没有选择素材')
  })

  it('素材库回调晚于切换模板到达时被丢弃（不拿当前 token 认领旧结果）', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    expect(screen.getByTestId('picker-stub')).toBeInTheDocument()
    const late = latestPicker().onPick

    // 切模板（换到同样需要参考图的模板）：弹窗 token 变化并关掉选择器
    fireEvent.click(screen.getByTestId('guided-template-image-to-video'))
    act(() => late('asset-late', '旧选择'))

    await Promise.resolve()
    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('还没有选择素材')
  })

  it('素材库回调在换画布后到达时被拒绝', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const late = latestPicker().onPick
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas-2', name: 'B', version: 1, viewport: {}, nodes: [], edges: [] } as never)
    act(() => late('asset-late', '旧选择'))

    await waitFor(() => expect(screen.getByTestId('guided-asset-error')).toHaveTextContent('画布或账号已变化'))
    expect(validateAssets).not.toHaveBeenCalled()
  })
})

describe('插入前目录变化后仍可继续操作', () => {
  it('模型下架会刷新局部列表：可以直接选新模型再插入，价格随之更新', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    // 插入前刷新：img-1 下架，只剩 img-2（更贵）
    vi.mocked(listModels).mockResolvedValueOnce([imageModel({ id: 'img-2', uid: 'img-2', credit_rate: 300 })])
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(screen.getByTestId('guided-error')).toHaveTextContent('已下架或被停用'))
    expect(spy).not.toHaveBeenCalled()

    // 局部目录已换成新的一份：旧模型不在选项里，新模型可选
    expect(optionValues('guided-model')).toEqual(['', 'img-2'])
    expect(selectValue('guided-model')).toBe('')

    // 选上新模型后，价格立刻按新目录显示
    selectOption('guided-model', 'img-2')
    expect(screen.getByTestId('guided-price-场景主图')).toHaveTextContent('300 付费积分/次')

    // 再提交一次就成功，且用的是新模型
    vi.mocked(listModels).mockResolvedValue([imageModel({ id: 'img-2', uid: 'img-2', credit_rate: 300 })])
    fireEvent.click(screen.getByTestId('guided-insert'))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.nodes[0].modelId).toBe('img-2')
    expect(plan.prices[0].note.label).toBe('300 付费积分/次')
  })
})

describe('同名跨供应商的模型可辨识', () => {
  it('多渠道时下拉带渠道名，value 仍是精确 uid，插入绑定所选那条', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([
      imageModel({ id: 'same-model', uid: 'uid-a', provider: 'pa', provider_name: '渠道甲' }),
      imageModel({ id: 'same-model', uid: 'uid-b', provider: 'pb', provider_name: '渠道乙' }),
    ])
    const spy = insertSpy().mockReturnValue({ ok: true, added: 1 })
    mount()
    await waitFor(() => expect(screen.getByTestId('guided-model')).not.toBeDisabled())

    expect(optionEntries('guided-model')).toEqual([
      ['', '请选择生成模型'],
      ['uid-a', '图片模型 · 渠道甲'],
      ['uid-b', '图片模型 · 渠道乙'],
    ])

    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset()
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    selectOption('guided-model', 'uid-b')
    fireEvent.click(screen.getByTestId('guided-insert'))

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const plan = spy.mock.calls[0][0] as GuidedPlan
    expect(plan.nodes[0].modelId).toBe('uid-b')
  })

  it('只有一个渠道时不加渠道后缀', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel({ provider_name: '唯一渠道' })])
    mount()
    await waitFor(() => expect(screen.getByTestId('guided-model')).not.toBeDisabled())
    expect(optionLabels('guided-model')[1]).toBe('图片模型')
  })
})

describe('选择器实例绑定（迟到的旧回调）', () => {
  it('关闭后重开：选择器A的迟到回调不会认领为B的选择，也不会关掉B', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const a = latestPicker()
    act(() => a.onClose())
    expect(screen.queryByTestId('picker-stub')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const b = latestPicker()
    expect(screen.getByTestId('picker-stub')).toBeInTheDocument()

    // A 的上传这时才回来：onPick + onClose 都是旧实例的
    act(() => {
      a.onPick('asset-A', 'A 的旧选择')
      a.onClose()
    })

    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('picker-stub')).toBeInTheDocument()
    expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('还没有选择素材')

    // B 自己仍然工作
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'asset-B', kind: 'image' }])
    act(() => b.onPick('asset-B', 'B 的选择'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-B']))
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
  })

  it('切模板后重开：旧实例的回调同样被丢弃', async () => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const a = latestPicker()

    fireEvent.click(screen.getByTestId('guided-template-image-to-video'))
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const b = latestPicker()
    expect(screen.getByTestId('picker-stub')).toBeInTheDocument()

    act(() => {
      a.onPick('asset-A', 'A 的旧选择')
      a.onClose()
    })

    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('picker-stub')).toBeInTheDocument()

    act(() => b.onPick('asset-B'))
    await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-B']))
  })
})

describe('插入前复验的类型区分（fix2：wrong-kind 不得说成 missing）', () => {
  it('素材仍属于本人但已不是图片：插入前复验应提示"只能选图片素材"并阻止插入', async () => {
    const spy = insertSpy()
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
    mount()
    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    await uploadAsset('asset-1')
    await waitFor(() => expect(screen.getByTestId('guided-asset-status')).toHaveTextContent('已选择'))
    await pickMainModel()

    // 选择时是图片，插入前复验时服务端说这条 id 现在是视频
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-1', kind: 'video' }])
    fireEvent.click(screen.getByTestId('guided-insert'))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('只能选图片素材'))
    expect(screen.getByRole('alert')).not.toHaveTextContent('已不存在或不属于当前账号')
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('焦点与键盘', () => {
  beforeEach(() => {
    vi.mocked(listModels).mockReset().mockResolvedValue([imageModel()])
  })

  it('挂载聚焦 panel，卸载后返回 opener', async () => {
    render(<button>打开模板</button>)
    const opener = screen.getByRole('button', { name: '打开模板' })
    opener.focus()
    const view = mount()
    const panel = screen.getByTestId('guided-template-dialog')

    await waitFor(() => expect(panel).toHaveFocus())
    view.unmount()
    expect(opener).toHaveFocus()
  })

  it('Tab / Shift+Tab 首尾循环，普通重渲染不抢焦', async () => {
    const view = mount()
    const panel = screen.getByTestId('guided-template-dialog')
    const close = screen.getByTestId('guided-close')
    const model = screen.getByTestId('guided-model')
    const insert = screen.getByTestId('guided-insert')
    await waitFor(() => expect(insert).not.toBeDisabled())

    model.focus()
    view.rerender(<GuidedTemplateDialog origin={{ x: 30, y: 40 }} onClose={onClose} />)
    expect(model).toHaveFocus()

    insert.focus()
    fireEvent.keyDown(insert, { key: 'Tab' })
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(insert).toHaveFocus()
    expect(panel.contains(document.activeElement)).toBe(true)
  })

  it('嵌套 Select 先消费 Esc，defaultPrevented 的 Esc 被父弹窗忽略', async () => {
    const view = mount()
    const model = screen.getByTestId('guided-model')
    await waitFor(() => expect(model).not.toBeDisabled())
    fireEvent.click(model)
    const option = screen.getByRole('option', { name: '请选择生成模型' })
    expect(option).toHaveFocus()

    view.rerender(<GuidedTemplateDialog origin={{ x: 30, y: 40 }} onClose={onClose} />)
    expect(option).toHaveFocus()

    fireEvent.keyDown(option, { key: 'Escape' })
    expect(model).toHaveFocus()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    prevented.preventDefault()
    fireEvent(model, prevented)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(model, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('嵌套 LibraryPicker 重渲染不被抢焦，已消费的 Esc 只关闭它自己', () => {
    mount()
    fireEvent.click(screen.getByTestId('guided-pick-asset'))
    const picker = screen.getByTestId('picker-stub')
    picker.focus()

    fireEvent.change(screen.getByTestId('guided-field-productName'), { target: { value: '便携咖啡机' } })
    expect(picker).toHaveFocus()

    fireEvent.keyDown(picker, { key: 'Escape' })
    expect(screen.queryByTestId('picker-stub')).not.toBeInTheDocument()
    expect(screen.getByTestId('guided-template-dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })
})
