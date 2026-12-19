/**
 * R13 图片宫格切分：几何、源校验、选择、标题、源解码与 PNG 渲染。
 *
 * 这一层不渲染任何 UI，也不发网络请求：调用方（切分弹窗）负责按需取字节、
 * 持有 `<img>`/objectURL 生命周期，这里只做**纯判定**和**本地像素切分**。
 *
 * 几何是刻意的：边界一律 `floor(col * W / N)`、`floor(row * H / N)`，最后一格的
 * 右/下边界就是 W/H 本身。所以对任意 W、H（含 901×802 这种非整除尺寸）：
 * 每格至少 1 像素、相邻格子共用一条边界、整张图既无重叠也无丢边；
 * 每格都按原尺寸画进同尺寸 canvas，**不缩放**（缩放后的格子不是用户要的那一块）。
 */
import { blobToArrayBuffer } from '@/studios/media/files'

/** 允许的格型：先只做常用的四宫格 / 九宫格 */
export const GRID_SIZES = [2, 3] as const
export type GridSize = (typeof GRID_SIZES)[number]
/** 打开弹窗时的默认格型 */
export const DEFAULT_GRID_SIZE: GridSize = 2

/**
 * 源图体积上限：与服务端 `/api/upload/image` 一致（`MAX_IMAGE_MB = 10`）。
 * 超限不隐式缩放/压缩 —— 那样切出来的不是原图像素。
 */
export const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024
/** 源图单边上限（像素） */
export const MAX_SOURCE_IMAGE_EDGE = 8192
/** 源图总像素上限：16,777,216 */
export const MAX_SOURCE_IMAGE_PIXELS = 16_777_216
/** 单张格子 PNG 上限：同样按服务端 10MiB 卡，不放大 */
export const MAX_CELL_PNG_BYTES = 10 * 1024 * 1024
/** 节点标题最多保留的 Unicode 字符数：与素材中心 `LIBRARY_LABEL_LIMIT` 同值 */
export const GRID_TITLE_LIMIT = 128
/** 舞台可见高度上限（视口比例）：由 JS 换算成 px 后同时驱动布局与适配计算 */
export const STAGE_MAX_HEIGHT_RATIO = 0.46
/** 舞台最小高度（px）：视口极矮时也不至于压成一条线 */
export const STAGE_MIN_HEIGHT = 160

/** 源图允许的 MIME：与服务端 `IMAGE_TYPES` 的三种落库格式完全一致 */
const SOURCE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
/** 与服务端一致的别名归一（jpeg 的常见变体） */
const IMAGE_MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
}

export type GridCheck = { ok: true } | { ok: false; reason: string }

export type GridSplitErrorCode = 'dimensions' | 'decode' | 'canvas' | 'encode' | 'empty'

/** 切分过程中的硬错误：调用方按 code 分类展示，绝不假装成功 */
export class GridSplitError extends Error {
  readonly code: GridSplitErrorCode

  constructor(code: GridSplitErrorCode, message: string) {
    super(message)
    this.name = 'GridSplitError'
    this.code = code
  }
}

function normalizeMime(mime: string | undefined | null): string {
  return (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function isGridSize(value: unknown): value is GridSize {
  return value === 2 || value === 3
}

/** 按 Unicode 码点计数（`String.length` 数的是 UTF-16 码元，emoji 会算成 2） */
export function codePointLength(text: string): number {
  return Array.from(text).length
}

// ---------- 入口权限 ----------

export interface GridSplitNodeGateInput {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}

/**
 * 这个节点现在能不能做宫格切分。
 *
 * 只开放：image 节点 + 已有产物 + 没有在跑的任务（idle / succeeded）。
 * 其它状态显式白名单外一律不开 —— 拿一张上一轮的旧图去切，比没有入口更糟。
 */
export function canGridSplitNode(data: GridSplitNodeGateInput): GridCheck {
  if (data.kind !== 'image') return { ok: false, reason: '只有图片节点能做宫格切分' }
  if (!data.assetId) return { ok: false, reason: '这个图片节点还没有图片，先拿到一张图再切分' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再切分' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '图片正在生成中，等这张图出来再切分' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成图片再切分' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持宫格切分' }
}

// ---------- 显示矩形（选格叠层必须精确落在图像上） ----------

/** 舞台高度上限：`46vh` 换算成 px，并有最小值兜底 */
export function stageHeightCap(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return STAGE_MIN_HEIGHT
  return Math.max(STAGE_MIN_HEIGHT, Math.round(viewportHeight * STAGE_MAX_HEIGHT_RATIO))
}

export interface DisplayFitInput {
  /** 舞台可用宽度（现测量的布局宽） */
  containerWidth: number
  /** 舞台可用高度（`stageHeightCap`） */
  containerHeight: number
  /** 解码后的源图宽高 */
  imageWidth: number
  imageHeight: number
}

export interface DisplayFit {
  width: number
  height: number
}

/**
 * 源图在这个舞台里**实际显示**的矩形（等比 contain，不拉伸）。
 *
 * 为什么要算这块矩形：`object-fit: contain` 会在宽高比不匹配时留白，而选格叠层如果
 * 铺满整个舞台，格线就会落在留白上、三等分也就不再对应原图。这里把矩形算成整数像素，
 * 让 `<img>` 与叠层共用**同一个盒子**（叠层 `inset: 0` 跟着它），横/方/竖图都精确对齐。
 *
 * 非法输入返回 `0×0`（调用方据此不发布叠层，而不是画一块对不上的网格）。
 */
export function fitImageDisplay(input: DisplayFitInput): DisplayFit {
  const { containerWidth, containerHeight, imageWidth, imageHeight } = input
  const finite = [containerWidth, containerHeight, imageWidth, imageHeight].every(
    (value) => Number.isFinite(value) && value > 0,
  )
  if (!finite) return { width: 0, height: 0 }

  const scale = Math.min(containerWidth / imageWidth, containerHeight / imageHeight)
  let width = Math.max(1, Math.min(Math.round(imageWidth * scale), Math.floor(containerWidth)))
  let height = Math.max(1, Math.round((width * imageHeight) / imageWidth))
  if (height > containerHeight) {
    // 取整把高度顶出去了：反过来按高度回算宽度，保证两边都不越界
    height = Math.max(1, Math.floor(containerHeight))
    width = Math.max(1, Math.round((height * imageWidth) / imageHeight))
  }
  if (width > containerWidth) width = Math.max(1, Math.floor(containerWidth))
  return { width, height }
}

// ---------- 源校验 ----------

export interface SourceImageMetadataInput {
  /** `GET /api/assets/{id}` 响应的 content-type */
  mime: string
  bytes: number
}

export function checkSourceImageMetadata({ mime, bytes }: SourceImageMetadataInput): GridCheck {
  const normalized = normalizeMime(mime)
  const canonical = IMAGE_MIME_ALIASES[normalized] ?? normalized
  if (!SOURCE_IMAGE_MIMES.has(canonical)) {
    return {
      ok: false,
      reason: `这个素材不是可切分的图片（收到 ${normalized || '未知类型'}），只能处理 png / jpeg / webp`,
    }
  }
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { ok: false, reason: '这个图片素材是空文件，没有可切分的内容' }
  }
  if (bytes > MAX_SOURCE_IMAGE_BYTES) {
    return {
      ok: false,
      reason: `图片 ${(bytes / 1024 / 1024).toFixed(1)}MiB 超过 10MiB 上限，无法在本地切分`,
    }
  }
  return { ok: true }
}

export interface SourceImageDimensionsInput {
  width: number
  height: number
  size: GridSize
}

/**
 * 源图尺寸闸门：单边 <= 8192、总像素 <= 16,777,216，且 W/H 都不小于格数
 * （否则会切出 0 宽/0 高的格子）。超限明确拒绝，不做隐式缩放。
 */
export function checkSourceImageDimensions({ width, height, size }: SourceImageDimensionsInput): GridCheck {
  if (!isPositiveInteger(width) || !isPositiveInteger(height)) {
    return { ok: false, reason: `图片尺寸无效（${String(width)}×${String(height)}），无法切分` }
  }
  if (width > MAX_SOURCE_IMAGE_EDGE || height > MAX_SOURCE_IMAGE_EDGE) {
    return {
      ok: false,
      reason: `图片 ${width}×${height} 超过单边 ${MAX_SOURCE_IMAGE_EDGE} 像素上限，无法切分`,
    }
  }
  if (width * height > MAX_SOURCE_IMAGE_PIXELS) {
    return {
      ok: false,
      reason: `图片 ${width}×${height} 超过 ${MAX_SOURCE_IMAGE_PIXELS.toLocaleString('en-US')} 像素上限，无法切分`,
    }
  }
  if (!isGridSize(size)) {
    return { ok: false, reason: `不支持的格型（${String(size)}×${String(size)}），只提供 2×2 与 3×3` }
  }
  if (width < size || height < size) {
    return {
      ok: false,
      reason: `图片 ${width}×${height} 小于 ${size}×${size}，切分会得到 0 尺寸的格子`,
    }
  }
  return { ok: true }
}

// ---------- 几何 ----------

export interface CellRect {
  /** 0 起的格子索引：`row * size + col` */
  index: number
  /** 展示用格号：`index + 1`，从上到下、每行从左到右 */
  number: number
  row: number
  col: number
  x: number
  y: number
  width: number
  height: number
}

/**
 * 按整数 floor 边界切分整张解码后的图。
 *
 * 不变量：`sum(width * height) === W * H`；同一行相邻格子 `left.x + left.width === right.x`；
 * 最后一格 `x + width === W`、`y + height === H`。任何一条不满足都直接抛错，
 * 不返回一个"看起来差不多"的网格。
 */
export function gridCells(width: number, height: number, size: GridSize): CellRect[] {
  const check = checkSourceImageDimensions({ width, height, size })
  if (!check.ok) throw new GridSplitError('dimensions', check.reason)
  const cells: CellRect[] = []
  for (let row = 0; row < size; row += 1) {
    const y = Math.floor((row * height) / size)
    const bottom = Math.floor(((row + 1) * height) / size)
    for (let col = 0; col < size; col += 1) {
      const x = Math.floor((col * width) / size)
      const right = Math.floor(((col + 1) * width) / size)
      const index = row * size + col
      cells.push({ index, number: index + 1, row, col, x, y, width: right - x, height: bottom - y })
    }
  }
  return cells
}

// ---------- 选择 ----------

/** 归一选择：只保留本格型内的整数索引，去重并按格号升序 */
export function normalizeSelection(selection: readonly number[], size: GridSize): number[] {
  const total = size * size
  const kept = new Set<number>()
  for (const raw of selection) {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) continue
    if (raw < 0 || raw >= total) continue
    kept.add(raw)
  }
  return [...kept].sort((left, right) => left - right)
}

/** 切换一格：已选中则取消，否则加入；返回新的升序选择（不改原数组） */
export function toggleCell(selection: readonly number[], index: number, size: GridSize): number[] {
  const current = normalizeSelection(selection, size)
  const next = current.includes(index)
    ? current.filter((item) => item !== index)
    : [...current, index]
  return normalizeSelection(next, size)
}

export function selectAllCells(size: GridSize): number[] {
  return Array.from({ length: size * size }, (_, index) => index)
}

export function clearSelection(): number[] {
  return []
}

// ---------- 标题 ----------

/**
 * 新图片节点标题：`源标题 · 第 N 格`，整体不超过 128 码点。
 * 截断只发生在**基名**上：后缀始终完整保留，用户永远能看出这是第几格。
 */
export function gridNodeTitle(sourceTitle: string, cellNumber: number): string {
  const base = (sourceTitle ?? '').trim() || '图片'
  const suffix = ` · 第 ${cellNumber} 格`
  const room = GRID_TITLE_LIMIT - codePointLength(suffix)
  const clipped = Array.from(base).slice(0, Math.max(0, room)).join('')
  if (!clipped) return `第 ${cellNumber} 格`
  return `${clipped}${suffix}`
}

/** 上传文件名：去掉路径/控制字符，长度受控；只影响服务端文件名，不影响标题 */
export function gridFileName(title: string): string {
  const safe = (title || '宫格').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  return `${Array.from(safe || '宫格').slice(0, 60).join('')}.png`
}

// ---------- 格子 PNG ----------

/** 与图片上传服务端同样的魔数：PNG 头 8 字节 */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function hasPngMagic(blob: Blob): Promise<boolean> {
  // 复用工作台的 Blob 读取（浏览器有 arrayBuffer，jsdom 退回 FileReader），不引入新依赖
  const bytes = new Uint8Array(await blobToArrayBuffer(blob.slice(0, PNG_MAGIC.length)))
  return PNG_MAGIC.every((byte, index) => bytes[index] === byte)
}

/**
 * 格子能不能按「图片」上传：`image/png`、非空、<= 10MiB、内容真的是 PNG。
 * 服务端也会再验一次，这里提前拦是为了不白传一遍、也不让半张空图进批次。
 */
export async function checkCellPng(blob: Blob): Promise<GridCheck> {
  if (normalizeMime(blob?.type) !== 'image/png') {
    return { ok: false, reason: '切分出的格子不是 PNG 图片，无法作为图片保存' }
  }
  if (!Number.isFinite(blob.size) || blob.size <= 0) {
    return { ok: false, reason: '切分出的格子内容为空，没有可保存的画面' }
  }
  if (blob.size > MAX_CELL_PNG_BYTES) {
    return {
      ok: false,
      reason: `单个格子 ${(blob.size / 1024 / 1024).toFixed(1)}MiB 超过 10MiB 的图片上传上限，未上传（不做隐式压缩）`,
    }
  }
  if (!(await hasPngMagic(blob))) {
    return { ok: false, reason: '切分出的格子内容不是有效的 PNG 图片，未上传' }
  }
  return { ok: true }
}

// ---------- 源图解码 ----------

/** 一张已解码、可直接 drawImage 的源图；`release` 必须被调用（成功或失败都要） */
export interface DecodedGridSource {
  image: HTMLImageElement
  /** 解码后的正常朝向宽高（`naturalWidth/naturalHeight`，已含浏览器 EXIF 纠正） */
  width: number
  height: number
  release: () => void
}

export interface GridDecodeDeps {
  createImage?: () => HTMLImageElement
  createObjectUrl?: (blob: Blob) => string
  revokeObjectUrl?: (url: string) => void
}

function waitForImage(image: HTMLImageElement): Promise<void> {
  if (typeof image.decode === 'function') return image.decode()
  if (image.complete && image.naturalWidth > 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    image.addEventListener('load', () => resolve(), { once: true })
    image.addEventListener('error', () => reject(new Error('image-load-failed')), { once: true })
  })
}

/**
 * 按需把源 Blob 解码成 `<img>`。
 *
 * 用 `<img>` 而不是 `createImageBitmap`：浏览器对 `<img>` 的 `naturalWidth/naturalHeight`
 * 和 `drawImage` 都已经做了 EXIF 朝向纠正，切分的就是**解码后正常朝向**的那张图。
 * 任何失败路径都先把 objectURL 释放掉再抛错，不给调用方留悬挂句柄。
 */
export async function decodeGridSource(
  blob: Blob,
  deps: GridDecodeDeps = {},
): Promise<DecodedGridSource> {
  const createImage = deps.createImage ?? (() => document.createElement('img'))
  const createUrl = deps.createObjectUrl ?? ((value: Blob) => URL.createObjectURL(value))
  const revokeUrl = deps.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url))

  const url = createUrl(blob)
  let released = false
  const release = () => {
    if (released) return
    released = true
    revokeUrl(url)
  }

  const image = createImage()
  try {
    image.src = url
    await waitForImage(image)
    const width = Math.round(Number(image.naturalWidth) || 0)
    const height = Math.round(Number(image.naturalHeight) || 0)
    if (!isPositiveInteger(width) || !isPositiveInteger(height)) {
      throw new GridSplitError('decode', '这张图片解码后尺寸无效（0×0），无法切分')
    }
    return { image, width, height, release }
  } catch (error) {
    release()
    if (error instanceof GridSplitError) throw error
    throw new GridSplitError(
      'decode',
      '这张图片无法解码（可能是文件损坏或浏览器不支持这个格式），换一张图再试',
    )
  }
}

// ---------- 渲染格子 ----------

export interface GridSourceImage {
  image: CanvasImageSource
  width: number
  height: number
}

export interface GridCellImage {
  index: number
  number: number
  width: number
  height: number
  blob: Blob
}

export interface RenderCellInput {
  source: GridSourceImage
  rect: CellRect
  /** 测试/无 DOM 环境的注入口；生产默认 document.createElement('canvas') */
  createCanvas?: () => HTMLCanvasElement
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
 * 把源图的一块矩形按原尺寸画进同尺寸 canvas 并编码成 PNG。
 * 拒绝：拿不到 2D 上下文、drawImage 抛错、toBlob 返回 null —— 任何一种都不假装成功。
 */
export async function renderGridCell(input: RenderCellInput): Promise<GridCellImage> {
  const { source, rect } = input
  const canvas = (input.createCanvas ?? defaultCreateCanvas)()
  canvas.width = rect.width
  canvas.height = rect.height
  const context = canvas.getContext('2d')
  if (!context) throw new GridSplitError('canvas', '浏览器无法创建画布，这一格切不下来')
  try {
    // 九参 drawImage：源矩形一律整数边界，目标矩形 (0,0,同宽高) = 不拉伸
    context.drawImage(source.image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
  } catch {
    throw new GridSplitError(
      'decode',
      '这一格无法从源图画出来（图片可能已失效），关掉窗口重新打开再试',
    )
  }
  const blob = await toPngBlob(canvas)
  if (!blob) throw new GridSplitError('encode', '浏览器没能把这一格编码成 PNG，再试一次')
  return { index: rect.index, number: rect.number, width: rect.width, height: rect.height, blob }
}

export type RenderSelectionResult =
  | { ok: true; cells: GridCellImage[] }
  | { ok: false; reason: string; cancelled: boolean }

export interface RenderSelectionInput {
  source: GridSourceImage
  size: GridSize
  selection: readonly number[]
  createCanvas?: () => HTMLCanvasElement
  /** 关窗/选格变化/卸载：立刻停手，不在后台把整批格子跑完 */
  isCancelled?: () => boolean
  /** 进度（已完成格数 / 总数），用于"正在生成预览"的忙态文案 */
  onProgress?: (done: number, total: number) => void
}

/**
 * 只渲染**所选格子**，按格号升序。空选择、尺寸越界都明确拒绝。
 * 每一格开始前检查取消信号：取消后不再继续渲染剩下的格子。
 */
export async function renderSelectedCells(input: RenderSelectionInput): Promise<RenderSelectionResult> {
  const { source } = input
  const selection = normalizeSelection(input.selection, input.size)
  if (selection.length === 0) {
    return { ok: false, reason: '至少选择一格再预览切分', cancelled: false }
  }
  const dims = checkSourceImageDimensions({
    width: source.width,
    height: source.height,
    size: input.size,
  })
  if (!dims.ok) return { ok: false, reason: dims.reason, cancelled: false }

  const rects = gridCells(source.width, source.height, input.size)
  const cells: GridCellImage[] = []
  for (const [position, index] of selection.entries()) {
    if (input.isCancelled?.()) {
      return { ok: false, reason: '预览已取消', cancelled: true }
    }
    cells.push(await renderGridCell({ source, rect: rects[index], createCanvas: input.createCanvas }))
    input.onProgress?.(position + 1, selection.length)
  }
  return { ok: true, cells }
}

// ---------- 预览草稿（一次保存） ----------

export type GridPreviewState =
  | 'fresh'
  | 'saving'
  | 'saved'
  | 'partial'
  | 'upload-unknown'
  | 'insert-failed'
  | 'orphaned'

export interface GridPreviewDraft {
  size: GridSize
  /** 生成本草稿时的选择快照（升序索引），保存/失效判定都用它 */
  selection: number[]
  /** 按格号升序的格子 PNG */
  cells: GridCellImage[]
  /** 预览序号：迟到的 toBlob 结果靠它判断自己是否已被新预览替换 */
  seq: number
  state: GridPreviewState
}

export interface CreateGridPreviewInput {
  size: GridSize
  selection: readonly number[]
  cells: readonly GridCellImage[]
  seq: number
}

export function createGridPreview(input: CreateGridPreviewInput): GridPreviewDraft {
  return {
    size: input.size,
    selection: normalizeSelection(input.selection, input.size),
    cells: [...input.cells].sort((left, right) => left.number - right.number),
    seq: input.seq,
    state: 'fresh',
  }
}

/** 这份草稿还对应现在的格型与选择吗？选择/格型一变，旧预览就必须作废 */
export function isPreviewCurrent(
  draft: GridPreviewDraft | null | undefined,
  target: { size: GridSize; selection: readonly number[] },
): boolean {
  if (!draft || draft.state === 'saved') return false
  if (draft.size !== target.size) return false
  const next = normalizeSelection(target.selection, target.size)
  if (next.length !== draft.selection.length) return false
  return next.every((index, position) => draft.selection[position] === index)
}

/**
 * 同步占位：`fresh → saving` 成功后返回 true。
 * 双击/并发调用时第二个立刻拿到 false —— 不用等 React 重渲染的那一帧。
 */
export function claimPreview(draft: GridPreviewDraft): boolean {
  if (draft.state !== 'fresh') return false
  draft.state = 'saving'
  return true
}

/**
 * 保存结束。只有从 `saving` 出发才生效：
 * - `fresh` = 0 成功且服务端在提交前明确拒绝，允许同一批重试；
 * - 其它终态（saved / partial / upload-unknown / insert-failed / orphaned）不许再上传一次。
 */
export function releasePreview(draft: GridPreviewDraft, state: GridPreviewState): void {
  if (draft.state !== 'saving') return
  draft.state = state
}
