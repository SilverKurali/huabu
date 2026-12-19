/**
 * 场景文档校验器：**宁可拒绝，也不静默修正**。
 * 这里逐条钉住「坏文档必须报错，且错误里带得上路径」。
 */
import { describe, expect, it } from 'vitest'

import { createEmptyScene } from '../scene'
import { MANNEQUIN_JOINTS, SceneDocError, parseSceneDoc } from '../types'

function draft(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(createEmptyScene())) as Record<string, unknown>
}

describe('parseSceneDoc：合法文档', () => {
  it('接受默认空场景，并原样返回（不偷偷补/删字段）', () => {
    const doc = createEmptyScene()
    expect(parseSceneDoc(doc)).toEqual(doc)
  })

  it('16 个关节名是唯一来源，且没有重名', () => {
    expect(MANNEQUIN_JOINTS).toHaveLength(16)
    expect(new Set(MANNEQUIN_JOINTS).size).toBe(16)
    expect(MANNEQUIN_JOINTS).toContain('leftAnkle')
  })
})

describe('parseSceneDoc：坏文档', () => {
  it('拒 position.y = NaN，并在消息里点出路径', () => {
    const doc = draft()
    const subjects = doc.subjects as Array<Record<string, unknown>>
    subjects[0]!.position = { x: 0, y: Number.NaN, z: 0 }
    expect(() => parseSceneDoc(doc)).toThrow(SceneDocError)
    expect(() => parseSceneDoc(doc)).toThrow(/subjects\[0\]\.position/)
  })

  it('拒重复 id', () => {
    const doc = draft()
    doc.shots = [
      { id: 'S01-01', label: 'A', height: 1.4, azimuthDeg: 0, elevationDeg: 6, distance: 5, target: { x: 0, y: 1.2, z: 0 }, fovDeg: 50, aspect: '16:9' },
      { id: 'S01-01', label: 'B', height: 1.4, azimuthDeg: 90, elevationDeg: 6, distance: 5, target: { x: 0, y: 1.2, z: 0 }, fovDeg: 50, aspect: '16:9' },
    ]
    expect(() => parseSceneDoc(doc)).toThrow(/重复/)
  })

  it('拒不存在的关节名', () => {
    const doc = draft()
    const subjects = doc.subjects as Array<Record<string, unknown>>
    subjects[0]!.pose = { tailBone: { x: 0, y: 0, z: 0 } }
    expect(() => parseSceneDoc(doc)).toThrow(/不是已知关节/)
  })

  it('拒未知版本 / 未知主体种类 / 未知画幅', () => {
    expect(() => parseSceneDoc({ ...draft(), version: 4 })).toThrow(/version/)
    const wrongKind = draft()
    ;(wrongKind.subjects as Array<Record<string, unknown>>)[0]!.kind = 'robot'
    expect(() => parseSceneDoc(wrongKind)).toThrow(/只支持 mannequin/)
    const wrongAspect = draft()
    ;(wrongAspect.shots as Array<Record<string, unknown>>)[0]!.aspect = '21:9'
    expect(() => parseSceneDoc(wrongAspect)).toThrow(/aspect/)
  })

  it('拒非对象输入', () => {
    expect(() => parseSceneDoc(null)).toThrow(SceneDocError)
    expect(() => parseSceneDoc('scene')).toThrow(SceneDocError)
  })
})
