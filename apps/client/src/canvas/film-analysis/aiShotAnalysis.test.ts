import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  FilmAnalysisError,
  MAX_ANALYZED_SHOTS,
  SHOT_FRAME_MAX_EDGE,
  type FilmShot,
  type FrameGrabber,
} from './filmAnalysis'
import { MAX_FILM_FOCUS_CHARS, type ShotAnnotation } from './filmPrompts'
import {
  DEFAULT_SHOT_CONCURRENCY,
  MAX_SHOT_CONCURRENCY,
  analyzeFilmShots,
  blobToBase64,
  bytesToBase64,
  resolveShotConcurrency,
  type FilmAnalysisProgress,
  type FilmAnalyzeRequest,
} from './aiShotAnalysis'

/**
 * 逐镜头编排的验收清单：
 * 1. 整批不该开始的情况（没镜头 / 超 200 镜 / 分析重点超 2000 字）→ 直接抛错，一次请求都不发；
 * 2. 单镜头失败**只丢那一镜**，失败原因截断后可展示；
 * 3. 取消立刻生效，**已完成的镜头结果保留**；
 * 4. 归纳失败不丢逐镜头结果；一个都没成功时跳过归纳并说明原因；
 * 5. 每镜的图张数与抽帧时刻、maxEdge 都按约定传给 grabber，base64 不带 data: 前缀；
 * 6. 受控并发：同时在飞的请求不超过上限、单镜抛错不带走别人、取消保留已完成、
 *    全部失败如实回��（并发写坏这四条里的任何一条，用户都会白等或白花钱）。
 */

const SHOT_JSON = JSON.stringify({
  shotSize: '中景',
  cameraAngle: '平视',
  movement: '无法确认',
  description: '人物站在窗前。',
})

function overviewJson(focusResponse = ''): string {
  return JSON.stringify({
    summary: '一段室内对话。',
    narrative: '由全景进入对话。',
    rhythm: '节奏平稳。',
    editing: '可见一处画面变化，转场类型无法确认。',
    focusResponse,
  })
}

function makeShot(index: number, start: number, end: number, sampleTimes: number[]): FilmShot {
  return { index, start, end, sampleTimes }
}

/** 三帧 → 一个最普通的两镜时间线 */
function twoShots(): FilmShot[] {
  return [
    makeShot(0, 0, 2, [0.2, 1, 1.8]),
    makeShot(1, 2, 4, [2.2, 3, 3.8000000000000003]),
  ]
}

/**
 * jsdom 的 Blob 没有 `arrayBuffer()`，而浏览器里一定有。
 * 这里补上（只补缺失的情况），好让测试跑在**生产代码的真实调用路径**上。
 */
beforeAll(() => {
  if (typeof Blob.prototype.arrayBuffer === 'function') return
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value(this: Blob): Promise<ArrayBuffer> {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as ArrayBuffer)
        reader.onerror = () => reject(reader.error ?? new Error('读取 Blob 失败'))
        reader.readAsArrayBuffer(this)
      })
    },
  })
})

const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const JPEG_BASE64 = bytesToBase64(JPEG_BYTES)

/** 假抽帧器：记录每次调用的 (time, maxEdge)，返回可控 Blob */
function makeGrabber(
  impl?: (time: number, maxEdge: number) => Promise<Blob>,
): FrameGrabber & { calls: Array<{ time: number; maxEdge: number }> } {
  const calls: Array<{ time: number; maxEdge: number }> = []
  return {
    calls,
    rgb: vi.fn(async () => new Uint8Array(0)),
    jpeg: vi.fn(async (time: number, maxEdge: number) => {
      calls.push({ time, maxEdge })
      if (impl) return impl(time, maxEdge)
      return new Blob([JPEG_BYTES], { type: 'image/jpeg' })
    }),
  }
}

/**
 * 假 request：handler 收到（请求体, 第几次调用）。
 *
 * 并发之后**不能再用调用序号判断"这是第几镜"**——两个镜头的请求可能同时在飞、
 * 回来的顺序也不保证。判断"是不是归纳请求"看 `images`（归纳不带图），
 * 判断"是哪一镜"看提示词里的镜头号。
 */
function makeRequest(
  handler: (input: { system: string; prompt: string; images: string[] }, order: number) => Promise<{ text: string }>,
): FilmAnalyzeRequest & { inputs: Array<{ system: string; prompt: string; images: string[] }> } {
  const inputs: Array<{ system: string; prompt: string; images: string[] }> = []
  const fn = vi.fn(async (input: { system: string; prompt: string; images: string[] }) => {
    inputs.push(input)
    return handler(input, inputs.length - 1)
  })
  return Object.assign(fn, { inputs }) as FilmAnalyzeRequest & {
    inputs: Array<{ system: string; prompt: string; images: string[] }>
  }
}

/** 归纳请求不带图 */
function isOverview(input: { images: string[] }): boolean {
  return input.images.length === 0
}

/** 提示词里带"分析第 N 个镜头"就是这个镜头的请求 */
function shotOf(input: { prompt: string }, shotNumber: number): boolean {
  return input.prompt.includes(`分析第 ${shotNumber} 个镜头`)
}

/** 造 N 个相邻镜头（每个 2 秒、3 帧） */
function manyShots(count: number): FilmShot[] {
  return Array.from({ length: count }, (_, index) =>
    makeShot(index, index * 2, index * 2 + 2, [index * 2 + 0.2, index * 2 + 1, index * 2 + 1.8]),
  )
}

/** 让出若干个宏任务：抽帧走 FileReader，是宏任务，不是微任务 */
async function flush(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

describe('analyzeFilmShots：整批闸门', () => {
  it('没有镜头 → no-shots', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async () => ({ text: SHOT_JSON }))
    await expect(
      analyzeFilmShots({ grabber, shots: [], request }),
    ).rejects.toMatchObject({ code: 'no-shots' })
    expect(request.inputs).toHaveLength(0)
  })

  it(`超过 ${MAX_ANALYZED_SHOTS} 个镜头 → too-many-shots（不静默截断）`, async () => {
    const shots = Array.from({ length: MAX_ANALYZED_SHOTS + 1 }, (_, i) =>
      makeShot(i, i, i + 1, [i + 0.5]),
    )
    const grabber = makeGrabber()
    const request = makeRequest(async () => ({ text: SHOT_JSON }))
    await expect(analyzeFilmShots({ grabber, shots, request })).rejects.toThrow(
      `一次最多分析 ${MAX_ANALYZED_SHOTS} 个镜头，请先把长视频分段后再拉片`,
    )
    await expect(analyzeFilmShots({ grabber, shots, request })).rejects.toBeInstanceOf(FilmAnalysisError)
    expect(grabber.calls).toHaveLength(0)
    expect(request.inputs).toHaveLength(0)
  })

  it('分析重点超 2000 码点 → focus-too-long（emoji 按 1 个算）', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async () => ({ text: SHOT_JSON }))
    const focus = '😀'.repeat(MAX_FILM_FOCUS_CHARS + 1)
    await expect(
      analyzeFilmShots({ grabber, shots: twoShots(), request, focus }),
    ).rejects.toMatchObject({ code: 'focus-too-long' })
    expect(request.inputs).toHaveLength(0)
  })

  it('分析重点正好 2000 码点放行', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({
      text: isOverview(input) ? overviewJson('看点') : SHOT_JSON,
    }))
    const focus = '😀'.repeat(MAX_FILM_FOCUS_CHARS)
    await expect(
      analyzeFilmShots({ grabber, shots: twoShots(), request, focus }),
    ).resolves.toMatchObject({ cancelled: false })
  })
})

describe('analyzeFilmShots：正常路径', () => {
  it('两镜各 3 帧 + 一次归纳，结果与观察资料齐全', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request, concurrency: 1 })

    expect(result.cancelled).toBe(false)
    expect(result.overviewError).toBeNull()
    expect(result.outcomes).toHaveLength(2)
    expect(result.outcomes.every((item) => item.ok && item.annotation)).toBe(true)
    expect(result.observations).toHaveLength(2)
    expect(result.observations[1].shot).toBe(2)
    expect(result.overview?.summary).toBe('一段室内对话。')
    // 2 镜 × 3 帧 + 归纳（归纳请求不带图）
    expect(grabber.calls).toHaveLength(6)
    expect(request.inputs).toHaveLength(3)
    expect(request.inputs[2].images).toEqual([])
  })

  it('图片是裸 base64（无 data: 前缀），张数等于抽帧时刻数', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(request.inputs[0].images).toEqual([JPEG_BASE64, JPEG_BASE64, JPEG_BASE64])
    expect(request.inputs[0].images[0].startsWith('data:')).toBe(false)
    expect(await blobToBase64(new Blob([JPEG_BYTES]))).toBe(JPEG_BASE64)
  })

  it('抽帧时刻用绝对时间、maxEdge 默认 640、偏移量按镜头起点归一', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    await analyzeFilmShots({ grabber, shots: twoShots(), request, concurrency: 1 })

    expect(grabber.calls.map((call) => call.time)).toEqual([0.2, 1, 1.8, 2.2, 3, 3.8000000000000003])
    expect(grabber.calls.every((call) => call.maxEdge === SHOT_FRAME_MAX_EDGE)).toBe(true)
    expect(request.inputs[0].prompt).toContain('时间分别为 0.200 秒、1.000 秒、1.800 秒')
    expect(request.inputs[1].prompt).toContain('分析第 2 个镜头')
    expect(request.inputs[1].prompt).toContain('时间分别为 0.200 秒、1.000 秒、1.800 秒')
  })

  it('maxEdge 可覆盖', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))
    await analyzeFilmShots({ grabber, shots: twoShots(), request, maxEdge: 320 })
    expect(grabber.calls.every((call) => call.maxEdge === 320)).toBe(true)
  })

  it('分析重点被带进逐镜与归纳提示词', async () => {
    const focus = '只关注走位'
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({
      text: isOverview(input) ? overviewJson('走位由左向右。') : SHOT_JSON,
    }))

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request, focus, concurrency: 1 })

    expect(request.inputs[0].prompt).toContain(JSON.stringify(focus))
    expect(request.inputs[2].prompt).toContain(JSON.stringify(focus))
    expect(result.overview?.focusResponse).toBe('走位由左向右。')
  })

  it('进度报"已完成 x/N"，逐镜在前、归纳在后', async () => {
    const events: FilmAnalysisProgress[] = []
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    await analyzeFilmShots({
      grabber,
      shots: twoShots(),
      request,
      onProgress: (event) => events.push(event),
    })

    // 并发之后镜头不再按顺序一个个回来，所以进度是"完成计数"而不是"第几个镜头开始"
    expect(events.map((event) => `${event.phase}:${event.done}`)).toEqual([
      'shot:1',
      'shot:2',
      'overview:2',
    ])
    expect(events[0].label).toBe('已完成 1/2')
    expect(events[1].label).toBe('已完成 2/2')
    expect(events[2].label).toBe('归纳整段视频（已完成 2/2）')
    expect(events.every((event) => event.total === 2)).toBe(true)
  })
})

describe('analyzeFilmShots：单镜头失败只丢那一镜', () => {
  it('第二镜请求报错，第一镜结果与归纳照常', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => {
      if (shotOf(input, 2)) throw new Error('上游超时')
      return { text: isOverview(input) ? overviewJson() : SHOT_JSON }
    })

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.outcomes).toHaveLength(2)
    expect(result.outcomes[0].ok).toBe(true)
    expect(result.outcomes[1]).toMatchObject({ index: 1, ok: false, annotation: null, error: '上游超时' })
    expect(result.observations).toHaveLength(1)
    expect(result.overview).not.toBeNull()
    expect(result.overviewError).toBeNull()
  })

  it('模型返回的 JSON 不合规也只丢那一镜', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({
      text: shotOf(input, 1) ? '这是中景' : isOverview(input) ? overviewJson() : SHOT_JSON,
    }))

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.outcomes[0].ok).toBe(false)
    expect(result.outcomes[0].error).toBeTruthy()
    expect(result.outcomes[1].ok).toBe(true)
  })

  it('抽帧失败也算这一镜失败，且不发请求', async () => {
    const grabber = makeGrabber(async (time) => {
      if (time === 3) throw new Error('解码失败')
      return new Blob([JPEG_BYTES], { type: 'image/jpeg' })
    })
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.outcomes[1]).toMatchObject({ ok: false, error: '解码失败' })
    // 第一镜 1 次 + 归纳 1 次，第二镜没有发请求
    expect(request.inputs).toHaveLength(2)
  })

  it('超长错误只留 200 字符并加省略号', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => {
      if (shotOf(input, 2)) throw new Error('错'.repeat(300))
      return { text: isOverview(input) ? overviewJson() : SHOT_JSON }
    })

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    const error = result.outcomes[1].error ?? ''
    expect(error).toHaveLength(201)
    expect(error.endsWith('…')).toBe(true)
  })

  it('非 Error 异常按兜底文案降级', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => {
      if (shotOf(input, 2)) throw 'boom'
      return { text: isOverview(input) ? overviewJson() : SHOT_JSON }
    })

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.outcomes[1].error).toBe('这个镜头的 AI 分析失败了')
  })
})

describe('analyzeFilmShots：取消保留已完成结果', () => {
  it('第一镜完成后取消：不再发第二个镜头的请求，结果保留', async () => {
    const controller = new AbortController()
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    const result = await analyzeFilmShots({
      grabber,
      shots: twoShots(),
      request,
      signal: controller.signal,
      // 取消的语义要在"一次只有一个镜头发请求"下才确定，所以这里显式串行
      concurrency: 1,
      onProgress: (event) => {
        if (event.phase === 'shot' && event.done === 1) controller.abort()
      },
    })

    expect(result.cancelled).toBe(true)
    expect(result.overview).toBeNull()
    expect(result.overviewError).toBeNull()
    expect(result.outcomes).toHaveLength(1)
    expect(result.outcomes[0].ok).toBe(true)
    expect(result.observations).toHaveLength(1)
    expect(request.inputs).toHaveLength(1)
  })

  it('抽帧途中取消：当前镜头记不上，之前的保留', async () => {
    const controller = new AbortController()
    const grabber = makeGrabber(async (time) => {
      if (time === 2.2) controller.abort()
      return new Blob([JPEG_BYTES], { type: 'image/jpeg' })
    })
    const request = makeRequest(async (input) => ({ text: isOverview(input) ? overviewJson() : SHOT_JSON }))

    const result = await analyzeFilmShots({
      grabber,
      shots: twoShots(),
      request,
      signal: controller.signal,
      concurrency: 1,
    })

    expect(result.cancelled).toBe(true)
    expect(result.outcomes).toHaveLength(1)
    expect(result.outcomes[0].index).toBe(0)
    expect(request.inputs).toHaveLength(1)
  })

  it('归纳途中取消：逐镜结果保留，overview 为 null', async () => {
    const controller = new AbortController()
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => {
      if (isOverview(input)) {
        controller.abort()
        return { text: overviewJson() }
      }
      return { text: SHOT_JSON }
    })

    const result = await analyzeFilmShots({
      grabber,
      shots: twoShots(),
      request,
      signal: controller.signal,
      concurrency: 1,
    })

    expect(result.cancelled).toBe(true)
    expect(result.overview).toBeNull()
    expect(result.overviewError).toBeNull()
    expect(result.outcomes).toHaveLength(2)
  })
})

describe('analyzeFilmShots：归纳失败不丢逐镜结果', () => {
  it('没有成功镜头时跳过归纳并说明原因', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async () => {
      throw new Error('全部失败')
    })

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.overview).toBeNull()
    expect(result.overviewError).toBe('没有成功分析的镜头，整段归纳已跳过')
    expect(result.outcomes).toHaveLength(2)
    expect(result.observations).toHaveLength(0)
    // 只有两个镜头的请求，没有归纳请求
    expect(request.inputs).toHaveLength(2)
  })

  it('归纳报错时逐镜结果原样保留', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => {
      if (isOverview(input)) throw new Error('归纳超时')
      return { text: SHOT_JSON }
    })

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.overview).toBeNull()
    expect(result.overviewError).toBe('归纳超时')
    expect(result.outcomes.filter((item) => item.ok)).toHaveLength(2)
    expect(result.observations).toHaveLength(2)
  })

  it('归纳文案不合规同样只降级为 overviewError', async () => {
    const grabber = makeGrabber()
    const request = makeRequest(async (input) => ({
      text: isOverview(input) ? '整段看起来还行' : SHOT_JSON,
    }))

    const result = await analyzeFilmShots({ grabber, shots: twoShots(), request })

    expect(result.overview).toBeNull()
    expect(result.overviewError).toBeTruthy()
    expect(result.outcomes.filter((item) => item.ok)).toHaveLength(2)
  })
})

/**
 * 受控的假 request：每个请求挂住不返回，由测试决定何时放行。
 * 这样才能精确测"同一时刻有几个请求在飞"，而不是靠真等网络。
 */
function makeControlledRequest(
  options: {
    fail?: (input: { system: string; prompt: string; images: string[] }) => boolean
  } = {},
) {
  const queue: Array<() => void> = []
  const inputs: Array<{ system: string; prompt: string; images: string[] }> = []
  let inFlight = 0
  let peak = 0
  const request: FilmAnalyzeRequest = (input) => {
    inputs.push(input)
    inFlight += 1
    peak = Math.max(peak, inFlight)
    return new Promise((resolve, reject) => {
      queue.push(() => {
        inFlight -= 1
        if (options.fail?.(input)) reject(new Error('上游失败'))
        else resolve({ text: isOverview(input) ? overviewJson() : SHOT_JSON })
      })
    })
  }
  return {
    request,
    inputs,
    get inFlight() {
      return inFlight
    },
    get peak() {
      return peak
    },
    /** 放行最早挂住的那个请求；没有挂住的返回 false */
    release() {
      const next = queue.shift()
      if (!next) return false
      next()
      return true
    },
    /** 放行最后挂住的那个请求（用来制造乱序完成） */
    releaseLatest() {
      const next = queue.pop()
      if (next) next()
    },
    /**
     * 一边放行挂住的请求，一边等这次分析整体跑完。
     * 不能写成"把队列清空就返回"——请求是分批产生的，清空那一刻可能只是
     * 上一个请求刚回来、下一个镜头还在抽帧，队列暂时是空的。
     */
    async drain<T>(run: Promise<T>): Promise<T> {
      let settled = false
      const tracked = run.then((value) => {
        settled = true
        return value
      })
      while (!settled) {
        if (queue.length) {
          const next = queue.shift()
          next?.()
        }
        await flush(1)
      }
      return tracked
    },
  }
}

describe('analyzeFilmShots：受控并发', () => {
  it('默认并发就是 3，同时在飞的请求不超过 3、也真的用到 3', async () => {
    // 这个 3 是标定值（服务端按用户 240 次/小时限流），钉成字面量，
    // 免得把常量改坏了测试也跟着一起改。
    expect(DEFAULT_SHOT_CONCURRENCY).toBe(3)
    const ctl = makeControlledRequest()
    const run = analyzeFilmShots({ grabber: makeGrabber(), shots: manyShots(9), request: ctl.request })

    await flush(12)
    expect(ctl.inFlight).toBe(3)
    expect(ctl.peak).toBe(3)

    // 放行一个才有名额补下一个：补充新请求不能把峰值顶破
    ctl.release()
    await flush(12)
    expect(ctl.inFlight).toBe(3)

    const result = await ctl.drain(run)
    expect(ctl.peak).toBe(DEFAULT_SHOT_CONCURRENCY)
    expect(result.outcomes).toHaveLength(9)
    expect(result.outcomes.every((item) => item.ok)).toBe(true)
  })

  it('并发数可配：显式 1 时严格串行，同一时刻只有一个请求', async () => {
    const ctl = makeControlledRequest()
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(4),
      request: ctl.request,
      concurrency: 1,
    })

    await flush(12)
    expect(ctl.inFlight).toBe(1)
    expect(ctl.peak).toBe(1)

    await ctl.drain(run)
    expect(ctl.peak).toBe(1)
  })

  it('并发数被夹到上限 4：传 10 也只有 4 个在飞', async () => {
    expect(MAX_SHOT_CONCURRENCY).toBe(4)
    const ctl = makeControlledRequest()
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(9),
      request: ctl.request,
      concurrency: 10,
    })

    await flush(12)
    expect(ctl.inFlight).toBe(4)
    expect(ctl.peak).toBe(4)

    await ctl.drain(run)
  })

  it('resolveShotConcurrency：不传/配错回落默认值，过小取 1，过大按上限截断', () => {
    expect(resolveShotConcurrency()).toBe(DEFAULT_SHOT_CONCURRENCY)
    expect(resolveShotConcurrency(undefined)).toBe(DEFAULT_SHOT_CONCURRENCY)
    expect(resolveShotConcurrency(Number.NaN)).toBe(DEFAULT_SHOT_CONCURRENCY)
    expect(resolveShotConcurrency(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SHOT_CONCURRENCY)
    expect(resolveShotConcurrency(0)).toBe(1)
    expect(resolveShotConcurrency(-5)).toBe(1)
    expect(resolveShotConcurrency(0.5)).toBe(1)
    expect(resolveShotConcurrency(2)).toBe(2)
    expect(resolveShotConcurrency(3.9)).toBe(3)
    expect(resolveShotConcurrency(10)).toBe(MAX_SHOT_CONCURRENCY)
  })

  it('中途一镜失败：其余镜头照常完成，失败只算那一镜', async () => {
    const ctl = makeControlledRequest({ fail: (input) => shotOf(input, 3) })
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(6),
      request: ctl.request,
      concurrency: 2,
    })

    const result = await ctl.drain(run)

    expect(result.outcomes).toHaveLength(6)
    expect(result.outcomes.filter((item) => item.ok)).toHaveLength(5)
    expect(result.outcomes[2]).toMatchObject({ ok: false, error: '上游失败' })
    expect(result.observations).toHaveLength(5)
    // 还有 5 个成功镜头，归纳照做
    expect(result.overview).not.toBeNull()
    expect(result.overviewError).toBeNull()
    expect(ctl.inputs.some((input) => isOverview(input))).toBe(true)
  })

  it('取消后保留已完成：在飞的请求结果丢弃，取消之后不再发新请求', async () => {
    const controller = new AbortController()
    const ctl = makeControlledRequest()
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(9),
      request: ctl.request,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.phase === 'shot' && event.done === 1) controller.abort()
      },
    })

    await flush(12)
    // 此刻有 3 个请求在飞，只放行其中一个 → 它完成的瞬间触发取消
    ctl.release()
    await flush(12)
    expect(ctl.inputs).toHaveLength(3)
    expect(controller.signal.aborted).toBe(true)

    // 在飞的两个请求放行回来后，结果应该被丢弃（取消之后才落地的结果不算数）
    const result = await ctl.drain(run)

    expect(result.cancelled).toBe(true)
    expect(result.outcomes).toHaveLength(1)
    expect(result.outcomes[0].ok).toBe(true)
    expect(result.observations).toHaveLength(1)
    expect(result.overview).toBeNull()
    expect(result.overviewError).toBeNull()
    // 取消之后一个请求都没再发：总共只有最初那 3 个
    expect(ctl.inputs).toHaveLength(3)
  })

  it('全部失败：逐镜错误都在，归纳跳过且不吞错', async () => {
    const ctl = makeControlledRequest({ fail: () => true })
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(4),
      request: ctl.request,
      concurrency: 2,
    })

    const result = await ctl.drain(run)

    expect(result.outcomes).toHaveLength(4)
    expect(result.outcomes.every((item) => !item.ok)).toBe(true)
    expect(result.outcomes.every((item) => item.error === '上游失败')).toBe(true)
    expect(result.overview).toBeNull()
    expect(result.overviewError).toBe('没有成功分析的镜头，整段归纳已跳过')
    // 一个成功的都没有，不该再去发归纳请求
    expect(ctl.inputs).toHaveLength(4)
  })

  it('结果顺序按镜头顺序，不按完成顺序', async () => {
    const ctl = makeControlledRequest()
    const run = analyzeFilmShots({
      grabber: makeGrabber(),
      shots: manyShots(3),
      request: ctl.request,
      concurrency: 3,
    })

    await flush(12)
    // 后发的先回来
    ctl.releaseLatest()
    await flush(2)
    ctl.releaseLatest()
    await flush(2)
    const result = await ctl.drain(run)

    expect(result.outcomes.map((item) => item.index)).toEqual([0, 1, 2])
    expect(result.observations.map((item) => item.shot)).toEqual([1, 2, 3])
  })
})

describe('base64 工具', () => {
  it('bytesToBase64 与 btoa 等价、超过分块阈值也正确', () => {
    expect(bytesToBase64(JPEG_BYTES)).toBe(JPEG_BASE64)
    const big = new Uint8Array(0x8000 * 3 + 7).fill(65)
    expect(bytesToBase64(big)).toBe(btoa('A'.repeat(big.length)))
  })

  it('blobToBase64 不带 data: 前缀', async () => {
    const base64 = await blobToBase64(new Blob([Uint8Array.from([1, 2, 3])]))
    expect(base64).toBe(btoa('\x01\x02\x03'))
  })
})

describe('单帧镜头', () => {
  it('只有一张画面时 movement 被强制为"无法确认"', async () => {
    const grabber = makeGrabber()
    const shots = [makeShot(0, 0, 0.2, [0.1])]
    const request = makeRequest(async (input) => ({
      text: isOverview(input)
        ? overviewJson()
        : JSON.stringify({ ...JSON.parse(SHOT_JSON), movement: '缓慢推镜' }),
    }))

    const result = await analyzeFilmShots({ grabber, shots, request })

    expect(grabber.calls).toHaveLength(1)
    expect(result.outcomes[0].annotation).toEqual({
      ...(JSON.parse(SHOT_JSON) as ShotAnnotation),
      movement: '无法确认',
    })
    expect(request.inputs[0].prompt).toContain('只有单帧，movement 必须写“无法确认”')
  })
})
