/**
 * 视频拉片：资格判定、源快照、上下文冻结、浏览器抽帧与本地切镜编排。
 *
 * 这一层不渲染任何 UI。判定口径与 `canvas/grid-split`（图片）和
 * `canvas/frame-capture`（视频）完全一致：
 * **kind 对得上 + 有产物 + 没有在跑的任务 + status 在白名单（idle / succeeded）**。
 * 唯一区别是文案和产物类型（视频），不新造一套规则。
 *
 * 抽帧只用浏览器自己的 `<video>` + `2d canvas`（项目既有方式），不引 ffmpeg、
 * 不落盘、不发请求：切镜完全在本地算，只有逐镜头 AI 标注才走网络。
 *
 * 与 Toonflow 的差异（必须显式说明，否则用户会以为"切得不准"）：
 * 原实现用 ffmpeg 解码**每一帧**；浏览器里逐帧 seek 太慢，这里按固定采样率
 * （默认 4 fps，长视频自动降）取帧，所以**短于一个采样间隔的闪切可能漏检**。
 */
import type { CanvasNodeData } from '@huabu/shared'

import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasBinding, type CanvasNode } from '@/store/canvas'

import { createSceneDetector, type SceneDetectorMethod } from './sceneDetector'

/** 源视频体积上限：与截帧/上传一致（500MiB） */
export const MAX_FILM_VIDEO_BYTES = 500 * 1024 * 1024

/** 一次拉片最多分析的镜头数（与 Toonflow 一致）；更多请分段 */
export const MAX_ANALYZED_SHOTS = 200

/** 切镜时喂给检测器的画面单边上限（像素）：只用来算差分，越小越快 */
export const DETECT_MAX_EDGE = 160

/** 默认采样帧率（帧/秒）。4 fps ≈ 0.25 秒一个采样点 */
export const DETECT_FPS = 4

/** 采样帧数上限：长视频按此反推采样率，避免几千次 seek */
export const MAX_DETECT_SAMPLES = 1800

/** 采样率下限（帧/秒）：再低就几乎没有分辨力，宁可少采也不静默乱切 */
export const MIN_DETECT_FPS = 0.25

/** 默认灵敏度倍数（adaptive 模式） */
export const DEFAULT_SCENE_THRESHOLD = 1.2

/** 默认最短镜头时长（秒） */
export const DEFAULT_MIN_SCENE_SECONDS = 0.6

/** 送给 AI 的画面单边上限（像素）：与 Toonflow 的 scale=640 一致 */
export const SHOT_FRAME_MAX_EDGE = 640

/** 送给 AI 的画面 JPEG 质量 */
export const SHOT_FRAME_QUALITY = 0.82

/** 每个镜头的抽帧位置（相对镜头时长）：10% / 50% / 90% */
export const SHOT_SAMPLE_RATIOS = [0.1, 0.5, 0.9] as const

/** 单次 seek 等待上限（毫秒）：超时就如实报错，不无限等 */
export const SEEK_TIMEOUT_MS = 20_000

/** 单镜头时长低于这个值（秒）就只抽一帧（多抽也是同一画面） */
export const SINGLE_FRAME_SHOT_SECONDS = 0.3

export type FilmCheck = { ok: true } | { ok: false; reason: string }

export type FilmAnalysisErrorCode =
  | 'not-ready'
  | 'time'
  | 'seek'
  | 'canvas'
  | 'decode'
  | 'encode'
  | 'too-many-shots'
  | 'no-shots'
  | 'focus-too-long'

export class FilmAnalysisError extends Error {
  readonly code: FilmAnalysisErrorCode

  constructor(code: FilmAnalysisErrorCode, message: string) {
    super(message)
    this.name = 'FilmAnalysisError'
    this.code = code
  }
}

// ---------- 入口资格 ----------

export interface FilmNodeGateInput {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}

/**
 * 这个节点现在能不能做视频拉片。
 *
 * 只开放：video 节点 + 已有产物 + 没有在跑的任务（idle / succeeded）。
 * 其它状态显式白名单外一律不开——拿上一轮的旧视频去拉片，比没有入口更糟。
 */
export function canAnalyzeFilmNode(data: FilmNodeGateInput): FilmCheck {
  if (data.kind !== 'video') return { ok: false, reason: '只有视频节点能做视频拉片' }
  if (!data.assetId) return { ok: false, reason: '这个视频节点还没有视频，先拿到一段视频再拉片' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再拉片' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '视频正在生成中，等这段视频出来再拉片' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成视频再拉片' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持视频拉片' }
}

// ---------- 源快照 ----------

export interface FilmSourceSnapshot {
  nodeId: string
  kind: 'video'
  title: string
  assetId: string
  status: CanvasNodeData['status']
  /** 归一成 null：缺省与空串都表示"没有任务" */
  taskId: string | null
}

/** 打开窗口时冻结的源节点快照；缺节点/不是 video/没有产物时返回 null */
export function readFilmSourceSnapshot(
  nodes: readonly CanvasNode[],
  nodeId: string,
): FilmSourceSnapshot | null {
  const node = nodes.find((item) => item.id === nodeId)
  if (!node) return null
  const data = node.data
  if (data.kind !== 'video') return null
  if (!data.assetId) return null
  return {
    nodeId: node.id,
    kind: 'video',
    title: data.title,
    assetId: data.assetId,
    status: data.status,
    taskId: data.taskId ? data.taskId : null,
  }
}

/** 逐字段比对源快照：任何一项变了（产物被换/变忙/被删/改名）都算失效 */
export function isSameFilmSourceSnapshot(
  left: FilmSourceSnapshot | null,
  right: FilmSourceSnapshot,
): boolean {
  if (!left) return false
  return (
    left.nodeId === right.nodeId &&
    left.kind === right.kind &&
    left.title === right.title &&
    left.assetId === right.assetId &&
    left.status === right.status &&
    left.taskId === right.taskId
  )
}

// ---------- 上下文冻结 ----------

export interface FilmAnalysisContext {
  binding: CanvasBinding
  navCanvasId: string
  identity: string
  source: FilmSourceSnapshot
  /** 新建分镜节点从这个位置向右排（源节点原位，不改动源节点） */
  origin: { x: number; y: number }
}

/**
 * 打开拉片窗口时冻结上下文；缺绑定/导航对不上/源不满足入口条件一律返回 null。
 * 口径与 `readGridSplitContext` / `readFrameCaptureContext` 一致。
 */
export function readFilmAnalysisContext(nodeId: string): FilmAnalysisContext | null {
  const state = useCanvasStore.getState()
  const source = readFilmSourceSnapshot(state.nodes, nodeId)
  if (!source) return null
  const node = state.nodes.find((item) => item.id === nodeId)
  if (!node) return null
  const data = node.data
  if (data.status !== 'idle' && data.status !== 'succeeded') return null
  if (data.taskId) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  const position = node.position ?? { x: 0, y: 0 }
  return {
    binding,
    navCanvasId,
    identity: identitySignature(),
    source,
    origin: { x: position.x, y: position.y },
  }
}

/**
 * 现在还站在同一个上下文里吗？每 `await` 之后、每次发请求或写画布之前都要问一次。
 * 现读现比：身份原文（含 token 换新）、绑定（含世代）、导航目标、源节点快照。
 */
export function isFilmAnalysisContextLive(context: FilmAnalysisContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readFilmSourceSnapshot(useCanvasStore.getState().nodes, context.source.nodeId)
  return isSameFilmSourceSnapshot(live, context.source)
}

// ---------- 采样计划（纯函数） ----------

export interface DetectTimeline {
  /** 实际使用的采样帧率（帧/秒） */
  fps: number
  /** 要抓取的时刻（秒，严格递增，均 < duration） */
  times: number[]
}

/**
 * 按视频时长规划采样时刻。
 *
 * 先按目标帧率算；帧数超过上限就按上限反推帧率（长视频降采样），帧率再低也
 * 不低于 `MIN_DETECT_FPS`。宁可少采也要把整段扫完——只扫前半段会静默漏镜头。
 */
export function planDetectTimeline(
  duration: number,
  options: { fps?: number; maxSamples?: number } = {},
): DetectTimeline {
  const wantedFps = options.fps ?? DETECT_FPS
  const maxSamples = Math.max(2, Math.floor(options.maxSamples ?? MAX_DETECT_SAMPLES))
  if (!Number.isFinite(duration) || duration <= 0) return { fps: wantedFps, times: [] }
  const fps = Math.max(
    MIN_DETECT_FPS,
    Math.min(Number.isFinite(wantedFps) && wantedFps > 0 ? wantedFps : DETECT_FPS, maxSamples / duration),
  )
  const times: number[] = []
  for (let index = 0; index < maxSamples; index++) {
    const time = index / fps
    if (time >= duration) break
    times.push(Number(time.toFixed(4)))
  }
  return { fps, times }
}

/** 一个镜头的采样时刻：默认 10% / 50% / 90%；太短的镜头只抽中间一帧 */
export function shotSampleTimes(
  start: number,
  end: number,
  ratios: readonly number[] = SHOT_SAMPLE_RATIOS,
): number[] {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return []
  const duration = end - start
  if (duration < SINGLE_FRAME_SHOT_SECONDS) {
    return [Number((start + duration / 2).toFixed(4))]
  }
  const out: number[] = []
  for (const ratio of ratios) {
    // 采样点必须落在 [start, end) 内：end 那一帧已经属于下一镜头
    const clamped = Math.min(Math.max(start + duration * ratio, start), end - 0.001)
    const time = Number(clamped.toFixed(4))
    if (!out.length || time > out[out.length - 1] + 0.001) out.push(time)
  }
  return out
}

export interface FilmShot {
  /** 0 基下标；展示时 +1 */
  index: number
  start: number
  end: number
  /** 送给 AI 的抽帧时刻（绝对秒，升序） */
  sampleTimes: number[]
}

/**
 * 由边界时刻生成镜头列表：首镜从 0 开始，末镜到 duration 结束。
 * 非法/重复/过近的边界直接丢掉，不制造零时长或负时长镜头。
 */
export function buildFilmShots(
  duration: number,
  boundaries: readonly number[],
  minSceneSeconds: number,
): FilmShot[] {
  if (!Number.isFinite(duration) || duration <= 0) return []
  const floor = Math.max(0, Number.isFinite(minSceneSeconds) ? minSceneSeconds : 0)
  const starts: number[] = []
  for (const raw of [...boundaries].sort((left, right) => left - right)) {
    if (!Number.isFinite(raw) || raw <= 0 || raw >= duration) continue
    const previous = starts.length ? starts[starts.length - 1] : 0
    if (raw - previous < floor) continue
    starts.push(raw)
  }
  const edges = [0, ...starts, duration]
  const shots: FilmShot[] = []
  for (let index = 0; index < edges.length - 1; index++) {
    const start = edges[index]
    const end = edges[index + 1]
    if (!(end > start)) continue
    shots.push({
      index: shots.length,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      sampleTimes: shotSampleTimes(start, end),
    })
  }
  return shots
}

// ---------- 浏览器抽帧 ----------

export interface FrameGrabDeps {
  /** 测试注入：默认 `document.createElement('canvas')` */
  createCanvas?: () => HTMLCanvasElement
  seekTimeoutMs?: number
}

export interface FrameGrabber {
  /** 取该时刻的 RGB24 数据（缩放到 maxEdge 以内），用于切镜差分 */
  rgb(time: number, maxEdge: number): Promise<Uint8Array>
  /** 取该时刻的 JPEG（缩放到 maxEdge 以内），用于送给 AI */
  jpeg(time: number, maxEdge: number, quality?: number): Promise<Blob>
}

/** 等比缩放到单边不超过 maxEdge；尺寸非法时返回 null */
export function fitFrameSize(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const edge = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : Math.max(width, height)
  const scale = Math.min(1, edge / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/** RGBA（canvas 原生格式）→ RGB24；纯函数，便于测试 */
export function rgbaToRgb(data: Uint8ClampedArray | Uint8Array, pixelCount: number): Uint8Array {
  const out = new Uint8Array(pixelCount * 3)
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    out[pixel * 3] = data[pixel * 4]
    out[pixel * 3 + 1] = data[pixel * 4 + 1]
    out[pixel * 3 + 2] = data[pixel * 4 + 2]
  }
  return out
}

function defaultCreateCanvas(): HTMLCanvasElement {
  return document.createElement('canvas')
}

/**
 * 把 `<video>` 包成"按时刻取帧"的抓取器。
 *
 * 关键约束（都是踩过的坑）：
 * - **串行**：同一时刻只能有一个 seek 在飞，否则 `currentTime` 会被后一次覆盖，
 *   取到的画面和请求的时刻对不上；
 * - **等 seeked**：设完 `currentTime` 立刻 drawImage 拿到的是旧帧；
 * - **等解码**：`readyState < 2` 时画面还不存在，先等 loadeddata/canplay；
 * - **超时如实报错**：某些编码 seek 会永远不回调，不设上限就卡死窗口。
 */
export function createFrameGrabber(video: HTMLVideoElement, deps: FrameGrabDeps = {}): FrameGrabber {
  const createCanvas = deps.createCanvas ?? defaultCreateCanvas
  const seekTimeoutMs = deps.seekTimeoutMs ?? SEEK_TIMEOUT_MS
  let chain: Promise<unknown> = Promise.resolve()

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task)
    // 队列本身不允许因为一次失败而断掉
    chain = run.catch(() => undefined)
    return run
  }

  function waitForEvent(event: string, timeoutMs: number, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      const done = (error?: Error) => {
        if (settled) return
        settled = true
        video.removeEventListener(event, onEvent)
        video.removeEventListener('error', onError)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      const onEvent = () => done()
      const onError = () => done(new FilmAnalysisError('decode', `这个视频无法解码，${what}失败了`))
      const timer = setTimeout(
        () => done(new FilmAnalysisError('seek', `等待视频${what}超时，请换一个视频或重试`)),
        timeoutMs,
      )
      video.addEventListener(event, onEvent)
      video.addEventListener('error', onError)
    })
  }

  async function ensureReady(): Promise<void> {
    if (video.readyState >= 2) return
    await waitForEvent('loadeddata', seekTimeoutMs, '解码首帧')
    if (video.readyState < 2) {
      throw new FilmAnalysisError(
        'not-ready',
        '这个视频还没解码出画面（可能仍在加载，或浏览器不支持它的编码）',
      )
    }
  }

  async function seekTo(time: number): Promise<void> {
    if (!Number.isFinite(time) || time < 0) {
      throw new FilmAnalysisError('time', '没有拿到有效的视频时刻，请重新检测镜头')
    }
    await ensureReady()
    const duration = Number(video.duration)
    const top = Number.isFinite(duration) && duration > 0 ? Math.max(0, duration - 0.001) : time
    const target = Math.min(Math.max(0, time), top)
    if (!video.seeking && Math.abs(Number(video.currentTime) - target) < 1e-4) return
    const seeked = waitForEvent('seeked', seekTimeoutMs, '跳转')
    try {
      video.currentTime = target
    } catch {
      throw new FilmAnalysisError('seek', '视频还在加载，暂时无法跳转到这个时刻')
    }
    await seeked
    if (video.seeking) await waitForEvent('seeked', seekTimeoutMs, '跳转')
  }

  function drawAt(maxEdge: number): { canvas: HTMLCanvasElement; width: number; height: number } {
    const size = fitFrameSize(video.videoWidth, video.videoHeight, maxEdge)
    if (!size) {
      throw new FilmAnalysisError('decode', '这个视频没有可用画面尺寸，无法抽帧')
    }
    const canvas = createCanvas()
    canvas.width = size.width
    canvas.height = size.height
    const context = canvas.getContext('2d')
    if (!context) throw new FilmAnalysisError('canvas', '浏览器无法创建画布，抽不出这一帧')
    try {
      context.drawImage(video, 0, 0, size.width, size.height)
    } catch {
      throw new FilmAnalysisError(
        'decode',
        '这一帧无法解码（浏览器不支持这个视频的编码），换一段视频再试',
      )
    }
    return { canvas, width: size.width, height: size.height }
  }

  return {
    rgb(time: number, maxEdge: number): Promise<Uint8Array> {
      return serialize(async () => {
        await seekTo(time)
        const { canvas, width, height } = drawAt(maxEdge)
        const context = canvas.getContext('2d')
        if (!context) throw new FilmAnalysisError('canvas', '浏览器无法创建画布，抽不出这一帧')
        const image = context.getImageData(0, 0, width, height)
        return rgbaToRgb(image.data, width * height)
      })
    },

    jpeg(time: number, maxEdge: number, quality = SHOT_FRAME_QUALITY): Promise<Blob> {
      return serialize(async () => {
        await seekTo(time)
        const { canvas } = drawAt(maxEdge)
        const blob = await new Promise<Blob | null>((resolve) => {
          if (typeof canvas.toBlob !== 'function') {
            resolve(null)
            return
          }
          canvas.toBlob((value) => resolve(value), 'image/jpeg', quality)
        })
        if (!blob || !blob.size) {
          throw new FilmAnalysisError('encode', '浏览器没能把这一帧编码成 JPEG，再试一次')
        }
        return blob
      })
    },
  }
}

// ---------- 本地切镜 ----------

export interface DetectFilmOptions {
  method?: SceneDetectorMethod
  threshold?: number
  minSceneSeconds?: number
  fps?: number
  maxSamples?: number
  /** 喂给检测器的画面单边上限 */
  maxEdge?: number
}

export interface DetectFilmHooks {
  onProgress?: (done: number, total: number) => void
  isCancelled?: () => boolean
}

export interface DetectFilmResult {
  shots: FilmShot[]
  /** 实际抓取的帧数 */
  sampled: number
  /** 确认成立的边界时刻（秒） */
  boundaries: number[]
  fps: number
}

/**
 * 本地切镜：按采样计划逐帧喂给检测器，最后按边界生成镜头列表。
 *
 * 全程不发请求、不写画布；取消只影响"还没抓的帧"，已算出的结果由调用方决定去留。
 */
export async function detectFilmShots(
  grabber: FrameGrabber,
  duration: number,
  options: DetectFilmOptions = {},
  hooks: DetectFilmHooks = {},
): Promise<DetectFilmResult> {
  const { times, fps } = planDetectTimeline(duration, {
    fps: options.fps,
    maxSamples: options.maxSamples,
  })
  if (!times.length) {
    throw new FilmAnalysisError('time', '这段视频没有可用时长，无法检测镜头')
  }
  const detector = createSceneDetector({
    method: options.method ?? 'adaptive',
    threshold: options.threshold ?? DEFAULT_SCENE_THRESHOLD,
    minSceneSeconds: options.minSceneSeconds ?? DEFAULT_MIN_SCENE_SECONDS,
  })
  const maxEdge = options.maxEdge ?? DETECT_MAX_EDGE
  const boundaries: number[] = []
  let sampled = 0
  for (const time of times) {
    if (hooks.isCancelled?.()) break
    const rgb = await grabber.rgb(time, maxEdge)
    boundaries.push(...detector.processFrame(rgb, time))
    sampled++
    hooks.onProgress?.(sampled, times.length)
  }
  boundaries.push(...detector.finish())
  const shots = buildFilmShots(
    duration,
    boundaries,
    options.minSceneSeconds ?? DEFAULT_MIN_SCENE_SECONDS,
  )
  if (!shots.length) {
    throw new FilmAnalysisError('no-shots', '没有检测到可用镜头，这段视频可能太短或无法解码')
  }
  return { shots, sampled, boundaries, fps }
}
