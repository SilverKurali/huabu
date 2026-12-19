/**
 * R12 视频截帧：源快照、guard、PNG 校验、浏览器画布抽帧与「保存为新图片节点」。
 *
 * 这一层不渲染任何 UI，也不直接操作 `<video>`：调用方（截帧弹窗）负责播放器、
 * seek 事件时序与 objectURL 生命周期，这里只做纯判定与**保存编排**。
 *
 * 保存编排的顺序是刻意的（spec「保存与并发保护」）：
 * freeze（claim 快照，双击也只会走一次）→ 本地 PNG 复核 → fresh 目录 →
 * fresh 源视频归属 → uploadImage → fresh 新资产归属 → 现 insertLibraryAssets 单事务。
 *
 * 每 `await` 之后都重读 guard：身份（服务地址 + 用户 + token 原文）、完整画布绑定
 * （会话 + 画布 + 保存世代 + 画布世代）、导航目标、源节点（asset/status/task/标题）。
 * 任何一项变了都不发新请求、不写图；上传已经发生的结果一律保留、绝不自动重传。
 */
import type { CanvasNodeData } from '@huabu/shared'

import {
  ApiError,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
  type UploadResult,
} from '@/api/client'
import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { blobToArrayBuffer } from '@/studios/media/files'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasBinding, type CanvasNode } from '@/store/canvas'

/** 源视频体积上限：与视频工作台/服务端一致（500MiB） */
export const MAX_SOURCE_VIDEO_BYTES = 500 * 1024 * 1024

/**
 * PNG 单文件上限：服务端 `MAX_IMAGE_MB = 10`（apps/server/app/routers/upload.py），
 * ASGI 层 `/api/upload/image` 的请求体上限也只多 1MiB 给 multipart。这里**不放大**。
 */
export const MAX_PNG_BYTES = 10 * 1024 * 1024

/** 画面单边上限（像素） */
export const MAX_FRAME_EDGE = 8192

/** 画面总像素上限：16,777,216（可容纳 4K 的 3840×2160） */
export const MAX_FRAME_PIXELS = 16_777_216

/**
 * 允许截帧的视频容器：与服务端 `VIDEO_TYPES` 同一套规则（mp4 / mov / webm）。
 * 服务端只落这三种，浏览器也只可能解码它们；其它 MIME 直接如实拒绝。
 */
const CAPTURE_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm'])

/** 与服务端 `VIDEO_MIME_ALIASES` 对齐的别名归一 */
const VIDEO_MIME_ALIASES: Record<string, string> = {
  'video/x-m4v': 'video/mp4',
  'application/mp4': 'video/mp4',
}

export type FrameCheck = { ok: true } | { ok: false; reason: string }

function normalizeMime(mime: string | undefined | null): string {
  return (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

// ---------- 入口权限 ----------

export interface CaptureNodeGateInput {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}

/**
 * 这个节点现在能不能截帧。
 *
 * 只开放：video 节点 + 已有产物 + 没有在跑的任务（idle / succeeded）。
 * 缺视频、生成失败、忙（queued/running 或仍挂着 taskId）一律不开放——
 * 「截旧帧然后标成新时间」比没有入口更糟。
 */
export function canCaptureFromNode(data: CaptureNodeGateInput): FrameCheck {
  if (data.kind !== 'video') return { ok: false, reason: '只有视频节点能截取画面' }
  if (!data.assetId) return { ok: false, reason: '这个视频节点还没有视频，先拿到一段视频再截取画面' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再截取画面' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '视频正在生成中，等这段视频出来再截取画面' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成视频再截取画面' }
  // 显式白名单：只放行 idle / succeeded。未知/将来新增的状态一律不开入口，
  // 否则一个"半成品"状态会被当成就绪，截到的可能是上一轮的旧产物。
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持截取画面' }
}

// ---------- 源快照 ----------

export interface FrameSourceSnapshot {
  nodeId: string
  kind: 'video'
  /** 打开窗口时的标题：新图片节点的标题由它 + 所选时间组成 */
  title: string
  assetId: string
  status: CanvasNodeData['status']
  /** 归一成 null：缺省与空串都表示"没有任务" */
  taskId: string | null
}

/** 打开窗口时冻结的源节点快照；缺节点/不是 video/没有产物时返回 null */
export function readSourceSnapshot(
  nodes: readonly CanvasNode[],
  nodeId: string,
): FrameSourceSnapshot | null {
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

const SOURCE_FIELDS = ['nodeId', 'kind', 'title', 'assetId', 'status', 'taskId'] as const

/** 逐字段比对源快照：asset ABA、status 变化、新任务、改名都算漂移 */
export function isSameSourceSnapshot(
  live: FrameSourceSnapshot | null,
  frozen: FrameSourceSnapshot,
): boolean {
  if (!live) return false
  return SOURCE_FIELDS.every((field) => live[field] === frozen[field])
}

// ---------- 源 metadata / 尺寸 ----------

export interface SourceMetadataInput {
  /** `GET /api/assets/{id}` 响应的 content-type */
  mime: string
  bytes: number
}

export function checkSourceMetadata({ mime, bytes }: SourceMetadataInput): FrameCheck {
  const normalized = normalizeMime(mime)
  const canonical = VIDEO_MIME_ALIASES[normalized] ?? normalized
  if (!CAPTURE_VIDEO_MIMES.has(canonical)) {
    return {
      ok: false,
      reason: `这个素材不是可截帧的视频（收到 ${normalized || '未知类型'}），只能处理 mp4 / mov / webm`,
    }
  }
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { ok: false, reason: '这个视频素材是空文件，没有可截取的画面' }
  }
  if (bytes > MAX_SOURCE_VIDEO_BYTES) {
    return {
      ok: false,
      reason: `视频 ${(bytes / 1024 / 1024).toFixed(1)}MiB 超过 500MiB 上限，无法在本地解码截帧`,
    }
  }
  return { ok: true }
}

export interface VideoDimensions {
  width: number
  height: number
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/**
 * 画面尺寸闸门：单边 <= 8192、总像素 <= 16,777,216。
 * 超限明确拒绝、不做隐式缩放（缩放后的图不是用户要的那一帧）。
 */
export function checkVideoDimensions({ width, height }: VideoDimensions): FrameCheck {
  if (!isPositiveInteger(width) || !isPositiveInteger(height)) {
    return { ok: false, reason: `视频画面尺寸无效（${String(width)}×${String(height)}），无法截取` }
  }
  if (width > MAX_FRAME_EDGE || height > MAX_FRAME_EDGE) {
    return {
      ok: false,
      reason: `视频画面 ${width}×${height} 超过单边 ${MAX_FRAME_EDGE} 像素上限，无法截取`,
    }
  }
  if (width * height > MAX_FRAME_PIXELS) {
    return {
      ok: false,
      reason: `视频画面 ${width}×${height} 超过 ${MAX_FRAME_PIXELS.toLocaleString('en-US')} 像素上限，无法截取`,
    }
  }
  return { ok: true }
}

// ---------- PNG 快照 ----------

/** 与图片上传服务端同样的魔数：PNG 头 8 字节 */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function hasPngMagic(blob: Blob): Promise<boolean> {
  // 复用工作台的 Blob 读取（浏览器有 arrayBuffer，jsdom 退回 FileReader），不引入新依赖
  const bytes = new Uint8Array(await blobToArrayBuffer(blob.slice(0, PNG_MAGIC.length)))
  return PNG_MAGIC.every((byte, index) => bytes[index] === byte)
}

/**
 * 快照能不能按「图片」上传：`image/png`、非空、<= 10MiB、内容真的是 PNG。
 * 服务端也会再验一次（content-type 白名单 + 魔数），这里提前拦是为了不白传一遍。
 */
export async function checkPngBlob(blob: Blob): Promise<FrameCheck> {
  if (normalizeMime(blob?.type) !== 'image/png') {
    return { ok: false, reason: '快照不是 PNG 图片，无法作为参考图保存' }
  }
  if (!Number.isFinite(blob.size) || blob.size <= 0) {
    return { ok: false, reason: '快照内容为空，没有可保存的画面' }
  }
  if (blob.size > MAX_PNG_BYTES) {
    return {
      ok: false,
      reason: `快照 ${(blob.size / 1024 / 1024).toFixed(1)}MiB 超过 10MiB 的图片上传上限，未上传（不做隐式压缩）`,
    }
  }
  if (!(await hasPngMagic(blob))) {
    return { ok: false, reason: '快照内容不是有效的 PNG 图片，未上传' }
  }
  return { ok: true }
}

// ---------- 抽帧 ----------

export type FrameCaptureErrorCode =
  | 'time'
  | 'not-ready'
  | 'seeking'
  | 'dimensions'
  | 'canvas'
  | 'decode'
  | 'encode'

export class FrameCaptureError extends Error {
  readonly code: FrameCaptureErrorCode

  constructor(code: FrameCaptureErrorCode, message: string) {
    super(message)
    this.name = 'FrameCaptureError'
    this.code = code
  }
}

export interface VideoFrameCaptureInput {
  video: HTMLVideoElement
  /** 暂停后立刻读到的当前时间（秒）：与画下来的这一帧一一对应 */
  frozenTime: number
  /** 测试/无 DOM 环境的注入口；生产默认 document.createElement('canvas') */
  createCanvas?: () => HTMLCanvasElement
}

export interface CapturedFrame {
  blob: Blob
  width: number
  height: number
}

function defaultCreateCanvas(): HTMLCanvasElement {
  return document.createElement('canvas')
}

function toPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), 'image/png')
    } catch {
      resolve(null)
    }
  })
}

/**
 * 把**当前可解码画面**画进 canvas 并编码成 PNG。
 *
 * 拒绝：未解码出画面（readyState < 2）、seek 未完成、时间非有限、尺寸越界、
 * 2D 上下文不可用、drawImage 抛错、toBlob 返回 null。任何一种都不假装成功。
 * 只按视频本身的 `videoWidth/videoHeight` 画，不用页面上的显示尺寸。
 */
export async function captureVideoFrame(input: VideoFrameCaptureInput): Promise<CapturedFrame> {
  const { video, frozenTime } = input
  if (!Number.isFinite(frozenTime) || frozenTime < 0) {
    throw new FrameCaptureError('time', '没有拿到有效的当前时间，重新拖动进度后再截取')
  }
  if (!video || video.readyState < 2) {
    throw new FrameCaptureError(
      'not-ready',
      '这个视频还没解码出画面（可能仍在加载，或浏览器不支持它的编码）',
    )
  }
  if (video.seeking) {
    throw new FrameCaptureError('seeking', '视频还在跳到所选时刻，等这一帧显示出来再截取')
  }
  const width = video.videoWidth
  const height = video.videoHeight
  const dimensions = checkVideoDimensions({ width, height })
  if (!dimensions.ok) throw new FrameCaptureError('dimensions', dimensions.reason)

  const canvas = (input.createCanvas ?? defaultCreateCanvas)()
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new FrameCaptureError('canvas', '浏览器无法创建画布，这一帧截不下来')
  try {
    context.drawImage(video, 0, 0, width, height)
  } catch {
    throw new FrameCaptureError(
      'decode',
      '这一帧无法解码（浏览器不支持这个视频的编码），换一个时刻或换用支持的浏览器再试',
    )
  }
  const blob = await toPngBlob(canvas)
  if (!blob) throw new FrameCaptureError('encode', '浏览器没能把这一帧编码成 PNG，再截一次试试')
  return { blob, width, height }
}

// ---------- 时间文案 / 节点标题 ----------

/** `m:ss.SS`，例如 0:00.00 / 0:02.75 / 1:05.50 */
export function formatCaptureTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const centis = Math.round(safe * 100)
  const minutes = Math.floor(centis / 6000)
  const rest = centis % 6000
  const whole = Math.floor(rest / 100)
  const fraction = rest % 100
  return `${minutes}:${String(whole).padStart(2, '0')}.${String(fraction).padStart(2, '0')}`
}

/** 新图片节点标题：源标题 + 所选时间；源标题为空时退回「截帧」 */
export function frameNodeTitle(sourceTitle: string, time: number): string {
  const base = (sourceTitle ?? '').trim() || '截帧'
  return `${base} · ${formatCaptureTime(time)}`
}

function safeFileName(title: string): string {
  return (title || '截帧').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
}

// ---------- 快照草稿（一次保存） ----------

export type FrameDraftState = 'fresh' | 'saving' | 'saved' | 'upload-unknown' | 'insert-failed' | 'orphaned'

export interface FrameSnapshot {
  png: Blob
  time: number
  width: number
  height: number
}

export interface FrameSnapshotDraft extends FrameSnapshot {
  /** 捕捉序号：迟到的 toBlob 结果靠它判断自己是否已被新快照替换 */
  seq: number
  state: FrameDraftState
}

export function createFrameDraft(snapshot: FrameSnapshot, seq: number): FrameSnapshotDraft {
  return { ...snapshot, seq, state: 'fresh' }
}

/**
 * 同步占位：`fresh → saving` 成功后返回 true。
 * 双击/并发调用时第二个立刻拿到 false —— 不用等 React 重渲染的那一帧。
 */
export function claimSnapshot(draft: FrameSnapshotDraft): boolean {
  if (draft.state !== 'fresh') return false
  draft.state = 'saving'
  return true
}

/**
 * 保存结束。只有从 `saving` 出发才生效：
 * - `fresh` = 服务端明确拒绝，允许用户重试同一份快照；
 * - 其它终态（saved / upload-unknown / insert-failed / orphaned）= 不许再上传一次。
 */
export function releaseSnapshot(draft: FrameSnapshotDraft, state: FrameDraftState): void {
  if (draft.state !== 'saving') return
  draft.state = state
}

export function canSaveSnapshot(draft: FrameSnapshotDraft | null | undefined): boolean {
  return Boolean(draft) && draft!.state === 'fresh'
}

// ---------- 打开时的上下文与每步复核 ----------

export interface FrameCaptureContext {
  binding: CanvasBinding
  /** 打开窗口时的导航目标（`project/store.canvasId`） */
  navCanvasId: string
  /** 服务地址 + 用户 + token 原文 */
  identity: string
  source: FrameSourceSnapshot
}

/**
 * 打开截帧窗口时冻结一次上下文。
 *
 * 没有可用绑定（没有身份/没有画布）、导航目标已经不是这张图、源节点不满足入口条件时
 * 一律返回 null：宁可不打开，也不要开在一个不可信上下文里。
 */
export function readFrameCaptureContext(nodeId: string): FrameCaptureContext | null {
  const state = useCanvasStore.getState()
  const source = readSourceSnapshot(state.nodes, nodeId)
  if (!source) return null
  if (!canCaptureFromNode(state.nodes.find((node) => node.id === nodeId)!.data).ok) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  return { binding, navCanvasId, identity: identitySignature(), source }
}

/**
 * 现在还站在同一个上下文里吗？每 `await` 之后、每次发请求或写图之前都要问一次。
 *
 * 现读现比：身份原文（含 token 换新）、绑定（含世代）、导航目标、源节点快照。
 */
export function isFrameCaptureContextLive(context: FrameCaptureContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readSourceSnapshot(useCanvasStore.getState().nodes, context.source.nodeId)
  return isSameSourceSnapshot(live, context.source)
}

// ---------- 保存为新图片节点 ----------

export type FrameSaveStatus = 'saved' | 'busy' | 'aborted' | 'rejected' | 'upload-unknown' | 'not-inserted'

export interface FrameSaveResult {
  status: FrameSaveStatus
  message: string
  /** 已经落进素材中心的图片资产（可能但未加入画布） */
  assetId?: string
  /** 成功时画布上新建的 image 节点 id */
  nodeId?: string
}

export interface SaveFrameInput {
  context: FrameCaptureContext
  draft: FrameSnapshotDraft
  /** 窗口关闭/快照被替换：立刻作废，不再发新请求 */
  isCancelled?: () => boolean
}

/**
 * 哪些 HTTP 状态算"服务端在落库之前就明确拒绝"。
 *
 * 只有这几种能把快照放回 fresh 让用户重试：
 * 请求被鉴权/格式/体积校验挡下时，服务端一定没有写入任何资产。
 *
 * 刻意**不含** 408 与所有 5xx：反向代理的 500/502/504 完全可能发生在
 * 后端已经提交之后（回执在网关丢了），客户端看到的失败不代表"没落库"。
 * 也不含 429：限流虽然通常没写库，但不当重试会放大请求，统一交给用户确认。
 */
const PRE_COMMIT_REJECTION_STATUS = new Set([400, 401, 403, 404, 413, 415, 422])

function isPreCommitRejection(status: number): boolean {
  return PRE_COMMIT_REJECTION_STATUS.has(status)
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const LOST_MESSAGE = '画布或账号已变化，这张截图没有保存，请重新打开截帧窗口'
const UPLOADED_ONLY = '素材已上传到素材中心，但没能加入画布；这张截图不会再重复上传，可在素材中心手动取用'

/**
 * 把已冻结的 PNG 快照保存成**一个新的 image 节点**。
 *
 * 顺序：claim 快照 → 本地 PNG 复核 → fresh 模型目录（只用于新节点的默认模型）→
 * fresh 源视频归属 → uploadImage → fresh 新资产归属 → 现 insertLibraryAssets 单事务。
 * 不生成、不扣费、不加连线、不动原节点/边/分组/提示词/参考图。
 */
export async function saveFrameAsImageNode(input: SaveFrameInput): Promise<FrameSaveResult> {
  const { context, draft } = input
  const cancelled = input.isCancelled ?? (() => false)
  const lost = () => cancelled() || !isFrameCaptureContextLive(context)

  if (!claimSnapshot(draft)) {
    return { status: 'busy', message: '这张快照已经在保存，或已经保存过了，不会重复上传' }
  }
  if (lost()) {
    releaseSnapshot(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  const png = await checkPngBlob(draft.png)
  if (!png.ok) {
    releaseSnapshot(draft, 'fresh')
    return { status: 'rejected', message: png.reason }
  }
  if (lost()) {
    releaseSnapshot(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    releaseSnapshot(draft, 'fresh')
    if (lost()) return { status: 'aborted', message: LOST_MESSAGE }
    return {
      status: 'rejected',
      message: `没能读取模型目录：${messageOf(error, '请求失败')}。这张截图还没有上传`,
    }
  }
  if (lost()) {
    releaseSnapshot(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  let sourceProof: OwnedAssetMeta[]
  try {
    sourceProof = await validateAssets([context.source.assetId])
  } catch (error) {
    releaseSnapshot(draft, 'fresh')
    if (lost()) return { status: 'aborted', message: LOST_MESSAGE }
    return {
      status: 'rejected',
      message: `没能确认原视频还在你的素材库里：${messageOf(error, '请求失败')}。这张截图还没有上传`,
    }
  }
  if (lost()) {
    releaseSnapshot(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }
  const sourceStillMine = sourceProof.some(
    (asset) => asset?.id === context.source.assetId && asset.kind === 'video',
  )
  if (!sourceStillMine) {
    releaseSnapshot(draft, 'fresh')
    return {
      status: 'rejected',
      message: '原视频已不在你的素材库里或类型已变化，这张截图没有保存（也没有上传）',
    }
  }

  const label = frameNodeTitle(context.source.title, draft.time)
  const file = new File([draft.png], `${safeFileName(label)}.png`, { type: 'image/png' })
  let uploaded: UploadResult
  try {
    uploaded = await uploadImage(file)
  } catch (error) {
    if (error instanceof ApiError && isPreCommitRejection(error.status)) {
      // 服务端在落库之前就明确拒绝了（类型/体积/内容/鉴权）：允许用户重试同一份快照
      releaseSnapshot(draft, 'fresh')
      return { status: 'rejected', message: messageOf(error, '服务器拒绝了这张截图') }
    }
    // 其它情况一律按"结果未知"处理：
    // - 网络中断/超时（TypeError/Abort）根本没有可信回执；
    // - 5xx（尤其反向代理的 500/502/504）可能在网关报错前**已经落库**，
    //   客户端拿到的失败只是转发层的结果。
    // 这两种都不能把快照放回 fresh，否则同一次点击会多出一份重复素材。
    releaseSnapshot(draft, 'upload-unknown')
    const status = error instanceof ApiError ? `（服务器返回 ${error.status}）` : ''
    return {
      status: 'upload-unknown',
      message: `上传结果未知${status}：这张截图可能已经进了素材中心，为避免重复素材不会自动重传；`
        + '请到素材中心确认后手动取用',
    }
  }
  if (lost()) {
    releaseSnapshot(draft, 'orphaned')
    return { status: 'aborted', assetId: uploaded.asset_id, message: `${UPLOADED_ONLY}（画布或账号已变化）` }
  }

  let frameProof: OwnedAssetMeta[]
  try {
    frameProof = await validateAssets([uploaded.asset_id])
  } catch (error) {
    releaseSnapshot(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${UPLOADED_ONLY}（没能确认新素材归属：${messageOf(error, '请求失败')}）`,
    }
  }
  if (lost()) {
    releaseSnapshot(draft, 'insert-failed')
    return { status: 'aborted', assetId: uploaded.asset_id, message: `${UPLOADED_ONLY}（画布或账号已变化）` }
  }
  const frameIsImage = frameProof.some(
    (asset) => asset?.id === uploaded.asset_id && asset.kind === 'image',
  )
  if (!frameIsImage) {
    releaseSnapshot(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${UPLOADED_ONLY}（服务端没有把它认成图片素材）`,
    }
  }

  // 现事务插入：绑定/预算/旧节点默认模型保护全由 store 现读现判，这里不绕过、不弱化
  const result = useCanvasStore.getState().insertLibraryAssets(
    [{ assetId: uploaded.asset_id, kind: 'image', label }],
    context.binding,
    frameProof,
    models,
  )
  if (!result.ok) {
    releaseSnapshot(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${result.message ?? '没能把这张截图加入画布'}。${UPLOADED_ONLY}`,
    }
  }
  releaseSnapshot(draft, 'saved')
  const added = useCanvasStore.getState().nodes.find(
    (node) => node.data.kind === 'image' && node.data.assetId === uploaded.asset_id,
  )
  return {
    status: 'saved',
    assetId: uploaded.asset_id,
    nodeId: added?.id,
    message: `已保存为图片节点「${label}」（未生成、未扣模型积分）`,
  }
}
