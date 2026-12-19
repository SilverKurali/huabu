import {
  ACESFilmicToneMapping,
  PCFSoftShadowMap,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three'

import type { ShotRenderer } from './render.js'
import { SoftwareRenderer } from './softwareRenderer.js'

export type DirectorRendererMode = 'auto' | 'webgl' | 'cpu'
export type DirectorBackend = 'webgl' | 'cpu'

export interface RendererChange {
  mode: DirectorRendererMode
  backend: DirectorBackend
  label: string
  hardware?: string
  warning?: string
}

export interface DirectorRenderer extends ShotRenderer {
  readonly mode: DirectorRendererMode
  readonly backend: DirectorBackend
  readonly label: string
  readonly hardware?: string
  setPixelRatio?(ratio: number): void
}

export interface CreateRendererOptions {
  canvas: HTMLCanvasElement
  mode?: DirectorRendererMode
  onChange?: (change: RendererChange) => void
  onError?: (error: Error) => void
}

export const WEBGL_BACKEND_LABEL = 'GPU（WebGL2）'
export const CPU_BACKEND_LABEL = 'CPU 软件（Canvas2D · 无阴影）'

export function rendererModeFromSearch(search: string): DirectorRendererMode {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  if (params.has('cpu')) return 'cpu'
  if (params.has('webgl')) return 'webgl'
  return 'auto'
}

export function createRenderer(options: CreateRendererOptions): DirectorRenderer {
  const mode = options.mode ?? 'auto'
  if (mode === 'cpu') return makeCpuRenderer(options, mode)

  try {
    return makeWebGLRenderer(options, mode)
  } catch (error) {
    const reason = errorMessage(error)
    options.onError?.(asError(error))
    if (mode === 'webgl') {
      throw new Error(`WebGL2 创建失败：${reason}；未回退 CPU。预览与导出不可用，请改用自动或 CPU 模式`, {
        cause: error,
      })
    }
    const warning = `WebGL2 创建失败：${reason}；已回退 ${CPU_BACKEND_LABEL}`
    try {
      return makeCpuRenderer(options, mode, warning)
    } catch (cpuError) {
      options.onError?.(asError(cpuError))
      throw new Error(
        `WebGL2 与 CPU 软件渲染都不可用。WebGL2：${reason}；Canvas2D：${errorMessage(cpuError)}`,
        { cause: cpuError },
      )
    }
  }
}

function makeWebGLRenderer(
  options: CreateRendererOptions,
  mode: DirectorRendererMode,
): DirectorRenderer {
  const renderer = new WebGLRenderer({
    canvas: options.canvas,
    antialias: true,
    preserveDrawingBuffer: true,
  }) as WebGLRenderer & {
    mode: DirectorRendererMode
    backend: DirectorBackend
    label: string
    hardware?: string
  }
  renderer.setPixelRatio(1)
  renderer.outputColorSpace = SRGBColorSpace
  renderer.toneMapping = ACESFilmicToneMapping
  renderer.toneMappingExposure = 1
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap
  const hardware = readHardwareInfo(renderer)
  renderer.mode = mode
  renderer.backend = 'webgl'
  renderer.label = WEBGL_BACKEND_LABEL
  renderer.hardware = hardware
  options.onChange?.({ mode, backend: 'webgl', label: renderer.label, hardware })
  return renderer
}

function makeCpuRenderer(
  options: CreateRendererOptions,
  mode: DirectorRendererMode,
  warning?: string,
): DirectorRenderer {
  const renderer = new SoftwareRenderer(options.canvas) as SoftwareRenderer & {
    mode: DirectorRendererMode
    backend: DirectorBackend
    label: string
  }
  renderer.mode = mode
  renderer.backend = 'cpu'
  renderer.label = CPU_BACKEND_LABEL
  options.onChange?.({ mode, backend: 'cpu', label: renderer.label, warning })
  return renderer
}

function readHardwareInfo(renderer: WebGLRenderer): string | undefined {
  try {
    if (typeof renderer.getContext !== 'function') return undefined
    const context = renderer.getContext()
    if (!context || typeof context.getExtension !== 'function') return undefined
    const extension = context.getExtension('WEBGL_debug_renderer_info') as {
      UNMASKED_RENDERER_WEBGL: number
      UNMASKED_VENDOR_WEBGL: number
    } | null
    if (!extension) return undefined
    const device = context.getParameter(extension.UNMASKED_RENDERER_WEBGL)
    const vendor = context.getParameter(extension.UNMASKED_VENDOR_WEBGL)
    const text = [vendor, device]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join(' · ')
      .trim()
    return text ? text.slice(0, 240) : undefined
  } catch {
    return undefined
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function errorMessage(error: unknown): string {
  return asError(error).message
}
