import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  fetchAssetBlobData,
  listModels,
  uploadAudio,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { VideoAudioExtractDialog } from '@/canvas/audio-extract/VideoAudioExtractDialog'
import { AUDIO_DECODE_BUSY_MESSAGE, type DecodedAudioLike } from '@/canvas/audio-extract/audioExtract'
import { extractVideoAudio } from '@/canvas/audio-extract/audioExtract'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * R16 视频提取音频窗口（真实组件 + 真实 store，只 mock 网络层与解码器）。
 *
 * 断言 spec 里不能含糊的几条：
 * - 打开只做加载：不自动解码、不上传；
 * - 用户显式点「提取音频」才解码，成功后给原生 `<audio>` 试听；
 * - 保存一次只上传一次、只加一个 audio 节点；
 * - 无音轨 / 不支持的编码如实报错，不产出静音伪成功；
 * - 关闭未保存的草稿要确认；解码中关窗后迟到结果不落地；
 * - 跨窗口占用时提示「上一段音频仍在处理，请稍后重试」；
 * - 画布/身份一变就关窗，零写入。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlobData: vi.fn(),
  validateAssets: vi.fn(),
  uploadAudio: vi.fn(),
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

const AUDIO_MODEL: ModelDto = {
  id: 'tts-1', provider: 'mock', display_name: '配音', kind: 'audio',
  credit_rate: 1, supports_reference: false, voices: [{ id: 'voice-a', label: '女声' }],
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1', provider: 'mock', display_name: '视频', kind: 'video',
  credit_rate: 2, supports_reference: false,
}

const videoNode: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

function seedCanvas(nodes: CanvasNode[] = [videoNode]) {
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
    models: [AUDIO_MODEL, VIDEO_MODEL],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

function fakeAudio(
  input: { channels?: number; frames?: number; sampleRate?: number; silent?: boolean } = {},
): DecodedAudioLike {
  const channels = input.channels ?? 1
  const sampleRate = input.sampleRate ?? 48000
  const frames = input.frames ?? Math.round(3.52 * sampleRate)
  const tracks = Array.from({ length: channels }, () => {
    const track = new Float32Array(frames)
    if (!input.silent) {
      for (let i = 0; i < frames; i += 1) track[i] = Math.sin(i / 12) * 0.4
    }
    return track
  })
  return {
    sampleRate,
    numberOfChannels: channels,
    length: frames,
    duration: frames / sampleRate,
    getChannelData: (channel: number) => tracks[channel],
  }
}

let createdUrls: string[] = []
let revokedUrls: string[] = []
let decodeMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  createdUrls = []
  revokedUrls = []
  decodeMock = vi.fn(async () => fakeAudio())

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
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: async () => {} })

  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => ids.map((id) => ({
    id, kind: id === 'asset-video' ? 'video' : 'audio',
  })))
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(4096)], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'asset-video',
  })
  vi.mocked(listModels).mockReset().mockResolvedValue([AUDIO_MODEL, VIDEO_MODEL])
  vi.mocked(uploadAudio).mockReset().mockResolvedValue({
    asset_id: 'asset-audio', kind: 'audio', mime: 'audio/wav', bytes: 338000, filename: 'audio.wav',
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

async function openDialog(options: { metadataTimeoutMs?: number; onClose?: () => void } = {}) {
  const onClose = options.onClose ?? vi.fn()
  render(
    <VideoAudioExtractDialog
      nodeId="vid-node"
      onClose={onClose}
      decode={decodeMock}
      metadataTimeoutMs={options.metadataTimeoutMs}
    />,
  )
  const video = await screen.findByTestId('audio-extract-video')
  Object.defineProperty(video, 'duration', { configurable: true, value: 3.52 })
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
  fireEvent.loadedMetadata(video)
  await screen.findByTestId('audio-extract-dialog')
  return { onClose, video }
}

describe('打开窗口：加载与元数据闸门', () => {
  it('先校验归属再取 Blob，展示源视频与时长，不自动解码、不上传', async () => {
    await openDialog()

    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledWith('asset-video'))
    expect(validateAssets).toHaveBeenCalledWith(['asset-video'])
    expect(screen.getByTestId('audio-extract-video')).toHaveAttribute('src', createdUrls[0])
    expect(screen.getByText(/时长/)).toBeInTheDocument()
    expect(decodeMock).not.toHaveBeenCalled()
    expect(uploadAudio).not.toHaveBeenCalled()
  })

  it('源素材不是视频容器：明确报错且不解码', async () => {
    vi.mocked(fetchAssetBlobData).mockResolvedValue({
      blob: new Blob([new Uint8Array(64)], { type: 'image/png' }),
      mime: 'image/png',
      name: 'asset-video',
    })
    render(<VideoAudioExtractDialog nodeId="vid-node" onClose={vi.fn()} decode={decodeMock} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('mp4 / mov / webm')
    expect(decodeMock).not.toHaveBeenCalled()
  })

  it('元数据读取超时：给出明确错误与重试入口', async () => {
    render(
      <VideoAudioExtractDialog nodeId="vid-node" onClose={vi.fn()} decode={decodeMock} metadataTimeoutMs={30} />,
    )
    const video = await screen.findByTestId('audio-extract-video')
    expect(video).toBeInTheDocument()

    expect(await screen.findByRole('alert')).toHaveTextContent('超时')
    expect(screen.getByRole('button', { name: '重试加载' })).toBeInTheDocument()
    expect(decodeMock).not.toHaveBeenCalled()
  })

  it('元数据超时后重试：重新加载并能继续提取', async () => {
    render(
      <VideoAudioExtractDialog nodeId="vid-node" onClose={vi.fn()} decode={decodeMock} metadataTimeoutMs={30} />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('超时')
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }))

    const video = await screen.findByTestId('audio-extract-video')
    Object.defineProperty(video, 'duration', { configurable: true, value: 3.52 })
    fireEvent.loadedMetadata(video)

    expect(await screen.findByRole('button', { name: '提取音频' })).toBeEnabled()
    expect(fetchAssetBlobData).toHaveBeenCalledTimes(2)
  })

  it('超过 120 秒的视频：链接口都不给（元数据阶段就拒绝）', async () => {
    render(<VideoAudioExtractDialog nodeId="vid-node" onClose={vi.fn()} decode={decodeMock} />)
    const video = await screen.findByTestId('audio-extract-video')
    Object.defineProperty(video, 'duration', { configurable: true, value: 140 })
    fireEvent.loadedMetadata(video)

    expect(await screen.findByRole('alert')).toHaveTextContent('120')
    expect(screen.queryByRole('button', { name: '提取音频' })).toBeNull()
  })
})

describe('显式提取与试听', () => {
  it('点「提取音频」才解码：成功后给原生音频试听、显示时长/声道/体积，仍不上传', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    const draft = await screen.findByTestId('audio-extract-draft')
    expect(decodeMock).toHaveBeenCalledTimes(1)
    expect(uploadAudio).not.toHaveBeenCalled()

    const preview = screen.getByTestId('audio-extract-preview')
    expect(preview.tagName).toBe('AUDIO')
    expect(preview).toHaveAttribute('src', createdUrls[createdUrls.length - 1])
    expect(draft).toHaveTextContent('0:03.52')
    expect(draft).toHaveTextContent('单声道')
    expect(draft).toHaveTextContent('WAV')
    expect(screen.getByRole('button', { name: '保存为音频节点' })).toBeEnabled()
  })

  it('静音音轨照样能提取（静音不是失败）', async () => {
    decodeMock.mockResolvedValue(fakeAudio({ channels: 2, frames: 96000, sampleRate: 48000, silent: true }))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    const draft = await screen.findByTestId('audio-extract-draft')
    expect(draft).toHaveTextContent('立体声')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('立体声按实际声道显示', async () => {
    decodeMock.mockResolvedValue(fakeAudio({ channels: 2 }))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    expect(await screen.findByTestId('audio-extract-draft')).toHaveTextContent('立体声')
  })

  it('无音轨 / 不支持的编码：合并文案，不产生草稿', async () => {
    decodeMock.mockRejectedValue(new Error('Unable to decode audio data'))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('音轨')
    expect(alert).toHaveTextContent('浏览器')
    expect(alert.textContent ?? '').not.toContain('截帧')
    expect(screen.queryByTestId('audio-extract-draft')).toBeNull()
    // 失败后按钮恢复可用，允许重试
    expect(screen.getByRole('button', { name: '提取音频' })).toBeEnabled()
  })

  it('多声道拒绝时说明原因', async () => {
    decodeMock.mockResolvedValue(fakeAudio({ channels: 6 }))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('声道')
    expect(screen.queryByTestId('audio-extract-draft')).toBeNull()
  })
})

describe('保存为音频节点', () => {
  it('保存一次：一次上传、只加一个 audio 节点，保存后按钮不可再点', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))

    await waitFor(() => expect(uploadAudio).toHaveBeenCalledTimes(1))
    const file = vi.mocked(uploadAudio).mock.calls[0][0] as File
    expect(file.type).toBe('audio/wav')
    expect(file.name).toBe('镜头 A · 原声.wav')

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    const created = useCanvasStore.getState().nodes[1]
    expect(created.data.kind).toBe('audio')
    expect(created.data.title).toBe('镜头 A · 原声')
    expect(created.data.assetId).toBe('asset-audio')
    expect(useCanvasStore.getState().canUndo).toBe(true)
    await waitFor(() => expect(screen.getByRole('button', { name: '保存为音频节点' })).toBeDisabled())
  })

  it('双击保存只上传一次', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    const save = screen.getByRole('button', { name: '保存为音频节点' })
    fireEvent.click(save)
    fireEvent.click(save)

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(uploadAudio).toHaveBeenCalledTimes(1)
  })
})

describe('终态之后不许重新提取', () => {
  it('saved：按钮禁用，再点也不会有第二次 decode / upload', async () => {
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    expect(await screen.findByText('音频已提取，可以试听后保存')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(await screen.findByText(/已保存为音频节点/)).toBeInTheDocument()

    const extractAgain = screen.getByRole('button', { name: '提取音频' })
    expect(extractAgain).toBeDisabled()
    fireEvent.click(extractAgain)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

    expect(decodeMock).toHaveBeenCalledTimes(1)
    expect(uploadAudio).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })

  it('upload-unknown：同样锁死，0 次第二 decode / 0 次第二 upload', async () => {
    vi.mocked(uploadAudio).mockRejectedValueOnce(new ApiError('boom', '网关错误', 502))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))
    await waitFor(() => expect(uploadAudio).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('alert')).toHaveTextContent('素材中心')

    const extractAgain = screen.getByRole('button', { name: '提取音频' })
    expect(extractAgain).toBeDisabled()
    fireEvent.click(extractAgain)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

    expect(decodeMock).toHaveBeenCalledTimes(1)
    expect(uploadAudio).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
  })

  it('未保存的 fresh 草稿仍可重试保存（保留原语义）', async () => {
    vi.mocked(uploadAudio).mockRejectedValueOnce(new ApiError('invalid_content', '内容不对', 400))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))
    await waitFor(() => expect(uploadAudio).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: '保存为音频节点' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '提取音频' })).toBeEnabled()
  })
})

describe('文案：用户能读懂，不摊技术细节', () => {
  it('主/次说明与结果提示按要求表述', async () => {
    await openDialog()
    expect(screen.getByText(
      '提取整段视频的原声，支持两分钟以内、100MB 以内的视频。保存后会新增音频素材，原视频不变。',
    )).toBeInTheDocument()
    expect(screen.getByText('多音轨视频仅提取默认音轨；不分离人声和背景音。')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    expect(screen.getByText('音频已提取，可以试听后保存')).toBeInTheDocument()
    expect(screen.queryByText(/PCM16/)).toBeNull()
    expect(screen.queryByText(/无损/)).toBeNull()
  })
})

describe('跨弹窗占用', () => {
  it('打开时已有解码未结束：一进来就提示「上一段音频仍在处理，请稍后重试」', async () => {
    let settle: (value: DecodedAudioLike) => void = () => {}
    const pending = new Promise<DecodedAudioLike>((resolve) => { settle = resolve })
    const first = extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: () => pending })

    await openDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent(AUDIO_DECODE_BUSY_MESSAGE)

    settle(fakeAudio())
    await first
  })

  it('已有一次解码未结束时：提示「上一段音频仍在处理，请稍后重试」且不发起第二次解码', async () => {
    let settle: (value: DecodedAudioLike) => void = () => {}
    const pending = new Promise<DecodedAudioLike>((resolve) => { settle = resolve })
    const first = extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: () => pending })

    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(AUDIO_DECODE_BUSY_MESSAGE)
    expect(decodeMock).not.toHaveBeenCalled()

    settle(fakeAudio())
    await first
  })
})

describe('关闭与丢弃', () => {
  it('已提取未保存：FormDialog 确认关闭；取消则草稿和窗口都留着', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    const confirmation = await screen.findByRole('dialog', { name: '关闭提取音频窗口' })
    expect(confirmation).toHaveAccessibleDescription('这段音频还没保存，关闭后需要重新提取。确定关闭吗？')
    expect(confirmation.parentElement?.parentElement).toBe(document.body)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '关闭提取音频窗口' })).toBeNull())
    expect(screen.getByTestId('audio-extract-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('audio-extract-draft')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await screen.findByRole('dialog', { name: '关闭提取音频窗口' })
    fireEvent.click(screen.getByRole('button', { name: '确定关闭' }))
    await waitFor(() => expect(screen.queryByTestId('audio-extract-dialog')).toBeNull())
    expect(confirm).not.toHaveBeenCalled()
  })

  it('上传中关闭：保留原警告，取消后上传仍能完成', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    let finishUpload!: (value: { asset_id: string; kind: string; mime: string; bytes: number; filename: string }) => void
    vi.mocked(uploadAudio).mockImplementation(() => new Promise((resolve) => { finishUpload = resolve }))
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))
    await waitFor(() => expect(uploadAudio).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    const confirmation = await screen.findByRole('dialog', { name: '关闭提取音频窗口' })
    expect(confirmation).toHaveAccessibleDescription('这段音频正在上传：关闭窗口不会取消已经发生的上传，结果可能留在素材中心。确定关闭吗？')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByTestId('audio-extract-draft')).toBeInTheDocument()

    finishUpload({ asset_id: 'asset-audio', kind: 'audio', mime: 'audio/wav', bytes: 338000, filename: 'audio.wav' })
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(confirm).not.toHaveBeenCalled()
  })

  it('已保存：关闭不再询问', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    await screen.findByTestId('audio-extract-draft')
    fireEvent.click(screen.getByRole('button', { name: '保存为音频节点' }))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    confirm.mockClear()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByTestId('audio-extract-dialog')).toBeNull())
    expect(confirm).not.toHaveBeenCalled()
  })

  it('解码中关窗：迟到结果不落地，URL 全部释放', async () => {
    let settle: (value: DecodedAudioLike) => void = () => {}
    decodeMock.mockImplementation(() => new Promise<DecodedAudioLike>((resolve) => { settle = resolve }))
    const { onClose } = await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '提取音频' }))
    expect(screen.getByText(/正在解码/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())

    await act(async () => { settle(fakeAudio()) })
    expect(screen.queryByTestId('audio-extract-draft')).toBeNull()
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    // 源视频的 objectURL 在卸载后释放
    await waitFor(() => expect(revokedUrls).toContain(createdUrls[0]))
  })
})

describe('加载期间身份漂移', () => {
  it('fetch 期间 token 被换（没有 store 渲染）：窗口关闭并在画布提示，不留 loading', async () => {
    let resolveFetch: (value: { blob: Blob; mime: string; name: string }) => void = () => {}
    vi.mocked(fetchAssetBlobData).mockImplementation(
      () => new Promise((resolve) => { resolveFetch = resolve }),
    )
    const onClose = vi.fn()
    render(<VideoAudioExtractDialog nodeId="vid-node" onClose={onClose} decode={decodeMock} />)
    await screen.findByText('正在加载视频…')
    // 首屏的「正在加载视频…」在 validateAssets 阶段就已经在：必须等 fetch 真的发出，
    // 才能证明下面命中的是「fetch 期间漂移」这道闸门，而不是 validate 那道。
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalled())

    // 只改本地存储：没有任何 store 事件会触发重渲染
    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      resolveFetch({
        blob: new Blob([new Uint8Array(64)], { type: 'video/mp4' }),
        mime: 'video/mp4',
        name: 'asset-video',
      })
    })

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(screen.queryByTestId('audio-extract-dialog')).toBeNull()
    expect(useCanvasStore.getState().connectionNotice).toContain('提取')
    expect(decodeMock).not.toHaveBeenCalled()
    expect(uploadAudio).not.toHaveBeenCalled()
  })
})

describe('加载期间身份漂移（失败路径）', () => {
  it('fetch 期间 token 被换且 fetch 抛错：仍然关窗并提示，不留在 loading', async () => {
    let rejectFetch: (error: unknown) => void = () => {}
    vi.mocked(fetchAssetBlobData).mockImplementation(
      () => new Promise((_resolve, reject) => { rejectFetch = reject }),
    )
    const onClose = vi.fn()
    render(<VideoAudioExtractDialog nodeId="vid-node" onClose={onClose} decode={decodeMock} />)
    await screen.findByText('正在加载视频…')
    // 同上：等 fetch 真的发出后再轮换 token，确保测的是 fetch 的 catch 闸门
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalled())

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      rejectFetch(new ApiError('asset_failed', '素材加载失败', 500))
    })

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(screen.queryByTestId('audio-extract-dialog')).toBeNull()
    expect(useCanvasStore.getState().connectionNotice).toContain('提取')
    // 身份/画布已经变化时，不能把它错报成普通的"视频加载失败"
    expect(screen.queryByText(/视频加载失败/)).toBeNull()
    expect(decodeMock).not.toHaveBeenCalled()
    expect(uploadAudio).not.toHaveBeenCalled()
  })
})

describe('上下文漂移', () => {
  it('切走画布：窗口自动关闭并在画布提示，零写入', async () => {
    const { onClose } = await openDialog()
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalled())

    act(() => { useProjectStore.setState({ canvasId: 'canvas-2' }) })

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(screen.queryByTestId('audio-extract-dialog')).toBeNull()
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().connectionNotice).toContain('提取')
  })
})
