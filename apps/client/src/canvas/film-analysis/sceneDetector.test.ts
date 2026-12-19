import { describe, expect, it } from 'vitest'

import {
  createSceneDetector,
  describeSceneFrame,
  frameDistance,
  type SceneDetectorMethod,
} from './sceneDetector'

/**
 * 本地切镜检测器的验收清单：
 * 1. 帧距离量纲（0°/90°/180° 三档画面变化的分数）；
 * 2. 入参校验（每个报错文案都要对得上）；
 * 3. 边界判定（三档变化 × 阈值 → 切还是不切）；
 * 4. 闪光抑制（0.1 秒闪白要被抹掉，0.2 秒白屏是真切）；
 * 5. 最短镜头（两个过近的切点只留第一个）；
 * 6. 末段并入（最后一帧上的切点不制造尾部边界）；
 * 7. 自适应阈值（静止画面的阈值下限 4 分 × 灵敏度）。
 *
 * 全部用纯数值断言：这些分数是算法契约，改动实现时必须同步解释为什么。
 */

/** 4 个像素的灰度帧（RGB24，len = 12） */
function grayFrame(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(values.length * 3)
  values.forEach((value, index) => {
    out[index * 3] = value
    out[index * 3 + 1] = value
    out[index * 3 + 2] = value
  })
  return out
}

const BLACK = () => grayFrame([0, 0, 0, 0])
const WHITE = () => grayFrame([255, 255, 255, 255])
const MID = () => grayFrame([128, 128, 128, 128])
/** 同一组灰度值换了顺序：直方图完全一样，只有空间分布变了 */
const PATTERN_A = () => grayFrame([100, 100, 200, 200])
const PATTERN_B = () => grayFrame([100, 200, 200, 100])

/** 把一串 [帧, 时刻] 喂进检测器，收集所有边界（含收尾） */
function run(
  options: { method: SceneDetectorMethod; threshold: number; minSceneSeconds: number },
  sequence: readonly [Uint8Array, number][],
): number[] {
  const detector = createSceneDetector(options)
  const boundaries: number[] = []
  for (const [rgb, time] of sequence) boundaries.push(...detector.processFrame(rgb, time))
  boundaries.push(...detector.finish())
  return boundaries
}

describe('帧距离量纲：0° / 90° / 180° 三档画面变化', () => {
  it('同一帧（0°）分数是 0，任何正阈值都不会切', () => {
    expect(frameDistance(describeSceneFrame(BLACK(), 0), describeSceneFrame(BLACK(), 1))).toBe(0)
    expect(
      run({ method: 'content', threshold: 0.001, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [BLACK(), 0.5],
        [BLACK(), 0.75],
      ]),
    ).toEqual([])
  })

  it('黑→中灰（90° 量级）是 62.647 分', () => {
    expect(
      frameDistance(describeSceneFrame(BLACK(), 0), describeSceneFrame(MID(), 0)),
    ).toBeCloseTo(62.647, 3)
  })

  it('黑→白（180°）是满分 100', () => {
    expect(frameDistance(describeSceneFrame(BLACK(), 0), describeSceneFrame(WHITE(), 0))).toBe(100)
  })

  it('中灰→白是 62.353 分（低于满档：直方图变化小于黑→白）', () => {
    expect(
      frameDistance(describeSceneFrame(MID(), 0), describeSceneFrame(WHITE(), 0)),
    ).toBeCloseTo(62.353, 3)
  })

  it('只换像素顺序（直方图不变）时分数只来自空间项：14.706 分', () => {
    expect(
      frameDistance(describeSceneFrame(PATTERN_A(), 0), describeSceneFrame(PATTERN_B(), 0)),
    ).toBeCloseTo(14.706, 3)
  })

  it('直方图按通道归一：每个通道的桶权重之和是 1', () => {
    const frame = describeSceneFrame(BLACK(), 0)
    for (const offset of [0, 16, 32]) {
      let sum = 0
      for (let index = 0; index < 16; index++) sum += frame.histogram[offset + index]
      expect(sum).toBeCloseTo(1, 6)
    }
  })

  it('桶之间线性分摊：值 8 落在第 0、1 桶（0.529 / 0.471）', () => {
    const frame = describeSceneFrame(grayFrame([8, 8, 8, 8]), 0)
    expect(frame.histogram[0]).toBeCloseTo(0.529, 3)
    expect(frame.histogram[1]).toBeCloseTo(0.471, 3)
    expect(frame.histogram[2]).toBe(0)
  })

  it('描述帧会复制一份 RGB，之后外部改写原数组不影响它', () => {
    const rgb = BLACK()
    const frame = describeSceneFrame(rgb, 0)
    rgb[0] = 255
    expect(frame.rgb[0]).toBe(0)
  })
})

describe('入参校验', () => {
  it('模式必须是 adaptive / content', () => {
    expect(() => createSceneDetector({ method: 'magic' as SceneDetectorMethod, threshold: 1, minSceneSeconds: 0 }))
      .toThrow('不支持的分镜检测模式')
  })

  it('阈值必须大于 0', () => {
    expect(() => createSceneDetector({ method: 'content', threshold: 0, minSceneSeconds: 0 }))
      .toThrow('分镜检测阈值必须大于 0')
    expect(() => createSceneDetector({ method: 'content', threshold: Number.NaN, minSceneSeconds: 0 }))
      .toThrow('分镜检测阈值必须大于 0')
  })

  it('最短镜头时长不能是负数', () => {
    expect(() => createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: -1 }))
      .toThrow('最短镜头时长不能小于 0')
  })

  it('帧必须是完整 RGB24', () => {
    const detector = createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: 0 })
    expect(() => detector.processFrame(new Uint8Array(0), 0)).toThrow('分镜检测需要完整的 RGB24 帧')
    expect(() => detector.processFrame(new Uint8Array(4), 0)).toThrow('分镜检测需要完整的 RGB24 帧')
  })

  it('时间必须是非负有限数', () => {
    const detector = createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: 0 })
    expect(() => detector.processFrame(BLACK(), -0.1)).toThrow('视频帧时间必须是非负数')
    expect(() => detector.processFrame(BLACK(), Number.NaN)).toThrow('视频帧时间必须是非负数')
  })

  it('帧尺寸必须一致', () => {
    const detector = createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: 0 })
    detector.processFrame(BLACK(), 0)
    expect(() => detector.processFrame(grayFrame([0, 0]), 0.1)).toThrow('分镜检测帧尺寸必须一致')
  })

  it('时间必须严格递增', () => {
    const detector = createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: 0 })
    detector.processFrame(BLACK(), 1)
    expect(() => detector.processFrame(BLACK(), 1)).toThrow('视频帧时间必须严格递增')
  })

  it('结束之后再喂帧要报错，重复 finish 返回空', () => {
    const detector = createSceneDetector({ method: 'content', threshold: 1, minSceneSeconds: 0 })
    detector.processFrame(BLACK(), 0)
    expect(detector.finish()).toEqual([])
    expect(detector.finish()).toEqual([])
    expect(() => detector.processFrame(BLACK(), 1)).toThrow('分镜检测已经结束')
  })
})

describe('边界判定：三档画面变化 × 阈值', () => {
  it('180° 变化（黑→白）在阈值 50 下切一刀，边界落在变化后那一帧', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.5],
        [WHITE(), 0.75],
        [WHITE(), 1],
      ]),
    ).toEqual([0.5])
  })

  it('90° 变化（黑→中灰，62.647 分）在阈值 70 下不切', () => {
    expect(
      run({ method: 'content', threshold: 70, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [MID(), 0.5],
        [MID(), 0.75],
        [MID(), 1],
      ]),
    ).toEqual([])
  })

  it('连续两帧高分只算一刀（局部峰），不会把一次切镜拆成两次', () => {
    // 黑→中灰 62.647，中灰→白 62.353：两帧都过阈值 40，但边界只发出 0.5 这一处
    expect(
      run({ method: 'content', threshold: 40, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [MID(), 0.5],
        [WHITE(), 0.75],
        [WHITE(), 1],
        [WHITE(), 1.25],
      ]),
    ).toEqual([0.5])
  })

  it('两刀相距足够远时各发一次', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.5],
        [WHITE(), 0.75],
        [BLACK(), 1],
        [BLACK(), 1.25],
      ]),
    ).toEqual([0.5, 1])
  })
})

describe('闪光抑制', () => {
  it('0.1 秒的闪白被双向忽略（候选与回返两刀都不算边界）', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.35],
        [BLACK(), 0.45],
        [BLACK(), 0.75],
      ]),
    ).toEqual([])
  })

  it('0.2 秒的白屏超过闪光窗口，是真的换镜，边界保留', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.4],
        [WHITE(), 0.6],
        [WHITE(), 0.85],
      ]),
    ).toEqual([0.4])
  })
})

/**
 * 闪光抑制的**反方向**：不该抑制的绝不能抑制。
 *
 * 过度抑制比漏抑制更危险——真实的快速剪辑（打斗、闪回、正反打对切）会被当成
 * 闪光吞掉，用户拿到的镜头数偏少，而且他没有任何办法看出来少了。
 * `FLASH_RATIO` 放大到 30 时这两条用例必须变红，否则等于这个方向没人守。
 */
describe('闪光抑制的方向性：真实切镜不能因为"看起来回返了"被吞掉', () => {
  it('真换镜后 0.08 秒内画面转回接近切点前的内容，边界必须成立（同场景正反打）', () => {
    // 前置量纲：黑→白 100 分是真剪；白→中灰 62.353 分，「切后画面」与「切点前画面」
    // 的距离是 62.647 分，是切点分数的 63% —— 远高于 0.3 的闪光判定线，
    // 所以它只能被当成"同一场戏里的另一角度"，不能当成闪白回返。
    const cutScore = frameDistance(describeSceneFrame(BLACK(), 0), describeSceneFrame(WHITE(), 0))
    const returnDistance = frameDistance(describeSceneFrame(BLACK(), 0), describeSceneFrame(MID(), 0))
    expect(cutScore).toBe(100)
    expect(returnDistance).toBeCloseTo(62.647, 3)
    expect(returnDistance).toBeGreaterThan(cutScore * 0.3)

    expect(
      run({ method: 'content', threshold: 30, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [WHITE(), 0.25],
        // 0.08 秒后画面切到"和切点前很像"的另一角度
        [MID(), 0.33],
        [MID(), 0.6],
      ]),
    ).toEqual([0.25])
  })

  it('两次真剪只隔 0.10 秒（快速对切）时两个切点都保留，不并成一个也不判闪', () => {
    // 两个切点相距 0.10 秒，短于 0.12 秒的闪光窗口；但两刀之后画面都**没有回到**
    // 切点前的样子（黑 → 白 → 中灰，三种不同画面），所以两刀都是真剪。
    // 输出必须保留两个边界：把快速对切并成一刀，等于把两镜合成一镜。
    const cutGap = 0.35 - 0.25
    expect(cutGap).toBeLessThan(0.12)
    expect(
      run({ method: 'content', threshold: 30, minSceneSeconds: 0.05 }, [
        [BLACK(), 0],
        [WHITE(), 0.25],
        [WHITE(), 0.3],
        [MID(), 0.35],
        [MID(), 0.4],
      ]),
    ).toEqual([0.25, 0.35])
  })
})

describe('最短镜头时长', () => {
  it('两个切点只隔 0.45 秒（要求 0.6）时只保留第一刀', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.6 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [BLACK(), 0.5],
        [WHITE(), 0.75],
        [WHITE(), 0.9],
        [BLACK(), 1.2],
        [BLACK(), 1.35],
      ]),
    ).toEqual([0.75])
  })

  it('开头 0.3 秒处的切点不成立（不够一个最短镜头）', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.6 }, [
        [BLACK(), 0],
        [WHITE(), 0.3],
        [WHITE(), 0.6],
        [WHITE(), 0.9],
      ]),
    ).toEqual([])
  })
})

describe('末段并入', () => {
  it('最后一帧上的切点在最短镜头 > 0 时不产生尾部边界', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0.2 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.5],
      ]),
    ).toEqual([])
  })

  it('允许零时长镜头（最短 = 0）时，finish() 会发出这段边界', () => {
    expect(
      run({ method: 'content', threshold: 50, minSceneSeconds: 0 }, [
        [BLACK(), 0],
        [BLACK(), 0.25],
        [WHITE(), 0.5],
      ]),
    ).toEqual([0.5])
  })
})

describe('自适应阈值', () => {
  it('画面静止时阈值落到下限 4 分 × 灵敏度：14.706 分的变化成立', () => {
    expect(
      run({ method: 'adaptive', threshold: 1.2, minSceneSeconds: 0.2 }, [
        [PATTERN_A(), 0],
        [PATTERN_A(), 0.25],
        [PATTERN_B(), 0.5],
        [PATTERN_B(), 0.75],
        [PATTERN_B(), 1],
      ]),
    ).toEqual([0.5])
  })

  it('同一段画面用固定阈值 20 就不算切（证明分数确实只有 14.706）', () => {
    expect(
      run({ method: 'content', threshold: 20, minSceneSeconds: 0.2 }, [
        [PATTERN_A(), 0],
        [PATTERN_A(), 0.25],
        [PATTERN_B(), 0.5],
        [PATTERN_B(), 0.75],
        [PATTERN_B(), 1],
      ]),
    ).toEqual([])
  })
})
