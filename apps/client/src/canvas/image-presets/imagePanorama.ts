/**
 * 全景：把一张普通照片延展成「可贴到球体/圆柱内壁的全景纹理」。
 *
 * 移植自 Toonflow `packages/nodes/imageNode/src/imagePanorama.ts`。原文只有两个能力：
 * 1. `getPanoramaViews` —— 算一组拍摄视角（单张 / 4 张 / 12 张）的 yaw/pitch；
 * 2. `buildPanoramaPrompt` —— 球面 720°（严格 2:1）与柱面 360°（严格 4:1）的提示词。
 *
 * 本项目一次生成一张图，`getPanoramaViews` 不驱动多张采集，而是给 UI 提供
 * 「这张全景覆盖了哪些视角」的说明（让用户知道 12 张球面 = 4 列 × 3 行，含天顶天底）。
 */

/** 球面（equirectangular 720°，2:1） / 柱面（360°，4:1） */
export type PanoramaMode = 'sphere' | 'cylinder'

/** 视角数量档位：1 张单视点 / 4 张环视 / 12 张含俯仰 */
export type PanoramaViewCount = 1 | 4 | 12

export interface PanoramaView {
  /** 水平角，[0, 360) */
  yaw: number
  /** 俯仰角，[-85, 85] */
  pitch: number
  /** UI 上的短标签 */
  label: string
}

export interface PanoramaModeInfo {
  id: PanoramaMode
  label: string
  hint: string
  /** 画幅比例（严格）：球面 2:1、柱面 4:1 */
  ratio: string
  /** 传给 generate 的尺寸：比例必须严格，所以这里直接给死 */
  size: string
}

export const PANORAMA_MODES: readonly PanoramaModeInfo[] = [
  {
    id: 'sphere',
    label: '球面 720°',
    hint: '等距柱状投影，覆盖完整天顶天底，严格 2:1',
    ratio: '2:1',
    size: '2048x1024',
  },
  {
    id: 'cylinder',
    label: '柱面 360°',
    hint: '水平一整圈，不含天顶天底，严格 4:1',
    ratio: '4:1',
    size: '2048x512',
  },
]

/** 取模式信息（未知模式按球面兜底） */
export function panoramaModeInfo(mode: PanoramaMode): PanoramaModeInfo {
  return PANORAMA_MODES.find((item) => item.id === mode) ?? PANORAMA_MODES[0]!
}

/** 角度归一到 [0, 360) */
function normalizeTo360(value: number): number {
  if (!Number.isFinite(value)) return 0
  return ((value % 360) + 360) % 360
}

/** 俯仰角限制在 [-85, 85]：留 5° 余量，避免 90° 时画面退化成一个点 */
function clampPitch(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(85, Math.max(-85, value))
}

/**
 * 一组拍摄视角。
 *
 * - 列数：柱面 12 张时铺满 12 列（每列 30°），其余情况 4 列（每列 90°）；
 * - 1 张时不分列，直接用起始 yaw；
 * - 球面 12 张时按 4 列 × 3 行铺，行俯仰依次 45° / 0° / -45°（覆盖上中下三段）；
 * - 其余情况俯仰统一用传入值。
 */
export function getPanoramaViews(
  mode: PanoramaMode,
  count: PanoramaViewCount,
  yaw = 0,
  pitch = 0,
): PanoramaView[] {
  const columns = count === 12 && mode === 'cylinder' ? 12 : 4
  const startYaw = normalizeTo360(yaw)
  const basePitch = clampPitch(pitch)
  const views: PanoramaView[] = []
  for (let index = 0; index < count; index += 1) {
    const offset = count === 1 ? 0 : (index % columns) * (360 / columns)
    const viewYaw = normalizeTo360(startYaw + offset)
    const viewPitch = mode === 'sphere' && count === 12
      ? clampPitch(45 - Math.floor(index / 4) * 45)
      : basePitch
    views.push({
      yaw: viewYaw,
      pitch: viewPitch,
      label: `${Math.round(viewYaw)}° / ${viewPitch > 0 ? '+' : ''}${Math.round(viewPitch)}°`,
    })
  }
  return views
}

/**
 * 全景提示词。
 *
 * 三段结构：
 * 1. 沿用参考图重建同一环境（保持场景身份、主体、材质、颜色、光照、风格，未见的
 *    部分要一致地推断出来）；
 * 2. 严格画幅：球面 720° 等距柱状 2:1（含天顶天底、地平线垂直居中、左右边缘无缝），
 *    柱面 360° 4:1（同结构，但不含天顶天底）；
 * 3. 禁止项：分格 / 网格 / 边框 / 接缝 / 标签 / 文字 / 水印 / 相机 / 界面控件，
 *    以及 little-planet、鱼眼、全景查看器截图。
 *
 * 原文的 `reference image {{ref 1}}` 是 Toonflow 自己的占位符语法，本项目服务端
 * 不解析（参考图走 reference_asset_ids），这里改成自然语言。
 */
export function buildPanoramaPrompt(mode: PanoramaMode): string {
  const sphere = mode === 'sphere'
  const projection = sphere
    ? 'Output a 720-degree full spherical panorama as one equirectangular image with a strict 2:1 aspect ratio, '
      + 'covering 360 degrees of longitude and 180 degrees of latitude. '
      + 'Include the complete zenith and nadir, with the horizon vertically centered. '
      + 'The left and right edges must join seamlessly. '
      + 'This must be a flat equirectangular texture ready to map onto the inside of a sphere.'
    : 'Output a 360-degree cylindrical panorama as one continuous image with a strict 4:1 aspect ratio, '
      + 'covering 360 degrees of longitude and a constant vertical field of view. '
      + 'The left and right edges must join seamlessly. '
      + 'This must be a flat cylindrical texture ready to map onto the inside of a cylinder.'
  return [
    'Use the reference image to reconstruct and extend the same environment around a single stationary '
      + 'camera position. Preserve the scene identity, subjects, materials, colors, lighting and visual style. '
      + 'Infer unseen surroundings consistently.',
    projection,
    'Produce one continuous panorama without panels, grids, borders, seams, labels, text, watermarks, '
      + 'cameras or interface controls. Do not output a little-planet view, fisheye view or a picture of a '
      + 'panorama viewer.',
  ].join('\n')
}

/** 中文摘要：模式 + 覆盖视角数量 */
export function describePanorama(mode: PanoramaMode, count: PanoramaViewCount): string {
  const info = panoramaModeInfo(mode)
  return `${info.label} · 严格 ${info.ratio} · 覆盖 ${count} 个视角`
}
