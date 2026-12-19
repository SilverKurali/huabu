import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AUDIO_ASR_END_TIMEOUT_MS,
  AUDIO_ASR_IDLE_TIMEOUT_MS,
  BROWSER_ASR_ERROR_MESSAGES,
  BrowserAsrFailureError,
  MIN_AUDIO_TRACK_CHROMIUM_MAJOR,
  createBrowserAsr,
  describeBrowserAsrError,
  isBrowserAsrSupported,
  isBrowserAudioAsrSupported,
  transcribeBrowserAudio,
} from './browserAsr'

/**
 * 这里测的是**纯逻辑**：能力判断、参数校验、错误码分流、取消、超时、资源释放。
 * 真实识别链路（Chromium 把音频送进它自己的在线服务）在 jsdom 里不可能发生，
 * **一条都没实测过** —— 人工核验清单见 `docs/verification/toonflow-port-2026-11-15.md`。
 * 所以本文件里的断言只证明"逻辑分支按约定走"，不能当成"识别可用"的证据。
 */

const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36'

// ---------------------------------------------------------------- 桩对象

interface FakeTrack {
  kind: string
  readyState: string
  stop: ReturnType<typeof vi.fn>
}

function makeTrack(overrides: Partial<FakeTrack> = {}): FakeTrack {
  return { kind: 'audio', readyState: 'live', stop: vi.fn(), ...overrides }
}

class FakeMediaStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio')
  }
  getTracks() {
    return this.tracks
  }
}

class FakeDestination {
  readonly connect = vi.fn()
  readonly disconnect = vi.fn()
  constructor(readonly stream: FakeMediaStream) {}
}

class FakeAudioContext {
  state = 'running'
  readonly resume = vi.fn(async () => {})
  readonly close = vi.fn(async () => {
    this.state = 'closed'
  })
  readonly sourceNode = { connect: vi.fn(), disconnect: vi.fn() }
  destination: FakeDestination
  constructor() {
    this.destination = new FakeDestination(new FakeMediaStream([makeTrack()]))
  }
  readonly createMediaElementSource = vi.fn(() => this.sourceNode)
  readonly createMediaStreamDestination = vi.fn(() => this.destination)
}

interface FakeRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onstart: (() => void) | null
  onend: (() => void) | null
  onresult: ((event: unknown) => void) | null
  onerror: ((event: { error: string; message?: string }) => void) | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  track: unknown
}

let instances: FakeRecognition[] = []
let audioContexts: FakeAudioContext[] = []
let lastAudio: HTMLAudioElement | null = null

function installBrowser(
  options: {
    userAgent?: string
    withRecognition?: boolean
    webkitOnly?: boolean
    withAudioContext?: boolean
  } = {},
) {
  const {
    userAgent = CHROME_UA,
    withRecognition = true,
    webkitOnly = false,
    withAudioContext = true,
  } = options
  instances = []
  audioContexts = []

  class StubAudioContext extends FakeAudioContext {
    constructor() {
      super()
      audioContexts.push(this)
    }
  }

  if (withRecognition) {
    class StubRecognition {
      lang = ''
      continuous = false
      interimResults = false
      maxAlternatives = 1
      onstart: (() => void) | null = null
      onend: (() => void) | null = null
      onresult: ((event: unknown) => void) | null = null
      onerror: ((event: { error: string; message?: string }) => void) | null = null
      track: unknown = undefined
      // 原生 start 的行为在 jsdom 里不存在，这里只记参数，事件由用例自己触发。
      start = vi.fn((track?: unknown) => {
        this.track = track
      })
      stop = vi.fn()
      abort = vi.fn()
      constructor() {
        instances.push(this as unknown as FakeRecognition)
      }
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      configurable: true,
      writable: true,
      value: webkitOnly ? undefined : StubRecognition,
    })
    Object.defineProperty(window, 'webkitSpeechRecognition', {
      configurable: true,
      writable: true,
      value: webkitOnly ? StubRecognition : undefined,
    })
  } else {
    Object.defineProperty(window, 'SpeechRecognition', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    Object.defineProperty(window, 'webkitSpeechRecognition', {
      configurable: true,
      writable: true,
      value: undefined,
    })
  }

  Object.defineProperty(window, 'AudioContext', {
    configurable: true,
    writable: true,
    value: withAudioContext ? StubAudioContext : undefined,
  })
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: userAgent })
}

/** 取出内部 `new Audio()` 造出来的元素，用例要手动触发它的 onended / ontimeupdate。 */
function spokenAudio(): HTMLAudioElement {
  if (!lastAudio) throw new Error('还没有创建音频元素')
  return lastAudio
}

/** 让微任务和一次性宏任务跑干净（真定时器时用它推进）。 */
async function flush(times = 6) {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  // jsdom 的媒体方法默认抛 "Not implemented"，换成空实现。
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    writable: true,
    value: vi.fn(async () => {}),
  })
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  // 记录 `new Audio()` 的产物：浏览器里它就是 <audio>，这里保持同一语义。
  lastAudio = null
  Object.defineProperty(window, 'Audio', {
    configurable: true,
    writable: true,
    value: function StubAudio() {
      const element = document.createElement('audio')
      lastAudio = element
      return element
    },
  })
  installBrowser()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------- 能力探测

describe('能力探测：构造在不在（两个方向）', () => {
  it('没有构造函数时返回 false', () => {
    installBrowser({ withRecognition: false })
    expect(isBrowserAsrSupported()).toBe(false)
  })

  it('只有 webkit 前缀的实现也算"有构造"', () => {
    installBrowser({ webkitOnly: true })
    expect(isBrowserAsrSupported()).toBe(true)
  })
})

describe('音频轨道识别门槛：UA 判断只能挡旧实现（两侧都要测）', () => {
  it('达到最低主版本号的 Chromium 返回 true', () => {
    installBrowser({ userAgent: CHROME_UA })
    expect(isBrowserAudioAsrSupported()).toBe(true)
  })

  it('主版本号差一档就返回 false（门槛下边界）', () => {
    installBrowser({
      userAgent: CHROME_UA.replace('Chrome/137', `Chrome/${MIN_AUDIO_TRACK_CHROMIUM_MAJOR - 1}`),
    })
    expect(isBrowserAudioAsrSupported()).toBe(false)
  })

  it('没有 AudioContext 时返回 false', () => {
    installBrowser({ withAudioContext: false })
    expect(isBrowserAudioAsrSupported()).toBe(false)
  })

  it('移动端 UA 一律返回 false', () => {
    installBrowser({
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36',
    })
    expect(isBrowserAudioAsrSupported()).toBe(false)
  })

  it('没有识别实现时返回 false', () => {
    installBrowser({ withRecognition: false })
    expect(isBrowserAudioAsrSupported()).toBe(false)
  })
})

// ---------------------------------------------------------------- 错误码分流

describe('错误码分流：能不能重试是两个方向', () => {
  it('network 明说没有可用服务且不可重试', () => {
    const failure = describeBrowserAsrError('network')
    expect(failure.retryable).toBe(false)
    expect(failure.message).toContain('没有可用的语音识别服务')
    // 不可重试的文案不许暗示"再试一次会好"
    expect(failure.message).not.toContain('再试')
  })

  it('service-not-allowed 同样不可重试', () => {
    const failure = describeBrowserAsrError('service-not-allowed')
    expect(failure.retryable).toBe(false)
    expect(failure.message).toContain('不提供语音识别服务')
  })

  it('no-speech 属于"这一次没成"，可重试', () => {
    const failure = describeBrowserAsrError('no-speech')
    expect(failure.retryable).toBe(true)
    expect(failure.message).toContain('没有识别到清晰的人声')
  })

  it('未知错误码保留原码并给诚实兜底文案', () => {
    const failure = describeBrowserAsrError('something-new')
    expect(failure.code).toBe('something-new')
    expect(failure.retryable).toBe(true)
    expect(failure.message).toContain('原因未知')
  })

  it('每一条已知错误码都有能看懂的话（没有空文案）', () => {
    for (const [code, entry] of Object.entries(BROWSER_ASR_ERROR_MESSAGES)) {
      expect(entry.message.length, code).toBeGreaterThan(8)
      expect(typeof entry.retryable, code).toBe('boolean')
    }
  })
})

// ---------------------------------------------------------------- 会话状态机

describe('createBrowserAsr：状态机与参数校验', () => {
  it('没有识别实现时构造直接抛 NotSupportedError', () => {
    installBrowser({ withRecognition: false })
    expect(() => createBrowserAsr()).toThrow(/不支持原生语音识别/)
  })

  it('默认语言 / 连续 / 临时结果按约定设置', () => {
    const asr = createBrowserAsr()
    expect(instances[0].lang).toBe('zh-CN')
    expect(instances[0].continuous).toBe(false)
    expect(instances[0].interimResults).toBe(true)
    expect(asr.state).toBe('idle')
  })

  it('传了非音频轨道直接抛错，且不会调原生 start', () => {
    const asr = createBrowserAsr()
    const track = makeTrack({ kind: 'video' })
    expect(() => asr.start(track as unknown as MediaStreamTrack)).toThrow(/需要有效的音频轨道/)
    expect(instances[0].start).not.toHaveBeenCalled()
  })

  it('轨道已结束（ended）也拒绝', () => {
    const asr = createBrowserAsr()
    const track = makeTrack({ readyState: 'ended' })
    expect(() => asr.start(track as unknown as MediaStreamTrack)).toThrow(/需要有效的音频轨道/)
  })

  it('能力不到位时传轨道抛 NotSupportedError', () => {
    installBrowser({ userAgent: CHROME_UA.replace('Chrome/137', 'Chrome/120') })
    const asr = createBrowserAsr()
    expect(() => asr.start(makeTrack() as unknown as MediaStreamTrack)).toThrow(
      /不支持音频轨道识别/,
    )
  })

  it('start 之后状态是 starting，原生收到轨道', () => {
    const asr = createBrowserAsr()
    const track = makeTrack()
    asr.start(track as unknown as MediaStreamTrack)
    expect(instances[0].start).toHaveBeenCalledWith(track)
    expect(asr.state).toBe('starting')
  })

  it('onstart 把状态带到 listening，重复 start 抛错', () => {
    const states: string[] = []
    const asr = createBrowserAsr({ onStateChange: (state) => states.push(state) })
    const track = makeTrack()
    asr.start(track as unknown as MediaStreamTrack)
    instances[0].onstart?.()
    expect(asr.state).toBe('listening')
    expect(states).toEqual(['starting', 'listening'])
    expect(() => asr.start(track as unknown as MediaStreamTrack)).toThrow(/尚未结束或实例已销毁/)
  })

  it('stop 只对进行中的会话生效：空闲时不动原生', () => {
    const asr = createBrowserAsr()
    asr.stop()
    expect(instances[0].stop).not.toHaveBeenCalled()
    asr.start()
    asr.stop()
    expect(instances[0].stop).toHaveBeenCalledTimes(1)
    expect(asr.state).toBe('stopping')
  })

  it('cancel 走原生 abort，而不是只改状态位', () => {
    const errors: unknown[] = []
    const asr = createBrowserAsr({ onError: (error) => errors.push(error) })
    asr.start()
    asr.cancel()
    expect(instances[0].abort).toHaveBeenCalledTimes(1)
    expect(asr.state).toBe('stopping')
    // 取消之后原生补的 aborted 事件不该再当错误报出来
    instances[0].onerror?.({ error: 'aborted' })
    expect(errors).toEqual([])
  })

  it('destroy 摘掉全部回调并可重复调用', () => {
    const asr = createBrowserAsr()
    asr.start()
    asr.destroy()
    expect(instances[0].abort).toHaveBeenCalledTimes(1)
    expect(instances[0].onresult).toBeNull()
    expect(instances[0].onerror).toBeNull()
    expect(instances[0].onstart).toBeNull()
    expect(instances[0].onend).toBeNull()
    expect(asr.state).toBe('destroyed')
    expect(() => asr.destroy()).not.toThrow()
  })

  it('结果用这一轮事件重建，不往上一次追加（否则临时结果会出重字）', () => {
    const results: Array<{ text: string; finalText: string; interimText: string }> = []
    const asr = createBrowserAsr({ onResult: (result) => results.push(result) })
    asr.start()
    const emit = (final: string, interim: string) =>
      instances[0].onresult?.({
        results: [
          { isFinal: true, 0: { transcript: final }, length: 1 },
          { isFinal: false, 0: { transcript: interim }, length: 1 },
        ],
      })
    emit('你好', '世界')
    emit('你好世界', '')
    expect(results[0]).toEqual({ text: '你好世界', finalText: '你好', interimText: '世界' })
    expect(results[1]).toEqual({ text: '你好世界', finalText: '你好世界', interimText: '' })
  })
})

// ---------------------------------------------------------------- 前置条件

describe('transcribeBrowserAudio：参数与前置条件', () => {
  it('空地址直接拒绝', async () => {
    await expect(transcribeBrowserAudio('   ')).rejects.toThrow(/请提供有效的音频地址/)
  })

  it('已经取消的 signal 不再启动任何东西', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      transcribeBrowserAudio('blob:x', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(instances.length).toBe(0)
  })

  it('能力不到位时如实拒绝，不假装开始', async () => {
    installBrowser({ userAgent: CHROME_UA.replace('Chrome/137', 'Chrome/120') })
    await expect(transcribeBrowserAudio('blob:x')).rejects.toThrow(/当前浏览器暂不支持音频转文本/)
    expect(instances.length).toBe(0)
  })
})

// ---------------------------------------------------------------- 正常路径

describe('transcribeBrowserAudio：正常路径（桩对象，非真实识别）', () => {
  it('音频只连识别轨道、播完才收文本，并把音频与轨道全部释放', async () => {
    const promise = transcribeBrowserAudio('blob:audio-1')
    await flush()
    const context = audioContexts[0]
    // 只 connect 到识别目标，没有连扬声器
    expect(context.sourceNode.connect).toHaveBeenCalledTimes(1)
    expect(context.sourceNode.connect).toHaveBeenCalledWith(context.destination)
    expect(instances[0].start).toHaveBeenCalledTimes(1)
    expect(instances[0].track).toBe(context.destination.stream.getAudioTracks()[0])

    instances[0].onstart?.()
    await flush()
    instances[0].onresult?.({
      results: [{ isFinal: true, 0: { transcript: '  一段话  ' }, length: 1 }],
    })
    spokenAudio().onended?.(new Event('ended'))
    instances[0].onend?.()

    await expect(promise).resolves.toBe('一段话')
    expect(context.destination.stream.getTracks()[0].stop).toHaveBeenCalled()
    expect(context.destination.disconnect).toHaveBeenCalled()
    expect(context.close).toHaveBeenCalled()
    expect(instances[0].onresult).toBeNull()
  })

  it('识别结束但音频没播完 → 算异常收尾，不把半截文本当成功', async () => {
    const promise = transcribeBrowserAudio('blob:audio-2')
    await flush()
    instances[0].onstart?.()
    await flush()
    instances[0].onresult?.({ results: [{ isFinal: true, 0: { transcript: '半截' }, length: 1 }] })
    instances[0].onend?.()
    await expect(promise).rejects.toThrow(/这次识别提前结束了/)
  })

  it('播完但一个字都没识别到 → 如实说没听到文字', async () => {
    const promise = transcribeBrowserAudio('blob:audio-3')
    await flush()
    instances[0].onstart?.()
    await flush()
    spokenAudio().onended?.(new Event('ended'))
    instances[0].onend?.()
    await expect(promise).rejects.toThrow(/没有识别到文字/)
  })

  it('识别服务报 network → 抛带 code 的失败，且不可重试', async () => {
    const promise = transcribeBrowserAudio('blob:audio-4')
    await flush()
    instances[0].onstart?.()
    await flush()
    instances[0].onerror?.({ error: 'network' })
    await expect(promise).rejects.toBeInstanceOf(BrowserAsrFailureError)
    await promise.catch((error: BrowserAsrFailureError) => {
      expect(error.code).toBe('network')
      expect(error.retryable).toBe(false)
      expect(error.message).toContain('没有可用的语音识别服务')
    })
  })
})

// ---------------------------------------------------------------- 取消

describe('transcribeBrowserAudio：取消必须真的打断识别', () => {
  it('signal 取消后调原生 abort 并释放资源', async () => {
    const controller = new AbortController()
    const promise = transcribeBrowserAudio('blob:audio-5', { signal: controller.signal })
    await flush()
    instances[0].onstart?.()
    await flush()
    const context = audioContexts[0]
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(instances[0].abort).toHaveBeenCalledTimes(1)
    expect(context.destination.stream.getTracks()[0].stop).toHaveBeenCalled()
    expect(context.close).toHaveBeenCalled()
  })

  it('取消之后不再接受迟到的结果（不会把已取消的会话写成成功）', async () => {
    const controller = new AbortController()
    const promise = transcribeBrowserAudio('blob:audio-5b', { signal: controller.signal })
    await flush()
    instances[0].onstart?.()
    await flush()
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    // 原生在 abort 之后仍可能补发 result/end，这些都必须被忽略（finish 已经把回调摘掉）
    expect(instances[0].onresult).toBeNull()
    expect(instances[0].onend).toBeNull()
  })
})

// ---------------------------------------------------------------- 看门狗

describe('transcribeBrowserAudio：三条看门狗都要能触发', () => {
  it('一直没反应 → 默认看门狗超时', async () => {
    vi.useFakeTimers()
    const promise = transcribeBrowserAudio('blob:audio-6')
    const assertion = expect(promise).rejects.toThrow(/语音识别暂时没有响应/)
    await vi.advanceTimersByTimeAsync(AUDIO_ASR_IDLE_TIMEOUT_MS + 10)
    await assertion
  })

  it('播完之后等结果超时 → 换一条文案（和上一条不同）', async () => {
    vi.useFakeTimers()
    const promise = transcribeBrowserAudio('blob:audio-7')
    const assertion = expect(promise).rejects.toThrow(/识别结果等得有点久/)
    await vi.advanceTimersByTimeAsync(10)
    spokenAudio().onended?.(new Event('ended'))
    await vi.advanceTimersByTimeAsync(AUDIO_ASR_END_TIMEOUT_MS + 10)
    await assertion
  })

  it('播放有进展会重置看门狗：不断推进就不会超时', async () => {
    vi.useFakeTimers()
    let settled = false
    const promise = transcribeBrowserAudio('blob:audio-8').finally(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(10)
    instances[0].onstart?.()
    await vi.advanceTimersByTimeAsync(10)
    const audio = spokenAudio()
    // 每 20s 推进一次 currentTime，累计越过 60s（已经超过单次 30s 上限）
    for (let step = 1; step <= 3; step += 1) {
      Object.defineProperty(audio, 'currentTime', { configurable: true, value: step })
      audio.ontimeupdate?.(new Event('timeupdate'))
      await vi.advanceTimersByTimeAsync(20_000)
      expect(settled).toBe(false)
    }
    // 正常收尾一次，证明它最后仍能结束（不是因为卡死才没报错）
    instances[0].onresult?.({ results: [{ isFinal: true, 0: { transcript: '结束' }, length: 1 }] })
    audio.onended?.(new Event('ended'))
    instances[0].onend?.()
    await vi.advanceTimersByTimeAsync(0)
    await expect(promise).resolves.toBe('结束')
  })
})
