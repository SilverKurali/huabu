/**
 * 媒体管线：文件名清洗、MIME 白名单、体积闸门、格式归一、ObjectURL 生命周期。
 *
 * 这里不做任何网络请求。素材 Blob 由外层（带 auth 的取素材流程）或编辑器导出提供。
 */
import type { StudioFile, StudioKind } from '@/studios/types'

/** 单个文件体积上限：500 MiB。视频台要能接住正常工程素材，但仍要挡住异常巨大对象。 */
export const MAX_STUDIO_FILE_BYTES = 500 * 1024 * 1024

/** 一次注入的素材总上限：1.5 GiB，避免一次 postMessage 把宿主卡死。 */
export const MAX_STUDIO_BATCH_BYTES = 1536 * 1024 * 1024

const IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/tiff',
  'image/bmp',
  'image/vnd.adobe.photoshop',
])

const VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/mpeg',
])

const OTHER_MIMES = new Set([
  'application/octet-stream',
  'application/zip',
  'application/json',
  'text/plain',
])

/**
 * 音频 MIME：只在「分镜成片带配音」这条路上用（R11）。
 *
 * 刻意**不改** `mediaKindOf` 的既有三分法（音频依旧归在 `other`），
 * 免得把旧的注入/校验路径一起改掉。单独给一条 `isAudioMime` 判据，
 * 让「视频台接受配音」与「图像台不接音频」两件事同时成立。
 */
export const AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
  'audio/x-flac',
])

export type StudioMediaKind = 'image' | 'video' | 'other'

/** 这个 MIME 是不是音频（按完整 MIME 判，不看扩展名）。 */
export function isAudioMime(mime: string | undefined | null): boolean {
  return AUDIO_MIMES.has(normalizeMime(mime))
}

export function mediaKindOf(mime: string): StudioMediaKind {
  const normalized = normalizeMime(mime)
  if (IMAGE_MIMES.has(normalized)) return 'image'
  if (VIDEO_MIMES.has(normalized)) return 'video'
  return 'other'
}

export function normalizeMime(mime: string | undefined | null): string {
  if (!mime) return ''
  return mime.split(';')[0]!.trim().toLowerCase()
}

/** 工作台可接受的 MIME：图片、视频，以及编辑器可能产出的未知二进制（交给扩展名判断）。 */
export function isStudioMimeAllowed(mime: string): boolean {
  const normalized = normalizeMime(mime)
  if (!normalized) return true
  return (
    IMAGE_MIMES.has(normalized) ||
    VIDEO_MIMES.has(normalized) ||
    AUDIO_MIMES.has(normalized) ||
    OTHER_MIMES.has(normalized)
  )
}

/**
 * 图像台只接图片；视频台接视频（也允许图片，作为静帧素材）。
 *
 * R11 起视频台也接**音频**：分镜成片可以把每镜的配音一起带进剪辑台。
 * 图像台依旧不收音频 —— 这一条必须**显式**判：`mediaKindOf` 把音频归在 `other`，
 * 只按 kind 判断会让 photo 顺手放行（旧行为是拒绝的，组合闸门不能在这里变宽）。
 */
export function mimeAllowedForStudio(kind: StudioKind, mime: string): boolean {
  // 3D 导演台吃的是参考图，与图像台同一口径：收图片，不收音频，也不收视频。
  const imageOnly = kind === 'photo' || kind === 'director3d'
  if (isAudioMime(mime)) return !imageOnly
  const media = mediaKindOf(mime)
  if (imageOnly) return media === 'image' || media === 'other'
  return media === 'video' || media === 'image' || media === 'other'
}

/**
 * 文件名清洗：
 * - 去掉路径分隔符与 ..（防目录穿越）；
 * - 去掉控制字符和 Windows 保留字符；
 * - 压掉连续空白，限制长度 120 字符（保留扩展名）。
 */
export function sanitizeFileName(input: string, fallback = 'studio-export'): string {
  const raw = typeof input === 'string' ? input : ''
  // 只取最后一段
  const base = raw.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  if (!cleaned) return fallback
  if (cleaned.length <= 120) return cleaned
  const dot = cleaned.lastIndexOf('.')
  if (dot <= 0 || cleaned.length - dot > 12) return cleaned.slice(0, 120)
  const ext = cleaned.slice(dot)
  return cleaned.slice(0, 120 - ext.length) + ext
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/tiff': 'tiff',
  'image/bmp': 'bmp',
  'image/vnd.adobe.photoshop': 'psd',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/mpeg': 'mpg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'application/json': 'json',
  'text/plain': 'txt',
}

/** 统一格式标签：优先 MIME，其次扩展名，最后 bin。 */
export function formatOf(file: { type?: string; name?: string }): string {
  const byMime = EXT_BY_MIME[normalizeMime(file.type)]
  if (byMime) return byMime
  const name = file.name ?? ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase()
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext
  }
  return 'bin'
}

export function mimeForFormat(format: string): string {
  const found = Object.entries(EXT_BY_MIME).find(([, ext]) => ext === format)
  return found?.[0] ?? 'application/octet-stream'
}

export class StudioMediaError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'StudioMediaError'
    this.code = code
  }
}

/** 构造一个经过校验的 StudioFile。超限或类型不允许时抛 StudioMediaError。 */
export function toStudioFile(input: {
  blob: Blob
  name: string
  type?: string
  studio: StudioKind
}): StudioFile {
  const { blob, studio } = input
  const type = normalizeMime(input.type || blob.type)
  if (blob.size === 0) {
    throw new StudioMediaError('empty', '文件是空的，无法送进工作台')
  }
  if (blob.size > MAX_STUDIO_FILE_BYTES) {
    throw new StudioMediaError(
      'too-large',
      `文件 ${Math.round(blob.size / 1024 / 1024)}MiB 超过单文件上限 ${Math.round(
        MAX_STUDIO_FILE_BYTES / 1024 / 1024,
      )}MiB`,
    )
  }
  if (!isStudioMimeAllowed(type) || !mimeAllowedForStudio(studio, type)) {
    throw new StudioMediaError('mime', `工作台不接受这个类型：${type || '未知'}`)
  }
  return { blob, name: sanitizeFileName(input.name, `studio.${formatOf({ type, name: input.name })}`), type }
}

export function assertBatchSize(files: StudioFile[]): void {
  const total = files.reduce((sum, file) => sum + (file.blob?.size ?? 0), 0)
  if (total > MAX_STUDIO_BATCH_BYTES) {
    throw new StudioMediaError(
      'batch-too-large',
      `一次注入的素材总计 ${Math.round(total / 1024 / 1024)}MiB，超过上限 ${Math.round(
        MAX_STUDIO_BATCH_BYTES / 1024 / 1024,
      )}MiB`,
    )
  }
}

/** Blob → ArrayBuffer（用于体积统计/测试断言，不用于渲染）。 */
export async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error ?? new Error('read-failed'))
    reader.readAsArrayBuffer(blob)
  })
}

/**
 * ObjectURL 登记簿：保证任何路径（含卸载、异常）都能 revoke，
 * 同一 URL 只 revoke 一次。
 */
export class ObjectUrlRegistry {
  private readonly urls = new Map<string, Blob>()

  create(blob: Blob): string {
    const url = URL.createObjectURL(blob)
    this.urls.set(url, blob)
    return url
  }

  revoke(url: string | undefined): void {
    if (!url) return
    if (!this.urls.has(url)) return
    this.urls.delete(url)
    URL.revokeObjectURL(url)
  }

  revokeAll(): void {
    for (const url of [...this.urls.keys()]) this.revoke(url)
  }

  get size(): number {
    return this.urls.size
  }
}

/** 人类可读体积。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
