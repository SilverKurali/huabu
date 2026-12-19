/**
 * 生成尺寸。
 *
 * 三条口径：
 * - 多角度机位 / 打光光位**沿用原图比例**：换机位或换光不应该改画幅，否则用户拿到的
 *   图和原图对不上，后续合成、比对都会错位；
 * - 全景是**严格固定比例**（球面 2:1、柱面 4:1），见 `imagePanorama.ts` 的
 *   `PANORAMA_MODES[].size`，不走这里的比例推算；
 * - 所有边长按 8 对齐（多数图像上游要求边长 8 对齐），并夹在 [256, 2048]。
 */

/** 长边目标像素：1024 足够看清机位/光位差异，又不至于让单张图太贵 */
export const PRESET_LONG_EDGE = 1024
export const MIN_EDGE = 256
export const MAX_EDGE = 2048

/** 取 8 的倍数，至少 8 */
export function snap8(value: number): number {
  return Math.max(8, Math.round(value / 8) * 8)
}

function clampEdge(value: number): number {
  return Math.min(MAX_EDGE, Math.max(MIN_EDGE, value))
}

/**
 * 按原图宽高比算一个尺寸字符串。
 *
 * 例：1920×1080 → 1024x576；1080×1920 → 576x1024；宽高非法 → 1024x1024。
 */
export function sourceAspectSize(width: number, height: number, longEdge = PRESET_LONG_EDGE): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return `${longEdge}x${longEdge}`
  }
  const target = clampEdge(snap8(longEdge))
  if (width >= height) {
    const w = target
    const h = clampEdge(snap8((target * height) / width))
    return `${w}x${h}`
  }
  const h = target
  const w = clampEdge(snap8((target * width) / height))
  return `${w}x${h}`
}
