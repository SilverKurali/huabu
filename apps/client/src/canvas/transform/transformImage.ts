/**
 * 图片本地变换（旋转/镜像）：读 blob → 画到新 Canvas → 返回新 PNG blob。
 *
 * 纯前端、不调模型、不扣积分。用依赖注入（createBitmap/createCanvas）便于测试，
 * 生产环境走浏览器全局 `createImageBitmap` + `document.createElement('canvas')`。
 */

export type ImageTransform =
  | { op: 'rotate'; angle: 90 | 180 | 270 }
  | { op: 'mirror'; direction: 'h' | 'v' }

export interface BitmapLike {
  width: number
  height: number
  close: () => void
}

export interface TransformImageDeps {
  createBitmap?: (blob: Blob) => Promise<BitmapLike>
  createCanvas?: () => HTMLCanvasElement
}

/** 旋转 90°/270° 时宽高互换；180° 与镜像保持原尺寸 */
function outputSize(t: ImageTransform, width: number, height: number): { w: number; h: number } {
  if (t.op === 'rotate' && (t.angle === 90 || t.angle === 270)) {
    return { w: height, h: width }
  }
  return { w: width, h: height }
}

export async function transformImageBlob(
  blob: Blob,
  transform: ImageTransform,
  deps: TransformImageDeps = {},
): Promise<Blob> {
  const createBitmap = deps.createBitmap ?? ((b) => createImageBitmap(b))
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))

  const bitmap = await createBitmap(blob)
  try {
    const { width, height } = bitmap
    const { w, h } = outputSize(transform, width, height)

    const canvas = createCanvas()
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建 2D 画布')

    ctx.translate(w / 2, h / 2)
    if (transform.op === 'rotate') {
      ctx.rotate((transform.angle * Math.PI) / 180)
      ctx.drawImage(bitmap, -width / 2, -height / 2)
    } else {
      ctx.scale(transform.direction === 'h' ? -1 : 1, transform.direction === 'v' ? -1 : 1)
      ctx.drawImage(bitmap, -width / 2, -height / 2)
    }

    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!out) throw new Error('图片处理失败')
    return out
  } finally {
    bitmap.close()
  }
}

// ---------- 裁剪 ----------

/** 裁剪选区（图片像素坐标矩形） */
export interface CropRect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * 裁剪图片：把 ``rect`` 矩形区域画到新 Canvas → PNG blob。
 * 选区先 clamp 到图片范围内，避免 drawImage 越界画出一片空白。
 */
export async function cropImageBlob(
  blob: Blob,
  rect: CropRect,
  deps: TransformImageDeps = {},
): Promise<Blob> {
  const createBitmap = deps.createBitmap ?? ((b) => createImageBitmap(b))
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))

  const bitmap = await createBitmap(blob)
  try {
    const x = Math.max(0, Math.round(rect.x))
    const y = Math.max(0, Math.round(rect.y))
    const w = Math.max(1, Math.min(Math.round(rect.w), bitmap.width - x))
    const h = Math.max(1, Math.min(Math.round(rect.h), bitmap.height - y))

    const canvas = createCanvas()
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建 2D 画布')

    ctx.drawImage(bitmap, x, y, w, h, 0, 0, w, h)

    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!out) throw new Error('图片裁剪失败')
    return out
  } finally {
    bitmap.close()
  }
}
