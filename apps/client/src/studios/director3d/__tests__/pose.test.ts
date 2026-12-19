import { describe, expect, it } from 'vitest'

import {
  degreesToPose,
  findPosePreset,
  matchPosePreset,
  POSE_PRESETS,
  presetPose,
} from '@/studios/director3d/pose'

const DEG = Math.PI / 180

describe('姿势预设', () => {
  it('五个预设，顺序与界面下拉一致', () => {
    expect(POSE_PRESETS.map((preset) => preset.id)).toEqual(['stand', 'sit', 'walk', 'crossed', 'raise'])
    expect(POSE_PRESETS.map((preset) => preset.label)).toEqual([
      '站姿',
      '坐姿（无椅，落胯）',
      '走姿',
      '抱臂',
      '举手',
    ])
  })

  it('站姿就是零旋转、不升降', () => {
    expect(presetPose(POSE_PRESETS[0]!)).toEqual({})
    expect(POSE_PRESETS[0]!.bodyOffsetY).toBe(0)
  })

  it('坐姿把大腿抬平、小腿垂下，并整体落胯 0.45 米', () => {
    const sit = findPosePreset('sit')
    expect(sit).toBeDefined()
    const pose = presetPose(sit!)
    expect(pose.leftHip?.x).toBeCloseTo(-85 * DEG, 9)
    expect(pose.rightKnee?.x).toBeCloseTo(85 * DEG, 9)
    expect(sit!.bodyOffsetY).toBeCloseTo(-0.45, 9)
  })

  it('度 -> 弧度：缺省分量补 0', () => {
    const pose = degreesToPose({ head: { x: 90 } })
    expect(pose.head).toEqual({ x: 90 * DEG, y: 0, z: 0 })
  })

  it('每个预设都能被反查出来（界面据此把下拉拨到那一项）', () => {
    for (const preset of POSE_PRESETS) {
      expect(matchPosePreset(presetPose(preset), preset.bodyOffsetY)).toBe(preset.id)
    }
  })

  it('手改过一个关节就认不出预设，返回 null 而不是猜', () => {
    const pose = presetPose(findPosePreset('sit')!)
    pose.head = { x: 0.3, y: 0, z: 0 }
    expect(matchPosePreset(pose, -0.45)).toBeNull()
  })

  it('升降对不上也认不出（落胯值属于预设的一部分）', () => {
    const pose = presetPose(findPosePreset('sit')!)
    expect(matchPosePreset(pose, 0)).toBeNull()
  })

  it('未知预设 id 返回 undefined', () => {
    expect(findPosePreset('flying')).toBeUndefined()
  })
})
