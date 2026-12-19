/**
 * 拖入 / 粘贴素材的分类与上传编排。
 *
 * 白名单与后端 `apps/server/app/routers/upload.py` 严格对齐：
 * 图片 PNG/JPEG/WebP、音频 MP3/WAV、视频 MP4/MOV/WebM，外加纯文本文档
 * （TXT/MD/CSV/SRT…，见 `DOC_EXT`，对应 `POST /api/upload/document`）。
 * 后端不收的格式（gif / m4a / aac / ogg / docx …）在这里就拦下来并给中文原因，
 * 不先上传再等 415 —— 那会让用户以为"拖进来了"其实什么都没成。
 *
 * 编排逻辑单独放这里（不依赖 React、不依赖 store）：
 * 目的是让"多文件异步上传期间切了画布/换了账号"这件事有唯一一处判定。
 */
export type MediaKind = 'image' | 'audio' | 'video'

/**
 * 拖进画布时**可能**出现的一类：媒体三类 + 纯文本文档。
 *
 * 单独起名而不是把 `document` 塞进 `MediaKind`：素材库那边（`media-library`）的
 * `MediaKind` 只有 image/audio/video，它复用 `classifyMedia`。文档不是素材库的
 * `kind`（`LIBRARY_KINDS` 也不含 text），混进 MediaKind 会让素材库那条路
 * 也"认识"文档——那是没做过的功能。
 */
export type DropKind = MediaKind | 'document'

const MIME: Record<string, MediaKind> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'audio/mpeg': 'audio',
  'audio/mp3': 'audio',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/wave': 'audio',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/webm': 'video',
}

/**
 * 后端明确支持的 MIME 别名 → 规范 MIME。
 * 上传前会重建成规范 MIME 的 File，字节不变（否则后端按 content_type 精确匹配会 415）。
 */
const MIME_ALIAS: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'video/x-m4v': 'video/mp4',
  'application/mp4': 'video/mp4',
  'video/mp4;codecs=avc1': 'video/mp4',
  'video/mp4; codecs=avc1': 'video/mp4',
}

/** MIME 缺失时才用的扩展名回退（与白名单一致，不做额外宽容） */
const EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
}

/**
 * 纯文本文档的扩展名白名单。
 *
 * **必须与后端 `document_formats.TEXT_FORMATS` 保持一致**，且这里判定「文档」是
 * **扩展名优先**（不像图片/音视频那样 MIME 优先）：浏览器对 `.txt` 常给空 MIME、
 * 对 `.md` 有时给 `application/octet-stream`、对 `.srt` 给 `application/x-subrip`，
 * 按 MIME 判会把大半剧本挡在门外。真正的"是不是文本"由后端的魔数+解码兜底。
 */
const DOC_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'log', 'rst', 'adoc', 'srt', 'vtt', 'ass', 'ssa',
])

/**
 * 二进制文档的扩展名（与后端 `document_formats.DOCUMENT_FORMATS` 一致）。
 *
 * 这一版读不了（要在服务端做文本抽取，见阶段 2），但**必须认得出来**：直接把
 * ``剧本.docx`` 报一句"不支持这个格式"，用户不知道该改成什么；说"另存为 txt/md"
 * 才是能执行的下一步。
 */
const BINARY_DOC_EXT = new Set([
  'doc', 'docx', 'docm', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ppt', 'pps', 'pot',
  'pptx', 'pptm', 'ppsx', 'ppsm', 'odt', 'ods', 'odp', 'rtf', 'epub', 'pdf',
])

/** 与后端上限一致（MB） */
export const SIZE_LIMIT_MB: Record<MediaKind, number> = {
  image: 10,
  audio: 25,
  video: 512,
}

/** 与后端 `MAX_DOC_MB` 一致：5MB 纯文本约 250 万字，一集剧本的几十倍 */
export const DOC_SIZE_LIMIT_MB = 5

export const KIND_LABEL: Record<MediaKind, string> = {
  image: '图片（PNG/JPEG/WebP）',
  audio: '音频（MP3/WAV）',
  video: '视频（MP4/MOV/WebM）',
}

export const DOC_KIND_LABEL = '文档（TXT/MD/CSV/SRT 等纯文本）'

export const UNSUPPORTED_MESSAGE =
  '只支持图片 PNG/JPEG/WebP、音频 MP3/WAV、视频 MP4/MOV/WebM，以及 TXT/MD/CSV/SRT 等纯文本文档；其它格式后端没有上传入口'

export interface MediaDecision {
  kind: MediaKind
  /** 规范化后的 MIME（后端按它精确匹配） */
  mime: string
  /** 必要时重建的 File：内容字节完全相同，只是 content-type 换成规范值 */
  file: File
}

export type ClassifyResult = { ok: true; decision: MediaDecision } | { ok: false; reason: string }

export interface DocumentDecision {
  kind: 'document'
  mime: 'text/plain'
  file: File
}

export type DropDecision =
  | { ok: true; decision: MediaDecision | DocumentDecision }
  | { ok: false; reason: string }

function extOf(name: string): string {
  const lower = (name ?? '').toLowerCase()
  return lower.includes('.') ? lower.split('.').pop() ?? '' : ''
}

/**
 * 判定一个文件能不能传、按什么类型传。
 *
 * 规则（用户要求）：
 * - MIME 明确且在白名单内 → 用它；
 * - MIME 是已知别名 → 规范化后使用；
 * - MIME 为空/缺失 → 退回扩展名；
 * - MIME 明确但不在白名单（例如 image/gif）→ **直接拒绝**，不拿扩展名硬猜，
 *   否则一个伪装成 .png 的 gif 会先上传再被后端拒。
 */
export function classifyMedia(file: File): ClassifyResult {
  const rawMime = (file.type ?? '').trim().toLowerCase()

  if (rawMime) {
    const normalized = MIME_ALIAS[rawMime] ?? rawMime
    const kind = MIME[normalized]
    if (!kind) return { ok: false, reason: `${UNSUPPORTED_MESSAGE}（收到 ${rawMime}）` }
    const decision: MediaDecision = {
      kind,
      mime: normalized,
      file: normalized === rawMime ? file : rebuild(file, normalized),
    }
    return { ok: true, decision }
  }

  const byExt = EXT[extOf(file.name ?? '')]
  if (!byExt) return { ok: false, reason: `${UNSUPPORTED_MESSAGE}（无法识别的扩展名）` }
  const kind = MIME[byExt]
  return { ok: true, decision: { kind, mime: byExt, file: rebuild(file, byExt) } }
}

/**
 * 拖进画布时的判定：先看是不是纯文本文档（**扩展名优先**），否则走媒体那套。
 *
 * 文档按扩展名判定的理由：浏览器对 `.txt` 常给空 MIME、对 `.md` 有时给
 * ``application/octet-stream``、对 `.srt` 给 ``application/x-subrip``——按 MIME 判会把
 * 大半剧本挡在门外。MIME 一律送 ``text/plain``：后端 ``upload_document`` 用
 * ``mime_override`` 统一成 ``text/plain; charset=utf-8``，认格式靠扩展名与魔数双检。
 */
export function classifyDrop(file: File): DropDecision {
  const ext = extOf(file.name ?? '')
  if (DOC_EXT.has(ext)) {
    return {
      ok: true,
      decision: { kind: 'document', mime: 'text/plain', file: rebuild(file, 'text/plain') },
    }
  }
  if (BINARY_DOC_EXT.has(ext)) {
    return { ok: false, reason: `.${ext} 这类二进制文档这一版还不能读；请另存为 txt/md 后再拖进来` }
  }
  return classifyMedia(file)
}

function rebuild(file: File, mime: string): File {
  // 只换 content-type，不改字节；File 构造可能不可用（极端环境）时原样返回
  try {
    return new File([file], file.name, { type: mime })
  } catch {
    return file
  }
}

/** 兼容旧调用：只关心类型时用这个 */
export function classifyFile(file: { type?: string; name?: string }): MediaKind | null {
  const result = classifyMedia(file as File)
  return result.ok ? result.decision.kind : null
}

export interface AssetDropBind {
  /** 发起上传时的服务器 + 用户，用于判断中途有没有换号/换服务器 */
  session: string
  canvasId: string
}

export interface AssetDropResult {
  inserted: number
  /** 被跳过的文件名 + 原因 */
  skipped: { name: string; reason: string }[]
  /** 中途切走：已上传的不插入，后续不再上传 */
  aborted: boolean
  /**
   * 文档导入时给用户看的一句话（字数、提示词只填了前 4000 字）。
   *
   * 只有 `dropAssets` 填得出这个数——它需要上传响应里的 `chars`，而 `runAssetDrop`
   * 只拿到 assetId。放在结果里而不是在组件里另行计算，是为了让"上传发现的事实"
   * 与"插入的事实"在同一个返回对象里，不会各说一套。
   */
  documentNote?: string
}

/**
 * 逐个上传并按顺序插入。
 *
 * 关键约束：每次 await 之后都要重新确认 isCurrent()。上传可能耗时数十秒，
 * 期间切了画布/换了账号，绝不能把素材插到新画布或别人的账号下。
 */
export async function runAssetDrop(options: {
  files: File[]
  bind: AssetDropBind
  upload: (kind: DropKind, file: File) => Promise<string>
  isCurrent: (bind: AssetDropBind) => boolean
  insert: (kind: DropKind, assetId: string, index: number) => void
  maxFiles?: number
}): Promise<AssetDropResult> {
  const { files, bind, upload, isCurrent, insert } = options
  const limit = options.maxFiles ?? 10
  const result: AssetDropResult = { inserted: 0, skipped: [], aborted: false }

  if (files.length > limit) {
    for (const file of files.slice(limit)) {
      result.skipped.push({ name: file.name, reason: `一次最多 ${limit} 个文件` })
    }
  }

  for (const file of files.slice(0, limit)) {
    if (!isCurrent(bind)) {
      result.aborted = true
      break
    }
    const classified = classifyDrop(file)
    if (!classified.ok) {
      result.skipped.push({ name: file.name, reason: classified.reason })
      continue
    }
    const { kind, mime, file: normalized } = classified.decision
    const limitMb = kind === 'document' ? DOC_SIZE_LIMIT_MB : SIZE_LIMIT_MB[kind]
    const label = kind === 'document' ? DOC_KIND_LABEL : KIND_LABEL[kind]
    if (file.size > limitMb * 1024 * 1024) {
      // 体积问题在本地就能判，没必要把 20MB 传上去再吃 413
      result.skipped.push({
        name: file.name,
        reason: `${label}单文件上限 ${limitMb}MB，这个文件约 ${Math.ceil(file.size / 1024 / 1024)}MB`,
      })
      continue
    }

    let assetId: string
    try {
      assetId = await upload(kind, normalized)
    } catch (error) {
      result.skipped.push({
        name: file.name,
        reason: error instanceof Error && error.message ? error.message : `上传失败（${mime}）`,
      })
      continue
    }
    if (!isCurrent(bind)) {
      // 上传成功但人已经切走：不插入任何画布，避免素材落到错误的地方
      result.aborted = true
      break
    }
    insert(kind, assetId, result.inserted)
    result.inserted++
  }

  return result
}
