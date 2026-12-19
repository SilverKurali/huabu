/**
 * 机位 → PNG 字节。
 *
 * 两个刻意的设计：
 *   1. **尺寸与命名只由文档决定**：长边固定 960 且宽高都是偶数（编码器对奇数尺寸不友好），
 *      文件名带上机位号与画幅，回传到画布后一眼能看出是哪一镜。
 *   2. **渲染器是可注入的 seam**：jsdom 里没有 WebGL，测试传一个假 renderer + 假 canvas
 *      就能验证「尺寸对不对、toBlob 用的是什么 MIME、文件名对不对」，
 *      而真实环境通过共享工厂选择 WebGL2 或 Canvas2D CPU。这个 seam 也为后端一致性服务。
 */
import {
  createRenderer,
  rendererModeFromSearch,
  type DirectorBackend,
  type DirectorRendererMode,
} from './runtime.js'
import { disposeStage, buildStage, makeCamera } from './stage.js'
import { loadStageAssets, type StageAssets } from './staticModel.js'
import { requireShot } from './shot.js'
import { motionFrameTimes, sampleShotView } from './motion.js'
import {
  SHOT_ASPECT_RATIO,
  type Director3DSceneDoc,
  type Shot,
  type ShotAspect,
  type ShotView,
} from './types.js'

/** PNG 长边（像素）。 */
export const PNG_LONG_EDGE = 960

/** 产物 MIME。 */
export const PNG_MIME = 'image/png'

/** 像素对齐：宽高都取偶数（奇数尺寸在部分编码器里会掉一列）。 */
const even = (value: number): number => Math.round(value / 2) * 2

/**
 * 画幅 → 像素尺寸。长边恒为 960：
 * 16:9 → 960×540，9:16 → 540×960，4:3 → 960×720，1:1 → 960×960，2.39:1 → 960×402。
 */
export function pngSize(aspect: ShotAspect): { width: number; height: number } {
  const ratio = SHOT_ASPECT_RATIO[aspect]
  return {
    width: even(PNG_LONG_EDGE * Math.min(1, ratio)),
    height: even(PNG_LONG_EDGE / Math.max(1, ratio)),
  }
}

/**
 * 产物文件名：`机位-<机位号>-<画幅用 x>-<宽>x<高>.png`。
 *
 * 画幅里的冒号必须换成 `x`：`sanitizeFileName` 会剥掉 `:`（Windows 文件名非法字符），
 * 不换就会出现 `机位-S01-01-169-960x540.png` 这种认不出画幅的名字。
 */
export function shotArtifactName(shot: Shot): string {
  const { width, height } = pngSize(shot.aspect)
  return `机位-${shot.id}-${shot.aspect.replace(':', 'x')}-${width}x${height}.png`
}

/** 渲染器只需要这几个方法（WebGLRenderer 与 Canvas2D 软件实现都满足）。 */
export interface ShotRenderer {
  render(scene: unknown, camera: unknown): void
  setSize(width: number, height: number, updateStyle?: boolean): void
  dispose(): void
}

/** 渲染所需的运行时依赖；测试整体替换它。 */
export interface RenderSeam {
  createCanvas(width: number, height: number): HTMLCanvasElement
  /** `backend` 是预览当前实际使用的后端（见 `exportRendererMode`）；缺省时按 URL 参数选。 */
  createRenderer(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    backend?: DirectorBackend,
  ): ShotRenderer
  loadAssets?(doc: Director3DSceneDoc): Promise<StageAssets>
}

/**
 * 导出该用哪种渲染模式。
 *
 * 调用方给了预览的实际后端就**原样用它**：预览落在 CPU 时导出也用 CPU，两边是同一种画面。
 * 指定成强制模式还有一个作用 —— 创建失败会直接报错，而不是悄悄回退到另一个后端，
 * 交出一张和预览不一样的 PNG。只有没给后端时才按 URL 参数自己选。
 */
export function exportRendererMode(
  backend: DirectorBackend | undefined,
  search: string,
): DirectorRendererMode {
  if (backend === 'cpu' || backend === 'webgl') return backend
  return rendererModeFromSearch(search)
}

/** 真实环境与预览共用后端选择：沿用预览后端，或由 URL 显式强制。 */
export const defaultRenderSeam: RenderSeam = {
  createCanvas(width, height) {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    return canvas
  },
  createRenderer(canvas, _width, _height, backend) {
    return createRenderer({ canvas, mode: exportRendererMode(backend, window.location.search) })
  },
  loadAssets(doc) {
    return loadStageAssets(doc)
  },
}

/** canvas → PNG Blob。环境不支持 `toBlob` 时如实报错，不返回假字节。 */
export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('当前环境不支持 canvas.toBlob，无法导出 PNG'))
      return
    }
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('PNG 编码失败：canvas 没有产出字节'))
    }, PNG_MIME)
  })
}

/** 一批渲染中一帧的机位与可选运镜参数。 */
export interface RenderShotRequest {
  shotId: string
  view?: ShotView
  nameSuffix?: string
}

async function renderLoadedShot(
  doc: Director3DSceneDoc,
  shot: Shot,
  assets: StageAssets,
  seam: RenderSeam,
  options: { view?: ShotView; nameSuffix?: string; backend?: DirectorBackend },
): Promise<File> {
  const { width, height } = pngSize(shot.aspect)
  let renderer: ShotRenderer | null = null
  let scene: ReturnType<typeof buildStage> | null = null
  try {
    const canvas = seam.createCanvas(width, height)
    renderer = seam.createRenderer(canvas, width, height, options.backend)
    scene = buildStage(doc, assets)
    renderer.setSize(width, height, false)
    renderer.render(scene, makeCamera(shot, width, height, options.view))
    const blob = await canvasToPngBlob(canvas)
    const suffix = options.nameSuffix ?? ''
    const name = suffix === '' ? shotArtifactName(shot) : shotMotionArtifactName(shot, suffix)
    return new File([blob], name, { type: PNG_MIME })
  } finally {
    try {
      if (scene) disposeStage(scene)
    } finally {
      renderer?.dispose()
    }
  }
}

/**
 * 用同一次模型恢复渲染一批机位/运镜帧，顺序与请求一致。
 * 每帧仍使用独立 stage 与 renderer；任一帧失败也会释放已建资源与整批 assets。
 */
export async function renderShotBatch(
  doc: Director3DSceneDoc,
  requests: readonly RenderShotRequest[],
  seam: RenderSeam = defaultRenderSeam,
  options: { backend?: DirectorBackend } = {},
): Promise<File[]> {
  const shots = requests.map((request) => ({ request, shot: requireShot(doc, request.shotId) }))
  if (shots.length === 0) return []
  const assets = await (seam.loadAssets ?? loadStageAssets)(doc)
  const files: File[] = []
  try {
    for (const { request, shot } of shots) {
      files.push(await renderLoadedShot(doc, shot, assets, seam, {
        view: request.view,
        nameSuffix: request.nameSuffix,
        backend: options.backend,
      }))
    }
    return files
  } finally {
    assets.release?.()
  }
}

/**
 * 渲染一个机位 → `File`。
 *
 * 返回的 File 的 name 就是回传到画布后的节点标题，所以这里不做任何「随机后缀」。
 *
 * `view` 是运镜采样出来的视角参数：不给就用机位自己的参数（静态机位 / v1 存档）。
 * `nameSuffix` 用于区分同一机位的不同时刻（三帧静帧），保证文件名唯一且可排序。
 */
export async function renderShot(
  doc: Director3DSceneDoc,
  shotId: string,
  seam: RenderSeam = defaultRenderSeam,
  options: { view?: ShotView; nameSuffix?: string; backend?: DirectorBackend } = {},
): Promise<File> {
  const files = await renderShotBatch(doc, [{
    shotId,
    view: options.view,
    nameSuffix: options.nameSuffix,
  }], seam, { backend: options.backend })
  return files[0]!
}

/** 三帧静帧的文件名：`机位-<机位号>-<画幅>-<宽>x<高>-t<时刻>s.png`。 */
export function shotMotionArtifactName(shot: Shot, timeLabel: string): string {
  const base = shotArtifactName(shot).replace(/\.png$/, '')
  return `${base}-t${timeLabel}s.png`
}

/** 时刻 → 文件名里的标签：0 / 2.5 / 5 这种，最多两位小数，不带无意义的尾零。 */
export function timeLabel(seconds: number): string {
  const rounded = Math.round(seconds * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

/**
 * 三帧静帧：t=0 / 中段 / 末帧，按时间升序返回。
 *
 * 这是"运镜预演"的全部产出 —— 一条运镜在这个空间里会不会出画/穿模/丢主体，
 * 三张静帧就能看出来，不需要播放循环（那是 P4-full，本轮不做）。
 * 没有运镜的机位返回单帧（就是静态机位本身）。
 */
export async function renderMotionFrames(
  doc: Director3DSceneDoc,
  shotId: string,
  seam: RenderSeam = defaultRenderSeam,
  options: { backend?: DirectorBackend } = {},
): Promise<File[]> {
  const shot = requireShot(doc, shotId)
  const times = motionFrameTimes(shot.motion)
  return renderShotBatch(doc, times.map((at) => ({
    shotId,
    view: sampleShotView(shot, at),
    nameSuffix: timeLabel(at),
  })), seam, options)
}
