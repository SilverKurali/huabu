/**
 * 机位几何：世界坐标是唯一真源，画面坐标只是派生。
 *
 * 角度约定（与 mannequin 一致：+Z 是角色正面、+X 是角色左侧）：
 *   azimuthDeg = 0   → 机位在角色正前方（+Z 侧）看向原点
 *   azimuthDeg = 90  → 机位在 +X 侧
 *   elevationDeg > 0 → 机位更高（俯视）
 */
import { describe, expect, it } from 'vitest'

import { defaultSubject } from '../scene'
import {
  requireShot,
  requireSubject,
  shotCameraPosition,
  subjectScreenPlacement,
} from '../shot'
import type { Shot, Subject } from '../types'

function shot(patch: Partial<Shot> = {}): Shot {
  return {
    id: 'S01-01',
    label: '正面中景',
    height: 1.2,
    azimuthDeg: 0,
    elevationDeg: 0,
    distance: 5,
    target: { x: 0, y: 1.2, z: 0 },
    fovDeg: 50,
    aspect: '16:9',
    intent: '',
    sourceGroupId: 'scene-1',
    videoPrompt: '',
    referenceAssetIds: [],
    ...patch,
  }
}

const close = (value: number, expected: number): void => {
  expect(value).toBeCloseTo(expected, 6)
}

describe('shotCameraPosition：方位角决定机位落点', () => {
  it('azimuth 0 → (0, 1.2, 5)', () => {
    const position = shotCameraPosition(shot({ azimuthDeg: 0 }))
    close(position.x, 0)
    close(position.y, 1.2)
    close(position.z, 5)
  })

  it('azimuth 90 → (5, 1.2, 0)', () => {
    const position = shotCameraPosition(shot({ azimuthDeg: 90 }))
    close(position.x, 5)
    close(position.y, 1.2)
    close(position.z, 0)
  })

  it('azimuth 180 → (0, 1.2, -5)', () => {
    const position = shotCameraPosition(shot({ azimuthDeg: 180 }))
    close(position.x, 0)
    close(position.y, 1.2)
    close(position.z, -5)
  })

  it('仰角 45° 时机位比 height 更高，且水平距离缩短', () => {
    const position = shotCameraPosition(shot({ elevationDeg: 45 }))
    expect(position.y).toBeGreaterThan(1.2)
    close(position.y, 1.2 + 5 * Math.SQRT1_2)
    close(position.z, 5 * Math.SQRT1_2)
  })

  it('目标点平移时机位跟着平移（机位是相对目标的极坐标）', () => {
    const position = shotCameraPosition(shot({ target: { x: 2, y: 1.2, z: -3 } }))
    close(position.x, 2)
    close(position.z, -3 + 5)
  })
})

describe('subjectScreenPlacement：派生画面坐标', () => {
  it('人偶站在正前方 5 米 → 画面中心 (u≈0.5, v≈0.5) 且可见', () => {
    const subject: Subject = defaultSubject()
    const placement = subjectScreenPlacement(shot(), subject)
    close(placement.u, 0.5)
    close(placement.v, 0.5)
    expect(placement.visible).toBe(true)
    expect(placement.scale).toBeGreaterThan(0)
  })

  it('人偶在机位背后 → 不可见', () => {
    const subject: Subject = { ...defaultSubject(), position: { x: 0, y: 0, z: 10 } }
    const placement = subjectScreenPlacement(shot(), subject)
    expect(placement.visible).toBe(false)
  })

  it('人偶往 +X 挪 → u 变大（画面里往右走）', () => {
    const subject: Subject = { ...defaultSubject(), position: { x: 1, y: 0, z: 0 } }
    expect(subjectScreenPlacement(shot(), subject).u).toBeGreaterThan(0.5)
  })
})

describe('requireShot / requireSubject', () => {
  it('找不到就抛中文错', () => {
    const doc = { shots: [shot()], subjects: [defaultSubject()] }
    expect(requireShot(doc, 'S01-01').id).toBe('S01-01')
    expect(requireSubject(doc, 'A').id).toBe('A')
    expect(() => requireShot(doc, 'S09-09')).toThrow('场景里没有机位 S09-09')
    expect(() => requireSubject(doc, 'Z')).toThrow('场景里没有主体 Z')
  })
})
