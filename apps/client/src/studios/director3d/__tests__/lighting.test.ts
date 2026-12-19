import { describe, expect, it } from 'vitest'

import {
  KEY_LIGHT_AZIMUTH_RANGE,
  KEY_LIGHT_ELEVATION_RANGE,
  lightAngles,
  lightDirection,
  lightVector,
} from '@/studios/director3d/lighting'
import type { LightCfg } from '@/studios/director3d/types'

function cfg(azimuthDeg: number, elevationDeg: number): LightCfg {
  return { azimuthDeg, elevationDeg, color: '#ffffff', intensity: 1 }
}

describe('灯光方向：角度 <-> 向量', () => {
  it('方位角 0 / 仰角 0 = 灯在 +Z 正前方', () => {
    const vector = lightVector(cfg(0, 0))
    expect(vector.x).toBeCloseTo(0, 6)
    expect(vector.y).toBeCloseTo(0, 6)
    expect(vector.z).toBeCloseTo(1, 6)
  })

  it('方位角顺时针 90° = 灯在 +X', () => {
    const vector = lightVector(cfg(90, 0))
    expect(vector.x).toBeCloseTo(1, 6)
    expect(vector.z).toBeCloseTo(0, 6)
  })

  it('仰角 90° = 灯在头顶', () => {
    const vector = lightVector(cfg(0, 90))
    expect(vector.y).toBeCloseTo(1, 6)
  })

  it('lightDirection 是 lightVector 的反向（与上游 getLightingDirection 同口径）', () => {
    const direction = lightDirection(cfg(0, 0))
    expect(direction.x).toBeCloseTo(0, 6)
    expect(direction.y).toBeCloseTo(0, 6)
    expect(direction.z).toBeCloseTo(-1, 6)
  })

  it('角度 -> 向量 -> 角度 能回到原值', () => {
    for (const [azimuthDeg, elevationDeg] of [
      [-35, 45],
      [150, 30],
      [12, -20],
      [180, 0],
      [-90, 60],
    ]) {
      const angles = lightAngles(lightDirection(cfg(azimuthDeg, elevationDeg)))
      expect(angles.elevationDeg).toBeCloseTo(elevationDeg, 6)
      expect(angles.azimuthDeg).toBeCloseTo(azimuthDeg, 6)
    }
  })

  it('头顶正上方时水平分量退化，方位角保留兜底值', () => {
    const angles = lightAngles(lightDirection(cfg(37, 90)), 37)
    expect(angles.elevationDeg).toBeCloseTo(90, 6)
    expect(angles.azimuthDeg).toBeCloseTo(37, 6)
  })

  it('滑块范围与上游一致：方位角 ±180、仰角 -10..85', () => {
    expect(KEY_LIGHT_AZIMUTH_RANGE).toEqual([-180, 180])
    expect(KEY_LIGHT_ELEVATION_RANGE).toEqual([-10, 85])
  })
})
