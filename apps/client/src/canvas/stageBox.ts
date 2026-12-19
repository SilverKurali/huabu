/**
 * 图片舞台的尺寸换算（纯算术，不碰 DOM）。
 *
 * 裁剪 / 标注 / 涂抹三个弹窗原来都是这么写的：`<img>` 按 `width:100%` 渲染，再由
 * `max-height: 420px + overflow: hidden` 决定用户能看见多少；覆盖层（canvas、
 * 选区框）却按舞台盒子铺满。于是位图盒子（原图宽高比）与 CSS 盒子（舞台宽高比）
 * 不是同一个矩形，指针换算的分母跟着错位 —— 竖图尤其明显：笔画会朝左上角甩。
 *
 * 这里把这套换算抽成纯函数，让三个弹窗用同一组数字：图片的 CSS 盒子、覆盖层的
 * 盒子、归一化分母三者同源。jsdom 没有布局引擎，只有这部分是可判的，所以它必须
 * 是纯的。
 */

export interface Size {
  width: number
  height: number
}

export interface Box extends Size {
  left: number
  top: number
}

export interface Point {
  x: number
  y: number
}

/** 保留两位小数：像素级够用，又能让断言写出字面量。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function usable(value: number | undefined | null): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * 等比装入 `box.width × cap` 后的渲染尺寸。
 *
 * 只缩不放：原图比舞台小时保持原尺寸，放大只会糊掉；`cap` 与 `box.height` 取小值
 * 作为高度上限，因为调用方给的 `box.height` 可能还没扣掉其它固定内容。
 * 任一入参非法（非有限、≤0）时返回 `{width: 0, height: 0}`，由调用方决定退回 CSS。
 */
export function fitViewport(natural: Size, box: Size, cap: number): Size {
  if (!usable(natural?.width) || !usable(natural?.height)) return { width: 0, height: 0 }
  if (!usable(box?.width) || !usable(box?.height) || !usable(cap)) return { width: 0, height: 0 }
  // 宽度由卡片给，高度取 cap 与 box.height 的小者（后者可能已被其它固定内容挤掉）
  const maxHeight = Math.min(box.height, cap)

  const scale = Math.min(1, box.width / natural.width, maxHeight / natural.height)
  if (!usable(scale)) return { width: 0, height: 0 }
  return { width: round2(natural.width * scale), height: round2(natural.height * scale) }
}

/**
 * 覆盖层相对舞台的偏移。
 *
 * 舞台盒子已经被设成 fit 盒子（宽高都等于它，且 `margin: 0 auto` 居中），所以
 * `stage.width === fit.width` 成立时结果恒为 `{left: 0, top: 0}`。这条不变量是
 * 「位图盒子 === 覆盖层盒子」的全部依据，测试里对竖图单独断言过。
 */
export function overlayRect(stage: Size, fit: Size): Box {
  const stageWidth = usable(stage?.width) ? stage.width : 0
  const stageHeight = usable(stage?.height) ? stage.height : 0
  const width = usable(fit?.width) ? fit.width : 0
  const height = usable(fit?.height) ? fit.height : 0
  return {
    left: round2(Math.max(0, (stageWidth - width) / 2)),
    top: round2(Math.max(0, (stageHeight - height) / 2)),
    width,
    height,
  }
}

/**
 * 指针位置 → 原图自然坐标。
 *
 * `point` 是相对覆盖层左上角的偏移（调用方减掉 `getBoundingClientRect()`），
 * `box` 是覆盖层的 CSS 尺寸（= fit 盒子），`natural` 是位图尺寸。
 * 因为覆盖层盒子与位图同宽高比，这里两轴同一个比例，1:1 由构造保证而不是靠测量。
 * 结果夹在 `[0, natural]`，拖到盒子外也不会产生负坐标或越界选区。
 */
export function pointToNatural(point: Point, box: Size, natural: Size): Point {
  const width = usable(box?.width) ? box.width : 0
  const height = usable(box?.height) ? box.height : 0
  const natW = usable(natural?.width) ? natural.width : 0
  const natH = usable(natural?.height) ? natural.height : 0
  if (!width || !height || !natW || !natH) return { x: 0, y: 0 }

  const x = Number.isFinite(point?.x) ? (point.x / width) * natW : 0
  const y = Number.isFinite(point?.y) ? (point.y / height) * natH : 0
  return {
    x: round2(Math.max(0, Math.min(natW, x))),
    y: round2(Math.max(0, Math.min(natH, y))),
  }
}
