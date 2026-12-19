/**
 * 打光光位：把「重新打一次光」收敛成主光 + 轮廓光两组方位角/仰角/强度/色温。
 *
 * 移植自 Toonflow `packages/nodes/imageNode/src/imageLighting.ts`（原文用 zod 校验，
 * 本项目手写 clamp / normalize）。八套预设给的是「影视灯光套路」，用户可以在预设之上
 * 继续微调方位角、仰角、强度与颜色。
 *
 * 三条硬性要求（原文就有，这里一字不改地保留）：
 * - 提示词必须带 5 条一致性约束：保留原构图机位背景几何 / 保留身份面部发型服装姿态 /
 *   保留主体数量与位置关系 / 照明只作光照效果、绝不画灯具柔光箱反光板 / 只改光照方向
 *   强度颜色阴影对比与氛围；
 * - 光源位置必须说清「在主体的哪一侧、多少度」，且明确「光是**从**这个位置射**向**主体」；
 * - 亮度按 5 档描述，不接受裸数字。
 */

/** 主光 / 轮廓光两种角色 */
export type LightingSource = 'key' | 'rim'

/** 一套完整的光位参数 */
export interface LightingSettings {
  /** 主光方位角（度），[-180, 180)：0 = 原相机一侧，-180 = 主体正后方 */
  azimuth: number
  /** 主光仰角（度），[-90, 90] */
  elevation: number
  /** 主光强度，[0, 100] */
  brightness: number
  /** 主光颜色（#rrggbb） */
  lightColor: string
  /** 是否加轮廓光 */
  rimLight: boolean
  /** 轮廓光方位角（度） */
  rimAzimuth: number
  /** 轮廓光仰角（度） */
  rimElevation: number
  /** 轮廓光强度，[0, 100] */
  rimBrightness: number
  /** 轮廓光颜色（#rrggbb） */
  rimColor: string
}

export interface LightingPreset {
  id: string
  /** 中文按钮文案 */
  label: string
  /** 一句话说明这套光要什么感觉（UI 展示） */
  hint: string
  /** 英文灯光描述（写进提示词） */
  prompt: string
  settings: LightingSettings
}

/** 光位参数的默认值：与预设里的「柔曝胶片」同口径，单独新建自定义光时用 */
export const DEFAULT_LIGHTING_SETTINGS: LightingSettings = {
  azimuth: 0,
  elevation: 25,
  brightness: 85,
  lightColor: '#fff3dd',
  rimLight: false,
  rimAzimuth: -180,
  rimElevation: 20,
  rimBrightness: 50,
  rimColor: '#ffffff',
}

/**
 * 八套灯光预设。
 *
 * 方位角口径与多角度一致：0 = 原相机一侧（正面光），-90 = 画面左侧，-180 = 主体后方（逆光），
 * +90 = 画面右侧。仰角正 = 光源在上方。
 */
export const LIGHTING_PRESETS: readonly LightingPreset[] = [
  {
    id: 'film',
    label: '柔曝胶片',
    hint: '正面高位柔光，高光轻微过曝，奶油质感中间调',
    prompt: 'Soft blown-out film lighting with gentle highlight roll-off and creamy midtones',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: 0, elevation: 25, brightness: 85, lightColor: '#fff3dd',
    },
  },
  {
    id: 'blue',
    label: '冰蓝背光',
    hint: '主体正后方的冷蓝逆光，勾边同时压暗正面',
    prompt: 'Cool blue backlight from behind the subject, crisp rim separation with a dim frontal fill',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: 0, elevation: 20, brightness: 25, lightColor: '#ffffff',
      rimLight: true, rimAzimuth: -180, rimElevation: 20, rimBrightness: 70, rimColor: '#72a7ff',
    },
  },
  {
    id: 'portrait',
    label: '经典肖像',
    hint: '左前 45° 主光加高位，标准伦勃朗式人像光',
    prompt: 'Classic portrait lighting with a single key light creating soft graduated shadow on the far cheek',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: -45, elevation: 35, brightness: 50, lightColor: '#ffffff',
    },
  },
  {
    id: 'neon',
    label: '霓虹夜色',
    hint: '右侧青色主光 + 左后洋红轮廓光，赛博夜色',
    prompt: 'Neon night lighting with saturated cyan key and magenta edge glow, deep ambient darkness',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: 90, elevation: 10, brightness: 55, lightColor: '#52e5ec',
      rimLight: true, rimAzimuth: -135, rimElevation: 15, rimBrightness: 65, rimColor: '#ff67ca',
    },
  },
  {
    id: 'sunset',
    label: '暮色暖调',
    hint: '左后低位暖橙主光，右后暖黄轮廓，黄金时刻',
    prompt: 'Warm low golden-hour sunlight raking across the subject from behind, long soft shadows',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: -120, elevation: 10, brightness: 65, lightColor: '#ffad69',
      rimLight: true, rimAzimuth: 150, rimElevation: 10, rimBrightness: 50, rimColor: '#ffc078',
    },
  },
  {
    id: 'noir',
    label: '暗影悬疑',
    hint: '左侧硬侧光，大面积阴影，明暗对比强烈',
    prompt: 'Hard side light with deep crushed shadows and high contrast, sparse ambient fill',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: -90, elevation: 30, brightness: 15, lightColor: '#ffffff',
    },
  },
  {
    id: 'golden',
    label: '金色柔光',
    hint: '左前 45° 低位暖金光，皮肤通透',
    prompt: 'Golden soft key light with warm skin tones and gentle wrap around facial planes',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: -45, elevation: 15, brightness: 65, lightColor: '#ffd28a',
    },
  },
  {
    id: 'steel',
    label: '冷灰银幕',
    hint: '右前 45° 冷灰主光，克制的中性影调',
    prompt: 'Cool neutral screen light with restrained contrast and slightly desaturated tones',
    settings: {
      ...DEFAULT_LIGHTING_SETTINGS,
      azimuth: 45, elevation: 25, brightness: 40, lightColor: '#b7c9db',
    },
  },
]

/** 亮度五档的英文描述（写进提示词） */
const BRIGHTNESS_EN = [
  'very subdued',
  'restrained',
  'balanced',
  'bright',
  'intense high-key',
] as const

/** 亮度五档的中文描述（UI 展示） */
const BRIGHTNESS_ZH = ['极弱', '偏弱', '均衡', '明亮', '强烈高调'] as const

/** 0-100 的强度落到 5 档中的哪一档（0-19 / 20-39 / 40-59 / 60-79 / 80-100） */
export function brightnessTier(brightness: number): number {
  const value = clampBrightness(brightness)
  return Math.min(BRIGHTNESS_EN.length - 1, Math.floor(value / 20))
}

/** 亮度档的英文说法 */
export function brightnessLabelEn(brightness: number): string {
  return BRIGHTNESS_EN[brightnessTier(brightness)]
}

/** 亮度档的中文说法 */
export function brightnessLabelZh(brightness: number): string {
  return BRIGHTNESS_ZH[brightnessTier(brightness)]
}

/** 方位角归一到 [-180, 180) */
export function normalizeLightingAzimuth(value: number): number {
  if (!Number.isFinite(value)) return 0
  return ((value + 180) % 360 + 360) % 360 - 180
}

/** 仰角夹到 [-90, 90]（光源可以在正上方/正下方） */
export function clampLightingElevation(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(90, Math.max(-90, value))
}

/** 强度夹到 [0, 100]；非有限数按默认 50 */
export function clampBrightness(value: number): number {
  if (!Number.isFinite(value)) return 50
  return Math.min(100, Math.max(0, value))
}

/** 颜色只接受 #rrggbb，空串/非法值一律退回白色（原文的正则口径） */
export function normalizeLightColor(value: unknown, fallback = '#ffffff'): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '') return '#ffffff'
  return /^#[\da-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : fallback
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 把不可信输入读成合法光位（手写 clamp / normalize，不引 zod） */
export function readLightingSettings(value: unknown): LightingSettings {
  const raw = (value ?? {}) as Record<string, unknown>
  const base = DEFAULT_LIGHTING_SETTINGS
  return {
    azimuth: normalizeLightingAzimuth(readNumber(raw.azimuth, base.azimuth)),
    elevation: clampLightingElevation(readNumber(raw.elevation, base.elevation)),
    brightness: clampBrightness(readNumber(raw.brightness, base.brightness)),
    lightColor: normalizeLightColor(raw.lightColor, base.lightColor),
    rimLight: raw.rimLight === true,
    rimAzimuth: normalizeLightingAzimuth(readNumber(raw.rimAzimuth, base.rimAzimuth)),
    rimElevation: clampLightingElevation(readNumber(raw.rimElevation, base.rimElevation)),
    rimBrightness: clampBrightness(readNumber(raw.rimBrightness, base.rimBrightness)),
    rimColor: normalizeLightColor(raw.rimColor, base.rimColor),
  }
}

/** 单位球上的光源位置（无距离参数：光源远近不影响方向描述） */
export interface LightingPosition {
  x: number
  y: number
  z: number
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * 光源在参考图坐标系里的单位向量。
 *
 * +X = 画面右、+Y = 上、+Z = 朝向原相机；光**从**这个位置射**向**原点（主体中心）。
 */
export function getLightingPosition(azimuth: number, elevation: number): LightingPosition {
  const az = (normalizeLightingAzimuth(azimuth) * Math.PI) / 180
  const el = (clampLightingElevation(elevation) * Math.PI) / 180
  return {
    x: round2(Math.cos(el) * Math.sin(az)),
    y: round2(Math.sin(el)),
    z: round2(Math.cos(el) * Math.cos(az)),
  }
}

/** 「光源在主体哪一侧」的中文短描述（UI 用） */
export function describeLightingSide(azimuth: number, elevation: number): string {
  const az = normalizeLightingAzimuth(azimuth)
  const el = clampLightingElevation(elevation)
  const abs = Math.abs(az)
  let horizontal: string
  if (abs < 1) horizontal = '正面（原相机一侧）'
  else if (Math.abs(abs - 180) < 1) horizontal = '主体正后方（逆光）'
  else if (Math.abs(abs - 90) < 1) horizontal = az < 0 ? '画面左侧' : '画面右侧'
  else if (abs > 90) horizontal = `${az < 0 ? '左' : '右'}后 ${Math.round(abs)}°`
  else horizontal = `${az < 0 ? '左' : '右'}前 ${Math.round(abs)}°`
  const vertical = Math.abs(el) < 1 ? '平视高度' : el > 0 ? `上方 ${Math.round(el)}°` : `下方 ${Math.round(Math.abs(el))}°`
  return `${horizontal} · ${vertical}`
}

/**
 * 把方位角/仰角翻译成「光源在主体的哪一侧、多少度」的英文整句。
 *
 * 这段是打光提示词里最容易含糊的部分：只给数字，模型会自己猜「左右」是哪边。
 * 所以原文把三件事都写死——方位角、仰角、归一化坐标，再补一句
 * 「光是从这个位置射向主体的，不是朝这个方向射出去的」。
 */
export function getLightingDirection(
  azimuth: number,
  elevation: number,
  source: LightingSource,
): string {
  const az = normalizeLightingAzimuth(azimuth)
  const el = clampLightingElevation(elevation)
  const position = getLightingPosition(az, el)
  const absAz = Math.abs(az)
  const side = az < 0 ? 'LEFT' : 'RIGHT'

  let placement: string
  if (absAz < 1) {
    placement = 'on the reference-camera side of the subject'
  } else if (Math.abs(absAz - 180) < 1) {
    placement = 'behind the subject, opposite the reference camera'
  } else if (Math.abs(absAz - 90) < 1) {
    placement = `directly to reference-image ${side} of the subject`
  } else {
    const depth = absAz > 90 ? 'behind' : 'on the reference-camera side'
    placement = `${depth}, toward reference-image ${side}`
  }

  const absEl = Math.abs(el)
  if (absEl >= 90) {
    placement = `directly ${el > 0 ? 'above' : 'below'} the subject center`
  } else if (absEl >= 1) {
    placement += `, ${el > 0 ? 'above' : 'below'} eye level by ${Math.round(absEl)} degrees`
  }

  const effect = Math.abs(az) > 90
    ? 'This is backlighting: the visible faces turn away from this source and its light only wraps the silhouette.'
    : 'Illuminate surfaces facing this source; shadows fall away from the source according to the scene geometry.'

  return `Place the unseen ${source} light source ${placement}, at azimuth ${Math.round(az)} degrees `
    + `and elevation ${Math.round(el)} degrees. `
    + `Its normalized source position is (${position.x}, ${position.y}, ${position.z}), `
    + 'where +X is reference-image RIGHT, +Y is UP and +Z points toward the original camera. '
    + 'Light travels FROM this position TOWARD the subject center, not in the named source-side direction. '
    + effect
}

/**
 * 5 条一致性约束。打光最容易「顺手把场景也改了」，所以每次都要完整重申一遍。
 */
const CONSISTENCY_RULES = [
  'Relight the reference image while keeping its original scene, composition, viewpoint and background geometry intact',
  "Retain every person's identity, facial features, hairstyle, clothing, pose and ongoing action",
  'Keep the original subject count, placement and relationships; do not introduce or remove people or objects',
  'Treat all lighting descriptions as illumination effects only; never depict lamps, spotlights, softboxes, '
    + 'reflectors, candles, torches or any lighting equipment',
  'Limit edits to illumination direction, intensity, color, shadow, contrast and atmosphere',
]

export interface BuildLightingPromptOptions {
  preset?: LightingPreset
  /** 用户补充的额外要求（中文原样拼进去即可，模型能读懂） */
  smartDesc?: string
}

/**
 * 打光提示词。
 *
 * 拼接顺序（与原文一致）：一致性约束 → 预设描述 → 用户补充 → 光位整句 → 亮度档 →
 * 轮廓光段 → 色温 → 一行机器可读的元数据（便于排查，不影响语义）。
 */
export function buildLightingPrompt(
  settings: LightingSettings,
  options: BuildLightingPromptOptions = {},
): string {
  const s = readLightingSettings(settings)
  const direction = getLightingDirection(s.azimuth, s.elevation, 'key')
  const brightness = `Set the key-light intensity to a ${brightnessLabelEn(s.brightness)} level `
    + `(${Math.round(s.brightness)}% of full power).`
  const rim = s.rimLight
    ? 'use an independent source for rim and edge highlights where its specified position permits; '
      + 'do not move this source to the opposite side to create a rim; '
      + `${getLightingDirection(s.rimAzimuth, s.rimElevation, 'rim')}; `
      + `rim intensity ${Math.round(s.rimBrightness)}%`
      + (s.rimColor === '#ffffff' ? '' : `, tinted toward ${s.rimColor}`)
    : ''
  const lightColor = `Tint the key light toward ${s.lightColor}.`
  const meta = `[relight key azimuth:${Math.round(normalizeLightingAzimuth(s.azimuth))}deg `
    + `elevation:${Math.round(clampLightingElevation(s.elevation))}deg `
    + `intensity:${Math.round(s.brightness)}% rim:${s.rimLight ? `${Math.round(s.rimBrightness)}%` : 'off'}]`

  return [
    CONSISTENCY_RULES.join('. '),
    options.preset?.prompt ?? '',
    options.smartDesc?.trim() ?? '',
    direction,
    brightness,
    rim,
    lightColor,
    meta,
  ].filter(Boolean).join(', ')
}

/** 中文结构化摘要（UI 展示）：预设 + 主光方位 + 强度档 + 轮廓光 */
export function describeLighting(settings: LightingSettings, preset?: LightingPreset): string {
  const s = readLightingSettings(settings)
  const parts = [
    preset?.label ?? '自定义光位',
    `主光 ${describeLightingSide(s.azimuth, s.elevation)}`,
    `强度 ${Math.round(s.brightness)}%（${brightnessLabelZh(s.brightness)}）`,
  ]
  if (s.rimLight) {
    parts.push(`轮廓光 ${describeLightingSide(s.rimAzimuth, s.rimElevation)} ${Math.round(s.rimBrightness)}%`)
  }
  return parts.join(' · ')
}
