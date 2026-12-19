/**
 * 桌面端（Electron）降级通道：主进程落盘 → 渲染进程读回字节 → 当成一次导出。
 *
 * 什么时候用：生产包若以 file:// 载入（origin 为 "null"），iframe 里的工作台
 * 拿不到同源权限，页内 `createObjectURL` 捕获不可用。此时主进程会把工作台会话期间
 * 命中的媒体下载写到临时目录，并通过 preload 白名单把字节交给这里。
 *
 * 什么时候不用：页面在 app:// 或 http(s) 下同源时，页内捕获更精确，优先用它，
 * 这条通道保持关闭（setSession 不激活），主进程也不会拦下载。
 */
import { formatOf, MAX_STUDIO_FILE_BYTES, normalizeMime, sanitizeFileName } from '@/studios/media/files'
import type { StudioExportArtifact, StudioKind, StudioNotice } from '@/studios/types'

export interface DesktopExportEvent {
  path: string
  filename: string
  bytes?: number
}

export interface DesktopExportFailure {
  message?: string
}

export interface HuabuStudioBridge {
  platform?: string
  setSession?: (payload: { active: boolean; kind?: string }) => void
  onExport?: (callback: (event: DesktopExportEvent) => void) => () => void
  onExportFailed?: (callback: (event: DesktopExportFailure) => void) => () => void
  readExport?: (filePath: string) => Promise<ArrayBuffer | Uint8Array>
}

type BridgeHost = { huabuStudio?: HuabuStudioBridge }

/** 读取 preload 暴露的桥；浏览器里没有就是 undefined。 */
export function getDesktopBridge(host?: BridgeHost): HuabuStudioBridge | undefined {
  const source = host ?? (typeof window !== 'undefined' ? (window as unknown as BridgeHost) : undefined)
  const bridge = source?.huabuStudio
  if (!bridge || typeof bridge !== 'object') return undefined
  return bridge
}

/**
 * 把主进程交回的字节包装成 StudioExportArtifact。
 * 任何越界（空文件、超 512MB、无文件名）都返回 null，由调用方明确报错，不静默造产物。
 */
export function buildArtifactFromExport(params: {
  bytes: ArrayBuffer | Uint8Array
  filename: string
  studio: StudioKind
  sourceAssetIds?: string[]
}): StudioExportArtifact | null {
  const { bytes, filename, studio } = params
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.byteLength
  if (!size || size > MAX_STUDIO_FILE_BYTES) return null
  const copy = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const name = sanitizeFileName(filename, 'studio-export.bin')
  const type = normalizeMime(mimeForName(name))
  return {
    file: {
      blob: new Blob([new Uint8Array(copy)], { type: type || 'application/octet-stream' }),
      name,
      type: type || 'application/octet-stream',
    },
    studio,
    format: formatOf({ type, name }),
    sourceAssetIds: params.sourceAssetIds ?? [],
    note: `${studio}:desktop-download`,
  }
}

function mimeForName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'avif':
      return 'image/avif'
    case 'gif':
      return 'image/gif'
    case 'mp4':
      return 'video/mp4'
    case 'mov':
      return 'video/quicktime'
    case 'webm':
      return 'video/webm'
    case 'mkv':
      return 'video/x-matroska'
    case 'wav':
      return 'audio/wav'
    case 'mp3':
      return 'audio/mpeg'
    case 'zip':
      return 'application/zip'
    default:
      return 'application/octet-stream'
  }
}

export interface DesktopFallbackOptions {
  kind: StudioKind
  sourceAssetIds?: string[]
  onArtifact: (artifact: StudioExportArtifact) => void
  onNotice?: (notice: StudioNotice) => void
  bridge?: HuabuStudioBridge
}

/**
 * 注册降级导出回存。返回清理函数：必须调用，否则主进程会继续拦截该窗口的媒体下载。
 */
export function registerDesktopExportFallback(options: DesktopFallbackOptions): () => void {
  const bridge = options.bridge ?? getDesktopBridge()
  if (!bridge?.onExport || !bridge?.readExport) return () => {}

  bridge.setSession?.({ active: true, kind: options.kind })

  const unsubscribe = bridge.onExport(async (event) => {
    try {
      const bytes = await bridge.readExport!(event.path)
      const artifact = buildArtifactFromExport({
        bytes,
        filename: event.filename,
        studio: options.kind,
        sourceAssetIds: options.sourceAssetIds,
      })
      if (!artifact) {
        options.onNotice?.({ level: 'warn', message: '导出文件为空或超出上限，已忽略' })
        return
      }
      options.onArtifact(artifact)
    } catch (error) {
      options.onNotice?.({
        level: 'warn',
        message: `读回导出文件失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  })

  const unsubscribeFailed = bridge.onExportFailed?.((event) => {
    options.onNotice?.({ level: 'warn', message: event.message || '导出下载未完成' })
  })

  return () => {
    unsubscribe?.()
    unsubscribeFailed?.()
    bridge.setSession?.({ active: false })
  }
}
