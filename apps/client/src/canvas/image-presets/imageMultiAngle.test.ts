/**
 * 多角度机位构建器测试。
 *
 * 覆盖四类必须先锁死的东西：
 * 1. 预设表完整（10 个机位，方位角/仰角各自合法）；
 * 2. 方位角归一化到 [-180, 180) 的边界（180 / -180 / 181 / -181 / 540 / 非有限数）；
 * 3. 景别判定阈值 3.5 / 7（闭区间方向）；
 * 4. 后视判定 |azimuth| > 90（严格大于，90 不算后视）。
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MULTI_ANGLE,
  DISTANCE_MAX,
  DISTANCE_MIN,
  ELEVATION_LIMIT,
  FOCAL_LENGTH,
  LENS_LABEL,
  MULTI_ANGLE_PRESETS,
  REFERENCE_DISTANCE,
  buildMultiAnglePrompt,
  clampDistance,
  clampElevation,
  describeMultiAngle,
  getMultiAngleCameraPosition,
  getMultiAngleShot,
  normalizeAzimuth,
  readMultiAngleSettings,
  type MultiAngleSettings,
} from './imageMultiAngle'

const settings = (patch: Partial<MultiAngleSettings> = {}): MultiAngleSettings => ({
  ...DEFAULT_MULTI_ANGLE,
  ...patch,
})

describe('预设表完整性（Toonflow 10 机位）', () => {
  it('正好 10 个机位预设', () => {
    expect(MULTI_ANGLE_PRESETS).toHaveLength(10)
  })

  it('id 唯一、标签非空、方位角在 [-180,180)、仰角在 ±80 内', () => {
    const ids = MULTI_ANGLE_PRESETS.map((preset) => preset.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const preset of MULTI_ANGLE_PRESETS) {
      expect(preset.label.trim()).not.toBe('')
      expect(preset.azimuth).toBeGreaterThanOrEqual(-180)
      expect(preset.azimuth).toBeLessThan(180)
      expect(Math.abs(preset.elevation)).toBeLessThanOrEqual(ELEVATION_LIMIT)
    }
  })

  it('保留原汁原味的八个水平机位 + 俯拍 + 仰拍', () => {
    const byId = new Map(MULTI_ANGLE_PRESETS.map((preset) => [preset.id, preset]))
    expect([...byId.keys()]).toEqual([
      'front', 'back', 'leftFront', 'rightFront', 'left', 'right', 'leftBack', 'rightBack', 'high', 'low',
    ])
    expect(byId.get('front')).toMatchObject({ azimuth: 0, elevation: 0 })
    expect(byId.get('back')).toMatchObject({ azimuth: -180, elevation: 0 })
    expect(byId.get('left')).toMatchObject({ azimuth: -90, elevation: 0 })
    expect(byId.get('right')).toMatchObject({ azimuth: 90, elevation: 0 })
    expect(byId.get('high')).toMatchObject({ azimuth: 0, elevation: 60 })
    expect(byId.get('low')).toMatchObject({ azimuth: 0, elevation: -60 })
  })

  it('默认机位 = 原图的正前方平视参考距离标准镜头', () => {
    expect(DEFAULT_MULTI_ANGLE).toEqual({
      azimuth: 0, elevation: 0, distance: REFERENCE_DISTANCE, lens: 'standard',
    })
    expect(LENS_LABEL.standard).toContain('50mm')
    expect(LENS_LABEL.wide).toContain('24mm')
    expect(FOCAL_LENGTH).toEqual({ standard: 50, wide: 24 })
  })
})

describe('方位角归一化 normalizeAzimuth（[-180, 180) 边界）', () => {
  it.each([
    [0, 0],
    [45, 45],
    [-45, -45],
    [179, 179],
    [180, -180],
    [-180, -180],
    [181, -179],
    [-181, 179],
    [359, -1],
    [360, 0],
    [540, -180],
    [-540, -180],
    [720, 0],
  ])('%i° → %i°', (input, expected) => {
    expect(normalizeAzimuth(input)).toBeCloseTo(expected, 10)
  })

  it('输出永远落在 [-180, 180)', () => {
    for (let value = -1000; value <= 1000; value += 7.5) {
      const normalized = normalizeAzimuth(value)
      expect(normalized).toBeGreaterThanOrEqual(-180)
      expect(normalized).toBeLessThan(180)
    }
  })

  it('非有限数按 0（正前方）处理', () => {
    expect(normalizeAzimuth(Number.NaN)).toBe(0)
    expect(normalizeAzimuth(Number.POSITIVE_INFINITY)).toBe(0)
    expect(normalizeAzimuth(Number.NEGATIVE_INFINITY)).toBe(0)
  })
})

describe('仰角 / 距离夹取', () => {
  it('仰角夹到 ±80，非有限数按 0', () => {
    expect(clampElevation(80)).toBe(80)
    expect(clampElevation(-80)).toBe(-80)
    expect(clampElevation(120)).toBe(80)
    expect(clampElevation(-120)).toBe(-80)
    expect(clampElevation(Number.NaN)).toBe(0)
  })

  it('距离夹到 [2, 10]，非有限数按参考距离 4.8', () => {
    expect(clampDistance(DISTANCE_MIN)).toBe(2)
    expect(clampDistance(DISTANCE_MAX)).toBe(10)
    expect(clampDistance(1)).toBe(2)
    expect(clampDistance(99)).toBe(10)
    expect(clampDistance(Number.NaN)).toBe(REFERENCE_DISTANCE)
  })
})

describe('景别判定阈值 3.5 / 7', () => {
  // 显式标注元组类型：否则 TS 会把每行推成 (string | number)[]，回调参数就拿不到精确类型
  const shotCases: Array<[number, string]> = [
    [2, 'close'],
    [3.5, 'close'],
    [3.51, 'medium'],
    [4.8, 'medium'],
    [6.99, 'medium'],
    [7, 'wide'],
    [10, 'wide'],
  ]

  it.each(shotCases)('距离 %s → %s', (distance, key) => {
    expect(getMultiAngleShot(distance).key).toBe(key)
  })

  it('越界距离先夹取再判定', () => {
    expect(getMultiAngleShot(1).key).toBe('close')
    expect(getMultiAngleShot(50).key).toBe('wide')
  })

  it('中英文说法都齐', () => {
    expect(getMultiAngleShot(2)).toMatchObject({ zh: '近景', en: 'close-up framing' })
    expect(getMultiAngleShot(5)).toMatchObject({ zh: '中景', en: 'medium framing' })
    expect(getMultiAngleShot(9)).toMatchObject({ zh: '远景', en: 'wide framing' })
  })
})

describe('球坐标 → 直角坐标', () => {
  it('正前方 = (0, 0, 4.8)', () => {
    expect(getMultiAngleCameraPosition({ azimuth: 0, elevation: 0, distance: 4.8 }))
      .toEqual({ x: 0, y: 0, z: 4.8 })
  })

  it('方位角 -90 落在 -X（画面左侧），+90 落在 +X（画面右侧）', () => {
    expect(getMultiAngleCameraPosition({ azimuth: -90, elevation: 0, distance: 4.8 }))
      .toEqual({ x: -4.8, y: 0, z: 0 })
    expect(getMultiAngleCameraPosition({ azimuth: 90, elevation: 0, distance: 4.8 }))
      .toEqual({ x: 4.8, y: 0, z: 0 })
  })

  it('正后方落在 -Z；抬到 90° 会被夹到 80°', () => {
    // 正后方时 x 会算成 -0（sin(-180°) 的符号），所以逐轴用 toBeCloseTo 比，避免 -0 !== 0 的假失败
    const rear = getMultiAngleCameraPosition({ azimuth: -180, elevation: 0, distance: 4.8 })
    expect(rear.x).toBeCloseTo(0, 10)
    expect(rear.y).toBeCloseTo(0, 10)
    expect(rear.z).toBeCloseTo(-4.8, 10)
    const top = getMultiAngleCameraPosition({ azimuth: 0, elevation: 90, distance: 4.8 })
    expect(top.y).toBeCloseTo(4.73, 2)
    expect(top.y).toBeLessThan(4.8)
  })
})

describe('提示词 buildMultiAnglePrompt', () => {
  const prompt = buildMultiAnglePrompt(settings({ azimuth: -45, elevation: 25, distance: 4.8 }))

  it('四段结构齐全：新机位 / 坐标系 / 距离景别 / 一致性', () => {
    expect(prompt).toContain('NEW CAMERA POSITION')
    expect(prompt).toContain('keep the subject and scene in their original world orientation')
    expect(prompt).toContain('Reference-image coordinates')
    expect(prompt).toContain('the original camera is (0, 0, 4.8)')
    expect(prompt).toContain('the new camera is (')
    expect(prompt).toContain('Camera distance: 4.8 normalized units')
    expect(prompt).toContain('use 1 times the framing scale of the reference image')
    expect(prompt).toContain('50mm equivalent standard lens')
    expect(prompt).toContain('Do not mirror the image, swap anatomical left and right')
  })

  it('左前 45° 的方位描述用 reference-image LEFT 一侧', () => {
    expect(prompt).toContain('orbited 45 degrees to reference-image LEFT')
    expect(prompt).not.toContain('behind the subject, opposite the original camera')
  })

  it('不使用 Toonflow 的 {{ref 1}} 占位符语法', () => {
    expect(prompt).not.toContain('{{')
  })
})

describe('后视判定 |azimuth| > 90（严格大于）', () => {
  const rearSentence = 'This is a near-180-degree view'
  const isRear = (azimuth: number) =>
    buildMultiAnglePrompt(settings({ azimuth })).includes(rearSentence)

  const rearCases: Array<[number, boolean]> = [
    [0, false],
    [90, false],
    [-90, false],
    [91, true],
    [-91, true],
    [135, true],
    [180, true],
    [-180, true],
  ]

  it.each(rearCases)('方位角 %i° → 后视 %s', (azimuth, expected) => {
    expect(isRear(azimuth)).toBe(expected)
  })

  it('后视提示词要写清「看到后脑勺、别把头转过来」', () => {
    const prompt = buildMultiAnglePrompt(settings({ azimuth: -180 }))
    expect(prompt).toContain('shows the back of the head')
    expect(prompt).toContain('do not turn the head toward the new camera')
  })
})

describe('读取不可信输入与中文摘要', () => {
  it('缺字段 / 类型错误 / 越界值都读成合法设置', () => {
    expect(readMultiAngleSettings(undefined)).toEqual(DEFAULT_MULTI_ANGLE)
    expect(readMultiAngleSettings({ azimuth: 'abc', elevation: null, distance: {}, lens: 'tele' }))
      .toEqual(DEFAULT_MULTI_ANGLE)
    expect(readMultiAngleSettings({ azimuth: 540, elevation: 300, distance: 0, lens: 'wide' }))
      .toEqual({ azimuth: -180, elevation: 80, distance: 2, lens: 'wide' })
  })

  it('中文摘要包含方位角/仰角/距离/景别/镜头，不出现英文提示词片段', () => {
    const text = describeMultiAngle(settings({ azimuth: -45, elevation: 0, distance: 4.8 }))
    expect(text).toBe('方位角 -45° · 仰角 0° · 距离 4.8 · 中景 · 50mm 标准镜头')
    expect(text).not.toContain('camera')
  })
})
