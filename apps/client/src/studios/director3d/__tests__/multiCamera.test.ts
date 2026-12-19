import { describe, expect, it } from 'vitest'

import {
  addShot,
  createEmptyScene,
  ensureFourShots,
  fourCameraShots,
  nextShotId,
  setJointRotation,
  setPosePreset,
} from '@/studios/director3d/scene'
import { parseSceneDoc, type MannequinJoint } from '@/studios/director3d/types'

const DEG = Math.PI / 180

function mannequinScene() {
  const doc = createEmptyScene()
  doc.subjects[0]!.kind = 'mannequin'
  return doc
}

describe('多机位：机位列表只在页内扩展，不经过协议', () => {
  it('下一号按占用算：已有 S01-01 → S01-02', () => {
    expect(nextShotId(createEmptyScene())).toBe('S01-02')
  })

  it('加一个机位会追加到列表尾并抬 revision', () => {
    const doc = createEmptyScene()
    const next = addShot(doc)
    expect(next.shots).toHaveLength(2)
    expect(next.shots[1]!.id).toBe('S01-02')
    expect(next.revision).toBe(doc.revision + 1)
    expect(doc.shots).toHaveLength(1) // 原文档不被改动
  })

  it('重复 id 直接报错，不静默覆盖', () => {
    const doc = createEmptyScene()
    expect(() => addShot(doc, fourCameraShots()[0]!)).toThrow('场景里已经有机位 S01-01')
  })

  it('四个常用机位：正面中景 / 右侧 3/4 / 高位俯拍 / 背面全景', () => {
    const shots = fourCameraShots()
    expect(shots.map((shot) => shot.id)).toEqual(['S01-01', 'S01-02', 'S01-03', 'S01-04'])
    expect(shots.map((shot) => shot.label)).toEqual(['正面中景', '右侧 3/4', '高位俯拍', '背面全景'])
    expect(new Set(shots.map((shot) => shot.azimuthDeg)).size).toBe(4)
    expect(shots[2]!.elevationDeg).toBeGreaterThan(shots[0]!.elevationDeg)
    expect(shots.every((shot) => shot.aspect === '16:9')).toBe(true)
  })

  it('补足四机位时不覆盖用户已改过的同号机位', () => {
    const doc = createEmptyScene()
    const moved = { ...doc, shots: [{ ...doc.shots[0]!, azimuthDeg: 30, distance: 3.5 }] }
    const next = ensureFourShots(moved)
    expect(next.shots).toHaveLength(4)
    expect(next.shots[0]!.azimuthDeg).toBe(30)
    expect(next.shots[0]!.distance).toBe(3.5)
  })

  it('已经够四机位就原样返回', () => {
    const doc = ensureFourShots(createEmptyScene())
    expect(ensureFourShots(doc)).toBe(doc)
  })
})

describe('页内改姿势 / 拖关节', () => {
  it('套预设：pose 整套覆盖，同时带上升降', () => {
    const doc = mannequinScene()
    const next = setPosePreset(doc, doc.subjects[0]!.id, 'sit')
    expect(next.subjects[0]!.bodyOffsetY).toBeCloseTo(-0.45, 9)
    expect(next.subjects[0]!.pose.leftHip?.x).toBeCloseTo(-85 * DEG, 9)
    expect(next.revision).toBe(doc.revision + 1)
  })

  it('未知预设报错', () => {
    const doc = mannequinScene()
    expect(() => setPosePreset(doc, doc.subjects[0]!.id, 'flying')).toThrow('没有姿势预设 flying')
  })

  it('拖关节只改那一个关节，其余姿势原样', () => {
    const doc = setPosePreset(mannequinScene(), 'A', 'walk')
    const before = doc.subjects[0]!.pose
    const next = setJointRotation(doc, 'A', 'head', { x: 0.4, y: 0.1, z: 0 })
    expect(next.subjects[0]!.pose.head).toEqual({ x: 0.4, y: 0.1, z: 0 })
    expect(next.subjects[0]!.pose.leftHip).toEqual(before.leftHip)
    expect(next.subjects[0]!.pose.rightKnee).toEqual(before.rightKnee)
  })

  it('未知关节报错', () => {
    const doc = mannequinScene()
    // 故意绕过类型，确认运行时也拦得住（拾取层可能传来任何字符串）
    const bogus = 'tail' as unknown as MannequinJoint
    expect(() => setJointRotation(doc, 'A', bogus, { x: 0, y: 0, z: 0 })).toThrow('未知关节 tail')
  })
})

describe('bodyOffsetY 落库校验', () => {
  it('合法升降值能存能读', () => {
    const doc = setPosePreset(mannequinScene(), 'A', 'sit')
    const parsed = parseSceneDoc(JSON.parse(JSON.stringify(doc)))
    expect(parsed.subjects[0]!.bodyOffsetY).toBeCloseTo(-0.45, 9)
  })

  it('超出 ±2 米的范围被拒，错误带路径', () => {
    const doc = JSON.parse(JSON.stringify(createEmptyScene()))
    doc.subjects[0].bodyOffsetY = 5
    expect(() => parseSceneDoc(doc)).toThrow(/subjects\[0\]\.bodyOffsetY/)
  })
})
