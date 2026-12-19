/**
 * 局部重绘的**本地蒙版合成**降级方案（本文件是本项目新增，Toonflow `imageInpaint.ts` 的移植）。
 *
 * 为什么需要它：国内图片 API 基本没有 `mask` 参数（服务端 `generate` 只接受
 * prompt + reference_asset_ids），所以「只改选区」必须自己兜底：
 *
 * 1. 先做一张**红色涂抹标注图**（原图 + 用户涂抹），作为第二张参考图一起提交，
 *    用提示词告诉模型「红色只表示选区，别画进结果」；
 * 2. 生成结果回来后在 canvas 上合成，**严格保留选区外的原始像素**：
 *    - `destination-in` 画蒙版 → 只留下蒙版范围内的生成结果；
 *    - `destination-over` 画原图 → 选区外回填原像素；
 * 3. 导出 PNG 再上传，作为新节点产物。
 *
 * 这一步是纯前端、不引任何画布库（原生 Canvas 2D）。
 */
import { drawStroke, type StrokePoint } from '@/canvas/annotate/annotate'

/**
 * 固定前置说明。原文逐字保留——它是「不要把标注画进结果」的唯一保险，
 * 每次重绘都要放在提示词最前面。
 */
export const INPAINT_INSTRUCTION = '对父节点提供的第一张原图片进行局部重绘。'
  + '第二张图片是同一原图的标注图，红色涂抹标出了需要修改的区域；'
  + '红色仅用于指示选区，不要把标注画进结果。'
  + '只修改标注区域，保留原图的构图、尺寸比例和区域外内容，返回完整图片。'

/** 标注图上的涂抹颜色：纯红，且提示词里点名了「红色」 */
export const INPAINT_GUIDE_COLOR = '#ff0000'
/** 蒙版上的涂抹颜色：只看 alpha 通道，颜色本身无所谓 */
export const INPAINT_MASK_COLOR = '#ffffff'

/**
 * 把用户的重绘要求包进固定说明。
 *
 * 已经以该说明开头就原样返回（避免重复嵌套：用户可能拿着上一次的提示词再来一次）。
 */
export function buildInpaintPrompt(prompt: string): string {
  const text = prompt.trim()
  if (text.startsWith(INPAINT_INSTRUCTION)) return text
  return `${INPAINT_INSTRUCTION}\n\n重绘要求：\n${text}`
}

export interface InpaintDimensions {
  width: number
  height: number
}

export type InpaintCheck = { ok: true } | { ok: false; reason: string }

/**
 * 原图 / 蒙版 / 引导图必须**尺寸完全一致**。
 *
 * 不一致就拒绝，绝不拉伸：拉伸过的蒙版会让选区错位，结果是「改了旁边那块」——
 * 比直接报错难查得多。
 */
export function checkInpaintSizes(
  original: InpaintDimensions,
  mask: InpaintDimensions,
  guide: InpaintDimensions,
): InpaintCheck {
  const same = (a: InpaintDimensions, b: InpaintDimensions) =>
    a.width === b.width && a.height === b.height
  if (!same(original, mask)) {
    return {
      ok: false,
      reason: `蒙版尺寸 ${mask.width}×${mask.height} 与原图 ${original.width}×${original.height} 不一致，已拒绝（不做拉伸）`,
    }
  }
  if (!same(original, guide)) {
    return {
      ok: false,
      reason: `引导图尺寸 ${guide.width}×${guide.height} 与原图 ${original.width}×${original.height} 不一致，已拒绝（不做拉伸）`,
    }
  }
  return { ok: true }
}

/**
 * 蒙版里有任何不透明像素吗？
 *
 * 只看 alpha 通道（每 4 个字节的最后一个）。全透明 = 用户一笔都没涂，
 * 这种情况**绝不能发请求**（白花一次钱），调用方必须拿这个结果去拦。
 */
export function maskHasSelection(data: ArrayLike<number>): boolean {
  for (let index = 3; index < data.length; index += 4) {
    if ((data[index] ?? 0) > 0) return true
  }
  return false
}

/** 画笔粗细：按短边的比例算，保证大图上也不会细成一条线 */
export function maskStrokeWidth(dimensions: InpaintDimensions, ratio = 0.04): number {
  const shortEdge = Math.min(dimensions.width, dimensions.height)
  if (!Number.isFinite(shortEdge) || shortEdge <= 0) return 12
  return Math.max(6, Math.round(shortEdge * ratio))
}

export interface BitmapLike {
  width: number
  height: number
  close(): void
}

/** 可注入的画布/位图工厂：jsdom 没有 canvas，测试必须注入假的 */
export interface InpaintDeps {
  createBitmap?: (blob: Blob) => Promise<BitmapLike>
  createCanvas?: () => HTMLCanvasElement
}

function canvasToPng(canvas: HTMLCanvasElement, failure: string): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error(failure))
    }, 'image/png')
  })
}

/**
 * 生成蒙版 PNG（透明底 + 不透明涂抹），并顺带报告「是否一笔都没涂」。
 *
 * 蒙版和引导图用的是同一批笔迹，所以两者的覆盖范围必然一致——这是合成正确的前提。
 */
export async function composeMaskBlob(
  dimensions: InpaintDimensions,
  strokes: StrokePoint[][],
  width: number,
  deps: InpaintDeps = {},
): Promise<{ blob: Blob; empty: boolean }> {
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))
  const canvas = createCanvas()
  canvas.width = dimensions.width
  canvas.height = dimensions.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 2D 画布')
  for (const stroke of strokes) {
    drawStroke(ctx, stroke, INPAINT_MASK_COLOR, width)
  }
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  const empty = !maskHasSelection(pixels)
  const blob = await canvasToPng(canvas, '生成蒙版失败')
  return { blob, empty }
}

/**
 * 最终合成：选区用生成结果，选区外严格保留原图像素。
 *
 * 顺序不能反：
 * 1. 把生成结果铺满画布；
 * 2. `destination-in` 用蒙版裁掉选区外 → 只剩选区内的新像素；
 * 3. `destination-over` 把原图垫到下面 → 选区外重新露出原像素。
 *
 * 生成的图片尺寸可能和原图不同（上游按自己的档位出图），这里按原图尺寸拉伸绘制；
 * 蒙版则**必须**与原图同尺寸（`checkInpaintSizes` 已保证），否则选区会错位。
 */
export async function composeInpaintBlob(
  original: Blob,
  generated: Blob,
  mask: Blob,
  deps: InpaintDeps = {},
): Promise<Blob> {
  const createBitmap = deps.createBitmap ?? ((blob) => createImageBitmap(blob))
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))

  const originalBitmap = await createBitmap(original)
  let generatedBitmap: BitmapLike | null = null
  let maskBitmap: BitmapLike | null = null
  try {
    generatedBitmap = await createBitmap(generated)
    maskBitmap = await createBitmap(mask)
    // 蒙版必须与原图同尺寸（引导图在提交前已用 checkInpaintSizes 校验过）
    if (originalBitmap.width !== maskBitmap.width || originalBitmap.height !== maskBitmap.height) {
      throw new Error(
        `蒙版尺寸 ${maskBitmap.width}×${maskBitmap.height} 与原图 `
        + `${originalBitmap.width}×${originalBitmap.height} 不一致，已拒绝（不做拉伸）`,
      )
    }

    const canvas = createCanvas()
    canvas.width = originalBitmap.width
    canvas.height = originalBitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建 2D 画布')

    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(generatedBitmap, 0, 0, canvas.width, canvas.height)
    ctx.globalCompositeOperation = 'destination-in'
    ctx.drawImage(maskBitmap, 0, 0)
    ctx.globalCompositeOperation = 'destination-over'
    ctx.drawImage(originalBitmap, 0, 0)
    // 复位合成模式，避免画布被后续操作沿用成叠加态
    ctx.globalCompositeOperation = 'source-over'

    return await canvasToPng(canvas, '局部重绘合成失败')
  } finally {
    // 无论成功失败都释放位图，避免大图占住显存
    originalBitmap.close()
    generatedBitmap?.close()
    maskBitmap?.close()
  }
}

/**
 * 请求尺寸：沿用原图宽高比（按 8 对齐）。
 *
 * 重绘结果要盖回原图，比例必须一致；上游通常按传入 size 出图，所以这里直接给原图口径。
 */
export function inpaintRequestSize(dimensions: InpaintDimensions): string {
  const { width, height } = dimensions
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return '1024x1024'
  }
  const snap8 = (value: number) => Math.max(8, Math.round(value / 8) * 8)
  return `${snap8(width)}x${snap8(height)}`
}
