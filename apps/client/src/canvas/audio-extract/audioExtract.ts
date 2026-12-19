/**
 * R16 视频提取音频：源闸门、解码、PCM16 WAV 编码与「保存为新音频节点」的纯逻辑层。
 *
 * 这一层不渲染 UI，也不直接操作 `<video>`/`<audio>`：调用方（提取弹窗）负责播放器、
 * 元数据时序与 objectURL 生命周期；这里只做判定、解码编排与编码。
 *
 * 三条硬边界（spec「资源与数据规则」）：
 * 1. 只承诺**当前浏览器能解出的默认音轨**：解码失败（无音轨 / 不支持的编码）如实报错，
 *    绝不产出静音伪成功；真正的静音音轨照样成功（峰值 0 不是失败）。
 * 2. 输出是**解码后的 PCM16 副本**，不是无损原音轨：采样率取解码结果的实际值
 *    （请求 48k，但写头一律用 buffer 自己的采样率）。
 * 3. 解码**不可硬取消**：所以「占用」一直挂到 decode 真正 settle 为止；关窗/超时只丢弃
 *    结果，不假装释放，也不假装取消了底层解码。
 */
import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { isSameSourceSnapshot, readSourceSnapshot, type FrameSourceSnapshot } from '@/canvas/frame-capture/frameCapture'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { useProjectStore } from '@/project/store'
import { blobToArrayBuffer } from '@/studios/media/files'

/** 源视频体积上限：从已有视频解码整条音轨要一次性读进内存，比截帧的 500MiB 收紧 */
export const MAX_SOURCE_VIDEO_BYTES = 100 * 1024 * 1024

/** 单条音轨时长上限（秒）：120s × 48kHz × 2ch × 2B = 23.04MB，正好压在 WAV 25MiB 之内 */
export const MAX_AUDIO_SECONDS = 120

/** WAV 上限：与服务端 `MAX_AUDIO_MB = 25` 一致，不放大 */
export const MAX_WAV_BYTES = 25 * 1024 * 1024

/** 解码时请求的采样率；实际写头用 `AudioBuffer.sampleRate` */
export const DECODED_SAMPLE_RATE = 48_000

/** 只收 1（单声道）或 2（立体声）声道；多声道既不静默降混也不丢声道 */
export const MAX_CHANNELS = 2

/** 读 `<video>` 元数据的超时（元数据读不出来就不能开始提取） */
export const EXTRACT_METADATA_TIMEOUT_MS = 15_000

/** 解码等待上限：超时只放弃等待，不释放占用、也不声称取消了底层解码 */
export const EXTRACT_DECODE_TIMEOUT_MS = 60_000

/** 跨弹窗单占用的固定文案 */
export const AUDIO_DECODE_BUSY_MESSAGE = '上一段音频仍在处理，请稍后重试'

const DECODE_FAILED_MESSAGE = '视频没有可提取的音轨，或当前浏览器不支持该音轨编码'
const DECODE_TIMEOUT_MESSAGE =
  '解码这段视频的音轨超过 60 秒还没结束；浏览器不会强制取消已开始的解码，'
  + '在它真正结束前不能再开始新的提取'
const DECODE_ENV_MESSAGE = '当前环境没有 Web Audio，无法在本机解码视频音轨'

export type AudioCheck = { ok: true } | { ok: false; reason: string }

export type AudioExtractErrorCode =
  | 'source'
  | 'duration'
  | 'decode'
  | 'channels'
  | 'sampleRate'
  | 'samples'
  | 'budget'
  | 'encode'
  | 'cancelled'
  | 'timeout'
  | 'busy'

export class AudioExtractError extends Error {
  readonly code: AudioExtractErrorCode

  constructor(code: AudioExtractErrorCode, message: string) {
    super(message)
    this.name = 'AudioExtractError'
    this.code = code
  }
}

/** 解码结果的最小契约：`AudioBuffer` 天然满足，测试里用普通对象替身 */
export interface DecodedAudioLike {
  sampleRate: number
  numberOfChannels: number
  length: number
  duration: number
  getChannelData(channel: number): Float32Array
}

export interface AudioDecodeOptions {
  /** 关窗/结果被替换：默认解码器在真正启动 decodeAudioData 之前会再问一次 */
  isCancelled?: () => boolean
}

export type AudioDecoder = (blob: Blob, options?: AudioDecodeOptions) => Promise<DecodedAudioLike>

export type AudioDraftState = 'fresh' | 'saving' | 'saved' | 'upload-unknown' | 'insert-failed' | 'orphaned'

export interface AudioExtractionDraft {
  wav: Blob
  sampleRate: number
  channels: number
  duration: number
  frames: number
  /** 提取序号：迟到的结果靠它判断自己是否已被新一次提取替换 */
  seq: number
  state: AudioDraftState
}

export interface ExtractGateInput {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}

// ---------- 入口权限 ----------

/**
 * 这个节点现在能不能提取音频。
 *
 * 只开放：video 节点 + 已有产物 + 没有在跑的任务（idle / succeeded）。
 * 缺视频、生成失败、忙（queued/running 或仍挂着 taskId）一律不开放——
 * 提一条旧视频的音轨再标成"当前产物"比没有入口更糟。
 */
export function canExtractFromVideo(data: ExtractGateInput): AudioCheck {
  if (data.kind !== 'video') return { ok: false, reason: '只有视频节点能提取音频' }
  if (!data.assetId) return { ok: false, reason: '这个视频节点还没有视频，先拿到一段视频再提取音频' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再提取音频' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '视频正在生成中，等这段视频出来再提取音频' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成视频再提取音频' }
  // 显式白名单：只放行 idle / succeeded，未知状态一律不开入口
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持提取音频' }
}

// ---------- 源 metadata ----------

/** 允许解码的容器：与服务端 `VIDEO_TYPES` 同一套（mp4 / mov / webm） */
const SOURCE_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm'])

/** 与服务端 `VIDEO_MIME_ALIASES` 对齐的别名归一 */
const SOURCE_MIME_ALIASES: Record<string, string> = {
  'video/x-m4v': 'video/mp4',
  'application/mp4': 'video/mp4',
}

function normalizeMime(mime: string | undefined | null): string {
  return (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

/**
 * 源视频能不能进解码：`mp4/mov/webm`、非空、<=100MiB。
 * 服务端也会验一遍容器与体积，这里提前拦是为了不白下载一遍再失败。
 */
export function checkExtractSourceMetadata(input: { mime: string; bytes: number }): AudioCheck {
  const normalized = normalizeMime(input.mime)
  const canonical = SOURCE_MIME_ALIASES[normalized] ?? normalized
  if (!SOURCE_VIDEO_MIMES.has(canonical)) {
    return {
      ok: false,
      reason: `这个素材不是可提取音频的视频（收到 ${normalized || '未知类型'}），只能处理 mp4 / mov / webm`,
    }
  }
  if (!Number.isFinite(input.bytes) || input.bytes <= 0) {
    return { ok: false, reason: '这个视频素材是空文件，没有可提取的音轨' }
  }
  if (input.bytes > MAX_SOURCE_VIDEO_BYTES) {
    return {
      ok: false,
      reason: `视频 ${(input.bytes / 1024 / 1024).toFixed(1)}MiB 超过 100MiB 上限，无法在本机解码音轨`,
    }
  }
  return { ok: true }
}

// ---------- 时长预检 ----------

/** `<video>` 元数据里的时长闸门：有限正数且 <=120 秒 */
export function checkSourceDuration(seconds: number): AudioCheck {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { ok: false, reason: '没能读到这段视频的有效时长，无法确定音轨范围' }
  }
  if (seconds > MAX_AUDIO_SECONDS) {
    return {
      ok: false,
      reason: `这段视频 ${seconds.toFixed(1)} 秒，超过 ${MAX_AUDIO_SECONDS} 秒的提取上限`,
    }
  }
  return { ok: true }
}

// ---------- 超时 ----------

/**
 * 给一个 promise 加超时：超时抛 `timeout`，但**不会**取消底层工作。
 * 调用方必须清楚"放弃等待 ≠ 对方已经停下"。
 */
export function withAudioTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AudioExtractError('timeout', message)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

// ---------- 跨弹窗单占用 ----------

let decodeBusy = false

/** 现在是否有一次解码（含超时后仍未 settle 的那次）占着提取通道 */
export function isAudioDecodeBusy(): boolean {
  return decodeBusy
}

// ---------- 解码 ----------

type AudioContextCtor = new (options?: { sampleRate?: number }) => {
  decodeAudioData(data: ArrayBuffer): Promise<DecodedAudioLike>
  close(): Promise<void>
}

function resolveAudioContextCtor(): AudioContextCtor | null {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

/**
 * 浏览器解码：请求 48kHz，解码完立刻关掉上下文（`AudioBuffer` 的通道数据仍可读），
 * 任何失败都收敛成同一句合并文案——浏览器不告诉我们"是无音轨还是编码不支持"。
 */
export async function decodeWithWebAudio(blob: Blob, options?: AudioDecodeOptions): Promise<DecodedAudioLike> {
  const Ctor = resolveAudioContextCtor()
  if (!Ctor) throw new AudioExtractError('decode', DECODE_ENV_MESSAGE)
  const cancelled = options?.isCancelled
  const context = new Ctor({ sampleRate: DECODED_SAMPLE_RATE })
  try {
    // 读整包字节之前就问一次：关窗之后没必要再把几十 MB 读进内存
    if (cancelled?.()) throw new AudioExtractError('cancelled', '提取已取消')
    const bytes = await blob.arrayBuffer()
    // 读字节是异步的：拿到之后、真正启动 decodeAudioData 之前再问一次
    if (cancelled?.()) throw new AudioExtractError('cancelled', '提取已取消')
    const decoded = await context.decodeAudioData(bytes)
    return {
      sampleRate: decoded.sampleRate,
      numberOfChannels: decoded.numberOfChannels,
      length: decoded.length,
      duration: decoded.duration,
      getChannelData: (channel: number) => decoded.getChannelData(channel),
    }
  } catch (error) {
    if (error instanceof AudioExtractError) throw error
    throw new AudioExtractError('decode', DECODE_FAILED_MESSAGE)
  } finally {
    Promise.resolve(context.close()).catch(() => {
      /* 已经关掉 / 环境不支持：没有可清理的东西 */
    })
  }
}

// ---------- PCM16 WAV 编码 ----------

/** NaN → 0（样本不存在）；±Inf 与越界一律 clamp 到满量程，不产出随机噪声 */
function sampleToInt16(value: number): number {
  if (Number.isNaN(value)) return 0
  const clamped = value > 1 ? 1 : value < -1 ? -1 : value
  return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

export interface WavEncodeInput {
  audio: DecodedAudioLike
  frames: number
  channels: number
  sampleRate: number
  isCancelled?: () => boolean
  /** 每块编码多少帧后让出主线程（默认 24000 帧 = 0.5 秒） */
  chunkFrames?: number
}

/**
 * 交错 PCM16 little-endian WAV：44 字节 `RIFF/fmt /data` 头 + 采样数据。
 *
 * - 采样率写 `input.sampleRate`（解码实际值），不是请求值；
 * - NaN → 0，±Inf 与越界 clamp 到满量程；
 * - 分块编码，每块之间让出主线程并检查取消：可取消、不卡死 UI。
 */
export async function encodePcm16Wav(input: WavEncodeInput): Promise<Blob> {
  const { channels, sampleRate, frames } = input
  const dataBytes = frames * channels * 2
  if (44 + dataBytes > MAX_WAV_BYTES) {
    throw new AudioExtractError('budget', '这段音轨编码成 WAV 会超过 25MiB 上限，未生成文件')
  }
  const data = Array.from({ length: channels }, (_, channel) => {
    const track = input.audio.getChannelData(channel)
    if (!track || track.length < frames) {
      throw new AudioExtractError('samples', '解码出的音轨样本数不足，无法编码')
    }
    return track
  })

  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)

  const chunk = Math.max(1, Math.floor(input.chunkFrames ?? 24_000))
  for (let start = 0; start < frames; start += chunk) {
    if (input.isCancelled?.()) throw new AudioExtractError('cancelled', '提取已取消，没有生成文件')
    const end = Math.min(frames, start + chunk)
    let offset = 44 + start * channels * 2
    for (let frame = start; frame < end; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        view.setInt16(offset, sampleToInt16(data[channel][frame]), true)
        offset += 2
      }
    }
    if (end < frames) await yieldToUi()
  }

  return new Blob([buffer], { type: 'audio/wav' })
}

// ---------- WAV 自检 ----------

async function readHead(blob: Blob, length: number): Promise<Uint8Array> {
  // 复用工作台的 Blob 读取（浏览器有 arrayBuffer，jsdom 退回 FileReader）
  return new Uint8Array(await blobToArrayBuffer(blob.slice(0, length)))
}

/**
 * 这份 WAV 能不能按「音频」上传：`audio/wav`、非空、<=25MiB、内容真的是 RIFF/WAVE。
 * 服务端也会按魔数再验一次（`sniff_audio`），这里提前拦是为了不白传一遍。
 */
export async function checkWavBlob(blob: Blob): Promise<AudioCheck> {
  if (normalizeMime(blob?.type) !== 'audio/wav') {
    return { ok: false, reason: '提取结果不是 WAV 音频，无法保存为音频节点' }
  }
  if (!Number.isFinite(blob.size) || blob.size <= 0) {
    return { ok: false, reason: '提取结果是空文件，没有可保存的音频' }
  }
  if (blob.size > MAX_WAV_BYTES) {
    return {
      ok: false,
      reason: `提取结果 ${(blob.size / 1024 / 1024).toFixed(1)}MiB 超过 25MiB 的音频上传上限，未上传（不做隐式压缩）`,
    }
  }
  const head = await readHead(blob, 12)
  const riff = head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
  const wave = head[8] === 0x57 && head[9] === 0x41 && head[10] === 0x56 && head[11] === 0x45
  if (!riff || !wave) return { ok: false, reason: '提取结果不是有效的 WAV 文件，未上传' }
  return { ok: true }
}

// ---------- 提取 ----------

export interface ExtractAudioInput {
  blob: Blob
  /** 测试/无 Web Audio 环境的注入口；生产默认 `decodeWithWebAudio` */
  decode?: AudioDecoder
  /** 窗口关闭 / 结果被替换：只在检查点上生效，不能中断已开始的解码 */
  isCancelled?: () => boolean
  seq?: number
  decodeTimeoutMs?: number
}

/**
 * 从整段视频里解出默认音轨并编码成 PCM16 WAV。
 *
 * 顺序：取消检查 → 单占用 → decode（60s 超时只放弃等待）→ 取消检查 → 后验
 * （采样率/声道/帧数/120 秒/25MiB）→ 分块编码 → 返回草稿。
 * 占用一直挂到 decode 真正 settle：关窗与超时都不提前释放。
 */
export async function extractVideoAudio(input: ExtractAudioInput): Promise<AudioExtractionDraft> {
  const cancelled = input.isCancelled ?? (() => false)
  if (cancelled()) throw new AudioExtractError('cancelled', '提取已取消')
  if (decodeBusy) throw new AudioExtractError('busy', AUDIO_DECODE_BUSY_MESSAGE)
  if (!input.blob || !Number.isFinite(input.blob.size) || input.blob.size <= 0) {
    throw new AudioExtractError('source', '这段视频是空文件，没有可提取的音轨')
  }

  // 占用覆盖**整次提取**：decode + 后验 + 分块编码。
  // 释放条件是"提取结束"且"decode 已 settle"两件事都成立——
  // 超时/关窗只让提取先结束，真正开始的 decode 还没 settle 时占用不许放。
  decodeBusy = true
  let extractFinished = false
  let decodeSettled = false
  const releaseIfIdle = () => {
    if (extractFinished && decodeSettled) decodeBusy = false
  }
  const decoder = input.decode ?? decodeWithWebAudio
  const decoding = Promise.resolve().then(() => decoder(input.blob, { isCancelled: cancelled }))
  decoding.then(
    () => {
      decodeSettled = true
      releaseIfIdle()
    },
    () => {
      decodeSettled = true
      releaseIfIdle()
    },
  )

  try {
    return await runExtraction({ input, decoding, cancelled })
  } finally {
    // 任何出口（成功 / 取消 / 解码失败 / 超时 / 预算拒绝 / 编码报错）都算"提取结束"
    extractFinished = true
    releaseIfIdle()
  }
}

interface RunExtractionInput {
  input: ExtractAudioInput
  decoding: Promise<DecodedAudioLike>
  cancelled: () => boolean
}

/** decode 之后的全部步骤：超时等待 → 后验 → 预算 → 分块编码 */
async function runExtraction({ input, decoding, cancelled }: RunExtractionInput): Promise<AudioExtractionDraft> {
  let decoded: DecodedAudioLike
  try {
    decoded = await withAudioTimeout(
      decoding,
      input.decodeTimeoutMs ?? EXTRACT_DECODE_TIMEOUT_MS,
      DECODE_TIMEOUT_MESSAGE,
    )
  } catch (error) {
    // 超时/占用这类已经带 code 的错误原样上抛；其余（含浏览器原始 DOMException）
    // 一律收敛成同一句合并文案：浏览器不告诉我们"无音轨"还是"编码不支持"。
    if (error instanceof AudioExtractError) throw error
    throw new AudioExtractError('decode', DECODE_FAILED_MESSAGE)
  }
  if (cancelled()) throw new AudioExtractError('cancelled', '提取已取消')

  const sampleRate = decoded?.sampleRate
  const channels = decoded?.numberOfChannels
  const frames = decoded?.length
  if (!Number.isInteger(sampleRate) || (sampleRate as number) <= 0) {
    throw new AudioExtractError('sampleRate', '解码出的音轨采样率无效，无法编码')
  }
  if (!Number.isInteger(channels) || (channels as number) < 1) {
    throw new AudioExtractError('channels', '解码出的音轨声道数无效，无法编码')
  }
  if ((channels as number) > MAX_CHANNELS) {
    throw new AudioExtractError(
      'channels',
      `这段视频的音轨是 ${channels} 声道，超出支持范围（只支持 1 或 2 声道）；`
        + '不做自动降混，以免保存的音频与原声不一致',
    )
  }
  if (!Number.isInteger(frames) || (frames as number) <= 0) {
    throw new AudioExtractError('samples', '解码出的音轨没有可保存的样本')
  }

  const sampleFrames = frames as number
  if (sampleFrames > MAX_AUDIO_SECONDS * (sampleRate as number)) {
    // 不按"差值像不像 AAC 填充"去猜：只要实际解码出的样本超过 120 秒就拒绝，
    // 绝不为了塞进上限而静默裁掉用户内容（成功提取的样本一律完整保留）。
    const seconds = sampleFrames / (sampleRate as number)
    throw new AudioExtractError(
      'duration',
      `这段音轨实际 ${seconds.toFixed(1)} 秒，超过 ${MAX_AUDIO_SECONDS} 秒的提取上限，未生成文件`,
    )
  }

  if (44 + sampleFrames * (channels as number) * 2 > MAX_WAV_BYTES) {
    throw new AudioExtractError(
      'budget',
      '这段音轨编码成 WAV 会超过 25MiB 上限（浏览器解码采样率偏高），未生成文件',
    )
  }

  const wav = await encodePcm16Wav({
    audio: decoded,
    frames: sampleFrames,
    channels: channels as number,
    sampleRate: sampleRate as number,
    isCancelled: cancelled,
  })
  if (cancelled()) throw new AudioExtractError('cancelled', '提取已取消')
  if (wav.size > MAX_WAV_BYTES) {
    throw new AudioExtractError('budget', '提取结果超过 25MiB 上限，未生成文件')
  }

  return createAudioDraft(
    {
      wav,
      sampleRate: sampleRate as number,
      channels: channels as number,
      duration: sampleFrames / (sampleRate as number),
      frames: sampleFrames,
    },
    input.seq ?? 1,
  )
}

// ---------- 草稿状态机 ----------

export function createAudioDraft(
  extraction: Omit<AudioExtractionDraft, 'seq' | 'state'>,
  seq: number,
): AudioExtractionDraft {
  return { ...extraction, seq, state: 'fresh' }
}

/** 同步占位：`fresh → saving` 成功后返回 true；双击时第二次立刻拿到 false */
export function claimAudioDraft(draft: AudioExtractionDraft): boolean {
  if (draft.state !== 'fresh') return false
  draft.state = 'saving'
  return true
}

/** 保存结束：只有从 `saving` 出发才生效；`fresh` 表示服务端明确拒绝、允许重试 */
export function releaseAudioDraft(draft: AudioExtractionDraft, state: AudioDraftState): void {
  if (draft.state !== 'saving') return
  draft.state = state
}

/**
 * 终态：一旦走到这里，同一整轨就**不许再提取一次**。
 *
 * `saved` 已落成节点；`upload-unknown` 可能已经进了素材中心；`insert-failed` /
 * `orphaned` 的资产也已经上传过。再解一次 = 同一段音轨的重复素材，所以一律锁死。
 * 只有 `fresh`（服务端明确拒绝、可重试）与 `saving`（正在上传，由 busy 拦住）另论。
 */
export function isAudioDraftTerminal(state: AudioDraftState): boolean {
  return state === 'saved' || state === 'upload-unknown' || state === 'insert-failed' || state === 'orphaned'
}

/**
 * 现在能不能**开始一次新的提取**（UI 按钮与 `extract()` 入口共用同一判定）。
 *
 * - 终态（已保存 / 上传结果未知 / 已上传未插入 / 上传后失效）：同一整轨不许再解一次；
 * - `saving` / 其它忙状态：等这次保存/解码结束；
 * - `fresh`：允许（用户可以放弃草稿重新提取）。
 */
export function canStartAudioExtraction(input: {
  draftState?: AudioDraftState | null
  busy?: boolean
  closed?: boolean
}): boolean {
  if (input.closed) return false
  if (input.busy) return false
  const state = input.draftState ?? 'fresh'
  if (state === 'saving') return false
  return !isAudioDraftTerminal(state)
}

export function canSaveAudioDraft(draft: AudioExtractionDraft | null | undefined): boolean {
  return Boolean(draft) && draft!.state === 'fresh'
}

// ---------- 文案 ----------

/** 新音频节点标题：源视频标题 + 「原声」；源标题为空时直接叫「原声」 */
export function audioNodeTitle(sourceTitle: string): string {
  const base = (sourceTitle ?? '').trim()
  return base ? `${base} · 原声` : '原声'
}

/** 上传用的文件名：去掉路径/非法字符，保留 .wav */
export function wavFileName(title: string): string {
  const safe = (title || '原声').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
  return `${safe}.wav`
}

// ---------- 打开时的上下文与每步复核（复用 R12 的快照/身份/绑定判定） ----------

export interface AudioExtractContext {
  binding: CanvasBinding
  /** 打开窗口时的导航目标（`project/store.canvasId`） */
  navCanvasId: string
  /** 服务地址 + 用户 + token 原文 */
  identity: string
  source: FrameSourceSnapshot
}

/**
 * 打开提取窗口时冻结一次上下文。
 *
 * 没有可用绑定（没有身份/没有画布）、导航目标已经不是这张图、源节点不满足入口条件时
 * 一律返回 null：宁可不打开，也不要开在一个不可信上下文里。
 */
export function readAudioExtractContext(nodeId: string): AudioExtractContext | null {
  const state = useCanvasStore.getState()
  const node = state.nodes.find((item) => item.id === nodeId)
  if (!node) return null
  if (!canExtractFromVideo(node.data).ok) return null
  const source = readSourceSnapshot(state.nodes, nodeId)
  if (!source) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  return { binding, navCanvasId, identity: identitySignature(), source }
}

/**
 * 现在还站在同一个上下文里吗？每 `await` 之后、每次发请求或写图之前都要问一次。
 *
 * 现读现比：身份原文（含 token 换新）、绑定（含世代）、导航目标、源节点快照。
 */
export function isAudioExtractContextLive(context: AudioExtractContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readSourceSnapshot(useCanvasStore.getState().nodes, context.source.nodeId)
  return isSameSourceSnapshot(live, context.source)
}
