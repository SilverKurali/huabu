import { describe, expect, it } from 'vitest'

import { POSE_PRESETS } from '../pose'
import { createEmptyScene, setJointRotation, setPosePreset } from '../scene'
import { parseSceneDoc } from '../types'

describe('静态人物文档语义', () => {
  it('新场景默认银发少女静态 GLB', () => {
    expect(createEmptyScene().subjects[0]).toMatchObject({
      kind: 'silverHairedGirl',
      name: '银发少女',
      pose: {},
    })
  })

  it('静态 GLB 文档沿用现有 version=3 解析', () => {
    const doc = createEmptyScene()
    doc.subjects[0]!.kind = 'silverHairedGirl'
    const parsed = parseSceneDoc(JSON.parse(JSON.stringify(doc)))
    expect(parsed.version).toBe(3)
    expect(parsed.subjects[0]!.kind).toBe('silverHairedGirl')
  })

  it('静态 GLB 拒绝姿势预设', () => {
    const doc = createEmptyScene()
    doc.subjects[0]!.kind = 'silverHairedGirl'
    expect(() => setPosePreset(doc, 'A', POSE_PRESETS[0]!.id)).toThrow(/静态 GLB 没有骨骼或动画/)
  })

  it('静态 GLB 拒绝关节旋转', () => {
    const doc = createEmptyScene()
    doc.subjects[0]!.kind = 'silverHairedGirl'
    expect(() => setJointRotation(doc, 'A', 'spine', { x: 0.1, y: 0, z: 0 })).toThrow(
      /静态 GLB 没有骨骼或动画/,
    )
  })
})
