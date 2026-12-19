/**
 * 浏览器原生语音识别：把一段音频喂进 `SpeechRecognition`，不花钱、不碰任何 API Key。
 *
 * 来源仓库：Toonflow
 * 相对路径：`packages/asr/src/index.ts`
 * 授权：MIT License, Copyright (c) 2026 HBAI-Ltd
 *
 * 数据流（上游的设计，这里原样保留）：
 * `HTMLAudioElement` → `AudioContext.createMediaElementSource` →
 * `MediaStreamAudioDestinationNode` → `SpeechRecognition.start(audioTrack)`。
 * 音频只送进识别轨道，**不连扬声器、也不请求麦克风**，所以用户不会看到麦克风授权弹窗。
 *
 * 三条必须记住的事实，写在这里免得后来者当成 bug 重踩：
 *
 * 1. **`isBrowserAsrSupported()` 返回 true ≠ 能用。** 它只检查"构造函数在不在"。
 *    Chromium 的语音识别是一个**网络服务**，Electron 或自建运行时通常没有配置后端，
 *    于是 `start()` 一定会走到 `error` 事件、code 是 `network` 或 `service-not-allowed`。
 *    所以调用方必须按错误码分流，不能把能力位当成承诺。
 * 2. **音频轨道识别是 Chromium 的实验能力**，靠 UA 版本号判断（见
 *    `isBrowserAudioAsrSupported()` 里的 ACT 注释），这条判断只能挡"旧实现"，不能证明可用。
 * 3. **本文件的一切逻辑都在 jsdom 里用桩对象验证过，真实识别路径没有实测过** ——
 *    没有真实浏览器、也没有能出声的音频源。要下结论必须人工点一次（见
 *    `docs/verification/toonflow-port-2026-11-15.md` 里的人工核验清单）。
 */

export type BrowserAsrState = 'idle' | 'starting' | 'listening' | 'stopping' | 'destroyed'

export interface BrowserAsrResult {
  text: string
  finalText: string
  interimText: string
}

export interface BrowserAsrError {
  code: string
  message: string
}

export interface BrowserAsrOptions {
  lang?: string
  continuous?: boolean
  interimResults?: boolean
  onStateChange?: (state: BrowserAsrState) => void
  onResult?: (result: BrowserAsrResult) => void
  onError?: (error: BrowserAsrError) => void
}

export interface BrowserAudioAsrOptions {
  lang?: string
  signal?: AbortSignal
}

/**
 * TS 5.9 的 `lib.dom.d.ts` 里有 `SpeechRecognitionResult` /
 * `SpeechRecognitionResultList` / `SpeechRecognitionAlternative` 三个类型，
 * 但**没有** `SpeechRecognition` 实例类型，也没有 `SpeechRecognitionEvent` /
 * `SpeechRecognitionErrorEvent`。所以这里只补缺的那几个最小定义，结果类型直接用 lib.dom 的，
 * 免得自己重写一遍还把字段写歪。
 */
interface BrowserRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onstart: (() => void) | null
  onend: (() => void) | null
  onresult: ((event: BrowserRecognitionResultEvent) => void) | null
  onerror: ((event: BrowserRecognitionFailureEvent) => void) | null
  start(audioTrack?: MediaStreamTrack): void
  stop(): void
  abort(): void
}

interface BrowserRecognitionResultEvent {
  results: SpeechRecognitionResultList
}

interface BrowserRecognitionFailureEvent {
  error: string
  message?: string
}

/** 音频播放期间，每次 timeupdate 都会把看门狗重置到这个时长（毫秒）。 */
export const AUDIO_ASR_IDLE_TIMEOUT_MS = 30_000
/** 音频播完之后，等识别结果的最长时间（毫秒）。 */
export const AUDIO_ASR_END_TIMEOUT_MS = 15_000
/** 音轨识别要求的最低 Chromium 主版本号（见 ACT 注释）。 */
export const MIN_AUDIO_TRACK_CHROMIUM_MAJOR = 135

/**
 * 错误码 → 用户能看懂的话。**分档是有意的**：
 * - `network` / `service-not-allowed` 表示"这个宿主里根本没有可用的语音识别服务"，
 *   重试只会再失败一次，所以 `retryable: false`，界面不许给重试按钮；
 * - 其余几条是"这一次没成"（没授权、读不到音频、没听到人声、被中断），可以再试。
 */
export const BROWSER_ASR_ERROR_MESSAGES: Record<
  string,
  { message: string; retryable: boolean }
> = {
  network: {
    message:
      '这个浏览器/运行时里没有可用的语音识别服务（Chromium 的识别要连它自己的在线服务，Electron 等自建运行时通常没有配置），换内置浏览器或改用服务端识别。',
    retryable: false,
  },
  'service-not-allowed': {
    message:
      '当前运行时不提供语音识别服务，重试也不会有结果，换内置浏览器或改用服务端识别。',
    retryable: false,
  },
  'not-allowed': {
    message: '浏览器没有允许这次语音识别，检查一下站点权限后再试。',
    retryable: true,
  },
  'audio-capture': {
    message: '浏览器暂时读不到这段音频，重新选一次音频再试。',
    retryable: true,
  },
  'no-speech': {
    message: '这段音频里没有识别到清晰的人声，换一段试试。',
    retryable: true,
  },
  'language-not-supported': {
    message: '当前识别服务不支持所选语言，换一段用其它语言说的音频或改用服务端识别。',
    retryable: true,
  },
  aborted: {
    message: '这次识别被中断了，可以重新试一次。',
    retryable: true,
  },
}

export interface BrowserAsrFailure {
  code: string
  message: string
  retryable: boolean
}

/** 认不出来的错误码统一落到这一条，同样如实说明"原因未知"。 */
export const BROWSER_ASR_FALLBACK_FAILURE: BrowserAsrFailure = {
  code: 'unknown',
  message: '这次没能完成识别，原因未知，可以稍后再试或改用服务端识别。',
  retryable: true,
}

/** 把识别服务给出的错误码翻成"人话 + 能不能重试"。界面只认这个函数，不要去解析文案。 */
export function describeBrowserAsrError(code: string): BrowserAsrFailure {
  const known = BROWSER_ASR_ERROR_MESSAGES[code]
  if (!known) return { ...BROWSER_ASR_FALLBACK_FAILURE, code }
  return { code, message: known.message, retryable: known.retryable }
}

/** 带错误码的识别失败：界面据此决定"给不给重试按钮"，不用去猜中文。 */
export class BrowserAsrFailureError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(failure: BrowserAsrFailure, options?: { cause?: unknown }) {
    super(failure.message, options)
    this.name = 'BrowserAsrFailureError'
    this.code = failure.code
    this.retryable = failure.retryable
  }
}

function getRecognitionConstructor() {
  if (typeof window === 'undefined') return undefined
  const browserWindow = window as Window & {
    SpeechRecognition?: new () => BrowserRecognition
    webkitSpeechRecognition?: new () => BrowserRecognition
  }
  return browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition
}

/** 构造函数在不在。**只说明"可能有"，不说明"能用"**（见文件头第 1 条）。 */
export function isBrowserAsrSupported(): boolean {
  return typeof getRecognitionConstructor() === 'function'
}

/** 能不能把"音频轨道"喂给识别服务（本项目只用到这条路，所以入口闸门用的是它）。 */
export function isBrowserAudioAsrSupported(): boolean {
  if (!isBrowserAsrSupported() || typeof window.AudioContext !== 'function') return false
  const userAgent = window.navigator.userAgent
  // 移动端浏览器普遍不认音轨参数，直接排除。
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return false
  const version = userAgent.match(/(?:Chrome|Chromium)\/(\d+)/)?.[1]
  // ACT（上游原话的意译，保留它的自我限定）：Chromium 135 这个门槛只用来挡掉
  // "旧实现会忽略音轨、转而去录麦克风"的行为，**不保证宿主的识别服务可用**；
  // 以后有原生能力探测再替换这条 UA 判断。别把这条门槛当成"支持"的证明。
  return !!version && Number(version) >= MIN_AUDIO_TRACK_CHROMIUM_MAJOR
}

/** 创建一个识别会话（麦克风场景用；音频转文字走 `transcribeBrowserAudio`）。 */
export function createBrowserAsr(options: BrowserAsrOptions = {}) {
  const recognitionConstructor = getRecognitionConstructor()
  if (!recognitionConstructor) {
    throw new DOMException('当前浏览器或 WebView 不支持原生语音识别', 'NotSupportedError')
  }

  const recognition = new recognitionConstructor()
  let state: BrowserAsrState = 'idle'
  let cancelled = false

  recognition.lang = options.lang ?? 'zh-CN'
  recognition.continuous = options.continuous ?? false
  recognition.interimResults = options.interimResults ?? true
  recognition.maxAlternatives = 1

  function setState(value: BrowserAsrState) {
    state = value
    options.onStateChange?.(state)
  }

  recognition.onstart = () => {
    if (state === 'starting') setState('listening')
  }
  recognition.onend = () => setState('idle')
  recognition.onerror = (event) => {
    // 主动取消之后，原生还会补一个 aborted 事件；那不是需要报给用户的失败。
    if (!cancelled) options.onError?.({ code: event.error, message: event.message || event.error })
  }
  recognition.onresult = (event) => {
    if (cancelled) return
    let finalText = ''
    let interimText = ''
    // ACT（上游原话的意译）：每次都用这一轮事件里的完整结果重建文本，
    // 不能往上一次的结果后面追加 —— 临时结果会被修订，追加就会重复出字。
    for (let index = 0; index < event.results.length; index += 1) {
      const result = event.results[index]
      if (!result) continue
      const alternative = result[0]
      if (!alternative) continue
      if (result.isFinal) finalText += alternative.transcript
      else interimText += alternative.transcript
    }
    options.onResult?.({ text: finalText + interimText, finalText, interimText })
  }

  return {
    get state() {
      return state
    },
    start(audioTrack?: MediaStreamTrack) {
      if (state !== 'idle') {
        throw new DOMException('语音识别尚未结束或实例已销毁', 'InvalidStateError')
      }
      if (audioTrack && !isBrowserAudioAsrSupported()) {
        throw new DOMException('当前浏览器或 WebView 不支持音频轨道识别', 'NotSupportedError')
      }
      if (audioTrack && (audioTrack.kind !== 'audio' || audioTrack.readyState !== 'live')) {
        throw new DOMException('识别需要有效的音频轨道', 'InvalidStateError')
      }
      cancelled = false
      if (audioTrack) recognition.start(audioTrack)
      else recognition.start()
      setState('starting')
    },
    stop() {
      // 已经在收尾/空闲/销毁状态时再 stop 没有意义，也不能把状态往回带。
      if (state !== 'starting' && state !== 'listening') return
      recognition.stop()
      setState('stopping')
    },
    /** 真取消：调原生 `abort()`，让识别会话当场结束，不是只改我们自己的状态位。 */
    cancel() {
      if (state === 'idle' || state === 'destroyed' || cancelled) return
      cancelled = true
      recognition.abort()
      setState('stopping')
    },
    destroy() {
      if (state === 'destroyed') return
      const active = state !== 'idle'
      recognition.onstart = null
      recognition.onend = null
      recognition.onresult = null
      recognition.onerror = null
      state = 'destroyed'
      if (active) recognition.abort()
      options.onStateChange?.(state)
    },
  }
}

/**
 * 把一段音频转成文字。
 *
 * 正常路径：识别开始 → 音频开始播 → 播完 `stop()` → 等最终结果。
 * 任何一步出问题都会走 `finish()`，它负责把**音频元素、AudioContext、
 * MediaStream 轨道、识别会话**全部释放掉再返回 —— 少放一个就是泄漏。
 */
export function transcribeBrowserAudio(
  src: string,
  options: BrowserAudioAsrOptions = {},
): Promise<string> {
  if (typeof src !== 'string' || !src.trim()) {
    return Promise.reject(new TypeError('请提供有效的音频地址'))
  }
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException('音频转文字已取消', 'AbortError'))
  }
  if (!isBrowserAudioAsrSupported()) {
    return Promise.reject(
      new DOMException('当前浏览器暂不支持音频转文本，可以换个浏览器再试。', 'NotSupportedError'),
    )
  }

  return new Promise((resolve, reject) => {
    let audio: HTMLAudioElement | undefined
    let context: AudioContext | undefined
    let source: MediaElementAudioSourceNode | undefined
    let destination: MediaStreamAudioDestinationNode | undefined
    let asr: ReturnType<typeof createBrowserAsr> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let playbackEnded = false
    let lastCurrentTime = -1
    let finalText = ''

    function finish(error?: unknown) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', cancel)
      window.removeEventListener('pagehide', cancel)
      try {
        asr?.destroy()
      } catch {
        // 原生 abort 自己失败时，仍然要往下走，把音频和轨道释放掉。
      }
      if (audio) {
        audio.onended = null
        audio.onerror = null
        audio.onplaying = null
        audio.ontimeupdate = null
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      }
      source?.disconnect()
      destination?.disconnect()
      destination?.stream.getTracks().forEach((track) => track.stop())
      if (context && context.state !== 'closed') void context.close().catch(() => {})
      if (error) reject(error)
      else resolve(finalText.trim())
    }

    function cancel() {
      finish(new DOMException('音频转文字已取消', 'AbortError'))
    }

    function watch(message: string, duration = AUDIO_ASR_IDLE_TIMEOUT_MS) {
      clearTimeout(timeout)
      timeout = setTimeout(() => finish(new Error(message)), duration)
    }

    try {
      audio = new Audio()
      audio.crossOrigin = 'anonymous'
      audio.preload = 'auto'
      context = new AudioContext()
      source = context.createMediaElementSource(audio)
      destination = context.createMediaStreamDestination()
      // 音频只送进识别轨道：不连扬声器（避免回声），也不请求麦克风。
      source.connect(destination)
      const track = destination.stream.getAudioTracks()[0]
      if (!track) throw new Error('无法创建音频识别轨道')
      asr = createBrowserAsr({
        lang: options.lang,
        continuous: true,
        interimResults: false,
        onResult: (result) => {
          finalText = result.finalText
        },
        onError: (error) => {
          // 识别服务给出的错误码全部走同一张映射表：说不清就去掉"猜"的部分，别编原因。
          finish(new BrowserAsrFailureError(describeBrowserAsrError(error.code), { cause: error }))
        },
        onStateChange: (state) => {
          if (settled) return
          if (state === 'listening') {
            void audio!.play().catch((error) => {
              finish(new Error('音频暂时无法播放，请再点一次「本地识别」试试。', { cause: error }))
            })
          }
          if (state !== 'idle') return
          // 识别结束但音频还没播完：不是正常收尾，别把半截文本当成功。
          if (!playbackEnded) {
            finish(new Error('这次识别提前结束了，可以重新试一次。原音频不受影响。'))
          } else if (!finalText.trim()) {
            finish(new Error('这段音频中没有识别到文字，可以换一段人声清晰的音频试试。'))
          } else {
            finish()
          }
        },
      })
      audio.onended = () => {
        if (settled) return
        playbackEnded = true
        watch('识别结果等得有点久，请稍后再试。原音频不受影响。', AUDIO_ASR_END_TIMEOUT_MS)
        try {
          asr!.stop()
        } catch (error) {
          finish(error)
        }
      }
      audio.onerror = () => {
        finish(
          new Error('暂时无法读取这段音频，请检查文件是否能正常播放，或换一段音频再试。', {
            cause: audio?.error,
          }),
        )
      }
      // 播放有进展就重置看门狗：正在播说明还没卡住。
      audio.onplaying = audio.ontimeupdate = () => {
        if (settled || playbackEnded || audio!.currentTime <= lastCurrentTime) return
        lastCurrentTime = audio!.currentTime
        watch('音频读取等得有点久，请稍后再试。原音频不受影响。')
      }
      options.signal?.addEventListener('abort', cancel, { once: true })
      window.addEventListener('pagehide', cancel, { once: true })
      audio.src = src
      watch('语音识别暂时没有响应，请稍后再试。原音频不受影响。')
      void context
        .resume()
        .then(() => {
          if (!settled) asr!.start(track)
        })
        .catch(finish)
    } catch (error) {
      finish(error)
    }
  })
}
