import { describe, expect, it, vi } from 'vitest'

import { splitAudioBlob, transformAudioBlob, type AudioBufferLike } from './transformAudio'

function fakeAudio(sampleRate: number, channels: number, frames: number): AudioBufferLike {
  const data = Array.from({ length: channels }, () => Float32Array.from({ length: frames }, (_, i) => i))
  return {
    sampleRate,
    numberOfChannels: channels,
    length: frames,
    duration: frames / sampleRate,
    getChannelData: (ch) => data[ch],
  }
}

describe('音频本地变换', () => {
  it('裁剪：取起止时间内的样本数', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    await transformAudioBlob(new Blob(['x']), { op: 'trim', start: 1, duration: 2 }, {
      decode: async () => fakeAudio(1000, 1, 10000), // 10 秒
      encode,
    })
    // start=1s → 1000；duration=2s → 2000 帧
    expect(encode.mock.calls[0][1]).toBe(2000)
  })

  it('裁剪越界时 clamp 到剩余长度', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    await transformAudioBlob(new Blob(['x']), { op: 'trim', start: 9, duration: 5 }, {
      decode: async () => fakeAudio(1000, 1, 10000),
      encode,
    })
    expect(encode.mock.calls[0][1]).toBe(1000)
  })

  it('变速 2x：帧数减半，样本取偶数下标', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    await transformAudioBlob(new Blob(['x']), { op: 'speed', rate: 2 }, {
      decode: async () => fakeAudio(1000, 1, 1000),
      encode,
    })
    expect(encode.mock.calls[0][1]).toBe(500)
  })

  it('变速倍率 clamp 到 0.5~2.0', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    await transformAudioBlob(new Blob(['x']), { op: 'speed', rate: 99 }, {
      decode: async () => fakeAudio(1000, 1, 1000),
      encode,
    })
    expect(encode.mock.calls[0][1]).toBe(500) // clamp 到 2.0
  })
})

describe('音频分割', () => {
  it('2 个切点切成 3 段，帧数正确', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    const segments = await splitAudioBlob(new Blob(['x']), [3, 6], {
      decode: async () => fakeAudio(1000, 1, 10000), // 10 秒
      encode,
    })
    expect(segments.length).toBe(3)
    expect(encode.mock.calls.map((c) => c[1])).toEqual([3000, 3000, 4000])
    expect(segments.map((s) => s.start)).toEqual([0, 3, 6])
  })

  it('切点越界被过滤、去重、升序', async () => {
    const encode = vi.fn(async (_a: AudioBufferLike, frames: number) => new Blob([`${frames}`]))
    const segments = await splitAudioBlob(new Blob(['x']), [9, 99, -1, 9, 3], {
      decode: async () => fakeAudio(1000, 1, 10000),
      encode,
    })
    // 有效切点：3, 9 → 0-3, 3-9, 9-10 三段
    expect(segments.length).toBe(3)
    expect(segments.map((s) => s.start)).toEqual([0, 3, 9])
  })
})
