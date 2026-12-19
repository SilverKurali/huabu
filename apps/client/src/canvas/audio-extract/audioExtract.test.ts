/**
 * R16 视频提取音频：内核（RED 先行）。
 *
 * 覆盖 spec「资源与数据规则」「状态与保存」里点名要先看到 RED 的几类：
 * - 入口权限：kind / 源 asset / ready / task；
 * - 源 metadata：MIME 白名单（mp4/mov/webm + 别名）、非空、<=100MiB；
 * - 时长：video 元数据预检（有限正数、<=120s）；
 * - 解码：解码失败与「无音轨」同一句合并文案；声道只收 1/2；帧数/采样率必须是正整数；
 * - 输出：RIFF/WAVE 头字段与交错 PCM16、NaN/越界 clamp、实际采样率写头、<=25MiB；
 * - 120 秒边界以输出为准：AAC 尾部 padding 允许裁剪，超容差拒绝；
 * - 取消：解码前取消不解码，编码中取消不返回 draft；
 * - 快照状态机：claim 防双击、只有 saving 能进终态；
 * - 来源上下文：复用 R12 的快照/身份/绑定判定，但提示文案不提「截帧」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  // 身份里的服务地址是现读 localStorage 的：切服务地址必须能被 guard 看到
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  AUDIO_DECODE_BUSY_MESSAGE,
  DECODED_SAMPLE_RATE,
  EXTRACT_DECODE_TIMEOUT_MS,
  EXTRACT_METADATA_TIMEOUT_MS,
  MAX_AUDIO_SECONDS,
  MAX_SOURCE_VIDEO_BYTES,
  MAX_WAV_BYTES,
  AudioExtractError,
  audioNodeTitle,
  canExtractFromVideo,
  canSaveAudioDraft,
  checkExtractSourceMetadata,
  checkSourceDuration,
  checkWavBlob,
  claimAudioDraft,
  decodeWithWebAudio,
  createAudioDraft,
  encodePcm16Wav,
  extractVideoAudio,
  isAudioDecodeBusy,
  isAudioDraftTerminal,
  canStartAudioExtraction,
  isAudioExtractContextLive,
  readAudioExtractContext,
  releaseAudioDraft,
  wavFileName,
  withAudioTimeout,
  type AudioExtractionDraft,
  type DecodedAudioLike,
} from './audioExtract'

const sourceVideo: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

function seedCanvas(nodes: CanvasNode[] = [sourceVideo]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
})

afterEach(() => {
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------- 假解码结果（jsdom 没有 Web Audio） ----------

function fakeDecoded(input: {
  channels?: number
  sampleRate?: number
  frames: number
  fill?: (frame: number, channel: number) => number
}): DecodedAudioLike {
  const channels = input.channels ?? 1
  const sampleRate = input.sampleRate ?? DECODED_SAMPLE_RATE
  const data = Array.from({ length: channels }, (_, channel) => {
    const track = new Float32Array(input.frames)
    for (let frame = 0; frame < input.frames; frame += 1) {
      track[frame] = input.fill ? input.fill(frame, channel) : 0
    }
    return track
  })
  return {
    sampleRate,
    numberOfChannels: channels,
    length: input.frames,
    duration: input.frames / sampleRate,
    getChannelData: (channel: number) => data[channel],
  }
}

function decodeFixture(decoded: DecodedAudioLike) {
  return vi.fn(async () => decoded)
}

function wavView(blob: Blob): Promise<DataView> {
  // jsdom 的 Blob 没有 arrayBuffer()：按 FileReader 兜底，与生产代码同一套读取
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buffer) => new DataView(buffer))
  }
  return new Promise<DataView>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new DataView(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error('read-failed'))
    reader.readAsArrayBuffer(blob)
  })
}

function ascii(view: DataView, offset: number, length: number): string {
  let text = ''
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(view.getUint8(offset + i))
  return text
}

// ---------- 入口权限 ----------

describe('入口权限：kind / 源 asset / ready / task', () => {
  it('video + 已有产物 + idle 或 succeeded：可以提取', () => {
    expect(canExtractFromVideo({ kind: 'video', status: 'idle', assetId: 'a' })).toEqual({ ok: true })
    expect(canExtractFromVideo({ kind: 'video', status: 'succeeded', assetId: 'a' })).toEqual({ ok: true })
  })

  it('其它节点类型一律不开放', () => {
    for (const kind of ['image', 'audio', 'text', 'edit', 'script', 'director', 'transcribe']) {
      expect(canExtractFromVideo({ kind, status: 'succeeded', assetId: 'a' }).ok).toBe(false)
    }
  })

  it('没有视频产物：拒绝并说明还没有视频', () => {
    const result = canExtractFromVideo({ kind: 'video', status: 'idle' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('视频')
      expect(result.reason).not.toContain('截帧')
    }
  })

  it('排队/生成中/失败/未知状态都不开放', () => {
    for (const status of ['queued', 'running', 'failed', 'archived', '', 'SUCCEEDED']) {
      expect(canExtractFromVideo({ kind: 'video', status, assetId: 'a' }).ok).toBe(false)
    }
    expect(canExtractFromVideo({ kind: 'video', status: 'idle', assetId: 'a', taskId: 'task-1' }).ok).toBe(false)
    expect(canExtractFromVideo({ kind: 'video', status: 'succeeded', assetId: 'a', taskId: 'task-1' }).ok).toBe(false)
  })
})

// ---------- 源 metadata ----------

describe('源 metadata：MIME / 非空 / <=100MiB', () => {
  it('服务端会落库的三种容器与别名都接受', () => {
    for (const mime of [
      'video/mp4',
      'video/quicktime',
      'video/webm',
      'video/x-m4v',
      'application/mp4',
      'video/mp4; codecs=avc1',
      'VIDEO/MP4',
    ]) {
      expect(checkExtractSourceMetadata({ mime, bytes: 1024 })).toEqual({ ok: true })
    }
  })

  it('不是视频容器：拒绝', () => {
    for (const mime of ['image/png', 'audio/mpeg', 'video/mpeg', 'video/x-matroska', 'application/octet-stream', '']) {
      expect(checkExtractSourceMetadata({ mime, bytes: 10 }).ok).toBe(false)
    }
  })

  it('空文件或非法体积：拒绝', () => {
    for (const bytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = checkExtractSourceMetadata({ mime: 'video/mp4', bytes })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain('空')
    }
  })

  it('100MiB 边界：等于上限接受，超出拒绝', () => {
    expect(checkExtractSourceMetadata({ mime: 'video/mp4', bytes: MAX_SOURCE_VIDEO_BYTES }).ok).toBe(true)
    const over = checkExtractSourceMetadata({ mime: 'video/mp4', bytes: MAX_SOURCE_VIDEO_BYTES + 1 })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.reason).toContain('100')
  })
})

// ---------- 时长预检 ----------

describe('时长预检：有限正数 / <=120 秒', () => {
  it('正常时长接受（含 120 秒边界）', () => {
    for (const seconds of [0.001, 1, 3.52, 119.99, MAX_AUDIO_SECONDS]) {
      expect(checkSourceDuration(seconds)).toEqual({ ok: true })
    }
  })

  it('超过 120 秒拒绝', () => {
    for (const seconds of [MAX_AUDIO_SECONDS + 0.01, 121, 600]) {
      const result = checkSourceDuration(seconds)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain('120')
    }
  })

  it('非有限 / 非正 / 非数字：拒绝', () => {
    for (const seconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(checkSourceDuration(seconds).ok).toBe(false)
    }
  })
})

// ---------- 解码与后验 ----------

describe('解码：无音轨 / 解码失败 / 声道 / 帧数', () => {
  it('解码抛错 → 合并文案（无音轨或不支持编码），且不提截帧', async () => {
    const decode = vi.fn(async () => {
      throw new Error('Unable to decode audio data')
    })
    await expect(
      extractVideoAudio({ blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' }), decode }),
    ).rejects.toMatchObject({ code: 'decode' })
    try {
      await extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode })
    } catch (error) {
      const message = (error as AudioExtractError).message
      expect(message).toContain('音轨')
      expect(message).toContain('浏览器')
      expect(message).not.toContain('截帧')
    }
  })

  it('空音轨（帧数 0）拒绝，不产出空 WAV', async () => {
    const audio = fakeDecoded({ frames: 0 })
    await expect(
      extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: decodeFixture(audio) }),
    ).rejects.toMatchObject({ code: 'samples' })
  })

  it('1 声道与 2 声道接受', async () => {
    for (const channels of [1, 2]) {
      const audio = fakeDecoded({ channels, frames: 4800, fill: () => 0.25 })
      const draft = await extractVideoAudio({
        blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
        decode: decodeFixture(audio),
      })
      expect(draft.channels).toBe(channels)
      expect(draft.sampleRate).toBe(48000)
      expect(draft.frames).toBe(4800)
      expect(draft.duration).toBeCloseTo(0.1, 6)
    }
  })

  it('多声道（>2）拒绝，不静默降混、不自动丢声道', async () => {
    const audio = fakeDecoded({ channels: 6, frames: 4800, fill: () => 0.1 })
    await expect(
      extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: decodeFixture(audio) }),
    ).rejects.toMatchObject({ code: 'channels' })
    try {
      await extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: decodeFixture(audio) })
    } catch (error) {
      expect((error as Error).message).toContain('声道')
    }
  })

  it('非法采样率 / 非整数帧数拒绝', async () => {
    for (const audio of [
      { ...fakeDecoded({ frames: 100 }), sampleRate: 0 },
      { ...fakeDecoded({ frames: 100 }), sampleRate: Number.NaN },
      { ...fakeDecoded({ frames: 100 }), length: 100.5 },
      { ...fakeDecoded({ frames: 100 }), length: -1 },
    ]) {
      await expect(
        extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: async () => audio }),
      ).rejects.toBeInstanceOf(AudioExtractError)
    }
  })
})

// ---------- 120 秒 / 25MiB 预算 ----------

describe('输出边界：120 秒按输出为准、WAV <= 25MiB', () => {
  it('解码时长明显超过 120 秒：拒绝并说明 120 秒', async () => {
    const audio = fakeDecoded({ channels: 2, frames: 125 * 48000, fill: () => 0.1 })
    await expect(
      extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: decodeFixture(audio) }),
    ).rejects.toMatchObject({ code: 'duration' })
  })

  it('只超出一点点（120.2 秒）也明确拒绝：不静默裁剪、不丢样本', async () => {
    const frames = Math.round(120.2 * 48000)
    const audio = fakeDecoded({ channels: 2, frames, fill: () => 0.1 })
    await expect(
      extractVideoAudio({
        blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
        decode: decodeFixture(audio),
      }),
    ).rejects.toMatchObject({ code: 'duration' })
  })

  it('刚好 120 秒：完整保留全部样本，不做任何裁剪', async () => {
    const frames = MAX_AUDIO_SECONDS * 48000
    const audio = fakeDecoded({ channels: 1, frames, fill: () => 0.1 })
    const draft = await extractVideoAudio({
      blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
      decode: decodeFixture(audio),
    })
    expect(draft.frames).toBe(frames)
    expect(draft.wav.size).toBe(44 + frames * 2)
  })

  it('WAV 预算超出 25MiB 时拒绝（不写超限文件）', async () => {
    // 96kHz × 2ch × 2B = 384000 B/s → 70s 就超过 25MiB
    const audio = fakeDecoded({ channels: 2, sampleRate: 96000, frames: 70 * 96000, fill: () => 0.1 })
    await expect(
      extractVideoAudio({ blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }), decode: decodeFixture(audio) }),
    ).rejects.toMatchObject({ code: 'budget' })
  })

  it('120 秒 × 48kHz × 2ch 的 WAV 仍然 <= 25MiB（上限自洽）', async () => {
    const frames = 120 * 48000
    const audio = fakeDecoded({ channels: 2, frames, fill: () => 0.2 })
    const draft = await extractVideoAudio({
      blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
      decode: decodeFixture(audio),
    })
    expect(draft.wav.size).toBeLessThanOrEqual(MAX_WAV_BYTES)
    expect(draft.wav.size).toBe(44 + frames * 2 * 2)
  })
})

// ---------- WAV 编码 ----------

describe('WAV：RIFF 头 / 交错 PCM16 / 采样率 / clamp', () => {
  it('头字段与数据长度逐字节正确', async () => {
    const frames = 4
    const audio = fakeDecoded({ channels: 2, sampleRate: 44100, frames, fill: (frame, channel) => (channel === 0 ? 0.5 : -0.5) })
    const wav = await encodePcm16Wav({ audio, frames, channels: 2, sampleRate: 44100 })
    const view = await wavView(wav)
    expect(ascii(view, 0, 4)).toBe('RIFF')
    expect(view.getUint32(4, true)).toBe(36 + frames * 2 * 2)
    expect(ascii(view, 8, 4)).toBe('WAVE')
    expect(ascii(view, 12, 4)).toBe('fmt ')
    expect(view.getUint32(16, true)).toBe(16)
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(2) // channels
    expect(view.getUint32(24, true)).toBe(44100) // 真实采样率，不是请求值
    expect(view.getUint32(28, true)).toBe(44100 * 4) // byteRate
    expect(view.getUint16(32, true)).toBe(4) // blockAlign
    expect(view.getUint16(34, true)).toBe(16)
    expect(ascii(view, 36, 4)).toBe('data')
    expect(view.getUint32(40, true)).toBe(frames * 4)
    // 交错顺序：L0 R0 L1 R1 …
    expect(view.getInt16(44, true)).toBe(16384)
    expect(view.getInt16(46, true)).toBe(-16384)
    expect(view.getInt16(48, true)).toBe(16384)
  })

  it('NaN → 0，超界 clamp 到 ±满量程', async () => {
    const values = [Number.NaN, 2, -2, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1, -1]
    const audio = fakeDecoded({ channels: 1, frames: values.length, fill: (frame) => values[frame] })
    const wav = await encodePcm16Wav({ audio, frames: values.length, channels: 1, sampleRate: 48000 })
    const view = await wavView(wav)
    const samples = values.map((_, index) => view.getInt16(44 + index * 2, true))
    expect(samples).toEqual([0, 32767, -32768, 32767, -32768, 32767, -32768])
  })

  it('分块编码在取消时抛 cancelled，且不返回半成品', async () => {
    const frames = 10 * 48000
    const audio = fakeDecoded({ channels: 2, frames, fill: () => 0.1 })
    let calls = 0
    await expect(
      encodePcm16Wav({
        audio,
        frames,
        channels: 2,
        sampleRate: 48000,
        chunkFrames: 48000,
        isCancelled: () => {
          calls += 1
          return calls > 2
        },
      }),
    ).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('WAV Blob 的 type 是 audio/wav', async () => {
    const audio = fakeDecoded({ frames: 10 })
    const wav = await encodePcm16Wav({ audio, frames: 10, channels: 1, sampleRate: 48000 })
    expect(wav.type).toBe('audio/wav')
  })
})

// ---------- WAV 自检 ----------

describe('WAV 自检：type / 非空 / 25MiB / RIFF+WAVE 魔数', () => {
  it('真 WAV 通过', async () => {
    const audio = fakeDecoded({ frames: 100, fill: () => 0.3 })
    const wav = await encodePcm16Wav({ audio, frames: 100, channels: 1, sampleRate: 48000 })
    await expect(checkWavBlob(wav)).resolves.toEqual({ ok: true })
  })

  it('type 不是 audio/wav：拒绝', async () => {
    const audio = fakeDecoded({ frames: 100 })
    const wav = await encodePcm16Wav({ audio, frames: 100, channels: 1, sampleRate: 48000 })
    const view = await wavView(wav)
    const wrong = new Blob([new Uint8Array(view.buffer as ArrayBuffer)], { type: 'audio/mpeg' })
    const result = await checkWavBlob(wrong)
    expect(result.ok).toBe(false)
  })

  it('空 Blob / 魔数不对：拒绝', async () => {
    expect((await checkWavBlob(new Blob([], { type: 'audio/wav' }))).ok).toBe(false)
    expect((await checkWavBlob(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }))).ok).toBe(false)
    const riffOnly = new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20])], {
      type: 'audio/wav',
    })
    expect((await checkWavBlob(riffOnly)).ok).toBe(false)
  })

  it('超过 25MiB：拒绝（不做隐式压缩）', async () => {
    const big = new Blob([new Uint8Array(MAX_WAV_BYTES + 1)], { type: 'audio/wav' })
    const result = await checkWavBlob(big)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('25')
  })
})

// ---------- 取消 ----------

describe('取消：解码前 / 解码后 / 编码中', () => {
  it('开始前已取消：不调用解码器', async () => {
    const decode = vi.fn(async () => fakeDecoded({ frames: 100 }))
    await expect(
      extractVideoAudio({
        blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
        decode,
        isCancelled: () => true,
      }),
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(decode).not.toHaveBeenCalled()
  })

  it('解码返回时已取消：不进入编码、不返回 draft', async () => {
    const decode = vi.fn(async () => fakeDecoded({ channels: 2, frames: 48000 * 5, fill: () => 0.1 }))
    await expect(
      extractVideoAudio({
        blob: new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
        decode,
        isCancelled: () => decode.mock.calls.length > 0,
      }),
    ).rejects.toMatchObject({ code: 'cancelled' })
  })
})

// ---------- 草稿状态机 ----------

describe('草稿状态机：claim 防双击 / 只有 saving 进终态', () => {
  const draftOf = (): AudioExtractionDraft =>
    createAudioDraft(
      {
        wav: new Blob([new Uint8Array(44)], { type: 'audio/wav' }),
        sampleRate: 48000,
        channels: 1,
        duration: 0.001,
        frames: 48,
      },
      1,
    )

  it('第一次 claim 成功，第二次失败', () => {
    const draft = draftOf()
    expect(draft.state).toBe('fresh')
    expect(canSaveAudioDraft(draft)).toBe(true)
    expect(claimAudioDraft(draft)).toBe(true)
    expect(claimAudioDraft(draft)).toBe(false)
    expect(canSaveAudioDraft(draft)).toBe(false)
  })

  it('终态只能从 saving 进入；fresh 之后不再变化', () => {
    const draft = draftOf()
    releaseAudioDraft(draft, 'saved')
    expect(draft.state).toBe('fresh')
    claimAudioDraft(draft)
    releaseAudioDraft(draft, 'upload-unknown')
    expect(draft.state).toBe('upload-unknown')
    releaseAudioDraft(draft, 'saved')
    expect(draft.state).toBe('upload-unknown')
    expect(claimAudioDraft(draft)).toBe(false)
  })
})

// ---------- 标题与文件名 ----------

describe('终态判定：同一整轨不许再提取一次', () => {
  it('saved / upload-unknown / insert-failed / orphaned 都是终态', () => {
    for (const state of ['saved', 'upload-unknown', 'insert-failed', 'orphaned'] as const) {
      expect(isAudioDraftTerminal(state)).toBe(true)
    }
  })

  it('fresh（可重试）与 saving（正在上传）不是终态', () => {
    expect(isAudioDraftTerminal('fresh')).toBe(false)
    expect(isAudioDraftTerminal('saving')).toBe(false)
  })

  it('能否开始新一次提取：终态/fresh 之外还看忙与关窗', () => {
    expect(canStartAudioExtraction({ draftState: 'fresh' })).toBe(true)
    expect(canStartAudioExtraction({ draftState: null })).toBe(true)
    for (const state of ['saved', 'upload-unknown', 'insert-failed', 'orphaned'] as const) {
      expect(canStartAudioExtraction({ draftState: state })).toBe(false)
    }
    expect(canStartAudioExtraction({ draftState: 'saving' })).toBe(false)
    expect(canStartAudioExtraction({ draftState: 'fresh', busy: true })).toBe(false)
    expect(canStartAudioExtraction({ draftState: 'fresh', closed: true })).toBe(false)
  })
})

describe('节点标题与文件名', () => {
  it('标题是「原视频标题 · 原声」，空标题回退', () => {
    expect(audioNodeTitle('镜头 A')).toBe('镜头 A · 原声')
    expect(audioNodeTitle('   ')).toBe('原声')
  })

  it('文件名去掉路径分隔符并保留 .wav', () => {
    expect(wavFileName('a/b:c*?"<>|')).toBe('a_b_c______.wav')
  })
})

// ---------- 来源上下文 ----------

describe('来源上下文：快照 / 身份 / 绑定 / 导航', () => {
  it('满足入口条件时能读到上下文', () => {
    const context = readAudioExtractContext('vid-node')
    expect(context).not.toBeNull()
    expect(context?.source.assetId).toBe('asset-video')
    expect(context?.navCanvasId).toBe('canvas-1')
  })

  it('没有绑定 / 导航对不上 / 节点不满足入口：读不到', () => {
    useProjectStore.setState({ canvasId: 'other-canvas' })
    expect(readAudioExtractContext('vid-node')).toBeNull()
    useProjectStore.setState({ canvasId: 'canvas-1' })
    useCanvasStore.setState({ canvasId: '' })
    expect(readAudioExtractContext('vid-node')).toBeNull()
    seedCanvas([{ ...sourceVideo, data: { ...sourceVideo.data, taskId: 'task-1' } }])
    expect(readAudioExtractContext('vid-node')).toBeNull()
    expect(readAudioExtractContext('no-such-node')).toBeNull()
  })

  it('token / 导航 / 源节点变化后上下文失效', () => {
    const context = readAudioExtractContext('vid-node')!
    expect(isAudioExtractContextLive(context)).toBe(true)

    localStorage.setItem('huabu_token', 'token-b')
    expect(isAudioExtractContextLive(context)).toBe(false)
    localStorage.setItem('huabu_token', 'token-a')
    expect(isAudioExtractContextLive(context)).toBe(true)

    useProjectStore.setState({ canvasId: 'canvas-2' })
    expect(isAudioExtractContextLive(context)).toBe(false)
    useProjectStore.setState({ canvasId: 'canvas-1' })

    useCanvasStore.setState({
      nodes: [{ ...sourceVideo, data: { ...sourceVideo.data, title: '镜头 B' } }],
    })
    expect(isAudioExtractContextLive(context)).toBe(false)
  })

  it('源节点被替换 assetId / 变忙 / 删除都会让上下文失效', () => {
    const variants: CanvasNode[][] = [
      [{ ...sourceVideo, data: { ...sourceVideo.data, assetId: 'asset-other' } }],
      [{ ...sourceVideo, data: { ...sourceVideo.data, status: 'running' } }],
      [{ ...sourceVideo, data: { ...sourceVideo.data, taskId: 'task-9' } }],
      [],
    ]
    for (const nodes of variants) {
      const context = readAudioExtractContext('vid-node')!
      useCanvasStore.setState({ nodes })
      expect(isAudioExtractContextLive(context)).toBe(false)
      seedCanvas()
    }
  })
})

// ---------- 跨弹窗单占用（decode 未 settle 不能提前释放） ----------

const mp4Blob = () => new Blob([new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])], {
  type: 'video/mp4',
})

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

function deferredDecoded() {
  let settle: (value: DecodedAudioLike) => void = () => {}
  const promise = new Promise<DecodedAudioLike>((resolve) => {
    settle = resolve
  })
  return { promise, settle: (value: DecodedAudioLike) => settle(value) }
}

describe('跨弹窗单占用：同时最多一个提取/解码', () => {
  it('第二段提取在占用期间被拒，文案是「上一段音频仍在处理，请稍后重试」', async () => {
    expect(AUDIO_DECODE_BUSY_MESSAGE).toBe('上一段音频仍在处理，请稍后重试')
    const pending = deferredDecoded()
    const decodeA = vi.fn(() => pending.promise)
    const first = extractVideoAudio({ blob: mp4Blob(), decode: decodeA })
    expect(isAudioDecodeBusy()).toBe(true)

    const decodeB = vi.fn(async () => fakeDecoded({ frames: 480 }))
    let busyError: unknown = null
    try {
      await extractVideoAudio({ blob: mp4Blob(), decode: decodeB })
    } catch (error) {
      busyError = error
    }
    expect(busyError).toBeInstanceOf(AudioExtractError)
    expect((busyError as AudioExtractError).code).toBe('busy')
    expect((busyError as Error).message).toBe(AUDIO_DECODE_BUSY_MESSAGE)
    expect(decodeB).not.toHaveBeenCalled()

    pending.settle(fakeDecoded({ channels: 1, frames: 4800, fill: () => 0.2 }))
    const draft = await first
    expect(draft.frames).toBe(4800)
    await flushMicrotasks()
    expect(isAudioDecodeBusy()).toBe(false)
  })

  it('关闭后重开：第二次 0 次解码；旧 decode settle 后才释放并可再提取', async () => {
    const pending = deferredDecoded()
    let cancelled = false
    const decodeA = vi.fn(() => pending.promise)
    const first = extractVideoAudio({ blob: mp4Blob(), decode: decodeA, isCancelled: () => cancelled })
    first.catch(() => {})

    // 用户关窗（取消）——此时 decode 还没 settle
    cancelled = true
    await flushMicrotasks()
    expect(isAudioDecodeBusy()).toBe(true)

    // 重新打开窗口再点一次：不能发起第二次 decode
    const decodeB = vi.fn(async () => fakeDecoded({ frames: 480 }))
    await expect(extractVideoAudio({ blob: mp4Blob(), decode: decodeB })).rejects.toMatchObject({ code: 'busy' })
    expect(decodeB).not.toHaveBeenCalled()

    // 旧 decode 真正结束后才释放占用
    pending.settle(fakeDecoded({ channels: 2, frames: 4800, fill: () => 0.1 }))
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
    await flushMicrotasks()
    expect(isAudioDecodeBusy()).toBe(false)

    const decodeC = vi.fn(async () => fakeDecoded({ channels: 1, frames: 2400, fill: () => 0.3 }))
    const retried = await extractVideoAudio({ blob: mp4Blob(), decode: decodeC })
    expect(retried.frames).toBe(2400)
    expect(decodeC).toHaveBeenCalledTimes(1)
  })

  it('同一份调用在解码失败后也会释放占用（不会永久卡住）', async () => {
    const decode = vi.fn(async () => {
      throw new Error('boom')
    })
    await expect(extractVideoAudio({ blob: mp4Blob(), decode })).rejects.toMatchObject({ code: 'decode' })
    await flushMicrotasks()
    expect(isAudioDecodeBusy()).toBe(false)
    const ok = await extractVideoAudio({ blob: mp4Blob(), decode: async () => fakeDecoded({ frames: 96 }) })
    expect(ok.frames).toBe(96)
  })
})

// ---------- 超时 ----------

describe('超时：元数据 15s / decode 60s，不假称强制取消底层解码', () => {
  it('两个超时常量就是 15s / 60s', () => {
    expect(EXTRACT_METADATA_TIMEOUT_MS).toBe(15_000)
    expect(EXTRACT_DECODE_TIMEOUT_MS).toBe(60_000)
  })

  it('元数据超时：按给定文案报 timeout', async () => {
    vi.useFakeTimers()
    try {
      const never = new Promise<string>(() => {})
      const raced = withAudioTimeout(never, EXTRACT_METADATA_TIMEOUT_MS, '读取视频信息超时，请重试')
      const assertion = expect(raced).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(EXTRACT_METADATA_TIMEOUT_MS)
      await assertion
      await expect(raced).rejects.toThrow('读取视频信息超时，请重试')
    } finally {
      vi.useRealTimers()
    }
  })

  it('decode 超时：报 timeout，但占用不释放，直到 decode 真正 settle', async () => {
    vi.useFakeTimers()
    const pending = deferredDecoded()
    try {
      const decode = vi.fn(() => pending.promise)
      const first = extractVideoAudio({ blob: mp4Blob(), decode })
      const assertion = expect(first).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(EXTRACT_DECODE_TIMEOUT_MS + 1)
      await assertion
      expect(isAudioDecodeBusy()).toBe(true)

      // 解码仍未结束：新窗口只能看到"仍在处理"
      await expect(extractVideoAudio({ blob: mp4Blob(), decode: vi.fn() })).rejects.toMatchObject({ code: 'busy' })

      pending.settle(fakeDecoded({ frames: 480 }))
      await flushMicrotasks()
      expect(isAudioDecodeBusy()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---------- 占用覆盖整次提取（含编码） ----------

describe('占用覆盖整次提取：编码期间不许开第二段', () => {
  it('decode 已结束但分块编码还在跑：第二次提取仍被 busy 拒绝，结束后可重试', async () => {
    const frames = 30 * 48000 // 30 个编码块：每块之间都会让出事件循环
    let releaseDecode: (value: DecodedAudioLike) => void = () => {}
    const decode = vi.fn(() => new Promise<DecodedAudioLike>((resolve) => { releaseDecode = resolve }))
    const first = extractVideoAudio({ blob: mp4Blob(), decode })
    // 先让 decoder 真的被调用（内核用微任务启动 decoder），再 settle
    await Promise.resolve()
    releaseDecode(fakeDecoded({ channels: 2, frames, fill: () => 0.1 }))
    // decode 落地后进入第一块编码（encode 每块之间 setTimeout(0) 让出主线程）
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(isAudioDecodeBusy()).toBe(true)
    await expect(extractVideoAudio({ blob: mp4Blob(), decode: vi.fn() }))
      .rejects.toMatchObject({ code: 'busy' })

    const draft = await first
    expect(draft.frames).toBe(frames)
    expect(draft.wav.size).toBe(44 + frames * 2 * 2)
    await flushMicrotasks()
    expect(isAudioDecodeBusy()).toBe(false)

    const retried = await extractVideoAudio({
      blob: mp4Blob(),
      decode: async () => fakeDecoded({ channels: 1, frames: 4800, fill: () => 0.2 }),
    })
    expect(retried.frames).toBe(4800)
  })
})

// ---------- 默认解码器：取消时不再启动 decodeAudioData ----------

describe('默认解码器：取消检查发生在真正解码之前', () => {
  class FakeAudioContext {
    static created: FakeAudioContext[] = []
    decodeAudioData = vi.fn(async () => fakeDecoded({ frames: 100, fill: () => 0.1 }))
    close = vi.fn(async () => {})

    constructor() {
      FakeAudioContext.created.push(this)
    }
  }

  beforeEach(() => {
    FakeAudioContext.created = []
    vi.stubGlobal('AudioContext', FakeAudioContext)
  })

  it('读取字节期间关窗：不再调用 decodeAudioData，上下文仍然关闭', async () => {
    let cancelled = false
    let resolveBytes: (value: ArrayBuffer) => void = () => {}
    const pending = new Promise<ArrayBuffer>((resolve) => { resolveBytes = resolve })
    const blob = { size: 4, arrayBuffer: () => pending } as unknown as Blob

    const promise = decodeWithWebAudio(blob, { isCancelled: () => cancelled })
    cancelled = true
    resolveBytes(new Uint8Array([1, 2, 3, 4]).buffer)

    await expect(promise).rejects.toMatchObject({ code: 'cancelled' })
    expect(FakeAudioContext.created[0].decodeAudioData).not.toHaveBeenCalled()
    expect(FakeAudioContext.created[0].close).toHaveBeenCalled()
  })

  it('还没开始读字节就取消：连字节都不读', async () => {
    const read = vi.fn(async () => new ArrayBuffer(4))
    const blob = { size: 4, arrayBuffer: read } as unknown as Blob

    await expect(decodeWithWebAudio(blob, { isCancelled: () => true }))
      .rejects.toMatchObject({ code: 'cancelled' })
    expect(read).not.toHaveBeenCalled()
    expect(FakeAudioContext.created[0].decodeAudioData).not.toHaveBeenCalled()
    expect(FakeAudioContext.created[0].close).toHaveBeenCalled()
  })
})
