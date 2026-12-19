import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  batchDeleteAssets,
  batchTagAssets,
  fetchAssetBlob,
  fetchLibraryCatalog,
  listModels,
  renameAsset,
  uploadAudio,
  uploadImage,
  uploadVideo,
  validateAssets,
  type LibraryCatalogPage,
  type LibraryItem,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { MediaLibraryDialog } from './MediaLibraryDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchLibraryCatalog: vi.fn(),
  fetchAssetBlob: vi.fn(),
  validateAssets: vi.fn(),
  listModels: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  batchDeleteAssets: vi.fn(),
  batchTagAssets: vi.fn(),
  renameAsset: vi.fn(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  refreshBalances: vi.fn(async () => null),
}))

let identity = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => identity,
}))

const item = (
  id: string,
  patch: Partial<LibraryItem> = {},
): LibraryItem => ({
  id,
  kind: 'image',
  mime: 'image/png',
  bytes: 2048,
  created_at: '2026-11-01T08:30:00Z',
  label: `${id}.png`,
  tags: [], rating: 0, rating_count: 0,
  ...patch,
})

const page = (
  items: LibraryItem[],
  patch: Partial<LibraryCatalogPage> = {},
): LibraryCatalogPage => ({ items, total: items.length, page: 1, page_size: 24, ...patch })

const node = (id: string, position = { x: 0, y: 0 }): CanvasNode => ({
  // 已有节点带着"面板早就补好的"模型：线上真实状态。若它没有合法模型，
  // 发布新目录会被判成"会改写旧节点"而拒绝加入（那是另一个用例专门测的）。
  id, type: 'image', position, data: { kind: 'image', title: id, status: 'idle', modelId: 'img-default' },
})

function seed(nodes: CanvasNode[] = [node('old', { x: 0, y: 0 })]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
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
    models: [],
    modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project' })
}

let onClose: ReturnType<typeof vi.fn>

function mount() {
  return render(<MediaLibraryDialog onClose={onClose} />)
}

/** 卡片的就地预览现在收在「⋯」菜单里：先开菜单再点菜单项 */
async function openPreview(id: string) {
  await act(async () => { fireEvent.click(button(`ml-more-${id}`)) })
  await act(async () => { fireEvent.click(button(`ml-preview-${id}`)) })
}

const nodesNow = () => useCanvasStore.getState().nodes
const button = (testId: string) => screen.getByTestId(testId)

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  identity = { server: 'http://test:8000', userId: 'user-a' }
  onClose = vi.fn()
  seed()

  vi.mocked(fetchAssetBlob).mockReset().mockImplementation(async (id: string) => `blob:${id}`)
  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => (
    ids.map((id) => ({ id, kind: 'image' }))
  ))
  vi.mocked(uploadImage).mockReset()
  vi.mocked(uploadAudio).mockReset()
  vi.mocked(uploadVideo).mockReset()
  vi.mocked(batchDeleteAssets).mockReset()
  vi.mocked(batchTagAssets).mockReset()
  vi.mocked(renameAsset).mockReset()
  vi.mocked(fetchLibraryCatalog).mockReset().mockResolvedValue(page([item('a1'), item('a2')]))
  // 插入前会取一次模型目录（新节点预填默认模型/音色用）：默认给一份"同类型各一条"的目录
  const catalog = [
    { id: 'img-default', provider: 'mock', display_name: '图片', kind: 'image', credit_rate: 1, supports_reference: true },
    { id: 'aud-default', provider: 'mock', display_name: '音频', kind: 'audio', credit_rate: 1, supports_reference: false, voices: [{ id: 'v1', label: '清亮' }] },
    { id: 'vid-default', provider: 'mock', display_name: '视频', kind: 'video', credit_rate: 1, supports_reference: false },
  ]
  vi.mocked(listModels).mockReset().mockResolvedValue(catalog)
  // 画布上的已有节点就是在这份目录下补好的默认值：store 里也放着同一份
  useCanvasStore.setState({ models: catalog, modelsLoaded: true })
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('素材中心：列表与筛选', () => {
  it('默认不带类型与搜索词，只请求第 1 页', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    const query = vi.mocked(fetchLibraryCatalog).mock.calls[0][0]
    expect(query).toMatchObject({ page: 1, page_size: 24 })
    expect(query?.kind).toBeUndefined()
    expect(query?.q).toBeUndefined()
    expect(screen.getByTestId('ml-name-a1').textContent).toBe('a1.png')
  })

  it('切换类型会带 kind 并回到第 1 页', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([item('a1')], { total: 50 }))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-next')) })
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.at(-1)?.[0]?.page).toBe(2))

    await act(async () => { fireEvent.click(button('ml-kind-video')) })
    const last = vi.mocked(fetchLibraryCatalog).mock.calls.at(-1)?.[0]
    expect(last?.kind).toBe('video')
    expect(last?.page).toBe(1)
  })

  it('按文件名搜索：只把搜索词交给服务端，不过滤成本地模糊匹配', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => {
      fireEvent.change(screen.getByTestId('ml-search'), { target: { value: ' 封面 ' } })
      fireEvent.click(button('ml-search-submit'))
    })
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.at(-1)?.[0]?.q).toBe('封面'))
  })

  it('列表失败可重试，失败与空列表不混为一谈', async () => {
    vi.mocked(fetchLibraryCatalog)
      .mockRejectedValueOnce(new Error('服务器打盹'))
      .mockResolvedValueOnce(page([item('a1')]))
    mount()
    await waitFor(() => expect(button('ml-list-error')).toBeTruthy())
    expect(screen.queryByTestId('ml-empty')).toBeNull()

    await act(async () => { fireEvent.click(button('ml-list-retry')) })
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
  })

  it('空列表给明确空态，不是错误态，并提供上传素材入口与隐藏空分页条', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([]))
    mount()
    await waitFor(() => expect(button('ml-empty')).toBeTruthy())
    expect(screen.queryByTestId('ml-list-error')).toBeNull()
    expect(button('ml-empty-upload')).toBeTruthy()
    expect(screen.queryByTestId('ml-empty-clear-filters')).toBeNull()
    expect(screen.queryByTestId('ml-page-text')).toBeNull()
  })

  it('筛选后为空时提供清空筛选并重置条件重新拉列表', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([]))
    mount()
    await waitFor(() => expect(button('ml-empty')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-kind-video')) })
    await waitFor(() => expect(button('ml-empty-clear-filters')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-empty-clear-filters')) })
    await waitFor(() => {
      const last = vi.mocked(fetchLibraryCatalog).mock.calls.at(-1)?.[0]
      expect(last?.kind).toBeUndefined()
      expect(last?.q).toBeUndefined()
    })
  })
})

describe('素材中心：按需预览', () => {
  it('图片默认加载真实缩略图，不等待点击', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    const first = await screen.findByTestId('ml-thumb-img-a1') as HTMLImageElement
    const second = await screen.findByTestId('ml-thumb-img-a2') as HTMLImageElement
    expect(first.getAttribute('src')).toBe('blob:a1')
    expect(second.getAttribute('src')).toBe('blob:a2')
    expect(fetchAssetBlob).toHaveBeenCalledTimes(2)
    expect(vi.mocked(fetchAssetBlob).mock.calls.map(([id]) => id).sort()).toEqual(['a1', 'a2'])
  })

  it('图片缩略图加载失败时回退类型图标，预览按钮仍可使用', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([item('a1')]))
    let rejectBlob: ((reason?: unknown) => void) | undefined
    vi.mocked(fetchAssetBlob).mockReturnValue(new Promise<string>((_, reject) => { rejectBlob = reject }))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await waitFor(() => expect(fetchAssetBlob).toHaveBeenCalledWith('a1'))

    await act(async () => {
      rejectBlob?.(new Error('boom'))
      await Promise.resolve()
    })

    expect(screen.queryByTestId('ml-thumb-img-a1')).toBeNull()
    // 缩略图整块是"放大预览"入口，失败回退类型图标但仍然可点
    const open = button('ml-lightbox-open-a1') as HTMLButtonElement
    expect(open.querySelector('svg')).not.toBeNull()
    expect(open.disabled).toBe(false)
    // 就地预览这条旧能力还在，只是收进了「⋯」菜单
    await act(async () => { fireEvent.click(button('ml-more-a1')) })
    expect(button('ml-preview-a1')).toBeTruthy()
  })

  it('图片展开与收起复用缩略图 URL，不重复请求', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([item('a1')]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    const thumbnail = await screen.findByTestId('ml-thumb-img-a1') as HTMLImageElement
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)

    await openPreview('a1')
    const expanded = await screen.findByTestId('ml-preview-img-a1') as HTMLImageElement
    expect(expanded.getAttribute('src')).toBe(thumbnail.getAttribute('src'))
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)

    await act(async () => { fireEvent.click(button('ml-collapse-a1')) })
    await waitFor(() => expect(button('ml-thumb-img-a1')).toBeTruthy())
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
  })

  it('视频/音频不点预览就一个字节都不拉；点哪一项才拉哪一项', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('v1', { kind: 'video', mime: 'video/mp4', label: '片段.mp4' }),
      item('m1', { kind: 'audio', mime: 'audio/mpeg', label: '旁白.mp3' }),
    ]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    expect(fetchAssetBlob).not.toHaveBeenCalled()

    await openPreview('v1')
    await waitFor(() => expect(button('ml-preview-video-v1')).toBeTruthy())
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
    expect(fetchAssetBlob).toHaveBeenCalledWith('v1')
  })

  it('视频/音频用原生控件，且同一时刻只预览一项', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('v1', { kind: 'video', mime: 'video/mp4', label: '片段.mp4' }),
      item('m1', { kind: 'audio', mime: 'audio/mpeg', label: '旁白.mp3' }),
    ]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    expect(fetchAssetBlob).not.toHaveBeenCalled()

    await openPreview('v1')
    const video = await screen.findByTestId('ml-preview-video-v1') as HTMLVideoElement
    expect(video.tagName).toBe('VIDEO')
    expect(video.hasAttribute('controls')).toBe(true)
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)

    await openPreview('m1')
    const audio = await screen.findByTestId('ml-preview-audio-m1') as HTMLAudioElement
    expect(audio.tagName).toBe('AUDIO')
    expect(audio.hasAttribute('controls')).toBe(true)
    expect(fetchAssetBlob).toHaveBeenCalledTimes(2)
    expect(fetchAssetBlob).toHaveBeenLastCalledWith('m1')
    expect(screen.queryByTestId('ml-preview-video-v1')).toBeNull()
  })

  it('换一项时释放上一项的 URL，同一时刻只留一个预览', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('v1', { kind: 'video', mime: 'video/mp4', label: '片段.mp4' }),
      item('m1', { kind: 'audio', mime: 'audio/mpeg', label: '旁白.mp3' }),
    ]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await openPreview('v1')
    await waitFor(() => expect(button('ml-preview-video-v1')).toBeTruthy())

    await openPreview('m1')
    await waitFor(() => expect(button('ml-preview-audio-m1')).toBeTruthy())
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:v1')
    expect(screen.queryByTestId('ml-preview-video-v1')).toBeNull()
  })

  it('关窗时释放预览 URL', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('v1', { kind: 'video', mime: 'video/mp4', label: '片段.mp4' }),
    ]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await openPreview('v1')
    await waitFor(() => expect(button('ml-preview-video-v1')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-close')) })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:v1')
    expect(onClose).toHaveBeenCalled()
  })
})

describe('素材中心：勾选与上限', () => {
  it('勾选跨页保留，已选数与顺序跟着走', async () => {
    // 两页：第 1 页 24 项（这里只造 2 项真实数据）、第 2 页 1 项
    vi.mocked(fetchLibraryCatalog).mockImplementation(async (query) => (
      query?.page === 2
        ? page([item('a3')], { total: 30, page: 2 })
        : page([item('a1'), item('a2')], { total: 30, page: 1 })
    ))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-next')) })
    await waitFor(() => expect(screen.getByTestId('ml-name-a3')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a3')) })

    expect(button('ml-selected-count').textContent).toBe('2 / 12')
    const names = within(button('ml-selection-list')).getAllByTitle(/\.png$/)
    expect(names.map((el) => el.textContent)).toEqual(['a1.png', 'a3.png'])
  })

  it('最多 12 项：第 13 项被拒绝并明确提示，已有选择不丢', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page(
      Array.from({ length: 13 }, (_, index) => item(`a${index + 1}`)),
    ))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    for (let index = 1; index <= 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => { fireEvent.click(button(`ml-pick-a${index}`)) })
    }
    expect(button('ml-selected-count').textContent).toBe('12 / 12')

    await act(async () => { fireEvent.click(button('ml-pick-a13')) })
    expect(button('ml-selected-count').textContent).toBe('12 / 12')
    expect(button('ml-error').textContent).toContain('12')
    expect(screen.queryByTestId('ml-selected-a13')).toBeNull()
  })

  it('移除单项与清空只改选择，不动画布', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-pick-a2')) })

    await act(async () => { fireEvent.click(button('ml-selected-remove-a1')) })
    expect(button('ml-selected-count').textContent).toBe('1 / 12')
    await act(async () => { fireEvent.click(button('ml-clear')) })
    // 没有选中项时整条「已选」栏收起（不留空栏占宽）
    expect(screen.queryByTestId('ml-selection-panel')).toBeNull()
    expect(nodesNow()).toHaveLength(1)
  })
})

describe('素材中心：加入画布', () => {
  it('一次加入选中的 2 项：校验同 id/kind 后原子插入，一次撤销整批移除', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-pick-a2')) })

    await act(async () => { fireEvent.click(button('ml-insert')) })
    await waitFor(() => expect(nodesNow()).toHaveLength(3))

    expect(validateAssets).toHaveBeenCalledWith(['a1', 'a2'])
    const added = nodesNow().slice(1)
    expect(added.map((n) => n.data.assetId)).toEqual(['a1', 'a2'])
    expect(added.every((n) => n.data.status === 'idle')).toBe(true)
    expect(added.every((n) => n.type === 'image')).toBe(true)
    // 落点在旧图右侧 80px 之后
    expect(added[0].position.x).toBeGreaterThan(0 + 350 + 80 - 1)
    // 选择被清空，「已选」栏整条收起，成功提示可见
    expect(screen.queryByTestId('ml-selection-panel')).toBeNull()
    expect(button('ml-notice').textContent).toContain('2')

    act(() => { useCanvasStore.getState().undo() })
    expect(nodesNow()).toHaveLength(1)
    act(() => { useCanvasStore.getState().redo() })
    expect(nodesNow()).toHaveLength(3)
  })

  it('加入画布时预填默认模型与音色（音频取首个音色），不留待面板补默认值', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('i1'),
      item('a1', { kind: 'audio', mime: 'audio/mpeg', label: '旁白.mp3' }),
    ]))
    vi.mocked(validateAssets).mockResolvedValue([
      { id: 'i1', kind: 'image' },
      { id: 'a1', kind: 'audio' },
    ])
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-i1')) })
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })
    await waitFor(() => expect(nodesNow()).toHaveLength(3))

    const [image, audio] = nodesNow().slice(1)
    expect(validateAssets).toHaveBeenCalledWith(['i1', 'a1'])
    expect(listModels).toHaveBeenCalled()
    expect(image.data.modelId).toBe('img-default')
    expect(image.data.voice).toBeUndefined()
    expect(audio.data.modelId).toBe('aud-default')
    expect(audio.data.voice).toBe('v1')
  })

  it('新目录会改掉已有节点的模型时整批拒绝，并提示先刷新画布', async () => {
    // 画布上已有一个节点用着即将下架的模型；store 里还是能用的旧目录
    const legacy = [
      { id: 'img-legacy', provider: 'mock', display_name: '旧图片', kind: 'image', credit_rate: 1, supports_reference: true },
    ]
    useCanvasStore.setState({
      nodes: [{ id: 'old', type: 'image', position: { x: 0, y: 0 }, data: { kind: 'image', title: '旧节点', status: 'idle', modelId: 'img-legacy' } }],
      models: legacy,
      modelsLoaded: true,
    })
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })

    await waitFor(() => expect(button('ml-error')).toBeTruthy())
    expect(button('ml-error').textContent).toContain('刷新')
    // 旧节点一个字段都没动，画布也没多出节点
    expect(nodesNow()).toHaveLength(1)
    expect(nodesNow()[0].data.modelId).toBe('img-legacy')
    // 勾选还留着，用户刷新后可以直接重试
    expect(button('ml-selected-count').textContent).toBe('1 / 12')
  })

  it('模型目录取不到时不插入，并说明原因（不猜模型）', async () => {
    vi.mocked(listModels).mockRejectedValue(new Error('目录服务打盹'))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })

    await waitFor(() => expect(button('ml-error')).toBeTruthy())
    expect(button('ml-error').textContent).toContain('模型目录')
    expect(nodesNow()).toHaveLength(1)
  })

  it('校验结果缺一项时整批零写，并说明原因', async () => {
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'a1', kind: 'image' }])
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-pick-a2')) })

    await act(async () => { fireEvent.click(button('ml-insert')) })
    await waitFor(() => expect(button('ml-error')).toBeTruthy())
    // 具体说明"哪一个不行"：不能只说"失败"，也不能悄悄按 1 项插进去
    expect(button('ml-error').textContent).toContain('已不在你的素材库')
    expect(nodesNow()).toHaveLength(1)
    expect(button('ml-selected-count').textContent).toBe('2 / 12')
  })

  it('类型被改动（同 id 不同 kind）同样整批零写', async () => {
    vi.mocked(validateAssets).mockResolvedValue([
      { id: 'a1', kind: 'image' },
      { id: 'a2', kind: 'audio' },
    ])
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-pick-a2')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })

    await waitFor(() => expect(button('ml-error')).toBeTruthy())
    expect(button('ml-error').textContent).toContain('已不在你的素材库')
    expect(nodesNow()).toHaveLength(1)
  })

  it('校验期间切了画布：零写入，窗口关闭，不弹迟到成功', async () => {
    let release: ((value: { id: string; kind: string }[]) => void) | undefined
    vi.mocked(validateAssets).mockReturnValue(new Promise((resolve) => { release = resolve }))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })

    // 请求在飞时导航到别的画布
    await act(async () => {
      useCanvasStore.setState({ canvasId: 'canvas-2' })
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await waitFor(() => expect(onClose).toHaveBeenCalled())

    await act(async () => {
      release?.([{ id: 'a1', kind: 'image' }])
      await Promise.resolve()
    })
    expect(nodesNow()).toHaveLength(1)
  })
})

describe('素材中心：上传', () => {
  it('上传成功只进素材库并刷新列表，不自动建节点', async () => {
    vi.mocked(uploadImage).mockResolvedValue({
      asset_id: 'new-1', kind: 'image', mime: 'image/png', bytes: 12, filename: '新封面.png',
    })
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    const calls = vi.mocked(fetchLibraryCatalog).mock.calls.length

    const file = new File([new Uint8Array([1, 2, 3])], '新封面.png', { type: 'image/png' })
    await act(async () => {
      fireEvent.change(button('ml-file'), { target: { files: [file] } })
    })

    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(button('ml-notice').textContent).toContain('新封面.png'))
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.length).toBeGreaterThan(calls))
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(uploadVideo).not.toHaveBeenCalled()
    // 上传只入素材库：画布一个节点都不加
    expect(nodesNow()).toHaveLength(1)
  })

  it('不认识的格式当场拒绝，不发上传请求', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    const file = new File([new Uint8Array([1])], '动图.gif', { type: 'image/gif' })
    await act(async () => {
      fireEvent.change(button('ml-file'), { target: { files: [file] } })
    })
    expect(button('ml-error')).toBeTruthy()
    expect(uploadImage).not.toHaveBeenCalled()
  })
})

describe('素材中心：焦点与关闭', () => {
  it('初始焦点在窗口内；Shift+Tab 从面板绕到最后一个可聚焦控件', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    const panel = button('media-library')
    await waitFor(() => expect(document.activeElement).toBe(panel))

    fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true })
    const focusables = panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])',
    )
    expect(document.activeElement).toBe(focusables[focusables.length - 1])
  })

  it('原生媒体控件也在焦点环里（Tab 不会跳出去）', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([
      item('v1', { kind: 'video', mime: 'video/mp4', label: '片段.mp4' }),
    ]))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await openPreview('v1')
    await waitFor(() => expect(button('ml-preview-video-v1')).toBeTruthy())

    const panel = button('media-library')
    const ring = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])',
    ))
    expect(ring).toContain(screen.getByTestId('ml-preview-video-v1'))

    // 从面板 Shift+Tab 绕到环上最后一个控件，仍然留在窗口里
    fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true })
    expect(panel.contains(document.activeElement)).toBe(true)
  })

  it('Esc 关闭窗口', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.keyDown(button('media-library'), { key: 'Escape' }) })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('素材中心：父组件重渲染不作废合法操作（回归）', () => {
  it('父组件换了新的 onClose 引用、自动保存又让 store 变脏：正在飞的校验照常完成', async () => {
    let release: ((value: { id: string; kind: string }[]) => void) | undefined
    vi.mocked(validateAssets).mockReturnValue(new Promise((resolve) => { release = resolve }))

    const { rerender } = render(<MediaLibraryDialog onClose={() => onClose()} />)
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })
    await waitFor(() => expect(button('ml-insert').textContent).toContain('正在加入'))

    // 父组件因为自动保存/草稿状态轮询重渲染：传入全新的内联 onClose，同时 store 变脏
    await act(async () => {
      rerender(<MediaLibraryDialog onClose={() => onClose()} />)
      useCanvasStore.setState({ dirty: true, saveStatus: 'dirty', draftStatus: 'written' })
      await Promise.resolve()
    })
    expect(button('ml-insert').textContent).toContain('正在加入')

    // 校验回来之后必须照常落图，并且解冻（不能永久卡在"正在加入…"）
    await act(async () => {
      release?.([{ id: 'a1', kind: 'image' }])
      await Promise.resolve()
    })

    await waitFor(() => expect(nodesNow()).toHaveLength(2))
    expect(nodesNow()[1].data.assetId).toBe('a1')
    // 选择被消费掉 → 「已选」栏整条收起（也会顺带解冻，不再卡在"正在加入…"）
    await waitFor(() => expect(screen.queryByTestId('ml-selection-panel')).toBeNull())
    await act(async () => { fireEvent.click(button('ml-pick-a2')) })
    await waitFor(() => expect(button('ml-insert').textContent).not.toContain('正在加入'))
  })

  it('同一张图被重新装载（loadFromServer、世代变化）：旧窗口关闭且零写入', async () => {
    let release: ((value: { id: string; kind: string }[]) => void) | undefined
    vi.mocked(validateAssets).mockReturnValue(new Promise((resolve) => { release = resolve }))

    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })
    await waitFor(() => expect(button('ml-insert').textContent).toContain('正在加入'))

    // 同 id 重新装载（顶栏刷新 / 任务定位）：画布 id 没变，但世代变了
    await act(async () => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1',
        name: '画布 1',
        version: 5,
        viewport: { x: 0, y: 0, zoom: 1 },
        nodes: [{ id: 'srv', kind: 'text', title: '服务器节点', x: 0, y: 0, status: 'idle', params: {} }],
        edges: [],
        groups: [],
      } as never)
      await Promise.resolve()
    })
    await waitFor(() => expect(onClose).toHaveBeenCalled())

    await act(async () => {
      release?.([{ id: 'a1', kind: 'image' }])
      await Promise.resolve()
    })
    // 一个节点都不许加进这张（已经被重新装载的）图
    expect(nodesNow().map((n) => n.id)).toEqual(['srv'])
  })

  it('点了关闭之后校验才回来：零写入，也不弹迟到成功', async () => {
    let release: ((value: { id: string; kind: string }[]) => void) | undefined
    vi.mocked(validateAssets).mockReturnValue(new Promise((resolve) => { release = resolve }))

    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button('ml-pick-a1')) })
    await act(async () => { fireEvent.click(button('ml-insert')) })
    await act(async () => { fireEvent.click(button('ml-close')) })
    expect(onClose).toHaveBeenCalled()

    await act(async () => {
      release?.([{ id: 'a1', kind: 'image' }])
      await Promise.resolve()
    })
    expect(nodesNow()).toHaveLength(1)
    expect(screen.queryByTestId('media-library')).toBeNull()
    expect(useCanvasStore.getState().connectionNotice).not.toContain('已加入')
  })
})

describe('素材中心：筛选/翻页收起预览（回归）', () => {
  const video = (id: string) => item(id, { kind: 'video', mime: 'video/mp4', label: `${id}.mp4` })
  const twoPages = async (query?: { page?: number }) => (
    query?.page === 2
      ? page([video('a3')], { total: 30, page: 2 })
      : page([video('a1'), video('a2')], { total: 30, page: 1 })
  )

  it('翻页时收起预览：迟到的字节被释放，也不在新页显示', async () => {
    vi.mocked(fetchLibraryCatalog).mockImplementation(twoPages)
    let releaseBlob: ((url: string) => void) | undefined
    vi.mocked(fetchAssetBlob).mockReturnValue(new Promise<string>((resolve) => { releaseBlob = resolve }))

    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    await openPreview('a1')
    await waitFor(() => expect(button('ml-preview-loading-a1')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-next')) })
    await waitFor(() => expect(screen.getByTestId('ml-name-a3')).toBeTruthy())
    expect(screen.queryByTestId('ml-preview-loading-a1')).toBeNull()

    // 迟到的响应：必须立刻释放，绝不落到新页/旧卡片上
    await act(async () => {
      releaseBlob?.('blob:late-a1')
      await Promise.resolve()
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:late-a1')
    expect(screen.queryByTestId('ml-preview-video-a1')).toBeNull()
  })

  it('换类型/清空搜索/刷新都会收起预览，不会"切回来又复活"', async () => {
    vi.mocked(fetchLibraryCatalog).mockResolvedValue(page([video('a1'), video('a2')]))
    vi.mocked(fetchAssetBlob).mockImplementation(async (id: string) => `blob:${id}`)
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await openPreview('a1')
    await waitFor(() => expect(button('ml-preview-video-a1')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-kind-video')) })
    await waitFor(() => expect(screen.queryByTestId('ml-preview-video-a1')).toBeNull())
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a1')

    // 切回"全部"：旧预览不该自己回来
    await act(async () => { fireEvent.click(button('ml-kind-all')) })
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    expect(screen.queryByTestId('ml-preview-video-a1')).toBeNull()

    // 刷新（重试入口走同一条路径）也只重拉列表，不复活预览
    await openPreview('a2')
    await waitFor(() => expect(button('ml-preview-video-a2')).toBeTruthy())
    await act(async () => { fireEvent.change(screen.getByTestId('ml-search'), { target: { value: 'a2' } }) })
    await act(async () => { fireEvent.click(button('ml-search-submit')) })
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.at(-1)?.[0]?.q).toBe('a2'))
    expect(screen.queryByTestId('ml-preview-video-a2')).toBeNull()
  })
})

describe('素材中心：重命名与批量管理（R84）', () => {
  it('重命名：在共享表单改显示名后刷新列表', async () => {
    vi.stubGlobal('prompt', vi.fn(() => null))
    vi.mocked(renameAsset).mockResolvedValue({ id: 'a1', label: '新封面.png' })
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-more-a1')) })
    await act(async () => { fireEvent.click(button('ml-rename-a1')) })
    fireEvent.change(screen.getByRole('textbox', { name: '素材名' }), { target: { value: ' 新封面.png ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(vi.mocked(renameAsset)).toHaveBeenCalledWith('a1', '新封面.png'))
    // 重命名保存成功后重新拉列表
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.length).toBeGreaterThan(1))
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('进入管理模式后勾选框变成批量勾选，退出恢复加入画布侧栏', async () => {
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())
    expect(screen.queryByTestId('ml-selection-panel')).toBeNull()

    await act(async () => { fireEvent.click(button('ml-manage-toggle')) })
    await waitFor(() => expect(screen.getByTestId('ml-manage-empty')).toBeTruthy())

    // 勾选 a1：批量计数 +1，卡片的勾选框换成 ml-manage-*
    await act(async () => { fireEvent.click(button('ml-manage-a1')) })
    await waitFor(() => expect(screen.getByTestId('ml-manage-count').textContent).toBe('1 / 100'))

    await act(async () => { fireEvent.click(button('ml-manage-toggle')) })
    await waitFor(() => expect(screen.queryByTestId('ml-selection-panel')).toBeNull())
  })

  it('批量删除：把勾选的 id 一次性交给服务端并刷新', async () => {
    vi.mocked(batchDeleteAssets).mockResolvedValue({ deleted: 1, skipped: 0, blocked: [] })
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-manage-toggle')) })
    await act(async () => { fireEvent.click(button('ml-manage-a1')) })
    await act(async () => { fireEvent.click(button('ml-manage-delete')) })

    await waitFor(() => expect(vi.mocked(batchDeleteAssets)).toHaveBeenCalledWith(['a1']))
    await waitFor(() => expect(vi.mocked(fetchLibraryCatalog).mock.calls.length).toBeGreaterThan(1))
  })

  it('批量打标签：共享表单中的逗号输入整体替换到选中素材', async () => {
    vi.stubGlobal('prompt', vi.fn(() => null))
    vi.mocked(batchTagAssets).mockResolvedValue({ updated: 1, skipped: 0 })
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-manage-toggle')) })
    await act(async () => { fireEvent.click(button('ml-manage-a1')) })
    await act(async () => { fireEvent.click(button('ml-manage-tag')) })
    fireEvent.change(screen.getByRole('textbox', { name: '素材标签' }), { target: { value: '风景, 人像' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(vi.mocked(batchTagAssets)).toHaveBeenCalledWith(['a1'], ['风景', '人像']))
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('批量打标签失败：保留输入并在原表单显示真实错误', async () => {
    vi.stubGlobal('prompt', vi.fn(() => null))
    vi.stubGlobal('alert', vi.fn())
    vi.mocked(batchTagAssets).mockRejectedValue(new Error('批量标签最多 10 个'))
    mount()
    await waitFor(() => expect(button('ml-grid')).toBeTruthy())

    await act(async () => { fireEvent.click(button('ml-manage-toggle')) })
    await act(async () => { fireEvent.click(button('ml-manage-a1')) })
    await act(async () => { fireEvent.click(button('ml-manage-tag')) })
    const input = screen.getByRole('textbox', { name: '素材标签' })
    fireEvent.change(input, { target: { value: '准备重试的批量标签' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('批量标签最多 10 个'))
    expect(input).toHaveValue('准备重试的批量标签')
    expect(screen.getByRole('dialog', { name: '批量打标签' })).toBeInTheDocument()
    expect(window.prompt).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })
})
