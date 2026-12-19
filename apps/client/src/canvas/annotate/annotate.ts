/**
 * 图片标注：自由画笔涂抹 → 合并到原图 → 新 PNG。
 *
 * 纯前端、不调模型。画笔图层画在原图上（折线 stroke），保存时合并。
 */

export interface StrokePoint {
  x: number
  y: number
}

/**
 * drawStroke 只依赖这一组能力，测试可用最小 mock。
 *
 * `strokeStyle` 取 `CanvasRenderingContext2D['strokeStyle']`（`string | CanvasGradient |
 * CanvasPattern`）而不是 `string`：真实 2D 上下文这个属性就是那个联合类型，窄成 `string`
 * 会让"把真上下文传进来"在类型上不成立，调用方只能写 `ctx as unknown as StrokeContext`
 * 硬压过去——压过去之后方法名拼错、参数顺序颠倒、传 null 全都不再有检查。
 * 取宽之后真上下文**结构上直接可用**，一处断言都不需要；`drawStroke` 内部只往它写
 * `string`（写宽类型是安全的），从不读回，所以放宽不损失任何约束。
 */
export interface StrokeContext {
  strokeStyle: CanvasRenderingContext2D['strokeStyle']
  lineWidth: number
  lineCap: CanvasLineCap
  lineJoin: CanvasLineJoin
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  stroke(): void
}

/** 画一条折线 stroke（连续路径，圆头/圆角） */
export function drawStroke(
  ctx: StrokeContext,
  points: StrokePoint[],
  color: string,
  width: number,
): void {
  if (points.length === 0) return
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(points[0].x, points[0].y)
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].x, points[i].y)
  }
  ctx.stroke()
}

/**
 * 位图的最小能力集。字段与 lib.dom 的 `ImageBitmap` **完全一致**（`width` / `height` /
 * `close()`），因此它在结构上就是 `ImageBitmap`，可以直接当 `CanvasImageSource` 传给
 * `drawImage`，**不需要任何类型断言**——这层接口只是为了测试能注入假位图（jsdom 没有
 * `createImageBitmap`），不是为了绕类型。
 */
export interface BitmapLike {
  width: number
  height: number
  close(): void
}

export interface AnnotateDeps {
  createBitmap?: (blob: Blob) => Promise<BitmapLike>
  createCanvas?: () => HTMLCanvasElement
}

/** 把多笔标注画到原图上，合成 PNG */
export async function composeAnnotatedBlob(
  source: Blob,
  strokes: StrokePoint[][],
  color: string,
  width: number,
  deps: AnnotateDeps = {},
): Promise<Blob> {
  const createBitmap = deps.createBitmap ?? ((b) => createImageBitmap(b))
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))

  const bitmap = await createBitmap(source)
  try {
    const canvas = createCanvas()
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建 2D 画布')
    ctx.drawImage(bitmap, 0, 0)
    for (const stroke of strokes) {
      drawStroke(ctx, stroke, color, width)
    }
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!out) throw new Error('图片标注失败')
    return out
  } finally {
    bitmap.close()
  }
}
