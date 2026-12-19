/**
 * 视频拉片：逐镜头 AI 标注 + 整段归纳的编排。
 *
 * 一次拉片 = N 次多图调用（N 个镜头）+ 1 次纯文本归纳，所以这里的每条规则都是
 * 为了让用户"花得起、停得下、丢得起"：
 * - **单镜头失败只丢那一镜**：任何一个镜头报错都不中断整批，失败原因单独记下来；
 * - **取消立刻生效**：取消后不再发新请求，已完成的镜头结果原样保留；
 * - **归纳失败不丢逐镜头结果**：整段归纳只是锦上添花（Toonflow 的 overviewError 同理）；
 * - **镜头数封顶 200**：更多就明确要求分段，而不是静默跑几百次调用；
 * - **受控并发**：逐镜请求并发跑（默认 3、上限 4），200 镜从"串行 200 次往返"压到
 *   约 1/3 的墙钟时间，但又不至于撞上游限流；并发只用 `allSettled` 管工作协程，
 *   某一镜抛错绝不带走别人已经拿到的结果。
 *
 * 抽帧只走浏览器 canvas（`FrameGrabber`），图片以 base64 内联进请求体，
 * **不往素材库里塞中间帧**——一次 20 镜的拉片会产生 60 张一次性画面，
 * 那会把用户的素材库彻底淹掉。
 */
import {
  FilmAnalysisError,
  MAX_ANALYZED_SHOTS,
  SHOT_FRAME_MAX_EDGE,
  type FilmShot,
  type FrameGrabber,
} from './filmAnalysis'
import {
  MAX_FILM_FOCUS_CHARS,
  OVERVIEW_SYSTEM_PROMPT,
  SHOT_SYSTEM_PROMPT,
  buildOverviewPrompt,
  buildShotPrompt,
  parseOverview,
  parseShotAnnotation,
  toOverviewObservation,
  type OverviewAnnotation,
  type OverviewShotObservation,
  type ShotAnnotation,
} from './filmPrompts'

/** 服务端 `/api/prompt/analyze-shot` 的最小接口（测试里可以注入假实现） */
export type FilmAnalyzeRequest = (input: {
  system: string
  prompt: string
  images: string[]
}) => Promise<{ text: string }>

export interface FilmAnalysisProgress {
  /** 已处理完的镜头数（含失败） */
  done: number
  total: number
  phase: 'shot' | 'overview'
  label: string
}

export interface FilmShotOutcome {
  index: number
  ok: boolean
  annotation: ShotAnnotation | null
  /** 失败原因（已截断，直接可展示） */
  error: string | null
}

export interface AnalyzeFilmShotsResult {
  outcomes: FilmShotOutcome[]
  /** 只含成功镜头，供整段归纳使用 */
  observations: OverviewShotObservation[]
  overview: OverviewAnnotation | null
  overviewError: string | null
  /** 是否被用户取消（取消时 overview 一定为 null） */
  cancelled: boolean
}

export interface AnalyzeFilmShotsInput {
  grabber: FrameGrabber
  shots: readonly FilmShot[]
  /** 用户指定的分析重点（≤2000 字） */
  focus?: string
  signal?: AbortSignal
  /** 送给 AI 的画面单边上限 */
  maxEdge?: number
  /** 逐镜请求的并发数（默认 {@link DEFAULT_SHOT_CONCURRENCY}，上限 {@link MAX_SHOT_CONCURRENCY}） */
  concurrency?: number
  request: FilmAnalyzeRequest
  onProgress?: (event: FilmAnalysisProgress) => void
}

/**
 * 逐镜分析的默认并发。
 *
 * 3 是标定值：服务端对 analyze-shot 按用户 240 次/小时、按 IP 600 次/小时限流，
 * 上游供应商的免费额度也按 RPM 卡；并发开到 8、10 只会更快撞 429，
 * 而墙钟时间的收益在 3 → 8 之间已经很小（每镜的瓶颈是上游生成，不是本地）。
 */
export const DEFAULT_SHOT_CONCURRENCY = 3
/** 并发上限：再大就会同时压服务端与上游，不与"可配"冲突，但拦住贪心 */
export const MAX_SHOT_CONCURRENCY = 4

/**
 * 把外部传进来的并发数收成一个可用值。
 *
 * 不抛错：并发数属于"调优参数"，配错不该让整次拉片失败——
 * 未传/非有限数回落默认值，小于 1 视为 1（串行），超过上限按上限截断。
 */
export function resolveShotConcurrency(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SHOT_CONCURRENCY
  const wanted = Math.floor(value)
  if (wanted < 1) return 1
  return Math.min(wanted, MAX_SHOT_CONCURRENCY)
}

/** 失败原因统一截断，避免把上游长报文塞进 UI */
const MAX_ERROR_CHARS = 200

function readableError(error: unknown, fallback: string): string {
  const text = error instanceof Error && error.message.trim() ? error.message.trim() : fallback
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text
}

/**
 * 字节 → 裸 base64。
 *
 * 分块拼接：一次性 `String.fromCharCode(...bytes)` 在几十万字节时会爆调用栈。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/** Blob → 裸 base64（不带 `data:` 前缀，服务端两种都接受） */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer()
  return bytesToBase64(new Uint8Array(buffer))
}

/**
 * 逐镜头标注 + 整段归纳。
 *
 * 抛错只用于**整批都不该开始**的情况（没镜头、镜头过多、分析重点过长）；
 * 单个镜头/归纳的失败一律降级成结果里的 error 字段。
 */
export async function analyzeFilmShots(
  input: AnalyzeFilmShotsInput,
): Promise<AnalyzeFilmShotsResult> {
  const { grabber, shots, request, onProgress, signal } = input
  const focus = (input.focus ?? '').trim()
  const maxEdge = input.maxEdge ?? SHOT_FRAME_MAX_EDGE

  if (!shots.length) throw new FilmAnalysisError('no-shots', '没有可分析的镜头，请先检测镜头')
  if (shots.length > MAX_ANALYZED_SHOTS) {
    throw new FilmAnalysisError(
      'too-many-shots',
      `一次最多分析 ${MAX_ANALYZED_SHOTS} 个镜头，请先把长视频分段后再拉片`,
    )
  }
  if (Array.from(focus).length > MAX_FILM_FOCUS_CHARS) {
    throw new FilmAnalysisError('focus-too-long', `分析重点最多 ${MAX_FILM_FOCUS_CHARS} 字`)
  }

  const total = shots.length
  const concurrency = resolveShotConcurrency(input.concurrency)
  /** 结果按镜头位置落槽：完成顺序再乱，交出去的结果也保持镜头顺序 */
  const slots: Array<FilmShotOutcome | null> = new Array(total).fill(null)
  const observationSlots: Array<OverviewShotObservation | null> = new Array(total).fill(null)
  let finished = 0
  let nextPosition = 0

  /** 分析一个镜头：无论成功、失败还是被取消，都只影响自己那个槽位 */
  async function analyzeOne(position: number): Promise<void> {
    const shot = shots[position]
    try {
      const offsets = shot.sampleTimes.map((time) => Math.max(0, time - shot.start))
      const images: string[] = []
      for (const time of shot.sampleTimes) {
        // 取消后连帧都不再抽：这一镜不产生结果，也不计入"已完成"
        if (signal?.aborted) return
        const blob = await grabber.jpeg(time, maxEdge)
        images.push(await blobToBase64(blob))
      }
      if (signal?.aborted) return
      const response = await request({
        system: SHOT_SYSTEM_PROMPT,
        prompt: buildShotPrompt({
          index: shot.index + 1,
          durationSeconds: shot.end - shot.start,
          sampleOffsets: offsets,
          focus,
        }),
        images,
      })
      // 请求已经发出去了，但用户在途点了取消：结果丢弃，不再往下走
      if (signal?.aborted) return
      const annotation = parseShotAnnotation(response.text, images.length)
      slots[position] = { index: shot.index, ok: true, annotation, error: null }
      observationSlots[position] = toOverviewObservation(
        shot.index,
        shot.start,
        shot.end,
        annotation,
      )
    } catch (error) {
      // 单镜头失败只丢这一镜：整批不中断，原因留给用户看
      slots[position] = {
        index: shot.index,
        ok: false,
        annotation: null,
        error: readableError(error, '这个镜头的 AI 分析失败了'),
      }
    } finally {
      // 只有真正得出结论的镜头才算"已完成"；被取消打断的半个镜头不占进度
      if (slots[position]) {
        finished += 1
        onProgress?.({
          done: finished,
          total,
          phase: 'shot',
          label: `已完成 ${finished}/${total}`,
        })
      }
    }
  }

  /** 数量固定的工作协程：谁先空出来谁取下一个镜头 */
  async function worker(): Promise<void> {
    while (!signal?.aborted) {
      const position = nextPosition
      nextPosition += 1
      if (position >= total) return
      await analyzeOne(position)
    }
  }

  // 用 allSettled 而不是 all：某个工作协程万一抛错，也不能把别人已经拿到的结果带走
  await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, total) }, () => worker()),
  )

  const outcomes = slots.filter((item): item is FilmShotOutcome => item !== null)
  const observations = observationSlots.filter(
    (item): item is OverviewShotObservation => item !== null,
  )
  const cancelled = Boolean(signal?.aborted)

  if (cancelled) {
    return { outcomes, observations, overview: null, overviewError: null, cancelled: true }
  }

  if (!observations.length) {
    return {
      outcomes,
      observations,
      overview: null,
      overviewError: '没有成功分析的镜头，整段归纳已跳过',
      cancelled: false,
    }
  }

  // 归纳阶段的 done 用"成功镜头数"，失败的那些不该被算成已完成
  onProgress?.({
    done: observations.length,
    total,
    phase: 'overview',
    label: `归纳整段视频（已完成 ${observations.length}/${total}）`,
  })
  try {
    const duration = Math.max(...shots.map((shot) => shot.end))
    const response = await request({
      system: OVERVIEW_SYSTEM_PROMPT,
      prompt: buildOverviewPrompt({ durationSeconds: duration, observations, focus }),
      images: [],
    })
    if (signal?.aborted) {
      return { outcomes, observations, overview: null, overviewError: null, cancelled: true }
    }
    const overview = parseOverview(response.text, focus)
    return { outcomes, observations, overview, overviewError: null, cancelled: false }
  } catch (error) {
    // 归纳失败保留逐镜头结果（与 Toonflow 的 overviewError 同思路）
    return {
      outcomes,
      observations,
      overview: null,
      overviewError: readableError(error, '整段归纳未完成，请重试'),
      cancelled: false,
    }
  }
}
