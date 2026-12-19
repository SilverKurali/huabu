/**
 * 渲染后端兼容开关。
 *
 * 上游事实（见两家 HOSTING.md / docs/web.md）：
 * - PhotoCraft / FilmCraft 都是 wgpu：默认先用 WebGPU，没有才退 WebGL2；
 *   两个发行包都支持 URL 参数强制后端：`?webgl`、`?cpu`。
 *
 * 本模块的定位是**加载异常时的排查/兜底开关**，不是"已知 WebGPU 缺陷"的规避手段：
 * - 2026-10-31 这次 PhotoCraft 卡在 Loading，实测根因是官方 zip 的 snippets 路径缺镜像
 *   （`app/snippets/…` 404），由 integrations/studios/apply-shims.mjs 修复，
 *   修复后**默认（自动）模式**即可正常导入与真菜单导出；
 * - 若将来出现"资源已就绪但仍不出界面"的情况（驱动/后端差异），
 *   这两个参数是上游提供的官方排查手段，宿主把它做成可发现、可记住的开关，
 *   避免用户对着无限 Loading 无从下手。
 *
 * 我们只动 URL 参数，不改上游文件，也不碰 webSecurity。
 */
import type { StudioKind } from '@/studios/types'

export type RendererFlag = 'auto' | 'webgl' | 'cpu'

const STORAGE_KEY = (kind: StudioKind) => `huabu.studio.${kind}.renderer`

/**
 * 3D 导演台的入口参数：`?canvas=<id>`。
 *
 * 页内场景存在**本机 localStorage**里，键要按画布分开 —— 否则在 A 画布摆的机位会跑到 B 画布去。
 * 拿不到画布 id（新画布还没落库）时不加参数，iframe 侧会落到「未保存画布」这一份并在
 * 界面上说明，不会静默不存。
 */
export function withDirectorCanvas(url: string, canvasId: string | null | undefined): string {
  if (!canvasId) return url
  try {
    const parsed = new URL(url, typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
    parsed.searchParams.set('canvas', canvasId)
    return parsed.toString()
  } catch {
    return url
  }
}

/** 把渲染参数拼到入口 URL 上（保留原有 query）。auto = 不加参数。 */
export function withRendererFlag(url: string, flag: RendererFlag): string {
  if (flag === 'auto') return url
  try {
    const parsed = new URL(url, typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
    parsed.searchParams.set(flag, '')
    // 两个后端互斥，避免同时带上历史参数
    if (flag === 'webgl') parsed.searchParams.delete('cpu')
    else parsed.searchParams.delete('webgl')
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * 视频台入口参数：`?empty` 让 FilmCraft 不加载内置 demo 工程——用户从画布带素材进来时，
 * 目标必须是**他自己的素材**，而不是一条 26 秒 demo 时间线（编辑目标错位）。
 *
 * 注意：这里**故意不加** `?norecover`（不打开自动保存的工程）与 `?fresh`（不恢复 OPFS 媒体）。
 * FilmCraft 会把未保存的改动自动写到浏览器存储（localStorage + OPFS）并在下次打开时恢复；
 * 之前连这两个参数一起带，等于每次打开都强制「全新状态」，把自动保存与崩溃恢复一起关掉，
 * 导致「关闭工作台再打开，进度、插件与操作记录全丢」。保留 `empty` 只避 demo，恢复交给上游。
 */
export function withFilmEmptyProject(url: string): string {
  try {
    const parsed = new URL(url, typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
    parsed.searchParams.set('empty', '')
    return parsed.toString()
  } catch {
    return url
  }
}

export function readRendererPreference(kind: StudioKind): RendererFlag {
  try {
    const raw = localStorage.getItem(STORAGE_KEY(kind))
    if (raw === 'webgl' || raw === 'cpu' || raw === 'auto') return raw
  } catch {
    /* localStorage 不可用时退回默认 */
  }
  return 'auto'
}

export function writeRendererPreference(kind: StudioKind, flag: RendererFlag): void {
  try {
    localStorage.setItem(STORAGE_KEY(kind), flag)
  } catch {
    /* 忽略：隐私模式下不持久化 */
  }
}

export const RENDERER_LABEL: Record<RendererFlag, string> = {
  auto: '自动（优先 WebGPU）',
  webgl: 'WebGL2（兼容）',
  cpu: 'CPU（最兼容、最慢）',
}

export const DIRECTOR_RENDERER_LABEL: Record<RendererFlag, string> = {
  auto: '自动（WebGL2 → CPU 软件）',
  webgl: 'GPU（WebGL2）',
  cpu: 'CPU 软件（Canvas2D · 无阴影）',
}

export function rendererLabel(kind: StudioKind, flag: RendererFlag): string {
  return kind === 'director3d' ? DIRECTOR_RENDERER_LABEL[flag] : RENDERER_LABEL[flag]
}
