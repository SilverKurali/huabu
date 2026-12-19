import { describe, expect, it } from 'vitest'

import { computeWaveform, extractWaveformFromBlob, normalizeWaveform, updateSelectionByDrag } from './waveform'

describe('computeWaveform', () => {
  it('分帧取峰值', () => {
    const samples = Float32Array.from([1, -2, 3, -4, 5, -6])
    expect(computeWaveform(samples, 2)).toEqual([3, 6])
  })

  it('空样本返回全 0', () => {
    expect(computeWaveform(new Float32Array(0), 3)).toEqual([0, 0, 0])
  })
})

describe('normalizeWaveform', () => {
  it('按最大峰值归一化到 0-1', () => {
    expect(normalizeWaveform([0.2, 0.8, 0.4])).toEqual([0.25, 1, 0.5])
  })

  it('全静音返回全 0', () => {
    expect(normalizeWaveform([0, 0, 0])).toEqual([0, 0, 0])
  })
})

describe('extractWaveformFromBlob', () => {
  it('解码后提取归一化波形', async () => {
    const wf = await extractWaveformFromBlob(new Blob(['x']), 2, {
      decode: async () => ({
        sampleRate: 1000,
        numberOfChannels: 1,
        length: 4,
        duration: 0.004,
        getChannelData: () => Float32Array.from([0.2, 0.8, 0.4, 0.1]),
      }),
    })
    // computeWaveform([0.2,0.8,0.4,0.1], 2) = [0.8, 0.4] → normalize → [1, 0.5]
    expect(wf.length).toBe(2)
    expect(wf[0]).toBeCloseTo(1)
    expect(wf[1]).toBeCloseTo(0.5)
  })
})

describe('updateSelectionByDrag', () => {
  it('拖左边缘改入点', () => {
    expect(updateSelectionByDrag('start', 0.4, 0.4, { start: 0.3, end: 0.7 }))
      .toEqual({ start: 0.4, end: 0.7 })
  })

  it('拖左边缘不越过出点', () => {
    const r = updateSelectionByDrag('start', 0.9, 0.9, { start: 0.3, end: 0.7 })
    expect(r.end).toBe(0.7)
    expect(r.start).toBeLessThan(r.end)
  })

  it('拖右边缘改出点', () => {
    expect(updateSelectionByDrag('end', 0.8, 0.8, { start: 0.3, end: 0.7 }))
      .toEqual({ start: 0.3, end: 0.8 })
  })

  it('拖中间整体平移保持长度', () => {
    expect(updateSelectionByDrag('move', 0.5, 0.4, { start: 0.2, end: 0.5 }))
      .toEqual({ start: 0.3, end: 0.6 })
  })

  it('平移不越界', () => {
    const r = updateSelectionByDrag('move', 0.95, 0.8, { start: 0.7, end: 0.9 })
    expect(r.start).toBeCloseTo(0.8)
    expect(r.end).toBeCloseTo(1)
  })
})
