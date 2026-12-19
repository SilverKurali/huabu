import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { pickOption, selectValue } from '@/test/selectHelpers'

import { FilmAnalysisDialog } from './FilmAnalysisDialog'
import type { FilmShot } from './filmAnalysis'

// ---------------------------------------------------------------- 模块替身

vi.mock('@/api/client', async (original) => {
  const actual = await original<typeof import('@/api/client')>()
  return {
    ...actual,
    validateAssets: vi.fn(),
    fetchAssetBlobData: vi.fn(),
    listModels: vi.fn(),
    analyzeFilmPrompt: vi.fn(),
  }
})

vi.mock('@/store/identity', async (original) => {
  const actual = await original<typeof import('@/store/identity')>()
  return {
    ...actual,
    currentIdentity: () => ({
      server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
      userId: 'user-a',
    }),
  }
})

/**
 * 检测器替身：只有"要很多镜头"的用例才换掉真实检测，其余用例仍走真的抽帧与切镜。
 *
 * 真实检测想切出 21 个镜头得造 21 次画面突变，和被测的东西（确认面板）无关，
 * 所以这里只换这一个函数，其余导出照旧。
 */
const detectBypass = vi.hoisted(() => ({ current: null as unknown }))

vi.mock('./filmAnalysis', async (original) => {
  const actual = await original<typeof import('./filmAnalysis')>()
  type Detect = typeof actual.detectFilmShots
  return {
    ...actual,
    detectFilmShots: (...args: Parameters<Detect>): ReturnType<Detect> => {
      const override = detectBypass.current as Detect | null
      return override ? override(...args) : actual.detectFilmShots(...args)
    },
  }
})

const { analyzeFilmPrompt, fetchAssetBlobData, listModels, validateAssets } = await import('@/api/client')

// ---------------------------------------------------------------- 固定数据

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap',
  provider: 'mock',
  display_name: '图片模型',
  kind: 'image',
  credit_rate: 1,
  supports_reference: true,
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1',
  provider: 'mock',
  display_name: '视频模型',
  kind: 'video',
  credit_rate: 2,
  supports_reference: false,
}

const VIDEO_NODE: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 120, y: 40 },
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

const SHOT_JSON = JSON.stringify({
  shotSize: '中景',
  cameraAngle: '平视',
  movement: '固定机位',
  description: '一个人站在窗前',
})

const OVERVIEW_JSON = JSON.stringify({
  summary: '整段是一个人站在窗前的固定镜头',
  narrative: '没有明显叙事推进',
  rhythm: '匀速',
  editing: '无剪辑点',
  focusResponse: '',
})

/** 两帧之间没有画面差异 → 检测器只会给出 1 个镜头 */
function seedCanvas(nodes: CanvasNode[] = [VIDEO_NODE]) {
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
    models: [IMAGE_MODEL, VIDEO_MODEL],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

let objectUrlSeq = 0
const createdUrls: string[] = []
let restoreInsert: (() => void) | null = null

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  detectBypass.current = null

  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: id === 'asset-video' ? 'video' : 'image' })))
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(2048)], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'asset-video',
  })
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL, VIDEO_MODEL])
  vi.mocked(analyzeFilmPrompt).mockReset().mockImplementation(async ({ images }) => ({
    text: (images ?? []).length > 0 ? SHOT_JSON : OVERVIEW_JSON,
  }))

  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => {
      const url = `blob:mock-${++objectUrlSeq}`
      createdUrls.push(url)
      return url
    },
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    value: () => Promise.resolve(),
  })

  // jsdom 的画布只有尺寸没有像素：给一个恒定的黑帧（拉片的抽帧只读像素）
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      drawImage: () => undefined,
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height,
      }),
    }),
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value: (callback: BlobCallback) => {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
    },
  })
})

// jsdom 的 Blob 没有 arrayBuffer()，而逐镜抽帧要把 JPEG 转成 base64
beforeEach(() => {
  if (typeof Blob.prototype.arrayBuffer === 'function') return
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value(this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as ArrayBuffer)
        reader.onerror = () => reject(reader.error ?? new Error('读取 Blob 失败'))
        reader.readAsArrayBuffer(this)
      })
    },
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  restoreInsert?.()
  restoreInsert = null
  createdUrls.length = 0
})

// ---------------------------------------------------------------- 操作助手

/** 等源视频的 objectURL 落到 <video> 上，再把它伪装成"已解码出画面" */
async function mountVideo(overrides: { duration?: number } = {}) {
  const video = (await screen.findByTestId('film-video')) as HTMLVideoElement
  let currentTime = 0
  Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 })
  Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 1280 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => 720 })
  Object.defineProperty(video, 'duration', { configurable: true, get: () => overrides.duration ?? 12.5 })
  Object.defineProperty(video, 'seeking', { configurable: true, get: () => false })
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value
      // 抽帧在等 seeked；jsdom 不会自己发，这里补上
      queueMicrotask(() => video.dispatchEvent(new Event('seeked')))
    },
  })
  fireEvent(video, new Event('loadeddata'))
  return video
}

function renderDialog(onClose = vi.fn()) {
  render(<FilmAnalysisDialog nodeId="vid-node" onClose={onClose} />)
  return onClose
}

/** 打开窗口并把视频推进到"可以检测"的状态 */
async function openReadyDialog() {
  const onClose = renderDialog()
  await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-video']))
  await mountVideo()
  await waitFor(() => expect(screen.getByTestId('film-detect-start')).not.toBeDisabled())
  return onClose
}

/** 检测镜头并等到结果出现 */
async function detectOneShot() {
  fireEvent.click(screen.getByTestId('film-detect-start'))
  await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 1 个镜头'), {
    timeout: 5000,
  })
}

/** 造 N 个镜头替身：每个只抽 1 帧，"很多镜头"的用例才跑得动 */
function fakeShots(count: number): FilmShot[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    start: index,
    end: index + 1,
    sampleTimes: [index + 0.5],
  }))
}

/** 让检测一步到位给出指定的镜头（绕过真实抽帧，只测与被测行为相关的部分） */
function stubDetect(shots: FilmShot[]): void {
  detectBypass.current = async () => ({
    shots,
    sampled: shots.length * 4,
    boundaries: shots.slice(1).map((shot) => shot.start),
    fps: 4,
  })
}

/** 跑完一次成功的 AI 分析 */
async function analyzeOneShot() {
  fireEvent.click(screen.getByTestId('film-analyze-start'))
  await waitFor(() => expect(screen.getByTestId('film-overview')).toBeInTheDocument(), { timeout: 5000 })
}

// ---------------------------------------------------------------- 验收清单

describe('窗口与源视频', () => {
  it('打开即校验归属并取回原视频，未解码出画面前不许检测', async () => {
    renderDialog()

    expect(await screen.findByTestId('film-media-loading')).toHaveTextContent('正在加载视频画面…')
    await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-video']))
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledWith('asset-video'))

    // 还没 loadeddata：按钮在但点不动
    const detect = await screen.findByTestId('film-detect-start')
    expect(detect).toHaveTextContent('开始检测镜头')
    expect(detect).toBeDisabled()

    await mountVideo()
    await waitFor(() => expect(screen.getByTestId('film-detect-start')).not.toBeDisabled())
  })

  it('原视频不在素材库里时如实报错，并给重新加载入口', async () => {
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'asset-video', kind: 'image' } as never])
    renderDialog()

    const error = await screen.findByTestId('film-source-error')
    expect(error).toHaveTextContent('原视频已不在你的素材库里或类型已变化，无法拉片')
    expect(screen.getByTestId('film-reload')).toBeInTheDocument()
    // 没有画面就没有任何分析入口
    expect(screen.queryByTestId('film-video')).toBeNull()
    expect(analyzeFilmPrompt).not.toHaveBeenCalled()
  })

  it('视频超过 500 MB 直接拒绝，并给出自己动手分段的办法', async () => {
    vi.mocked(fetchAssetBlobData).mockResolvedValue({
      blob: { size: 501 * 1024 * 1024, type: 'video/mp4' } as Blob,
      mime: 'video/mp4',
      name: 'asset-video',
    })
    renderDialog()

    const error = await screen.findByTestId('film-source-error')
    expect(error).toHaveTextContent('501 MB')
    expect(error).toHaveTextContent('超过 500 MB 的上限')
    // 只教用户自己切：给出命令，并明确本工具不会动源文件
    expect(error).toHaveTextContent('ffmpeg -i 原视频.mp4 -c copy -f segment -segment_time 600')
    expect(error).toHaveTextContent('本工具不会动你的原始文件')
  })

  it('没有可用时长就停下，不进入切镜', async () => {
    renderDialog()
    await waitFor(() => expect(validateAssets).toHaveBeenCalled())
    const video = (await screen.findByTestId('film-video')) as HTMLVideoElement
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 })
    Object.defineProperty(video, 'duration', { configurable: true, get: () => Number.NaN })
    fireEvent(video, new Event('loadeddata'))

    await waitFor(() => expect(screen.getByTestId('film-notice')).toHaveTextContent('这个视频没有可用时长，无法切镜'))
    expect(screen.getByTestId('film-detect-start')).toBeDisabled()
  })

  it('Escape 与关闭按钮都只调 onClose，不写画布', async () => {
    const onClose = await openReadyDialog()
    fireEvent.keyDown(screen.getByTestId('film-analysis-dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    cleanup()
    const onCloseAgain = await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-close'))
    expect(onCloseAgain).toHaveBeenCalledTimes(1)
  })
})

describe('切镜与"要发几次"的告知', () => {
  it('检测出 N 个镜头后勾选全部，如实写出发起几次分析', async () => {
    await openReadyDialog()
    await detectOneShot()

    expect(screen.getByTestId('film-notice')).toHaveTextContent('检测到 1 个镜头')
    expect(screen.getByTestId('film-shot-0')).toBeChecked()
    // 1 个镜头 1 次 + 整段归纳 1 次
    expect(screen.getByTestId('film-shot-summary')).toHaveTextContent(
      '将发起 2 次 AI 分析（1 个镜头各 1 次，整段归纳再加 1 次）',
    )
    expect(analyzeFilmPrompt).not.toHaveBeenCalled()
  })

  it('可以只选一部分：取消全部勾选后分析按钮禁用、次数归零', async () => {
    await openReadyDialog()
    await detectOneShot()

    fireEvent.click(screen.getByTestId('film-select-none'))
    expect(screen.getByTestId('film-shot-0')).not.toBeChecked()
    expect(screen.getByTestId('film-shot-summary')).toHaveTextContent('将发起 0 次 AI 分析')
    expect(screen.getByTestId('film-analyze-start')).toBeDisabled()

    fireEvent.click(screen.getByTestId('film-select-all'))
    expect(screen.getByTestId('film-shot-0')).toBeChecked()
    expect(screen.getByTestId('film-analyze-start')).not.toBeDisabled()
  })

  it('只勾选的那部分镜头才会被发送：一个都不勾时请求根本发不出去', async () => {
    await openReadyDialog()
    await detectOneShot()
    fireEvent.click(screen.getByTestId('film-select-none'))

    // 一个都没勾：入口直接禁用，点也点不出请求（不花钱）
    fireEvent.click(screen.getByTestId('film-analyze-start'))
    expect(screen.getByTestId('film-analyze-start')).toBeDisabled()
    expect(analyzeFilmPrompt).not.toHaveBeenCalled()
  })
})

describe('AI 分析', () => {
  it('逐镜标 1 次 + 整段归纳 1 次，结果与归纳都落到界面上', async () => {
    await openReadyDialog()
    await detectOneShot()
    await analyzeOneShot()

    expect(analyzeFilmPrompt).toHaveBeenCalledTimes(2)
    const first = vi.mocked(analyzeFilmPrompt).mock.calls[0][0]
    const images = first.images ?? []
    expect(images).toHaveLength(3)
    // 发出去的是裸 base64，不带 data: 前缀（服务端自己拼）
    expect(images[0]).not.toContain('data:')
    expect(first.prompt).toContain('分析第 1 个镜头')
    // 单帧 vs 多帧的防幻觉约束：3 帧才允许说运镜
    expect(first.prompt).toContain('不要把主体变大一律当作推镜')
    const second = vi.mocked(analyzeFilmPrompt).mock.calls[1][0]
    expect(second.images).toEqual([])

    expect(screen.getByTestId('film-notice')).toHaveTextContent('AI 分析完成：成功 1 个 / 共 1 个镜头')
    expect(screen.getByTestId('film-result-0')).toHaveTextContent('中景')
    expect(screen.getByTestId('film-overview')).toHaveTextContent('整段是一个人站在窗前的固定镜头')
  })

  it('进度报"已完成 x/N"，不是让用户干等一个百分号', async () => {
    // 归纳那一枪挂住不返回：界面就停在"逐镜都做完了、归纳在飞"的状态，
    // 正好能看到并发的进度文案（并发之后镜头不再线性地一个个回来）。
    vi.mocked(analyzeFilmPrompt).mockImplementation(async ({ images }) => {
      if ((images ?? []).length === 0) return new Promise<{ text: string }>(() => {})
      return { text: SHOT_JSON }
    })
    await openReadyDialog()
    await detectOneShot()

    fireEvent.click(screen.getByTestId('film-analyze-start'))
    await waitFor(
      () => expect(screen.getByTestId('film-analyze-progress')).toHaveTextContent('已完成 1/1'),
      { timeout: 5000 },
    )
    // 归纳还没回来，取消按钮就在手边
    expect(screen.getByTestId('film-analyze-cancel')).not.toBeDisabled()
    fireEvent.click(screen.getByTestId('film-analyze-cancel'))
  })

  it('单镜失败只丢那一镜，失败原因写在那一镜下面', async () => {
    vi.mocked(analyzeFilmPrompt).mockRejectedValue(new Error('上游 502'))
    await openReadyDialog()
    await detectOneShot()

    fireEvent.click(screen.getByTestId('film-analyze-start'))
    await waitFor(() => expect(screen.getByTestId('film-result-0')).toHaveTextContent('上游 502'), { timeout: 5000 })

    expect(screen.getByTestId('film-notice')).toHaveTextContent('AI 分析完成：成功 0 个 / 共 1 个镜头')
    // 失败了几镜要能一眼看到数量，具体原因在下面标红的那一镜里
    expect(screen.getByTestId('film-notice')).toHaveTextContent('，1 个失败（标红的镜头下面写了原因）')
    // 没有一个镜头成功 → 归纳跳过，但仍把"跳过"如实说出来
    expect(screen.getByTestId('film-overview-error')).toHaveTextContent('没有成功分析的镜头，整段归纳已跳过')
  })
})

describe('建分镜节点', () => {
  it('分析完选好模型才能建，插入一次、origin 跟源节点一致', async () => {
    const insert = vi.fn().mockReturnValue({ ok: true, added: 1 })
    const original = useCanvasStore.getState().insertStoryboard
    useCanvasStore.setState({ insertStoryboard: insert as never })
    restoreInsert = () => useCanvasStore.setState({ insertStoryboard: original })

    await openReadyDialog()
    await detectOneShot()
    await analyzeOneShot()

    // 没选模型：按钮禁用 + 说清缺什么
    expect(screen.getByTestId('film-save-storyboard')).toBeDisabled()
    expect(screen.getByTestId('film-plan-blockers')).toHaveTextContent('先选一个图片模型')

    pickOption(screen.getByTestId('film-image-model'), 'img-cheap')
    expect(selectValue('film-image-model')).toBe('img-cheap')
    await waitFor(() => expect(screen.getByTestId('film-plan-ready')).toHaveTextContent('将新建 1 个镜头'))
    expect(screen.getByTestId('film-save-storyboard')).not.toBeDisabled()

    fireEvent.click(screen.getByTestId('film-save-storyboard'))
    await waitFor(() => expect(insert).toHaveBeenCalledTimes(1))
    const [form, origin] = insert.mock.calls[0] as [Record<string, unknown>, { x: number; y: number }]
    expect((form.shots as unknown[]).length).toBe(1)
    expect(origin).toEqual({ x: 120, y: 40 })
    await waitFor(() => expect(screen.getByTestId('film-notice')).toHaveTextContent('已插入 1 个镜头节点（分 1 批）'))
    expect(screen.getByTestId('film-save-storyboard')).toHaveTextContent('已插入')
  })

  it('画布拒绝插入时如实报错，不谎报成功', async () => {
    const insert = vi.fn().mockReturnValue({ ok: false, added: 0, message: '画布版本冲突，请重试' })
    const original = useCanvasStore.getState().insertStoryboard
    useCanvasStore.setState({ insertStoryboard: insert as never })
    restoreInsert = () => useCanvasStore.setState({ insertStoryboard: original })

    await openReadyDialog()
    await detectOneShot()
    await analyzeOneShot()
    pickOption(screen.getByTestId('film-image-model'), 'img-cheap')
    await waitFor(() => expect(screen.getByTestId('film-save-storyboard')).not.toBeDisabled())

    fireEvent.click(screen.getByTestId('film-save-storyboard'))
    await waitFor(() => expect(screen.getByTestId('film-notice')).toHaveTextContent('画布版本冲突，请重试'))
    expect(screen.getByTestId('film-notice').className).toContain('fa-notice--error')
    expect(screen.getByTestId('film-save-storyboard')).toHaveTextContent('建分镜节点')
  })
})

describe('花费预估：先把要花多少、要送出多少张图说清', () => {
  it('预估按勾选算钱，取消勾选立刻变小，全不选就不再报价', async () => {
    stubDetect(fakeShots(2))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 2 个镜头'))

    // 分析请求本身不扣积分，只说图张数
    expect(screen.getByTestId('film-analysis-load')).toHaveTextContent('会送出 2 张图')
    expect(screen.getByTestId('film-analysis-load')).toHaveTextContent('不扣积分')

    // 还没选模型 → 按目录里最便宜的可用模型（img-cheap，1 积分/张）兜底，并如实标明
    expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('建分镜预计 2 积分（图 2）')
    expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('还没选模型')

    // 取消一个勾选：钱立刻减半（不是按检测出的镜头总数算）
    fireEvent.click(screen.getByTestId('film-shot-1'))
    await waitFor(() =>
      expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('建分镜预计 1 积分（图 1）'),
    )
    expect(screen.getByTestId('film-analysis-load')).toHaveTextContent('会送出 1 张图')

    // 全不选：没有可建的东西，就不该再摆一个价格
    fireEvent.click(screen.getByTestId('film-select-none'))
    await waitFor(() => expect(screen.queryByTestId('film-storyboard-cost')).toBeNull())
    expect(screen.getByTestId('film-analysis-load')).toHaveTextContent('还没有勾选镜头')
  })

  it('图片+视频模式把视频节点的钱也算进去', async () => {
    stubDetect(fakeShots(2))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 2 个镜头'))

    // 模型与模式在建分镜那一段里（要先有分析结果），选完预估会跟着重算
    await analyzeOneShot()
    pickOption(screen.getByTestId('film-image-model'), 'img-cheap')
    pickOption(screen.getByTestId('film-mode'), 'image-video')
    pickOption(screen.getByTestId('film-video-model'), 'vid-1')

    // 图 1×2 + 视频 2×2 = 6
    await waitFor(() =>
      expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('建分镜预计 6 积分（图 2 · 视频 4）'),
    )
    expect(screen.getByTestId('film-storyboard-cost')).not.toHaveTextContent('还没选模型')
  })

  it('免费余额用完时按半价兜底算进预估（预估贴的是真实钱包，不是静态价）', async () => {
    const FREE_MODEL: ModelDto = {
      id: 'img-free',
      provider: 'mock',
      display_name: '免费图片',
      kind: 'image',
      credit_rate: 0,
      supports_reference: false,
      is_free: true,
      free_credit_rate: 2,
    }
    vi.mocked(listModels).mockResolvedValue([FREE_MODEL, IMAGE_MODEL, VIDEO_MODEL])
    useCanvasStore.setState({
      freeCredits: 0,
      freeWallet: {
        balance: 0,
        daily_grant: 0,
        day: '2026-11-15',
        timezone: 'Asia/Shanghai',
        window_open: true,
        grant_at: '2026-11-15T14:23:00+08:00',
        expires_at: '2026-11-16T07:00:00+08:00',
      },
    })

    stubDetect(fakeShots(2))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 2 个镜头'))
    await analyzeOneShot()
    pickOption(screen.getByTestId('film-image-model'), 'img-free')

    // 免费余额 0：两镜都走半价兜底（每镜 1 付费积分），不能显示成不要钱
    await waitFor(() =>
      expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('含半价兜底 2'),
    )
    expect(screen.getByTestId('film-storyboard-cost')).toHaveTextContent('免费额度已用完的部分按半价折算')
  })
})

describe('二次确认：镜头太多时不许一键打出去', () => {
  it('超阈值第一次点击零请求，选"再想想"仍然零请求，确认后才真的发', async () => {
    stubDetect(fakeShots(21))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 21 个镜头'))

    fireEvent.click(screen.getByTestId('film-analyze-start'))
    expect(await screen.findByTestId('film-analyze-confirm')).toHaveTextContent('22 次请求、21 张图')
    // 关键：确认面板亮着的时候一次请求都不许发
    await Promise.resolve()
    expect(analyzeFilmPrompt).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('film-analyze-confirm-no'))
    expect(screen.queryByTestId('film-analyze-confirm')).toBeNull()
    expect(analyzeFilmPrompt).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('film-analyze-start'))
    fireEvent.click(await screen.findByTestId('film-analyze-confirm-yes'))
    await waitFor(() => expect(analyzeFilmPrompt).toHaveBeenCalled(), { timeout: 5000 })
  })

  it('镜头数在阈值以内直接开跑，不弹确认', async () => {
    stubDetect(fakeShots(3))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 3 个镜头'))

    fireEvent.click(screen.getByTestId('film-analyze-start'))
    expect(screen.queryByTestId('film-analyze-confirm')).toBeNull()
    await waitFor(() => expect(analyzeFilmPrompt).toHaveBeenCalled(), { timeout: 5000 })
  })
})

describe('并发档位', () => {
  it('默认 3；调到 1 后同一时间只允许 1 个请求在飞', async () => {
    // 请求挂住不返回，由测试一条一条放行 —— 只有这样才能量到"同时在飞几个"
    const pending: (() => void)[] = []
    let inFlight = 0
    let peak = 0
    vi.mocked(analyzeFilmPrompt).mockImplementation(({ images }) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      return new Promise((resolve) => {
        pending.push(() => {
          inFlight -= 1
          resolve({ text: (images ?? []).length > 0 ? SHOT_JSON : OVERVIEW_JSON })
        })
      })
    })

    stubDetect(fakeShots(3))
    await openReadyDialog()
    fireEvent.click(screen.getByTestId('film-detect-start'))
    await waitFor(() => expect(screen.getByTestId('film-shot-count')).toHaveTextContent('检测到 3 个镜头'))

    expect(selectValue('film-concurrency')).toBe('3')
    pickOption(screen.getByTestId('film-concurrency'), '1')
    expect(selectValue('film-concurrency')).toBe('1')

    fireEvent.click(screen.getByTestId('film-analyze-start'))

    // 3 个镜头 + 整段归纳 = 4 次请求，串行放行
    for (let round = 0; round < 4; round += 1) {
      await waitFor(() => expect(pending).toHaveLength(1))
      // 关键：第 2 个请求必须等第 1 个回来才发，同一时刻在飞的永远只有 1 个
      expect(inFlight).toBe(1)
      pending.shift()?.()
      await waitFor(() => expect(inFlight).toBe(0))
    }

    await waitFor(() => expect(screen.getByTestId('film-overview')).toBeInTheDocument(), { timeout: 5000 })
    expect(analyzeFilmPrompt).toHaveBeenCalledTimes(4)
    expect(peak).toBe(1)
  })
})
