/**
 * 打光光位构建器测试。
 *
 * 锁四件事：
 * 1. 八套预设完整（id 唯一、中文名/说明/英文描述齐、参数合法）；
 * 2. 提示词必须带齐 5 条一致性约束，且光源位置写成「从某点射向主体」；
 * 3. 亮度按 5 档描述，档位边界 0/19/20/39/40/59/60/79/80/100；
 * 4. 方位角归一化与颜色白名单（#rrggbb）的边界。
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_LIGHTING_SETTINGS,
  LIGHTING_PRESETS,
  brightnessLabelEn,
  brightnessLabelZh,
  brightnessTier,
  buildLightingPrompt,
  clampBrightness,
  clampLightingElevation,
  describeLighting,
  describeLightingSide,
  getLightingDirection,
  getLightingPosition,
  normalizeLightColor,
  normalizeLightingAzimuth,
  readLightingSettings,
  type LightingSettings,
} from './imageLighting'

const settings = (patch: Partial<LightingSettings> = {}): LightingSettings => ({
  ...DEFAULT_LIGHTING_SETTINGS,
  ...patch,
})

/** 原文的 5 条一致性约束（逐条取一段不可替换的特征串） */
const CONSISTENCY_RULE_FRAGMENTS = [
  'keeping its original scene, composition, viewpoint and background geometry intact',
  "Retain every person's identity, facial features, hairstyle, clothing, pose and ongoing action",
  'Keep the original subject count, placement and relationships',
  'never depict lamps, spotlights, softboxes, reflectors, candles, torches or any lighting equipment',
  'Limit edits to illumination direction, intensity, color, shadow, contrast and atmosphere',
]

describe('八套灯光预设完整性', () => {
  it('正好 8 套', () => {
    expect(LIGHTING_PRESETS).toHaveLength(8)
  })

  it('id 唯一、中文名与说明非空、英文描述非空', () => {
    const ids = LIGHTING_PRESETS.map((preset) => preset.id)
    expect(new Set(ids).size).toBe(8)
    expect(ids).toEqual(['film', 'blue', 'portrait', 'neon', 'sunset', 'noir', 'golden', 'steel'])
    for (const preset of LIGHTING_PRESETS) {
      expect(preset.label.trim()).not.toBe('')
      expect(preset.hint.trim()).not.toBe('')
      expect(preset.prompt.trim()).not.toBe('')
      // 预设的英文描述不该是中文（英文提示词才喂给上游模型）
      expect(preset.prompt).toMatch(/^[\x20-\x7e]+$/)
    }
  })

  it('每套预设的参数本身合法（方位角/仰角/强度/颜色）', () => {
    for (const preset of LIGHTING_PRESETS) {
      const read = readLightingSettings(preset.settings)
      expect(read).toEqual(preset.settings)
      expect(Math.abs(read.azimuth)).toBeLessThan(180)
      expect(Math.abs(read.elevation)).toBeLessThanOrEqual(90)
      expect(read.brightness).toBeGreaterThanOrEqual(0)
      expect(read.brightness).toBeLessThanOrEqual(100)
      expect(read.lightColor).toMatch(/^#[\da-f]{6}$/)
    }
  })

  it('至少有一套带轮廓光、也有只打主光的', () => {
    expect(LIGHTING_PRESETS.some((preset) => preset.settings.rimLight)).toBe(true)
    expect(LIGHTING_PRESETS.some((preset) => !preset.settings.rimLight)).toBe(true)
  })

  it('默认光位与「柔曝胶片」同口径', () => {
    const film = LIGHTING_PRESETS.find((preset) => preset.id === 'film')
    expect(film?.settings).toEqual(DEFAULT_LIGHTING_SETTINGS)
  })
})

describe('提示词：5 条一致性约束一条都不能少', () => {
  const prompt = buildLightingPrompt(settings(), { preset: LIGHTING_PRESETS[0] })

  it.each(CONSISTENCY_RULE_FRAGMENTS)('包含约束：%s', (fragment) => {
    expect(prompt).toContain(fragment)
  })

  it('五条约束按原顺序出现', () => {
    const positions = CONSISTENCY_RULE_FRAGMENTS.map((fragment) => prompt.indexOf(fragment))
    expect(positions.every((index) => index >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  it('光源位置写成「从这个位置射向主体」，而不是朝某个方向射出去', () => {
    expect(prompt).toContain('Light travels FROM this position TOWARD the subject center')
    expect(prompt).toContain('not in the named source-side direction')
  })

  it('预设自己的英文描述与用户补充都拼进去', () => {
    const withDesc = buildLightingPrompt(settings(), {
      preset: LIGHTING_PRESETS[0],
      smartDesc: '  保留窗边的逆光轮廓  ',
    })
    expect(withDesc).toContain('Soft blown-out film lighting')
    expect(withDesc).toContain('保留窗边的逆光轮廓')
  })

  it('未选预设 / 没写补充描述时不留空段（不出现连续逗号）', () => {
    const bare = buildLightingPrompt(settings())
    expect(bare).not.toContain(', ,')
    expect(bare.includes(LIGHTING_PRESETS[0]!.prompt)).toBe(false)
  })

  it('末尾带一行机器可读的元数据（便于排查）', () => {
    const text = buildLightingPrompt(settings({ azimuth: -45, brightness: 85 }))
    expect(text).toContain('[relight key azimuth:-45deg')
    expect(text).toContain('intensity:85%')
    expect(text).toContain('rim:off')
  })
})

describe('轮廓光段', () => {
  it('勾上轮廓光才有独立光源描述，且强度与色温写清', () => {
    const on = buildLightingPrompt(settings({
      rimLight: true, rimAzimuth: -180, rimElevation: 20, rimBrightness: 70, rimColor: '#72a7ff',
    }))
    expect(on).toContain('use an independent source for rim and edge highlights')
    expect(on).toContain('rim intensity 70%')
    expect(on).toContain('tinted toward #72a7ff')
    expect(on).toContain('rim:70%')
    expect(on).not.toContain('rim:off')
  })

  it('没勾时完全不出现轮廓光段', () => {
    const off = buildLightingPrompt(settings({ rimLight: false }))
    expect(off).not.toContain('rim and edge highlights')
    expect(off).not.toContain('rim intensity')
  })
})

describe('亮度 5 档分档', () => {
  it.each([
    [0, 0],
    [19, 0],
    [20, 1],
    [39, 1],
    [40, 2],
    [59, 2],
    [60, 3],
    [79, 3],
    [80, 4],
    [100, 4],
  ])('强度 %i → 第 %i 档', (brightness, tier) => {
    expect(brightnessTier(brightness)).toBe(tier)
  })

  it('五档中英文说法一一对应，且档位名不重复', () => {
    const tiers = [0, 1, 2, 3, 4]
    const english = tiers.map((tier) => brightnessLabelEn(tier * 20 + 10))
    const chinese = tiers.map((tier) => brightnessLabelZh(tier * 20 + 10))
    expect(new Set(english).size).toBe(5)
    expect(new Set(chinese).size).toBe(5)
    expect(english).toEqual(['very subdued', 'restrained', 'balanced', 'bright', 'intense high-key'])
    expect(chinese).toEqual(['极弱', '偏弱', '均衡', '明亮', '强烈高调'])
  })

  it('越界/非法强度先夹取再分档', () => {
    expect(clampBrightness(-10)).toBe(0)
    expect(clampBrightness(180)).toBe(100)
    expect(clampBrightness(Number.NaN)).toBe(50)
    expect(brightnessTier(-5)).toBe(0)
    expect(brightnessTier(1000)).toBe(4)
  })

  it('提示词用档位词 + 百分比，不只有裸数字', () => {
    const text = buildLightingPrompt(settings({ brightness: 40 }))
    expect(text).toContain('Set the key-light intensity to a balanced level (40% of full power).')
  })
})

describe('方位角 / 仰角 / 颜色的归一化', () => {
  it.each([
    [0, 0],
    [179, 179],
    [180, -180],
    [-180, -180],
    [181, -179],
    [-181, 179],
    [540, -180],
  ])('方位角 %i° → %i°', (input, expected) => {
    expect(normalizeLightingAzimuth(input)).toBeCloseTo(expected, 10)
  })

  it('仰角夹到 ±90（光源可在正上方/正下方）', () => {
    expect(clampLightingElevation(90)).toBe(90)
    expect(clampLightingElevation(-90)).toBe(-90)
    expect(clampLightingElevation(120)).toBe(90)
    expect(clampLightingElevation(Number.NaN)).toBe(0)
  })

  it('颜色只收 #rrggbb，其余退回兜底色', () => {
    expect(normalizeLightColor('#AABBCC')).toBe('#aabbcc')
    expect(normalizeLightColor('  #102030  ')).toBe('#102030')
    expect(normalizeLightColor('')).toBe('#ffffff')
    expect(normalizeLightColor('red')).toBe('#ffffff')
    expect(normalizeLightColor('#abc')).toBe('#ffffff')
    expect(normalizeLightColor(undefined)).toBe('#ffffff')
    expect(normalizeLightColor('', '#ff0000')).toBe('#ffffff')
    expect(normalizeLightColor('red', '#ff0000')).toBe('#ff0000')
  })

  it('光源单位向量：正面 = +Z，右侧 = +X，正后 = -Z，正上方 = +Y', () => {
    expect(getLightingPosition(0, 0)).toEqual({ x: 0, y: 0, z: 1 })
    expect(getLightingPosition(90, 0)).toEqual({ x: 1, y: 0, z: 0 })
    expect(getLightingPosition(-90, 0)).toEqual({ x: -1, y: 0, z: 0 })
    const rear = getLightingPosition(180, 0)
    expect(Math.abs(rear.z + 1)).toBeLessThan(1e-9)
    expect(getLightingPosition(0, 90)).toEqual({ x: 0, y: 1, z: 0 })
  })
})

describe('光位整句与中文侧别描述', () => {
  it('正面光 / 侧光 / 逆光三种摆放说法不同', () => {
    expect(getLightingDirection(0, 0, 'key')).toContain(
      'on the reference-camera side of the subject',
    )
    expect(getLightingDirection(-90, 0, 'key')).toContain('directly to reference-image LEFT')
    expect(getLightingDirection(90, 0, 'key')).toContain('directly to reference-image RIGHT')
    expect(getLightingDirection(-180, 0, 'key')).toContain(
      'behind the subject, opposite the reference camera',
    )
  })

  it('仰角≥90 时明确「正在主体正上方」', () => {
    expect(getLightingDirection(0, 90, 'key')).toContain('directly above the subject center')
    expect(getLightingDirection(0, -90, 'key')).toContain('directly below the subject center')
  })

  it('逆光（|azimuth|>90）要点明只勾轮廓', () => {
    expect(getLightingDirection(120, 10, 'rim')).toContain('This is backlighting')
    expect(getLightingDirection(60, 10, 'rim')).not.toContain('This is backlighting')
  })

  it('中文侧别描述覆盖正面/侧面/后方/上下', () => {
    expect(describeLightingSide(0, 0)).toBe('正面（原相机一侧） · 平视高度')
    expect(describeLightingSide(-90, 30)).toBe('画面左侧 · 上方 30°')
    expect(describeLightingSide(90, -20)).toBe('画面右侧 · 下方 20°')
    expect(describeLightingSide(-180, 0)).toBe('主体正后方（逆光） · 平视高度')
    expect(describeLightingSide(-45, 0)).toBe('左前 45° · 平视高度')
    expect(describeLightingSide(135, 0)).toBe('右后 135° · 平视高度')
  })
})

describe('中文摘要与不可信输入', () => {
  it('摘要 = 预设名 + 主光侧别 + 强度档 +（可选）轮廓光', () => {
    const noir = LIGHTING_PRESETS.find((preset) => preset.id === 'noir')!
    expect(describeLighting(noir.settings, noir)).toBe(
      '暗影悬疑 · 主光 画面左侧 · 上方 30° · 强度 15%（极弱）',
    )
    const blue = LIGHTING_PRESETS.find((preset) => preset.id === 'blue')!
    expect(describeLighting(blue.settings, blue)).toContain('轮廓光 ')
  })

  it('缺字段 / 类型错误都读成默认光位', () => {
    expect(readLightingSettings(undefined)).toEqual(DEFAULT_LIGHTING_SETTINGS)
    expect(readLightingSettings({ azimuth: 'x', rimLight: 'yes', lightColor: 5 }))
      .toEqual(DEFAULT_LIGHTING_SETTINGS)
  })

  it('rimLight 只认真正的 true', () => {
    expect(readLightingSettings({ ...DEFAULT_LIGHTING_SETTINGS, rimLight: true }).rimLight).toBe(true)
    expect(readLightingSettings({ ...DEFAULT_LIGHTING_SETTINGS, rimLight: 'true' }).rimLight).toBe(false)
  })
})
