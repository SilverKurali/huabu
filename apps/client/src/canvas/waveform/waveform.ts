/**
 * 波形时间轴：音频 → 分帧峰值包络（归一化 0–1）。
 *
 * 纯前端、只读展示。解码复用 audio-extract 的 Web Audio 解码，视频的波形来自其音轨
 * （无音轨的视频解码会失败，调用方展示占位）。
 */

import { decodeWithWebAudio, type DecodedAudioLike } from '@/canvas/audio-extract/audioExtract'

/** 单声道峰值包络：把样本分 bins 帧，每帧取最大 |sample|（不归一化，调用方按需缩放） */
export function computeWaveform(samples: Float32Array, bins: number): number[] {
  const n = Math.max(1, Math.floor(bins))
  const peaks: number[] = new Array(n).fill(0)
  if (samples.length === 0) return peaks

  const binSize = samples.length / n
  for (let i = 0; i < n; i += 1) {
    const start = Math.floor(i * binSize)
    const end = Math.max(start + 1, Math.floor((i + 1) * binSize))
    let peak = 0
    for (let j = start; j < end; j += 1) {
      const v = Math.abs(samples[j])
      if (v > peak) peak = v
    }
    peaks[i] = peak
  }
  return peaks
}

/** 归一化到 0–1（按最大峰值），全静音时返回全 0 */
export function normalizeWaveform(peaks: number[]): number[] {
  const max = peaks.reduce((m, v) => (v > m ? v : m), 0)
  if (max <= 0) return peaks.map(() => 0)
  return peaks.map((v) => v / max)
}

export interface WaveformDeps {
  decode?: (blob: Blob) => Promise<DecodedAudioLike>
}

/** 从音频/视频 blob 提取归一化波形（视频会解出默认音轨；无音轨会抛错） */
export async function extractWaveformFromBlob(
  blob: Blob,
  bins: number,
  deps: WaveformDeps = {},
): Promise<number[]> {
  const decode = deps.decode ?? ((b) => decodeWithWebAudio(b))
  const decoded = await decode(blob)
  const samples = decoded.getChannelData(0)
  return normalizeWaveform(computeWaveform(samples, bins))
}

// ---------- 选区拖拽 ----------

export interface DragSelection {
  start: number
  end: number
}

/**
 * 拖拽选区（ratio 0–1）后的新选区：
 * - `start`：拖左边缘改入点（clamp 到 < end）；
 * - `end`：拖右边缘改出点（clamp 到 > start）；
 * - `move`：整体平移保持长度（clamp 到 [0,1]）。
 */
export function updateSelectionByDrag(
  mode: 'start' | 'end' | 'move',
  ratio: number,
  dragStartRatio: number,
  dragStartSel: DragSelection,
): DragSelection {
  if (mode === 'start') {
    return { start: Math.min(ratio, dragStartSel.end - 0.001), end: dragStartSel.end }
  }
  if (mode === 'end') {
    return { start: dragStartSel.start, end: Math.max(ratio, dragStartSel.start + 0.001) }
  }
  const length = dragStartSel.end - dragStartSel.start
  const delta = ratio - dragStartRatio
  const newStart = Math.max(0, Math.min(dragStartSel.start + delta, 1 - length))
  return { start: newStart, end: newStart + length }
}
