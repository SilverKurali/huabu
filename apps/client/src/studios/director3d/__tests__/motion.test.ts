import { describe, expect, it } from 'vitest'

import { CAMERA_MOTIONS } from '@/canvas/nodes/cameraMotions'

import {
  MOTION_PRESETS,
  MOTION_PRESET_DURATION_S,
  easeProgress,
  findMotionPreset,
  motionDuration,
  motionForPreset,
  motionFrameTimes,
  presetFrames,
  sampleCameraPosition,
  sampleShotView,
  shortestAngleDelta,
  shotViewOf,
} from '../motion'
import { createEmptyScene, defaultShot, setShotMotion } from '../scene'
import { parseSceneDoc, type CameraFrame, type Shot, type ShotView } from '../types'

/** 一个干净的机位：距离 5、高度 1.2、目标 (0,1.2,0)，于是 azimuth 0 → 机位在 (0,1.2,5)。 */
function baseShot(): Shot {
  return { ...defaultShot(), height: 1.2, elevationDeg: 0, distance: 5, target: { x: 0, y: 1.2, z: 0 } }
}

function frame(time: number, azimuthDeg: number, easing: CameraFrame['easing'] = 'linear'): CameraFrame {
  return { time, easing, view: { ...shotViewOf(baseShot()), azimuthDeg } }
}

describe('运镜预设与上游运镜表同源', () => {
  it('id 与中文名和 canvas/nodes/cameraMotions.ts 完全一致（同一个词不能两处叫两个名）', () => {
    expect(MOTION_PRESETS.map((item) => item.id)).toEqual(CAMERA_MOTIONS.map((item) => item.id))
    expect(MOTION_PRESETS.map((item) => item.label)).toEqual(CAMERA_MOTIONS.map((item) => item.label))
  })

  it('十个预设都能生成关键帧，且从当前机位出发（第一帧 = 当前视角）', () => {
    const base = shotViewOf(baseShot())
    for (const preset of MOTION_PRESETS) {
      const motion = motionForPreset(base, preset.id)
      expect(motion, preset.id).not.toBeNull()
      expect(motion!.preset).toBe(preset.id)
      expect(motion!.frames.length).toBeGreaterThanOrEqual(2)
      expect(motion!.frames[0]!.time).toBe(0)
      expect(motion!.frames[0]!.view).toEqual(base)
      expect(motion!.frames.at(-1)!.time).toBe(MOTION_PRESET_DURATION_S)
    }
  })

  it('未知预设返回 null，不猜一个默认值', () => {
    expect(motionForPreset(shotViewOf(baseShot()), 'dolly-zoom')).toBeNull()
    expect(findMotionPreset('dolly-zoom')).toBeNull()
    expect(presetFrames(shotViewOf(baseShot()), 'dolly-zoom')).toEqual([])
  })

  it('推近缩短距离、拉远拉长距离、环绕改方位角（方向不能反）', () => {
    const base = shotViewOf(baseShot())
    const pushIn = motionForPreset(base, 'push-in')!
    expect(pushIn.frames.at(-1)!.view.distance).toBeLessThan(base.distance)
    const pullBack = motionForPreset(base, 'pull-back')!
    expect(pullBack.frames.at(-1)!.view.distance).toBeGreaterThan(base.distance)
    const orbit = motionForPreset(base, 'orbit')!
    expect(orbit.frames.at(-1)!.view.azimuthDeg).toBeGreaterThan(base.azimuthDeg)
    const panLeft = motionForPreset(base, 'pan-left')!
    expect(panLeft.frames.at(-1)!.view.azimuthDeg).toBeLessThan(base.azimuthDeg)
  })
})

describe('参数空间采样：给定 t 就是确定的机位', () => {
  it('方位角 0 → 180 的线性运镜，中点是 90°（机位落在 (5,1.2,0)）', () => {
    const shot = { ...baseShot(), motion: { frames: [frame(0, 0), frame(10, 180)] } }
    const start = sampleCameraPosition(shot, 0)
    const mid = sampleCameraPosition(shot, 5)
    const end = sampleCameraPosition(shot, 10)
    expect(start.x).toBeCloseTo(0, 6)
    expect(start.z).toBeCloseTo(5, 6)
    expect(mid.x).toBeCloseTo(5, 6)
    expect(mid.y).toBeCloseTo(1.2, 6)
    expect(mid.z).toBeCloseTo(0, 6)
    expect(end.x).toBeCloseTo(0, 6)
    expect(end.z).toBeCloseTo(-5, 6)
  })

  it('smooth 缓动在 1/4 处只走了 15.625%（不是 25%）', () => {
    const shot = { ...baseShot(), motion: { frames: [frame(0, 0), frame(10, 180, 'smooth')] } }
    const quarter = sampleShotView(shot, 2.5)
    expect(quarter.azimuthDeg).toBeCloseTo(180 * 0.15625, 6)
    // 中点仍是 50%
    expect(sampleShotView(shot, 5).azimuthDeg).toBeCloseTo(90, 6)
  })

  it('cut 是跳变而非插值：时间没到保持上一帧，到了直接过去', () => {
    const shot = { ...baseShot(), motion: { frames: [frame(0, 0), frame(10, 180, 'cut')] } }
    expect(sampleShotView(shot, 0).azimuthDeg).toBeCloseTo(0, 6)
    expect(sampleShotView(shot, 5).azimuthDeg).toBeCloseTo(0, 6)
    expect(sampleShotView(shot, 9.999).azimuthDeg).toBeCloseTo(0, 6)
    expect(sampleShotView(shot, 10).azimuthDeg).toBeCloseTo(180, 6)
  })

  it('时间在首帧之前 / 末帧之后都夹在端点，不外推', () => {
    const shot = { ...baseShot(), motion: { frames: [frame(2, 30), frame(4, 60)] } }
    // 首帧不从 0 开始的文档会被校验器拒；这里直接测采样器的夹取行为
    expect(sampleShotView(shot, 0).azimuthDeg).toBeCloseTo(30, 6)
    expect(sampleShotView(shot, 99).azimuthDeg).toBeCloseTo(60, 6)
  })

  it('距离 / 高度 / 视场角 / 目标点都在参数空间里插值', () => {
    const base = shotViewOf(baseShot())
    const shot = {
      ...baseShot(),
      motion: {
        frames: [
          { time: 0, easing: 'linear' as const, view: base },
          {
            time: 10,
            easing: 'linear' as const,
            view: { ...base, distance: 15, height: 3.2, fovDeg: 30, target: { x: 1, y: 1.6, z: -2 } },
          },
        ],
      },
    }
    const mid = sampleShotView(shot, 5)
    expect(mid.distance).toBeCloseTo(10, 6)
    expect(mid.height).toBeCloseTo(2.2, 6)
    expect(mid.fovDeg).toBeCloseTo(40, 6)
    expect(mid.target.x).toBeCloseTo(0.5, 6)
    expect(mid.target.y).toBeCloseTo(1.4, 6)
    expect(mid.target.z).toBeCloseTo(-1, 6)
  })

  it('没有运镜 = 静态机位（v1 语义），任何时刻都等于机位自身参数', () => {
    const shot = baseShot()
    for (const t of [0, 1, 60]) {
      expect(sampleShotView(shot, t)).toEqual({
        height: 1.2,
        azimuthDeg: 0,
        elevationDeg: 0,
        distance: 5,
        target: { x: 0, y: 1.2, z: 0 },
        fovDeg: shot.fovDeg,
      } satisfies ShotView)
    }
    expect(sampleCameraPosition(shot, 12).z).toBeCloseTo(5, 6)
  })
})

describe('角度跨 ±180 必须走近路', () => {
  it('170° → -170° 的转角是 +20°，不是 -340°', () => {
    expect(shortestAngleDelta(170, -170)).toBeCloseTo(20, 6)
    expect(shortestAngleDelta(-170, 170)).toBeCloseTo(-20, 6)
    expect(shortestAngleDelta(0, 180)).toBeCloseTo(180, 6)
    expect(shortestAngleDelta(10, 10)).toBeCloseTo(0, 6)
  })

  it('170° → -170° 的中点是 ±180°（走长路的话中点会是 0°，镜头绕一大圈）', () => {
    const shot = { ...baseShot(), motion: { frames: [frame(0, 170), frame(10, -170)] } }
    const mid = sampleShotView(shot, 5)
    expect(Math.abs(mid.azimuthDeg)).toBeCloseTo(180, 6)
    // 长路的中点恰好是 0°：这条断言就是专门拦它的
    expect(Math.abs(mid.azimuthDeg)).toBeGreaterThan(90)
    const eye = sampleCameraPosition(shot, 5)
    // 180° 时机位在 (0, 1.2, -5)；长路中点会在 (0, 1.2, +5)
    expect(eye.z).toBeCloseTo(-5, 3)
  })
})

describe('三帧时刻与缓动函数', () => {
  it('motionFrameTimes 给出 0 / 中段 / 末帧；没有运镜只有一帧', () => {
    expect(motionFrameTimes(undefined)).toEqual([0])
    expect(motionFrameTimes({ frames: [frame(0, 0)] })).toEqual([0])
    expect(motionFrameTimes({ frames: [frame(0, 0), frame(5, 90)] })).toEqual([0, 2.5, 5])
    expect(motionDuration({ frames: [frame(0, 0), frame(8, 90)] })).toBe(8)
    expect(motionDuration(undefined)).toBe(0)
  })

  it('easeProgress 三种缓动的端点与中段', () => {
    expect(easeProgress('linear', 0.25)).toBeCloseTo(0.25, 9)
    expect(easeProgress('smooth', 0.25)).toBeCloseTo(0.15625, 9)
    expect(easeProgress('smooth', 0.5)).toBeCloseTo(0.5, 9)
    expect(easeProgress('cut', 0.99)).toBe(0)
    expect(easeProgress('cut', 1)).toBe(1)
    expect(easeProgress('linear', 0)).toBe(0)
    expect(easeProgress('linear', 1)).toBe(1)
  })
})

describe('把运镜写进文档（scene.setShotMotion）', () => {
  it('选预设 → 机位带上 motion，起点仍是当前构图；清空 → 回到静态机位', () => {
    const before = createEmptyScene()
    const withMotion = setShotMotion(before, 'S01-01', 'orbit')
    expect(withMotion.revision).toBe(before.revision + 1)
    const shot = withMotion.shots[0]!
    expect(shot.motion?.preset).toBe('orbit')
    expect(shot.motion?.frames[0]!.view).toEqual(shotViewOf(before.shots[0]!))
    // 换回静态：motion 键整个消失，不是留一个 undefined
    const back = setShotMotion(withMotion, 'S01-01', null)
    expect('motion' in back.shots[0]!).toBe(false)
  })

  it('未知预设 / 未知机位都报错，不静默忽略', () => {
    expect(() => setShotMotion(createEmptyScene(), 'S01-01', 'dolly-zoom')).toThrow(/没有这个运镜预设/)
    expect(() => setShotMotion(createEmptyScene(), 'S09-09', 'orbit')).toThrow(/场景里没有机位 S09-09/)
  })

  it('写进文档后能过校验器（存档 round-trip 的前提）', () => {
    const doc = setShotMotion(createEmptyScene(), 'S01-01', 'handheld')
    const parsed = parseSceneDoc(JSON.parse(JSON.stringify(doc)))
    expect(parsed.shots[0]!.motion?.frames.length).toBe(5)
    expect(sampleShotView(parsed.shots[0]!, 0)).toEqual(shotViewOf(parsed.shots[0]!))
  })
})

describe('关键帧校验：宁可拒绝也不静默修正', () => {
  function docWithMotion(frames: unknown[]): unknown {
    const doc = parseSceneDoc({
      version: 2,
      revision: 0,
      sceneId: 's',
      stage: { gridSize: 10, landmarks: [] },
      subjects: [],
      shots: [{ ...baseShot(), motion: { frames } }],
      lights: {
        key: { azimuthDeg: -35, elevationDeg: 45, color: '#fff', intensity: 2 },
        rim: { azimuthDeg: 150, elevationDeg: 30, color: '#fff', intensity: 1, enabled: true },
        ambient: { color: '#fff', intensity: 0.5 },
      },
      refs: [],
    })
    return doc
  }

  const view = (): ShotView => shotViewOf(baseShot())

  it('第一帧必须从 0 开始、时间必须严格递增', () => {
    expect(() => docWithMotion([{ time: 1, easing: 'linear', view: view() }])).toThrow(/第一帧必须从 0 开始/)
    expect(() =>
      docWithMotion([
        { time: 0, easing: 'linear', view: view() },
        { time: 0, easing: 'linear', view: view() },
      ]),
    ).toThrow(/严格递增/)
    expect(() =>
      docWithMotion([
        { time: 0, easing: 'linear', view: view() },
        { time: 5, easing: 'linear', view: view() },
        { time: 3, easing: 'linear', view: view() },
      ]),
    ).toThrow(/严格递增/)
  })

  it('帧数上限与时长上限都拦得住', () => {
    const many = Array.from({ length: 121 }, (_, index) => ({
      time: index,
      easing: 'linear',
      view: view(),
    }))
    expect(() => docWithMotion(many)).toThrow(/最多 120 帧/)
    expect(() => docWithMotion([{ time: 0, easing: 'linear', view: view() }, { time: 301, easing: 'linear', view: view() }])).toThrow(
      /time/,
    )
  })

  it('未知缓动与非法视角参数被拒', () => {
    expect(() => docWithMotion([{ time: 0, easing: 'bounce', view: view() }])).toThrow(/linear\/smooth\/cut/)
    expect(() =>
      docWithMotion([
        { time: 0, easing: 'linear', view: { ...view(), distance: Number.NaN } },
      ]),
    ).toThrow(/frames\[0\]\.view\.distance/)
    expect(() => docWithMotion([])).toThrow(/至少要有一帧/)
  })
})
