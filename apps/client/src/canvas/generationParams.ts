import { modelChannel, type CanvasNodeData, type NodeKind } from '@huabu/shared'

import type { ModelDto } from '@/api/client'

export interface GenerationParams {
  ratios: string[]
  resolutions: number[]
  durations: number[]
}

const FALLBACK_PARAMS: Record<'image' | 'video', GenerationParams> = {
  image: {
    ratios: ['1:1', '4:3', '3:4', '2:3', '3:2', '16:9', '9:16'],
    resolutions: [1024, 1536, 2048],
    durations: [],
  },
  video: {
    ratios: ['16:9', '9:16', '1:1'],
    resolutions: [480, 720, 1080],
    durations: [5, 10],
  },
}

type ModelWithParams = Pick<ModelDto, 'supported_params'>

export function resolveGenerationParams(
  kind: NodeKind,
  model?: ModelWithParams | null,
): GenerationParams | null {
  const channel = modelChannel(kind)
  if (channel !== 'image' && channel !== 'video') return null
  const fallback = FALLBACK_PARAMS[channel]
  const declared = model?.supported_params
  return {
    ratios: declared?.ratios?.length ? declared.ratios : fallback.ratios,
    resolutions: declared?.resolutions?.length ? declared.resolutions : fallback.resolutions,
    durations: declared?.durations?.length ? declared.durations : fallback.durations,
  }
}

function parseRatio(ratio: string): [number, number] | undefined {
  const match = /^(\d+)\s*:\s*(\d+)$/.exec(ratio.trim())
  if (!match) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  return width > 0 && height > 0 ? [width, height] : undefined
}

function snap8(value: number): number {
  return Math.max(8, Math.round(value / 8) * 8)
}

function computeImageSize(ratio: string, resolution: number): string {
  const [width, height] = parseRatio(ratio) ?? [1, 1]
  return width >= height
    ? `${snap8(resolution)}x${snap8((resolution * height) / width)}`
    : `${snap8((resolution * width) / height)}x${snap8(resolution)}`
}

function computeVideoSize(ratio: string, resolution: number): string {
  const [width, height] = parseRatio(ratio) ?? [16, 9]
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
  return `${even((resolution * width) / height)}x${even(resolution)}`
}

export function generationRequestParams(
  data: Pick<CanvasNodeData, 'kind' | 'ratio' | 'resolution' | 'duration'>,
  model?: ModelWithParams | null,
): { size: string; duration: number } {
  const params = resolveGenerationParams(data.kind, model)
  if (!params) return { size: '1024x1024', duration: 0 }

  const ratio = data.ratio || params.ratios[0]
  const resolution = Number(data.resolution || params.resolutions[0])
  const channel = modelChannel(data.kind)
  return {
    size: channel === 'video'
      ? computeVideoSize(ratio, resolution)
      : computeImageSize(ratio, resolution),
    duration: channel === 'video' ? Number(data.duration || params.durations[0]) || 0 : 0,
  }
}
