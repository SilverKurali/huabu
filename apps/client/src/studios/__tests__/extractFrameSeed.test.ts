import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { StudioExportArtifact } from '@/studios/types'

const captureVideoFrame = vi.fn()

vi.mock('@/canvas/frame-capture/frameCapture', () => ({
  captureVideoFrame: (...args: unknown[]) => captureVideoFrame(...args),
}))

const { extractFirstFrameSeed } = await import('@/studios/integration')

function artifact(): StudioExportArtifact {
  return {
    file: { blob: new Blob(['video'], { type: 'video/mp4' }), name: 'clip.mp4', type: 'video/mp4' },
    studio: 'film',
    format: 'mp4',
    sourceAssetIds: ['asset-origin'],
  }
}

/** 极简 video 元素替身：只实现 extractFirstFrameSeed 用到的成员。 */
function mockVideo() {
  const listeners: Record<string, Array<() => void>> = {}
  const video = {
    muted: false,
    preload: '',
    src: '',
    currentTime: 0,
    addEventListener: vi.fn((event: string, handler: () => void) => {
      ;(listeners[event] ??= []).push(handler)
    }),
    removeEventListener: vi.fn(),
    removeAttribute: vi.fn(),
    load: vi.fn(),
    pause: vi.fn(),
  }
  return { video, listeners }
}

describe('extractFirstFrameSeed：视频台导出 → 图片台种子（抽第 0 帧）', () => {
  beforeEach(() => {
    captureVideoFrame.mockReset()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock'),
      revokeObjectURL: vi.fn(),
    })
  })

  it('loadeddata 后抽 frozenTime=0，返回 PNG 种子且不写 sourceAssetId', async () => {
    const { video, listeners } = mockVideo()
    vi.spyOn(document, 'createElement').mockReturnValue(video as unknown as HTMLElement)
    captureVideoFrame.mockResolvedValue({
      blob: new Blob(['png'], { type: 'image/png' }),
      width: 640,
      height: 360,
    })

    const promise = extractFirstFrameSeed(artifact())
    // 模拟视频首帧可解码
    listeners['loadeddata']?.forEach((handler) => handler())
    const seed = await promise

    expect(captureVideoFrame).toHaveBeenCalledWith({ video, frozenTime: 0 })
    expect(seed.file.type).toBe('image/png')
    expect(seed.file.name).toContain('clip.mp4')
    expect(seed.sourceAssetId).toBeUndefined()
    // 清理：释放对象 URL，避免泄漏
    expect(video.removeAttribute).toHaveBeenCalledWith('src')
    expect(video.load).toHaveBeenCalled()
  })

  it('解码失败（error 事件）时抛错，不产出种子', async () => {
    const { video, listeners } = mockVideo()
    vi.spyOn(document, 'createElement').mockReturnValue(video as unknown as HTMLElement)

    const promise = extractFirstFrameSeed(artifact())
    listeners['error']?.forEach((handler) => handler())
    await expect(promise).rejects.toThrow('抽不出帧')
    expect(captureVideoFrame).not.toHaveBeenCalled()
  })

  it('抽帧本身失败时原样抛错', async () => {
    const { video, listeners } = mockVideo()
    vi.spyOn(document, 'createElement').mockReturnValue(video as unknown as HTMLElement)
    captureVideoFrame.mockRejectedValue(new Error('画布不可用'))

    const promise = extractFirstFrameSeed(artifact())
    listeners['loadeddata']?.forEach((handler) => handler())
    await expect(promise).rejects.toThrow('画布不可用')
  })
})
