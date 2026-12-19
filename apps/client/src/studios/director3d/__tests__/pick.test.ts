import { describe, expect, it } from 'vitest'

import { eulerFromDrag, JOINT_DRAG_DEG_PER_PIXEL, pickJoint, pointerToNdc } from '@/studios/director3d/pick'
import { createEmptyScene } from '@/studios/director3d/scene'
import { buildStage, makeCamera } from '@/studios/director3d/stage'

const DEG = Math.PI / 180
const RECT = { left: 100, top: 50, width: 800, height: 450 }

describe('pointerToNdc', () => {
  it('画布正中 = (0,0)', () => {
    const ndc = pointerToNdc(RECT, 500, 275)
    expect(ndc.x).toBeCloseTo(0, 9)
    expect(ndc.y).toBeCloseTo(0, 9)
  })

  it('左上角 = (-1, 1)，右下角 = (1, -1)（y 轴朝上）', () => {
    expect(pointerToNdc(RECT, 100, 50)).toEqual({ x: -1, y: 1 })
    expect(pointerToNdc(RECT, 900, 500)).toEqual({ x: 1, y: -1 })
  })

  it('尺寸为 0 时不产生 NaN（除数兜底为 1）', () => {
    const ndc = pointerToNdc({ left: 0, top: 0, width: 0, height: 0 }, 10, 10)
    expect(Number.isFinite(ndc.x)).toBe(true)
    expect(Number.isFinite(ndc.y)).toBe(true)
  })
})

describe('eulerFromDrag', () => {
  it('没动就不改', () => {
    expect(eulerFromDrag({ x: 0.2, y: -0.1, z: 0.05 }, 0, 0)).toEqual({ x: 0.2, y: -0.1, z: 0.05 })
  })

  it('往上拖 20 像素 = 绕 X 转 +10°（抬起来）', () => {
    const rotation = eulerFromDrag({ x: 0, y: 0, z: 0 }, 0, -20)
    expect(rotation.x).toBeCloseTo(20 * JOINT_DRAG_DEG_PER_PIXEL * DEG, 4)
    expect(rotation.y).toBe(0)
    expect(rotation.z).toBe(0)
  })

  it('往右拖 40 像素 = 绕 Y 转 +20°', () => {
    const rotation = eulerFromDrag({ x: 0, y: 0, z: 0 }, 40, 0)
    expect(rotation.y).toBeCloseTo(40 * JOINT_DRAG_DEG_PER_PIXEL * DEG, 4)
  })

  it('Z 轴不动，结果保留 4 位小数', () => {
    const rotation = eulerFromDrag({ x: 0, y: 0, z: 0.123456 }, 7, 9)
    expect(rotation.z).toBe(0.123456)
    expect(rotation.x).toBe(Math.round(rotation.x * 1e4) / 1e4)
  })

  it('灵敏度是 1 像素 0.5°', () => {
    expect(JOINT_DRAG_DEG_PER_PIXEL).toBe(0.5)
  })
})

describe('pickJoint：在真实舞台上做射线拾取', () => {
  const doc = createEmptyScene()
  doc.subjects[0]!.kind = 'mannequin'
  const shot = doc.shots[0]!
  const scene = buildStage(doc)
  const camera = makeCamera(shot, 960, 540)

  it('镜头对准人偶，正中射线必须命中某个关节，且知道是哪个主体', () => {
    const hit = pickJoint({ scene, camera, ndc: { x: 0, y: 0 } })
    expect(hit).not.toBeNull()
    expect(hit!.subjectId).toBe(doc.subjects[0]!.id)
    expect(typeof hit!.joint).toBe('string')
    expect(hit!.distance).toBeGreaterThan(0)
  })

  it('点到画面边角（空处）返回 null，调用方据此退回「转机位」', () => {
    expect(pickJoint({ scene, camera, ndc: { x: 0.99, y: 0.99 } })).toBeNull()
    expect(pickJoint({ scene, camera, ndc: { x: -0.99, y: -0.99 } })).toBeNull()
  })

  it('射线若被遮挡在网格之外也不会崩（无命中即 null）', () => {
    const behind = makeCamera({ ...shot, azimuthDeg: 0, elevationDeg: 80, distance: 40 }, 960, 540)
    const hit = pickJoint({ scene, camera: behind, ndc: { x: 0.5, y: 0.98 } })
    expect(hit === null || typeof hit.joint === 'string').toBe(true)
  })
})
