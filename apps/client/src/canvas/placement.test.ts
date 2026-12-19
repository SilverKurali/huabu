import { describe, expect, it } from 'vitest'

import { computePan, edgeZones, PAN_SPEED, type Rect } from './placement'

const rect: Rect = {
  left: 0,
  right: 1077,
  top: 48,
  bottom: 791,
  width: 1077,
  height: 743,
}

describe('computePan 四方向对称性', () => {
  const cy = (rect.top + rect.bottom) / 2
  const cx = (rect.left + rect.right) / 2

  it('中心不产生位移', () => {
    expect(computePan({ x: cx, y: cy }, rect)).toEqual({ dx: 0, dy: 0 })
  })

  it('左右速度大小相同、方向相反', () => {
    const left = computePan({ x: rect.left + 3, y: cy }, rect)
    const right = computePan({ x: rect.right - 3, y: cy }, rect)
    expect(left.dx).toBeGreaterThan(0)
    expect(right.dx).toBeLessThan(0)
    expect(Math.abs(Math.abs(left.dx) - Math.abs(right.dx))).toBeLessThan(1e-9)
  })

  it('上下速度大小相同、方向相反', () => {
    const top = computePan({ x: cx, y: rect.top + 3 }, rect)
    const bottom = computePan({ x: cx, y: rect.bottom - 3 }, rect)
    expect(top.dy).toBeGreaterThan(0)
    expect(bottom.dy).toBeLessThan(0)
    expect(Math.abs(Math.abs(top.dy) - Math.abs(bottom.dy))).toBeLessThan(1e-9)
  })

  it('四个方向贴边时的最大速度完全一致', () => {
    const speeds = [
      Math.abs(computePan({ x: rect.left, y: cy }, rect).dx),
      Math.abs(computePan({ x: rect.right, y: cy }, rect).dx),
      Math.abs(computePan({ x: cx, y: rect.top }, rect).dy),
      Math.abs(computePan({ x: cx, y: rect.bottom }, rect).dy),
    ]
    for (const s of speeds) expect(s).toBeCloseTo(PAN_SPEED, 9)
  })

  it('四个方向在同一相对位置的速度一致（按各自感应区归一）', () => {
    const { zoneX, zoneY } = edgeZones(rect)
    const ratio = 0.5 // 距离边缘为感应区的一半
    const speeds = [
      Math.abs(computePan({ x: rect.left + zoneX * ratio, y: cy }, rect).dx),
      Math.abs(computePan({ x: rect.right - zoneX * ratio, y: cy }, rect).dx),
      Math.abs(computePan({ x: cx, y: rect.top + zoneY * ratio }, rect).dy),
      Math.abs(computePan({ x: cx, y: rect.bottom - zoneY * ratio }, rect).dy),
    ]
    const max = Math.max(...speeds)
    const min = Math.min(...speeds)
    expect(max - min).toBeLessThan(1e-9)
    expect(max).toBeCloseTo(PAN_SPEED * 0.5, 9)
  })

  it('对角线速度不超过单方向上限（归一化）', () => {
    const corner = computePan({ x: rect.left + 1, y: rect.top + 1 }, rect)
    expect(Math.hypot(corner.dx, corner.dy)).toBeLessThanOrEqual(PAN_SPEED + 1e-9)
    expect(Math.hypot(corner.dx, corner.dy)).toBeGreaterThan(PAN_SPEED * 0.99)
  })

  it('对角线两轴分量相等（正方形感应区时）', () => {
    const square: Rect = { left: 0, right: 1000, top: 0, bottom: 1000, width: 1000, height: 1000 }
    const c = computePan({ x: 2, y: 2 }, square)
    expect(Math.abs(Math.abs(c.dx) - Math.abs(c.dy))).toBeLessThan(1e-9)
  })

  it('感应区按画布比例，且夹在 56–120 之间', () => {
    expect(edgeZones(rect).zoneX).toBeCloseTo(96.93, 1)
    expect(edgeZones(rect).zoneY).toBeCloseTo(66.87, 1)
    const tiny: Rect = { left: 0, right: 300, top: 0, bottom: 300, width: 300, height: 300 }
    expect(edgeZones(tiny).zoneX).toBe(56)
    const huge: Rect = { left: 0, right: 4000, top: 0, bottom: 4000, width: 4000, height: 4000 }
    expect(edgeZones(huge).zoneX).toBe(120)
  })
})
