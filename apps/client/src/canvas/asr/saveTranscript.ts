import { createTextAsset } from '@/api/client'

/**
 * 转写结果的落盘出口 —— **全项目只有这一个函数决定"文字存到哪"**。
 *
 * 两条落盘路径：
 *   ① `asset`：把文字交给服务端存成文本素材，拿到 `asset_id`，由调用方写进节点的
 *      `data.assetId`。这条路与服务端识别（`apps/server/app/worker.py` 里的
 *      `save_asset(..., "txt")`）**落在同一个字段上**，所以下游（`canvas/inputs.ts` →
 *      `referenceIds` → `worker._load_references`）拿到的内容和付费路径完全一样。
 *   ② `local`：上传失败或文字超出服务端上限时的兜底 —— 触发一次 `.txt` 下载。
 *      用户的转写结果是坐着听完一段音频换来的，**任何理由都不许把它弄丢**，
 *      所以这里必须是"退化成能拿走一份"而不是"报错什么都没留下"。
 *
 * 为什么收敛到一个函数：调用方（面板）不该知道"存到哪"的细节，将来后端接口调整
 * 只改这里，`BrowserAsrAction` 与它的文案都不用跟着动。
 */

/** 面板里也要引用这个数字来讲清"为什么没传上去"，所以导出。 */
export const MAX_TRANSCRIPT_BYTES = 256 * 1024

/** 存成服务端素材。`assetId` 交给调用方写到节点上。 */
export interface SaveTranscriptAssetResult {
  mode: 'asset'
  assetId: string
  /** UTF-8 字节数，只是给日志/提示用，不是契约。 */
  bytes: number
}

/**
 * 只留在本机（已经交给浏览器下载）。
 *
 * `uploadError` 有值表示"本来该存成素材，但没成"：面板据此显示失败原因，
 * 同时保留文字与下载入口 —— 失败不等于把结果丢掉。
 */
export interface SaveTranscriptLocalResult {
  mode: 'local'
  /**
   * 有值只表示"浏览器已经把下载动作交出去了"，拿不到真实磁盘路径（浏览器不给）。
   * 这里给的是下载文件名，别在界面上说成"已保存到 X 盘"。
   */
  path?: string
  uploadError?: string
}

export type SaveTranscriptResult = SaveTranscriptAssetResult | SaveTranscriptLocalResult

export interface SaveTranscriptOptions {
  /** 下载文件名；缺省 `转写结果.txt`。会做一次清空路径分隔符与控制字符的处理。 */
  filename?: string
  /** 便于在 jsdom 里替换；缺省用全局 `URL`。 */
  createObjectUrl?: (blob: Blob) => string
  /** 便于在 jsdom 里替换；缺省用全局 `URL`。 */
  revokeObjectUrl?: (url: string) => void
  /** 便于在 jsdom 里替换；缺省用全局 `document`。 */
  doc?: Document
  /** 便于在测试里替换；缺省走真实端点 `createTextAsset`。 */
  createAsset?: (text: string) => Promise<{ asset_id: string; bytes?: number }>
  /**
   * 上传失败时是否退回本机下载，缺省 `true`。
   * 设成 `false` 只有一种合理场景：调用方自己已经有一份能拿走的副本。正常使用别关它。
   */
  fallbackToDownload?: boolean
}

const DEFAULT_FILENAME = '转写结果.txt'

/** UTF-8 字节数（服务端 256 KiB 上限是按字节算的，不是按字符）。 */
export function transcriptBytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  // 极端兜底：没有 TextEncoder 时用百分号编码反推字节数。
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}/gi, 'x').length
}

/**
 * 文件名清洗：去掉路径分隔符、Windows 保留字符和控制字符，再保证 `.txt` 结尾。
 * 单独抽出来是为了能测两个方向 —— 脏名字要被洗干净，干净名字不许被动。
 */
export function sanitizeTranscriptFilename(filename?: string): string {
  const raw = (filename ?? '').trim()
  if (!raw) return DEFAULT_FILENAME
  // 只取最后一段，避免 `../../etc/passwd` 这类名字被当成路径用。
  const base = raw.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return DEFAULT_FILENAME
  return cleaned.toLowerCase().endsWith('.txt') ? cleaned : `${cleaned}.txt`
}

/** 把文字按 `.txt` 交给浏览器下载（纯本机，不发请求）。返回下载文件名。 */
export function downloadTranscript(text: string, options: SaveTranscriptOptions = {}): string {
  const content = text.trim()
  if (!content) throw new Error('没有可保存的文字，先完成一次识别')
  const filename = sanitizeTranscriptFilename(options.filename)
  const doc = options.doc ?? document
  const createObjectUrl = options.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeObjectUrl =
    options.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url))
  // 带 BOM 的 UTF-8：Windows 记事本打开中文才不会乱码。
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = createObjectUrl(blob)
  const anchor = doc.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.click()
  // 立刻回收会让部分浏览器取消下载，放到下一轮任务里回收。
  setTimeout(() => revokeObjectUrl(url), 0)
  return filename
}

/** 把一次上传失败收敛成"能显示给人看"的一句话。 */
function uploadErrorMessage(error: unknown): string {
  const message = error instanceof Error && error.message.trim() ? error.message.trim() : ''
  return message || '存为素材失败（网络或服务端异常）'
}

/**
 * 把转写文字存下来：**先试服务端素材，存不上再退回本机下载**。
 *
 * 只有"没有文字"和"连兜底下载都被浏览器拒绝"这两种情况会抛错 —— 上传失败本身不抛，
 * 它返回 `mode: 'local'` + `uploadError`，让面板既能显示原因、又能保住文字与下载入口。
 */
export async function saveTranscript(
  text: string,
  options: SaveTranscriptOptions = {},
): Promise<SaveTranscriptResult> {
  const content = text.trim()
  if (!content) throw new Error('没有可保存的文字，先完成一次识别')
  const bytes = transcriptBytes(content)
  const createAsset = options.createAsset ?? createTextAsset

  let uploadError = ''
  if (bytes > MAX_TRANSCRIPT_BYTES) {
    // 明知道服务端会 400 就别发这一枪，也别让用户等一个必然失败的往返。
    uploadError = `转写结果有 ${Math.ceil(bytes / 1024)} KiB，超过服务端 ${MAX_TRANSCRIPT_BYTES / 1024} KiB 的上限，没有上传`
  } else {
    try {
      const asset = await createAsset(content)
      if (!asset?.asset_id) throw new Error('服务端没有返回素材 id')
      return { mode: 'asset', assetId: asset.asset_id, bytes }
    } catch (error) {
      uploadError = uploadErrorMessage(error)
    }
  }

  if (options.fallbackToDownload === false) throw new Error(uploadError)
  const filename = downloadTranscript(content, options)
  return { mode: 'local', path: filename, uploadError }
}
