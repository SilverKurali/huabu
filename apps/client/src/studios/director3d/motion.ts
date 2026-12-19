/**
 * 镜头运动：关键帧 → 任意时刻的机位视角。
 *
 * 两个刻意的设计选择：
 *
 * 1. **插值在参数空间做**（方位角/仰角/距离/高度/视场角/目标点），不对相机世界
 *    坐标做笛卡尔 lerp。参数空间插值天然沿弧线走，"环绕"不会走直线穿过人偶；
 *    而方位角 0→180 的中点是 90°（即机位在 (5,1.2,0)），是能直接断言的数字。
 *
 * 2. **只做采样，不做播放**。这一层完全不需要渲染器：给 t 就能算出机位，
 *    所以运镜的正确性可以在 jsdom 里逐值验证。播放循环留给 P4-full，本轮不做。
 *
 * 本文件不 import three。
 */
import { cameraPositionFromView } from './shot.js'
import {
  type CameraFrame,
  type CameraMotion,
  type MotionEasing,
  type Shot,
  type ShotView,
  type Vec3,
} from './types.js'

/** 预设运镜的默认时长（秒）。三帧静帧按 0 / 中段 / 末帧取样。 */
export const MOTION_PRESET_DURATION_S = 5

/**
 * 运镜预设：id 与中文名**必须与 `canvas/nodes/cameraMotions.ts` 的 10 条完全一致**。
 *
 * 用户在 3D 台选"环绕"，生成视频时的提示词也是"环绕" —— 同一个词不能两处叫两个名。
 * 这条一致性由 `__tests__/motion.test.ts` 直接 import 上游表逐条比对。
 */
export type MotionPresetId =
  | 'push-in'
  | 'pull-back'
  | 'pan-left'
  | 'pan-right'
  | 'tilt-up'
  | 'tilt-down'
  | 'follow'
  | 'orbit'
  | 'crane'
  | 'handheld'

export interface MotionPreset {
  id: MotionPresetId
  label: string
}

export const MOTION_PRESETS: readonly MotionPreset[] = [
  { id: 'push-in', label: '推近' },
  { id: 'pull-back', label: '拉远' },
  { id: 'pan-left', label: '左摇' },
  { id: 'pan-right', label: '右摇' },
  { id: 'tilt-up', label: '上摇' },
  { id: 'tilt-down', label: '下摇' },
  { id: 'follow', label: '跟随' },
  { id: 'orbit', label: '环绕' },
  { id: 'crane', label: '升降' },
  { id: 'handheld', label: '手持' },
]

export function findMotionPreset(id: string): MotionPreset | null {
  return MOTION_PRESETS.find((item) => item.id === id) ?? null
}

/** 从一个机位取出视角参数（关键帧里存的就是这一组）。 */
export function shotViewOf(shot: Shot): ShotView {
  return {
    height: shot.height,
    azimuthDeg: shot.azimuthDeg,
    elevationDeg: shot.elevationDeg,
    distance: shot.distance,
    target: shot.target,
    fovDeg: shot.fovDeg,
  }
}

/**
 * 两个方位角之间的**最短**转角，结果落在 (-180, 180]。
 *
 * 170° → -170° 的答案是 +20°（往前走 20 度），不是 -340°（绕一大圈）。
 * 漏了这一步，机位会为了 20 度的差别环绕大半圈，用户看到的是"镜头抽风"。
 */
export function shortestAngleDelta(fromDeg: number, toDeg: number): number {
  const raw = ((toDeg - fromDeg + 180) % 360 + 360) % 360 - 180
  // 正好 180° 时上面给出 -180，取哪个方向都等价，统一成 180 便于断言。
  return raw === -180 ? 180 : raw
}

/** 把角度折回 (-180, 180]，避免关键帧里存储无意义的 350°。 */
export function wrapDeg(deg: number): number {
  const raw = ((deg + 180) % 360 + 360) % 360 - 180
  return raw === -180 ? 180 : raw
}

/**
 * 缓动：把 0..1 的线性进度映射成 0..1 的实际进度。
 *
 *   linear —— 匀速
 *   smooth —— 平滑起停（smoothstep）
 *   cut    —— **硬切，不插值**：时间没到就保持前一帧，到了才跳过去
 */
export function easeProgress(easing: MotionEasing, p: number): number {
  if (p <= 0) return 0
  if (easing === 'cut') return p >= 1 ? 1 : 0
  if (easing === 'smooth') return p * p * (3 - 2 * p)
  return p
}

function lerp(from: number, to: number, p: number): number {
  return from + (to - from) * p
}

function lerpView(prev: ShotView, next: ShotView, p: number): ShotView {
  return {
    height: lerp(prev.height, next.height, p),
    // 方位角走最短路径，其余分量线性插值。
    azimuthDeg: prev.azimuthDeg + shortestAngleDelta(prev.azimuthDeg, next.azimuthDeg) * p,
    elevationDeg: lerp(prev.elevationDeg, next.elevationDeg, p),
    distance: lerp(prev.distance, next.distance, p),
    fovDeg: lerp(prev.fovDeg, next.fovDeg, p),
    target: {
      x: lerp(prev.target.x, next.target.x, p),
      y: lerp(prev.target.y, next.target.y, p),
      z: lerp(prev.target.z, next.target.z, p),
    },
  }
}

/** 运镜总时长（秒）：最后一帧的时间；没有运镜就是 0。 */
export function motionDuration(motion: CameraMotion | undefined): number {
  const frames = motion?.frames ?? []
  return frames.length === 0 ? 0 : frames[frames.length - 1]!.time
}

/**
 * 采样：给一个时刻，算出那一刻的机位视角。
 *
 * 没有运镜（v1 存档或用户没选预设）时按**静态机位**处理 —— 这正是 v1 的语义，
 * 所以老存档不需要任何转换就能继续用。
 */
export function sampleShotView(shot: Shot, timeSec: number): ShotView {
  const frames = shot.motion?.frames ?? []
  if (frames.length === 0) return shotViewOf(shot)
  const first = frames[0]!
  if (timeSec <= first.time) return first.view
  for (let index = 1; index < frames.length; index += 1) {
    const prev = frames[index - 1]!
    const next = frames[index]!
    if (timeSec <= next.time) {
      const span = next.time - prev.time
      const raw = span <= 0 ? 1 : (timeSec - prev.time) / span
      return lerpView(prev.view, next.view, easeProgress(next.easing, raw))
    }
  }
  return frames[frames.length - 1]!.view
}

/** t 时刻的相机世界坐标（三帧静帧断言用）。 */
export function sampleCameraPosition(shot: Shot, timeSec: number): Vec3 {
  return cameraPositionFromView(sampleShotView(shot, timeSec))
}

/** 三帧静帧的采样时刻：0 / 中段 / 末帧；没有运镜时只有一个 0。 */
export function motionFrameTimes(motion: CameraMotion | undefined): number[] {
  const end = motionDuration(motion)
  if (end <= 0) return [0]
  return [0, end / 2, end]
}

function clampView(view: ShotView): ShotView {
  return {
    height: clampRange(view.height, 0.2, 20),
    azimuthDeg: wrapDeg(view.azimuthDeg),
    elevationDeg: clampRange(view.elevationDeg, -80, 80),
    distance: clampRange(view.distance, 0.8, 40),
    fovDeg: clampRange(view.fovDeg, 18, 90),
    target: view.target,
  }
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function frameAt(
  base: ShotView,
  time: number,
  easing: MotionEasing,
  patch: Partial<ShotView>,
): CameraFrame {
  return {
    time,
    easing,
    view: clampView({
      ...base,
      ...patch,
      target: patch.target ?? base.target,
    }),
  }
}

/**
 * 预设 → 关键帧。预设只是"两个关键帧的生成器"，没有任何魔法。
 *
 * 全部是确定性计算（`handheld` 也是固定的小幅摆动，不是随机数）：
 * 同一份场景同一预设，生成的关键帧每次都一样，否则存档与测试都不可复现。
 */
export function presetFrames(base: ShotView, presetId: string): CameraFrame[] {
  const end = MOTION_PRESET_DURATION_S
  switch (presetId) {
    case 'push-in':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { distance: base.distance * 0.65 })]
    case 'pull-back':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { distance: base.distance * 1.45 })]
    case 'pan-left':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { azimuthDeg: base.azimuthDeg - 30 })]
    case 'pan-right':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { azimuthDeg: base.azimuthDeg + 30 })]
    case 'tilt-up':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { elevationDeg: base.elevationDeg - 22 })]
    case 'tilt-down':
      return [frameAt(base, 0, 'smooth', {}), frameAt(base, end, 'smooth', { elevationDeg: base.elevationDeg + 22 })]
    case 'follow':
      return [
        frameAt(base, 0, 'smooth', {}),
        frameAt(base, end, 'smooth', {
          azimuthDeg: base.azimuthDeg + 12,
          distance: base.distance * 0.85,
          height: base.height + 0.2,
        }),
      ]
    case 'orbit':
      return [frameAt(base, 0, 'linear', {}), frameAt(base, end, 'linear', { azimuthDeg: base.azimuthDeg + 110 })]
    case 'crane':
      return [
        frameAt(base, 0, 'smooth', {}),
        frameAt(base, end, 'smooth', { height: base.height + 1.6, elevationDeg: base.elevationDeg - 6 }),
      ]
    case 'handheld': {
      // 固定的五帧小幅摆动：有抖动感，但每次生成完全一致（可用可复现）。
      const steps = [
        { at: 0, az: 0, el: 0 },
        { at: end * 0.25, az: 1.4, el: 0.7 },
        { at: end * 0.5, az: -1.0, el: -0.6 },
        { at: end * 0.75, az: 0.9, el: 0.5 },
        { at: end, az: 0, el: 0 },
      ]
      return steps.map((step) =>
        frameAt(base, step.at, 'smooth', {
          azimuthDeg: base.azimuthDeg + step.az,
          elevationDeg: base.elevationDeg + step.el,
        }),
      )
    }
    default:
      return []
  }
}

/** 预设 → 一整个 CameraMotion（写进文档用）。未知预设返回 null，让上层报错。 */
export function motionForPreset(base: ShotView, presetId: string): CameraMotion | null {
  const preset = findMotionPreset(presetId)
  if (!preset) return null
  const frames = presetFrames(base, preset.id)
  return frames.length === 0 ? null : { preset: preset.id, frames }
}
