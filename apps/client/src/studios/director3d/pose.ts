/**
 * 姿势预设：给「站 / 坐 / 走 / 抱臂 / 举手」五个常用体态，一键换姿势。
 *
 * 这是本轮对上游的交代方式：**上游那套「拖关节」编辑器我们没移植**（1836 行 Vue UI），
 * 代替方案是「预设 + 少量数值」——够摆参考位，也不假装自己是动画工具。
 *
 * 角度一律用**度**写在这里，落库前转弧度（`Vec3` 里存的是弧度，与 three 的 rotation 一致）。
 * 语义：每个关节绕自身父关节的欧拉角，零旋转 = 自然下垂站姿。
 */
import type { MannequinJoint, Vec3 } from './types.js'

export type PosePresetId = 'stand' | 'sit' | 'walk' | 'crossed' | 'raise'

export interface PosePreset {
  id: PosePresetId
  label: string
  /** 关节名 → 相对父关节的欧拉角（度）。 */
  degrees: Partial<Record<MannequinJoint, { x?: number; y?: number; z?: number }>>
  /** 整体升降（米）：坐姿要落胯，否则脚会离地。 */
  bodyOffsetY: number
}

/**
 * 五个预设。哪一条都可以照着自己的身体比一下：
 * 站姿全零；坐姿是「大腿抬平 + 小腿垂下 + 整体落胯」；
 * 抱臂是「上臂前抬 + 前臂内收」；举手是「单臂抬到接近竖直」。
 */
export const POSE_PRESETS: readonly PosePreset[] = [
  { id: 'stand', label: '站姿', degrees: {}, bodyOffsetY: 0 },
  {
    id: 'sit',
    label: '坐姿（无椅，落胯）',
    degrees: {
      spine: { x: -6 },
      leftHip: { x: -85 },
      rightHip: { x: -85 },
      leftKnee: { x: 85 },
      rightKnee: { x: 85 },
      leftShoulder: { x: -12 },
      rightShoulder: { x: -12 },
      leftElbow: { x: -25 },
      rightElbow: { x: -25 },
    },
    bodyOffsetY: -0.45,
  },
  {
    id: 'walk',
    label: '走姿',
    degrees: {
      leftHip: { x: -26 },
      rightHip: { x: 22 },
      leftKnee: { x: 14 },
      rightKnee: { x: 28 },
      leftShoulder: { x: -22 },
      rightShoulder: { x: 20 },
      leftElbow: { x: -14 },
      rightElbow: { x: -10 },
    },
    bodyOffsetY: 0,
  },
  {
    id: 'crossed',
    label: '抱臂',
    degrees: {
      leftShoulder: { x: -72, z: 18 },
      rightShoulder: { x: -72, z: -18 },
      leftElbow: { x: -88 },
      rightElbow: { x: -88 },
    },
    bodyOffsetY: 0,
  },
  {
    id: 'raise',
    label: '举手',
    degrees: {
      rightShoulder: { x: -168 },
      rightElbow: { x: -6 },
      leftShoulder: { x: -8 },
    },
    bodyOffsetY: 0,
  },
]

/** 度 → 弧度，缺省分量补 0（预设里只写要动的那一两个轴）。 */
export function degreesToPose(
  degrees: Partial<Record<MannequinJoint, { x?: number; y?: number; z?: number }>>,
): Partial<Record<MannequinJoint, Vec3>> {
  const pose: Partial<Record<MannequinJoint, Vec3>> = {}
  for (const [joint, rotation] of Object.entries(degrees)) {
    pose[joint as MannequinJoint] = {
      x: ((rotation?.x ?? 0) * Math.PI) / 180,
      y: ((rotation?.y ?? 0) * Math.PI) / 180,
      z: ((rotation?.z ?? 0) * Math.PI) / 180,
    }
  }
  return pose
}

/** 预设 → 可直接写进文档的 pose。 */
export function presetPose(preset: PosePreset): Partial<Record<MannequinJoint, Vec3>> {
  return degreesToPose(preset.degrees)
}

export function findPosePreset(id: string): PosePreset | undefined {
  return POSE_PRESETS.find((item) => item.id === id)
}

/**
 * 反查当前姿势对应哪个预设（界面里把下拉框拨到那一项）。
 * 关节顺序、分量精度都要一致才算命中：判不出来就返回 null，不猜。
 */
export function matchPosePreset(
  pose: Partial<Record<MannequinJoint, Vec3>>,
  bodyOffsetY: number,
): PosePresetId | null {
  for (const preset of POSE_PRESETS) {
    if (Math.abs(preset.bodyOffsetY - bodyOffsetY) > 1e-6) continue
    const expected = presetPose(preset)
    const expectedKeys = Object.keys(expected).sort()
    const actualKeys = Object.keys(pose).sort()
    if (expectedKeys.length !== actualKeys.length) continue
    if (expectedKeys.some((key, index) => key !== actualKeys[index])) continue
    if (expectedKeys.every((key) => sameRotation(expected[key as MannequinJoint], pose[key as MannequinJoint]))) {
      return preset.id
    }
  }
  return null
}

function sameRotation(left: Vec3 | undefined, right: Vec3 | undefined): boolean {
  if (!left || !right) return false
  return (
    Math.abs(left.x - right.x) < 1e-6 &&
    Math.abs(left.y - right.y) < 1e-6 &&
    Math.abs(left.z - right.z) < 1e-6
  )
}
