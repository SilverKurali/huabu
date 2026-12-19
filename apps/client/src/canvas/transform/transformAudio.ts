/**
 * 音频本地变换（裁剪/变速）：解码 → 切片/重采样 → 编码 WAV。
 *
 * 复用 audioExtract 的 decodeWithWebAudio / encodePcm16Wav（PCM16 WAV），不调模型、
 * 不扣积分。变速用重采样近似（音高会变），如实标注。
 */

import { decodeWithWebAudio, encodePcm16Wav } from '@/canvas/audio-extract/audioExtract'

export type AudioTransform =
  | { op: 'trim'; start: number; duration: number }
  | { op: 'speed'; rate: number }

/** 与 audioExtract.DecodedAudioLike 兼容的最小音频视图（可切片/重采样后重新编码） */
export interface AudioBufferLike {
  sampleRate: number
  numberOfChannels: number
  length: number
  duration: number
  getChannelData(channel: number): Float32Array
}

function makeBuffer(sampleRate: number, channels: number, frames: number): AudioBufferLike {
  const data = Array.from({ length: channels }, () => new Float32Array(frames))
  return {
    sampleRate,
    numberOfChannels: channels,
    length: frames,
    duration: frames / sampleRate,
    getChannelData: (channel) => data[channel],
  }
}

function applyTrim(src: AudioBufferLike, startSeconds: number, durationSeconds: number): AudioBufferLike {
  const start = Math.max(0, Math.floor(startSeconds * src.sampleRate))
  const frames = Math.min(
    Math.floor(durationSeconds * src.sampleRate),
    src.length - start,
  )
  const out = makeBuffer(src.sampleRate, src.numberOfChannels, Math.max(0, frames))
  for (let ch = 0; ch < src.numberOfChannels; ch += 1) {
    out.getChannelData(ch).set(src.getChannelData(ch).subarray(start, start + Math.max(0, frames)))
  }
  return out
}

function applySpeed(src: AudioBufferLike, rate: number): AudioBufferLike {
  const clamped = Math.max(0.5, Math.min(2.0, rate))
  const frames = Math.floor(src.length / clamped)
  const out = makeBuffer(src.sampleRate, src.numberOfChannels, frames)
  for (let ch = 0; ch < src.numberOfChannels; ch += 1) {
    const from = src.getChannelData(ch)
    const to = out.getChannelData(ch)
    for (let i = 0; i < frames; i += 1) {
      const srcIndex = Math.min(Math.floor(i * clamped), from.length - 1)
      to[i] = from[srcIndex]
    }
  }
  return out
}

export interface TransformAudioDeps {
  decode?: (blob: Blob) => Promise<AudioBufferLike>
  encode?: (audio: AudioBufferLike, frames: number, channels: number, sampleRate: number) => Promise<Blob>
}

export async function transformAudioBlob(
  blob: Blob,
  transform: AudioTransform,
  deps: TransformAudioDeps = {},
): Promise<Blob> {
  const decode = deps.decode ?? ((b) => decodeWithWebAudio(b))
  const encode = deps.encode ?? ((audio, frames, channels, sampleRate) =>
    encodePcm16Wav({ audio, frames, channels, sampleRate }))

  const src = await decode(blob)
  const out = transform.op === 'trim'
    ? applyTrim(src, transform.start, transform.duration)
    : applySpeed(src, transform.rate)

  return encode(out, out.length, out.numberOfChannels, out.sampleRate)
}

// ---------- 分割 ----------

export interface AudioSplitSegment {
  wav: Blob
  start: number
  end: number
}

/**
 * 按时间点把音频切成多段：切点升序/去重/过滤到 (0, duration)，N 个切点 → N+1 段。
 * 每段切片 → 编码 WAV；相邻切点过近（<=0）的段直接跳过。
 */
export async function splitAudioBlob(
  blob: Blob,
  cutPoints: number[],
  deps: TransformAudioDeps = {},
): Promise<AudioSplitSegment[]> {
  const decode = deps.decode ?? ((b) => decodeWithWebAudio(b))
  const encode = deps.encode ?? ((audio, frames, channels, sampleRate) =>
    encodePcm16Wav({ audio, frames, channels, sampleRate }))

  const src = await decode(blob)
  const duration = src.duration

  const points = [...new Set(cutPoints.map((p) => Number(p)))]
    .sort((a, b) => a - b)
    .filter((p) => Number.isFinite(p) && p > 0 && p < duration)

  const boundaries = [0, ...points, duration]
  const segments: AudioSplitSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]
    const end = boundaries[i + 1]
    if (end - start <= 0) continue
    const sliced = applyTrim(src, start, end - start)
    const wav = await encode(sliced, sliced.length, sliced.numberOfChannels, sliced.sampleRate)
    segments.push({ wav, start, end })
  }
  return segments
}
