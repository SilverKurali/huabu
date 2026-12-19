/**
 * R20 图片拼合（联系表）：版式几何。
 *
 * 纯函数：不碰 DOM、不碰 canvas、不发请求。调用方（弹窗）负责解码源图、
 * 持有 `<img>`/objectURL 生命周期，这里只回答"每张图落到输出的哪个矩形里"。
 *
 * 与 R13 宫格切分是**互逆**关系：那边把一张图切成 N 格，这边把 N 张图拼成一张。
 * 所以几何口径刻意与它对齐（单格边长固定、边界取整、不缩放源像素以外的内容）。
 */

/** 一次拼合最多几张：与分镜上限一致，再多一张联系表就没人看得清 */
export const MAX_SHEET_SOURCES = 9
/** 最少几张：一张图不叫拼合 */
export const MIN_SHEET_SOURCES = 2
/** 可选列数 */
export const SHEET_COLUMNS = [2, 3] as const
export type SheetColumns = (typeof SHEET_COLUMNS)[number]
/**
 * 单格目标边长（px）。
 *
 * 固定值而不是"按源图最大边长算"：联系表的用途是一眼扫完整组镜头，
 * 每格等大才能横向比较；跟着源图变会让一行里出现高低不齐的格子。
 */
export const CELL_EDGE = 512
/** 间距（px）：同一个值既当外边距也当内间距，四边留白一致 */
export const SHEET_GAPS = [0, 8, 16] as const
export const SHEET_BACKGROUNDS = ['#000000', '#ffffff', '#1a1a1a'] as const
/**
 * 输出画布边长上限。
 *
 * 当前 3 列 × 9 张 = 3 行，`3*512 + 4*16 = 1600`，离上限很远 —— 这条闸是给
 * 以后改 `CELL_EDGE` 或放开列数时留的：canvas 边长超过浏览器限制会直接画不出来，
 * 与其在渲染时抛一个看不懂的错，不如在版式阶段就给出中文原因。
 */
export const MAX_SHEET_EDGE = 4096

export interface SheetSource {
  id: string
  title: string
  /** 解码后的像素尺寸 */
  width: number
  height: number
}

export type SheetFit = 'cover' | 'contain'

export interface SheetLayoutInput {
  columns: SheetColumns
  gap: number
  fit: SheetFit
}

export interface SheetCell {
  sourceIndex: number
  /** 目标画布上的落位与尺寸（已含 cover/contain 的缩放结果） */
  x: number
  y: number
  width: number
  height: number
  /** 要画的源图区域（源图坐标系）：cover 是居中裁剩的那块，contain 是全图 */
  crop: { sx: number; sy: number; sw: number; sh: number }
}

export interface SheetLayout {
  columns: number
  rows: number
  /** 输出画布尺寸 */
  width: number
  height: number
  cells: SheetCell[]
}

export type SheetLayoutError =
  | { ok: false; code: 'too_few'; message: string }
  | { ok: false; code: 'too_many'; message: string; count: number }
  | { ok: false; code: 'too_large'; message: string; width: number; height: number }
  | { ok: false; code: 'empty_source'; message: string; index: number }

export type SheetLayoutResult = { ok: true; layout: SheetLayout } | SheetLayoutError

/**
 * 选中的节点 → 拼合顺序：`y` → `x` → `id`。
 *
 * 与 `storyboard-table/rows.ts` 的 `byCanvasOrder` 同一口径：画布上从上到下、
 * 从左到右，同位置时 id 兜底。两处各写一份规则，用户就会看到"分镜表里第 3 个镜头
 * 在拼合图里排第 5"这种自相矛盾，所以这里刻意不另造顺序。
 */
export function orderSources<T extends { position: { x: number; y: number }; id: string }>(
  nodes: readonly T[],
): T[] {
  return [...nodes].sort((a, b) => {
    if (a.position.y !== b.position.y) return a.position.y - b.position.y
    if (a.position.x !== b.position.x) return a.position.x - b.position.x
    return a.id.localeCompare(b.id)
  })
}

/**
 * 把一张源图缩放进 `CELL_EDGE` 见方的格子。
 *
 * 两种填充方式的差别只在"能不能裁掉/能不能放大"：
 * - `cover`（铺满裁切）：等比放大到**铺满**格子，超出的部分居中裁掉。允许放大，
 *   因为不放大就必然留边，那就不是"铺满"了；
 * - `contain`（完整留边）：等比缩到**装进**格子，`scale` 取 `min(1, …)` 封顶 ——
 *   小图不放大（放大只会糊，且用户选的"完整"里没有"变大"这一项）。
 */
function fitSource(
  source: SheetSource,
  index: number,
  x: number,
  y: number,
  fit: SheetFit,
): SheetCell {
  const w = source.width
  const h = source.height
  if (fit === 'contain') {
    const scale = Math.min(1, CELL_EDGE / w, CELL_EDGE / h)
    const drawW = Math.max(1, Math.round(w * scale))
    const drawH = Math.max(1, Math.round(h * scale))
    // 居中留边：不足一格的部分左右/上下平分
    return {
      sourceIndex: index,
      x: x + Math.floor((CELL_EDGE - drawW) / 2),
      y: y + Math.floor((CELL_EDGE - drawH) / 2),
      width: drawW,
      height: drawH,
      crop: { sx: 0, sy: 0, sw: w, sh: h },
    }
  }
  // cover：先算"铺满需要放大多少"，再反推能留下源图的哪一块
  const scale = Math.max(CELL_EDGE / w, CELL_EDGE / h)
  const sw = Math.min(w, CELL_EDGE / scale)
  const sh = Math.min(h, CELL_EDGE / scale)
  return {
    sourceIndex: index,
    x,
    y,
    width: CELL_EDGE,
    height: CELL_EDGE,
    crop: {
      sx: Math.floor((w - sw) / 2),
      sy: Math.floor((h - sh) / 2),
      sw: Math.max(1, Math.round(sw)),
      sh: Math.max(1, Math.round(sh)),
    },
  }
}

/**
 * 按 2/3 列把源图排成网格。
 *
 * 行数 = `ceil(n / columns)`；最后一行不足列数时**左对齐**，右侧留空 ——
 * 不拉伸占位（那会让最后一行格子比别的宽，整张图看起来是坏的）。
 */
export function planSheet(
  sources: readonly SheetSource[],
  input: SheetLayoutInput,
): SheetLayoutResult {
  if (sources.length < MIN_SHEET_SOURCES) {
    return {
      ok: false,
      code: 'too_few',
      message: `至少选 ${MIN_SHEET_SOURCES} 张图片才能拼合（现在 ${sources.length} 张）`,
    }
  }
  if (sources.length > MAX_SHEET_SOURCES) {
    return {
      ok: false,
      code: 'too_many',
      message: `一次最多拼 ${MAX_SHEET_SOURCES} 张图片（现在 ${sources.length} 张），请分批拼`,
      count: sources.length,
    }
  }
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]
    if (!(source.width > 0) || !(source.height > 0)) {
      return {
        ok: false,
        code: 'empty_source',
        message: `第 ${index + 1} 张图没有可用的像素尺寸，无法拼合`,
        index,
      }
    }
  }

  const columns = input.columns
  const gap = Math.max(0, Math.round(input.gap))
  const rows = Math.ceil(sources.length / columns)
  const width = columns * CELL_EDGE + (columns + 1) * gap
  const height = rows * CELL_EDGE + (rows + 1) * gap
  if (width > MAX_SHEET_EDGE || height > MAX_SHEET_EDGE) {
    return {
      ok: false,
      code: 'too_large',
      message: `拼合结果 ${width}×${height} 超过 ${MAX_SHEET_EDGE}px 上限，请减少列数或间距`,
      width,
      height,
    }
  }

  const cells: SheetCell[] = sources.map((source, index) => {
    const col = index % columns
    const row = Math.floor(index / columns)
    return fitSource(
      source,
      index,
      gap + col * (CELL_EDGE + gap),
      gap + row * (CELL_EDGE + gap),
      input.fit,
    )
  })

  return { ok: true, layout: { columns, rows, width, height, cells } }
}
