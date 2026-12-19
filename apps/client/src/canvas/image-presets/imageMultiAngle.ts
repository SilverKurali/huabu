/**
 * 多角度机位：把「同一个主体换个机位再拍一张」收敛成三个数字（方位角 / 仰角 / 距离）。
 *
 * 移植自 Toonflow `packages/nodes/imageNode/src/imageMultiAngle.ts`。原文用 zod 做
 * 校验，本项目客户端没有 zod 依赖，改成手写 clamp / normalize，行为与原文一致：
 * 方位角归一化到 [-180, 180)，仰角限制在 [-80, 80]，距离限制在 [2, 10]（参考值 4.8）。
 *
 * 关键设计：提示词是**英文**（上游图像模型对英文机位描述更稳），但用户只操作结构化
 * 控件；中文摘要由 `describeMultiAngle` 产出，英文提示词只在弹窗里只读展示便于排查。
 */

/** 镜头焦距档（等效 35mm） */
export type MultiAngleLens = 'standard' | 'wide'

/** 一个机位的三个自由参数 */
export interface MultiAngleSettings {
  /** 水平方位角（度），归一化到 [-180, 180)：0 = 原相机所在的正前方，负 = 画面左侧 */
  azimuth: number
  /** 仰角（度），限制在 [-80, 80]：正 = 相机抬高俯拍，负 = 相机放低仰拍 */
  elevation: number
  /** 相机到主体中心的距离（归一化单位），限制在 [2, 10]，参考距离 4.8 */
  distance: number
  lens: MultiAngleLens
}

export interface MultiAnglePreset {
  id: string
  /** 中文按钮文案 */
  label: string
  azimuth: number
  elevation: number
}

/** 参考相机距离：原图就是从 4.8 这个距离拍的，所有距离都以它为 1 倍基准 */
export const REFERENCE_DISTANCE = 4.8
export const DISTANCE_MIN = 2
export const DISTANCE_MAX = 10
/** 仰角上限（±80°：留 10° 余量，避免退化成「正上方」导致地平线消失） */
export const ELEVATION_LIMIT = 80

/** 等效焦距（mm） */
export const FOCAL_LENGTH: Record<MultiAngleLens, number> = { standard: 50, wide: 24 }

/** 焦距的中文标签（下拉框用） */
export const LENS_LABEL: Record<MultiAngleLens, string> = {
  standard: '50mm 标准镜头',
  wide: '24mm 广角镜头',
}

/**
 * 10 个常用机位预设。
 *
 * 方位角口径：0 = 正前方（原相机），-90 = 画面左侧，±180 = 正后方，+90 = 画面右侧。
 * 与提示词里的 `cameraSide` 一致——负角 = 相机移到 reference-image LEFT 一侧。
 */
export const MULTI_ANGLE_PRESETS: readonly MultiAnglePreset[] = [
  { id: 'front', label: '正面', azimuth: 0, elevation: 0 },
  { id: 'back', label: '背面', azimuth: -180, elevation: 0 },
  { id: 'leftFront', label: '左前 45°', azimuth: -45, elevation: 0 },
  { id: 'rightFront', label: '右前 45°', azimuth: 45, elevation: 0 },
  { id: 'left', label: '左侧 90°', azimuth: -90, elevation: 0 },
  { id: 'right', label: '右侧 90°', azimuth: 90, elevation: 0 },
  { id: 'leftBack', label: '左后 135°', azimuth: -135, elevation: 0 },
  { id: 'rightBack', label: '右后 135°', azimuth: 135, elevation: 0 },
  { id: 'high', label: '俯拍 60°', azimuth: 0, elevation: 60 },
  { id: 'low', label: '仰拍 60°', azimuth: 0, elevation: -60 },
]

/** 默认机位：与参考图完全一致的正前方、平视、参考距离、标准镜头 */
export const DEFAULT_MULTI_ANGLE: MultiAngleSettings = {
  azimuth: 0,
  elevation: 0,
  distance: REFERENCE_DISTANCE,
  lens: 'standard',
}

/** 把任意数字归一到 [-180, 180)；非有限数按 0 处理（等价于正前方） */
export function normalizeAzimuth(value: number): number {
  if (!Number.isFinite(value)) return 0
  return ((value + 180) % 360 + 360) % 360 - 180
}

/** 仰角夹到 [-80, 80]；非有限数按 0 处理（等价于平视） */
export function clampElevation(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(ELEVATION_LIMIT, Math.max(-ELEVATION_LIMIT, value))
}

/** 距离夹到 [2, 10]；非有限数按参考距离处理 */
export function clampDistance(value: number): number {
  if (!Number.isFinite(value)) return REFERENCE_DISTANCE
  return Math.min(DISTANCE_MAX, Math.max(DISTANCE_MIN, value))
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 把不可信输入（表单 / 存储 / URL）读成合法设置。
 *
 * 手写而不是 zod：客户端没有 zod 依赖，且这里只需要「夹取 + 归一化」两件事。
 */
export function readMultiAngleSettings(value: unknown): MultiAngleSettings {
  const raw = (value ?? {}) as Record<string, unknown>
  const lens = raw.lens === 'wide' ? 'wide' : 'standard'
  return {
    azimuth: normalizeAzimuth(readNumber(raw.azimuth, DEFAULT_MULTI_ANGLE.azimuth)),
    elevation: clampElevation(readNumber(raw.elevation, DEFAULT_MULTI_ANGLE.elevation)),
    distance: clampDistance(readNumber(raw.distance, DEFAULT_MULTI_ANGLE.distance)),
    lens,
  }
}

/** 景别三档：距离 → 近景 / 中景 / 远景 */
export interface ShotScale {
  key: 'close' | 'medium' | 'wide'
  /** 中文（UI 摘要用） */
  zh: string
  /** 英文（写进提示词） */
  en: string
}

export function getMultiAngleShot(distance: number): ShotScale {
  const d = clampDistance(distance)
  if (d <= 3.5) return { key: 'close', zh: '近景', en: 'close-up framing' }
  if (d >= 7) return { key: 'wide', zh: '远景', en: 'wide framing' }
  return { key: 'medium', zh: '中景', en: 'medium framing' }
}

/** 三维坐标（归一化单位，参考相机在 (0, 0, 4.8)） */
export interface CameraPosition {
  x: number
  y: number
  z: number
}

/** 保留两位小数：提示词里带一长串浮点数对模型没有帮助，反而增加噪声 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * 球坐标 → 直角坐标。参考图坐标系：+X 右、+Y 上、+Z 朝向原相机。
 *
 * 参考相机固定在 (0, 0, 4.8)，主体中心在原点；新机位就是把相机沿球面挪过去，
 * 始终看向原点（所以不涉及任何主体自身的旋转）。
 */
export function getMultiAngleCameraPosition(
  settings: Pick<MultiAngleSettings, 'azimuth' | 'elevation' | 'distance'>,
): CameraPosition {
  const azimuth = normalizeAzimuth(settings.azimuth)
  const elevation = clampElevation(settings.elevation)
  const distance = clampDistance(settings.distance)
  const az = (azimuth * Math.PI) / 180
  const el = (elevation * Math.PI) / 180
  return {
    x: round2(distance * Math.cos(el) * Math.sin(az)),
    y: round2(distance * Math.sin(el)),
    z: round2(distance * Math.cos(el) * Math.cos(az)),
  }
}

/** 机位相对主体的水平描述（英文，写进提示词） */
function horizontalClause(azimuth: number): string {
  const abs = Math.abs(azimuth)
  if (abs < 1) return 'directly in front of the subject, on the original camera axis'
  const cameraSide = azimuth < 0 ? 'LEFT' : 'RIGHT'
  const aimSide = azimuth < 0 ? 'RIGHT' : 'LEFT'
  if (Math.abs(abs - 180) < 1) {
    return 'behind the subject, opposite the original camera, looking forward at its back'
  }
  const reach = abs > 90 ? 'past the side of the subject toward its back' : 'toward the side of the subject'
  return `orbited ${Math.round(abs)} degrees to reference-image ${cameraSide} of the subject, `
    + `${reach}, looking back toward reference-image ${aimSide}`
}

/** 机位相对主体的垂直描述（英文，写进提示词） */
function verticalClause(elevation: number): string {
  const abs = Math.abs(elevation)
  if (abs < 1) return 'at eye level with the subject center'
  const how = elevation > 0 ? 'raised above the subject center, looking down' : 'lowered below the subject center, looking up'
  return `${how} (${Math.round(abs)} degrees from horizontal)`
}

/**
 * 多角度机位提示词。
 *
 * 四段结构（与原文一致）：
 * 1. 新机位 + 「只移动相机，不转动主体」；
 * 2. 参考图坐标系与三组坐标（主体原点 / 原相机 / 新相机）；
 * 3. 距离换算成参考图的几倍 + 景别 + 焦距；
 * 4. 主体一致性 + 可见性（后视必须明确「看到后脑勺」）+ 禁止镜像/左右互换/平面透视扭曲。
 *
 * 注意：原文写的是 `reference image {{ref 1}}`，那是 Toonflow 自己的参考图占位符语法；
 * 本项目服务端不解析该语法（参考图只通过 reference_asset_ids 数组传递），
 * 所以这里改成自然语言 "the reference image"，避免模型把花括号当成待填模板。
 */
export function buildMultiAnglePrompt(settings: MultiAngleSettings): string {
  const azimuth = normalizeAzimuth(settings.azimuth)
  const elevation = clampElevation(settings.elevation)
  const distance = clampDistance(settings.distance)
  const position = getMultiAngleCameraPosition({ azimuth, elevation, distance })
  const shot = getMultiAngleShot(distance)
  const focal = FOCAL_LENGTH[settings.lens]
  const ratio = Math.round((distance / REFERENCE_DISTANCE) * 100) / 100
  const rearView = Math.abs(azimuth) > 90

  const lensClause = settings.lens === 'wide'
    ? `Use a ${focal}mm equivalent wide-angle lens without fisheye distortion.`
    : `Use a ${focal}mm equivalent standard lens.`

  const parts: string[] = [
    'Photograph the scene in the reference image from a NEW CAMERA POSITION. '
      + `The camera is ${horizontalClause(azimuth)} and ${verticalClause(elevation)}. `
      + 'Move only the camera; keep the subject and scene in their original world orientation.',
    'Reference-image coordinates: +X points to its right edge, +Y points up, '
      + '+Z points toward the original camera. '
      + `The subject center is (0, 0, 0), the original camera is (0, 0, ${REFERENCE_DISTANCE}), `
      + `and the new camera is (${position.x}, ${position.y}, ${position.z}), looking at (0, 0, 0).`,
    `Camera distance: ${distance} normalized units, where the reference distance is ${REFERENCE_DISTANCE}; `
      + `use ${ratio} times the framing scale of the reference image, giving a ${shot.en}. ${lensClause}`,
    "Keep the subject's identity, facial features, hairstyle, clothing and pose identical to the reference image; "
      + 'only the viewing angle changes.'
      + (rearView
        ? ' This is a near-180-degree view: it shows the back of the head, hair, shoulders and clothing; '
          + 'do not turn the head toward the new camera.'
        : '')
      + ' Do not mirror the image, swap anatomical left and right, or use a flat perspective warp instead of '
      + 'a new viewpoint. Output one finished image without added cameras, guides or text labels.',
  ]
  return parts.join('\n')
}

/**
 * 中文结构化摘要（UI 上展示，用户核对自己调了什么）。
 *
 * 例：「左前 45° · 仰角 0° · 距离 4.8 · 中景 · 50mm 标准镜头」
 */
export function describeMultiAngle(settings: MultiAngleSettings): string {
  const azimuth = normalizeAzimuth(settings.azimuth)
  const elevation = clampElevation(settings.elevation)
  const distance = clampDistance(settings.distance)
  const shot = getMultiAngleShot(distance)
  return [
    `方位角 ${Math.round(azimuth)}°`,
    `仰角 ${Math.round(elevation)}°`,
    `距离 ${distance}`,
    shot.zh,
    LENS_LABEL[settings.lens],
  ].join(' · ')
}
