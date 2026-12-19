import { describe, expect, it } from 'vitest'

import type { CanvasNodeData } from '@huabu/shared'

import type { ModelDto } from '@/api/client'

import { generationRequestParams, resolveGenerationParams } from './generationParams'

const imageData = (patch: Partial<CanvasNodeData> = {}): CanvasNodeData => ({
  kind: 'image', title: '图片', status: 'failed', ...patch,
})

describe('生成参数共享换算', () => {
  it('图片按长边换算并做 8 对齐：4:3 + 1536 = 1536x1152', () => {
    expect(generationRequestParams(imageData({ ratio: '4:3', resolution: '1536' }))).toEqual({
      size: '1536x1152', duration: 0,
    })
  })

  it('视频按高度换算并做偶数对齐：9:16 + 720 = 406x720，保留时长', () => {
    expect(generationRequestParams(imageData({
      kind: 'video', ratio: '9:16', resolution: '720', duration: '10',
    }))).toEqual({ size: '406x720', duration: 10 })
  })

  it('优先使用模型声明的档位，未选择时取声明第一档', () => {
    const model: Pick<ModelDto, 'supported_params'> = {
      supported_params: { ratios: ['3:2'], resolutions: [2048], durations: [8] },
    }
    expect(resolveGenerationParams('image', model)).toEqual({
      ratios: ['3:2'], resolutions: [2048], durations: [8],
    })
    expect(generationRequestParams(imageData(), model)).toEqual({ size: '2048x1368', duration: 0 })
  })

  it('模型未声明档位时使用现有 fallback', () => {
    expect(generationRequestParams(imageData({ kind: 'video' }))).toEqual({
      size: '854x480', duration: 5,
    })
  })
})
