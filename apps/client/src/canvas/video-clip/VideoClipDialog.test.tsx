import { StrictMode } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  clipVideoAsset,
  fetchAssetBlobData,
  fetchLibraryCatalog,
  listModels,
  NetworkError,
  planClip,
  validateAssets,
  type ClipSegment,
  type LibraryItem,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { openFilmBatch } from '@/studios/session'

import { MAX_CLIP_SECONDS } from './clipVideo'
import { VideoClipDialog } from './VideoClipDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlobData: vi.fn(),
  planClip: vi.fn(),
  clipVideoAsset: vi.fn(),
  validateAssets: vi.fn(),
  listModels: vi.fn(),
  fetchLibraryCatalog: vi.fn(),
}))

vi.mock('@/canvas/waveform/waveform', () => ({
  extractWaveformFromBlob: vi.fn(async () => []),
}))

vi.mock('@/studios/session', async (original) => ({
  ...await original<typeof import('@/studios/session')>(),
  openFilmBatch: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const SRT = '1\n00:00:01,250 --> 00:00:03,500\n第一句字幕\n'
const VIDEO_MODEL: ModelDto = {
  id: 'video-model',
  provider: 'mock',
  display_name: '视频',
  kind: 'video',
  credit_rate: 0,
  supports_reference: false,
}
const sourceNode: CanvasNode = {
  id: 'source-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '源视频', status: 'succeeded', assetId: 'asset-source' },
}
const srtSegments: ClipSegment[] = [
  {
    start: 1.25,
    end: 3.5,
    note: '开场',
    start_ms: 1250,
    end_ms: 3500,
    reason: '先建立人物关系',
    cues: [{ cueId: 'cue-1', startMs: 1250, endMs: 3500, text: '第一句字幕' }],
  },
  {
    start: 8,
    end: 10.25,
    note: '转折',
    start_ms: 8000,
    end_ms: 10250,
    reason: '保留冲突',
    cues: [{ cueId: 'cue-8', startMs: 8000, endMs: 10250, text: '转折字幕' }],
  },
]

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [sourceNode],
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
    models: [VIDEO_MODEL],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_server', 'http://test:8000')
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:source-video' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob(['video'], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'video.mp4',
  })
  vi.mocked(planClip).mockReset().mockResolvedValue({ segments: srtSegments })
  vi.mocked(clipVideoAsset).mockReset()
  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })))
  vi.mocked(listModels).mockReset().mockResolvedValue([VIDEO_MODEL])
  vi.mocked(openFilmBatch).mockReset().mockReturnValue(true)
  vi.mocked(fetchLibraryCatalog).mockReset()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

async function openDialog() {
  const onClose = vi.fn()
  const { unmount } = render(<VideoClipDialog nodeId="source-node" onClose={onClose} />)
  const video = await screen.findByTestId('video-clip-preview')
  Object.defineProperty(video, 'duration', { configurable: true, value: 12 })
  fireEvent.loadedMetadata(video)
  fireEvent.change(screen.getByLabelText('剪辑描述'), { target: { value: '按字幕粗剪' } })
  return { onClose, unmount }
}

function srtFile(name = 'story.srt') {
  const file = new File([SRT], name, { type: 'application/x-subrip' })
  Object.defineProperty(file, 'text', { configurable: true, value: vi.fn(async () => SRT) })
  return file
}

async function selectSrt() {
  const file = srtFile()
  fireEvent.change(screen.getByTestId('video-clip-srt'), { target: { files: [file] } })
  await screen.findByTestId('video-clip-srt-name')
  return file
}

async function generateSrtPlan() {
  await selectSrt()
  fireEvent.click(screen.getByTestId('video-clip-plan'))
  await screen.findAllByTestId('srt-rough-cut-item')
}

describe('SRT 文件与生成闸门', () => {
  it('显式选择 .srt 只读文本；点击生成才 planClip，并展示真实时间、cue 和 reason', async () => {
    await openDialog()
    const file = await selectSrt()

    expect(file.text).toHaveBeenCalledTimes(1)
    expect(planClip).not.toHaveBeenCalled()
    expect(clipVideoAsset).not.toHaveBeenCalled()
    expect(openFilmBatch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('video-clip-plan'))

    expect(await screen.findByText('先建立人物关系')).toBeInTheDocument()
    expect(planClip).toHaveBeenCalledWith('按字幕粗剪', 12, SRT)
    expect(screen.getByText('0:01.250–0:03.500')).toBeInTheDocument()
    expect(screen.getByText('第一句字幕')).toBeInTheDocument()
    expect(screen.getByText('保留冲突')).toBeInTheDocument()
    expect(screen.getByText(/FFmpeg -c copy/)).toHaveTextContent('关键帧')
    expect(screen.getByText(/不烧录字幕/)).toHaveTextContent('不代表理解视觉内容')
    expect(screen.getByTestId('video-clip-srt-film')).toBeDisabled()
    expect(screen.getByText(/尚未采用/)).toBeInTheDocument()
    expect(clipVideoAsset).not.toHaveBeenCalled()
    expect(openFilmBatch).not.toHaveBeenCalled()
  })

  it('非 .srt 文件不读取也不调用 AI', async () => {
    await openDialog()
    const file = srtFile('story.txt')

    fireEvent.change(screen.getByTestId('video-clip-srt'), { target: { files: [file] } })

    expect(await screen.findByRole('alert')).toHaveTextContent('请选择 .srt 文件')
    expect(file.text).not.toHaveBeenCalled()
    expect(planClip).not.toHaveBeenCalled()
  })
})

describe('SRT 确认顺序、独立落库与二次显式送入', () => {
  it('移动后按新顺序逐段创建新节点；批量采用不自动开 FilmCraft，再点击才按同顺序 openFilmBatch', async () => {
    const { onClose } = await openDialog()
    await generateSrtPlan()
    vi.mocked(clipVideoAsset)
      .mockResolvedValueOnce({ asset_id: 'asset-new-1', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '1.mp4' })
      .mockResolvedValueOnce({ asset_id: 'asset-new-2', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '2.mp4' })

    fireEvent.click(screen.getByRole('button', { name: '上移第 2 段' }))
    fireEvent.click(screen.getByTestId('video-clip-srt-adopt'))

    await waitFor(() => expect(clipVideoAsset).toHaveBeenCalledTimes(2))
    expect(vi.mocked(clipVideoAsset).mock.calls.map((call) => call.slice(1))).toEqual([[8, 10.25], [1.25, 3.5]])
    await screen.findByText(/已保存 2 段为独立新素材和节点/)
    expect(openFilmBatch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
    expect(useCanvasStore.getState().nodes[0]?.data.assetId).toBe('asset-source')
    expect(useCanvasStore.getState().nodes.slice(1).map((node) => node.data.assetId)).toEqual(['asset-new-1', 'asset-new-2'])
    expect(screen.getByTestId('video-clip-srt-film')).toBeEnabled()

    fireEvent.click(screen.getByTestId('video-clip-srt-film'))

    await waitFor(() => expect(openFilmBatch).toHaveBeenCalledTimes(1))
    const [seeds, options] = vi.mocked(openFilmBatch).mock.calls[0]!
    expect(seeds.map((seed) => seed.sourceAssetId)).toEqual(['asset-new-1', 'asset-new-2'])
    expect(options).toMatchObject({ token: 'token-a' })
    expect(options).not.toHaveProperty('captions')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('单段 rejected 显示原因、继续后续段且 FilmCraft 保持禁用；删除失败段后才解除', async () => {
    await openDialog()
    await generateSrtPlan()
    // 服务端**明确拒绝**是一个带业务 code 的 ApiError（网络错误属于"结果未知"，见下方的用例）
    vi.mocked(clipVideoAsset)
      .mockRejectedValueOnce(new ApiError('clip_failed', '第一段剪辑被拒绝', 400))
      .mockResolvedValueOnce({ asset_id: 'asset-new-2', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '2.mp4' })

    fireEvent.click(screen.getByTestId('video-clip-srt-adopt'))

    expect(await screen.findByText(/部分完成/)).toHaveTextContent('已保存 1 段')
    expect(screen.getByText('第一段剪辑被拒绝')).toBeInTheDocument()
    expect(clipVideoAsset).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('video-clip-srt-film')).toBeDisabled()
    expect(screen.getByText(/未解决失败/)).toBeInTheDocument()
    expect(openFilmBatch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '删除第 1 段' }))
    expect(screen.getByTestId('video-clip-srt-film')).toBeEnabled()
  })
})

describe('旧 prompt + duration 路径', () => {
  it('不选 SRT 时仍按原两参数规划，并保留单段确认关闭路径', async () => {
    const { onClose } = await openDialog()
    vi.mocked(planClip).mockResolvedValue({ segments: [{ start: 8, end: 10.25, note: '旧路径' }] })
    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-old', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'old.mp4' })

    fireEvent.click(screen.getByTestId('video-clip-plan'))
    fireEvent.click(await screen.findByRole('button', { name: /0:08–0:10 · 旧路径/ }))
    expect(vi.mocked(planClip).mock.calls[0]).toEqual(['按字幕粗剪', 12])

    fireEvent.click(screen.getByTestId('video-clip-confirm'))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(clipVideoAsset).toHaveBeenCalledWith('asset-source', 8, 10.25)
    expect(openFilmBatch).not.toHaveBeenCalled()
  })
})

const adoptButton = () => screen.getByTestId('video-clip-srt-adopt')
const filmButton = () => screen.getByTestId('video-clip-srt-film')
const planButton = () => screen.getByTestId('video-clip-plan')
/** 每次截取请求的完整参数：[源素材 id, 入点, 出点]。 */
const clipCalls = () => vi.mocked(clipVideoAsset).mock.calls.map((call) => [...call as unknown[]])

function foundAsset(id: string, minutesAgo = 0): LibraryItem {
  return {
    id,
    kind: 'video',
    mime: 'video/mp4',
    bytes: 5,
    created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    label: '源视频 · 剪辑',
    tags: [],
    rating: 0,
    rating_count: 0,
  }
}

/** 第一段请求石沉大海，第二段成功；得到一份"第 1 段结果未知"的草稿。 */
async function adoptIntoUnknown() {
  await openDialog()
  await generateSrtPlan()
  vi.mocked(clipVideoAsset).mockRejectedValueOnce(new NetworkError())
  fireEvent.click(adoptButton())
  await screen.findAllByText(/结果未知/)
}

describe('结果未知：停止、阻断与对账', () => {
  it('网络错误不是确定失败：该段标为结果未知并立即停止，采用与 FilmCraft 都禁用', async () => {
    await adoptIntoUnknown()

    // 第二段没有被发送：结果未知时停止后续段
    expect(clipCalls()).toEqual([[ 'asset-source', 1.25, 3.5 ]])
    expect(adoptButton()).toBeDisabled()
    expect(filmButton()).toBeDisabled()
    expect(screen.getByText(/请先对账/)).toBeInTheDocument()
    expect(screen.getByText(/可能已经有这段剪辑/)).toBeInTheDocument()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('结果未知的草稿不许换方案：生成方案禁用，先对账', async () => {
    await adoptIntoUnknown()

    expect(planButton()).toBeDisabled()
    expect(planClip).toHaveBeenCalledTimes(1)
  })

  it('删除 unknown 段后仍阻断采用和换方案', async () => {
    await adoptIntoUnknown()
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 段' }))

    expect(adoptButton()).toBeDisabled()
    expect(planButton()).toBeDisabled()
    expect(filmButton()).toBeDisabled()
    fireEvent.click(adoptButton())
    fireEvent.click(planButton())
    expect(clipVideoAsset).toHaveBeenCalledTimes(1)
    expect(planClip).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/有 1 段结果未知/)).toBeInTheDocument()
  })

  it('删除 unknown 段后移除 SRT 仍被阻断，明确确认没有生成后才可移除', async () => {
    await adoptIntoUnknown()
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 段' }))

    fireEvent.click(screen.getByRole('button', { name: '移除 SRT' }))

    expect(screen.getByTestId('video-clip-srt-name')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('请先对账')
    expect(screen.getByRole('button', { name: '恢复「先建立人物关系」' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '恢复「先建立人物关系」' }))
    vi.mocked(fetchLibraryCatalog).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 48 })
    fireEvent.click(screen.getByRole('button', { name: /对账/ }))
    expect(await screen.findByText(/没有找到疑似/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /确认没有生成/ }))
    fireEvent.click(screen.getByRole('button', { name: '移除 SRT' }))

    expect(screen.queryByTestId('video-clip-srt-name')).toBeNull()
    expect(screen.queryByTestId('srt-rough-cut-item')).toBeNull()
  })

  it('删除 unknown 段后也不能换另一份 SRT 清空未对账草稿', async () => {
    await adoptIntoUnknown()
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 段' }))
    const replacement = srtFile('replacement.srt')

    fireEvent.change(screen.getByTestId('video-clip-srt'), { target: { files: [replacement] } })

    expect(replacement.text).not.toHaveBeenCalled()
    expect(screen.getByTestId('video-clip-srt-name')).toHaveTextContent('story.srt')
    expect(screen.getByRole('alert')).toHaveTextContent('请先对账')
    expect(screen.getByRole('button', { name: '恢复「先建立人物关系」' })).toBeInTheDocument()
  })

  it('对账：素材中心里找到疑似片段，认领后加入画布；其余段可以继续采用', async () => {
    await adoptIntoUnknown()
    vi.mocked(fetchLibraryCatalog).mockResolvedValue({
      items: [foundAsset('asset-found')], total: 1, page: 1, page_size: 48,
    })

    fireEvent.click(screen.getByRole('button', { name: /对账/ }))
    expect(await screen.findByText(/疑似这段剪辑的新素材/)).toBeInTheDocument()
    expect(fetchLibraryCatalog).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video' }))
    expect(clipVideoAsset).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /就是这段，加入画布/ }))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(useCanvasStore.getState().nodes[1]?.data.assetId).toBe('asset-found')
    expect(await screen.findByText(/已保存为新素材和节点/)).toBeInTheDocument()
    // 认领的是素材中心里已有的素材：没有重新截取
    expect(clipVideoAsset).toHaveBeenCalledTimes(1)

    vi.mocked(clipVideoAsset).mockResolvedValueOnce({ asset_id: 'asset-new-2', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '2.mp4' })
    fireEvent.click(adoptButton())
    await screen.findByText(/已保存 2 段为独立新素材和节点/)
    expect(clipCalls().at(-1)).toEqual(['asset-source', 8, 10.25])
    expect(filmButton()).toBeEnabled()
  })

  it('对账：确认没有生成之后，才允许重新采用这一段', async () => {
    await adoptIntoUnknown()
    vi.mocked(fetchLibraryCatalog).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 48 })

    fireEvent.click(screen.getByRole('button', { name: /对账/ }))
    expect(await screen.findByText(/没有找到疑似/)).toBeInTheDocument()
    expect(adoptButton()).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /确认没有生成/ }))
    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-redo', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'redo.mp4' })
    fireEvent.click(adoptButton())

    await waitFor(() => expect(clipCalls()).toHaveLength(3))
    expect(clipCalls()[1]).toEqual(['asset-source', 1.25, 3.5])
  })

  it('对账查询失败时如实提示，不当成"没有找到"', async () => {
    await adoptIntoUnknown()
    vi.mocked(fetchLibraryCatalog).mockRejectedValue(new Error('素材中心读取失败'))

    fireEvent.click(screen.getByRole('button', { name: /对账/ }))

    expect(await screen.findByText(/素材中心读取失败/)).toBeInTheDocument()
    expect(screen.queryByText(/没有找到疑似/)).toBeNull()
    expect(screen.getByRole('button', { name: /对账/ })).toBeInTheDocument()
  })

  it('已进素材中心但未加入画布的段：可以直接加入画布，不必再剪一份', async () => {
    await openDialog()
    await generateSrtPlan()
    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-clip', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'c.mp4' })
    // 第一段的归属校验没把它认成视频：素材已在素材中心，但没有加入画布
    vi.mocked(validateAssets).mockResolvedValueOnce([])
    fireEvent.click(adoptButton())
    expect(await screen.findByText(/已进素材中心，但未加入画布/)).toBeInTheDocument()
    expect(adoptButton()).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /加入画布/ }))

    // 源节点 + 第二段（当时已保存）+ 认领回来的第一段
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(3))
    expect(useCanvasStore.getState().nodes.at(-1)?.data.assetId).toBe('asset-clip')
    // 认领用的是素材中心里已有的那段，没有重新截取
    expect(clipVideoAsset).toHaveBeenCalledTimes(2)
  })
})

describe('重新生成：保留草稿并迁移保存记录', () => {
  it('新方案回来之前旧草稿保持可见；请求失败时旧草稿与保存记录原样保留', async () => {
    await openDialog()
    await generateSrtPlan()
    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-new', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'new.mp4' })
    fireEvent.click(adoptButton())
    await screen.findByText(/已保存 2 段为独立新素材和节点/)

    let fail!: (error: Error) => void
    vi.mocked(planClip).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    fireEvent.click(planButton())
    // AI 还在想：旧方案和它的保存记录都还在
    expect(screen.getAllByTestId('srt-rough-cut-item')).toHaveLength(2)
    expect(screen.getAllByText(/已保存为新素材和节点/)).toHaveLength(2)

    fail(new Error('模型繁忙'))
    expect(await screen.findByRole('alert')).toHaveTextContent('模型繁忙')
    expect(screen.getAllByTestId('srt-rough-cut-item')).toHaveLength(2)
    expect(screen.getAllByText(/已保存为新素材和节点/)).toHaveLength(2)
    expect(clipVideoAsset).toHaveBeenCalledTimes(2)
  })

  it('cue 与区间相同的段继承保存记录：换方案后仍是已保存，不会重复采用', async () => {
    await openDialog()
    await generateSrtPlan()
    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-new', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'new.mp4' })
    fireEvent.click(adoptButton())
    await screen.findByText(/已保存 2 段为独立新素材和节点/)

    // 模型这次把两组的顺序换了、理由也改了措辞
    vi.mocked(planClip).mockResolvedValueOnce({
      segments: [
        { ...srtSegments[1]!, reason: '换个说法' },
        srtSegments[0]!,
      ],
    })
    fireEvent.click(planButton())

    await waitFor(() => expect(screen.getAllByTestId('srt-rough-cut-item')).toHaveLength(2))
    expect(screen.getAllByText(/已保存为新素材和节点/)).toHaveLength(2)
    expect(screen.getByText('换个说法')).toBeInTheDocument()
    expect(adoptButton()).toBeDisabled()
    expect(screen.getByText(/均已保存/)).toBeInTheDocument()
    expect(clipVideoAsset).toHaveBeenCalledTimes(2)
    expect(filmButton()).toBeEnabled()
  })

  it('响应缺少整数毫秒或字幕条目：保留旧草稿并说明，不回退到 AI 猜的秒数', async () => {
    await openDialog()
    await generateSrtPlan()
    const before = screen.getByText('0:01.250–0:03.500').textContent

    vi.mocked(planClip).mockResolvedValueOnce({ segments: [{ start: 1, end: 2, note: '没有毫秒' }] })
    fireEvent.click(planButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('没有采用这份方案')
    expect(screen.getByText('0:01.250–0:03.500')).toHaveTextContent(before!)
    expect(screen.queryByText('没有毫秒')).toBeNull()
  })

  it('移除 SRT 之后，迟到的 AI 响应被忽略', async () => {
    await openDialog()
    await selectSrt()
    let arrive!: (value: { segments: ClipSegment[] }) => void
    vi.mocked(planClip).mockImplementationOnce(() => new Promise((resolve) => { arrive = resolve }))
    fireEvent.click(planButton())

    fireEvent.click(screen.getByRole('button', { name: '移除 SRT' }))
    arrive({ segments: srtSegments })
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByTestId('srt-rough-cut-item')).toBeNull()
    expect(screen.queryByTestId('video-clip-srt-name')).toBeNull()
  })
})

describe('统一互斥与单段上限预检', () => {
  it('批量采用进行中：手动确认与生成方案都禁用；连点两次采用只跑一轮', async () => {
    await openDialog()
    await generateSrtPlan()
    let finishFirst!: (value: { asset_id: string; kind: string; mime: string; bytes: number; filename: string }) => void
    vi.mocked(clipVideoAsset).mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
    const clip = { asset_id: 'asset-new-1', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '1.mp4' }
    vi.mocked(clipVideoAsset).mockResolvedValue(clip)

    fireEvent.click(adoptButton())
    fireEvent.click(adoptButton())

    expect(clipVideoAsset).toHaveBeenCalledTimes(1)
    expect(adoptButton()).toBeDisabled()
    expect(screen.getByTestId('video-clip-confirm')).toBeDisabled()
    expect(planButton()).toBeDisabled()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()

    finishFirst(clip)
    await screen.findByText(/已保存 2 段为独立新素材和节点/)
    expect(clipVideoAsset).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled()
  })

  it('手动剪辑进行中：AI 与批量入口都进不去', async () => {
    const { onClose } = await openDialog()
    let finish!: (value: { asset_id: string; kind: string; mime: string; bytes: number; filename: string }) => void
    vi.mocked(clipVideoAsset).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    fireEvent.click(screen.getByTestId('video-clip-confirm'))

    expect(clipVideoAsset).toHaveBeenCalledTimes(1)
    expect(planButton()).toBeDisabled()
    fireEvent.click(planButton())
    expect(planClip).not.toHaveBeenCalled()

    finish({ asset_id: 'asset-manual', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'm.mp4' })
    // 单段手动剪辑成功后照旧直接关闭弹窗
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('窗口关闭后不再开始新的段', async () => {
    const { unmount } = await openDialog()
    await generateSrtPlan()
    let finishFirst!: (value: { asset_id: string; kind: string; mime: string; bytes: number; filename: string }) => void
    vi.mocked(clipVideoAsset).mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
    fireEvent.click(adoptButton())

    unmount()
    finishFirst({ asset_id: 'asset-in-flight', kind: 'video', mime: 'video/mp4', bytes: 5, filename: '1.mp4' })
    await act(async () => { await Promise.resolve() })

    // 在飞的那一段拦不住：它会正常跑完并落成节点；关窗后轮到的第二段没有发出去
    expect(clipVideoAsset).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(useCanvasStore.getState().nodes.at(-1)?.data.assetId).toBe('asset-in-flight')
  })

  it('超过单段上限的段：采用按钮禁用并点名，不发出任何截取请求', async () => {
    await openDialog()
    await selectSrt()
    vi.mocked(planClip).mockResolvedValueOnce({
      segments: [
        srtSegments[0]!,
        {
          start: 10, end: 10 + MAX_CLIP_SECONDS + 1, note: '太长', start_ms: 10_000,
          end_ms: (10 + MAX_CLIP_SECONDS + 1) * 1000,
          cues: [{ cueId: 'cue-long', startMs: 10_000, endMs: (10 + MAX_CLIP_SECONDS + 1) * 1000, text: '长字幕' }],
        },
      ],
    })
    fireEvent.click(planButton())

    expect(await screen.findByText(/第 2 段长/)).toHaveTextContent(`${MAX_CLIP_SECONDS}`)
    expect(adoptButton()).toBeDisabled()
    expect(clipVideoAsset).not.toHaveBeenCalled()
  })

  it('SRT 文件过大时不读取也不调用 AI', async () => {
    await openDialog()
    const file = srtFile('huge.srt')
    Object.defineProperty(file, 'size', { configurable: true, value: 300_000 })

    fireEvent.change(screen.getByTestId('video-clip-srt'), { target: { files: [file] } })

    expect(await screen.findByRole('alert')).toHaveTextContent('SRT 文件过大')
    expect(file.text).not.toHaveBeenCalled()
    expect(planClip).not.toHaveBeenCalled()
    expect(screen.queryByTestId('video-clip-srt-name')).toBeNull()
  })

  it('界面明示：完整字幕会发送给文本模型', async () => {
    await openDialog()
    await generateSrtPlan()

    expect(screen.getByText(/完整的字幕文本/)).toHaveTextContent('文本模型')
  })
})

describe('StrictMode：开发模式下 effect 会挂载 → 清理 → 再挂载', () => {
  it('模拟卸载不能把窗口当成"已关闭"：方案、采用照常工作', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <VideoClipDialog nodeId="source-node" onClose={onClose} />
      </StrictMode>,
    )
    const video = await screen.findByTestId('video-clip-preview')
    Object.defineProperty(video, 'duration', { configurable: true, value: 12 })
    fireEvent.loadedMetadata(video)
    fireEvent.change(screen.getByLabelText('剪辑描述'), { target: { value: '按字幕粗剪' } })

    await selectSrt()
    fireEvent.click(screen.getByTestId('video-clip-plan'))

    // 回归：卸载清理把 closedRef 置为 true 之后没人复位，方案响应被当成"窗口已关闭"丢弃
    expect(await screen.findAllByTestId('srt-rough-cut-item')).toHaveLength(2)

    vi.mocked(clipVideoAsset).mockResolvedValue({ asset_id: 'asset-sm', kind: 'video', mime: 'video/mp4', bytes: 5, filename: 'sm.mp4' })
    fireEvent.click(adoptButton())
    await screen.findByText(/已保存 2 段为独立新素材和节点/)
    expect(useCanvasStore.getState().nodes).toHaveLength(3)
  })
})
