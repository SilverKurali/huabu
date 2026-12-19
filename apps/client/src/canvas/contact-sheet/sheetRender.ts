import type { SheetLayout } from './sheetLayout'

/**
 * R20 拼合渲染层：把已解码的源图按版式画到一张新 canvas 上。
 *
 * 与 `gridSplit.ts` 一样留一个 `createCanvas` 注入口：jsdom 没有 canvas 实现，
 * 生产用 `document.createElement`，测试传一个记录调用的假 canvas —— 不引 canvas 依赖。
 */

export interface RenderedSheet {
  canvas: HTMLCanvasElement
  width: number
  height: number
}

export interface RenderSheetOptions {
  /** 测试注入：默认 `document.createElement('canvas')` */
  createCanvas?: () => HTMLCanvasElement
}

function defaultCreateCanvas(): HTMLCanvasElement {
  return document.createElement('canvas')
}

/**
 * 按 layout 把源图画到一张新 canvas 上。
 *
 * `images[i]` 必须对应 `layout.cells[i].sourceIndex` —— 调用方保证顺序一致；
 * 这里再对一次下标，错位直接抛错而不是画出一张顺序不对的图（那种错误肉眼极难发现）。
 *
 * 每格都用 9 参数 `drawImage`：`contain` 的居中留边已经由版式层算进 `x/y/width/height`，
 * 所以两种填充方式在渲染层是同一条路径，不必分叉。
 */
export function renderSheet(
  layout: SheetLayout,
  images: readonly CanvasImageSource[],
  background: string,
  options: RenderSheetOptions = {},
): RenderedSheet {
  const canvas = (options.createCanvas ?? defaultCreateCanvas)()
  canvas.width = layout.width
  canvas.height = layout.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器没有提供 2D 画布，暂时无法拼合')

  ctx.fillStyle = background
  ctx.fillRect(0, 0, layout.width, layout.height)

  for (const cell of layout.cells) {
    const image = images[cell.sourceIndex]
    if (!image) throw new Error(`第 ${cell.sourceIndex + 1} 张图没有加载成功，无法拼合`)
    ctx.drawImage(
      image,
      cell.crop.sx,
      cell.crop.sy,
      cell.crop.sw,
      cell.crop.sh,
      cell.x,
      cell.y,
      cell.width,
      cell.height,
    )
  }

  return { canvas, width: layout.width, height: layout.height }
}

/**
 * canvas → PNG Blob。
 *
 * `toBlob` 回调给 null 时必须 reject：那代表浏览器编码失败，把它当成功会得到一个
 * 0 字节的"图片"，上传后用户看到的是一张裂图，排查时完全看不出问题出在哪。
 */
export function sheetToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('图片编码失败，这张拼合结果没能生成，请重试'))
    }, 'image/png')
  })
}
