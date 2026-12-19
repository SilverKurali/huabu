/**
 * 本地自动切镜：纯算法场景检测器（零依赖、无 DOM、无网络）。
 *
 * 移植自 Toonflow（MIT License, Copyright (c) 2026 HBAI-Ltd）
 * `packages/nodes/frameAnalysisNode/src/sceneDetector.ts`，算法与量纲保持一致，
 * 类型与注释按本项目（strict TS + 中文注释）重写。原文件本身零 import，
 * 所以这里不做任何"适配层"，只把入参/出参收窄成显式接口。
 *
 * 算法要点（为什么这样设计）：
 * - **每帧描述**：建 48 桶平滑直方图（R/G/B 各 16 桶，按像素值位置把权重线性
 *   分摊到相邻两个桶）。硬分桶会让"刚好跨桶"的轻微变化被判成整桶变化，插值后
 *   同一段画面在压缩噪声下的分数更稳定。
 * - **帧间距离**：`0.75 * 空间差 + 0.25 * 直方图差`，再归一到 0~100 分。
 *   空间差保留构图信息（人换位置、机位换），直方图差补充整体色彩分布变化；
 *   权重偏空间是因为切镜最常表现为构图突变。
 * - **自适应阈值**：以近 1.2 秒分数中位数估计"运动背景"。手持晃动、快速摇镜
 *   会让整段分数抬高，固定阈值会把它们全判成切点。中位数比均值抗孤立尖峰。
 * - **闪光抑制**：候选边界之后 0.12 秒内画面又回到候选之前那一帧，说明是闪光/
 *   闪白/闪黑而不是真的换镜，双向忽略（候选和回返那一刀都不算边界）。
 * - **边界成立条件**：分数达到阈值、严格大于左邻分数、不小于右邻分数、且距上个
 *   边界不短于最短镜头时长。取"局部峰"是为了避免一刀被拆成两个边界。
 */

export type SceneDetectorMethod = 'adaptive' | 'content'

export interface SceneDetectorOptions {
  /** adaptive：按近 1.2 秒分数中位数自适应；content：用固定阈值 */
  method: SceneDetectorMethod
  /** 灵敏度倍数（content 模式下就是分数阈值本身），必须 > 0 */
  threshold: number
  /** 最短镜头时长（秒）：相邻边界至少间隔这么久；0 表示允许零时长镜头 */
  minSceneSeconds: number
}

export interface SceneFrame {
  rgb: Uint8Array
  histogram: Float32Array
  time: number
}

interface Transition {
  before: SceneFrame
  after: SceneFrame
  score: number
  requiredScore: number
  leftScore: number
  ignored: boolean
}

interface Boundary {
  time: number
  score: number
  before: SceneFrame
}

/** 直方图桶数：每通道 16 桶 × 3 通道 */
const HISTOGRAM_BINS = 48
/** 每通道桶数 */
const CHANNEL_BINS = 16
/** 自适应阈值统计窗口（秒） */
const ADAPTIVE_WINDOW_SECONDS = 1.2
/** 分数窗口最多保留的帧数（长视频也不会无限增长） */
const MAX_RECENT_SCORES = 180
/** 闪光/闪帧判定窗口（秒） */
const FLASH_WINDOW_SECONDS = 0.12
/** 闪光判定比例：回返帧与候选前帧的距离 < 候选分数 × 该比例 */
const FLASH_RATIO = 0.3
/** 自适应阈值下限：画面几乎静止时不要因为微小噪声到处切 */
const MIN_REQUIRED_SCORE = 4

export function describeSceneFrame(rgb: Uint8Array, time: number): SceneFrame {
  const histogram = new Float32Array(HISTOGRAM_BINS)
  const pixelCount = rgb.length / 3
  for (let index = 0; index < rgb.length; index++) {
    const position = (rgb[index] * (CHANNEL_BINS - 1)) / 255
    const bin = Math.floor(position)
    const fraction = position - bin
    const offset = (index % 3) * CHANNEL_BINS
    histogram[offset + bin] += (1 - fraction) / pixelCount
    if (bin < CHANNEL_BINS - 1) histogram[offset + bin + 1] += fraction / pixelCount
  }
  return { rgb: rgb.slice(), histogram, time }
}

/**
 * 两帧距离，0~100 分（本检测器自己的量纲，不是百分比）。
 *
 * 空间分：逐像素取 RGB 三通道最大绝对差（单通道变化也算变化），累加后除以
 * `像素数 × 255` 归一到 0~1；直方图分：48 桶绝对差累加后除以 6 归一到 0~1
 * （单个通道 16 桶各差 1/16 已是极端情况，除以 6 让两侧量纲接近）。
 */
export function frameDistance(before: SceneFrame, after: SceneFrame): number {
  let spatialDifference = 0
  for (let index = 0; index < before.rgb.length; index += 3) {
    spatialDifference += Math.max(
      Math.abs(before.rgb[index] - after.rgb[index]),
      Math.abs(before.rgb[index + 1] - after.rgb[index + 1]),
      Math.abs(before.rgb[index + 2] - after.rgb[index + 2]),
    )
  }
  let histogramDifference = 0
  for (let index = 0; index < before.histogram.length; index++) {
    histogramDifference += Math.abs(before.histogram[index] - after.histogram[index])
  }
  const spatialScore = spatialDifference / ((before.rgb.length / 3) * 255)
  const histogramScore = histogramDifference / 6
  return Math.min(100, 100 * (0.75 * spatialScore + 0.25 * histogramScore))
}

export interface SceneDetector {
  /** 喂一帧 RGB24（`width * height * 3` 字节）；返回本帧确认成立的边界时刻（秒） */
  processFrame(rgb: Uint8Array, time: number): number[]
  /** 收尾：返回剩余成立的边界时刻；可重复调用（第二次起返回空数组） */
  finish(): number[]
}

export function createSceneDetector(options: SceneDetectorOptions): SceneDetector {
  const { method, threshold, minSceneSeconds } = options
  if (method !== 'adaptive' && method !== 'content') throw new Error('不支持的分镜检测模式')
  if (!Number.isFinite(threshold) || threshold <= 0) throw new Error('分镜检测阈值必须大于 0')
  if (!Number.isFinite(minSceneSeconds) || minSceneSeconds < 0) throw new Error('最短镜头时长不能小于 0')

  const recentScores: { time: number; score: number }[] = []
  let previousFrame: SceneFrame | undefined
  let previousTransition: Transition | undefined
  let pendingBoundary: Boundary | undefined
  let lastBoundaryTime = 0
  let finished = false

  function requiredScore(time: number): number {
    while (recentScores.length && recentScores[0].time < time - ADAPTIVE_WINDOW_SECONDS) {
      recentScores.shift()
    }
    if (method === 'content') return threshold
    const sortedScores = recentScores.map((entry) => entry.score).sort((left, right) => left - right)
    const median = sortedScores.length ? sortedScores[Math.floor(sortedScores.length / 2)] : 0
    return Math.max(MIN_REQUIRED_SCORE, median) * threshold
  }

  function emitBoundary(boundary: Boundary, result: number[]) {
    lastBoundaryTime = boundary.time
    result.push(boundary.time)
  }

  /**
   * 判断上一刀是否成立。
   *
   * `pendingBoundary` 只是"候选"：一个真正的切点常常连续几帧都高分，取其中最高
   * 的那一帧当边界，并且只在下一个候选与它相距足够远时才真正发出——这样既不会
   * 把一刀拆成两刀，也不会因为后面紧跟一个更高的假峰而丢掉真边界。
   */
  function considerTransition(transition: Transition, rightScore: number, result: number[]) {
    if (
      transition.ignored ||
      transition.score < transition.requiredScore ||
      transition.score <= transition.leftScore ||
      transition.score < rightScore ||
      transition.after.time - lastBoundaryTime < minSceneSeconds
    ) {
      return
    }

    const boundary = {
      time: transition.after.time,
      score: transition.score,
      before: transition.before,
    }
    if (pendingBoundary && boundary.time - pendingBoundary.time >= minSceneSeconds) {
      emitBoundary(pendingBoundary, result)
      pendingBoundary = undefined
    }
    if (!pendingBoundary || boundary.score > pendingBoundary.score) pendingBoundary = boundary
  }

  function flushBoundary(time: number, result: number[]) {
    if (pendingBoundary && time - pendingBoundary.time >= minSceneSeconds) {
      emitBoundary(pendingBoundary, result)
      pendingBoundary = undefined
    }
  }

  return {
    processFrame(rgb: Uint8Array, time: number): number[] {
      if (finished) throw new Error('分镜检测已经结束')
      if (!rgb.length || rgb.length % 3 !== 0) throw new Error('分镜检测需要完整的 RGB24 帧')
      if (!Number.isFinite(time) || time < 0) throw new Error('视频帧时间必须是非负数')
      if (previousFrame && rgb.length !== previousFrame.rgb.length) {
        throw new Error('分镜检测帧尺寸必须一致')
      }
      if (previousFrame && time <= previousFrame.time) throw new Error('视频帧时间必须严格递增')

      const frame = describeSceneFrame(rgb, time)
      if (!previousFrame) {
        previousFrame = frame
        lastBoundaryTime = time
        return []
      }

      const score = frameDistance(previousFrame, frame)
      const transition: Transition = {
        before: previousFrame,
        after: frame,
        score,
        requiredScore: requiredScore(time),
        leftScore: previousTransition?.score ?? 0,
        ignored: false,
      }
      const result: number[] = []

      // 候选后短时间内回到原画面 → 闪光或闪帧，同时抑制回返的那一刀。
      if (
        pendingBoundary &&
        time - pendingBoundary.time <= FLASH_WINDOW_SECONDS &&
        frameDistance(pendingBoundary.before, frame) < pendingBoundary.score * FLASH_RATIO
      ) {
        pendingBoundary = undefined
        transition.ignored = true
        if (previousTransition) previousTransition.ignored = true
      }
      // 上一刀之后立刻又回到上一刀之前的画面 → 两刀都是闪光造成的。
      if (
        previousTransition &&
        previousTransition.score >= previousTransition.requiredScore &&
        time - previousTransition.after.time <= FLASH_WINDOW_SECONDS &&
        frameDistance(previousTransition.before, frame) < previousTransition.score * FLASH_RATIO
      ) {
        previousTransition.ignored = true
        transition.ignored = true
      }
      if (previousTransition) considerTransition(previousTransition, score, result)
      flushBoundary(time, result)

      recentScores.push({ time, score })
      if (recentScores.length > MAX_RECENT_SCORES) recentScores.shift()
      previousFrame = frame
      previousTransition = transition
      return result
    },

    finish(): number[] {
      if (finished) return []
      finished = true
      const result: number[] = []
      // 末帧没有右邻帧；只在允许零时长镜头时才考虑这个边界。
      if (previousTransition && minSceneSeconds === 0) {
        considerTransition(previousTransition, 0, result)
      }
      if (previousFrame) flushBoundary(previousFrame.time, result)
      // 不足最小时长的尾段并入前一镜头，不制造尾部边界。
      pendingBoundary = undefined
      previousTransition = undefined
      previousFrame = undefined
      recentScores.length = 0
      return result
    },
  }
}
