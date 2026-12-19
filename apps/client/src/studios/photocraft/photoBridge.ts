/**
 * 图像编辑台（PhotoCraft）页内受控适配器 —— 源码真身。
 *
 * 部署位置由 integrations/studios/build-bridges.mjs 转译到
 * apps/client/public/studios/photocraft/studio-bridge.js（不要手改生成物）。
 *
 * 上游 Web 版**没有**控制/命令 API（见上游 packaging/web/README.md 与 HOSTING.md），
 * 所以这里只做两件上游允许范围内的最小适配：
 *
 * 1. 素材注入：用合成的 dragenter/dragover/drop 事件把 File 投到 egui 画布
 *    （上游 wasm 里注册了 dragover/dragleave/drop 监听；浏览器端拖放是官方支持的打开方式）。
 *    投递成功后仍需用户在编辑器里确认；失败则提示用 File › Open 手动打开。
 * 2. 导出捕获：包装 URL.createObjectURL 记录编辑器产出的 Blob，并在它触发
 *    <a download> 下载时把 Blob 回传宿主。下载本身照旧发生，不改变上游行为。
 *
 * 不伪造任何能力：没有的菜单项、没有的 API，一律不提供按钮。
 */
import type { StudioImportResult } from '@/studios/types'

import {
  isStudioLanguage,
  readKernelLanguage,
  requestKernelLanguage,
  wakeKernelLanguage,
  writeKernelLanguage,
  type LanguageWindow,
} from '../language.js'

export const PHOTO_CHANNEL = 'huabu-studio'
export const PHOTO_PROTOCOL_VERSION = 1
export const PHOTO_CANVAS_ID = 'photocraft_canvas'
export const PHOTO_METHODS = ['hello', 'import', 'language.get', 'language.set']

export const PHOTO_LIMITATIONS = [
  '上游 Web 版没有控制/命令 API：无法从外部点它的菜单或调用工具，编辑动作必须由用户在画布上完成。',
  '打开文件走浏览器文件选择器 / 拖放；本集成用受控的合成 drop 事件投递素材，若编辑器未接收需用 File › Open 手动打开。',
  '保存与导出是浏览器下载；本集成捕获 createObjectURL 产生的 Blob 来回存，未捕获到的下载仍会正常落盘。',
  '偏好设置存在 iframe 自己的 localStorage，隐私模式下可能每次回到默认值。',
]

/** PhotoCraft 真正跑起来的判据：上游在应用启动后移除 #photocraft_loading。
 *  只看 canvas 存在是不够的——studio.html 静态里就有 canvas，此时 wasm 可能还没启动，
 *  这时投递素材会静默丢失。 */
export const PHOTO_IMPORT_READY_TIMEOUT_MS = 20000
export const PHOTO_BOOT_READY_TIMEOUT_MS = 180000

/**
 * blob-like 判定：跨 realm（父页面/另一个 frame 的 Blob、结构化克隆、OPFS File）
 * 时 `instanceof Blob` 会为 false，但对象本身完全可用。桥接只关心「能不能读出字节」。
 */
export function isBlobLike(value: unknown): value is Blob {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { size?: unknown; type?: unknown; slice?: unknown }
  return typeof candidate.size === 'number' && typeof candidate.slice === 'function'
}

export function isPhotoAppReady(doc: Document | undefined): boolean {
  if (!doc) return false
  if (!doc.getElementById(PHOTO_CANVAS_ID)) return false
  if (doc.getElementById('photocraft_loading')) return false
  return true
}

export async function waitForPhotoAppReady(
  doc: Document | undefined,
  timeoutMs: number,
  pollMs = 250,
): Promise<boolean> {
  if (isPhotoAppReady(doc)) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    if (isPhotoAppReady(doc)) return true
  }
  return isPhotoAppReady(doc)
}

export interface WireFile {
  blob: Blob
  name: string
  type: string
}

interface RequestMessage {
  ch: string
  v: number
  kind: 'request'
  id: string
  method: string
  params?: { files?: WireFile[] }
}

/**
 * 启动错误上报：模块图加载失败、wasm 实例化失败、egui 启动 panic 都可能只体现在
 * window 的 error / unhandledrejection 上（上游页面自己 catch 掉了一部分）。
 * 应用没就绪前把这些错误转成 notice 发给宿主，避免"无限 Loading、控制台又没日志"。
 */
export function installBootErrorReporter(options: {
  win: Window & typeof globalThis
  isReady: () => boolean
  emit: (message: string) => void
}): () => void {
  const { win, isReady, emit } = options
  let reported = false
  const report = (text: string) => {
    if (reported || isReady()) return
    reported = true
    emit(text)
  }
  const onError = (event: Event) => {
    const errorEvent = event as ErrorEvent
    report(`PhotoCraft 启动出错：${errorEvent.message || '未知脚本错误'}`)
  }
  const onRejection = (event: Event) => {
    const rejection = event as PromiseRejectionEvent
    const reason = rejection.reason as { message?: string } | string | undefined
    report(`PhotoCraft 启动被拒绝：${typeof reason === 'string' ? reason : reason?.message ?? String(reason)}`)
  }
  win.addEventListener('error', onError)
  win.addEventListener('unhandledrejection', onRejection)
  return () => {
    win.removeEventListener('error', onError)
    win.removeEventListener('unhandledrejection', onRejection)
  }
}

export interface PhotoBridgeOptions {
  win?: Window & typeof globalThis
  doc?: Document
  target?: Window
  post?: (message: unknown, to?: Window) => void
  /** 注入素材前等待应用真正启动的上限（默认 20s，测试可缩短） */
  importReadyTimeoutMs?: number
}

export interface DropInit {
  bubbles: boolean
  cancelable: boolean
  composed: boolean
  clientX: number
  clientY: number
  screenX: number
  screenY: number
  fileCount: number
}

/** 生成投递用的 DragEvent 初始化参数（抽出来便于测试坐标/文件数）。 */
export function buildDropInit(
  files: unknown[],
  rect?: { left: number; top: number; width: number; height: number } | null,
): DropInit {
  const cx = rect && Number.isFinite(rect.width) ? rect.left + rect.width / 2 : 0
  const cy = rect && Number.isFinite(rect.height) ? rect.top + rect.height / 2 : 0
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: cx,
    clientY: cy,
    screenX: cx,
    screenY: cy,
    fileCount: Array.isArray(files) ? files.length : 0,
  }
}

/** 把 File 投进运行中的 egui 画布。 */
export function injectFiles(
  doc: Document | undefined,
  files: File[],
  win: Window & typeof globalThis,
): StudioImportResult {
  const warnings: string[] = []
  const canvas = doc ? (doc.getElementById(PHOTO_CANVAS_ID) as HTMLCanvasElement | null) : null
  if (!canvas) throw new Error('找不到 PhotoCraft 画布（应用可能还没启动）')
  const DataTransferCtor = (win as unknown as { DataTransfer?: typeof DataTransfer }).DataTransfer
  if (typeof DataTransferCtor !== 'function') {
    throw new Error('当前浏览器不支持 DataTransfer，无法投递素材')
  }
  const transfer = new DataTransferCtor()
  for (const file of files) {
    if (file instanceof Blob) transfer.items.add(file)
    else warnings.push('跳过一条无效素材')
  }
  if (transfer.items.length === 0) throw new Error('没有可投递的素材')
  const rect =
    typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null
  const init = buildDropInit(files, rect)
  const DragEventCtor =
    (win as unknown as { DragEvent?: typeof DragEvent }).DragEvent ??
    (win as unknown as { Event: typeof Event }).Event
  for (const type of ['dragenter', 'dragover', 'drop']) {
    const eventObject = new DragEventCtor(type, { ...init, dataTransfer: transfer } as never)
    // jsdom / 非 DragEvent 环境：手动补 dataTransfer，保证监听方读得到文件
    if (!('dataTransfer' in eventObject) || (eventObject as Event & { dataTransfer?: unknown }).dataTransfer == null) {
      Object.defineProperty(eventObject, 'dataTransfer', { value: transfer })
    }
    canvas.dispatchEvent(eventObject)
  }
  return {
    accepted: transfer.files.length || transfer.items.length,
    method: 'synthetic-drop',
    warnings,
  }
}

export interface ExportCaptureOptions {
  win: Window & typeof globalThis
  doc: Document
  emit: (payload: { file: WireFile }) => void
  onNotice?: (message: string) => void
}

/**
 * 安装导出捕获。
 *
 * 上游用 createObjectURL(blob) → <a download> → click() 触发下载
 * （wasm 里有 __wbg_createObjectURL / __wbg_set_download）。这里记录 url→blob，
 * 并在点击时回传。下载行为保持原样。
 */
export function installExportCapture(options: ExportCaptureOptions): {
  supported: boolean
  objectUrlCount: () => number
  dispose: () => void
} {
  const { win, doc, emit, onNotice } = options
  const objectUrls = new Map<string, Blob>()
  const urlApi = (win.URL ?? (win as unknown as { webkitURL?: typeof URL }).webkitURL) as
    | typeof URL
    | undefined
  if (!urlApi || typeof urlApi.createObjectURL !== 'function') {
    onNotice?.('当前浏览器没有 createObjectURL，导出捕获不可用')
    return { supported: false, objectUrlCount: () => 0, dispose() {} }
  }
  const rawCreate = urlApi.createObjectURL
  const rawRevoke = urlApi.revokeObjectURL
  const originalCreate = rawCreate.bind(urlApi)
  const originalRevoke = rawRevoke?.bind(urlApi)
  let seq = 0

  urlApi.createObjectURL = (obj: Blob | MediaSource) => {
    const url = originalCreate(obj as Blob)
    // 跨 realm 的 Blob instanceof 会失败，必须用 blob-like 判定，否则导出会丢
    if (isBlobLike(obj)) objectUrls.set(url, obj)
    return url
  }
  if (originalRevoke) {
    urlApi.revokeObjectURL = (url: string) => {
      objectUrls.delete(url)
      originalRevoke(url)
    }
  }

  const captured = new WeakMap<Element, string>()

  const captureFromAnchor = (anchor: HTMLAnchorElement | null) => {
    if (!anchor) return
    const href = anchor.getAttribute('href') || anchor.href || ''
    if (!href.startsWith('blob:')) return
    const blob = objectUrls.get(href)
    if (!blob) return
    const download = anchor.getAttribute('download') || anchor.download || ''
    const name =
      download || `photocraft-export-${++seq}.${blob.type === 'image/jpeg' ? 'jpg' : 'png'}`
    if (captured.get(anchor) === href) return
    captured.set(anchor, href)
    emit({ file: { blob, name, type: blob.type || 'image/png' } })
  }

  const onClick = (eventObject: Event) => {
    const path = typeof eventObject.composedPath === 'function' ? eventObject.composedPath() : []
    const fromPath = path.find(
      (node): node is HTMLAnchorElement =>
        Boolean(node) && (node as Element).tagName === 'A',
    )
    const target = eventObject.target as Element | null
    const anchor =
      fromPath ?? ((target && target.closest ? target.closest('a') : null) as HTMLAnchorElement | null)
    if (!anchor) return
    // 上游的导出是「createObjectURL → 设置 href/download → click() → 立刻 revoke + 移除 anchor」。
    // 必须在事件派发的同步阶段（捕获阶段）就把 Blob 抓下来，否则等 setTimeout 时
    // objectUrls 里已经没有这条 URL，导出会丢。
    captureFromAnchor(anchor)
    // 兼底：少数路径先 click 再设置 href，等一个 tick 补一次（去重由 captured 保证）
    win.setTimeout(() => captureFromAnchor(anchor), 0)
  }

  doc.addEventListener('click', onClick, true)
  // rfd 的保存回退锚点也可能由脚本 click，兜一层巡检
  const sweep = win.setInterval(() => {
    captureFromAnchor(doc.getElementById('rfd-output') as HTMLAnchorElement | null)
  }, 1500)

  return {
    supported: true,
    objectUrlCount: () => objectUrls.size,
    dispose() {
      doc.removeEventListener('click', onClick, true)
      win.clearInterval(sweep)
      urlApi.createObjectURL = rawCreate
      if (rawRevoke) urlApi.revokeObjectURL = rawRevoke
      objectUrls.clear()
    },
  }
}

export interface PhotoBridgeHandle {
  announceReady: () => void
  capabilities: string[]
  dispose: () => void
}

/** 安装桥接（测试可注入 doc/win/post）。 */
export function installPhotoBridge(options: PhotoBridgeOptions = {}): PhotoBridgeHandle {
  const win = options.win ?? (window as Window & typeof globalThis)
  const doc = options.doc ?? document
  const target = options.target ?? win.parent
  // 同源（http/https/app://）时，发给父窗口必须点名 origin，绝不发 '*'；
  // 只有 file://（origin 为 "null"）才退化为 '*'，并且此时只能靠 source 校验，
  // 宿主会在界面上明示这是受限模式。
  const strictOrigin =
    typeof win.location?.origin === 'string' && win.location.origin !== 'null'
      ? win.location.origin
      : null
  const targetOrigin = strictOrigin ?? '*'
  const post =
    options.post ??
    ((message: unknown, to?: Window) => {
      const dest = to ?? target
      if (!dest || typeof dest.postMessage !== 'function') return
      dest.postMessage(message as never, targetOrigin)
    })

  let disposed = false
  const send = (message: unknown) => {
    if (!disposed) post(message)
  }
  const respond = (id: string, result: unknown) =>
    send({ ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'response', id, ok: true, result })
  const fail = (id: string, code: string, message: string) =>
    send({ ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'response', id, ok: false, error: { code, message } })
  const event = (name: string, payload?: unknown) =>
    send({ ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'event', name, payload })

  const stopBootReporter = installBootErrorReporter({
    win,
    isReady: () => isPhotoAppReady(doc),
    emit: (message) => event('notice', { level: 'error', message }),
  })

  const capture = installExportCapture({
    win,
    doc,
    emit: (payload) => {
      event('export-captured', payload)
      event('notice', { level: 'info', message: '已捕获导出文件，可在宿主里回存为画布素材' })
    },
    onNotice: (message) => event('notice', { level: 'warn', message }),
  })

  const capabilities: string[] = []
  const DataTransferCtor = (win as unknown as { DataTransfer?: typeof DataTransfer }).DataTransfer
  if (doc.getElementById(PHOTO_CANVAS_ID) && typeof DataTransferCtor === 'function') {
    capabilities.push('import.files')
  }
  if (capture.supported) capabilities.push('export.capture')

  const hello = () => ({
    studio: 'photo',
    version: '',
    appReady: isPhotoAppReady(doc),
    capabilities,
    methods: PHOTO_METHODS,
    limitations: [...PHOTO_LIMITATIONS],
  })

  const dispatch = async (method: string, params?: RequestMessage['params']) => {
    if (method === 'hello') return hello()
    if (method === 'import') {
      // 应用还没真正启动时投递 = 静默丢素材却回 accepted，必须挡掉并说清楚
      const ready = await waitForPhotoAppReady(doc, options.importReadyTimeoutMs ?? PHOTO_IMPORT_READY_TIMEOUT_MS)
      if (!ready) {
        throw new Error(
          'PhotoCraft 还在启动（画布已存在但应用未就绪）。这次没有投递素材；等编辑器界面出现后重试，或用它自己的 File › Open 打开。',
        )
      }
      const incoming = Array.isArray(params?.files) ? params.files : []
      const files: File[] = []
      const warnings: string[] = []
      for (const item of incoming) {
        if (!item || !isBlobLike(item.blob)) {
          warnings.push('跳过一条无效素材')
          continue
        }
        const name = typeof item.name === 'string' && item.name ? item.name : 'seed.png'
        const type = typeof item.type === 'string' && item.type ? item.type : item.blob.type
        files.push(new File([item.blob], name, { type: type || 'image/png' }))
      }
      if (files.length === 0) return { accepted: 0, method: 'none', warnings }
      const result = injectFiles(doc, files, win)
      return { ...result, warnings: [...warnings, ...result.warnings] }
    }
    if (method === 'language.get') {
      const kernel = readKernelLanguage('photo', win as LanguageWindow)
      return { language: kernel.language, kernel: kernel.kernel }
    }
    if (method === 'language.set') {
      const requested = (params as { language?: unknown } | undefined)?.language
      if (!isStudioLanguage(requested)) {
        throw new Error(`语言只能是 zh-CN 或 en，收到 ${String(requested)}`)
      }
      // 偏好文档先写：内核应用后由它自己持久化，下次启动直接是选中的语言。
      const written = writeKernelLanguage('photo', requested, win as LanguageWindow)
      const wake = wakeKernelLanguage(requested, win)
      if (!wake && !written.persisted) {
        // 既没有唤醒通道、又没有存储：这一帧之后不可能变，明确报错而不是假装切换成功。
        throw new Error('当前内核没有语言通道（派生构建未安装或存储被禁用），无法切换语言')
      }
      // 存储不可用时的兜底：唤醒钩子直接进内核，仍然本次会话生效（只是记不住）。
      requestKernelLanguage(requested, win as LanguageWindow)
      return { language: requested, kernel: written.kernel, persisted: written.persisted, woken: wake }
    }
    throw new Error(`不支持的桥接方法 ${method}`)
  }

  const onMessage = (eventObject: MessageEvent) => {
    if (disposed) return
    // source 必须严格等于父窗口（不接受 null / 其他窗口）
    if (!target || eventObject.source !== target) return
    // origin 必须符合：同源环境严格比对；file:// 只接受 "null"（Chromium 对 file 的取值）
    if (strictOrigin) {
      if (eventObject.origin !== strictOrigin) return
    } else if (eventObject.origin !== 'null' && eventObject.origin !== '') {
      return
    }
    const data = eventObject.data as RequestMessage | null
    if (!data || typeof data !== 'object') return
    if (data.ch !== PHOTO_CHANNEL || data.v !== PHOTO_PROTOCOL_VERSION) return
    if (data.kind !== 'request') return
    const id = typeof data.id === 'string' ? data.id : ''
    if (!id) return
    const method = typeof data.method === 'string' ? data.method : ''
    dispatch(method, data.params)
      .then((result) => respond(id, result))
      .catch((error: unknown) =>
        fail(id, 'bridge-error', error instanceof Error ? error.message : String(error)),
      )
  }

  win.addEventListener('message', onMessage as EventListener)

  return {
    announceReady: () => event('ready', { studio: 'photo', capabilities }),
    capabilities,
    dispose() {
      disposed = true
      capture.dispose()
      stopBootReporter()
      win.removeEventListener('message', onMessage as EventListener)
    },
  }
}

/** 在 iframe 里以模块加载时自动安装；测试环境（parent === window）不自动装。 */
export function autoInstallPhotoBridge(win?: Window): void {
  const w = win ?? (typeof window !== 'undefined' ? window : undefined)
  if (!w || !w.parent || w.parent === w) return
  const doc = w.document
  const bridge = installPhotoBridge({ win: w as Window & typeof globalThis, doc })
  const started = Date.now()
  const timer = w.setInterval(() => {
    if (isPhotoAppReady(doc)) {
      w.clearInterval(timer)
      bridge.announceReady()
    } else if (doc.getElementById('photocraft_loading') === null && Date.now() - started > PHOTO_BOOT_READY_TIMEOUT_MS) {
      w.clearInterval(timer)
    } else if (Date.now() - started > PHOTO_BOOT_READY_TIMEOUT_MS + 60000) {
      w.clearInterval(timer)
    }
  }, 250)
}


if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.parent && window.parent !== window) {
  autoInstallPhotoBridge(window)
}
