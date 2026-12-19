import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchAssetBlobData,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
  type UploadResult,
} from '@/api/client'
import { GridSplitAction } from '@/canvas/grid-split/GridSplitAction'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * R13 图片宫格切分窗口（Task 2 的 RED）：真实组件 + 真实 store，只 mock 网络层。
 *
 * 断言 spec 里不能含糊的行为：
 * - 入口只对"image + 有产物 + idle/succeeded + 无 task"开放，失格关闭且恢复不自动重开；
 * - 按需先归属校验再带 auth 取源图，MIME/体积/解码失败如实拒绝；
 * - 默认 2×2 全选，2/3 切换、全选/清空、至少一格；选择或格型变化立刻作废旧预览；
 * - 「预览切分」只本地生成所选格子的真实 PNG（格号 + 真实尺寸），不调用上传；
 * - 保存只跑一批（双击不会重复上传），保存期间选择锁定；
 * - 部分上传失败/未知/卸载取消：整批零插入、已上传保留并明确数量；
 * - StrictMode 重放可重新初始化；Esc 关闭并把焦点还给入口。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlobData: vi.fn(),
  fetchAssetBlob: vi.fn(),
  validateAssets: vi.fn(),
  uploadImage: vi.fn(),
  listModels: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (ch) => ch.charCodeAt(0),
)
const pngBlob = () => new Blob([PNG_BYTES], { type: 'image/png' })

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap', provider: 'mock', display_name: '图片', kind: 'image',
  credit_rate: 1, supports_reference: true,
}

/** 3×3 非整除尺寸：901×802 → 每格宽度在 300/301、高度在 267/268 之间 */
const SOURCE_WIDTH = 901
const SOURCE_HEIGHT = 802

const imageNode: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '分镜宫图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-cheap' },
}

function seedCanvas(nodes: CanvasNode[] = [imageNode]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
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
    models: [IMAGE_MODEL],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

/* ---------- 浏览器能力桩 ---------- */
let createdUrls: string[] = []
let revokedUrls: string[] = []
let drawCalls: unknown[][] = []
let toBlobTypes: Array<string | undefined> = []
let deliverBlob: (callback: BlobCallback) => void
let sourceWidth = SOURCE_WIDTH
let sourceHeight = SOURCE_HEIGHT
let decodeFails = false

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  createdUrls = []
  revokedUrls = []
  drawCalls = []
  toBlobTypes = []
  sourceWidth = SOURCE_WIDTH
  sourceHeight = SOURCE_HEIGHT
  decodeFails = false
  deliverBlob = (callback) => callback(pngBlob())

  let seq = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => {
      const url = `blob:mock-${++seq}`
      createdUrls.push(url)
      return url
    },
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: (url: string) => { revokedUrls.push(url) },
  })

  // jsdom 不实现图片解码与 canvas：装可断言的桩
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    value: function decode(this: HTMLImageElement) {
      if (decodeFails) return Promise.reject(new Error('decode-failed'))
      return Promise.resolve()
    },
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
    configurable: true, get: () => sourceWidth,
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', {
    configurable: true, get: () => sourceHeight,
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({ drawImage: (...args: unknown[]) => { drawCalls.push(args) } }),
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value: (callback: BlobCallback, type?: string) => {
      toBlobTypes.push(type)
      deliverBlob(callback)
    },
  })

  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => (
    ids.map((id) => ({ id, kind: 'image' }))
  ))
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(2048)], { type: 'image/png' }),
    mime: 'image/png',
    name: 'asset-source',
  })
  vi.mocked(uploadImage).mockReset().mockImplementation(async (): Promise<UploadResult> => ({
    asset_id: `asset-cell-${vi.mocked(uploadImage).mock.calls.length}`,
    kind: 'image',
    mime: 'image/png',
    bytes: PNG_BYTES.length,
    filename: 'cell.png',
  }))
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL])
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

/* ---------- 脚手架 ---------- */

function mountAction(data: CanvasNode['data'] = imageNode.data, nodeId = 'img-node', strict = false) {
  const view = render(strict
    ? <StrictMode><GridSplitAction nodeId={nodeId} data={data} /></StrictMode>
    : <GridSplitAction nodeId={nodeId} data={data} />)
  return view
}

async function openDialog() {
  const view = mountAction()
  fireEvent.click(screen.getByTestId('grid-split-action'))
  const dialog = await screen.findByRole('dialog', { name: '图片宫格切分' })
  await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledWith('asset-source'))
  await screen.findByTestId('grid-source-image')
  return { view, dialog }
}

const cellButton = (number: number) => screen.getByTestId(`grid-cell-${number}`) as HTMLButtonElement
const previewButton = () => screen.getByRole('button', { name: '预览切分' }) as HTMLButtonElement
const saveButton = () => screen.getByRole('button', { name: '保存为图片节点' }) as HTMLButtonElement
const previewCells = () => screen.queryAllByTestId(/^grid-preview-\d+$/)

describe('入口：只有 image + 有产物 + idle/succeeded + 无 task 才出现', () => {
  it('可用的图片节点出现「宫格切分」，点开是标题为「图片宫格切分」的弹窗', async () => {
    const { dialog } = await openDialog()
    expect(validateAssets).toHaveBeenCalledWith(['asset-source'])
    expect(within(dialog).getByText(/分镜宫图/)).toBeInTheDocument()
    expect(within(dialog).getByText(/按等分网格切分，不自动识别边框/)).toBeInTheDocument()
    expect(within(dialog).getByText(/不生成、不扣模型积分/)).toBeInTheDocument()
  })

  it('其它节点类型 / 没有产物 / 忙 / 失败 / 未知状态：根本不渲染入口', () => {
    const cases: CanvasNode['data'][] = [
      { kind: 'video', title: '视频', status: 'succeeded', assetId: 'a' },
      { kind: 'image', title: '空', status: 'idle' },
      { kind: 'image', title: '忙', status: 'running', assetId: 'a', taskId: 't' },
      { kind: 'image', title: '排队', status: 'queued', assetId: 'a' },
      { kind: 'image', title: '失败', status: 'failed', assetId: 'a' },
      { kind: 'image', title: '未知', status: 'archived' as CanvasNode['data']['status'], assetId: 'a' },
    ]
    for (const data of cases) {
      const view = mountAction(data)
      expect(screen.queryByTestId('grid-split-action')).toBeNull()
      view.unmount()
    }
  })

  it('打开前画布导航已变：不开窗，提示原因', () => {
    useProjectStore.setState({ canvasId: 'canvas-2' })
    mountAction()
    fireEvent.click(screen.getByTestId('grid-split-action'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useCanvasStore.getState().connectionNotice).toContain('宫格切分')
  })

  it('失去资格（变 running）时关闭窗口；恢复 succeeded 后不会自动重新打开', async () => {
    await openDialog()
    useCanvasStore.setState({
      nodes: [{ ...imageNode, data: { ...imageNode.data, status: 'running', taskId: 'task-1' } }],
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    useCanvasStore.setState({ nodes: [imageNode] })
    await waitFor(() => expect(screen.getByTestId('grid-split-action')).toBeInTheDocument())
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('按需加载源图并管理 objectURL', () => {
  it('加载中显示忙态；加载完成后展示源图与真实尺寸', async () => {
    await openDialog()
    expect(screen.getByText(/原尺寸 901×802/)).toBeInTheDocument()
    expect(createdUrls.length).toBeGreaterThan(0)
  })

  it('源图不是 image（归属变了）：提示错误，不出网格、零上传', async () => {
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-source', kind: 'video' }])
    const view = mountAction()
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByRole('dialog', { name: '图片宫格切分' })
    await screen.findByText(/原图已不在你的素材库里或类型已变化/)
    expect(screen.queryByTestId('grid-source-image')).toBeNull()
    expect(uploadImage).not.toHaveBeenCalled()
    view.unmount()
  })

  it('MIME 不是 png/jpeg/webp：按不支持拒绝', async () => {
    vi.mocked(fetchAssetBlobData).mockResolvedValueOnce({
      blob: new Blob([new Uint8Array(8)], { type: 'image/gif' }),
      mime: 'image/gif',
      name: 'asset-source',
    })
    const view = mountAction()
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByText(/只能处理 png \/ jpeg \/ webp/)
    expect(screen.queryByTestId('grid-source-image')).toBeNull()
    view.unmount()
  })

  it('解码失败：如实报错并释放源 URL（不留悬挂对象）', async () => {
    decodeFails = true
    const view = mountAction()
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByText(/无法解码/)
    expect(revokedUrls.length).toBeGreaterThan(0)
    expect(screen.queryByTestId('grid-source-image')).toBeNull()
    view.unmount()
  })

  it('关闭窗口释放源 URL；重试加载会重新取一次', async () => {
    const { view } = await openDialog()
    const before = revokedUrls.length
    fireEvent.click(screen.getByRole('button', { name: '关闭宫格切分窗口' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(revokedUrls.length).toBeGreaterThan(before)

    vi.mocked(fetchAssetBlobData).mockRejectedValueOnce(new Error('network down'))
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByText(/图片加载失败/)
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }))
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledTimes(3))
    await screen.findByTestId('grid-source-image')
    view.unmount()
  })
})

describe('网格与选择：默认 2×2 全选，可切 3×3、全选/清空', () => {
  it('默认四宫格且全选：4 个编号格子，都已选中', async () => {
    await openDialog()
    expect(screen.getByText(/已选 4 \/ 4 格/)).toBeInTheDocument()
    for (const number of [1, 2, 3, 4]) {
      expect(cellButton(number)).toHaveAttribute('aria-pressed', 'true')
    }
  })

  it('切到九宫格：9 个编号格子，仍全选（格号从上到下、每行从左到右）', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    expect(screen.getByText(/已选 9 \/ 9 格/)).toBeInTheDocument()
    for (const number of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      expect(cellButton(number)).toBeInTheDocument()
    }
    expect(screen.queryByTestId('grid-cell-10')).toBeNull()
  })

  it('点一格取消选择；清空后不能预览也不能保存；全选恢复', async () => {
    await openDialog()
    fireEvent.click(cellButton(2))
    expect(cellButton(2)).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/已选 3 \/ 4 格/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(screen.getByText(/已选 0 \/ 4 格/)).toBeInTheDocument()
    expect(previewButton()).toBeDisabled()
    expect(saveButton()).toBeDisabled()
    expect(screen.getByText(/至少选择一格/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(screen.getByText(/已选 4 \/ 4 格/)).toBeInTheDocument()
    expect(previewButton()).toBeEnabled()
  })

  it('切换格型会按新格型重新全选', async () => {
    await openDialog()
    fireEvent.click(cellButton(1))
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    expect(screen.getByText(/已选 9 \/ 9 格/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '四宫格（2×2）' }))
    expect(screen.getByText(/已选 4 \/ 4 格/)).toBeInTheDocument()
  })
})

describe('预览切分：只本地生成所选格子的真实 PNG', () => {
  it('九宫格选 [1,5,9]：只画 3 个 canvas，按格号顺序，尺寸来自真几何', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    for (const number of [2, 3, 4, 6, 7, 8]) fireEvent.click(cellButton(number))
    expect(screen.getByText(/已选 3 \/ 9 格/)).toBeInTheDocument()

    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')

    expect(drawCalls).toHaveLength(3)
    // 第 1 格：x=0,y=0,300×267；第 5 格：300,267；第 9 格：600,534 → 301×268
    expect(drawCalls[0]).toEqual([expect.anything(), 0, 0, 300, 267, 0, 0, 300, 267])
    expect(drawCalls[1]).toEqual([expect.anything(), 300, 267, 300, 267, 0, 0, 300, 267])
    expect(drawCalls[2]).toEqual([expect.anything(), 600, 534, 301, 268, 0, 0, 301, 268])
    expect(toBlobTypes.every((type) => type === 'image/png')).toBe(true)

    expect(previewCells()).toHaveLength(3)
    expect(screen.getByTestId('grid-preview-1')).toHaveTextContent('第 1 格')
    expect(screen.getByTestId('grid-preview-1')).toHaveTextContent('300×267')
    expect(screen.getByTestId('grid-preview-5')).toHaveTextContent('第 5 格')
    expect(screen.getByTestId('grid-preview-9')).toHaveTextContent('301×268')
    // 预览纯本地：没有任何上传/生成
    expect(uploadImage).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
  })

  it('选择变化立刻作废旧预览并释放预览 URL', async () => {
    await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    const createdBefore = createdUrls.length
    expect(createdBefore).toBeGreaterThan(0)

    fireEvent.click(cellButton(1))
    await waitFor(() => expect(screen.queryByTestId('grid-preview')).toBeNull())
    expect(revokedUrls.length).toBeGreaterThan(0)
  })

  it('格型变化同样作废旧预览', async () => {
    await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    await waitFor(() => expect(screen.queryByTestId('grid-preview')).toBeNull())
  })

  it('迟到的编码结果不许覆盖新预览：关窗重开后回来的旧 PNG 直接丢弃', async () => {
    const pending: BlobCallback[] = []
    deliverBlob = (callback) => { pending.push(callback) }
    await openDialog()

    fireEvent.click(previewButton())
    await waitFor(() => expect(drawCalls).toHaveLength(1))
    // 编码还没回来时关窗：这个实例整批作废
    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // 重新打开：新实例只选 2 格并正常预览
    deliverBlob = (callback) => callback(pngBlob())
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByRole('dialog', { name: '图片宫格切分' })
    await screen.findByTestId('grid-source-image')
    fireEvent.click(cellButton(3))
    fireEvent.click(cellButton(4))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    expect(previewCells()).toHaveLength(2)

    // 旧实例迟到的 PNG 回来：不许改动新预览
    pending.forEach((callback) => callback(pngBlob()))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(previewCells()).toHaveLength(2)
    expect(screen.getByTestId('grid-preview-1')).toHaveTextContent('第 1 格')
  })

  it('渲染中途关闭窗口：不再继续渲染后续格子，也不发布预览', async () => {
    const pending: BlobCallback[] = []
    deliverBlob = (callback) => { pending.push(callback) }
    await openDialog()

    fireEvent.click(previewButton())
    await waitFor(() => expect(drawCalls).toHaveLength(1))
    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    pending.forEach((callback) => callback(pngBlob()))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(drawCalls).toHaveLength(1)
    expect(uploadImage).not.toHaveBeenCalled()
  })
})

describe('保存：一次事务插入整批', () => {
  it('保存所选格子：上传顺序 = 格号顺序，插入一次，标题带格号，提示已保存数量', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    for (const number of [2, 3, 4, 6, 7, 8]) fireEvent.click(cellButton(number))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')

    fireEvent.click(saveButton())
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(4))
    expect(screen.getByTestId('grid-notice')).toHaveTextContent(/已保存 3 个图片节点/)

    const added = useCanvasStore.getState().nodes.slice(1)
    expect(added.map((node) => node.data.title)).toEqual([
      '分镜宫图 · 第 1 格', '分镜宫图 · 第 5 格', '分镜宫图 · 第 9 格',
    ])
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    // 保存成功后这批不许再存
    expect(saveButton()).toBeDisabled()
  })

  it('双击保存只跑一批：上传次数等于所选格数', async () => {
    const pending: Array<(result: UploadResult) => void> = []
    vi.mocked(uploadImage).mockImplementation(() => new Promise<UploadResult>((resolve) => {
      pending.push(resolve)
    }))
    await openDialog()
    // 只选两格：双击也只该有两次上传
    fireEvent.click(cellButton(3))
    fireEvent.click(cellButton(4))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')

    fireEvent.click(saveButton())
    fireEvent.click(saveButton())
    await waitFor(() => expect(pending).toHaveLength(1))

    const reply = (index: number) => ({
      asset_id: `asset-cell-${index + 1}`, kind: 'image', mime: 'image/png', bytes: 1, filename: 'x.png',
    })
    pending[0](reply(0))
    await waitFor(() => expect(pending).toHaveLength(2))
    pending[1](reply(1))
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(3))
    expect(uploadImage).toHaveBeenCalledTimes(2)
  })

  it('保存期间锁住选择：格子/格型/全选/清空全部禁用', async () => {
    const pending: Array<(result: UploadResult) => void> = []
    vi.mocked(uploadImage).mockImplementation(() => new Promise<UploadResult>((resolve) => {
      pending.push(resolve)
    }))
    await openDialog()
    fireEvent.click(cellButton(3))
    fireEvent.click(cellButton(4))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())
    await waitFor(() => expect(pending).toHaveLength(1))

    expect(cellButton(1)).toBeDisabled()
    expect(screen.getByRole('button', { name: '九宫格（3×3）' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '全选' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '清空' })).toBeDisabled()

    pending[0]({ asset_id: 'asset-1', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })
    await waitFor(() => expect(pending).toHaveLength(2))
    pending[1]({ asset_id: 'asset-2', kind: 'image', mime: 'image/png', bytes: 1, filename: 'b.png' })
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(3))
    await waitFor(() => expect(cellButton(1)).toBeEnabled())
  })

  it('第 2 张上传失败：整批零插入，提示已上传 1 张，保存按钮终态禁用', async () => {
    vi.mocked(uploadImage)
      .mockReset()
      .mockResolvedValueOnce({ asset_id: 'asset-cell-1', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })
      .mockRejectedValueOnce(new Error('请求失败'))
    await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())

    await waitFor(() => expect(screen.getByTestId('grid-notice')).toHaveTextContent(/素材中心/))
    expect(screen.getByTestId('grid-notice')).toHaveTextContent(/已上传 1 个格子/)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(saveButton()).toBeDisabled()
  })

  it('上传结果未知（5xx）：提示未知且不再重传', async () => {
    const { ApiError } = await import('@/api/client')
    vi.mocked(uploadImage).mockRejectedValueOnce(new ApiError('error', '请求失败（502）', 502))
    await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())

    await waitFor(() => expect(screen.getByTestId('grid-notice')).toHaveTextContent(/未知/))
    const before = vi.mocked(uploadImage).mock.calls.length
    fireEvent.click(saveButton())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(vi.mocked(uploadImage).mock.calls.length).toBe(before)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('未预览直接保存：不会上传（必须先有真实预览）', async () => {
    await openDialog()
    expect(saveButton()).toBeDisabled()
    expect(uploadImage).not.toHaveBeenCalled()
  })
})

describe('图像显示矩形：选格 overlay 精确跟随实际显示图像', () => {
  const stageCap = () => Math.max(160, Math.round(window.innerHeight * 0.46))
  /** 与实现无关的 contain 适配算式：宽高都不越界、保持比例 */
  const expectFit = (imageWidth: number, imageHeight: number, containerWidth: number) => {
    const cap = stageCap()
    const scale = Math.min(containerWidth / imageWidth, cap / imageHeight)
    const width = Math.max(1, Math.min(Math.round(imageWidth * scale), Math.floor(containerWidth)))
    let height = Math.max(1, Math.round((width * imageHeight) / imageWidth))
    if (height > cap) {
      height = Math.max(1, Math.floor(cap))
      return { width: Math.max(1, Math.round((height * imageWidth) / imageHeight)), height }
    }
    return { width, height }
  }
  const frameSize = () => {
    const frame = screen.getByTestId('grid-frame') as HTMLElement
    return { width: parseFloat(frame.style.width), height: parseFloat(frame.style.height), frame }
  }

  it.each([
    ['横向 601×403', 601, 403],
    ['纵向 403×601', 403, 601],
    ['方形 500×500', 500, 500],
    ['超宽 3000×2000', 3000, 2000],
  ])('%s：frame 的像素尺寸 = 图像 contain 适配矩形，格子挂在 frame 内', async (_label, width, height) => {
    sourceWidth = width
    sourceHeight = height
    await openDialog()

    // jsdom 的 getBoundingClientRect 被钉成 1200×800：舞台可用宽度就是 1200
    const expected = expectFit(width, height, 1200)
    const actual = frameSize()
    expect(actual.width).toBe(expected.width)
    expect(actual.height).toBe(expected.height)
    // 显示矩形比例 = 原图比例（误差 < 1px 量级），不是被拉伸过的舞台比例
    expect(Math.abs(actual.width / actual.height - width / height)).toBeLessThan(0.01)
    // 数据属性与样式同源：浏览器里可以直接用它们核对叠层/图/格子是否同框
    expect(actual.frame.dataset.fitWidth).toBe(String(expected.width))
    expect(actual.frame.dataset.fitHeight).toBe(String(expected.height))
    expect(actual.frame.dataset.sourceWidth).toBe(String(width))
    expect(actual.frame.dataset.sourceHeight).toBe(String(height))
    // 格子与源图都在这块矩形里：overlay 的定位父元素就是它
    const frame = actual.frame
    expect(within(frame).getByTestId('grid-source-image')).toBeInTheDocument()
    expect(within(frame).getByTestId('grid-cell-1')).toBeInTheDocument()
    expect(screen.getByTestId('grid-cell-1').closest('[data-testid="grid-frame"]')).toBe(frame)
    // 舞台的高度上限与下限都写成了 px：上限防撑爆，下限防被 flex 压扁裁掉格子
    const stage = frame.parentElement as HTMLElement
    expect(stage.style.maxHeight).toBe(`${stageCap()}px`)
    expect(stage.style.minHeight).toBe(`${expected.height}px`)
  })

  it('视口高度变化后重新适配：矩形跟着变，overlay 仍在同一矩形内', async () => {
    sourceWidth = 601
    sourceHeight = 403
    await openDialog()
    const before = frameSize()
    expect(before.width).toBe(expectFit(601, 403, 1200).width)

    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1200 })
    window.dispatchEvent(new Event('resize'))
    await waitFor(() => expect(frameSize().height).toBe(expectFit(601, 403, 1200).height))
    const after = frameSize()
    expect(after.height).toBeGreaterThan(before.height)
    expect(Math.abs(after.width / after.height - 601 / 403)).toBeLessThan(0.01)
    expect(screen.getByTestId('grid-cell-1').closest('[data-testid="grid-frame"]')).toBe(after.frame)

    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
    window.dispatchEvent(new Event('resize'))
    await waitFor(() => expect(frameSize().height).toBe(before.height))
  })

  it('九宫格全选 9 格预览后：源图区仍是完整高度、9 格都在、保存按钮可达', async () => {
    sourceWidth = 601
    sourceHeight = 403
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    expect(previewCells()).toHaveLength(9)

    const expected = expectFit(601, 403, 1200)
    const frame = screen.getByTestId('grid-frame') as HTMLElement
    const stage = frame.parentElement as HTMLElement
    // 预览再多也不能把源图区压扁：高度下限恒等于显示矩形高度（与 CSS flex:none 双保险）
    expect(parseFloat(frame.style.height)).toBe(expected.height)
    expect(stage.style.minHeight).toBe(`${expected.height}px`)
    expect(stage.style.maxHeight).toBe(`${stageCap()}px`)
    // 第 9 格的格子仍然挂在同一块矩形里，没有被挤出/裁掉的那一条
    expect(screen.getByTestId('grid-cell-9').closest('[data-testid="grid-frame"]')).toBe(frame)
    // footer 在 body 之外：预览再多，保存按钮依旧存在且可用
    expect(saveButton()).toBeEnabled()
    expect(saveButton().closest('.igs-foot')).not.toBeNull()
  })

  it('九宫格选择边界对应原图三等分：格子宽高 = frame 的 1/3（按编号）', async () => {
    sourceWidth = 601
    sourceHeight = 403
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '九宫格（3×3）' }))
    const frame = screen.getByTestId('grid-frame') as HTMLElement
    const grid = screen.getByTestId('grid-cell-1').parentElement as HTMLElement
    // 网格叠层满铺 frame（inset:0），列/行各三等分
    expect(grid.style.gridTemplateColumns).toBe('repeat(3, 1fr)')
    expect(grid.style.gridTemplateRows).toBe('repeat(3, 1fr)')
    expect(grid.parentElement).toBe(frame)
  })
})

describe('关闭带在飞的保存：同身份内把最终结果发到画布提示条', () => {
  const reply = (index: number) => ({
    asset_id: `asset-cell-${index + 1}`, kind: 'image', mime: 'image/png', bytes: 1, filename: 'x.png',
  })

  async function startTwoCellSave() {
    const pending: Array<(result: UploadResult) => void> = []
    vi.mocked(uploadImage).mockImplementation(() => new Promise<UploadResult>((resolve) => {
      pending.push(resolve)
    }))
    await openDialog()
    fireEvent.click(cellButton(3))
    fireEvent.click(cellButton(4))
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())
    await waitFor(() => expect(pending).toHaveLength(1))
    return pending
  }

  it('第 1 格已上传、第 2 格 pending 时 Esc：0 插入、不再上传，提示条给出保留数量', async () => {
    const pending = await startTwoCellSave()
    pending[0](reply(0))
    await waitFor(() => expect(pending).toHaveLength(2))

    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    pending[1](reply(1))
    await waitFor(() => expect(useCanvasStore.getState().connectionNotice).toContain('已上传 2 个格子'))
    expect(useCanvasStore.getState().connectionNotice).toContain('素材中心')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(vi.mocked(uploadImage).mock.calls.length).toBe(2)
  })

  it('关闭时第 1 格刚上传完：提示条给出保留数量、不假装成功、不重传', async () => {
    const pending = await startTwoCellSave()
    fireEvent.click(screen.getByRole('button', { name: '关闭宫格切分窗口' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    pending[0](reply(0))
    await waitFor(() => expect(useCanvasStore.getState().connectionNotice).toContain('已上传 1 个格子'))
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('身份已换（token 原文变）：不泄露旧批信息、不写图', async () => {
    const pending = await startTwoCellSave()
    pending[0](reply(0))
    await waitFor(() => expect(pending).toHaveLength(2))

    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    localStorage.setItem('huabu_token', 'token-b')

    pending[1](reply(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(useCanvasStore.getState().connectionNotice).toBe('')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('已切到别的画布：同样不发布旧批信息', async () => {
    const pending = await startTwoCellSave()
    pending[0](reply(0))
    await waitFor(() => expect(pending).toHaveLength(2))

    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    useProjectStore.setState({ canvasId: 'canvas-2' })

    pending[1](reply(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(useCanvasStore.getState().connectionNotice).toBe('')
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })
})

describe('生命周期：StrictMode / 卸载 / 键盘与焦点', () => {
  it('StrictMode 重放后仍能加载并保存（真实卸载才取消）', async () => {
    const view = mountAction(imageNode.data, 'img-node', true)
    fireEvent.click(screen.getByTestId('grid-split-action'))
    await screen.findByRole('dialog', { name: '图片宫格切分' })
    await screen.findByTestId('grid-source-image')

    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(5))
    view.unmount()
  })

  it('上传在飞时卸载：迟到回执不插入、不再继续上传', async () => {
    const pending: Array<(result: UploadResult) => void> = []
    vi.mocked(uploadImage).mockImplementation(() => new Promise<UploadResult>((resolve) => {
      pending.push(resolve)
    }))
    const { view } = await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    fireEvent.click(saveButton())
    await waitFor(() => expect(pending).toHaveLength(1))

    view.unmount()
    pending[0]({ asset_id: 'asset-1', kind: 'image', mime: 'image/png', bytes: 1, filename: 'a.png' })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(vi.mocked(uploadImage).mock.calls.length).toBe(1)
  })

  it('Esc 关闭窗口并把焦点还给入口按钮', async () => {
    const { view } = await openDialog()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '图片宫格切分' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(screen.getByTestId('grid-split-action'))
    view.unmount()
  })

  it('焦点环：Tab 从最后一个可聚焦元素回到第一个', async () => {
    await openDialog()
    const dialog = screen.getByRole('dialog', { name: '图片宫格切分' })
    const focusables = within(dialog).getAllByRole('button')
      .filter((button) => !(button as HTMLButtonElement).disabled)
    const last = focusables[focusables.length - 1]
    last.focus()
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(focusables[0])
  })

  it('卸载后释放所有 objectURL（源 + 预览）', async () => {
    const { view } = await openDialog()
    fireEvent.click(previewButton())
    await screen.findByTestId('grid-preview')
    const createdTotal = createdUrls.length
    view.unmount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(revokedUrls.length).toBe(createdTotal)
  })
})
